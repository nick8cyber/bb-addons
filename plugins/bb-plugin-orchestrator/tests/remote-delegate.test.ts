/**
 * Acceptance tests P4–P9 for PLUG-486 (Phase 3A v2, ADR-0070):
 * persistent dataDir workspace & idempotent delegateSlots (P4),
 * worker restart commit survival (P5), streaming quarantine pull with fsck & quota (P6),
 * baseSha ancestry & strict fast-forward checkpoints (P7),
 * two-phase BEGIN IMMEDIATE epoch CAS & merge/janitor compatibility (P8),
 * remote watchdog order-before-done, specRoundCodePaths, integrity vs transport split,
 * threads.output reporting & idempotent tracker bridge (P9).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { ExperimentalHostRpcContext } from "@get-bb/plugin-sdk/host";
import { makeTempDir } from "./helpers/temp.js";
import { createWorkerHostRuntime } from "../src/host.js";
import {
  BUNDLE_CHUNK_BYTES,
  WORKER_POOL_PROTOCOL_VERSION,
  formatQuarantineRef,
  sha256Hex,
  type WorkerHeartbeatResponse,
} from "../src/worker-pool-contract.js";
import {
  WorkerPoolHealth,
  type WorkerPoolHostClient,
} from "../src/worker-pool.js";
import {
  createRemoteSandboxProber,
  probeSandboxForTarget,
} from "../src/zero-leak-sandbox.js";
import {
  cleanupRemoteDelegationBestEffort,
  formatRemoteEpochBranch,
  prepareRemoteDelegation,
  pullRemoteDelegationIntoQuarantine,
  reportRemoteDelegationToTracker,
  runGitAsync,
  startDelegationCheckpointLoop,
} from "../src/remote-delegate.js";
import { withPublicSha } from "../src/public-egress.js";
import { buildSeedPrompt, dispatchToRoute, type DispatchStepsDeps } from "../src/delegate.js";
import { runMerge, type MergeDeps } from "../src/merge.js";
import { createJanitor } from "../src/janitor.js";
import { createCmd } from "../src/cmd.js";
import { createWatchdog, type WatchdogDeps } from "../src/watchdog.js";
import { parsePolicy } from "../src/policy.js";
import { compileRolePackFiles, installRolePackRevision } from "../src/role-packs.js";
import { DelegationStore, JanitorStore, MIGRATIONS } from "../src/store.js";
import type { BbCli } from "../src/bb-cli.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test Agent",
  GIT_AUTHOR_EMAIL: "agent@example.invalid",
  GIT_COMMITTER_NAME: "Test Agent",
  GIT_COMMITTER_EMAIL: "agent@example.invalid",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: GIT_ENV,
  }).trim();
}

function initRepo(dir: string, branch = "main"): string {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch, dir], { env: GIT_ENV });
  git(dir, ["config", "user.email", "agent@example.invalid"]);
  git(dir, ["config", "user.name", "Test Agent"]);
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function commitFile(
  repo: string,
  relPath: string,
  content: string,
  msg = `add ${relPath}`,
): string {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  git(repo, ["add", relPath]);
  git(repo, [
    "-c",
    "user.name=Test Agent",
    "-c",
    "user.email=agent@example.invalid",
    "commit",
    "-q",
    "-m",
    msg,
  ]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function initStore(): {
  db: InstanceType<typeof Database>;
  store: DelegationStore;
  janitorStore: JanitorStore;
} {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return {
    db,
    store: new DelegationStore(db),
    janitorStore: new JanitorStore(db),
  };
}

function makeFakeHostContext(dataDir: string, tempDir: string): ExperimentalHostRpcContext {
  return {
    experimental_paths: { dataDir, tempDir },
    experimental_retainWorker: () => ({ dispose: async () => {} }),
    lifecycle: { signal: new AbortController().signal },
  } as unknown as ExperimentalHostRpcContext;
}

function healthyHeartbeat(
  bootId: string,
  over: Partial<WorkerHeartbeatResponse> = {},
): WorkerHeartbeatResponse {
  return {
    protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
    sandbox_boot_id: bootId,
    runtimeAlive: true,
    bwrapAvailable: true,
    freeRamMb: 8192,
    guestFreeDiskMb: 40_960,
    hostBackingFreeDiskMb: null,
    effectiveFreeDiskMb: 40_960,
    hostBackingDiskError: null,
    nodeVersion: process.version,
    arch: process.arch,
    activeCheckLeases: 0,
    ...over,
  };
}

function makeWorkerHostClient(
  hosts: Record<
    string,
    {
      runtime: ReturnType<typeof createWorkerHostRuntime>;
      ctx: ExperimentalHostRpcContext;
      bootId?: string;
    }
  >,
  opts: {
    onCall?: (method: string, hostId: string, input: unknown) => void;
    intercept?: (
      method: string,
      hostId: string,
      input: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>;
  } = {},
): WorkerPoolHostClient {
  return {
    call: async (method, input, options) => {
      const m = String(method);
      opts.onCall?.(m, options.hostId, input);
      const entry = hosts[options.hostId];
      if (!entry) throw new Error(`host not found: ${options.hostId}`);
      const run = async () => {
        if (m === "worker-pool.ping") {
          const boot = entry.bootId ?? (await entry.runtime.getSandboxBootId());
          return healthyHeartbeat(boot);
        }
        const handler = (entry.runtime.handlers as Record<string, Function>)[m];
        if (!handler) throw new Error(`missing handler ${m}`);
        return handler(input, entry.ctx);
      };
      if (opts.intercept) {
        return (await opts.intercept(m, options.hostId, input, run)) as never;
      }
      return (await run()) as never;
    },
  };
}

function makePoolConfig(
  nodes: Array<{
    id: string;
    hostId: string;
    maxCheckSlots?: number;
    maxDelegateSlots?: number;
    enabled?: boolean;
    draining?: boolean;
  }>,
  bundleMaxBytes = 268_435_456,
): string {
  return JSON.stringify({
    enabled: true,
    bundleMaxBytes,
    nodes: nodes.map((n) => ({
      id: n.id,
      hostId: n.hostId,
      enabled: n.enabled ?? true,
      draining: n.draining ?? false,
      maxCheckSlots: n.maxCheckSlots ?? 1,
      maxDelegateSlots: n.maxDelegateSlots ?? 2,
    })),
  });
}

test("PLUG-539 (CR5) remote review checks the pin and snapshot before accepting a verdict or a second miss", async (t) => {
  const cases = [
    { name: "accepts spec review", contract: true },
    { name: "rejects a bundle in read-only review", bundle: true, reason: "commit-forbidden" },
    { name: "rejects measured head after a bundle error", moved: true, error: "bundle-too-large", reason: "commit-forbidden" },
    { name: "logs a second miss on the anchor", noVerdict: true },
    { name: "rejects a second miss off the anchor", moved: true, noVerdict: true, reason: "commit-forbidden" },
    { name: "refuses a missing revision before pulling", missingRevision: true, reason: "unverifiable" },
    { name: "refuses a mismatched anchor before pulling", differentBase: true, reason: "unverifiable" },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const repo = join(makeTempDir("orch-remote-role-"), "repo");
      const anchor = initRepo(repo);
      const specSha = commitFile(repo, "docs/specs/example.md", "# Example specification\n");
      const { db, store } = initStore();
      const taskKey = "TST-71";
      const threadId = "thr_review";
      const row = store.insert({
        taskKey, coordinatorThreadId: "thr_coord", projectId: "proj_demo",
        level: "review", route: "r", preset: "p", provider: "codex",
        attach: JSON.stringify({ kind: "spec_review", repo, baseSha: anchor, headSha: specSha }),
      });
      store.setThreadInfo(row.id, threadId);
      store.setStatus(row.id, "running");
      store.allocateRemoteEpoch({
        taskKey, delegationId: row.id, hostId: "worker-demo", nodeId: "worker-demo",
        baseSha: fixture.differentBase ? specSha : anchor,
      });
      const compiled = compileRolePackFiles(new Map([["ROLE.md", Buffer.from(
        "---\nid: syn-review\nname: Review\ndescription: Check specifications\nextends: auditor\n---\nReview the specification.\n",
      )]]), { scope: "*" });
      assert.ok(compiled.ok);
      const { revId } = installRolePackRevision(store, compiled.compiled, { scope: "*", sourceKind: "test" });
      db.prepare("UPDATE delegations SET role_pack = 'syn-review', role_pack_rev = ?, role_pack_base_sha = ? WHERE id = ?")
        .run(fixture.missingRevision ? revId + 1 : revId, anchor, row.id);
      if (fixture.noVerdict) store.setVerdictNudge(row.id, 0);

      const snapshotMethods: string[] = [];
      const hostClient: WorkerPoolHostClient = {
        async call(method) {
          if (method === "worker-pool.ping") return healthyHeartbeat("boot-demo") as never;
          if (method === "worker-pool.pullSnapshot") {
            snapshotMethods.push(String(method));
            assert.equal(store.get(row.id)?.status, "running");
            assert.equal(store.listEvents("review.verdict").length, 0);
            return {
              ok: !fixture.error, errorCode: fixture.error, hasBundle: !!fixture.bundle,
              headSha: fixture.moved ? specSha : anchor,
              protocolVersion: WORKER_POOL_PROTOCOL_VERSION, sandboxBootId: "boot-demo",
            } as never;
          }
          return {} as never;
        },
      };
      const pool = new WorkerPoolHealth({
        hostClient,
        readAcceptedPoolRaw: () => makePoolConfig([{ id: "worker-demo", hostId: "worker-demo" }]),
        readAcceptedAllowRaw: () => JSON.stringify({ proj_demo: true }),
      });
      await pool.pingNode("worker-demo");
      const policy = parsePolicy(JSON.stringify({
        version: 1, levels: { review: { chain: ["r"] } },
        routes: { r: { preset: "p", provider: "codex" } },
      }), new Set(["p"])).policy;
      const messages: string[] = [];
      const at = Date.now();
      const wd = createWatchdog({
        store, workerPoolHealth: pool, resolveRepoRoot: async () => repo,
        approvalMode: () => "auto", workGraphMode: () => "strict", cmd: createCmd(),
        bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) },
        loadPolicy: async () => ({ policy, unavailableRoutes: [], warnings: [], errors: [] }),
        enqueue: async (fn) => fn(),
        dispatch: async () => { throw new Error("review must not be reissued"); },
        finalize: async () => ({ status: "running", setupErrors: [] }),
        retrySetup: async () => [],
        threads: {
          get: async ({ threadId: id }) => ({ id, status: "idle" }),
          events: { list: async ({ afterSeq, types, order }) => {
            const journal = [
              { seq: 1, type: "turn/started", createdAt: at - 1000, data: {} },
              { seq: 2, type: "turn/completed", createdAt: at, data: {} },
            ].filter((event) =>
              (afterSeq === undefined || event.seq > Number(afterSeq)) &&
              (!types?.length || types.includes(event.type)),
            );
            return order === "desc" ? journal.reverse() : journal;
          } },
          queuedMessages: { list: async () => [], delete: async () => ({}) },
          output: async () => ({ output: fixture.noVerdict ? "Review text" : '{"verdict":"OK","blockers":0}' }),
          send: async ({ input }) => {
            messages.push(JSON.stringify(input));
            return {};
          },
          stop: async () => ({}), update: async () => ({}),
        },
      });
      try {
        await wd.onThreadIdle({ id: threadId, status: "idle" });
        const final = store.get(row.id)!;
        assert.equal(final.status, fixture.reason ? "failed" : "done", final.setup_errors);
        assert.equal(final.result_sha, null);
        assert.equal(snapshotMethods.length, fixture.missingRevision || fixture.differentBase ? 0 : 1);
        assert.equal(store.listEvents("review.verdict").length, fixture.contract ? 1 : 0);
        assert.equal(store.getSpecContract(taskKey)?.spec_sha ?? null, fixture.contract ? specSha : null);
        assert.equal(final.spec_contract_at != null, !!fixture.contract);
        assert.equal(store.delegationsByTask(taskKey).length, 1);
        if (fixture.reason) {
          assert.match(final.setup_errors, /excluded:role-path-violation/);
          assert.match(final.setup_errors, new RegExp(fixture.reason));
        }
        assert.equal(
          messages.filter((msg) => msg.includes("без вердикта")).length,
          fixture.noVerdict && !fixture.reason ? 1 : 0,
        );
      } finally {
        await wd.stopAllRemoteCheckpoints();
        db.close();
      }
    });
  }
});

test("PLUG-486 (P4) prepareDelegation materializes persistent dataDir workspace without origin url or hooks, spawns unmanaged host environment and tracks delegateSlots idempotently across exits and reload", async () => {
  const tmp = makeTempDir("orch-p4-");
  const repo = join(tmp, "canonical");
  const baseSha = initRepo(repo);
  // Create a continuation branch to test `continueFrom` branch-name resolution
  git(repo, ["checkout", "-q", "-b", "prev-round"]);
  const contSha = commitFile(repo, "src/prev.ts", "export const prev = 1;\n");
  git(repo, ["checkout", "-q", "main"]);
  // Create an unrelated commit for contractBaseSha outside chain check
  git(repo, ["checkout", "-q", "--orphan", "other-root"]);
  git(repo, ["rm", "-rf", "-q", "."]);
  const unrelatedSha = commitFile(repo, "other.md", "# other\n");
  git(repo, ["checkout", "-q", "main"]);

  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-tmp");
  const runtime = createWorkerHostRuntime({
    kernelBootId: "k4",
    daemonInstanceId: "d4",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);
  const rpcLog: string[] = [];
  const hostClient = makeWorkerHostClient(
    { "worker-a": { runtime, ctx } },
    { onCall: (m) => rpcLog.push(m) },
  );

  const { db, store } = initStore();
  try {
    let mono = 10_000;
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1, maxDelegateSlots: 1 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      listActiveRemoteDelegations: () => store.listActiveRemoteDelegations(),
      monotonicNowMs: () => mono,
    });
    await pool.pingNode("worker-a");
    rpcLog.length = 0;

    const remoteProber = createRemoteSandboxProber(pool);
    const probeRemote = (t: { targetHostId: string; projectId: string | null; bypassCache: boolean }) =>
      probeSandboxForTarget(t, "primary-host", undefined, { remoteProber });

    // (a1) !QUARANTINE_TASK_KEY_RE -> local path with 0 RPC
    const badKeyRow = store.insert({
      taskKey: "bad_key_1",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    const resBadKey = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: badKeyRow.id,
      taskKey: "bad_key_1",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: probeRemote,
    });
    assert.equal(resBadKey.mode, "local");
    assert.equal(resBadKey.reason, "task-key-not-quarantine-safe");
    assert.equal(rpcLog.length, 0);

    // (a2) contractBaseSha outside chain -> local path with 0 RPC
    const badCbRow = store.insert({
      taskKey: "PLUG-401",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "review",
      route: "r",
      preset: "p",
      provider: "p",
    });
    const resBadCb = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: badCbRow.id,
      taskKey: "PLUG-401",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      contractBaseSha: unrelatedSha,
      probeRemoteSandbox: probeRemote,
    });
    assert.equal(resBadCb.mode, "local");
    assert.equal(resBadCb.reason, "contract-base-not-in-chain");
    assert.equal(rpcLog.length, 0);

    // (g1 / spec_review note 1) Full checkSlot makes node state "busy", yet delegateSlot is still acquired!
    const checkSlot = pool.tryAcquireCheckSlot();
    assert.ok(checkSlot, "checkSlot acquired");
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "busy");

    // (a3 + b) Branch name `continueFrom` resolved to 40-hex contSha, delivered via streamGitBundle,
    // materialized strictly inside dataDir (NOT tempDir) without origin url or hooks
    const row = store.insert({
      taskKey: "PLUG-402",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-402",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      continueFrom: "prev-round",
      targetBranch: "main",
      probeRemoteSandbox: probeRemote,
    });
    checkSlot.release();

    assert.equal(prep.mode, "remote");
    assert.equal(prep.continueFromSha, contSha);
    assert.equal(prep.epoch, 1);
    assert.ok(
      prep.workspacePath.startsWith(join(dataDir, "worker-pool", "delegations")),
      `workspace must be under dataDir, got ${prep.workspacePath}`,
    );
    assert.ok(
      !prep.workspacePath.startsWith(tempDir),
      "workspace must NEVER live under tempDir",
    );
    assert.equal(git(prep.workspacePath, ["rev-parse", "HEAD"]), contSha);
    assert.equal(
      git(prep.workspacePath, ["symbolic-ref", "--short", "HEAD"]),
      `bb/plug-402-d${row.id}/a1`,
    );
    // remote.origin.url & pushurl removed
    assert.throws(() => git(prep.workspacePath, ["config", "--get", "remote.origin.url"]));
    assert.throws(() => git(prep.workspacePath, ["config", "--get", "remote.origin.pushurl"]));
    assert.equal(git(prep.workspacePath, ["config", "--get", "gc.auto"]), "0");
    // No post-commit or pre-push hooks installed
    const hooksDir = join(prep.workspacePath, ".git", "hooks");
    const hookFiles = existsSync(hooksDir) ? readdirSync(hooksDir) : [];
    assert.ok(!hookFiles.includes("post-commit"), "no post-commit hook on worker");
    assert.ok(!hookFiles.includes("pre-push"), "no pre-push hook on worker");

    // Second prepareDelegation for same (delegationId, epoch) fails closed with workspace-already-exists
    const dupRes = await runtime.handlers["worker-pool.prepareDelegation"](
      {
        delegationId: row.id,
        taskKey: "PLUG-402",
        epoch: 1,
        repoKey: sha256Hex("proj_a:repo"),
        baseSha,
        branchName: `bb/plug-402-d${row.id}/a1`,
      },
      ctx,
    );
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.errorCode, "workspace-already-exists");

    // (g2) Idempotent delegateSlots + reloadConfig recovery from SQLite without oversubscription
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);
    // Re-acquiring for the SAME delegationId is idempotent (still 1 slot)
    const idem = pool.acquireDelegateNode(row.id);
    assert.equal(idem?.node.id, "worker-a");
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);
    // Another delegation cannot oversubscribe maxDelegateSlots=1
    assert.equal(pool.acquireDelegateNode(row.id + 999), null);
    // reloadConfig() restores active delegateSlots from SQLite (no reset to 0!)
    pool.reloadConfig();
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);
    assert.equal(pool.acquireDelegateNode(row.id + 999), null);
    // Releasing slot frees it idempotently (double release safe)
    assert.equal(pool.releaseDelegateSlot(row.id), true);
    assert.equal(pool.releaseDelegateSlot(row.id), false);
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 0);
    store.setStatus(row.id, "done");

    // (c) End-to-end dispatchToRoute spawns `{ type: "host", hostId, workspace: { type: "unmanaged", path } }`
    // and releases slot if spawn throws!
    const policyText = JSON.stringify({
      version: 1,
      levels: { simple: { chain: ["r"] } },
      routes: { r: { preset: "p", provider: "codex" } },
    });
    const policy = parsePolicy(policyText, new Set(["p"])).policy!;
    const spawnCalls: Array<{ environment: unknown; prompt: string; pluginMetadata?: Record<string, unknown> }> = [];
    let shouldFailSpawn = false;
    const bbCli: BbCli = {
      run: async (args) => {
        if (args[0] === "tasks" && args[1] === "preset" && args[2] === "list") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              presets: [
                {
                  name: "p",
                  providerId: "codex",
                  environmentKind: "project-default",
                },
              ],
            }),
            stderr: "",
          };
        }
        if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              preset: {
                name: "p",
                providerId: "codex",
                permissionMode: "full_access",
                environmentKind: "project-default",
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "tasks" && args[1] === "show") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              task: { id: "t1", key: args[2], title: "Remote test", status: "in_progress" },
              project: { name: "Demo", linkedBbProjectId: "proj_a" },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };
    const stepsDeps: DispatchStepsDeps = {
      store,
      bbCli,
      threads: {
        spawn: async (a) => {
          spawnCalls.push({
            environment: a.environment,
            prompt: a.prompt,
            pluginMetadata: a.pluginMetadata,
          });
          if (shouldFailSpawn) throw new Error("spawn boom");
          return { id: "thr_r1" };
        },
        list: async () => [],
        update: async () => ({}),
        stop: async () => ({}),
      },
      primaryHostId: async () => "primary-host",
      localHostId: async () => "primary-host",
      policy: () => policy,
      repoRoot: repo,
      workerPoolHealth: pool,
    };

    // Spawn failure releases slot cleanly
    shouldFailSpawn = true;
    const failRow = store.insert({
      taskKey: "PLUG-403",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "codex",
    });
    await assert.rejects(() => dispatchToRoute(failRow, {}, stepsDeps));
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 0, "slot released on spawn error");
    store.setStatus(failRow.id, "failed");

    // Successful spawn passes exact unmanaged host environment & remoteWorker prompt
    shouldFailSpawn = false;
    spawnCalls.length = 0;
    const okRow = store.insert({
      taskKey: "PLUG-404",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "codex",
    });
    let startedCalled = false;
    const okRes = await dispatchToRoute(
      okRow,
      {},
      { ...stepsDeps, onRemoteDelegationStarted: () => { startedCalled = true; } },
    );
    assert.equal(okRes.status, "running");
    assert.equal(okRes.threadId, "thr_r1");
    assert.equal(startedCalled, true);
    assert.equal(spawnCalls.length, 1);
    const envArg = spawnCalls[0]!.environment as {
      type: string;
      hostId: string;
      workspace: { type: string; path: string };
    };
    assert.equal(envArg.type, "host");
    assert.equal(envArg.hostId, "worker-a");
    assert.equal(envArg.workspace.type, "unmanaged");
    assert.ok(envArg.workspace.path.startsWith(join(dataDir, "worker-pool", "delegations")));
    assert.equal(spawnCalls[0]!.pluginMetadata?.remoteHostId, "worker-a");
    assert.equal(spawnCalls[0]!.pluginMetadata?.remoteEpoch, 1);
    assert.match(spawnCalls[0]!.prompt, /Do NOT run bb tasks, bb thread, or git push/);

    // Hook store.onDelegationFinished to verify automatic slot release on terminal transition
    store.onDelegationFinished = (id) => pool.releaseDelegateSlot(id);
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);
    store.setStatus(okRow.id, "done");
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 0);
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 (P5) worker restart wiping tempDir preserves agent commits in dataDir delegation workspace for subsequent server pull", async () => {
  const tmp = makeTempDir("orch-p5-");
  const repo = join(tmp, "canonical");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-tmp");
  const { db, store } = initStore();

  let runtime = createWorkerHostRuntime({
    kernelBootId: "k5",
    daemonInstanceId: "daemon-before-restart",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  let ctx = makeFakeHostContext(dataDir, tempDir);
  const hosts = { "worker-a": { runtime, ctx } };
  const hostClient = makeWorkerHostClient(hosts);

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "worker-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    const row = store.insert({
      taskKey: "PLUG-501",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(row.id, "thr_e1");
    store.setStatus(row.id, "running");

    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-501",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep.mode, "remote");

    // Agent makes commits inside persistent dataDir workspace
    const c1 = commitFile(prep.workspacePath, "src/feature.ts", "export const v = 1;\n", "c1");
    const c2 = commitFile(prep.workspacePath, "src/feature.ts", "export const v = 2;\n", "c2");

    // Simulate full worker restart: dispose runtime, wipe tempDir completely, create new runtime with new boot_id
    await runtime.dispose();
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    runtime = createWorkerHostRuntime({
      kernelBootId: "k5",
      daemonInstanceId: "daemon-after-restart",
      probeBwrap: async () => true,
      probeSandboxDetailed: async () => ({
        available: true,
        stderr: "",
        loopbackIsolated: true,
      }),
    });
    ctx = makeFakeHostContext(dataDir, tempDir);
    hosts["worker-a"] = { runtime, ctx };

    assert.equal(existsSync(prep.workspacePath), true, "dataDir workspace survived restart");
    assert.equal(git(prep.workspacePath, ["rev-parse", "HEAD"]), c2);

    // Primary server pulls commits cleanly into quarantine & promotes to epoch branch
    const pull = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: row.id,
      taskKey: "PLUG-501",
      threadId: "thr_e1",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prep.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: true,
      isSpecOnly: false,
    });
    assert.equal(pull.ok, true, !pull.ok ? pull.message : "");
    assert.equal(pull.headSha, c2);
    assert.equal(pull.commits, 2);
    assert.equal(git(repo, ["rev-parse", `refs/heads/${pull.promotedBranch}`]), c2);
    assert.equal(git(repo, ["merge-base", "--is-ancestor", c1, c2]) || "ok", "ok");
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 (P6) server pull streams <=256KiB chunks into quarantine ref with transfer.fsckObjects=true, enforces bundleMaxBytes quota and cleans up", async () => {
  const tmp = makeTempDir("orch-p6-");
  const repo = join(tmp, "canonical");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-tmp");
  const pullTmpDir = join(tmp, "server-pull-tmp");
  const { db, store } = initStore();

  const runtime = createWorkerHostRuntime({
    kernelBootId: "k6",
    daemonInstanceId: "d6",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);

  const chunkSizes: number[] = [];
  let corruptBundleBytes = false;
  let corruptChecksum = false;
  const hostClient = makeWorkerHostClient(
    { "worker-a": { runtime, ctx } },
    {
      intercept: async (method, _hostId, input, next) => {
        const res = await next();
        if (method === "worker-pool.pullSnapshot" && corruptChecksum) {
          const r = res as Record<string, unknown>;
          return { ...r, totalSha256: "f".repeat(64) };
        }
        if (method === "worker-pool.pullBundleChunk") {
          const r = res as { dataBase64: string; ok: boolean; offset: number; eof: boolean; protocolVersion: number };
          const buf = Buffer.from(r.dataBase64, "base64");
          chunkSizes.push(buf.length);
          if (corruptBundleBytes && r.offset === 0 && buf.length > 16) {
            const bad = Buffer.from(buf);
            bad.write("CORRUPT-BUNDLE!!", 0);
            // Update snapshot sha? We test fsck by returning valid sha for corrupted bundle via a dedicated test below.
            return { ...r, dataBase64: bad.toString("base64") };
          }
        }
        return res;
      },
    },
  );

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "worker-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    const row = store.insert({
      taskKey: "PLUG-601",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(row.id, "thr_e6");
    store.setStatus(row.id, "running");

    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-601",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep.mode, "remote");

    // Create > 300 KiB incompressible-ish commit payload so bundle spans multiple <= 256 KiB chunks
    const lines: string[] = [];
    for (let i = 0; i < 6500; i++) {
      lines.push(`row-${i}-${sha256Hex(`payload-${i}`)}`);
    }
    const bigSha = commitFile(prep.workspacePath, "data/blob.txt", lines.join("\n"), "big payload");

    // Untracked node_modules must NOT count as dirty (PLUG-250)
    mkdirSync(join(prep.workspacePath, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(prep.workspacePath, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

    // (c1) bundleMaxBytes quota exceeded -> fail-closed `bundle-too-large`, refs/heads untouched
    const tooLarge = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: row.id,
      taskKey: "PLUG-601",
      threadId: "thr_e6",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prep.epoch,
      baseSha,
      bundleMaxBytes: 128,
      final: false,
      isSpecOnly: false,
      tempDir: pullTmpDir,
    });
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.kind, "integrity");
    assert.equal(tooLarge.code, "bundle-too-large");
    assert.equal(store.get(row.id)?.result_sha, null);

    // (c2) Checksum mismatch -> fail-closed `pull-checksum-mismatch`, temp file cleaned
    corruptChecksum = true;
    const badSum = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: row.id,
      taskKey: "PLUG-601",
      threadId: "thr_e6",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prep.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: false,
      isSpecOnly: false,
      tempDir: pullTmpDir,
    });
    corruptChecksum = false;
    assert.equal(badSum.ok, false);
    assert.equal(badSum.kind, "integrity");
    assert.equal(badSum.code, "pull-checksum-mismatch");
    assert.equal(store.get(row.id)?.result_sha, null);
    assert.deepEqual(existsSync(pullTmpDir) ? readdirSync(pullTmpDir) : [], [], "temp bundle cleaned");

    // (c3) Corrupted bundle matching sha256 -> git fetch fsck rejects with `quarantine-fsck-failed`
    const fakeCorruptPayload = Buffer.from("# v2 git bundle\nnot-a-valid-packfile\n", "utf8");
    const fakeCorruptClient: WorkerPoolHostClient = {
      call: async (method) => {
        if (method === "worker-pool.pullSnapshot") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            hasBundle: true,
            pullId: "pull-corrupt-1",
            headSha: bigSha,
            branchName: prep.workerBranch,
            bundleRef: "HEAD",
            dirty: false,
            dirtyFiles: [],
            dirtyTruncated: false,
            totalBytes: fakeCorruptPayload.length,
            totalSha256: sha256Hex(fakeCorruptPayload),
            sandboxBootId: "k6:d6",
          } as never;
        }
        if (method === "worker-pool.pullBundleChunk") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            offset: 0,
            dataBase64: fakeCorruptPayload.toString("base64"),
            eof: true,
          } as never;
        }
        if (method === "worker-pool.pullBundleClose") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, closed: true } as never;
        }
        throw new Error(`unexpected ${String(method)}`);
      },
    };
    const fsckFail = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient: fakeCorruptClient,
      repoPath: repo,
      delegationId: row.id,
      taskKey: "PLUG-601",
      threadId: "thr_e6",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prep.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: false,
      isSpecOnly: false,
      tempDir: pullTmpDir,
    });
    assert.equal(fsckFail.ok, false);
    assert.equal(fsckFail.kind, "integrity");
    assert.equal(fsckFail.code, "quarantine-fsck-failed");
    assert.equal(store.get(row.id)?.result_sha, null);

    // (a-b) Checkpoint loop with strict inFlight = 1 pulls multi-chunk <= 256 KiB bundle cleanly,
    // ignores untracked node_modules, and removes quarantine ref + temp bundle in finally
    chunkSizes.length = 0;
    let activeCount = 0;
    let maxConcurrent = 0;
    const loop = startDelegationCheckpointLoop({
      intervalMs: 60_000,
      runPull: async () => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        try {
          return await pullRemoteDelegationIntoQuarantine({
            store,
            hostClient,
            repoPath: repo,
            delegationId: row.id,
            taskKey: "PLUG-601",
            threadId: "thr_e6",
            hostId: "worker-a",
            nodeId: "worker-a",
            epoch: prep.epoch,
            baseSha,
            bundleMaxBytes: 10 * 1024 * 1024,
            final: false,
            isSpecOnly: false,
            tempDir: pullTmpDir,
          });
        } finally {
          activeCount -= 1;
        }
      },
    });
    const [r1, r2] = await Promise.all([loop.triggerNow(), loop.triggerNow()]);
    await loop.stopAndWait();
    assert.equal(maxConcurrent, 1, "strict inFlight = 1 on checkpoint loop");
    assert.ok(r1 && r1.ok, r1 && !r1.ok ? r1.message : "expected ok");
    assert.equal(r1, r2, "overlapping trigger shares single inFlight pull");
    assert.equal(r1.headSha, bigSha);
    assert.equal(r1.dirty, false, "untracked node_modules is excluded from dirty (PLUG-250)");
    assert.ok(chunkSizes.length >= 2, `expected multi-chunk transfer, got ${chunkSizes.length} chunks`);
    for (const sz of chunkSizes) {
      assert.ok(sz <= BUNDLE_CHUNK_BYTES, `chunk ${sz} exceeded ${BUNDLE_CHUNK_BYTES}`);
    }
    // Quarantine ref & temp bundle removed in finally
    const qRef = formatQuarantineRef("PLUG-601", prep.epoch);
    assert.throws(() => git(repo, ["rev-parse", "--verify", qRef]), "quarantine ref deleted in finally");
    assert.deepEqual(readdirSync(pullTmpDir), [], "local temp bundle deleted in finally");
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 (P7) quarantine enforces baseSha ancestry and rejects non-fast-forward checkpoint rewrite within same epoch", async () => {
  const tmp = makeTempDir("orch-p7-");
  const repo = join(tmp, "canonical");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-tmp");
  const { db, store } = initStore();

  const runtime = createWorkerHostRuntime({
    kernelBootId: "k7",
    daemonInstanceId: "d7",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);
  const hostClient = makeWorkerHostClient({ "worker-a": { runtime, ctx } });

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "worker-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    // (a) Unrelated history without baseSha as ancestor -> `quarantine-not-descendant-of-base`
    const rowUnrel = store.insert({
      taskKey: "PLUG-701",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(rowUnrel.id, "thr_e71");
    store.setStatus(rowUnrel.id, "running");
    const prepUnrel = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowUnrel.id,
      taskKey: "PLUG-701",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepUnrel.mode, "remote");
    git(prepUnrel.workspacePath, ["checkout", "-q", "--orphan", "rogue-branch"]);
    git(prepUnrel.workspacePath, ["rm", "-rf", "-q", "."]);
    commitFile(prepUnrel.workspacePath, "rogue.ts", "export const rogue = true;\n");

    const badAnc = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: rowUnrel.id,
      taskKey: "PLUG-701",
      threadId: "thr_e71",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prepUnrel.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: true,
      isSpecOnly: false,
    });
    assert.equal(badAnc.ok, false);
    assert.equal(badAnc.kind, "integrity");
    assert.equal(badAnc.code, "quarantine-not-descendant-of-base");
    pool.releaseDelegateSlot(rowUnrel.id);
    store.setStatus(rowUnrel.id, "failed");

    // (b-c) Checkpoint 1 fixes C1, amend produces C2' -> rejected `checkpoint-non-fast-forward`,
    // branch & result_sha preserve C1; resetting to C1 and committing linear C2 succeeds!
    const rowFf = store.insert({
      taskKey: "PLUG-702",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(rowFf.id, "thr_e72");
    store.setStatus(rowFf.id, "running");
    const prepFf = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowFf.id,
      taskKey: "PLUG-702",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepFf.mode, "remote");

    const c1 = commitFile(prepFf.workspacePath, "src/a.ts", "export const a = 1;\n", "C1");
    const cp1 = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: rowFf.id,
      taskKey: "PLUG-702",
      threadId: "thr_e72",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prepFf.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: false,
      isSpecOnly: false,
    });
    assert.equal(cp1.ok, true);
    assert.equal(cp1.headSha, c1);
    const branchRef = `refs/heads/${cp1.promotedBranch}`;
    assert.equal(git(repo, ["rev-parse", branchRef]), c1);
    assert.equal(store.get(rowFf.id)?.result_sha, c1);

    // Rewrite history with amend (C2' is NOT a descendant of C1)
    writeFileSync(join(prepFf.workspacePath, "src", "a.ts"), "export const a = 999;\n");
    git(prepFf.workspacePath, ["add", "src/a.ts"]);
    git(prepFf.workspacePath, [
      "-c",
      "user.name=Test Agent",
      "-c",
      "user.email=agent@example.invalid",
      "commit",
      "-q",
      "--amend",
      "-m",
      "C2-amended",
    ]);
    const c2Amended = git(prepFf.workspacePath, ["rev-parse", "HEAD"]);
    assert.notEqual(c2Amended, c1);

    const cp2Bad = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: rowFf.id,
      taskKey: "PLUG-702",
      threadId: "thr_e72",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prepFf.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: false,
      isSpecOnly: false,
    });
    assert.equal(cp2Bad.ok, false);
    assert.equal(cp2Bad.kind, "integrity");
    assert.equal(cp2Bad.code, "checkpoint-non-fast-forward");
    assert.equal(git(repo, ["rev-parse", branchRef]), c1, "branch preserved C1");
    assert.equal(store.get(rowFf.id)?.result_sha, c1, "result_sha preserved C1");

    // Restore C1 and make linear descendant C2 -> succeeds
    git(prepFf.workspacePath, ["reset", "--hard", c1]);
    const c2 = commitFile(prepFf.workspacePath, "src/b.ts", "export const b = 2;\n", "C2");
    const cp3Ok = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: rowFf.id,
      taskKey: "PLUG-702",
      threadId: "thr_e72",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prepFf.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: true,
      isSpecOnly: false,
    });
    assert.equal(cp3Ok.ok, true);
    assert.equal(cp3Ok.headSha, c2);
    assert.equal(cp3Ok.commits, 2);
    assert.equal(git(repo, ["rev-parse", branchRef]), c2);
    assert.equal(store.get(rowFf.id)?.result_sha, c2);
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 (P8) two-phase SQLite BEGIN IMMEDIATE epoch CAS promotes active a<N> branch, rejects late a<N-1> worker, supports runMerge after cleanupDelegation and stale-result on branch drift", async () => {
  const tmp = makeTempDir("orch-p8-");
  const repo = join(tmp, "canonical");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-tmp");
  const { db, store, janitorStore } = initStore();

  // (a) Verify append-only schema created `task_remote_epochs` and `delegations.remote_*`
  const epochCols = (
    db.prepare(`PRAGMA table_info(task_remote_epochs)`).all() as Array<{ name: string }>
  ).map((c) => c.name);
  assert.deepEqual(epochCols.sort(), [
    "active_delegation_id",
    "active_epoch",
    "active_host_id",
    "active_node_id",
    "base_sha",
    "last_pulled_sha",
    "promoted_branch",
    "promoting_sha",
    "task_key",
    "updated_at",
  ]);
  const delCols = (
    db.prepare(`PRAGMA table_info(delegations)`).all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const col of [
    "remote_host_id",
    "remote_node_id",
    "remote_epoch",
    "remote_workspace_path",
    "remote_base_sha",
    "remote_last_pulled_sha",
    "remote_boot_id",
  ]) {
    assert.ok(delCols.includes(col), `missing delegations.${col}`);
  }

  const runtime = createWorkerHostRuntime({
    kernelBootId: "k8",
    daemonInstanceId: "d8",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);
  const hostClient = makeWorkerHostClient({ "worker-a": { runtime, ctx } });

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 4 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    store.onDelegationFinished = (id) => pool.releaseDelegateSlot(id);
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    // Attempt 1 (epoch a1)
    const row1 = store.insert({
      taskKey: "PLUG-801",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(row1.id, "thr_e81");
    store.setStatus(row1.id, "running");
    const prep1 = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row1.id,
      taskKey: "PLUG-801",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep1.mode, "remote");
    assert.equal(prep1.epoch, 1);
    const shaA1 = commitFile(prep1.workspacePath, "src/a1.ts", "export const a1 = 1;\n");

    // Reissue to Attempt 2 (epoch a2) BEFORE a1 pulls!
    store.setStatus(row1.id, "reissued");
    pool.releaseDelegateSlot(row1.id);
    const row2 = store.insert({
      taskKey: "PLUG-801",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(row2.id, "thr_e82");
    store.setStatus(row2.id, "running");
    const prep2 = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row2.id,
      taskKey: "PLUG-801",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep2.mode, "remote");
    assert.equal(prep2.epoch, 2);
    const shaA2 = commitFile(prep2.workspacePath, "src/a2.ts", "export const a2 = 2;\n");

    // (b) Active epoch a2 promotes cleanly
    const pull2 = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: row2.id,
      taskKey: "PLUG-801",
      threadId: "thr_e82",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: 2,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: true,
      isSpecOnly: false,
    });
    assert.equal(pull2.ok, true);
    assert.equal(pull2.headSha, shaA2);
    const expectedBranch2 = formatRemoteEpochBranch("PLUG-801", "thr_e82", row2.id, 2).shortBranch;
    assert.equal(pull2.promotedBranch, expectedBranch2);
    assert.equal(git(repo, ["rev-parse", `refs/heads/${expectedBranch2}`]), shaA2);

    // (c) Late worker a1 rejected fail-closed `stale-epoch` with `worker-pool.stale-epoch-rejected` event
    const events: string[] = [];
    const pull1Late = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: row1.id,
      taskKey: "PLUG-801",
      threadId: "thr_e81",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: 1,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: true,
      isSpecOnly: false,
      recordEvent: (kind) => events.push(kind),
    });
    assert.equal(pull1Late.ok, false);
    assert.equal(pull1Late.kind, "stale-epoch");
    assert.equal(pull1Late.code, "stale-epoch");
    assert.ok(events.includes("worker-pool.stale-epoch-rejected"));
    // Active a2 branch & result_sha untouched
    assert.equal(git(repo, ["rev-parse", `refs/heads/${expectedBranch2}`]), shaA2);
    assert.equal(store.get(row2.id)?.result_sha, shaA2);
    assert.equal(store.get(row1.id)?.result_sha, null);
    assert.throws(() =>
      git(repo, ["rev-parse", "--verify", formatQuarantineRef("PLUG-801", 1)]),
    );

    // Phase 3 mid-flight race: epoch closed between Phase 2 git update-ref and Phase 3 commit -> stale-epoch & ref reverted
    const rowRace = store.insert({
      taskKey: "PLUG-802",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setThreadInfo(rowRace.id, "thr_e83");
    store.setStatus(rowRace.id, "running");
    const prepRace = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowRace.id,
      taskKey: "PLUG-802",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepRace.mode, "remote");
    commitFile(prepRace.workspacePath, "src/race.ts", "export const r = 1;\n");
    const racePull = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: rowRace.id,
      taskKey: "PLUG-802",
      threadId: "thr_e83",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prepRace.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: true,
      isSpecOnly: false,
      onBeforeCommitCas: () => {
        store.closeRemoteEpoch("PLUG-802");
      },
    });
    assert.equal(racePull.ok, false);
    assert.equal(racePull.kind, "stale-epoch");
    const raceBranch = formatRemoteEpochBranch("PLUG-802", "thr_e83", rowRace.id, prepRace.epoch).ref;
    assert.throws(() => git(repo, ["rev-parse", "--verify", raceBranch]), "stale Phase 2 branch reverted");

    // (d1) Cleanup remote workspace on worker, then runMerge succeeds with 0 calls to deps.environment*!
    store.setStatus(row2.id, "done");
    const cleaned = await cleanupRemoteDelegationBestEffort(hostClient, {
      hostId: "worker-a",
      delegationId: row2.id,
      epoch: 2,
    });
    assert.equal(cleaned, true);
    assert.equal(existsSync(prep2.workspacePath), false);

    // Prepare coordinator branch `work` in canonical repo for runMerge
    git(repo, ["checkout", "-q", "-b", "work"]);
    store.setThreadRole("thr_c", "orchestrator", "owner");
    let executorEnvLookupCalls = 0;
    const mergeDeps: MergeDeps = {
      store,
      bbCli: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      threads: { send: async () => ({}) },
      delegate: async () => ({ delegationId: 0, threadId: null }),
      environment: async (threadId) => {
        if (threadId === "thr_c") return { path: repo };
        executorEnvLookupCalls += 1;
        throw new Error(`deps.environment MUST NOT be called for remote executor ${threadId}`);
      },
      environmentById: async () => {
        executorEnvLookupCalls += 1;
        throw new Error("deps.environmentById MUST NOT be called for remote delegations");
      },
      git: async (cwd, args) => {
        try {
          const out = execFileSync("git", ["-C", cwd, ...args], {
            encoding: "utf8",
            env: GIT_ENV,
          });
          return { exitCode: 0, stdout: out, stderr: "" };
        } catch (e: unknown) {
          const err = e as { status?: number; stdout?: string; stderr?: string };
          return {
            exitCode: err.status ?? 1,
            stdout: String(err.stdout ?? ""),
            stderr: String(err.stderr ?? ""),
          };
        }
      },
      isExecutorLevel: () => true,
    };

    // First test stale-result when promoted branch drifted from resultSha
    const driftedSha = commitFile(repo, "src/drift-tmp.ts", "export const d = 1;\n");
    git(repo, ["reset", "--hard", baseSha]);
    git(repo, ["update-ref", `refs/heads/${expectedBranch2}`, driftedSha]);
    await assert.rejects(
      () => runMerge({ ref: "PLUG-801", into: "work", callerThreadId: "thr_c" }, mergeDeps),
      (err: unknown) => (err as { code?: string })?.code === "stale-result",
    );
    assert.equal(executorEnvLookupCalls, 0, "0 executor environment lookups on stale-result");

    // Restore branch to shaA2 (and expire synthetic drift reflog entry) -> runMerge succeeds cleanly!
    git(repo, ["update-ref", "-d", `refs/heads/${expectedBranch2}`]);
    git(repo, ["update-ref", `refs/heads/${expectedBranch2}`, shaA2]);
    const merged = await runMerge(
      { ref: "PLUG-801", into: "work", callerThreadId: "thr_c" },
      mergeDeps,
    );
    assert.equal("mergeStatus" in merged && merged.mergeStatus, "merged");
    assert.equal(executorEnvLookupCalls, 0, "0 executor environment lookups during remote runMerge");
    assert.equal(existsSync(join(repo, "src", "a2.ts")), true);

    // (d2) janitor.ts skips remote delegation environmentId from local env sweep while keeping canonical branch
    const originBare = join(tmp, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", originBare], { env: GIT_ENV });
    git(repo, ["remote", "add", "origin", originBare]);
    git(repo, ["push", "-q", "origin", "work"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    db.prepare(`UPDATE delegations SET result_env_id = 'env_r1' WHERE id = ?`).run(row2.id);
    let janitorEnvLookups = 0;
    const janitor = createJanitor({
      store,
      janitor: janitorStore,
      bbCli: {
        run: async (args: string[]) => {
          if (args[0] === "environment") {
            janitorEnvLookups += 1;
            return { exitCode: 1, stdout: "", stderr: "should not look up remote env" };
          }
          return { exitCode: 0, stdout: "[]", stderr: "" };
        },
      },
      cmd: createCmd(),
      threads: {
        list: async () => [
          { id: "thr_e82", environmentId: "env_r1", archivedAt: Date.now(), deletedAt: null },
        ],
        archive: async () => ({}),
      },
      config: () => ({
        config: {
          enabled: true,
          mode: "report",
          intervalHours: 24,
          mergedRetentionHours: 24,
          unmergedRetentionDays: 7,
          keepCount: 0,
          protectedBranches: ["main", "master", "work"],
          excludeProjects: [],
        },
        errors: [],
      }),
      now: () => Date.now(),
    } as never);
    const cleanupRes = await janitor.taskCleanup({
      taskKey: "PLUG-801",
      repoPath: repo,
      publishedSha,
      targetBranch: "work",
    });
    assert.equal(cleanupRes.blocked, undefined);
    assert.equal(janitorEnvLookups, 0, "janitor must NOT inspect remote delegation environmentId locally");
    assert.equal(
      cleanupRes.branchesRemoved,
      1,
      "janitor still tracks and cleans canonical remote branch in branchSet",
    );
    void shaA1;
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 (P9) remote watchdog pulls and runs specRoundCodePaths before done, splits integrity vs transport failures, reports via threads.output and updates tracker idempotently", async () => {
  // (a) buildSeedPrompt replaces bb tasks CLI with final-response contract when remoteWorker: true
  const remotePrompt = buildSeedPrompt({
    task: { key: "PLUG-901", title: "Remote task", description: "Do work" },
    project: { name: "Demo", linkedBbProjectId: "proj_a" },
    subtasks: [],
    attachments: [],
    recentComments: [],
    remoteWorker: true,
  });
  assert.match(remotePrompt, /Do NOT run bb tasks, bb thread, or git push/);
  assert.doesNotMatch(remotePrompt, /bb tasks comment PLUG-901/);
  assert.doesNotMatch(remotePrompt, /bb tasks update PLUG-901 --status in_review/);

  const localPrompt = buildSeedPrompt({
    task: { key: "PLUG-901", title: "Local task", description: "Do work" },
    project: { name: "Demo", linkedBbProjectId: "proj_a" },
    subtasks: [],
    attachments: [],
    recentComments: [],
  });
  assert.match(localPrompt, /bb tasks comment PLUG-901/);

  const tmp = makeTempDir("orch-p9-");
  const repo = join(tmp, "canonical");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-tmp");
  const { db, store } = initStore();

  const runtime = createWorkerHostRuntime({
    kernelBootId: "k9",
    daemonInstanceId: "d9",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);

  let failTransport = false;
  let forceCorruptChecksum = false;
  let cleanupCalls = 0;
  const hostClient = makeWorkerHostClient(
    { "worker-a": { runtime, ctx } },
    {
      intercept: async (method, _hostId, _input, next) => {
        if (method === "worker-pool.cleanupDelegation") {
          cleanupCalls += 1;
        }
        if (failTransport && method === "worker-pool.pullSnapshot") {
          throw new Error("ETIMEDOUT: bb.host channel dropped");
        }
        const res = await next();
        if (forceCorruptChecksum && method === "worker-pool.pullSnapshot") {
          return { ...(res as Record<string, unknown>), totalSha256: "0".repeat(64) };
        }
        return res;
      },
    },
  );

  let monoNow = 10_000;
  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 4 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    store.onDelegationFinished = (id) => pool.releaseDelegateSlot(id);
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        levels: {
          simple: { chain: ["r1", "r2"], autoFallback: true },
          spec: { chain: ["r1"], autoFallback: true },
          review: { chain: ["r1"], autoFallback: false },
        },
        routes: {
          r1: { preset: "p1", provider: "codex" },
          r2: { preset: "p2", provider: "codex" },
        },
      }),
      new Set(["p1", "p2"]),
    ).policy!;

    const trackerComments: string[] = [];
    const trackerUpdates: string[] = [];
    let taskStatus = "in_progress";
    const bbCli: BbCli = {
      run: async (args) => {
        if (args[0] === "tasks" && args[1] === "comment") {
          trackerComments.push(args.join(" "));
          return { exitCode: 0, stdout: "{}", stderr: "" };
        }
        if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              preset: {
                name: "p",
                providerId: "codex",
                permissionMode: "full_access",
                environmentKind: "project-default",
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "tasks" && args[1] === "show") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ task: { key: args[2], status: taskStatus } }),
            stderr: "",
          };
        }
        if (args[0] === "tasks" && args[1] === "update") {
          trackerUpdates.push(args.join(" "));
          if (args.includes("in_review")) taskStatus = "in_review";
          return { exitCode: 0, stdout: "{}", stderr: "" };
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };

    let localRoundEnvCalls = 0;
    let reissuedDispatches = 0;
    const threadOutputs = new Map<string, string>();
    const wdDeps: WatchdogDeps = {
      store,
      bbCli,
      workerPoolHealth: pool,
      resolveRepoRoot: async () => repo,
      loadPolicy: async () => ({ policy, unavailableRoutes: [], warnings: [], errors: [] }),
      policy: () => policy,
      enqueue: async (fn) => fn(),
      dispatch: async () => {
        reissuedDispatches += 1;
        return { threadId: "thr_r2", status: "running", setupErrors: [] };
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      round: {
        environment: async () => {
          localRoundEnvCalls += 1;
          throw new Error("local deps.round.environment MUST NOT run for remote rows");
        },
        git: async () => {
          throw new Error("local deps.round.git MUST NOT run for remote rows");
        },
        gitResult: async () => {
          throw new Error("local deps.round.gitResult MUST NOT run for remote rows");
        },
      },
      threads: {
        get: async ({ threadId }) => ({ id: threadId, status: "idle" }),
        events: {
          list: async (args) => {
            const nowTs = Date.now();
            const all = [
              { seq: 1, type: "turn/started", createdAt: nowTs - 1000, data: {} },
              { seq: 2, type: "turn/completed", createdAt: nowTs, data: {} },
            ];
            let filtered = all;
            if (args.afterSeq !== undefined) {
              const after = Number(args.afterSeq);
              filtered = filtered.filter((e) => e.seq > after);
            }
            if (args.types && args.types.length > 0) {
              filtered = filtered.filter((e) => args.types!.includes(e.type));
            }
            if (args.order === "desc") {
              filtered = [...filtered].reverse();
            }
            return filtered;
          },
        },
        queuedMessages: {
          list: async () => [],
          delete: async () => ({}),
        },
        output: async ({ threadId }) => ({
          output: threadOutputs.get(threadId) ?? "Completed task cleanly.",
        }),
        send: async () => ({}),
        stop: async () => ({}),
        update: async () => ({}),
      },
    };
    const wd = createWatchdog(wdDeps);

    // ── Case 1: Normal remote completion -> pull BEFORE done, tracker comment + in_review, idempotent, cleanup
    const rowOk = store.insert({
      taskKey: "PLUG-901",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowOk.id, "thr_e91");
    store.setStatus(rowOk.id, "running");
    const prepOk = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowOk.id,
      taskKey: "PLUG-901",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepOk.mode, "remote");
    const okSha = commitFile(prepOk.workspacePath, "plugins/bb-plugin-demo/index.ts", "export const x = 1;\n");
    threadOutputs.set("thr_e91", "Implemented feature and ran tests: all green.");

    await wd.onThreadIdle({ id: "thr_e91", status: "idle" });

    const doneRow = store.get(rowOk.id)!;
    assert.equal(doneRow.status, "done");
    assert.equal(doneRow.result_sha, okSha);
    assert.equal(doneRow.result_commits, 1);
    assert.equal(localRoundEnvCalls, 0, "0 local deps.round.environment calls");
    assert.ok(trackerComments.some((c) => c.includes("PLUG-901") && c.includes("Implemented feature")));
    assert.ok(trackerUpdates.some((u) => u.includes("PLUG-901") && u.includes("in_review")));
    assert.ok(store.findSetupError(doneRow, "remote-tracker-reported"));
    assert.ok(cleanupCalls >= 1, "best-effort cleanupDelegation called after done");

    // Re-calling reportRemoteDelegationToTracker is strictly idempotent (no duplicate comment/update)
    const commentsBefore = trackerComments.length;
    const repeatReport = await reportRemoteDelegationToTracker({
      store,
      bbCli,
      row: doneRow,
      agentOutput: "repeat",
      promotedBranch: doneRow.result_branch,
      headSha: doneRow.result_sha,
      commits: doneRow.result_commits,
      dirty: false,
      isAuditor: false,
    });
    assert.equal(repeatReport.alreadyReported, true);
    assert.equal(trackerComments.length, commentsBefore);

    // ── Case 2: Spec round touching code -> checkpoint & final reject BEFORE promotion, running -> failed, no result_sha, no in_review
    taskStatus = "in_progress";
    trackerUpdates.length = 0;
    const rowSpec = store.insert({
      taskKey: "PLUG-902",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "spec",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowSpec.id, "thr_e92");
    store.setStatus(rowSpec.id, "running");
    const prepSpec = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowSpec.id,
      taskKey: "PLUG-902",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepSpec.mode, "remote");

    // First make a docs-only commit and verify intermediate spec checkpoint does NOT write result_*
    commitFile(prepSpec.workspacePath, "docs/specs/demo.md", "# spec\n");
    const specCp = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: rowSpec.id,
      taskKey: "PLUG-902",
      threadId: "thr_e92",
      hostId: "worker-a",
      nodeId: "worker-a",
      epoch: prepSpec.epoch,
      baseSha,
      bundleMaxBytes: 10 * 1024 * 1024,
      final: false,
      isSpecOnly: true,
    });
    assert.equal(specCp.ok, true);
    assert.equal(
      store.get(rowSpec.id)?.result_sha,
      null,
      "intermediate spec checkpoint must NOT write result_sha before final passes",
    );

    // Now spec executor commits a code file -> final watchdog rejects `spec-code-violation` BEFORE done
    commitFile(prepSpec.workspacePath, "src/illegal.ts", "export const bad = 1;\n");
    await wd.onThreadIdle({ id: "thr_e92", status: "idle" });
    const specFailed = store.get(rowSpec.id)!;
    assert.equal(specFailed.status, "failed");
    assert.equal(specFailed.result_sha, null, "failed spec round has no result_sha");
    assert.ok(store.findSetupError(specFailed, "spec-code-violation"));
    assert.equal(trackerUpdates.length, 0, "no in_review update on spec-code-violation");

    // ── Case 3: Integrity failure (pull-checksum-mismatch) -> `remote-pull-failed` + markFailedFinal (no done, no in_review, no reissue)
    taskStatus = "in_progress";
    trackerUpdates.length = 0;
    const rowInt = store.insert({
      taskKey: "PLUG-903",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowInt.id, "thr_e93");
    store.setStatus(rowInt.id, "running");
    const prepInt = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowInt.id,
      taskKey: "PLUG-903",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepInt.mode, "remote");
    commitFile(prepInt.workspacePath, "src/int.ts", "export const ok = 1;\n");

    forceCorruptChecksum = true;
    await wd.onThreadIdle({ id: "thr_e93", status: "idle" });
    forceCorruptChecksum = false;

    const intFailed = store.get(rowInt.id)!;
    assert.equal(intFailed.status, "failed");
    assert.ok(store.findSetupError(intFailed, "remote-pull-failed"));
    assert.equal(intFailed.result_sha, null);
    assert.equal(trackerUpdates.length, 0, "no in_review on integrity failure");
    assert.equal(reissuedDispatches, 0, "integrity failure is terminal (no autoFallback reissue)");

    // ── Case 4: Stale epoch on final -> row does NOT become done, no tracker update
    const rowStale = store.insert({
      taskKey: "PLUG-904",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowStale.id, "thr_e94");
    store.setStatus(rowStale.id, "running");
    const prepStale = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowStale.id,
      taskKey: "PLUG-904",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepStale.mode, "remote");
    store.closeRemoteEpoch("PLUG-904");
    await wd.onThreadIdle({ id: "thr_e94", status: "idle" });
    assert.notEqual(store.get(rowStale.id)?.status, "done");
    assert.equal(store.get(rowStale.id)?.result_sha, null);
    store.setStatus(rowStale.id, "cancelled");

    // ── Case 5: Transport/RPC failure -> reportNodeFailure (cooldown) + standard watchdog reissue (a<N+1>)
    const rowTrans = store.insert({
      taskKey: "PLUG-905",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowTrans.id, "thr_e95");
    store.setStatus(rowTrans.id, "running");
    const prepTrans = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowTrans.id,
      taskKey: "PLUG-905",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prepTrans.mode, "remote");

    failTransport = true;
    await wd.onThreadIdle({ id: "thr_e95", status: "idle" });
    failTransport = false;

    assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown", "transport failure degrades node");
    assert.ok(reissuedDispatches >= 1, "transport failure triggered autoFallback reissue");
    assert.equal(store.get(rowTrans.id)?.status, "reissued");

    // ── Case 6: Remote review delegation (spec_review note 3) + cancelled remote row skip local deps.round.environment
    // and remote review calls best-effort cleanupDelegation on done (recover worker-a from Case 5 cooldown first)
    monoNow += 35_000;
    await pool.pingNode("worker-a");
    await pool.pingNode("worker-a");
    await pool.pingNode("worker-a");
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");
    const cleanupBeforeReview = cleanupCalls;
    const rowRev = store.insert({
      taskKey: "PLUG-906",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "review",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowRev.id, "thr_e96");
    store.setStatus(rowRev.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-906",
      delegationId: rowRev.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha,
    });
    threadOutputs.set("thr_e96", 'Review complete.\n{"verdict":"OK","blockers":0}');
    await wd.onThreadIdle({ id: "thr_e96", status: "idle" });
    assert.equal(store.get(rowRev.id)?.status, "done");
    assert.ok(cleanupCalls > cleanupBeforeReview, "remote review calls best-effort cleanupDelegation");
    assert.equal(localRoundEnvCalls, 0, "0 local deps.round.environment calls across all remote paths");

    await wd.stopAllRemoteCheckpoints();
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 regression (B1): prepareDelegation failure clears delegations.remote_* and falls back cleanly to local watchdog completion", async () => {
  const tmp = makeTempDir("orch-b1-");
  const repo = join(tmp, "repo");
  const localWorktree = join(tmp, "local-wt");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-temp");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(tempDir, { recursive: true });

  const { db, store } = initStore();
  const runtime = createWorkerHostRuntime({
    kernelBootId: "kb1",
    daemonInstanceId: "db1",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);

  try {
    let prepareAttempts = 0;
    const hostClient = makeWorkerHostClient(
      { "worker-a": { runtime, ctx } },
      {
        intercept: async (method, _hostId, _input, next) => {
          if (method === "worker-pool.prepareDelegation") {
            prepareAttempts++;
            return {
              protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
              ok: false,
              sandboxBootId: await runtime.getSandboxBootId(),
              errorCode: "worktree-checkout-failed",
              errorMessage: "simulated checkout failure",
            };
          }
          return next();
        },
      },
    );

    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 1 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        levels: { simple: { chain: ["r1"], autoFallback: false } },
        routes: { r1: { preset: "p1", provider: "codex" } },
      }),
      new Set(["p1"]),
    ).policy!;

    const spawnCalls: Array<{ environment: unknown; pluginMetadata?: Record<string, unknown> }> = [];
    const bbCli: BbCli = {
      run: async (args) => {
        if (args[0] === "tasks" && args[1] === "preset" && args[2] === "list") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              presets: [{ name: "p1", providerId: "codex", environmentKind: "project-default" }],
            }),
            stderr: "",
          };
        }
        if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              preset: {
                name: "p1",
                providerId: "codex",
                permissionMode: "full_access",
                environmentKind: "project-default",
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "tasks" && args[1] === "show") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              task: { id: "t-b1", key: args[2], title: "Fallback test", status: "in_progress" },
              project: { name: "Demo", linkedBbProjectId: "proj_a" },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };

    const row = store.insert({
      taskKey: "PLUG-910",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });

    const dispatched = await dispatchToRoute(
      row,
      {},
      {
        store,
        bbCli,
        threads: {
          spawn: async (a) => {
            spawnCalls.push({ environment: a.environment, pluginMetadata: a.pluginMetadata });
            return { id: "thr_l1" };
          },
          list: async () => [],
          update: async () => ({}),
          stop: async () => ({}),
        },
        primaryHostId: async () => "primary-host",
        localHostId: async () => "primary-host",
        policy: () => policy,
        repoRoot: repo,
        workerPoolHealth: pool,
        probeRemoteSandbox: (t) =>
          probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
      },
    );

    assert.equal(prepareAttempts, 1, "remote prepareDelegation was attempted and failed");
    assert.equal(dispatched.status, "running");
    assert.equal(dispatched.threadId, "thr_l1");
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0]!.pluginMetadata?.remoteHostId, undefined, "local fallback has no remoteHostId metadata");
    assert.equal(spawnCalls[0]!.pluginMetadata?.remoteEpoch, undefined, "local fallback has no remoteEpoch metadata");

    const afterFallback = store.get(row.id)!;
    assert.equal(afterFallback.remote_host_id, null, "remote_host_id cleared after prepareDelegation failure");
    assert.equal(afterFallback.remote_node_id, null, "remote_node_id cleared after prepareDelegation failure");
    assert.equal(afterFallback.remote_epoch, null, "remote_epoch cleared after prepareDelegation failure");
    assert.equal(afterFallback.remote_workspace_path, null, "remote_workspace_path cleared");
    assert.equal(afterFallback.remote_base_sha, null, "remote_base_sha cleared");
    assert.equal(afterFallback.remote_last_pulled_sha, null, "remote_last_pulled_sha cleared");
    assert.equal(afterFallback.remote_boot_id, null, "remote_boot_id cleared");
    assert.deepEqual(
      store.listActiveRemoteDelegations(),
      [],
      "local fallback row must not appear in listActiveRemoteDelegations()",
    );
    assert.equal(
      pool.getStatusSnapshot().nodes[0]!.delegateSlots.active,
      0,
      "delegate slot released after prepareDelegation failure",
    );

    // Prepare a real local git branch with a new commit so local watchdog collects it and reaches `done`
    git(repo, ["worktree", "add", "-q", "-b", "bb/plug-910-local", localWorktree, baseSha]);
    const localCommitSha = commitFile(localWorktree, "src/local-fallback.ts", "export const ok = true;\n");

    let localRoundEnvCalls = 0;
    let remotePullAttempts = 0;
    const wdHostClient: WorkerPoolHostClient = {
      call: async (method) => {
        if (String(method) === "worker-pool.pullSnapshot") remotePullAttempts++;
        throw new Error(`unexpected remote RPC ${String(method)} on local fallback row`);
      },
    };
    const wdPool = new WorkerPoolHealth({
      hostClient: wdHostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 1 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });

    const wd = createWatchdog({
      store,
      bbCli,
      loadPolicy: async () => ({ policy, unavailableRoutes: [], warnings: [], errors: [] }),
      policy: () => policy,
      enqueue: async (fn) => fn(),
      retrySetup: async () => [],
      workerPoolHealth: wdPool,
      resolveRepoRoot: async () => repo,
      round: {
        environment: async () => {
          localRoundEnvCalls++;
          return {
            id: "env_loc",
            path: localWorktree,
            branchName: "bb/plug-910-local",
            mergeBaseBranch: "main",
          };
        },
        git: async (cwd, args) => git(cwd, args),
        gitResult: async (cwd, args) => {
          const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
          return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
        },
      },
      threads: {
        get: async () => ({ id: "thr_l1", status: "idle", environmentId: "env_loc" }),
        output: async () => ({ output: "Local fallback completed cleanly." }),
        events: {
          list: async (args) => {
            const nowTs = Date.now();
            const all = [
              { seq: 1, type: "turn/started", createdAt: nowTs - 1000, data: {} },
              { seq: 2, type: "turn/completed", createdAt: nowTs, data: {} },
            ];
            let filtered = all;
            if (args.afterSeq !== undefined) {
              const after = Number(args.afterSeq);
              filtered = filtered.filter((e) => e.seq > after);
            }
            if (args.types && args.types.length > 0) {
              filtered = filtered.filter((e) => args.types!.includes(e.type));
            }
            if (args.order === "desc") filtered = [...filtered].reverse();
            return filtered;
          },
        },
        queuedMessages: {
          list: async () => [],
          delete: async () => ({}),
        },
        send: async () => ({}),
        stop: async () => ({}),
        update: async () => ({}),
      },
      dispatch: async () => {
        throw new Error("unexpected reissue");
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
    });

    await wd.onThreadIdle({ id: "thr_l1", status: "idle" });
    const finished = store.get(row.id)!;
    assert.equal(finished.status, "done", "local fallback row reaches done cleanly");
    assert.equal(finished.result_sha, localCommitSha, "local commit collected by local watchdog");
    assert.equal(localRoundEnvCalls >= 1, true, "local round.environment was used");
    assert.equal(remotePullAttempts, 0, "no remote pull RPC attempted for local fallback row");
    await wd.stopAllRemoteCheckpoints();
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 regression (B2): reconcileDispatching exits (store.remove & completeCoordinatorCancel) release activeDelegateSlots and cleanup", async () => {
  const tmp = makeTempDir("orch-b2-");
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-temp");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(tempDir, { recursive: true });
  const { db, store } = initStore();
  const runtime = createWorkerHostRuntime({
    kernelBootId: "kb2",
    daemonInstanceId: "db2",
    probeBwrap: async () => true,
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);

  try {
    const cleanupCalls: Array<{ delegationId: number; epoch: number }> = [];
    const hostClient = makeWorkerHostClient(
      { "worker-a": { runtime, ctx } },
      {
        intercept: async (method, _hostId, input, next) => {
          if (method === "worker-pool.cleanupDelegation") {
            const p = input as { delegationId: number; epoch: number };
            cleanupCalls.push({ delegationId: p.delegationId, epoch: p.epoch });
            return {
              protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
              ok: true,
              removed: true,
              sandboxBootId: await runtime.getSandboxBootId(),
            };
          }
          return next();
        },
      },
    );
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 1 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        levels: { simple: { chain: ["r1"], autoFallback: false } },
        routes: { r1: { preset: "p1", provider: "codex" } },
      }),
      new Set(["p1"]),
    ).policy!;
    const bbCli: BbCli = { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) };

    // ── Exit 1: unconfirmed dispatch removed via store.remove (watchdog reconcileDispatching)
    const nowBase = Date.now() + 600_000;
    const row1 = store.insert({
      taskKey: "PLUG-920",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.allocateRemoteEpoch({
      taskKey: "PLUG-920",
      delegationId: row1.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha: "1".repeat(40),
    });
    pool.syncActiveDelegations(store.listActiveRemoteDelegations());
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);

    const wd1 = createWatchdog({
      store,
      bbCli,
      now: () => nowBase,
      loadPolicy: async () => ({ policy, unavailableRoutes: [], warnings: [], errors: [] }),
      policy: () => policy,
      enqueue: async (fn) => fn(),
      retrySetup: async () => [],
      workerPoolHealth: pool,
      threads: {
        get: async ({ threadId }) => ({ id: threadId, status: "idle" }),
        output: async () => ({ output: "" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => ({}) },
        list: async () => [],
        send: async () => ({}),
        stop: async () => ({}),
        update: async () => ({}),
      },
      dispatch: async () => {
        throw new Error("unused");
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
    });
    const sum1 = await wd1.reconcile();
    assert.equal(sum1.removed, 1);
    assert.equal(store.get(row1.id), undefined, "unconfirmed dispatching row removed");
    assert.equal(
      pool.getStatusSnapshot().nodes[0]!.delegateSlots.active,
      0,
      "activeDelegateSlots released on reconcileDispatching store.remove exit",
    );
    assert.equal(cleanupCalls.length, 1, "best-effort remote cleanup invoked on removed remote row");

    // ── Exit 2: relinked thread with coordinator-cancel-pending finalized via completeCoordinatorCancel
    const row2 = store.insert({
      taskKey: "PLUG-921",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.allocateRemoteEpoch({
      taskKey: "PLUG-921",
      delegationId: row2.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha: "2".repeat(40),
    });
    store.addSetupError(row2.id, "coordinator-cancel-pending", "coord");
    pool.syncActiveDelegations(store.listActiveRemoteDelegations());
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);

    const wd2 = createWatchdog({
      store,
      bbCli,
      now: () => nowBase,
      loadPolicy: async () => ({ policy, unavailableRoutes: [], warnings: [], errors: [] }),
      policy: () => policy,
      enqueue: async (fn) => fn(),
      retrySetup: async () => [],
      workerPoolHealth: pool,
      threads: {
        get: async () => ({ id: "thr_rl2", status: "idle" }),
        output: async () => ({ output: "" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => ({}) },
        list: async () => [
          {
            id: "thr_rl2",
            parentThreadId: "thr_c",
            createdAt: row2.created_at,
            title: "PLUG-921 · r1",
            pluginMetadata: { delegationId: row2.id },
          },
        ],
        send: async () => ({}),
        stop: async () => ({}),
        update: async () => ({}),
      },
      dispatch: async () => {
        throw new Error("unused");
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
    });
    const sum2 = await wd2.reconcile();
    assert.equal(sum2.cancelled, 1);
    assert.equal(store.get(row2.id)?.status, "cancelled");
    assert.equal(
      pool.getStatusSnapshot().nodes[0]!.delegateSlots.active,
      0,
      "activeDelegateSlots released on reconcileDispatching completeCoordinatorCancel exit",
    );
    assert.equal(
      cleanupCalls.some((c) => c.delegationId === row2.id),
      true,
      "cleanupRemoteRowBestEffort called on completeCoordinatorCancel exit",
    );

    // ── Systemic store.ts hook verification: both store.remove & completeCoordinatorCancel fire onDelegationFinished
    const finishedIds: Array<[number, string]> = [];
    store.onDelegationFinished = (id, status) => {
      finishedIds.push([id, status]);
      pool.releaseDelegateSlot(id);
    };
    const row3 = store.insert({
      taskKey: "PLUG-922",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.allocateRemoteEpoch({
      taskKey: "PLUG-922",
      delegationId: row3.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha: "3".repeat(40),
    });
    pool.syncActiveDelegations(store.listActiveRemoteDelegations());
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);
    store.remove(row3.id);
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 0);

    const row4 = store.insert({
      taskKey: "PLUG-923",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.allocateRemoteEpoch({
      taskKey: "PLUG-923",
      delegationId: row4.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha: "4".repeat(40),
    });
    pool.syncActiveDelegations(store.listActiveRemoteDelegations());
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 1);
    assert.equal(store.completeCoordinatorCancel(row4.id, "cli"), true);
    assert.equal(pool.getStatusSnapshot().nodes[0]!.delegateSlots.active, 0);
    assert.deepEqual(finishedIds, [
      [row3.id, "cancelled"],
      [row4.id, "cancelled"],
    ]);
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-486 regression (notes #1, #2, #4, #5): tracker DLP redaction, pullSnapshot git hardening, diverged continueFrom fallback, and stalled/quota checkpoint stop", async () => {
  const tmp = makeTempDir("orch-notes-");
  const repo = join(tmp, "repo");
  const baseSha = initRepo(repo);
  const dataDir = join(tmp, "worker-data");
  const tempDir = join(tmp, "worker-temp");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(tempDir, { recursive: true });

  const { db, store } = initStore();
  const runtime = createWorkerHostRuntime({
    kernelBootId: "kn1",
    daemonInstanceId: "dn1",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
  });
  const ctx = makeFakeHostContext(dataDir, tempDir);

  try {
    // ── Note #1: reportRemoteDelegationToTracker masks secrets before posting bb tasks comment
    const syntheticGhToken = ["ghp", "_", "SYNTHETIC", "0123456789abcdef"].join("");
    const syntheticBearer = "SYNTHETIC_BEARER_SECRET_999";
    const syntheticUrlPass = "SYNTHETIC_URL_PASS_999";
    const postedComments: string[] = [];
    const dlpRow = store.insert({
      taskKey: "PLUG-930",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setStatus(dlpRow.id, "done");
    const dlpRes = await reportRemoteDelegationToTracker({
      store,
      bbCli: {
        run: async (args) => {
          if (args[0] === "tasks" && args[1] === "comment") {
            postedComments.push(args[args.indexOf("--body") + 1] ?? "");
          }
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
      row: store.get(dlpRow.id)!,
      agentOutput: [
        "Done work.",
        `Token: ${syntheticGhToken}`,
        `Authorization: Bearer ${syntheticBearer}`,
        `Url: https://bot:${syntheticUrlPass}@example.invalid/repo`,
      ].join("\n"),
      promotedBranch: "bb/plug-930-t/a1",
      headSha: baseSha,
      commits: 1,
      dirty: false,
      isAuditor: false,
    });
    assert.equal(dlpRes.commented, true);
    assert.equal(postedComments.length, 1);
    assert.ok(!postedComments[0]!.includes(syntheticGhToken), "gh token must be redacted");
    assert.ok(!postedComments[0]!.includes(syntheticBearer), "bearer token must be redacted");
    assert.ok(!postedComments[0]!.includes(syntheticUrlPass), "URL password must be redacted");
    assert.match(postedComments[0]!, /__BB_REDACTED_SECRET_\d+__/);

    // ── Note #5: diverged continueFrom (not descendant of baseSha) falls back locally with 0 RPC
    git(repo, ["checkout", "-q", "-b", "older-branch", baseSha]);
    const olderSha = commitFile(repo, "older.txt", "older\n");
    git(repo, ["checkout", "-q", "main"]);
    const advancedBaseSha = commitFile(repo, "main-advance.txt", "advanced\n");

    let rpcCount = 0;
    const countingHostClient = makeWorkerHostClient(
      { "worker-a": { runtime, ctx } },
      {
        onCall: (method) => {
          if (method !== "worker-pool.ping") rpcCount++;
        },
      },
    );
    const pool = new WorkerPoolHealth({
      hostClient: countingHostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 2 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);

    const rowDiv = store.insert({
      taskKey: "PLUG-931",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    const divPrep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowDiv.id,
      taskKey: "PLUG-931",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha: advancedBaseSha,
      continueFrom: olderSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(divPrep.mode, "local");
    assert.equal(divPrep.reason, "continue-from-not-descendant-of-base");
    assert.equal(rpcCount, 0, "diverged continueFrom returns local with 0 RPC");

    // ── Note #4: worker-pool.pullSnapshot disables core.fsmonitor & core.hooksPath against workspace .git/config tampering
    const rowHard = store.insert({
      taskKey: "PLUG-932",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    const hardPrep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowHard.id,
      taskKey: "PLUG-932",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha: advancedBaseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(hardPrep.mode, "remote");
    commitFile(hardPrep.workspacePath, "src/clean.ts", "export const v = 1;\n");
    const sentinelPath = join(tmp, "fsmonitor-pwned");
    git(hardPrep.workspacePath, [
      "config",
      "core.fsmonitor",
      `sh -c 'touch "${sentinelPath}"'`,
    ]);
    assert.equal(existsSync(sentinelPath), false, "sentinel must not exist before pullSnapshot");
    const pullSnap = await runtime.handlers["worker-pool.pullSnapshot"](
      {
        delegationId: rowHard.id,
        taskKey: "PLUG-932",
        epoch: hardPrep.epoch,
        baseSha: advancedBaseSha,
        pullId: "pull-hard-1",
        bundleMaxBytes: 50 * 1024 * 1024,
      },
      ctx,
    );
    assert.equal(pullSnap.ok, true);
    assert.equal(pullSnap.hasBundle, true);
    assert.equal(
      existsSync(sentinelPath),
      false,
      "pullSnapshot must not execute workspace core.fsmonitor",
    );
    pool.releaseDelegateSlot(rowHard.id);

    // ── Note #2: toStalled & toQuota immediately stop and remove the remote checkpoint loop
    const rowStall = store.insert({
      taskKey: "PLUG-933",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowStall.id, "thr_st1");
    store.setStatus(rowStall.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-933",
      delegationId: rowStall.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha: advancedBaseSha,
    });
    const stallPolicy = parsePolicy(
      JSON.stringify({
        version: 1,
        firstResponseSeconds: 30,
        levels: { simple: { chain: ["r1"], autoFallback: false } },
        routes: { r1: { preset: "p1", provider: "codex" } },
      }),
      new Set(["p1"]),
    ).policy!;
    const fakeNow = Date.now();
    store.setTurnStarted(rowStall.id, fakeNow - 120_000);
    const stallWd = createWatchdog({
      store,
      bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) },
      now: () => fakeNow,
      loadPolicy: async () => ({ policy: stallPolicy, unavailableRoutes: [], warnings: [], errors: [] }),
      policy: () => stallPolicy,
      enqueue: async (fn) => fn(),
      retrySetup: async () => [],
      workerPoolHealth: pool,
      resolveRepoRoot: async () => repo,
      threads: {
        get: async ({ threadId }) => ({ id: threadId, status: "active" }),
        output: async () => ({ output: "" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => ({}) },
        list: async () => [],
        send: async () => ({}),
        stop: async () => ({}),
        update: async () => ({}),
      },
      dispatch: async () => {
        throw new Error("unused");
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
    });
    stallWd.startRemoteCheckpoints(store.get(rowStall.id)!);
    assert.equal(stallWd.hasRemoteCheckpointLoop(rowStall.id), true, "checkpoint loop registered while running");
    await stallWd.checkTimers();
    assert.equal(store.get(rowStall.id)?.status, "stalled");
    assert.equal(
      stallWd.hasRemoteCheckpointLoop(rowStall.id),
      false,
      "toStalled must immediately stop and remove the remote checkpoint loop",
    );

    const rowQuota = store.insert({
      taskKey: "PLUG-934",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowQuota.id, "thr_qt1");
    store.setStatus(rowQuota.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-934",
      delegationId: rowQuota.id,
      hostId: "worker-a",
      nodeId: "worker-a",
      baseSha: advancedBaseSha,
    });
    stallWd.startRemoteCheckpoints(store.get(rowQuota.id)!);
    assert.equal(stallWd.hasRemoteCheckpointLoop(rowQuota.id), true);
    await stallWd.onTurnFailed({
      threadId: "thr_qt1",
      errorInfo: { category: "quota_exceeded" },
    });
    assert.equal(store.get(rowQuota.id)?.status, "quota");
    assert.equal(
      stallWd.hasRemoteCheckpointLoop(rowQuota.id),
      false,
      "toQuota must immediately stop and remove the remote checkpoint loop",
    );
    await stallWd.stopAllRemoteCheckpoints();
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-608 (§50.6 п.6г): a remote reissue is built on the pinned base after the branch moved", async () => {
  const tmp = makeTempDir("orch-608-");
  const repo = join(tmp, "repo");
  const baseSha = initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "prev-round"]);
  const pinned = commitFile(repo, "src/prev.ts", "export const prev = 1;\n");
  const moved = commitFile(repo, "src/later.ts", "export const later = 1;\n");
  git(repo, ["checkout", "-q", "main"]);
  const { db, store } = initStore();
  const runtime = createWorkerHostRuntime({
    kernelBootId: "k608",
    daemonInstanceId: "d608",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
  });
  const ctx = makeFakeHostContext(join(tmp, "data"), join(tmp, "temp"));
  try {
    const prepared: Array<{ continueFromSha?: string }> = [];
    const hostClient = makeWorkerHostClient(
      { "worker-a": { runtime, ctx } },
      {
        onCall: (method, _hostId, input) => {
          if (method === "worker-pool.prepareDelegation") prepared.push(input as { continueFromSha?: string });
        },
      },
    );
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 8 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);
    const probeRemoteSandbox = (t: { targetHostId: string; projectId: string | null; bypassCache: boolean }) =>
      probeSandboxForTarget(t, "primary-host", undefined, { remoteProber });
    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        levels: {
          simple: { chain: ["r1"], autoFallback: false },
          review: { role: "auditor", chain: ["r1"], autoFallback: false },
        },
        routes: { r1: { preset: "p1", provider: "codex" } },
      }),
      new Set(["p1"]),
    ).policy!;
    const json = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    const preset = {
      name: "p1", providerId: "codex", permissionMode: "full_access", environmentKind: "project-default",
    };
    const bbCli: BbCli = {
      run: async (args) => {
        const key = args.join(" ");
        if (key.startsWith("tasks preset list")) return json({ presets: [preset] });
        if (key.startsWith("tasks preset show")) return json({ preset });
        if (key.startsWith("tasks show")) {
          return json({
            task: { id: "t-608", key: args[2], title: "Pinned base", status: "in_progress" },
            project: { name: "Demo", linkedBbProjectId: "proj_a" },
            subtasks: [], attachments: [], comments: [],
          });
        }
        return json({});
      },
    };
    const dispatch = async (
      taskKey: string, level: string, attach: string | null,
      over: { immutableBaseSha?: string; expectedBase?: string } = {},
    ) => {
      const row = store.insert({
        taskKey, projectId: "proj_a", coordinatorThreadId: "thr_c",
        level, route: "r1", preset: "p1", provider: "codex",
        continueFrom: "prev-round", attach,
      });
      // The watchdog's reissue passes the original ref in `from`.
      await dispatchToRoute(row, { from: "prev-round", ...(over.immutableBaseSha ? { immutableBaseSha: over.immutableBaseSha } : {}) }, {
        store, bbCli,
        threads: {
          spawn: async () => ({ id: `thr_${row.id}` }),
          list: async () => [],
          update: async () => ({}),
          stop: async () => ({}),
        },
        primaryHostId: async () => "primary-host",
        localHostId: async () => "primary-host",
        policy: () => policy,
        repoRoot: repo,
        workerPoolHealth: pool,
        probeRemoteSandbox,
      });
      const fresh = store.get(row.id)!;
      assert.equal(fresh.remote_base_sha, over.expectedBase ?? baseSha, "the round went to the remote node");
      return {
        startedOn: prepared.at(-1)!.continueFromSha,
        pinned: JSON.parse(fresh.attach!).continue_base_sha as string | undefined,
        snapshot: JSON.parse(fresh.attach!).preset_snapshot as unknown,
      };
    };
    const withKey = await dispatch("PLUG-608", "simple", JSON.stringify({ continue_base_sha: pinned }));
    assert.equal(withKey.startedOn, pinned);
    assert.equal(withKey.pinned, pinned);
    // No key (an older row): what the capture resolved is pinned, and the
    // rest of `attach` survives.
    const withoutKey = await dispatch("PLUG-609", "simple", null);
    assert.equal(withoutKey.startedOn, moved);
    assert.equal(withoutKey.pinned, moved);
    assert.ok(withoutKey.snapshot);
    // A review has no result — no key.
    const review = await dispatch("PLUG-610", "review", null);
    assert.equal(review.pinned, undefined);

    // PLUG-648, §64.7 п.6 (T60 h): an older row — `from` is a name that leads
    // to a public result, the same name moves, the prepared base is another.
    git(repo, ["checkout", "-q", "-b", "tainted", baseSha]);
    const publicSha = commitFile(repo, "src/public.ts", "export const own = 1;\n");
    git(repo, ["checkout", "-q", "main"]);
    const origin = store.insert({
      taskKey: "PLUG-620", projectId: "proj_a", coordinatorThreadId: "thr_c",
      level: "simple", route: "g", preset: "g", provider: "pi",
    });
    store.setStatus(origin.id, "failed");
    store.setAttach(origin.id, withPublicSha(null, publicSha));
    const calls = prepared.length;
    const same = await dispatch("PLUG-621", "simple", null, { immutableBaseSha: baseSha });
    assert.equal(same.startedOn, moved, "the base is the admitted one");
    const older = await dispatch("PLUG-622", "simple", null, { immutableBaseSha: pinned, expectedBase: pinned });
    assert.equal(older.startedOn, moved, "another base, admitted by itself");
    assert.equal(prepared.length, calls + 2);
    await assert.rejects(
      dispatch("PLUG-623", "simple", null, { immutableBaseSha: publicSha }),
      { code: "public-result-not-admitted" },
    );
    assert.equal(prepared.length, calls + 2, "nothing was prepared");
  } finally {
    db.close();
  }
});

test("PLUG-579 (§56.6 п.3, R17, R25, R26): remote spec checkpoint, final with bundle, final without bundle, targetBranch/log defaults, runGitAsync timeout 124", async () => {
  // R26: runGitAsync timeout kills process and returns exitCode 124, and merges opts.env
  {
    const tmp = makeTempDir("orch-579-timeout-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const envRes = await runGitAsync(
      repo,
      ["-c", 'alias.envcheck=!printf "%s" "$GIT_TERMINAL_PROMPT"', "envcheck"],
      { timeoutMs: 5_000, env: { GIT_TERMINAL_PROMPT: "0" } },
    );
    assert.equal(envRes.exitCode, 0);
    assert.equal(envRes.stdout, "0");
    const t0 = Date.now();
    const res = await runGitAsync(repo, ["-c", "alias.slow=!sleep 5", "slow"], {
      timeoutMs: 120,
      env: { GIT_TERMINAL_PROMPT: "0" },
    });
    assert.equal(res.exitCode, 124);
    assert.ok(Date.now() - t0 < 3000, "timeout must abort promptly");
  }

  // Helper to run R17 & R25 scenarios on a primary repo with a real bare origin
  const runScenario = async (opts: {
    targetBranch: string;
    passTargetBranch?: string;
    passLog?: boolean;
    addOwnCode: boolean;
    mode: "checkpoint" | "final-with-bundle" | "final-no-bundle";
  }) => {
    const tmp = makeTempDir(`orch-579-rem-${opts.mode}-`);
    const origin = join(tmp, "origin.git");
    const maintainer = join(tmp, "maintainer");
    const repo = join(tmp, "primary");
    execFileSync("git", ["init", "-q", "--bare", "-b", opts.targetBranch, origin], { env: GIT_ENV });
    execFileSync("git", ["clone", "-q", origin, maintainer], { env: GIT_ENV });
    git(maintainer, ["config", "user.name", "Maintainer"]);
    git(maintainer, ["config", "user.email", "maint@example.invalid"]);
    commitFile(maintainer, "docs/spec.md", "# v0\n", "init");
    git(maintainer, ["push", "-q", "origin", opts.targetBranch]);

    execFileSync("git", ["clone", "-q", origin, repo], { env: GIT_ENV });
    git(repo, ["config", "user.name", "Primary"]);
    git(repo, ["config", "user.email", "primary@example.invalid"]);

    // Previous spec round `prevBase` on branch `prev`
    git(repo, ["checkout", "-q", "-b", "prev"]);
    const prevBase = commitFile(repo, "docs/spec.md", "# v1\n", "prev spec");
    git(repo, ["checkout", "-q", opts.targetBranch]);

    // Target branch advances on origin with code file
    const targetTip = commitFile(maintainer, "src/main-added.ts", "export const m = 1;\n", "target code");
    git(maintainer, ["push", "-q", "origin", opts.targetBranch]);
    git(repo, ["fetch", "-q", "origin"]);
    git(repo, ["merge", "-q", "--ff-only", `origin/${opts.targetBranch}`]);

    // Build the worker's merge commit in a scratch branch on repo first? No —
    // prepareRemoteDelegation streams `prevBase` (and `targetTip` via baseSha) to worker,
    // and we simulate the worker merging `targetTip` on top of `prevBase`!
    const { db, store } = initStore();
    const runtime = createWorkerHostRuntime({
      kernelBootId: "k579",
      daemonInstanceId: "d579",
      probeBwrap: async () => true,
      probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    });
    const wdata = join(tmp, "wdata");
    const wtmp = join(tmp, "wtmp");
    mkdirSync(wdata, { recursive: true });
    mkdirSync(wtmp, { recursive: true });
    const ctx = makeFakeHostContext(wdata, wtmp);
    const hostClient = makeWorkerHostClient({ "worker-a": { runtime, ctx } });
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "worker-a", hostId: "worker-a", maxDelegateSlots: 4 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await pool.pingNode("worker-a");
    const remoteProber = createRemoteSandboxProber(pool);
    const probeRemoteSandbox = (t: { targetHostId: string; projectId: string | null; bypassCache: boolean }) =>
      probeSandboxForTarget(t, "primary-host", undefined, { remoteProber });

    const infos: string[] = [];
    const warns: string[] = [];
    try {
      const row = store.insert({
        taskKey: "DEMO-1",
        projectId: "proj_a",
        coordinatorThreadId: "thr_c",
        level: "spec",
        route: "r1",
        preset: "p1",
        provider: "codex",
        continueFrom: prevBase,
      });
      // Base of remote delegation is prevBase; worker merges targetTip (by adding origin in worker for the test)
      const prep = await prepareRemoteDelegation({
        store,
        workerPoolHealth: pool,
        delegationId: row.id,
        taskKey: "DEMO-1",
        projectId: "proj_a",
        repoPath: repo,
        repoKey: sha256Hex("proj_a:repo-579"),
        baseSha: prevBase,
        continueFrom: prevBase,
        targetBranch: opts.targetBranch,
        probeRemoteSandbox,
      });
      assert.equal(prep.mode, "remote", prep.mode === "local" ? JSON.stringify(prep) : undefined);
      // Worker merges origin/<targetBranch> on top of prevBase, then writes docs (and optionally own code)
      git(prep.workspacePath, ["fetch", "-q", origin, `+refs/heads/${opts.targetBranch}:refs/remotes/origin/${opts.targetBranch}`]);
      git(prep.workspacePath, ["merge", "-q", "--no-edit", `origin/${opts.targetBranch}`]);
      commitFile(prep.workspacePath, "docs/spec.md", "# v2\n", "writer spec update");
      if (opts.addOwnCode) {
        commitFile(prep.workspacePath, "src/writer-own.ts", "export const w = 1;\n", "writer code");
      }

      const logOpt = opts.passLog
        ? { info: (m: string) => infos.push(m), warn: (m: string) => warns.push(m) }
        : undefined;

      if (opts.mode === "final-no-bundle") {
        // First pull commits into primary via a non-spec checkpoint (or matching R1 checkpoint)
        // so last_pulled_sha == headSha and the final pull arrives with hasBundle=false & commits > 0.
        const prePull = await pullRemoteDelegationIntoQuarantine({
          store,
          hostClient,
          repoPath: repo,
          delegationId: row.id,
          taskKey: "DEMO-1",
          threadId: "thr_579",
          hostId: "worker-a",
          nodeId: "worker-a",
          epoch: prep.epoch,
          baseSha: prevBase,
          continueFromSha: prevBase,
          bundleMaxBytes: 10 * 1024 * 1024,
          final: false,
          isSpecOnly: false,
        });
        assert.equal(prePull.ok, true, "pre-pull to seed last_pulled_sha");
        const finalRes = await pullRemoteDelegationIntoQuarantine({
          store,
          hostClient,
          repoPath: repo,
          delegationId: row.id,
          taskKey: "DEMO-1",
          threadId: "thr_579",
          hostId: "worker-a",
          nodeId: "worker-a",
          epoch: prep.epoch,
          baseSha: prevBase,
          continueFromSha: prevBase,
          bundleMaxBytes: 10 * 1024 * 1024,
          final: true,
          isSpecOnly: true,
          ...(opts.passTargetBranch !== undefined ? { targetBranch: opts.passTargetBranch } : {}),
          ...(logOpt ? { log: logOpt } : {}),
        });
        return { res: finalRes, infos, warns, targetTip };
      }

      const res = await pullRemoteDelegationIntoQuarantine({
        store,
        hostClient,
        repoPath: repo,
        delegationId: row.id,
        taskKey: "DEMO-1",
        threadId: "thr_579",
        hostId: "worker-a",
        nodeId: "worker-a",
        epoch: prep.epoch,
        baseSha: prevBase,
        continueFromSha: prevBase,
        bundleMaxBytes: 10 * 1024 * 1024,
        final: opts.mode === "final-with-bundle",
        isSpecOnly: true,
        ...(opts.passTargetBranch !== undefined ? { targetBranch: opts.passTargetBranch } : {}),
        ...(logOpt ? { log: logOpt } : {}),
      });
      return { res, infos, warns, targetTip };
    } finally {
      await runtime.dispose();
      db.close();
    }
  };

  // R17: R1 (accepted) and R7 (spec-code-violation, only writer's file) on all 3 paths
  for (const mode of ["checkpoint", "final-with-bundle", "final-no-bundle"] as const) {
    const okRun = await runScenario({
      targetBranch: "main",
      passTargetBranch: "main",
      passLog: true,
      addOwnCode: false,
      mode,
    });
    assert.equal(okRun.res.ok, true, `R17 R1 ${mode} must pass`);
    assert.ok(
      okRun.infos.some((m) => m.includes(`origin/main @${okRun.targetTip.slice(0, 7)}`)),
      `R17 ${mode} logs info`,
    );

    const badRun = await runScenario({
      targetBranch: "main",
      passTargetBranch: "main",
      passLog: true,
      addOwnCode: true,
      mode,
    });
    assert.equal(badRun.res.ok, false, `R17 R7 ${mode} must fail`);
    if (!badRun.res.ok) {
      assert.equal(badRun.res.kind, "spec-code-violation");
      assert.deepEqual(badRun.res.codePaths, ["src/writer-own.ts"]);
    }
  }

  // R25a: targetBranch and log omitted -> defaults to origin/main silently without error
  const defaultRun = await runScenario({
    targetBranch: "main",
    addOwnCode: false,
    mode: "final-with-bundle",
  });
  assert.equal(defaultRun.res.ok, true, "R25 omitted targetBranch & log defaults to origin/main");

  // R25b: targetBranch = "dev" (non-main) -> reconciles against origin/dev
  const devRun = await runScenario({
    targetBranch: "dev",
    passTargetBranch: "dev",
    passLog: true,
    addOwnCode: false,
    mode: "final-with-bundle",
  });
  assert.equal(devRun.res.ok, true, "R25 non-main targetBranch=dev passes");
  assert.ok(devRun.infos.some((m) => m.includes("origin/dev @")));
});

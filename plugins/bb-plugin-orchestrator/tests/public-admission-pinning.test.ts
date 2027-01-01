/**
 * Acceptance tests T1–T25 for orchestrator §64.7 п.1 and п.6 (r34.97):
 * - shallow foreign repository holding a public object (T1–T5);
 * - pinned-SHA switch, detached merge, CAS update-ref and restore (T6–T14);
 * - pinned-SHA release switch, final HEAD check and safe sync abort (T15–T21);
 * - private Git copy cleanup when snapshot `mkdtemp` fails (T22);
 * - static review route refusal codes on initial dispatch and reissue (T23–T24);
 * - remote executor `--from` branch shift between admission and prepare (T25).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd } from "../src/cmd.js";
import { createDelegateQueue, dispatchToRoute, finishDispatchSteps, retrySetupSteps, runDelegate } from "../src/delegate.js";
import { OrchestratorError, PLUGIN_DISPOSED_CODE } from "../src/errors.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { registerLiveInstance, unregisterLiveInstance } from "../src/instance-state.js";
import {
  acquireCopyLock,
  MERGE_LOCK_NAME,
  rollbackSyncState,
  runMerge,
  type MergeGit,
} from "../src/merge.js";
import { parsePolicy, pickRoute } from "../src/policy.js";
import { publicAdmission, withPublicReview, type PublicReviewRange } from "../src/public-admission.js";
import { withPublicEgress, withPublicSha } from "../src/public-egress.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { pumpReleases, runRelease, type ReleaseDeps } from "../src/release.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { projectGit } from "../src/trusted-git.js";
import { createWatchdog, type WatchdogThreadDto } from "../src/watchdog.js";
import { WorkerPoolHealth } from "../src/worker-pool.js";
import { WORKER_POOL_PROTOCOL_VERSION } from "../src/worker-pool-contract.js";
import { createWorkerHostRuntime } from "../src/host.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import { withExecutionMode } from "../src/zero-leak-gate.js";
import {
  createRemoteSandboxProber,
  createSnapshotSandbox,
  destroySnapshotSandbox,
  probeSandboxForTarget,
} from "../src/zero-leak-sandbox.js";
import { makeRecorder, makeRepo, writeFiles, type Files, type Repo } from "./helpers/public-round.js";
import { makeTempDir } from "./helpers/temp.js";

const COORD = "coord-thread";
const STATIC_PROVIDER = "acp-web-gemini";
const STATIC_PROVIDER_2 = "acp-web-gemini-aistudio";

function gitR(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

function gitRes(dir: string, args: string[]): { exitCode: number; stdout: string; stderr: string } {
  try {
    return {
      exitCode: 0,
      stdout: execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }),
      stderr: "",
    };
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      exitCode: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

function commit(repo: Repo, files: Files, msg = "work"): string {
  writeFiles(repo.dir, files);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", msg);
  return repo.git("rev-parse", "HEAD");
}

function commitDir(dir: string, files: Files, msg = "work"): string {
  writeFiles(dir, files);
  gitR(dir, ["add", "-A"]);
  gitR(dir, ["commit", "-q", "-m", msg]);
  return gitR(dir, ["rev-parse", "HEAD"]);
}

function publicRow(
  store: DelegationStore,
  sha: string,
  opts: { task?: string; project?: string; status?: "done" | "failed"; branch?: string } = {},
) {
  const guarded = withExecutionMode(
    withPublicEgress(null, { verdict: "clean", reasons: [], counts: {}, sha256: "x" }),
    "snapshot-sandbox",
  );
  const row = store.insert({
    taskKey: opts.task ?? "DEMO-1",
    projectId: opts.project ?? "proj-a",
    coordinatorThreadId: COORD,
    level: "simple",
    route: "guarded",
    preset: "p-guard",
    provider: "pi",
    round: 1,
    continueFrom: null,
    explicitRoute: false,
    noCode: false,
    attach: withPublicSha(guarded, sha),
  } as never);
  store.setStatusIf(row.id, "dispatching", "running");
  store.setStatusIf(row.id, "running", opts.status ?? "done");
  if ((opts.status ?? "done") === "done") {
    store.setRoundResult(row.id, {
      envId: null,
      branch: opts.branch ?? "bb/demo-1-public-1",
      sha,
      commits: 1,
      dirty: false,
    });
  }
  return store.get(row.id)!;
}

function trustedRow(
  store: DelegationStore,
  sha: string,
  opts: { task?: string; project?: string; branch?: string } = {},
) {
  const row = store.insert({
    taskKey: opts.task ?? "DEMO-5",
    projectId: opts.project ?? "proj-a",
    coordinatorThreadId: COORD,
    level: "simple",
    route: "trusted",
    preset: "p-trusted",
    provider: "claude-code",
    round: 1,
    continueFrom: null,
    explicitRoute: false,
    noCode: false,
    attach: null,
  } as never);
  store.setStatusIf(row.id, "dispatching", "running");
  store.setStatusIf(row.id, "running", "done");
  store.setRoundResult(row.id, {
    envId: null,
    branch: opts.branch ?? "bb/demo-5-work",
    sha,
    commits: 1,
    dirty: false,
  });
  return store.get(row.id)!;
}

function reviewRow(
  store: DelegationStore,
  range: PublicReviewRange,
  opts: { task?: string; project?: string; provider?: string; verdict?: string; blockers?: number } = {},
) {
  const row = store.insert({
    taskKey: opts.task ?? "DEMO-1",
    projectId: opts.project ?? "proj-a",
    coordinatorThreadId: COORD,
    level: "review",
    route: "studio",
    preset: "p-studio",
    provider: opts.provider ?? STATIC_PROVIDER,
    round: 1,
    continueFrom: range.head,
    explicitRoute: false,
    noCode: true,
    attach: withPublicReview("{}", range),
  } as never);
  store.setStatusIf(row.id, "dispatching", "running");
  store.setStatusIf(row.id, "running", "done", {
    reviewVerdict: { verdict: opts.verdict ?? "OK", blockers: opts.blockers ?? 0 },
  } as never);
  return store.get(row.id)!;
}

/** Collect every Git subcommand spawned in this process while `run` executes. */
async function gitCalls(run: () => Promise<unknown>): Promise<string[]> {
  const started: { spawnargs?: string[] }[] = [];
  const onSpawn = (message: unknown) => void started.push((message as { process: object }).process);
  diagnosticsChannel.subscribe("child_process", onSpawn);
  try {
    await run();
  } finally {
    diagnosticsChannel.unsubscribe("child_process", onSpawn);
  }
  return started.map(({ spawnargs: args = [] }) => {
    if (args.includes("--is-shallow-repository")) return "is-shallow";
    return ["rev-list", "rev-parse", "cat-file"].find((name) => args.includes(name)) ?? args.join(" ");
  });
}

/** Install a post-checkout hook that appends every checked-out SHA to a file. */
function installPostCheckoutLogger(repoDir: string): () => string[] {
  const gitDir = gitR(repoDir, ["rev-parse", "--git-common-dir"]);
  const absGitDir = path.isAbsolute(gitDir) ? gitDir : path.resolve(repoDir, gitDir);
  const hooksDir = path.join(absGitDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const logFile = path.join(absGitDir, "post-checkout-shas.log");
  const hook = path.join(hooksDir, "post-checkout");
  writeFileSync(hook, `#!/bin/sh\nprintf '%s\\n' "$2" >> "${logFile}"\n`);
  chmodSync(hook, 0o755);
  return () =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean)
      : [];
}

function makeMergeHarness(
  repoDir: string,
  store: DelegationStore,
  opts: {
    gitHook?: (
      args: string[],
      real: MergeGit,
    ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
    t?: typeof T_RU;
  } = {},
) {
  const cmd = createCmd();
  const calls: string[][] = [];
  const realGit: MergeGit = (args, o) =>
    cmd.run("git", ["-C", repoDir, ...args], { timeoutMs: o?.timeoutMs ?? 60_000 });
  const deps = {
    store,
    t: opts.t ?? T_RU,
    isExecutorLevel: (level: string) => level === "simple",
    callerIsCoordinator: async () => true,
    environment: async () => ({ path: repoDir }),
    git: async (_dir: string, args: string[], o?: { timeoutMs?: number }) => {
      calls.push([...args]);
      return opts.gitHook ? opts.gitHook(args, realGit) : realGit(args, o);
    },
    threads: { send: async () => ({}) },
    bbCli: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    delegate: async () => {
      throw new Error("unexpected autofix delegate");
    },
  } as never;
  return {
    calls,
    realGit,
    deps,
    call: (over: Record<string, unknown> = {}) =>
      runMerge({ ref: "DEMO-5", callerThreadId: COORD, ...over } as never, deps),
  };
}

/** Build a shallow foreign repository with a public ancestor fetched via a second ref. */
function makeShallowForeignRepo(): {
  upstream: string;
  shallow: string;
  baseSha: string;
  publicSha: string;
  tipSha: string;
  cleanSha: string;
} {
  const tmp = makeTempDir("p656-shallow-");
  const upstream = path.join(tmp, "upstream");
  mkdirSync(upstream, { recursive: true });
  gitR(upstream, ["init", "-q", "-b", "main"]);
  gitR(upstream, ["config", "user.name", "Agent"]);
  gitR(upstream, ["config", "user.email", "agent@example.com"]);
  const baseSha = commitDir(upstream, { "src/a.ts": "base\n" }, "base");
  // Clean branch independent of public ancestor
  gitR(upstream, ["checkout", "-q", "-b", "clean", baseSha]);
  const cleanSha = commitDir(upstream, { "src/clean.ts": "clean\n" }, "clean");
  // Main branch: base -> publicSha -> tipSha
  gitR(upstream, ["checkout", "-q", "main"]);
  const publicSha = commitDir(upstream, { "src/pub.ts": "public\n" }, "public");
  gitR(upstream, ["branch", "pub-ref", publicSha]);
  const tipSha = commitDir(upstream, { "src/tip.ts": "tip\n" }, "tip");

  const shallow = path.join(tmp, "foreign-shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${upstream}`, shallow]);
  gitR(shallow, ["config", "user.name", "Agent"]);
  gitR(shallow, ["config", "user.email", "agent@example.com"]);
  // Fetch the public ancestor via a second shallow ref (its object is in the store,
  // while main's own history stops at depth 1 before reaching publicSha).
  gitR(shallow, ["fetch", "-q", "--depth", "1", "origin", "refs/heads/pub-ref:refs/heads/pub-ref"]);
  gitR(shallow, ["fetch", "-q", "--depth", "1", "origin", "refs/heads/clean:refs/heads/clean"]);
  return { upstream, shallow, baseSha, publicSha, tipSha, cleanSha };
}

/** Minimal `runDelegate` harness for T1, T23, T24. */
function makeDelegateHarness(opts: {
  repoDir: string;
  projectId: string;
  store?: DelegationStore;
  chain?: string[];
  reviewChain?: string[];
  publicProjects?: string[];
  routes?: Record<string, Record<string, unknown>>;
  t?: typeof T_RU;
}) {
  const store = opts.store ?? makeStore();
  const routes = opts.routes ?? {
    guarded: { preset: "p-guard", provider: "pi", quotaGroup: "a6api" },
    claude: { preset: "p-claude", provider: "claude-code", trust: "trusted-cloud" },
    codex: { preset: "p-codex", provider: "codex", trust: "trusted-cloud" },
    gemini: { preset: "p-gemini", provider: STATIC_PROVIDER, trust: "public" },
    studio: { preset: "p-studio", provider: STATIC_PROVIDER_2, trust: "public" },
  };
  const presetMap: Record<
    string,
    { name: string; providerId: string; modelId: string; reasoningLevel: string; permissionMode: string; environmentKind: string }
  > = {
    "p-guard": { name: "p-guard", providerId: "pi", modelId: "m", reasoningLevel: "medium", permissionMode: "auto", environmentKind: "worktree" },
    "p-claude": { name: "p-claude", providerId: "claude-code", modelId: "m", reasoningLevel: "medium", permissionMode: "auto", environmentKind: "worktree" },
    "p-codex": { name: "p-codex", providerId: "codex", modelId: "m", reasoningLevel: "medium", permissionMode: "auto", environmentKind: "worktree" },
    "p-gemini": { name: "p-gemini", providerId: STATIC_PROVIDER, modelId: "m", reasoningLevel: "medium", permissionMode: "auto", environmentKind: "worktree" },
    "p-studio": { name: "p-studio", providerId: STATIC_PROVIDER_2, modelId: "m", reasoningLevel: "medium", permissionMode: "auto", environmentKind: "worktree" },
  };
  const policyText = JSON.stringify({
    version: 1,
    routes,
    levels: {
      simple: { chain: opts.chain ?? ["claude"], role: "executor", autoFallback: true },
      review: { chain: opts.reviewChain ?? ["claude", "gemini", "studio"], role: "auditor", autoFallback: true },
    },
    publicProjects: opts.publicProjects ?? ["proj-pub"],
  });
  const policyLoad = parsePolicy(policyText, new Set(Object.keys(presetMap)));
  const policy = policyLoad.policy!;
  const spawns: Array<{ title: string; prompt: string; environment: unknown; preset?: string }> = [];
  const dtos = new Map<string, WatchdogThreadDto>();
  const comments: string[] = [];
  let seq = 0;

  const okJson = (v: unknown): BbCliResult => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });
  const bbCli: BbCli = {
    run: async (args) => {
      const cmd = args.join(" ");
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "list") {
        return okJson({ presets: Object.values(presetMap) });
      }
      if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
        const p = presetMap[args[3] ?? ""];
        return p ? okJson({ preset: p }) : { exitCode: 1, stdout: "", stderr: "missing preset" };
      }
      if (args[0] === "tasks" && args[1] === "show") {
        return okJson({
          task: { id: "task-1", key: args[2], title: "Demo task", description: "Body", status: "in_progress" },
          project: { name: "Demo", linkedBbProjectId: opts.projectId },
          subtasks: [],
          attachments: [],
          comments: [],
        });
      }
      if (args[0] === "tasks" && args[1] === "comment") {
        comments.push(cmd);
        return okJson({});
      }
      if (args[0] === "project" && args[1] === "list") {
        return okJson([
          { id: opts.projectId, sources: [{ type: "local_path", hostId: "h-local", path: opts.repoDir, isDefault: true }] },
        ]);
      }
      if (args[0] === "thread" && args[1] === "show") {
        return okJson({ thread: { parentThreadId: COORD, parentNotifications: "auto", visibility: "hidden" } });
      }
      return okJson({});
    },
  };

  const threads = {
    spawn: async (input: Record<string, unknown>) => {
      const id = `child-${++seq}`;
      spawns.push({
        title: String(input.title ?? ""),
        prompt: String((input.input as Array<{ text?: string }> | undefined)?.[0]?.text ?? ""),
        environment: input.environment,
        preset: typeof input.preset === "string" ? input.preset : undefined,
      });
      dtos.set(id, {
        id,
        projectId: opts.projectId,
        parentThreadId: COORD,
        status: "active",
        archivedAt: null,
        deletedAt: null,
        environmentId: "env-1",
      } as WatchdogThreadDto);
      return { id };
    },
    get: async (idOrArg: string | { threadId: string }) => {
      const id = typeof idOrArg === "string" ? idOrArg : idOrArg.threadId;
      if (id === COORD) {
        return {
          id: COORD,
          projectId: opts.projectId,
          parentThreadId: null,
          status: "idle",
          archivedAt: null,
          deletedAt: null,
          environmentId: "env-1",
        } as WatchdogThreadDto;
      }
      return dtos.get(id) ?? null;
    },
    list: async () => [...dtos.values()],
    update: async () => ({}),
    stop: async () => ({}),
    send: async () => ({}),
    events: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
    output: async () => ({ output: null }),
    getPluginMetadata: async () => null,
  };

  const cmd = createCmd();
  const queue = createDelegateQueue();
  const steps = {
    store,
    bbCli,
    threads,
    cmd,
    log: { info() {}, warn() {}, error() {} },
    policy: () => policy,
    primaryHostId: async () => "h-local",
    localHostId: () => "h-local",
    repoRoot: opts.repoDir,
    t: opts.t ?? T_RU,
    now: () => Date.now(),
  };

  const delegate = (params: Record<string, unknown> = {}) =>
    runDelegate(
      {
        taskKey: "DEMO-1",
        level: "simple",
        caller: {
          threadId: COORD,
          parentThreadId: null,
          title: "coord",
          originPluginId: null,
          projectId: opts.projectId,
        },
        ...params,
      } as never,
      {
        ...steps,
        loadPolicy: async () => policyLoad,
        probes: {
          delegationByThreadId: () => undefined,
          hasFreshDispatching: () => false,
          roleByThreadId: (id: string) => (id === COORD ? "orchestrator" : undefined),
        },
      } as never,
    );

  const wd = createWatchdog({
    store,
    bbCli,
    threads: threads as never,
    cmd,
    log: { info() {}, warn() {}, error() {} },
    enqueue: queue,
    now: () => Date.now(),
    resolveRepoRoot: async () => opts.repoDir,
    loadPolicy: async () => policyLoad,
    dispatch: (row: unknown, o: unknown) => dispatchToRoute(row as never, (o ?? {}) as never, steps as never),
    finalize: (row: unknown) => finishDispatchSteps(row as never, steps as never),
    retrySetup: (row: unknown) => retrySetupSteps(row as never, steps as never),
    round: {
      environment: async () => null,
      git: async (r: string, args: string[]) => (await cmd.run("git", ["-C", r, ...args])).stdout,
      gitResult: async (r: string, args: string[]) => cmd.run("git", ["-C", r, ...args]),
    },
  } as never);

  return { store, policy, spawns, dtos, comments, bbCli, threads, deps: steps, delegate, wd };
}

/** Minimal `runRelease` harness for T15–T21. */
function makeReleaseFixture(opts: {
  sync: "merge" | "rebase";
  startOnWorkBranch?: boolean;
  conflict?: boolean;
  tagSameAsWorkBranch?: boolean;
}) {
  const base = makeTempDir("p656-rel-");
  const remote = path.join(base, "remote.git");
  const seed = path.join(base, "seed");
  const coord = path.join(base, "coord");
  execFileSync("git", ["init", "-q", "--bare", remote]);

  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  gitR(seed, ["config", "user.name", "Agent"]);
  gitR(seed, ["config", "user.email", "agent@example.com"]);
  const baseSha = commitDir(seed, { "shared.txt": "base\n" }, "chore: base");
  gitR(seed, ["remote", "add", "origin", remote]);
  gitR(seed, ["push", "-q", "origin", "main"]);

  execFileSync("git", ["clone", "-q", remote, coord]);
  gitR(coord, ["config", "user.name", "Agent"]);
  gitR(coord, ["config", "user.email", "agent@example.com"]);

  // Original coordinator branch `orig`
  gitR(coord, ["checkout", "-q", "-b", "orig", baseSha]);
  const origSha = commitDir(coord, { "orig.txt": "orig\n" }, "chore: orig");

  // Published branch `work` with one task commit
  gitR(coord, ["checkout", "-q", "-b", "work", baseSha]);
  const workTip = commitDir(
    coord,
    opts.conflict ? { "shared.txt": "work change\n" } : { "work.txt": "work change\n" },
    "feat: work",
  );

  // Create a foreign commit off workTip (not yet pointed to by `work`)
  gitR(coord, ["checkout", "-q", "--detach", workTip]);
  const foreignSha = commitDir(coord, { "foreign-evil.txt": "EVIL\n" }, "foreign unadmitted");

  // Advance origin/main so syncBranch actually runs `git merge` or `git rebase`
  commitDir(
    seed,
    opts.conflict ? { "shared.txt": "upstream conflict\n" } : { "upstream.txt": "upstream\n" },
    "chore: upstream",
  );
  gitR(seed, ["push", "-q", "origin", "main"]);

  if (opts.tagSameAsWorkBranch) {
    // Tag `work` points to baseSha (different from refs/heads/work = workTip!)
    gitR(coord, ["tag", "work", baseSha]);
  }

  gitR(coord, ["checkout", "-q", opts.startOnWorkBranch ? "work" : "orig"]);

  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const exec = store.insert({
    taskKey: "DEMO-1",
    projectId: "proj-a",
    coordinatorThreadId: COORD,
    level: "simple",
    route: "c",
    preset: "c",
    provider: "claude-code",
  });
  store.setThreadInfo(exec.id, "exec-thread");
  store.setStatus(exec.id, "done");
  store.setRoundResult(exec.id, { branch: "bb/demo-1", sha: workTip, commits: 1, dirty: false });
  if (opts.sync === "merge") {
    store.setMerged(exec.id, { into: "work", sha: workTip });
  }
  const rev = store.insert({
    taskKey: "DEMO-1",
    projectId: "proj-a",
    coordinatorThreadId: COORD,
    level: "review",
    route: "r",
    preset: "r",
    provider: "claude-code",
    continueFrom: workTip,
  });
  store.setThreadInfo(rev.id, "rev-thread");
  store.setStatus(rev.id, "running");
  store.setStatusIf(rev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  // For sync=rebase, release uses the executor worktree (merged_status != "merged")
  // or coordinator copy with sync="merge". Wait: §16.6 forces merge when merge_status==="merged"!
  // So for sync="rebase" with coordinator switch vs executor branch:
  // wait: let's check! If merge_status !== "merged", release uses executor copy (branch `work`),
  // and if copy is on `orig` it still switches to `work`! Let's make exec env point to `coord`
  // when sync="rebase" and `store.setRoundResult` branch="work"!
  if (opts.sync === "rebase") {
    store.setRoundResult(exec.id, { branch: "work", sha: workTip, commits: 1, dirty: false });
  }

  const hooksDir = path.join(base, "installed-hooks");
  mkdirSync(hooksDir, { recursive: true });
  const srcHooks = new URL("../hooks", import.meta.url).pathname;
  const leakScanSrc = readFileSync(path.join(srcHooks, "leak-scan.ts"), "utf8");
  writeFileSync(path.join(hooksDir, "leak-scan.ts"), leakScanSrc);

  const policyText = JSON.stringify({
    version: 1,
    publicProjects: ["proj-a"],
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
  });
  const releaseText = JSON.stringify({
    commitIdentity: "Agent <agent@example.com>",
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: { proj_a: { sync: opts.sync }, "proj-a": { sync: opts.sync } },
  });
  const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
  const bbCli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("project list")) {
        return ok(JSON.stringify([
          { id: "proj-a", sources: [{ type: "local_path", hostId: "h-local", path: coord, isDefault: true }] },
        ]));
      }
      if (key.startsWith("tasks show")) {
        return ok(JSON.stringify({
          task: { id: "t-1", key: "DEMO-1", title: "Demo", status: "in_review" },
          project: { name: "Demo", linkedBbProjectId: "proj-a" },
          subtasks: [],
          attachments: [],
          comments: [
            {
              kind: "agent",
              threadId: "rev-thread",
              body: 'OK\n{"verdict":"OK","blockers":0}',
              createdAt: "2026-01-01",
            },
          ],
        }));
      }
      if (key.startsWith("tasks preset show")) {
        return ok(JSON.stringify({
          preset: {
            name: "ra",
            providerId: "p",
            modelId: "m1",
            reasoningLevel: "medium",
            permissionMode: "auto",
            environmentKind: "project-default",
          },
        }));
      }
      if (key.startsWith("thread show")) {
        return ok(JSON.stringify({
          thread: { parentThreadId: COORD, parentNotifications: "auto", visibility: "hidden" },
        }));
      }
      if (key.startsWith("provider-retry status")) return ok(JSON.stringify({ retries: [] }));
      if (key.startsWith("plugin list")) return ok(JSON.stringify([]));
      if (key.startsWith("provider list")) return ok(JSON.stringify([]));
      return ok("{}");
    },
  };

  const realCmd = createCmd();
  const cmdCalls: string[] = [];
  const coordEnv = {
    id: "env-1",
    projectId: "proj-a",
    hostId: "h-local",
    path: coord,
    isGitRepo: true,
    status: "ready",
    branchName: null,
  };
  const threadsObj = {
    get: async ({ threadId }: { threadId: string }) =>
      threadId === "exec-thread"
        ? {
            id: threadId,
            status: "idle",
            environmentPath: coord,
            environmentBranchName: "work",
            parentThreadId: null,
          }
        : threadId === COORD
          ? {
              id: threadId,
              status: "idle",
              environmentPath: coord,
              environmentBranchName: null,
              parentThreadId: null,
              projectId: "proj-a",
              environment: coordEnv,
            }
          : threadId === "audit-thread"
            ? { id: threadId, status: "idle", environmentId: "env-1", parentThreadId: null }
            : { id: threadId, status: "idle", parentThreadId: null },
    send: async () => ({}),
    events: {
      list: async ({ threadId }: { threadId: string }) =>
        threadId === "audit-thread"
          ? [
              {
                seq: 1,
                type: "item/completed",
                data: { item: { type: "agentMessage", text: '{"verdict":"APPROVE","findings":[]}' } },
              },
            ]
          : [],
    },
    output: async ({ threadId }: { threadId: string }) =>
      threadId === "audit-thread"
        ? { output: '{"verdict":"APPROVE","findings":[]}' }
        : { output: null },
  };
  const cmdRunner = {
    run: async (file: string, args: string[], o?: { cwd?: string; stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
      cmdCalls.push([file, ...args].join(" "));
      if (file === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
      return realCmd.run(file, args, o);
    },
  };
  const deps: ReleaseDeps = {
    store,
    bbCli,
    cmd: cmdRunner,
    threads: threadsObj as never,
    stepsDeps: {
      store,
      bbCli,
      cmd: cmdRunner,
      localHostId: async () => "h-local",
      policy: () => parsePolicy(policyText).policy,
      serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
      threads: {
        get: threadsObj.get,
        spawn: async () => ({ id: "audit-thread" }),
        list: async () => [],
        update: async () => ({}),
        stop: async () => ({}),
        queuedMessages: { list: async () => [], delete: async () => ({}) },
        updatePluginMetadata: async () => ({}),
      },
      primaryHostId: async () => "h-local",
    } as never,
    serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
    loadPolicy: async () => parsePolicy(policyText),
    loadReleaseConfig: () => parseReleaseConfig(releaseText),
    probes: {
      delegationByThreadId: (id: string) => store.byThreadId(id),
      hasFreshDispatching: () => false,
      roleByThreadId: (id: string) => (id === COORD ? "orchestrator" : undefined),
    },
    hooksDir: () => hooksDir,
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => makeTempDir("p656-pkt-"),
    localHostId: async () => "h-local",
    enqueue: <T>(fn: () => Promise<T>) => fn(),
    t: T_RU,
    log: { info() {}, warn() {}, error() {} },
  } as never;

  const caller = {
    threadId: COORD,
    parentThreadId: null,
    title: "coord",
    originPluginId: null,
    projectId: "proj-a",
  };

  return {
    base,
    remote,
    seed,
    coord,
    baseSha,
    origSha,
    workTip,
    foreignSha,
    store,
    exec,
    deps,
    caller,
    cmdCalls,
    realCmd,
  };
}

// ── T1–T5: Shallow history with public objects ──────────────────────

test("T1: foreign shallow repo holding a public object via a second ref refuses rework and code review without rev-list", async () => {
  const { shallow, publicSha, tipSha } = makeShallowForeignRepo();
  const store = makeStore();
  // Public round belongs to proj-a; we launch in foreign proj-b.
  publicRow(store, publicSha, { task: "OTHER-1", project: "proj-a", status: "done" });

  // Direct admission check: refused, no rev-list walk.
  let state: Awaited<ReturnType<typeof publicAdmission>> | undefined;
  const calls = await gitCalls(async () => {
    state = await publicAdmission({ store, repoRoot: shallow, ref: tipSha, projectId: "proj-b" });
  });
  assert.deepEqual(state, { admitted: false, sha: tipSha, base: null });
  assert.ok(!calls.includes("rev-list"), `rev-list must not run on shallow foreign repo, got: ${calls.join(", ")}`);
  assert.ok(calls.includes("is-shallow"), `expected shallow check after cat-file hit, got: ${calls.join(", ")}`);

  // Rework dispatch and code review dispatch both refuse with hint naming `git fetch --unshallow`.
  const h = makeDelegateHarness({ repoDir: shallow, projectId: "proj-b", store, publicProjects: ["proj-b"] });
  for (const level of ["simple", "review"] as const) {
    await assert.rejects(
      h.delegate({ level, from: tipSha }),
      (e: unknown) => {
        assert.ok(e instanceof OrchestratorError, String(e));
        assert.equal(e.code, "public-result-not-admitted");
        assert.match(e.hint ?? "", /git fetch --unshallow/);
        return true;
      },
      `level=${level}`,
    );
  }
  assert.equal(h.spawns.length, 0, "no environment or thread spawned");
});

test("T2: same shallow repo refuses an unrelated clean branch until git fetch --unshallow", async () => {
  const { shallow, publicSha, tipSha, cleanSha } = makeShallowForeignRepo();
  const store = makeStore();
  publicRow(store, publicSha, { task: "OTHER-1", project: "proj-a" });

  assert.equal((await publicAdmission({ store, repoRoot: shallow, ref: cleanSha, projectId: "proj-b" })).admitted, false);
  assert.equal((await publicAdmission({ store, repoRoot: shallow, ref: tipSha, projectId: "proj-b" })).admitted, false);

  gitR(shallow, ["fetch", "-q", "--unshallow", "origin"]);
  assert.equal((await publicAdmission({ store, repoRoot: shallow, ref: cleanSha, projectId: "proj-b" })).admitted, true);
  assert.equal((await publicAdmission({ store, repoRoot: shallow, ref: tipSha, projectId: "proj-b" })).admitted, false);
});

test("T3: foreign shallow repo without any known public objects is admitted with only rev-parse + cat-file", async () => {
  const { shallow, tipSha } = makeShallowForeignRepo();
  const store = makeStore();
  publicRow(store, "a".repeat(40), { task: "OTHER-1", project: "proj-a" });

  let state: Awaited<ReturnType<typeof publicAdmission>> | undefined;
  const calls = await gitCalls(async () => {
    state = await publicAdmission({ store, repoRoot: shallow, ref: tipSha, projectId: "proj-b" });
  });
  assert.deepEqual(state, { admitted: true, sha: null });
  assert.deepEqual(calls, ["rev-parse", "cat-file"]);
});

test("T4: own shallow project without the public object refuses; empty stand makes zero requests", async () => {
  const { shallow, tipSha } = makeShallowForeignRepo();
  const store = makeStore();

  // Empty stand: zero repoRoot calls, zero git calls.
  let asked = 0;
  const emptyCalls = await gitCalls(async () => {
    const res = await publicAdmission({
      store,
      repoRoot: async () => {
        asked += 1;
        return shallow;
      },
      ref: tipSha,
      projectId: "proj-a",
    });
    assert.deepEqual(res, { admitted: true, sha: null });
  });
  assert.deepEqual([asked, emptyCalls], [0, []]);

  // Own shallow project: refused even when the recorded public SHA is not in the object store.
  publicRow(store, "b".repeat(40), { task: "DEMO-1", project: "proj-a" });
  const ownRes = await publicAdmission({ store, repoRoot: shallow, ref: tipSha, projectId: "proj-a" });
  assert.equal(ownRes.admitted, false);
});

test("T5: foreign repo with public object refuses when the shallow check errors", async () => {
  const repo = makeRepo({ "src/a.ts": "base\n" });
  const store = makeStore();
  const pubSha = commit(repo, { "src/a.ts": "pub\n" });
  const cleanBranch = (() => {
    repo.git("checkout", "-q", "-b", "clean", repo.base);
    return commit(repo, { "src/c.ts": "clean\n" });
  })();
  publicRow(store, pubSha, { task: "OTHER-1", project: "proj-a" });

  let sawShallowCheck = false;
  const state = await publicAdmission({
    store,
    repoRoot: repo.dir,
    ref: cleanBranch,
    projectId: "proj-b",
    git: async (args: readonly [string, ...string[]], lines: readonly string[] = []) => {
      if (args.includes("--is-shallow-repository")) {
        sawShallowCheck = true;
        throw new Error("simulated shallow check failure");
      }
      return (await projectGit(repo.dir, args, { input: lines.map((l) => `${l}\n`).join("") }))
        .stdout.toString("utf8")
        .split("\n")
        .filter(Boolean);
    },
  });
  assert.equal(sawShallowCheck, true);
  assert.equal(state.admitted, false);
});

// ── T6–T14: merge ───────────────────────────────────────────────────

test("T6: merge --into refuses before lock/hooks/changes when coordinator HEAD is unadmitted (normal and --dry-run)", async () => {
  const repo = makeRepo({ "src/conflict.ts": "base\n" });
  const store = makeStore();
  // Admitted target branch
  repo.git("checkout", "-q", "-b", "target", repo.base);
  commit(repo, { "src/conflict.ts": "target\n" });
  // Admitted result branch that conflicts with target
  repo.git("checkout", "-q", "-b", "result", repo.base);
  const resultSha = commit(repo, { "src/conflict.ts": "result\n" });
  trustedRow(store, resultSha);
  // Unadmitted coordinator HEAD
  repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
  const badHead = commit(repo, { "src/pub.ts": "evil\n" });
  publicRow(store, badHead);

  const recorder = makeRecorder(repo.root);
  for (const hook of ["post-checkout", "pre-merge-commit", "post-merge", "commit-msg"]) {
    recorder.program(hook, path.join(repo.dir, ".git", "hooks"));
  }
  const { call, calls } = makeMergeHarness(repo.dir, store);
  for (const dryRun of [false, true]) {
    await assert.rejects(call({ into: "target", dryRun }), { code: "public-result-not-admitted" });
  }
  assert.equal(existsSync(path.join(repo.dir, ".git", MERGE_LOCK_NAME)), false);
  assert.deepEqual(recorder.calls(), []);
  assert.equal(repo.git("rev-parse", "HEAD"), badHead);
  assert.equal(repo.git("symbolic-ref", "--short", "HEAD"), "coord-branch");
  assert.ok(!calls.some((a) => a[0] === "switch" || a[0] === "merge" || a[0] === "merge-tree"));
});

test("T7: original branch or target moving between admission and lock read refuses public-result-not-admitted", async () => {
  for (const which of ["head", "target"] as const) {
    const repo = makeRepo({ "src/a.ts": "base\n" });
    const store = makeStore();
    repo.git("checkout", "-q", "-b", "target", repo.base);
    const targetSha = commit(repo, { "src/t.ts": "target\n" });
    repo.git("checkout", "-q", "-b", "result", repo.base);
    const resultSha = commit(repo, { "src/r.ts": "result\n" });
    trustedRow(store, resultSha);
    repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
    const coordSha = commit(repo, { "src/c.ts": "coord\n" });
    repo.git("checkout", "-q", "-b", "unadmitted-src", coordSha);
    // Empty commit keeps the working tree clean after `update-ref` so status check passes
    // and the admission check under the lock itself must refuse.
    repo.git("commit", "-q", "--allow-empty", "-m", "unadmitted");
    const badSha = repo.git("rev-parse", "HEAD");
    publicRow(store, badSha);
    repo.git("checkout", "-q", "coord-branch");

    const movedRef = which === "head" ? "refs/heads/coord-branch" : "refs/heads/target";
    const origGet = store.get.bind(store);
    let moved = false;
    store.get = (id: number) => {
      if (!moved) {
        moved = true;
        repo.git("update-ref", movedRef, badSha);
      }
      return origGet(id);
    };

    const { call } = makeMergeHarness(repo.dir, store);
    await assert.rejects(call({ into: "target" }), { code: "public-result-not-admitted" }, which);
    assert.equal(repo.git("rev-parse", movedRef), badSha);
    assert.equal(
      repo.git("rev-parse", which === "head" ? "refs/heads/target" : "refs/heads/coord-branch"),
      which === "head" ? targetSha : coordSha,
    );
    assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
  }
});

test("T8: --into target moves to unadmitted commit (a) before first checkout and (b) in pre-merge-commit hook", async () => {
  for (const variant of ["before-checkout", "in-hook"] as const) {
    const repo = makeRepo({ "src/a.ts": "base\n" });
    const store = makeStore();
    repo.git("checkout", "-q", "-b", "target", repo.base);
    commit(repo, { "src/t.ts": "target\n" });
    repo.git("checkout", "-q", "-b", "result", repo.base);
    const resultSha = commit(repo, { "src/r.ts": "result\n" });
    trustedRow(store, resultSha);
    repo.git("checkout", "-q", "-b", "evil-branch", repo.base);
    const badSha = commit(repo, { "src/evil.ts": "EVIL\n" });
    publicRow(store, badSha);
    repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
    const coordSha = commit(repo, { "src/c.ts": "coord\n" });

    const checkedOutShas = installPostCheckoutLogger(repo.dir);

    if (variant === "in-hook") {
      const hook = path.join(repo.dir, ".git", "hooks", "pre-merge-commit");
      writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/target ${badSha}\n`);
      chmodSync(hook, 0o755);
    }

    let injected = false;
    const { call } = makeMergeHarness(repo.dir, store, {
      gitHook: async (args, real) => {
        const res = await real(args);
        if (variant === "before-checkout" && !injected && args[0] === "cat-file" && args[1] === "-e") {
          injected = true;
          repo.git("update-ref", "refs/heads/target", badSha);
        }
        return res;
      },
    });

    await assert.rejects(
      call({ into: "target" }),
      (e: unknown) => {
        assert.ok(e instanceof OrchestratorError, String(e));
        assert.equal(e.code, "merge-target-moved");
        assert.match(e.hint ?? "", /merge/i);
        return true;
      },
      variant,
    );

    const row = store.delegationsByTask("DEMO-5")[0]!;
    assert.equal(row.merge_status, "failed");
    assert.equal(repo.git("rev-parse", "refs/heads/target"), badSha, "foreign commit stays target tip");
    assert.ok(!checkedOutShas().includes(badSha), "foreign commit was never checked out");
    assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
    assert.equal(repo.git("symbolic-ref", "--short", "HEAD"), "coord-branch");
    assert.equal(repo.git("rev-parse", "HEAD"), coordSha);
    assert.equal(repo.git("status", "--porcelain"), "");

    // Repeating merge re-checks admission of the moved target and refuses.
    await assert.rejects(call({ into: "target" }), { code: "public-result-not-admitted" });
  }
});

test("T9: merge without --into when current branch moves during merge -> copy-not-restored, detached on original HEAD", async () => {
  const repo = makeRepo({ "src/a.ts": "base\n" });
  const store = makeStore();
  repo.git("checkout", "-q", "-b", "result", repo.base);
  const resultSha = commit(repo, { "src/r.ts": "result\n" });
  trustedRow(store, resultSha);
  repo.git("checkout", "-q", "-b", "evil-branch", repo.base);
  const foreignSha = commit(repo, { "src/evil.ts": "EVIL\n" });
  repo.git("checkout", "-q", "-b", "work", repo.base);
  const origSha = commit(repo, { "src/w.ts": "work\n" });

  const checkedOutShas = installPostCheckoutLogger(repo.dir);
  const hook = path.join(repo.dir, ".git", "hooks", "pre-merge-commit");
  writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/work ${foreignSha}\n`);
  chmodSync(hook, 0o755);

  const { call } = makeMergeHarness(repo.dir, store);
  await assert.rejects(call({}), { code: "copy-not-restored" });

  assert.equal(repo.git("rev-parse", "refs/heads/work"), foreignSha);
  assert.notEqual(gitRes(repo.dir, ["symbolic-ref", "HEAD"]).exitCode, 0, "HEAD must be detached");
  assert.equal(repo.git("rev-parse", "HEAD"), origSha, "detached on original commit");
  assert.ok(!checkedOutShas().includes(foreignSha), "foreign commit never checked out");
  assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
});

test("T10: --into conflict with original branch (a) intact and (b) moved during merge", async () => {
  for (const moved of [false, true]) {
    const repo = makeRepo({ "src/shared.ts": "base\n" });
    const store = makeStore();
    repo.git("checkout", "-q", "-b", "target", repo.base);
    commit(repo, { "src/shared.ts": "target\n" });
    repo.git("checkout", "-q", "-b", "result", repo.base);
    const resultSha = commit(repo, { "src/shared.ts": "result\n" });
    trustedRow(store, resultSha);
    repo.git("checkout", "-q", "-b", "evil-branch", repo.base);
    const foreignSha = commit(repo, { "src/evil.ts": "EVIL\n" });
    repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
    const origSha = commit(repo, { "src/c.ts": "coord\n" });

    const checkedOutShas = installPostCheckoutLogger(repo.dir);
    let shifted = false;
    const { call } = makeMergeHarness(repo.dir, store, {
      gitHook: async (args, real) => {
        const res = await real(args);
        if (moved && !shifted && args[0] === "merge") {
          shifted = true;
          repo.git("update-ref", "refs/heads/coord-branch", foreignSha);
        }
        return res;
      },
    });

    if (!moved) {
      const outcome = await call({ into: "target" });
      assert.ok("mergeStatus" in outcome && outcome.mergeStatus === "conflict");
      assert.equal(repo.git("symbolic-ref", "--short", "HEAD"), "coord-branch");
      assert.equal(repo.git("rev-parse", "HEAD"), origSha);
      assert.equal(repo.git("status", "--porcelain"), "");
    } else {
      await assert.rejects(call({ into: "target" }), { code: "copy-not-restored" });
      assert.equal(repo.git("rev-parse", "refs/heads/coord-branch"), foreignSha);
      assert.notEqual(gitRes(repo.dir, ["symbolic-ref", "HEAD"]).exitCode, 0, "HEAD detached");
      assert.equal(repo.git("rev-parse", "HEAD"), origSha, "detached on original HEAD");
      assert.ok(!checkedOutShas().includes(foreignSha));
      assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
    }
  }
});

test("T11: target checked out in another worktree refuses git-failed before touching own copy", async () => {
  const repo = makeRepo({ "src/a.ts": "base\n" });
  const store = makeStore();
  repo.git("checkout", "-q", "-b", "target", repo.base);
  const targetSha = commit(repo, { "src/t.ts": "target\n" });
  repo.git("checkout", "-q", "-b", "result", repo.base);
  const resultSha = commit(repo, { "src/r.ts": "result\n" });
  trustedRow(store, resultSha);
  repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
  const origSha = commit(repo, { "src/c.ts": "coord\n" });

  const otherWt = path.join(repo.root, "other-wt");
  repo.git("worktree", "add", "-q", otherWt, "target");
  const checkedOutShas = installPostCheckoutLogger(repo.dir);

  const { call, calls } = makeMergeHarness(repo.dir, store);
  await assert.rejects(call({ into: "target" }), { code: "git-failed" });

  assert.deepEqual(checkedOutShas(), [], "own copy was never switched");
  assert.ok(!calls.some((a) => a[0] === "switch" || a[0] === "merge"));
  assert.equal(repo.git("symbolic-ref", "--short", "HEAD"), "coord-branch");
  assert.equal(repo.git("rev-parse", "HEAD"), origSha);
  assert.equal(repo.git("rev-parse", "refs/heads/target"), targetSha);
  assert.equal(gitR(otherWt, ["rev-parse", "HEAD"]), targetSha);
});

test("T12: success with and without --into when a tag shares the branch name on an empty stand", async () => {
  for (const useInto of [true, false]) {
    const repo = makeRepo({ "src/a.ts": "base\n" });
    const store = makeStore();
    repo.git("checkout", "-q", "-b", "target", repo.base);
    const targetSha = commit(repo, { "src/t.ts": "target\n" });
    repo.git("checkout", "-q", "-b", "result", repo.base);
    const resultSha = commit(repo, { "src/r.ts": "result\n" });
    trustedRow(store, resultSha);
    // Tag with the exact same name as the merge target branch!
    repo.git("tag", "target", repo.base);
    if (useInto) {
      repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
      commit(repo, { "src/c.ts": "coord\n" });
    } else {
      repo.git("checkout", "-q", "target");
    }

    const { call } = makeMergeHarness(repo.dir, store);
    const outcome = await call(useInto ? { into: "target" } : {});
    assert.ok("mergeStatus" in outcome && outcome.mergeStatus === "merged");
    const mergedSha = outcome.mergedSha!;
    assert.equal(repo.git("symbolic-ref", "HEAD"), "refs/heads/target");
    assert.equal(repo.git("rev-parse", "HEAD"), mergedSha);
    assert.equal(repo.git("status", "--porcelain"), "");
    const parents = repo.git("rev-list", "--parents", "-n", "1", mergedSha).split(" ");
    assert.deepEqual(parents, [mergedSha, targetSha, resultSha]);
    const row = store.delegationsByTask("DEMO-5")[0]!;
    assert.equal(row.merge_status, "merged");
    assert.equal(row.merged_into, "target");
    assert.equal(row.merged_sha, mergedSha);
  }
});

test("T13: target ref updated then moved before attaching HEAD -> merged with warning, foreign commit stays tip", async () => {
  const repo = makeRepo({ "src/a.ts": "base\n" });
  const store = makeStore();
  repo.git("checkout", "-q", "-b", "target", repo.base);
  commit(repo, { "src/t.ts": "target\n" });
  repo.git("checkout", "-q", "-b", "result", repo.base);
  const resultSha = commit(repo, { "src/r.ts": "result\n" });
  trustedRow(store, resultSha);
  repo.git("checkout", "-q", "-b", "evil-branch", repo.base);
  const foreignSha = commit(repo, { "src/evil.ts": "EVIL\n" });
  repo.git("checkout", "-q", "-b", "coord-branch", repo.base);
  commit(repo, { "src/c.ts": "coord\n" });

  const checkedOutShas = installPostCheckoutLogger(repo.dir);
  let movedAfterUpdate = false;
  const { call } = makeMergeHarness(repo.dir, store, {
    gitHook: async (args, real) => {
      const res = await real(args);
      if (!movedAfterUpdate && args[0] === "update-ref" && args[1] === "refs/heads/target") {
        movedAfterUpdate = true;
        repo.git("update-ref", "refs/heads/target", foreignSha);
      }
      return res;
    },
  });

  const outcome = await call({ into: "target" });
  assert.ok("mergeStatus" in outcome && outcome.mergeStatus === "merged");
  assert.ok(outcome.warning && outcome.warning.length > 0, "warning must be present");
  assert.equal(repo.git("rev-parse", "refs/heads/target"), foreignSha);
  assert.notEqual(gitRes(repo.dir, ["symbolic-ref", "HEAD"]).exitCode, 0, "HEAD stays detached");
  assert.equal(repo.git("rev-parse", "HEAD"), outcome.mergedSha);
  assert.ok(!checkedOutShas().includes(foreignSha));
  assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
  const row = store.delegationsByTask("DEMO-5")[0]!;
  assert.equal(row.merge_status, "merged");
  assert.equal(row.merged_sha, outcome.mergedSha);
});

test("T14: crash or plugin-disposed mid-merge with --into (original intact, moved, and lock without SHA)", async () => {
  // Part A: stale lock recovery via acquireCopyLock (crash mid-merge)
  for (const mode of ["intact", "moved", "no-sha"] as const) {
    const repo = makeRepo({ "src/a.ts": "base\n" });
    repo.git("checkout", "-q", "-b", "target", repo.base);
    const targetSha = commit(repo, { "src/t.ts": "target\n" });
    repo.git("checkout", "-q", "-b", "evil-branch", repo.base);
    const foreignSha = commit(repo, { "src/evil.ts": "EVIL\n" });
    repo.git("checkout", "-q", "-b", "orig", repo.base);
    const origSha = commit(repo, { "src/o.ts": "orig\n" });

    // Simulate mid-merge detached at targetSha
    repo.git("switch", "-q", "--detach", targetSha);
    if (mode === "moved") {
      repo.git("update-ref", "refs/heads/orig", foreignSha);
    }

    const gitDir = repo.git("rev-parse", "--absolute-git-dir");
    const lockPath = path.join(gitDir, MERGE_LOCK_NAME);
    const deadOwner = `merge:orch-${process.pid}-dead-${mode}:1`;
    const liveInst = `orch-${process.pid}-live-${mode}`;
    registerLiveInstance(liveInst);
    try {
      const headLine = mode === "no-sha" ? "" : origSha;
      writeFileSync(
        lockPath,
        `${process.pid}\n${new Date(Date.now() - 5000).toISOString()}\norig\n${headLine}\n${deadOwner}\n`,
      );
      const checkedOutShas = installPostCheckoutLogger(repo.dir);
      const cmd = createCmd();
      const mgit: MergeGit = (args, o) => cmd.run("git", ["-C", repo.dir, ...args], { timeoutMs: o?.timeoutMs ?? 60_000 });
      const runAcquire = () => acquireCopyLock(mgit, repo.dir, lockPath, { owner: `merge:${liveInst}:2`, gitDir });

      if (mode === "moved") {
        await assert.rejects(runAcquire(), { code: "copy-not-restored" });
        assert.ok(!checkedOutShas().includes(foreignSha), "moved tip never checked out");
        assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
        assert.equal(repo.git("rev-parse", "refs/heads/orig"), foreignSha);
      } else {
        const rel = await runAcquire();
        rel();
        assert.equal(repo.git("symbolic-ref", "--short", "HEAD"), "orig");
        assert.equal(repo.git("rev-parse", "HEAD"), origSha);
      }
    } finally {
      unregisterLiveInstance(liveInst);
    }
  }

  // Part B: plugin disposed during merge (--into) when original branch moved must not run `git switch orig`
  {
    const repo = makeRepo({ "src/a.ts": "base\n" });
    const store = makeStore();
    repo.git("checkout", "-q", "-b", "target", repo.base);
    commit(repo, { "src/t.ts": "target\n" });
    repo.git("checkout", "-q", "-b", "result", repo.base);
    const resultSha = commit(repo, { "src/r.ts": "result\n" });
    trustedRow(store, resultSha);
    repo.git("checkout", "-q", "-b", "evil-branch", repo.base);
    const foreignSha = commit(repo, { "src/evil.ts": "EVIL\n" });
    repo.git("checkout", "-q", "-b", "orig", repo.base);
    const origSha = commit(repo, { "src/o.ts": "orig\n" });

    const checkedOutShas = installPostCheckoutLogger(repo.dir);
    const origSetMerged = store.setMerged.bind(store);
    store.setMerged = () => {
      repo.git("update-ref", "refs/heads/orig", foreignSha);
      throw new OrchestratorError(PLUGIN_DISPOSED_CODE, "disposed");
    };
    const { call, calls } = makeMergeHarness(repo.dir, store);
    await assert.rejects(call({ into: "target" }), { code: PLUGIN_DISPOSED_CODE });
    store.setMerged = origSetMerged;
    assert.ok(!checkedOutShas().includes(foreignSha), "disposed catch did not check out moved orig");
    assert.ok(!calls.some((a) => a[0] === "switch" && a[1] === "orig"), "no name-based git switch orig");
    assert.equal(existsSync(path.join(repo.dir, "src/evil.ts")), false);
    assert.equal(repo.git("rev-parse", "refs/heads/orig"), foreignSha);
    assert.ok(origSha);
  }
});

// ── T15–T21: release ────────────────────────────────────────────────

for (const sync of ["merge", "rebase"] as const) {
  test(`T15 (sync=${sync}): published branch moves after first fetch before switch -> unreviewed-commits, not checked out`, async () => {
    const f = makeReleaseFixture({ sync, startOnWorkBranch: false });
    publicRow(f.store, f.foreignSha, { task: "OTHER-9", project: "proj-a", status: "failed" });
    const checkedOutShas = installPostCheckoutLogger(f.coord);

    let shifted = false;
    const origRun = f.deps.cmd.run;
    f.deps.cmd = {
      run: async (file, args, o) => {
        const res = await origRun(file, args, o);
        // Move `work` AFTER `preSyncSha = rev-parse` succeeded and BEFORE switch.
        if (
          !shifted &&
          file === "git" &&
          args[2] === "rev-parse" &&
          (args[3] === "work" || args[3] === "refs/heads/work")
        ) {
          shifted = true;
          gitR(f.coord, ["update-ref", "refs/heads/work", f.foreignSha]);
        }
        return res;
      },
    };

    await assert.rejects(runRelease({ taskKey: "DEMO-1", caller: f.caller }, f.deps), {
      code: "unreviewed-commits",
    });
    const rel = f.store.latestReleaseByTask("DEMO-1");
    assert.equal(rel?.status, "failed");
    assert.ok(!checkedOutShas().includes(f.foreignSha), "foreign commit never checked out");
    assert.equal(existsSync(path.join(f.coord, "foreign-evil.txt")), false);
    assert.equal(gitR(f.coord, ["rev-parse", "refs/heads/work"]), f.foreignSha);
    assert.equal(gitR(f.coord, ["symbolic-ref", "--short", "HEAD"]), "orig");
    assert.ok(!f.cmdCalls.some((c) => /git .* (?:merge|rebase|push) /.test(c)));
  });

  test(`T16 (sync=${sync}): copy already on published branch, ref moved behind its back -> unreviewed-commits, no checkout`, async () => {
    const f = makeReleaseFixture({ sync, startOnWorkBranch: true });
    publicRow(f.store, f.foreignSha, { task: "OTHER-9", project: "proj-a", status: "failed" });
    const checkedOutShas = installPostCheckoutLogger(f.coord);

    let shifted = false;
    const origRun = f.deps.cmd.run;
    f.deps.cmd = {
      run: async (file, args, o) => {
        const res = await origRun(file, args, o);
        if (
          !shifted &&
          file === "git" &&
          args[2] === "rev-parse" &&
          (args[3] === "work" || args[3] === "refs/heads/work")
        ) {
          shifted = true;
          gitR(f.coord, ["update-ref", "refs/heads/work", f.foreignSha]);
        }
        return res;
      },
    };

    await assert.rejects(runRelease({ taskKey: "DEMO-1", caller: f.caller }, f.deps), {
      code: "unreviewed-commits",
    });
    assert.deepEqual(checkedOutShas(), [], "no checkout ran");
    assert.equal(existsSync(path.join(f.coord, "foreign-evil.txt")), false);
    assert.equal(gitR(f.coord, ["rev-parse", "refs/heads/work"]), f.foreignSha);
    assert.ok(!f.cmdCalls.some((c) => /git .* (?:merge|rebase|push) /.test(c)));
  });

  test(`T17 (sync=${sync}): branch moves after second fetch verification before git merge/rebase -> refused before command`, async () => {
    const f = makeReleaseFixture({ sync, startOnWorkBranch: false });
    const origRun = f.deps.cmd.run;
    let fetches = 0;
    let shifted = false;
    const syncCmds: string[] = [];
    f.deps.cmd = {
      run: async (file, args, o) => {
        if (file === "git" && (args[2] === "merge" || args[2] === "rebase")) {
          syncCmds.push(args.join(" "));
        }
        const res = await origRun(file, args, o);
        if (file === "git" && args.includes("fetch")) fetches += 1;
        // Inject shift right after `rev-parse origin/main` (which runs AFTER the
        // second fetch + fetchedHead check, BEFORE git merge / git rebase).
        if (!shifted && fetches >= 2 && file === "git" && args[2] === "rev-parse" && args[3] === "origin/main") {
          shifted = true;
          gitR(f.coord, ["update-ref", "refs/heads/work", f.foreignSha]);
        }
        return res;
      },
    };

    await assert.rejects(runRelease({ taskKey: "DEMO-1", caller: f.caller }, f.deps), {
      code: "unreviewed-commits",
    });
    assert.equal(shifted, true, "shift actually fired after second fetch");
    assert.deepEqual(syncCmds, [], "git merge/rebase must not run after late move");
    assert.equal(gitR(f.coord, ["rev-parse", "refs/heads/work"]), f.foreignSha);
  });

  for (const conflict of [false, true]) {
    test(`T18 (sync=${sync}, conflict=${conflict}): branch moves during sync command -> unreviewed-commits, ref preserved, clean restore`, async () => {
      const f = makeReleaseFixture({ sync, startOnWorkBranch: false, conflict });
      const checkedOutShas = installPostCheckoutLogger(f.coord);

      if (sync === "merge" && !conflict) {
        // Clean merge: move ref from pre-merge-commit hook before Git updates HEAD ref.
        const hook = path.join(f.coord, ".git", "hooks", "pre-merge-commit");
        writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/work ${f.foreignSha}\n`);
        chmodSync(hook, 0o755);
      } else if (sync === "rebase" && !conflict) {
        // Clean rebase: move ref when rebase detaches onto upstream main.
        const mainSha = gitR(f.seed, ["rev-parse", "HEAD"]);
        const hook = path.join(f.coord, ".git", "hooks", "post-checkout");
        const existing = readFileSync(hook, "utf8");
        writeFileSync(
          hook,
          `${existing}if [ "$2" = "${mainSha}" ]; then git update-ref refs/heads/work ${f.foreignSha}; fi\n`,
        );
        chmodSync(hook, 0o755);
      } else {
        // Conflict case (both merge and rebase): move ref while sync command stops on conflict.
        const origRun = f.deps.cmd.run;
        f.deps.cmd = {
          run: async (file, args, o) => {
            const res = await origRun(file, args, o);
            if (file === "git" && (args[2] === "merge" || args[2] === "rebase")) {
              gitR(f.coord, ["update-ref", "refs/heads/work", f.foreignSha]);
            }
            return res;
          },
        };
      }

      // Observe the state right after safe abort (before coordinator restore returns to `orig`)
      let stateAfterAbort: { head: string; detached: boolean; ref: string } | null = null;
      const wrappedRun = f.deps.cmd.run;
      f.deps.cmd = {
        run: async (file, args, o) => {
          const res = await wrappedRun(file, args, o);
          if (
            !stateAfterAbort &&
            file === "git" &&
            ((sync === "merge" && args[2] === "merge" && args[3] === "--abort") ||
              (sync === "rebase" && args[2] === "reset" && args[3] === "--merge"))
          ) {
            stateAfterAbort = {
              head: gitR(f.coord, ["rev-parse", "HEAD"]),
              detached: gitRes(f.coord, ["symbolic-ref", "HEAD"]).exitCode !== 0,
              ref: gitR(f.coord, ["rev-parse", "refs/heads/work"]),
            };
          }
          return res;
        },
      };

      await assert.rejects(runRelease({ taskKey: "DEMO-1", caller: f.caller }, f.deps), {
        code: "unreviewed-commits",
      });

      assert.ok(stateAfterAbort !== null, "safe abort ran");
      assert.deepEqual(stateAfterAbort, {
        head: f.workTip,
        detached: true,
        ref: f.foreignSha,
      });
      assert.equal(gitR(f.coord, ["rev-parse", "refs/heads/work"]), f.foreignSha, "foreign ref not overwritten");
      assert.ok(!checkedOutShas().includes(f.foreignSha), "foreign commit never checked out");
      assert.equal(existsSync(path.join(f.coord, "foreign-evil.txt")), false);
      assert.equal(existsSync(path.join(f.coord, ".git", "MERGE_HEAD")), false);
      assert.equal(existsSync(path.join(f.coord, ".git", "rebase-merge")), false);
      assert.equal(existsSync(path.join(f.coord, ".git", "rebase-apply")), false);
      if (sync === "merge") {
        // Coordinator copy returns to `orig`
        assert.equal(gitR(f.coord, ["symbolic-ref", "--short", "HEAD"]), "orig");
        assert.equal(gitR(f.coord, ["rev-parse", "HEAD"]), f.origSha);
      }
      assert.equal(gitR(f.coord, ["status", "--porcelain"]), "");
    });
  }
}

test("T19: crash during T18(b) conflict — rollbackSyncState preserves foreign ref without checking it out", async () => {
  for (const sync of ["merge", "rebase"] as const) {
    const f = makeReleaseFixture({ sync, startOnWorkBranch: true, conflict: true });
    gitR(f.coord, ["fetch", "-q", "origin"]);
    const upstreamSha = gitR(f.coord, ["rev-parse", "origin/main"]);
    const checkedOutShas = installPostCheckoutLogger(f.coord);

    // Start conflicting merge or rebase and stop (simulating process crash).
    const startRes =
      sync === "merge"
        ? gitRes(f.coord, ["merge", "-m", "m", upstreamSha])
        : gitRes(f.coord, ["rebase", upstreamSha]);
    assert.notEqual(startRes.exitCode, 0, `${sync} must conflict`);

    // Move refs/heads/work to foreignSha behind the crashed process's back.
    gitR(f.coord, ["update-ref", "refs/heads/work", f.foreignSha]);

    const gitDir = gitR(f.coord, ["rev-parse", "--absolute-git-dir"]);
    const cmd = createCmd();
    const mgit: MergeGit = (args, o) => cmd.run("git", ["-C", f.coord, ...args], { timeoutMs: o?.timeoutMs ?? 60_000 });
    const err = await rollbackSyncState(mgit, gitDir, { kind: sync, branch: "work", sha: f.workTip }, T_RU);
    assert.equal(err, null);

    assert.equal(gitR(f.coord, ["rev-parse", "refs/heads/work"]), f.foreignSha, `${sync}: foreign ref kept`);
    assert.equal(gitR(f.coord, ["rev-parse", "HEAD"]), f.workTip, `${sync}: tree back at preSyncSha`);
    assert.notEqual(gitRes(f.coord, ["symbolic-ref", "HEAD"]).exitCode, 0, `${sync}: HEAD detached`);
    assert.ok(!checkedOutShas().includes(f.foreignSha), `${sync}: foreign commit never checked out`);
    assert.equal(existsSync(path.join(f.coord, "foreign-evil.txt")), false);
    assert.equal(existsSync(path.join(f.coord, ".git", "MERGE_HEAD")), false);
    assert.equal(existsSync(path.join(f.coord, ".git", "rebase-merge")), false);
  }
});

test("T20: unadmitted coordinator original HEAD refuses release before insertRelease and switch", async () => {
  const f = makeReleaseFixture({ sync: "merge", startOnWorkBranch: false });
  publicRow(f.store, f.origSha, { task: "OTHER-9", project: "proj-a", status: "failed" });
  const checkedOutShas = installPostCheckoutLogger(f.coord);

  await assert.rejects(runRelease({ taskKey: "DEMO-1", caller: f.caller }, f.deps), {
    code: "public-result-not-admitted",
  });
  assert.equal(f.store.latestReleaseByTask("DEMO-1"), undefined, "no release row inserted");
  assert.deepEqual(checkedOutShas(), [], "no switch happened");
  assert.equal(gitR(f.coord, ["symbolic-ref", "--short", "HEAD"]), "orig");
});

for (const sync of ["merge", "rebase"] as const) {
  test(`T21 (sync=${sync}): no shift + tag sharing the published branch name publishes branch commit, not tag`, async () => {
    const f = makeReleaseFixture({ sync, startOnWorkBranch: false, tagSameAsWorkBranch: true });
    // Verify the tag points to baseSha while refs/heads/work points to workTip.
    assert.equal(gitR(f.coord, ["rev-parse", "refs/tags/work"]), f.baseSha);
    assert.equal(gitR(f.coord, ["rev-parse", "refs/heads/work"]), f.workTip);

    const res = await runRelease({ taskKey: "DEMO-1", caller: f.caller }, f.deps);
    assert.equal(res.status, "auditing");
    const audit = f.store.latestDelegationByTaskAndLevel("DEMO-1", "release-audit")!;
    f.store.setStatus(audit.id, "done");
    await pumpReleases(f.deps);
    assert.equal(f.store.getRelease(res.releaseId)!.status, "published");
    const publishedTip = gitR(f.remote, ["rev-parse", "refs/heads/main"]);
    // Published tree must contain work.txt from workTip, not just baseSha from tag `work`.
    const ls = gitR(f.remote, ["ls-tree", "--name-only", publishedTip]).split("\n");
    assert.ok(ls.includes("work.txt"), `expected work.txt in published main, got: ${ls.join(", ")}`);
  });
}

// ── T22: createSnapshotSandbox mkdtemp failure cleans private copy ──

test("T22: createSnapshotSandbox closes private Git copy when mkdtemp fails and rethrows original error", async () => {
  const repo = makeRepo({ "src/a.ts": "export const x = 1;\n" });
  const baseDir = makeTempDir("p656-sbx-");
  const dlp = createDlpEngine();
  const originalErr = Object.assign(new Error("simulated mkdtemp EACCES"), { code: "EACCES" });
  let sawPrivateCopy = false;

  await assert.rejects(
    createSnapshotSandbox({
      repoRoot: repo.dir,
      baseSha: repo.base,
      taskKey: "DEMO-1",
      baseDir,
      dlp,
      redactFiles: true,
      mkdtemp: async () => {
        const entries = readdirSync(baseDir);
        sawPrivateCopy = entries.some((name) => name.startsWith("bb-public-git-"));
        assert.ok(entries.length >= 1, `expected private copy dir inside baseDir, got: ${JSON.stringify(entries)}`);
        throw originalErr;
      },
    }),
    (e: unknown) => {
      assert.equal(e, originalErr, "original mkdtemp error must propagate unchanged");
      return true;
    },
  );
  assert.equal(sawPrivateCopy, true, "private copy was open when mkdtemp failed");
  assert.deepEqual(
    readdirSync(baseDir).filter((name) => !name.startsWith(".")),
    [],
    "neither private copy nor snapshot directory remains",
  );
});

// ── T23–T24: Review route refusal codes ─────────────────────────────

test("T23: primary review dispatch refusal codes for public results (a–e)", async () => {
  const repo = makeRepo({ "src/a.ts": "base\n" });
  const originBare = path.join(repo.root, "origin.git");
  execFileSync("git", ["clone", "-q", "--bare", repo.dir, originBare]);
  repo.git("remote", "add", "origin", originBare);
  repo.git("fetch", "-q", "origin");
  const pubSha = commit(repo, { "src/a.ts": "pub\n" });

  // (a) Only non-static routes or gate-closed routes -> public-review-route-unavailable with skippedRoutes.
  {
    const store = makeStore();
    publicRow(store, pubSha, { project: "proj-priv" });
    const h = makeDelegateHarness({
      repoDir: repo.dir,
      projectId: "proj-priv",
      store,
      reviewChain: ["claude", "codex", "gemini"],
      publicProjects: ["proj-pub"],
    });
    await assert.rejects(
      h.delegate({ level: "review" }),
      (e: unknown) => {
        assert.ok(e instanceof OrchestratorError);
        assert.equal(e.code, "public-review-route-unavailable");
        assert.deepEqual((e.details as { skippedRoutes?: string[] })?.skippedRoutes, ["claude", "codex", "gemini"]);
        return true;
      },
    );
    assert.equal(h.spawns.length, 0);
    assert.equal((await publicAdmission({ store, repoRoot: repo.dir, ref: pubSha, projectId: "proj-priv" })).admitted, false);
  }

  // (b) Listed provider route is held, others are non-static -> route-unavailable;
  // (c) same route via --route -> route-unavailable;
  // (e) hold lifted -> dispatches to that route.
  {
    const store = makeStore();
    publicRow(store, pubSha, { project: "proj-pub" });
    const h = makeDelegateHarness({
      repoDir: repo.dir,
      projectId: "proj-pub",
      store,
      reviewChain: ["claude", "gemini"],
      publicProjects: ["proj-pub"],
    });
    store.hold("gemini", Date.now() + 60_000, "quota-test", "quota");

    await assert.rejects(h.delegate({ level: "review" }), { code: "route-unavailable" }, "T23(b)");
    await assert.rejects(h.delegate({ level: "review", route: "gemini" }), { code: "route-unavailable" }, "T23(c)");
    assert.equal(h.spawns.length, 0);
    assert.equal((await publicAdmission({ store, repoRoot: repo.dir, ref: pubSha, projectId: "proj-pub" })).admitted, false);

    // (e) Lift hold -> review dispatches on `gemini`.
    store.unhold("gemini", "quota-test", "quota");
    const res = await h.delegate({ level: "review" });
    assert.equal(res.route, "gemini");
    assert.equal(h.spawns.length, 1);
  }

  // (d) One listed route closed by gate (public on private project), second listed route (trusted-cloud) on hold -> gate code.
  {
    const store = makeStore();
    publicRow(store, pubSha, { project: "proj-priv" });
    const h = makeDelegateHarness({
      repoDir: repo.dir,
      projectId: "proj-priv",
      store,
      chain: ["studio"],
      reviewChain: ["gemini", "studio"],
      publicProjects: ["proj-pub"],
      routes: {
        guarded: { preset: "p-guard", provider: "pi", quotaGroup: "a6api" },
        gemini: { preset: "p-gemini", provider: STATIC_PROVIDER, trust: "public" },
        studio: { preset: "p-studio", provider: STATIC_PROVIDER_2, trust: "trusted-cloud" },
      },
    });
    store.hold("studio", Date.now() + 60_000, "quota-test", "quota");

    await assert.rejects(
      h.delegate({ level: "review" }),
      (e: unknown) => {
        assert.ok(e instanceof OrchestratorError);
        // Gate refusal on private project while sandbox is not active is `sandbox-not-implemented`.
        assert.equal(e.code, "sandbox-not-implemented");
        return true;
      },
      "T23(d)",
    );
    assert.equal(h.spawns.length, 0);
    assert.equal((await publicAdmission({ store, repoRoot: repo.dir, ref: pubSha, projectId: "proj-priv" })).admitted, false);
  }
});

test("T24: review reissue (watchdog + dispatchToRoute) with remaining routes out vs exhausted chain", async () => {
  const repo = makeRepo({ "src/a.ts": "base\n" });
  const originBare = path.join(repo.root, "origin.git");
  execFileSync("git", ["clone", "-q", "--bare", repo.dir, originBare]);
  repo.git("remote", "add", "origin", originBare);
  repo.git("fetch", "-q", "origin");
  const pubSha = commit(repo, { "src/a.ts": "pub\n" });

  // 1. Watchdog reissue: remaining routes are non-static (`claude`), held (`gemini`), gate-closed (`studio` on priv).
  {
    const store = makeStore();
    publicRow(store, pubSha, { project: "proj-priv" });
    const h = makeDelegateHarness({
      repoDir: repo.dir,
      projectId: "proj-priv",
      store,
      reviewChain: ["studio", "claude", "gemini"],
      publicProjects: ["proj-pub"],
      routes: {
        guarded: { preset: "p-guard", provider: "pi", quotaGroup: "a6api" },
        claude: { preset: "p-claude", provider: "claude-code", trust: "trusted-cloud" },
        studio: { preset: "p-studio", provider: STATIC_PROVIDER_2, trust: "trusted-cloud" },
        gemini: { preset: "p-gemini", provider: STATIC_PROVIDER, trust: "public" },
      },
    });
    const rev = await h.delegate({ level: "review" });
    assert.equal(rev.route, "studio");
    assert.equal(h.spawns.length, 1);

    // Trigger quota failure on `studio` via watchdog: remaining candidates are `claude` (wrong provider) and `gemini` (gate closed).
    h.dtos.get(rev.threadId!)!.status = "error";
    await h.wd.onTurnFailed({ threadId: rev.threadId!, errorInfo: { category: "rate-limit" } });
    assert.equal(h.spawns.length, 1, "no new environment created");
    const errors = JSON.parse(store.get(rev.delegationId)!.setup_errors) as Array<{ step: string; message: string }>;
    const refusal = errors.find((e) => e.step === "public-review-route-unavailable");
    assert.ok(refusal, JSON.stringify(errors));
    assert.deepEqual(JSON.parse(refusal.message).details.skippedRoutes, ["claude", "gemini"]);
  }

  // 2. Reissue inside dispatchToRoute (`advanceRoute` on busy route, remaining static route held).
  {
    const store = makeStore();
    publicRow(store, pubSha, { project: "proj-pub" });
    const h = makeDelegateHarness({
      repoDir: repo.dir,
      projectId: "proj-pub",
      store,
      reviewChain: ["studio", "claude", "gemini"],
      publicProjects: ["proj-pub"],
      routes: {
        guarded: { preset: "p-guard", provider: "pi", quotaGroup: "a6api" },
        claude: { preset: "p-claude", provider: "claude-code", trust: "trusted-cloud" },
        gemini: { preset: "p-gemini", provider: STATIC_PROVIDER, trust: "public" },
        studio: {
          preset: "p-studio",
          provider: STATIC_PROVIDER_2,
          trust: "public",
          maxActive: 1,
          routeBusyWaitSeconds: 1,
        },
      },
    });
    // Occupy the single concurrent slot of `studio` so `dispatchToRoute` triggers `advanceRoute`.
    const busyRow = store.insert({
      taskKey: "OTHER-BUSY",
      projectId: "proj-pub",
      coordinatorThreadId: COORD,
      level: "review",
      route: "studio",
      preset: "p-studio",
      provider: STATIC_PROVIDER_2,
      round: 1,
    } as never);
    store.setThreadInfo(busyRow.id, "busy-thread");
    store.setStatusIf(busyRow.id, "dispatching", "running");
    store.hold("gemini", Date.now() + 300_000, "quota-test", "quota");

    // First call parks `DEMO-1` on busy `studio` with proper attach/pinned project;
    // then the queued row expires its busy wait and `dispatchToRoute` calls `advanceRoute`.
    const parked = await h.delegate({ level: "review" });
    assert.equal(parked.status, "queued");
    const queuedRow = store.get(parked.delegationId)!;
    await assert.rejects(
      dispatchToRoute(
        queuedRow,
        { from: pubSha } as never,
        { ...h.deps, now: () => Date.now() + 60_000 } as never,
      ),
      (e: unknown) => {
        assert.ok(e instanceof OrchestratorError, String(e));
        assert.equal(e.code, "public-review-route-unavailable", e.message);
        assert.deepEqual((e.details as { skippedRoutes?: string[] })?.skippedRoutes, ["claude", "gemini"]);
        return true;
      },
    );
    assert.equal(h.spawns.length, 0, "no new environment created when advanceRoute refuses");
  }

  // 3. Separate case: no routes after the current one in the chain -> ordinary exhausted chain (no public-review-route-unavailable).
  {
    const store = makeStore();
    publicRow(store, pubSha, { project: "proj-pub" });
    const h = makeDelegateHarness({
      repoDir: repo.dir,
      projectId: "proj-pub",
      store,
      reviewChain: ["studio"],
      publicProjects: ["proj-pub"],
    });
    const rev = await h.delegate({ level: "review" });
    h.dtos.get(rev.threadId!)!.status = "error";
    await h.wd.onTurnFailed({ threadId: rev.threadId!, errorInfo: { category: "rate-limit" } });
    assert.equal(h.spawns.length, 1);
    const row = store.get(rev.delegationId)!;
    assert.equal(row.status, "quota");
    assert.doesNotMatch(row.setup_errors, /public-review-route-unavailable/);
  }
});

// ── T25: Remote executor --from branch moves between admission and prepare ──

test("T25: remote executor with --from <branch> shifting after admission receives admitted SHA, not moved branch", async () => {
  for (const moveTo of ["admitted", "unadmitted"] as const) {
    const tmp = makeTempDir(`p656-rem-${moveTo}-`);
    const repo = path.join(tmp, "repo");
    mkdirSync(repo, { recursive: true });
    gitR(repo, ["init", "-q", "-b", "main"]);
    gitR(repo, ["config", "user.name", "Agent"]);
    gitR(repo, ["config", "user.email", "agent@example.com"]);
    const baseSha = commitDir(repo, { "src/a.ts": "base\n" }, "base");
    gitR(repo, ["checkout", "-q", "-b", "prev-branch", baseSha]);
    const admittedFromSha = commitDir(repo, { "src/prev.ts": "prev\n" }, "prev admitted");
    gitR(repo, ["checkout", "-q", "-b", "moved-admitted", baseSha]);
    const otherAdmittedSha = commitDir(repo, { "src/other.ts": "other\n" }, "other admitted");
    gitR(repo, ["checkout", "-q", "-b", "moved-public", baseSha]);
    const publicSha = commitDir(repo, { "src/evil.ts": "evil\n" }, "unadmitted public");
    gitR(repo, ["checkout", "-q", "main"]);

    const store = makeStore();
    publicRow(store, publicSha, { task: "OTHER-9", project: "proj-a", status: "failed" });

    const prepared: Array<{ baseSha: string; continueFromSha?: string }> = [];
    const runtime = createWorkerHostRuntime({
      kernelBootId: "k656",
      daemonInstanceId: "d656",
      probeBwrap: async () => true,
      probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    });
    const fakeHostCtx = {
      experimental_paths: { dataDir: path.join(tmp, "data"), tempDir: path.join(tmp, "temp") },
      experimental_retainWorker: () => ({ dispose: async () => {} }),
      lifecycle: { signal: new AbortController().signal },
    } as never;

    const hostClient = {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === "worker-pool.ping") {
          const boot = await runtime.getSandboxBootId();
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            sandbox_boot_id: boot,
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
          };
        }
        if (method === "worker-pool.prepareDelegation") {
          prepared.push({
            baseSha: String(params.baseSha ?? ""),
            continueFromSha: typeof params.continueFromSha === "string" ? params.continueFromSha : undefined,
          });
        }
        const handler = (runtime.handlers as Record<string, Function>)[method];
        if (!handler) throw new Error(`missing worker handler: ${method}`);
        return await handler(params, fakeHostCtx);
      },
    };
    const pool = new WorkerPoolHealth({
      hostClient: hostClient as never,
      readAcceptedPoolRaw: () =>
        JSON.stringify({
          enabled: true,
          bundleMaxBytes: 268_435_456,
          nodes: [
            {
              id: "n1",
              hostId: "h-remote",
              enabled: true,
              draining: false,
              maxCheckSlots: 1,
              maxDelegateSlots: 4,
            },
          ],
        }),
      readAcceptedAllowRaw: () => JSON.stringify({ "proj-a": true }),
    });
    await pool.pingNode("n1");
    const remoteProber = createRemoteSandboxProber(pool);
    const targetMoveSha = moveTo === "admitted" ? otherAdmittedSha : publicSha;
    let moved = false;
    const probeRemoteSandbox = async (t: { targetHostId: string; projectId: string | null; bypassCache: boolean }) => {
      // Shift `prev-branch` AFTER `admitPublicLaunch` has run and BEFORE `prepareRemoteDelegation` runs.
      if (!moved) {
        moved = true;
        gitR(repo, ["update-ref", "refs/heads/prev-branch", targetMoveSha]);
      }
      return probeSandboxForTarget(t, "h-primary", undefined, { remoteProber });
    };

    try {
      const policyLoad = parsePolicy(
        JSON.stringify({
          version: 1,
          levels: { simple: { chain: ["r1"], role: "executor" } },
          routes: { r1: { preset: "p1", provider: "codex" } },
        }),
        new Set(["p1"]),
      );
      const policy = policyLoad.policy!;
      const preset = {
        name: "p1",
        providerId: "codex",
        permissionMode: "full_access",
        environmentKind: "project-default",
      };
      const okJson = (v: unknown): BbCliResult => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: "" });

      const bbCli: BbCli = {
        run: async (args) => {
          const key = args.join(" ");
          if (key.startsWith("tasks preset list")) return okJson({ presets: [preset] });
          if (key.startsWith("tasks preset show")) {
            return okJson({ preset });
          }
          if (key.startsWith("tasks show")) {
            return okJson({
              task: { id: "t-25", key: "DEMO-1", title: "Remote shift", status: "in_progress" },
              project: { name: "Demo", linkedBbProjectId: "proj-a" },
              subtasks: [],
              attachments: [],
              comments: [],
            });
          }
          if (key.startsWith("project list")) {
            return okJson([
              { id: "proj-a", sources: [{ type: "local_path", hostId: "h-primary", path: repo, isDefault: true }] },
            ]);
          }
          return okJson({});
        },
      };

      const queue = createDelegateQueue();
      await runDelegate(
        {
          taskKey: "DEMO-1",
          level: "simple",
          from: "prev-branch",
          caller: {
            threadId: COORD,
            parentThreadId: null,
            title: "coord",
            originPluginId: null,
            projectId: "proj-a",
          },
        } as never,
        {
          store,
          bbCli,
          queue,
          loadPolicy: async () => policyLoad,
          probes: {
            delegationByThreadId: () => undefined,
            hasFreshDispatching: () => false,
            roleByThreadId: (id: string) => (id === COORD ? "orchestrator" : undefined),
          },
          threads: {
            spawn: async () => ({ id: "remote-child" }),
            list: async () => [],
            update: async () => ({}),
            stop: async () => ({}),
          },
          primaryHostId: async () => "h-primary",
          localHostId: async () => "h-primary",
          policy: () => policy,
          repoRoot: repo,
          workerPoolHealth: pool,
          probeRemoteSandbox,
          t: T_RU,
        } as never,
      );

      assert.equal(moved, true, "branch actually moved before prepare");
      assert.equal(prepared.length, 1, "remote workspace prepared");
      assert.equal(prepared[0]!.continueFromSha, admittedFromSha, `${moveTo}: prepare got admitted SHA, not moved branch`);
      const fresh = store.delegationsByTask("DEMO-1")[0]!;
      assert.equal(
        (JSON.parse(fresh.attach!) as { continue_base_sha?: string }).continue_base_sha,
        admittedFromSha,
        `${moveTo}: attach pinned admitted SHA`,
      );
    } finally {
      await runtime.dispose();
    }
  }
});

// Sanity: EN catalog also mentions `git fetch --unshallow` when T1 hint is inspected via createT("en").
test("T1 (i18n EN): public-result-not-admitted hint mentions git fetch --unshallow", () => {
  const tEn = createT("en");
  assert.match(tEn("pub.notAdmittedHint"), /git fetch --unshallow/);
  assert.match(T_RU("pub.notAdmittedHint"), /git fetch --unshallow/);
});

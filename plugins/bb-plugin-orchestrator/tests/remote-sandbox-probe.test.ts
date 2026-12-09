/**
 * Acceptance tests P1–P3 for PLUG-486 (Phase 3A v2, ADR-0070):
 * remote `probeSandboxForTarget`, `allowRemoteWorkers` fail-closed gate,
 * `WORKER_POOL_PROTOCOL_VERSION = 2`, `bwrap --unshare-net` loopback isolation,
 * 30–60 s monotonic selection cache vs live admission preflight, and single-node
 * failure isolation without global `route_holds`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { ExperimentalHostRpcContext } from "@get-bb/plugin-sdk/host";
import { makeTempDir } from "./helpers/temp.js";
import { createWorkerHostRuntime } from "../src/host.js";
import {
  REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
  WORKER_POOL_PROTOCOL_VERSION,
  sha256Hex,
  workerPoolHostContract,
  type WorkerHeartbeatResponse,
} from "../src/worker-pool-contract.js";
import {
  WORKER_POOL_RPC_TIMEOUTS,
  WorkerPoolHealth,
  type WorkerPoolHostClient,
} from "../src/worker-pool.js";
import {
  SANDBOX_REMOTE_HOST_REASON_PREFIX,
  createRemoteSandboxProber,
  currentSandboxProbe,
  probeSandboxForTarget,
  recordSandboxProbe,
  registerSandboxProber,
  runLiveSandboxProbe,
  sandboxAdmission,
} from "../src/zero-leak-sandbox.js";
import { prepareRemoteDelegation } from "../src/remote-delegate.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import type { Policy } from "../src/policy.js";

function initStore(): { db: InstanceType<typeof Database>; store: DelegationStore } {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "agent@example.invalid"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test Agent"]);
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["-C", dir, "add", "README.md"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
}

function makeFakeHostContext(dataDir: string, tempDir: string): ExperimentalHostRpcContext {
  return {
    experimental_paths: { dataDir, tempDir },
    experimental_retainWorker: () => ({ dispose: async () => {} }),
    lifecycle: { signal: new AbortController().signal },
  } as unknown as ExperimentalHostRpcContext;
}

function healthyHeartbeat(
  over: Partial<WorkerHeartbeatResponse> = {},
): WorkerHeartbeatResponse {
  return {
    protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
    sandbox_boot_id: "boot-kern:daemon-a",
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

function makePoolJson(
  nodes: Array<{
    id: string;
    hostId: string;
    enabled?: boolean;
    draining?: boolean;
    maxCheckSlots?: number;
    maxDelegateSlots?: number;
  }>,
  enabled = true,
): string {
  return JSON.stringify({
    enabled,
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

test("PLUG-486 (P1) allowRemoteWorkers project gate and accepted workerPool.nodes fail closed with zero remote RPC", async () => {
  const rpcCalls: Array<{ method: string; hostId: string }> = [];
  let acceptedPoolRaw = makePoolJson([{ id: "worker-a", hostId: "worker-a" }], true);
  let acceptedAllowRaw = JSON.stringify({
    proj_a: true,
    proj_b: false,
    proj_bad: "yes",
  });
  // Unapproved live setting trying to enable proj_b outside accepted plugin_meta copy
  const currentAllowRaw = JSON.stringify({
    proj_a: true,
    proj_b: true,
  });

  const hostClient: WorkerPoolHostClient = {
    call: async (method, _input, options) => {
      rpcCalls.push({ method: String(method), hostId: options.hostId });
      if (method === "worker-pool.ping") {
        return healthyHeartbeat() as never;
      }
      if (method === "worker-pool.probeSandbox") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          available: true,
          stderr: "",
          sandboxBootId: "boot-kern:daemon-a",
          loopbackIsolated: true,
        } as never;
      }
      throw new Error(`unexpected rpc ${String(method)}`);
    },
  };

  let mono = 10_000;
  const pool = new WorkerPoolHealth({
    hostClient,
    readAcceptedPoolRaw: () => acceptedPoolRaw,
    readAcceptedAllowRaw: () => acceptedAllowRaw,
    readCurrentSettingsRaw: () => ({
      workerPool: acceptedPoolRaw,
      allowRemoteWorkers: currentAllowRaw,
    }),
    monotonicNowMs: () => mono,
  });

  await pool.pingNode("worker-a");
  rpcCalls.length = 0;

  const remoteProber = createRemoteSandboxProber(pool);
  const localProbe = async () => {
    throw new Error("local probe must not run for remote target");
  };

  // (a) Disallowed projects (false, missing, non-boolean, empty, null, unapproved live setting) -> 0 RPC
  for (const projectId of ["proj_b", "proj_c", "proj_bad", "", null, undefined]) {
    const res = await probeSandboxForTarget(
      { targetHostId: "worker-a", projectId, bypassCache: true },
      "primary-host",
      localProbe,
      { remoteProber },
    );
    assert.equal(res.available, false);
    assert.equal(res.code, "sandbox-unavailable");
    assert.equal(res.reason, "remote-workers-disallowed-for-project");
  }
  assert.equal(rpcCalls.length, 0, "0 RPC for disallowed projects");

  // prepareRemoteDelegation also stays local with 0 RPC for disallowed project
  const tmp = makeTempDir("orch-p1-");
  const repo = join(tmp, "repo");
  const baseSha = initGitRepo(repo);
  const { db, store } = initStore();
  try {
    const row = store.insert({
      taskKey: "PLUG-10",
      projectId: "proj_b",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    const prepDisallowed = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-10",
      projectId: "proj_b",
      repoPath: repo,
      repoKey: sha256Hex("proj_b:repo"),
      baseSha,
      probeRemoteSandbox: async (t) =>
        probeSandboxForTarget(t, "primary-host", localProbe, { remoteProber }),
    });
    assert.equal(prepDisallowed.mode, "local");
    assert.equal(prepDisallowed.reason, "remote-workers-disallowed-for-project");
    assert.equal(rpcCalls.length, 0, "0 RPC in prepareRemoteDelegation for disallowed project");

    // (b) Unknown host outside accepted workerPool.nodes -> fail-closed 0 RPC
    const unknownHost = await probeSandboxForTarget(
      { targetHostId: "worker-x", projectId: "proj_a", bypassCache: true },
      "primary-host",
      localProbe,
      { remoteProber },
    );
    assert.equal(unknownHost.available, false);
    assert.equal(unknownHost.code, "sandbox-unavailable");
    assert.ok(unknownHost.reason.startsWith(SANDBOX_REMOTE_HOST_REASON_PREFIX));
    assert.equal(rpcCalls.length, 0, "0 RPC for host outside accepted workerPool.nodes");

    // workerPool.enabled === false -> fail-closed 0 RPC
    acceptedPoolRaw = makePoolJson([{ id: "worker-a", hostId: "worker-a" }], false);
    pool.reloadConfig();
    const disabledPool = await probeSandboxForTarget(
      { targetHostId: "worker-a", projectId: "proj_a", bypassCache: true },
      "primary-host",
      localProbe,
      { remoteProber },
    );
    assert.equal(disabledPool.available, false);
    assert.equal(disabledPool.code, "sandbox-unavailable");
    assert.equal(rpcCalls.length, 0, "0 RPC when workerPool.enabled === false");

    // (c) Accepted allowRemoteWorkers[proj_a] === true and enabled accepted node -> allowed
    acceptedPoolRaw = makePoolJson([{ id: "worker-a", hostId: "worker-a" }], true);
    pool.reloadConfig();
    await pool.pingNode("worker-a");
    rpcCalls.length = 0;

    const okRes = await probeSandboxForTarget(
      { targetHostId: "worker-a", projectId: "proj_a", bypassCache: true },
      "primary-host",
      localProbe,
      { remoteProber },
    );
    assert.deepEqual(okRes, { available: true });
    assert.deepEqual(rpcCalls, [{ method: "worker-pool.probeSandbox", hostId: "worker-a" }]);

    // Without remoteProber option, remote target still fails closed with 0 RPC
    rpcCalls.length = 0;
    const noProber = await probeSandboxForTarget(
      { targetHostId: "worker-a", projectId: "proj_a", bypassCache: true },
      "primary-host",
      localProbe,
    );
    assert.equal(noProber.available, false);
    assert.equal(noProber.code, "sandbox-unavailable");
    assert.equal(rpcCalls.length, 0);
  } finally {
    db.close();
  }
});

test("PLUG-486 (P2) remote probeSandboxForTarget verifies bwrap --unshare-net loopback isolation, protocol v3, 30-60s monotonic cache and live admission preflight", async () => {
  // (a) Protocol version 3 (bumped in PLUG-487) & 6 Phase 3A strict RPC methods with experimental_retryable: false & explicit timeouts
  assert.equal(WORKER_POOL_PROTOCOL_VERSION, 3);
  const newMethods = [
    "worker-pool.probeSandbox",
    "worker-pool.prepareDelegation",
    "worker-pool.pullSnapshot",
    "worker-pool.pullBundleChunk",
    "worker-pool.pullBundleClose",
    "worker-pool.cleanupDelegation",
  ] as const;
  for (const name of newMethods) {
    const def = workerPoolHostContract[name];
    assert.ok(def, `missing contract method ${name}`);
    assert.equal(def.experimental_retryable, false, `${name} must disable experimental_retryable`);
    // .strict() rejects extra unknown keys on input schema
    const badParse = def.input.safeParse({ __unknownExtraField: 1 });
    assert.equal(badParse.success, false, `${name} input schema must be .strict()`);
  }
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.probeSandboxMs, 10_000);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.prepareDelegationMs, 60_000);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.pullSnapshotMs, 60_000);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.pullBundleChunkMs, 30_000);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.pullBundleCloseMs, 10_000);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.cleanupDelegationMs, 15_000);

  // Worker with protocolVersion = 1 is rejected fail-closed (`protocol-version-mismatch`)
  let mono = 100_000;
  let probeTimeoutsObserved: number[] = [];
  let probeCallCount = 0;
  let currentBootId = "boot-k:daemon-1";
  let replyProtocolVersion: number = WORKER_POOL_PROTOCOL_VERSION;
  let replyLoopbackIsolated = true;
  let replyAvailable = true;
  let replyReason: string | undefined;

  const hostClient: WorkerPoolHostClient = {
    call: async (method, _input, options) => {
      if (method === "worker-pool.ping") {
        return healthyHeartbeat({
          protocolVersion: replyProtocolVersion,
          sandbox_boot_id: currentBootId,
        }) as never;
      }
      if (method === "worker-pool.probeSandbox") {
        probeCallCount += 1;
        probeTimeoutsObserved.push(options.timeoutMs ?? -1);
        return {
          protocolVersion: replyProtocolVersion,
          available: replyAvailable,
          ...(replyAvailable ? {} : { code: "sandbox-unavailable" as const }),
          ...(replyReason ? { reason: replyReason } : {}),
          stderr: "",
          sandboxBootId: currentBootId,
          loopbackIsolated: replyLoopbackIsolated,
        } as never;
      }
      throw new Error(`unexpected rpc ${String(method)}`);
    },
  };

  const pool = new WorkerPoolHealth({
    hostClient,
    readAcceptedPoolRaw: () => makePoolJson([{ id: "worker-a", hostId: "worker-a" }], true),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => mono,
  });

  // v1 worker rejected at ping
  replyProtocolVersion = 1;
  const v1Ping = await pool.pingNode("worker-a");
  assert.equal(v1Ping.ok, false);
  assert.match(v1Ping.error ?? "", /protocol-version-mismatch/);
  assert.equal(v1Ping.state, "cooldown");

  // Bring node healthy on current protocol version (cooldown expired + 3 consecutive pings)
  replyProtocolVersion = WORKER_POOL_PROTOCOL_VERSION;
  mono += 35_000;
  await pool.pingNode("worker-a");
  await pool.pingNode("worker-a");
  const thirdPing = await pool.pingNode("worker-a");
  assert.equal(thirdPing.state, "healthy");

  const remoteProber = createRemoteSandboxProber(pool);

  // (c) Monotonic 45s selection cache + live preflight bypassCache: true
  const firstSel = await probeSandboxForTarget(
    { targetHostId: "worker-a", projectId: "proj_a", bypassCache: false },
    "primary-host",
    undefined,
    { remoteProber },
  );
  assert.deepEqual(firstSel, { available: true });
  assert.equal(probeCallCount, 1);
  assert.deepEqual(probeTimeoutsObserved, [10_000]);

  // Within TTL (44s later, keeping heartbeat fresh < 30s): cache hit -> 0 new RPC
  mono += 20_000;
  await pool.pingNode("worker-a");
  mono += REMOTE_SANDBOX_PROBE_CACHE_TTL_MS - 21_000;
  const cachedSel = await probeSandboxForTarget(
    { targetHostId: "worker-a", projectId: "proj_a", bypassCache: false },
    "primary-host",
    undefined,
    { remoteProber },
  );
  assert.deepEqual(cachedSel, { available: true });
  assert.equal(probeCallCount, 1, "monotonic selection cache hit within 45s TTL");

  // Live admission preflight (`bypassCache: true`) ALWAYS performs fresh RPC even within TTL
  const liveAdmission = await probeSandboxForTarget(
    { targetHostId: "worker-a", projectId: "proj_a", bypassCache: true },
    "primary-host",
    undefined,
    { remoteProber },
  );
  assert.deepEqual(liveAdmission, { available: true });
  assert.equal(probeCallCount, 2, "bypassCache: true performs live RPC");

  // After TTL expires (45s): cache miss -> fresh RPC
  mono += REMOTE_SANDBOX_PROBE_CACHE_TTL_MS;
  await pool.pingNode("worker-a"); // keep heartbeat fresh
  const afterTtl = await probeSandboxForTarget(
    { targetHostId: "worker-a", projectId: "proj_a", bypassCache: false },
    "primary-host",
    undefined,
    { remoteProber },
  );
  assert.deepEqual(afterTtl, { available: true });
  assert.equal(probeCallCount, 3, "cache expires after 45s monotonic TTL");

  // Boot ID change invalidates cache immediately
  currentBootId = "boot-k:daemon-2";
  await pool.pingNode("worker-a"); // detects boot change -> enters cooldown & invalidates cache
  assert.equal(pool.getCachedSandboxProbe("worker-a"), null);

  // Recover node on daemon-2
  mono += 650_000;
  await pool.pingNode("worker-a");
  await pool.pingNode("worker-a");
  await pool.pingNode("worker-a");
  assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");

  // Protocol v1 on probeSandbox itself also fails closed
  replyProtocolVersion = 1;
  const badProtoProbe = await probeSandboxForTarget(
    { targetHostId: "worker-a", projectId: "proj_a", bypassCache: true },
    "primary-host",
    undefined,
    { remoteProber },
  );
  assert.equal(badProtoProbe.available, false);
  assert.equal(badProtoProbe.reason, "protocol-version-mismatch");
  assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown");

  // Recover again, then test loopback isolation breach (`loopbackIsolated: false`)
  replyProtocolVersion = WORKER_POOL_PROTOCOL_VERSION;
  mono += 650_000;
  await pool.pingNode("worker-a");
  await pool.pingNode("worker-a");
  await pool.pingNode("worker-a");
  assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");

  replyAvailable = false;
  replyLoopbackIsolated = false;
  replyReason = "loopback-isolation-failed";
  const breach = await probeSandboxForTarget(
    { targetHostId: "worker-a", projectId: "proj_a", bypassCache: true },
    "primary-host",
    undefined,
    { remoteProber },
  );
  assert.equal(breach.available, false);
  assert.equal(breach.code, "sandbox-unavailable");
  assert.equal(breach.reason, "loopback-isolation-failed");
  assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown");

  // (b) Exercise real `src/host.ts` handler `worker-pool.probeSandbox`
  const tmp = makeTempDir("orch-p2-host-");
  const ctx = makeFakeHostContext(join(tmp, "data"), join(tmp, "tmp"));
  const runtimeBreach = createWorkerHostRuntime({
    kernelBootId: "k1",
    daemonInstanceId: "d1",
    probeSandboxDetailed: async () => ({
      available: false,
      code: "sandbox-unavailable",
      reason: "loopback-isolation-failed",
      stderr: "",
      loopbackIsolated: false,
    }),
  });
  try {
    const hostBreach = await runtimeBreach.handlers["worker-pool.probeSandbox"](
      { includeLoopbackCheck: true },
      ctx,
    );
    assert.equal(hostBreach.protocolVersion, WORKER_POOL_PROTOCOL_VERSION);
    assert.equal(hostBreach.available, false);
    assert.equal(hostBreach.code, "sandbox-unavailable");
    assert.equal(hostBreach.reason, "loopback-isolation-failed");
    assert.equal(hostBreach.loopbackIsolated, false);
  } finally {
    await runtimeBreach.dispose();
  }

  // Real bwrap --unshare-all + 127.0.0.1:0 loopback isolation check when host supports bwrap
  const bwrapCheck = spawnSync("bwrap", [
    "--unshare-all",
    "--die-with-parent",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--",
    "true",
  ]);
  if (bwrapCheck.status === 0) {
    const runtimeReal = createWorkerHostRuntime({
      kernelBootId: "k-real",
      daemonInstanceId: "d-real",
    });
    try {
      const realProbe = await runtimeReal.handlers["worker-pool.probeSandbox"](
        { includeLoopbackCheck: true },
        ctx,
      );
      assert.equal(realProbe.protocolVersion, WORKER_POOL_PROTOCOL_VERSION);
      assert.equal(realProbe.available, true, realProbe.reason || realProbe.stderr);
      assert.equal(realProbe.loopbackIsolated, true);
    } finally {
      await runtimeReal.dispose();
    }
  }
});

test("PLUG-486 (P3) single worker probe failure degrades only that node without global sandbox hold and cascades to next node or local primary", async () => {
  const tmp = makeTempDir("orch-p3-");
  const repo = join(tmp, "repo");
  const baseSha = initGitRepo(repo);
  const { db, store } = initStore();
  let mono = 50_000;

  let workerAProbeOk = false;
  let workerBProbeOk = true;

  const hostBData = join(tmp, "host-b-data");
  const hostBTemp = join(tmp, "host-b-tmp");
  const hostBRuntime = createWorkerHostRuntime({
    kernelBootId: "kb",
    daemonInstanceId: "db",
    monotonicNowMs: () => mono,
    probeBwrap: async () => true,
    probeSandboxDetailed: async () =>
      workerBProbeOk
        ? { available: true, stderr: "", loopbackIsolated: true }
        : {
            available: false,
            code: "sandbox-unavailable",
            reason: "bwrap-unavailable",
            stderr: "bwrap failed",
            loopbackIsolated: false,
          },
  });
  const hostBCtx = makeFakeHostContext(hostBData, hostBTemp);

  const hostClient: WorkerPoolHostClient = {
    call: async (method, input, options) => {
      if (options.hostId === "worker-a") {
        if (method === "worker-pool.ping") {
          return healthyHeartbeat({ sandbox_boot_id: "ka:da" }) as never;
        }
        if (method === "worker-pool.probeSandbox") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            available: workerAProbeOk,
            ...(workerAProbeOk
              ? {}
              : {
                  code: "sandbox-unavailable" as const,
                  reason: "loopback-isolation-failed",
                }),
            stderr: "",
            sandboxBootId: "ka:da",
            loopbackIsolated: workerAProbeOk,
          } as never;
        }
        throw new Error(`unexpected worker-a rpc ${String(method)}`);
      }
      if (options.hostId === "worker-b") {
        if (method === "worker-pool.ping") {
          return healthyHeartbeat({ sandbox_boot_id: "kb:db" }) as never;
        }
        const handler = (hostBRuntime.handlers as Record<string, Function>)[String(method)];
        assert.ok(handler, `missing handler ${String(method)}`);
        return (await handler(input, hostBCtx)) as never;
      }
      throw new Error(`unknown host ${options.hostId}`);
    },
  };

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolJson([
          { id: "worker-a", hostId: "worker-a", maxCheckSlots: 1, maxDelegateSlots: 2 },
          { id: "worker-b", hostId: "worker-b", maxCheckSlots: 1, maxDelegateSlots: 2 },
        ]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => mono,
    });
    await pool.pingAll();
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");
    assert.equal(pool.getNodeByHostId("worker-b")?.state, "healthy");

    const remoteProber = createRemoteSandboxProber(pool);
    const policy = {
      routes: {
        pub: { preset: "p", provider: "opencode", trust: "public" as const },
      },
    } as unknown as Pick<Policy, "routes">;

    registerSandboxProber(
      (target) =>
        probeSandboxForTarget(target, "primary-host", async () => ({ available: true }), {
          remoteProber,
        }),
      { localHostId: "primary-host" },
    );

    try {
      // (a-b) Remote failure on worker-a puts ONLY worker-a into cooldown and sets 0 global sandbox holds
      const admFail = await sandboxAdmission(store, policy, {
        implemented: true,
        localHostId: "primary-host",
        target: { targetHostId: "worker-a", projectId: "proj_a" },
      });
      assert.equal(admFail.probe?.available, false);
      assert.equal(admFail.available("pub"), false);
      assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown");
      assert.equal(pool.getNodeByHostId("worker-b")?.state, "healthy");
      assert.equal(
        store.holds().filter((h) => h.scope === "sandbox").length,
        0,
        "remote worker probe failure must NOT create global sandbox route_holds",
      );

      // spec_review note 2: remote probe SUCCESS on worker-b must NOT clear a pre-existing local primary sandbox hold
      store.hold(
        "pub",
        Date.now() + 60_000,
        "sandbox-unavailable: local primary bwrap down",
        "sandbox",
      );
      const admOk = await sandboxAdmission(store, policy, {
        implemented: true,
        localHostId: "primary-host",
        target: { targetHostId: "worker-b", projectId: "proj_a" },
      });
      assert.equal(admOk.probe?.available, true);
      assert.equal(admOk.available("pub"), true, "verified remote worker ignores local sandbox hold");
      assert.equal(
        store.holds().filter((h) => h.scope === "sandbox").length,
        1,
        "remote probe success must NOT clear local primary sandbox hold",
      );
      store.unhold("pub", "sandbox-unavailable:", "sandbox");

      // (c) Cascade: re-enable worker-a as healthy (lexicographically first), fail its probe -> cascades to worker-b!
      mono += 650_000;
      await pool.pingAll();
      await pool.pingAll();
      await pool.pingAll();
      assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");
      assert.equal(pool.getNodeByHostId("worker-b")?.state, "healthy");

      const row1 = store.insert({
        taskKey: "PLUG-20",
        projectId: "proj_a",
        coordinatorThreadId: "thr_c",
        level: "simple",
        route: "r",
        preset: "p",
        provider: "p",
      });
      const prep1 = await prepareRemoteDelegation({
        store,
        workerPoolHealth: pool,
        delegationId: row1.id,
        taskKey: "PLUG-20",
        projectId: "proj_a",
        repoPath: repo,
        repoKey: sha256Hex("proj_a:repo"),
        baseSha,
        probeRemoteSandbox: (t) =>
          probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
      });
      assert.equal(prep1.mode, "remote");
      assert.equal(prep1.node.id, "worker-b", "failed worker-a cascaded cleanly to healthy worker-b");
      assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown");
      assert.equal(pool.getNodeByHostId("worker-b")?.state, "healthy");
      pool.releaseDelegateSlot(row1.id);

      // When worker-b also fails probe -> degrades transparently to local primary
      workerBProbeOk = false;
      pool.invalidateSandboxProbeCache("worker-b");
      const row2 = store.insert({
        taskKey: "PLUG-21",
        projectId: "proj_a",
        coordinatorThreadId: "thr_c",
        level: "simple",
        route: "r",
        preset: "p",
        provider: "p",
      });
      const prep2 = await prepareRemoteDelegation({
        store,
        workerPoolHealth: pool,
        delegationId: row2.id,
        taskKey: "PLUG-21",
        projectId: "proj_a",
        repoPath: repo,
        repoKey: sha256Hex("proj_a:repo"),
        baseSha,
        probeRemoteSandbox: (t) =>
          probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
      });
      assert.equal(prep2.mode, "local");
      assert.equal(prep2.reason, "all-remote-nodes-failed");
      assert.equal(pool.getNodeByHostId("worker-b")?.state, "cooldown");

      // Local primary probe remains completely unaffected
      const localRes = await probeSandboxForTarget(
        { targetHostId: "primary-host", projectId: "proj_a" },
        "primary-host",
        async () => ({ available: true }),
        { remoteProber },
      );
      assert.deepEqual(localRes, { available: true });

      // Regression (review note #3): remote `runLiveSandboxProbe` must NOT overwrite
      // the primary server's diagnostic `currentSandboxProbe()`.
      recordSandboxProbe({ available: true });
      const remoteLiveFail = await runLiveSandboxProbe({
        targetHostId: "worker-b",
        projectId: "proj_a",
        bypassCache: true,
      });
      assert.equal(remoteLiveFail.available, false);
      assert.deepEqual(
        currentSandboxProbe(),
        { available: true },
        "failed remote live probe must not clobber primary server currentSandboxProbe()",
      );
    } finally {
      recordSandboxProbe(null);
      registerSandboxProber(null);
    }
  } finally {
    await hostBRuntime.dispose();
    db.close();
  }
});

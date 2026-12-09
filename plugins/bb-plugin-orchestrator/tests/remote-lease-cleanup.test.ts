/**
 * Acceptance & unit tests for PLUG-487 (Phase 3B v2 — ADR-0071,
 * docs/specs/orchestrator-worker-pool.md §7–§8, docs/specs/acceptance/PLUG-487.md):
 *
 * - P1: Protocol v3 fail-closed v2↔v3, 10 s renewDelegationLease loop, worker retainWorker lifecycle
 * - P2: Worker monotonic 30 s lease expiry fences local epoch, writes marker outside Git tree,
 *       invokes injected killProcessesWithCwdUnder immune to wall-clock jumps
 * - P3: Explicit worker-pool.fenceDelegation closes epoch idempotently and blocks renewals
 * - P4: Server unified 60 s split-brain barrier, renewAckMonoMs, quarantine renew cutoff & safe-window recovery,
 *       cooldown + 3-ping recovery, confirmStop without watchdog-stop deadlock, checkTimers quarantine guard,
 *       single-route remote-lease-failover, BEGIN IMMEDIATE late a<N> rejection, serverStartMonoMs on restart
 * - P5: Proven sandboxBootId change or worker fenced:true bypasses 60 s quarantine immediately
 * - P6: Long LLM silence with healthy confirmed lease (processesAlive: true) never triggers host drop/failover;
 *       non-destructive maxRunSeconds notice still fires
 * - P7: Append-only migration 79 (remote_cleanup_queue) at tail of MIGRATIONS + idempotent unique UPSERT
 * - P8: Offline cleanup enqueue (incl. janitor.taskCleanup skipping active rows), --dry-run / report / disabled §15,
 *       janitor apply & onNodeHealthy (healthy/busy) drain with pre-kill, exponential backoff, delete on removed/alreadyGone
 * - P9: experimental_host.deleted purges remote_cleanup_queue rows for deleted host only
 *
 * Public-repo hygiene: zero real hosts/IPs/ports/logins, zero 6+ char thr_/proj_/host_/env_ IDs,
 * zero user home paths, fake bb.host transport, injected monotonic clocks & timers (no blind sleeps).
 */
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExperimentalHostRpcContext, ExperimentalHostWorkerLease } from "@get-bb/plugin-sdk/host";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  COOLDOWN_RECOVERY_PINGS,
  COOLDOWN_STEPS_MS,
  LEASE_RENEW_INTERVAL_MS,
  REMOTE_CLEANUP_BACKOFF_BASE_MS,
  REMOTE_CLEANUP_BACKOFF_MAX_MS,
  SERVER_LEASE_EXPIRE_MS,
  WORKER_LEASE_KILL_MS,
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
  createWorkerHostRuntime,
  resolveDelegationFenceMarkerPath,
  resolveDelegationWorkspaceDir,
} from "../src/host.js";
import {
  LeaseFailoverQuarantine,
  cleanupRemoteDelegationOrEnqueue,
  computeRemoteCleanupBackoffMs,
  drainRemoteCleanupQueue,
  formatDelegationLeaseId,
  prepareRemoteDelegation,
  pullRemoteDelegationIntoQuarantine,
  startDelegationLeaseLoop,
} from "../src/remote-delegate.js";
import { createRemoteSandboxProber, probeSandboxForTarget } from "../src/zero-leak-sandbox.js";
import { DelegationStore, JanitorStore, MIGRATIONS } from "../src/store.js";
import { createWatchdog } from "../src/watchdog.js";
import { createJanitor } from "../src/janitor.js";
import { parsePolicy } from "../src/policy.js";
import { createPlugin } from "../server.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function openTestStore(): { db: Database.Database; store: DelegationStore; janitorStore: JanitorStore } {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db), janitorStore: new JanitorStore(db) };
}

function makeFakeHostContext(
  dataDir: string,
  tempDir: string,
): {
  ctx: ExperimentalHostRpcContext;
  getRetainCalls: () => number;
  getDisposeCalls: () => number;
  getActiveRetains: () => number;
  abortController: AbortController;
} {
  let retainCalls = 0;
  let disposeCalls = 0;
  let activeRetains = 0;
  const abortController = new AbortController();
  const ctx = {
    hostId: "worker-a",
    experimental_paths: { dataDir, tempDir },
    lifecycle: { signal: abortController.signal },
    experimental_retainWorker: (): ExperimentalHostWorkerLease => {
      retainCalls += 1;
      activeRetains += 1;
      let disposed = false;
      return {
        dispose: async () => {
          if (disposed) return;
          disposed = true;
          disposeCalls += 1;
          activeRetains = Math.max(0, activeRetains - 1);
        },
      };
    },
  } as unknown as ExperimentalHostRpcContext;
  return {
    ctx,
    getRetainCalls: () => retainCalls,
    getDisposeCalls: () => disposeCalls,
    getActiveRetains: () => activeRetains,
    abortController,
  };
}

function makePoolConfig(
  nodes: Array<{
    id: string;
    hostId: string;
    maxDelegateSlots?: number;
    maxCheckSlots?: number;
    enabled?: boolean;
    draining?: boolean;
    cacheRoot?: string;
  }>,
): string {
  return JSON.stringify({
    enabled: true,
    nodes: nodes.map((n) => ({
      id: n.id,
      hostId: n.hostId,
      enabled: n.enabled ?? true,
      draining: n.draining ?? false,
      maxCheckSlots: n.maxCheckSlots ?? 1,
      maxDelegateSlots: n.maxDelegateSlots ?? 2,
      ...(n.cacheRoot ? { cacheRoot: n.cacheRoot } : {}),
    })),
  });
}

function makeWorkerHostClient(
  hosts: Record<
    string,
    {
      runtime: ReturnType<typeof createWorkerHostRuntime>;
      ctx: ExperimentalHostRpcContext;
    }
  >,
  opts?: {
    intercept?: (
      method: string,
      hostId: string,
      input: unknown,
      next: () => Promise<unknown>,
    ) => Promise<unknown>;
  },
): WorkerPoolHostClient {
  return {
    call: (async (method: string, input: unknown, callOpts: { hostId: string }) => {
      const target = hosts[callOpts.hostId];
      const next = async () => {
        if (!target) throw new Error(`host unreachable: ${callOpts.hostId}`);
        const fn = (
          target.runtime.handlers as Record<
            string,
            (inp: unknown, ctx: ExperimentalHostRpcContext) => Promise<unknown>
          >
        )[method];
        if (!fn) throw new Error(`unknown RPC method: ${method}`);
        return fn(input, target.ctx);
      };
      if (opts?.intercept) {
        return opts.intercept(method, callOpts.hostId, input, next);
      }
      return next();
    }) as WorkerPoolHostClient["call"],
  };
}

function healthyHeartbeat(
  overrides: Partial<WorkerHeartbeatResponse> = {},
): WorkerHeartbeatResponse {
  return {
    protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
    sandbox_boot_id: "boot-1:daemon-1",
    runtimeAlive: true,
    bwrapAvailable: true,
    freeRamMb: 8192,
    guestFreeDiskMb: 40_000,
    hostBackingFreeDiskMb: 80_000,
    effectiveFreeDiskMb: 40_000,
    hostBackingDiskError: null,
    nodeVersion: process.version,
    arch: process.arch,
    activeCheckLeases: 0,
    activeDelegationLeases: 0,
    ...overrides,
  };
}

/** Deterministic fake timer scheduler supporting `.unref()`. */
function createFakeTimers() {
  let nextId = 1;
  const timeouts = new Map<
    number,
    { fn: () => void; delayMs: number; unrefCalled: boolean; active: boolean }
  >();
  const intervals = new Map<
    number,
    { fn: () => void; delayMs: number; unrefCalled: boolean; active: boolean }
  >();

  const setTimeoutFn = ((fn: () => void, delayMs = 0) => {
    const id = nextId++;
    const rec = { fn, delayMs, unrefCalled: false, active: true };
    timeouts.set(id, rec);
    return {
      __fakeId: id,
      unref() {
        rec.unrefCalled = true;
      },
    } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  const clearTimeoutFn = ((handle: unknown) => {
    const id = (handle as { __fakeId?: number } | null)?.__fakeId;
    if (id !== undefined) {
      const rec = timeouts.get(id);
      if (rec) rec.active = false;
      timeouts.delete(id);
    }
  }) as unknown as typeof clearTimeout;

  const setIntervalFn = ((fn: () => void, delayMs = 0) => {
    const id = nextId++;
    const rec = { fn, delayMs, unrefCalled: false, active: true };
    intervals.set(id, rec);
    return {
      __fakeId: id,
      unref() {
        rec.unrefCalled = true;
      },
    } as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;

  const clearIntervalFn = ((handle: unknown) => {
    const id = (handle as { __fakeId?: number } | null)?.__fakeId;
    if (id !== undefined) {
      const rec = intervals.get(id);
      if (rec) rec.active = false;
      intervals.delete(id);
    }
  }) as unknown as typeof clearInterval;

  return {
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    timeouts,
    intervals,
    fireAllTimeouts() {
      for (const [id, rec] of [...timeouts.entries()]) {
        if (!rec.active) continue;
        timeouts.delete(id);
        rec.active = false;
        rec.fn();
      }
    },
    fireAllIntervals() {
      for (const rec of [...intervals.values()]) {
        if (!rec.active) continue;
        rec.fn();
      }
    },
  };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    }
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

// ── P1 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P1) protocol v3 fail-closed v2 mismatch, 10s renewDelegationLease loop and worker retainWorker lifecycle", async () => {
  // (a) Protocol v3 & new strict non-retryable methods + explicit timeouts
  assert.equal(WORKER_POOL_PROTOCOL_VERSION, 3);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.renewDelegationLeaseMs, 10_000);
  assert.equal(WORKER_POOL_RPC_TIMEOUTS.fenceDelegationMs, 15_000);
  for (const method of [
    "worker-pool.renewDelegationLease",
    "worker-pool.fenceDelegation",
  ] as const) {
    const def = workerPoolHostContract[method];
    assert.ok(def, `contract missing ${method}`);
    assert.equal(def.experimental_retryable, false);
    assert.equal(def.input.safeParse({ __unknownKey: 1 }).success, false, `${method} must be .strict()`);
  }

  // Incompatible v2 worker rejected fail-closed & placed in cooldown
  let monoNow = 10_000;
  const v2Client: WorkerPoolHostClient = {
    call: (async (method: string) => {
      if (method === "worker-pool.ping") {
        return healthyHeartbeat({ protocolVersion: 2 });
      }
      if (method === "worker-pool.renewDelegationLease") {
        return {
          protocolVersion: 2,
          sandboxBootId: "boot-1:daemon-1",
          alive: true,
          fenced: false,
          processesAlive: true,
          activeProcesses: 1,
        };
      }
      throw new Error(`unexpected method ${method}`);
    }) as WorkerPoolHostClient["call"],
  };
  const v2Pool = new WorkerPoolHealth({
    hostClient: v2Client,
    readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-v2", hostId: "worker-v2" }]),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => monoNow,
  });
  const pingV2 = await v2Pool.pingNode("node-v2");
  assert.equal(pingV2.ok, false);
  assert.equal(pingV2.state, "cooldown");
  assert.match(pingV2.error ?? "", /protocol-version-mismatch/);

  // (b) & (c) Full v3 worker runtime: retainWorker lifecycle + 10 s renewDelegationLease loop
  const tmp = makeTempDir("orch-p1-");
  const repo = join(tmp, "repo");
  const dataDir = join(tmp, "data");
  const tempDir = join(tmp, "temp");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();
  const fakeHost = makeFakeHostContext(dataDir, tempDir);
  const killedCalls: Array<{ directories: readonly string[]; graceMs?: number }> = [];
  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    kernelBootId: "kboot-1",
    daemonInstanceId: "d1",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({
      available: true,
      stderr: "",
      loopbackIsolated: true,
    }),
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 40_000,
    listProcessesWithCwdUnder: async (dirs) => [
      { pid: 4101, cwd: dirs[0]! },
      { pid: 4102, cwd: dirs[0]! },
    ],
    killProcessesWithCwdUnder: async (args) => {
      killedCalls.push(args);
      return [{ pid: 4101, cwd: args.directories[0]! }];
    },
  });

  try {
    const renewCalls: unknown[] = [];
    const hostClient = makeWorkerHostClient(
      { "worker-a": { runtime, ctx: fakeHost.ctx } },
      {
        intercept: async (method, _hostId, input, next) => {
          if (method === "worker-pool.renewDelegationLease") renewCalls.push(input);
          return next();
        },
      },
    );
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });

    // Ping keeps retainCalls === 1 (global retainedLease only, Phase 1 invariant)
    const p = await pool.pingNode("node-a");
    assert.equal(p.ok, true);
    assert.equal(fakeHost.getRetainCalls(), 1, "ping acquires only global retainedLease");
    assert.equal(runtime.isRetained(), true);

    const row = store.insert({
      taskKey: "PLUG-701",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    const remoteProber = createRemoteSandboxProber(pool);
    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-701",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep.mode, "remote");
    assert.equal(fakeHost.getRetainCalls(), 2, "prepareDelegation takes additive per-delegation workerLease");
    assert.equal(fakeHost.getActiveRetains(), 2);
    assert.equal(runtime.getActiveDelegationLeaseCount(), 1);
    assert.equal(runtime.isRetained(), true);

    // Server 10 s renewDelegationLease loop
    const timers = createFakeTimers();
    const renewedAcks: number[] = [];
    const loop = startDelegationLeaseLoop({
      delegationId: row.id,
      epoch: prep.epoch,
      hostId: "worker-a",
      nodeId: "node-a",
      expectedBootId: prep.sandboxBootId,
      workerPoolHealth: pool,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      onRenewed: ({ renewAckMonoMs, response }) => {
        renewedAcks.push(renewAckMonoMs);
        assert.equal(response.protocolVersion, 3);
        assert.equal(response.alive, true);
        assert.equal(response.fenced, false);
        assert.equal(response.processesAlive, true);
        assert.equal(response.activeProcesses, 2);
      },
    });
    assert.equal(timers.intervals.size, 1);
    const [intervalRec] = [...timers.intervals.values()];
    assert.equal(intervalRec!.delayMs, LEASE_RENEW_INTERVAL_MS);
    assert.equal(intervalRec!.unrefCalled, true, "lease interval must call .unref()");

    monoNow += 10_000;
    timers.fireAllIntervals();
    await waitUntil(() => renewedAcks.length === 1, "renewDelegationLease ack in P1");
    assert.equal(renewCalls.length, 1);
    assert.deepEqual(renewCalls[0], {
      delegationId: row.id,
      epoch: prep.epoch,
      leaseId: formatDelegationLeaseId(row.id, prep.epoch),
    });
    assert.equal(renewedAcks.length, 1);
    assert.equal(loop.hasFreshLease(), true);

    await loop.stopAndWait();

    // Fencing disposes ONLY the per-delegation workerLease; global retainedLease stays alive until dispose()
    await hostClient.call(
      "worker-pool.fenceDelegation",
      { delegationId: row.id, epoch: prep.epoch, reason: "done" },
      { hostId: "worker-a", timeoutMs: WORKER_POOL_RPC_TIMEOUTS.fenceDelegationMs },
    );
    assert.equal(fakeHost.getDisposeCalls(), 1, "only per-delegation lease disposed on fence");
    assert.equal(fakeHost.getActiveRetains(), 1, "global retainedLease stays active until host dispose()");
    assert.equal(runtime.isRetained(), true);

    await runtime.dispose();
    assert.equal(fakeHost.getDisposeCalls(), 2, "global retainedLease disposed on host dispose()");
    assert.equal(fakeHost.getActiveRetains(), 0);
    assert.equal(runtime.isRetained(), false);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── P2 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P2) worker monotonic 30s lease expiry fences local epoch, writes marker and invokes injected killProcessesWithCwdUnder immune to wall-clock jumps", async () => {
  const tmp = makeTempDir("orch-p2-");
  const repo = join(tmp, "repo");
  const dataDir = join(tmp, "data");
  const tempDir = join(tmp, "temp");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();

  let monoNow = 50_000;
  let wallNow = 1_700_000_000_000;
  const killCalls: Array<{ directories: readonly string[]; graceMs?: number }> = [];
  const fencedEvents: Array<{ delegationId: number; epoch: number; reason: string; killedPids: number[] }> = [];
  const fakeHost = makeFakeHostContext(dataDir, tempDir);

  let watchdogTickResolve: (() => void) | null = null;
  const waitForTick = () =>
    new Promise<void>((resolveTick, rejectTick) => {
      // Keep the event loop referenced while waiting for the unref()'d lease watchdog tick.
      const guard = setTimeout(() => {
        watchdogTickResolve = null;
        rejectTick(new Error("timed out waiting for lease watchdog tick"));
      }, 5_000);
      watchdogTickResolve = () => {
        clearTimeout(guard);
        resolveTick();
      };
    });

  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    wallNowMs: () => wallNow,
    workerLeaseKillMs: WORKER_LEASE_KILL_MS,
    leaseCheckIntervalMs: 10,
    kernelBootId: "kboot-2",
    daemonInstanceId: "d2",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 40_000,
    killProcessesWithCwdUnder: async (args) => {
      killCalls.push(args);
      return [{ pid: 9001, cwd: args.directories[0]! }];
    },
    onDelegationLeaseFenced: (info) => {
      fencedEvents.push({
        delegationId: info.delegationId,
        epoch: info.epoch,
        reason: info.reason,
        killedPids: info.killedPids,
      });
    },
    onLeaseWatchdogTick: () => {
      const r = watchdogTickResolve;
      watchdogTickResolve = null;
      r?.();
    },
  });

  try {
    const hostClient = makeWorkerHostClient({ "worker-a": { runtime, ctx: fakeHost.ctx } });
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    await pool.pingNode("node-a");

    const row = store.insert({
      taskKey: "PLUG-702",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    const remoteProber = createRemoteSandboxProber(pool);
    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-702",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep.mode, "remote");

    // Huge wall-clock jumps forward (+2h) and backward (-2h) while monotonic < 30s must NOT trigger kill
    wallNow += 2 * 3_600_000;
    monoNow += 15_000;
    await waitForTick();
    wallNow -= 4 * 3_600_000;
    monoNow += 14_500; // total monotonic elapsed = 29_500 < 30_000
    await waitForTick();
    assert.equal(killCalls.length, 0, "wall-clock jumps must not trigger lease kill before 30 s monotonic");
    assert.equal(fencedEvents.length, 0);

    // Cross 30_000 ms monotonic -> immediate autonomous fence + marker + injected kill
    monoNow += 500; // total monotonic elapsed = 30_000
    await waitForTick();
    await waitUntil(() => fencedEvents.length === 1, "autonomous 30s fenceLocalDelegation in P2");

    assert.equal(killCalls.length, 1);
    assert.deepEqual(killCalls[0], {
      directories: [prep.workspacePath],
      graceMs: 5_000,
    });
    assert.equal(fencedEvents.length, 1);
    assert.equal(fencedEvents[0]!.reason, "lease-expired");
    assert.deepEqual(fencedEvents[0]!.killedPids, [9001]);

    // Marker exists strictly OUTSIDE the Git working tree (git status --porcelain stays clean)
    const cacheRoot = join(dataDir, "worker-pool");
    const markerPath = resolveDelegationFenceMarkerPath(cacheRoot, row.id, prep.epoch);
    assert.equal(existsSync(markerPath), true, "persistent fence marker written");
    assert.equal(markerPath.startsWith(prep.workspacePath), false, "marker must live outside Git workspacePath");
    const markerJson = JSON.parse(readFileSync(markerPath, "utf8")) as { reason: string; epoch: number };
    assert.equal(markerJson.reason, "lease-expired");
    assert.equal(markerJson.epoch, prep.epoch);
    assert.equal(git(prep.workspacePath, ["status", "--porcelain"]), "", "Git working tree remains clean");

    // Subsequent renewDelegationLease returns { alive: false, fenced: true }
    const renewAfter = await hostClient.call(
      "worker-pool.renewDelegationLease",
      {
        delegationId: row.id,
        epoch: prep.epoch,
        leaseId: formatDelegationLeaseId(row.id, prep.epoch),
      },
      { hostId: "worker-a", timeoutMs: 10_000 },
    );
    assert.equal(renewAfter.protocolVersion, 3);
    assert.equal(renewAfter.alive, false);
    assert.equal(renewAfter.fenced, true);
    assert.equal(renewAfter.errorCode, "lease-expired");
  } finally {
    await runtime.dispose();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── P3 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P3) fenceDelegation closes local epoch, kills cwd process tree idempotently and blocks subsequent renewals", async () => {
  const tmp = makeTempDir("orch-p3-");
  const repo = join(tmp, "repo");
  const dataDir = join(tmp, "data");
  const tempDir = join(tmp, "temp");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();

  let monoNow = 1_000;
  const killCalls: Array<{ directories: readonly string[]; graceMs?: number }> = [];
  let fencedHookCount = 0;
  const fakeHost = makeFakeHostContext(dataDir, tempDir);
  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    kernelBootId: "kboot-3",
    daemonInstanceId: "d3",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 40_000,
    killProcessesWithCwdUnder: async (args) => {
      killCalls.push(args);
      return [
        { pid: 7001, cwd: args.directories[0]! },
        { pid: 7002, cwd: args.directories[0]! },
      ];
    },
    onDelegationLeaseFenced: () => {
      fencedHookCount += 1;
    },
  });

  try {
    const hostClient = makeWorkerHostClient({ "worker-a": { runtime, ctx: fakeHost.ctx } });
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    await pool.pingNode("node-a");

    const row = store.insert({
      taskKey: "PLUG-703",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    const remoteProber = createRemoteSandboxProber(pool);
    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-703",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep.mode, "remote");
    assert.equal(fakeHost.getActiveRetains(), 2);

    const fence1 = await hostClient.call(
      "worker-pool.fenceDelegation",
      { delegationId: row.id, epoch: prep.epoch, reason: "cancelled" },
      { hostId: "worker-a", timeoutMs: 15_000 },
    );
    assert.equal(fence1.protocolVersion, 3);
    assert.equal(fence1.fenced, true);
    assert.deepEqual(fence1.killedPids, [7001, 7002]);
    assert.equal(fence1.sandboxBootId, "kboot-3:d3");
    assert.equal(killCalls.length, 1);
    assert.deepEqual(killCalls[0], { directories: [prep.workspacePath], graceMs: 5_000 });
    assert.equal(fakeHost.getActiveRetains(), 1, "per-delegation workerLease released");

    const cacheRoot = join(dataDir, "worker-pool");
    const markerPath = resolveDelegationFenceMarkerPath(cacheRoot, row.id, prep.epoch);
    assert.equal(existsSync(markerPath), true);
    assert.equal(git(prep.workspacePath, ["status", "--porcelain"]), "");

    // Idempotent second call: still fenced: true, no double kill or double hook
    const fence2 = await hostClient.call(
      "worker-pool.fenceDelegation",
      { delegationId: row.id, epoch: prep.epoch, reason: "cancelled-repeat" },
      { hostId: "worker-a", timeoutMs: 15_000 },
    );
    assert.equal(fence2.protocolVersion, 3);
    assert.equal(fence2.fenced, true);
    assert.equal(killCalls.length, 1, "idempotent repeat fenceDelegation must not double-kill");
    assert.equal(fencedHookCount, 1);

    // Subsequent renewDelegationLease returns alive: false, fenced: true
    const renewAfter = await hostClient.call(
      "worker-pool.renewDelegationLease",
      {
        delegationId: row.id,
        epoch: prep.epoch,
        leaseId: formatDelegationLeaseId(row.id, prep.epoch),
      },
      { hostId: "worker-a", timeoutMs: 10_000 },
    );
    assert.equal(renewAfter.alive, false);
    assert.equal(renewAfter.fenced, true);
    assert.equal(renewAfter.errorCode, "epoch-fenced");
  } finally {
    await runtime.dispose();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── P4 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P4) server 60s split-brain barrier holds reissue in non-blocking quarantine, puts node in cooldown with 3-ping recovery and rejects late a<N> via BEGIN IMMEDIATE", async () => {
  const tmp = makeTempDir("orch-p4-");
  const repo = join(tmp, "repo");
  const dataDirA = join(tmp, "data-a");
  const tempDirA = join(tmp, "temp-a");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();

  let monoNow = 100_000;
  let wallNow = 1_700_000_000_000;
  const fakeA = makeFakeHostContext(dataDirA, tempDirA);
  const runtimeA = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    wallNowMs: () => wallNow,
    kernelBootId: "kboot-a",
    daemonInstanceId: "da",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 40_000,
    listProcessesWithCwdUnder: async (dirs) => [{ pid: 5001, cwd: dirs[0]! }],
    killProcessesWithCwdUnder: async (args) => [{ pid: 5001, cwd: args.directories[0]! }],
  });

  let dropWorkerA = false;
  let highRttMs = 0;
  let renewRpcAttempts = 0;
  let fenceRpcAttempts = 0;
  const hostClient = makeWorkerHostClient(
    { "worker-a": { runtime: runtimeA, ctx: fakeA.ctx } },
    {
      intercept: async (method, _hostId, _input, next) => {
        if (method === "worker-pool.renewDelegationLease") {
          renewRpcAttempts += 1;
        }
        if (method === "worker-pool.fenceDelegation") {
          fenceRpcAttempts += 1;
        }
        if (dropWorkerA) {
          throw new Error("ETIMEDOUT: silent network partition");
        }
        const res = await next();
        if (method === "worker-pool.renewDelegationLease" && highRttMs > 0) {
          // Simulate high RTT before response arrives on server
          monoNow += highRttMs;
        }
        return res;
      },
    },
  );

  const timers = createFakeTimers();
  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    store.onDelegationFinished = (id) => pool.releaseDelegateSlot(id);
    await pool.pingNode("node-a");

    // Single-route level (`chain: ["r1"]`) with `autoFallback: true` + second level with `autoFallback: false`
    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        firstResponseSeconds: 30,
        levels: {
          single: { chain: ["r1"], autoFallback: true },
          noauto: { chain: ["r1"], autoFallback: false },
        },
        routes: {
          r1: { preset: "p1", provider: "codex" },
        },
      }),
      new Set(["p1"]),
    ).policy!;

    const reissuedRows: Array<{ id: number; route: string }> = [];
    let threadsStopCalls = 0;
    const wd = createWatchdog({
      store,
      workerPoolHealth: pool,
      resolveRepoRoot: async () => repo,
      now: () => wallNow,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      bbCli: {
        run: async (args) => {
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
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
      threads: {
        // Offline host simulation: threads.stop fails on transport and server cache still reads "active"!
        get: async () => ({ id: "thr_p4", status: "active" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => {} },
        send: async () => ({}),
        stop: async () => {
          threadsStopCalls += 1;
          throw new Error("EHOSTUNREACH: remote host offline");
        },
        output: async () => ({ output: "" }),
        update: async () => ({}),
      },
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async (nextRow) => {
        reissuedRows.push({ id: nextRow.id, route: nextRow.route });
        store.setThreadInfo(nextRow.id, `thr_re${nextRow.id}`);
        store.setStatus(nextRow.id, "running");
        return { threadId: `thr_re${nextRow.id}`, status: "running", setupErrors: [] };
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: (fn) => fn(),
    });

    // Prepare delegation #1 on worker-a (single-route level)
    const row1 = store.insert({
      taskKey: "PLUG-704",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "single",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(row1.id, "thr_p4");
    store.setTurnStarted(row1.id, wallNow);
    store.setStatus(row1.id, "running");

    const remoteProber = createRemoteSandboxProber(pool);
    const prep1 = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row1.id,
      taskKey: "PLUG-704",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep1.mode, "remote");

    // (a) Verify `renewAckMonoMs` (response arrival timestamp, NOT send timestamp) under high RTT (9 s)
    const leaseHandle = wd.startRemoteLease(store.get(row1.id)!)!;
    assert.ok(leaseHandle);
    highRttMs = 9_000;
    const sendTime = monoNow; // 100_000
    await leaseHandle.triggerNow();
    highRttMs = 0;
    assert.equal(
      leaseHandle.getLastConfirmedMonoMs(),
      sendTime + 9_000,
      "lastConfirmedLeaseMonoMs must equal renewAckMonoMs (response arrival time)",
    );

    // (a2) Brief partition (< 15 s safe window): enters quarantine, then recovers on renew inside safe window!
    dropWorkerA = true;
    monoNow += 10_000; // elapsed = 10_000 <= 15_000
    await leaseHandle.triggerNow();
    await flushMicrotasks();
    assert.equal(wd.hasRemoteLeaseQuarantine(row1.id), true);
    assert.ok(store.findSetupError(store.get(row1.id)!, "remote-lease-quarantine"));
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown", "node enters cooldown immediately");

    // Recover within safe window (elapsed = 12_000 <= 15_000): quarantine lifts and delegation keeps running in a1!
    dropWorkerA = false;
    monoNow += 2_000; // elapsed = 12_000
    await leaseHandle.triggerNow();
    await flushMicrotasks();
    assert.equal(wd.hasRemoteLeaseQuarantine(row1.id), false, "safe-window renew lifts quarantine");
    assert.equal(store.findSetupError(store.get(row1.id)!, "remote-lease-quarantine"), undefined);
    assert.equal(store.get(row1.id)?.status, "running");

    // (b) Now simulate permanent silent partition + `onThreadFailed` while elapsed < 60 s
    const ackBeforeDrop = leaseHandle.getLastConfirmedMonoMs();
    dropWorkerA = true;
    monoNow = ackBeforeDrop + 10_000;
    const fenceBefore = fenceRpcAttempts;
    await wd.onThreadFailed({ id: "thr_p4", status: "error" }, "silent connection lost");
    await flushMicrotasks();

    assert.ok(fenceRpcAttempts > fenceBefore, "onThreadFailed must attempt fenceDelegation first");
    assert.equal(wd.hasRemoteLeaseQuarantine(row1.id), true, "held in 60s LeaseFailoverQuarantine");
    assert.equal(reissuedRows.length, 0, "MUST NOT reissue before 60 s barrier");
    assert.equal(store.get(row1.id)?.status, "running");

    // Verify quarantine timer has remaining = 50_000 ms and called .unref()
    assert.equal(timers.timeouts.size, 1);
    const [qTimer] = [...timers.timeouts.values()];
    assert.equal(qTimer!.delayMs, SERVER_LEASE_EXPIRE_MS - 10_000);
    assert.equal(qTimer!.unrefCalled, true);

    // checkTimers past firstResponseSeconds (30 s) must NOT mark quarantined row as stalled!
    wallNow += 60_000;
    await wd.checkTimers();
    assert.equal(store.get(row1.id)?.status, "running", "checkTimers skips firstResponseSeconds during remote-lease-quarantine");
    assert.equal(reissuedRows.length, 0);

    // Renew cutoff in quarantine: advancing past elapsed > 15_000 must send 0 renewDelegationLease calls
    const renewsBeforeCutoff = renewRpcAttempts;
    monoNow = ackBeforeDrop + 20_000;
    await leaseHandle.triggerNow();
    assert.equal(renewRpcAttempts, renewsBeforeCutoff, "no renewDelegationLease sent once past safe window / failover quarantine");

    // (c) Advance monotonic clock to 60 s and fire quarantine timer -> fences a1, confirms stop without watchdog-stop deadlock,
    // enqueues offline cleanup, and reissues a2 on the SAME route (single-route remote-lease-failover)!
    monoNow = ackBeforeDrop + SERVER_LEASE_EXPIRE_MS;
    timers.fireAllTimeouts();
    await waitUntil(
      () => store.get(row1.id)?.status === "reissued",
      "row1 reissued after 60 s quarantine",
    );

    const row1After = store.get(row1.id)!;
    assert.equal(row1After.status, "reissued", "single-route level reissued after 60 s barrier");
    assert.ok(store.findSetupError(row1After, "remote-lease-fenced"));
    assert.ok(store.findSetupError(row1After, "remote-lease-failover"));
    assert.equal(store.findSetupError(row1After, "watchdog-stop"), undefined, "confirmStop must NOT deadlock on offline host");
    assert.ok(threadsStopCalls >= 1, "confirmStop still called best-effort threads.stop");
    assert.equal(reissuedRows.length, 1);
    assert.equal(reissuedRows[0]!.route, "r1", "one-time infrastructure retry of single route");
    assert.equal(store.countRemoteCleanupQueue(), 1, "offline worker cleanup enqueued into remote_cleanup_queue");

    // (d) Late a1 bundle is rejected via BEGIN IMMEDIATE (`stale-epoch`)
    dropWorkerA = false;
    const latePull = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath: repo,
      delegationId: row1.id,
      taskKey: "PLUG-704",
      threadId: "thr_p4",
      hostId: "worker-a",
      nodeId: "node-a",
      epoch: prep1.epoch,
      baseSha,
      bundleMaxBytes: 10_000_000,
      final: true,
      isSpecOnly: false,
    });
    assert.equal(latePull.ok, false);
    assert.equal(latePull.kind, "stale-epoch");

    // (b2) Verify exponential cooldown (30s -> 2m -> 10m) & 3-ping recovery on WorkerPoolHealth
    const snapCd = pool.getStatusSnapshot().nodes[0]!;
    assert.equal(snapCd.state, "cooldown");
    assert.equal(COOLDOWN_STEPS_MS[0], 30_000);
    // Advance past cooldown window
    monoNow += snapCd.cooldownRemainingMs + 1;
    for (let i = 1; i < COOLDOWN_RECOVERY_PINGS; i++) {
      const r = await pool.pingNode("node-a");
      assert.equal(r.state, "cooldown", `ping ${i} of 3 stays in cooldown`);
    }
    const r3 = await pool.pingNode("node-a");
    assert.equal(r3.state, "healthy", "3rd consecutive healthy ping exits cooldown");

    // (c2) Verify `autoFallback: false` lands as `markFailedFinal` (no reissue) after fencing
    const rowNoAuto = store.insert({
      taskKey: "PLUG-704B",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "noauto",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowNoAuto.id, "thr_na");
    store.setStatus(rowNoAuto.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-704B",
      delegationId: rowNoAuto.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: "kboot-a:da",
    });
    const reissuedBeforeNoAuto = reissuedRows.length;
    dropWorkerA = true;
    await wd.onThreadFailed({ id: "thr_na", status: "error" }, "worker lost");
    await flushMicrotasks();
    // Elapsed is already >= 60s vs serverStartMonoMs, or if quarantined fire timer
    if (wd.hasRemoteLeaseQuarantine(rowNoAuto.id)) {
      monoNow += SERVER_LEASE_EXPIRE_MS;
      timers.fireAllTimeouts();
      await flushMicrotasks(20);
    }
    assert.equal(store.get(rowNoAuto.id)?.status, "failed");
    assert.equal(reissuedRows.length, reissuedBeforeNoAuto, "autoFallback:false must NOT reissue");

    // (e) Server restart conservative initialization (`serverStartMonoMs`):
    // New watchdog created at `monoNow` with a pre-existing running remote row must wait full 60 s from `serverStartMonoMs`.
    const restartStartMono = monoNow + 5_000;
    monoNow = restartStartMono;
    const timers2 = createFakeTimers();
    const rowRestart = store.insert({
      taskKey: "PLUG-704R",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "single",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowRestart.id, "thr_rs");
    store.setStatus(rowRestart.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-704R",
      delegationId: rowRestart.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: "kboot-a:da",
    });
    const wd2 = createWatchdog({
      store,
      workerPoolHealth: pool,
      now: () => wallNow,
      setIntervalFn: timers2.setIntervalFn,
      clearIntervalFn: timers2.clearIntervalFn,
      setTimeoutFn: timers2.setTimeoutFn,
      clearTimeoutFn: timers2.clearTimeoutFn,
      bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) },
      threads: {
        get: async () => ({ id: "thr_rs", status: "active" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => {} },
        send: async () => ({}),
        stop: async () => ({}),
        output: async () => ({ output: "" }),
        update: async () => ({}),
      },
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async () => ({ threadId: "thr_rs2", status: "running", setupErrors: [] }),
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: (fn) => fn(),
    });
    // Advance 10 s after restart, then reconcileRunning -> lastConfirmedLeaseMonoMs is serverStartMonoMs
    monoNow = restartStartMono + 10_000;
    await wd2.reconcile();
    assert.equal(wd2.hasRemoteLeaseLoop(rowRestart.id), true);
    await wd2.onThreadFailed({ id: "thr_rs", status: "error" }, "partition after restart");
    await flushMicrotasks();
    assert.equal(wd2.hasRemoteLeaseQuarantine(rowRestart.id), true);
    const [rsTimer] = [...timers2.timeouts.values()];
    assert.equal(
      rsTimer!.delayMs,
      SERVER_LEASE_EXPIRE_MS - 10_000,
      "post-restart barrier counts conservatively from serverStartMonoMs",
    );

    // (f) stopAllRemoteLeases cancels all timers cleanly
    await wd2.stopAllRemoteLeases();
    assert.equal(timers2.intervals.size, 0);
    assert.equal(timers2.timeouts.size, 0);
    await wd.stopAllRemoteLeases();
    await wd.stopAllRemoteCheckpoints();
  } finally {
    await runtimeA.dispose();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── P5 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P5) proven sandboxBootId change or worker fenced:true bypasses 60s quarantine immediately", async () => {
  const tmp = makeTempDir("orch-p5-");
  const repo = join(tmp, "repo");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();

  let monoNow = 20_000;
  let wallNow = 1_700_000_000_000;
  let currentBootId = "boot-1:d1";
  let fenceMode: "fenced-true" | "transport-fail" = "transport-fail";

  const hostClient: WorkerPoolHostClient = {
    call: (async (method: string) => {
      if (method === "worker-pool.ping") {
        return healthyHeartbeat({ sandbox_boot_id: currentBootId });
      }
      if (method === "worker-pool.renewDelegationLease") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId: currentBootId,
          alive: true,
          fenced: false,
          processesAlive: true,
          activeProcesses: 1,
        };
      }
      if (method === "worker-pool.fenceDelegation") {
        if (fenceMode === "transport-fail") {
          throw new Error("ETIMEDOUT");
        }
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          fenced: true,
          killedPids: [3100],
          sandboxBootId: currentBootId,
        };
      }
      if (method === "worker-pool.cleanupDelegation") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          removed: true,
          alreadyGone: false,
          killedPids: [],
        };
      }
      throw new Error(`unexpected ${method}`);
    }) as WorkerPoolHostClient["call"],
  };

  const timers = createFakeTimers();
  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    await pool.pingNode("node-a");

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        levels: { simple: { chain: ["r1", "r2"], autoFallback: true } },
        routes: {
          r1: { preset: "p1", provider: "codex" },
          r2: { preset: "p2", provider: "codex" },
        },
      }),
      new Set(["p1", "p2"]),
    ).policy!;

    const reissued: string[] = [];
    const wd = createWatchdog({
      store,
      workerPoolHealth: pool,
      now: () => wallNow,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      bbCli: {
        run: async (args) => {
          if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                preset: {
                  name: args[3],
                  providerId: "codex",
                  permissionMode: "full_access",
                  environmentKind: "project-default",
                },
              }),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
      threads: {
        get: async () => ({ id: "thr_x", status: "active" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => {} },
        send: async () => ({}),
        stop: async () => {
          throw new Error("offline");
        },
        output: async () => ({ output: "" }),
        update: async () => ({}),
      },
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async (r) => {
        reissued.push(`${r.task_key}:${r.route}`);
        store.setThreadInfo(r.id, `thr_next${r.id}`);
        store.setStatus(r.id, "running");
        return { threadId: `thr_next${r.id}`, status: "running", setupErrors: [] };
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: (fn) => fn(),
    });

    // Case A: proven sandboxBootId change at elapsed = 5 s bypasses 60 s quarantine immediately!
    const rowBoot = store.insert({
      taskKey: "PLUG-705A",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowBoot.id, "thr_b1");
    store.setStatus(rowBoot.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-705A",
      delegationId: rowBoot.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: "boot-1:d1",
    });
    wd.startRemoteLease(store.get(rowBoot.id)!);

    monoNow += 5_000; // only 5 s elapsed (< 60 s)
    currentBootId = "boot-2:d2";
    await pool.pingNode("node-a"); // triggers onNodeBootChanged + puts node into cooldown
    await waitUntil(
      () => store.get(rowBoot.id)?.status === "reissued",
      "rowBoot reissued immediately on boot change",
    );

    assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown");
    assert.equal(wd.hasRemoteLeaseQuarantine(rowBoot.id), false, "no 60 s quarantine after proven boot change");
    assert.equal(store.get(rowBoot.id)?.status, "reissued");
    assert.ok(store.findSetupError(store.get(rowBoot.id)!, "remote-lease-fenced"));
    assert.equal(store.findSetupError(store.get(rowBoot.id)!, "watchdog-stop"), undefined);
    assert.equal(reissued.length, 1);

    // Case B: worker confirms `{ protocolVersion: 3, fenced: true }` at elapsed = 3 s -> immediate bypass!
    fenceMode = "fenced-true";
    const rowFence = store.insert({
      taskKey: "PLUG-705B",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowFence.id, "thr_f1");
    store.setStatus(rowFence.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-705B",
      delegationId: rowFence.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: currentBootId,
    });
    wd.startRemoteLease(store.get(rowFence.id)!);

    monoNow += 3_000;
    await wd.onThreadFailed({ id: "thr_f1", status: "error" }, "provider crashed");
    await flushMicrotasks(20);

    assert.equal(wd.hasRemoteLeaseQuarantine(rowFence.id), false, "fenced:true bypasses 60 s quarantine immediately");
    assert.equal(store.get(rowFence.id)?.status, "reissued");
    assert.ok(store.findSetupError(store.get(rowFence.id)!, "remote-lease-fenced"));
    assert.equal(reissued.length, 2);

    await wd.stopAllRemoteLeases();
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── P6 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P6) long LLM silence with healthy confirmed delegation lease does not trigger host drop or failover", async () => {
  const { db, store } = openTestStore();
  let monoNow = 10_000;
  let wallNow = Date.now();
  const timers = createFakeTimers();

  const hostClient: WorkerPoolHostClient = {
    call: (async (method: string) => {
      if (method === "worker-pool.ping") {
        return healthyHeartbeat({ sandbox_boot_id: "boot-p6:d1" });
      }
      if (method === "worker-pool.renewDelegationLease") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId: "boot-p6:d1",
          alive: true,
          fenced: false,
          processesAlive: true,
          activeProcesses: 1,
        };
      }
      throw new Error(`unexpected ${method}`);
    }) as WorkerPoolHostClient["call"],
  };

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    await pool.pingNode("node-a");

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        firstResponseSeconds: 30,
        maxRunSeconds: 300,
        levels: { simple: { chain: ["r1", "r2"], autoFallback: true } },
        routes: {
          r1: { preset: "p1", provider: "codex", idleSeconds: 60 },
          r2: { preset: "p2", provider: "codex" },
        },
      }),
      new Set(["p1", "p2"]),
    ).policy!;

    const sentMessages: string[] = [];
    let reissues = 0;
    const wd = createWatchdog({
      store,
      workerPoolHealth: pool,
      now: () => wallNow,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) },
      threads: {
        get: async () => ({ id: "thr_p6", status: "active" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => {} },
        send: async (args) => {
          const text = (args.input[0] as { text?: string } | undefined)?.text ?? "";
          sentMessages.push(text);
          return {};
        },
        stop: async () => ({}),
        output: async () => ({ output: "" }),
        update: async () => ({}),
      },
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async () => {
        reissues += 1;
        return { threadId: "thr_bad", status: "running", setupErrors: [] };
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: (fn) => fn(),
    });

    const row = store.insert({
      taskKey: "PLUG-706",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
      now: wallNow,
    });
    store.setThreadInfo(row.id, "thr_p6");
    store.setTurnStarted(row.id, wallNow);
    store.setStatus(row.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-706",
      delegationId: row.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha: "a".repeat(40),
      bootId: "boot-p6:d1",
    });

    const lease = wd.startRemoteLease(store.get(row.id)!)!;
    // Renew every 10 s across 310 s of complete LLM silence (exceeding firstResponseSeconds=30, idleSeconds=60, maxRunSeconds=300)
    for (let step = 0; step < 31; step++) {
      monoNow += 10_000;
      wallNow += 10_000;
      await pool.pingNode("node-a");
      await lease.triggerNow();
      assert.equal(wd.hasFreshRemoteLease(row.id), true);
      await wd.checkTimers();
    }

    const after = store.get(row.id)!;
    assert.equal(after.status, "running", "long LLM silence with fresh lease never stalls/fails");
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy", "node never enters cooldown");
    assert.equal(reissues, 0, "no failover reissue triggered");
    assert.equal(store.findSetupError(after, "idle-notified"), undefined);
    assert.ok(after.timeout_notified_at != null, "non-destructive maxRunSeconds notice still fires");
    assert.equal(sentMessages.length, 1, "exactly one non-destructive maxRunNotice delivered");

    await wd.stopAllRemoteLeases();
  } finally {
    db.close();
  }
});

// ── P7 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P7) remote_cleanup_queue append-only migration at tail of MIGRATIONS and idempotent unique UPSERT", () => {
  const db = new Database(":memory:");
  try {
    const tailIdx = MIGRATIONS.findIndex((m) =>
      m.includes("CREATE TABLE IF NOT EXISTS remote_cleanup_queue"),
    );
    assert.equal(tailIdx, 79);
    assert.equal(tailIdx, MIGRATIONS.length - 1);

    // Upgrade cleanly from 0..78 -> 79
    for (let i = 0; i < 79; i++) db.exec(MIGRATIONS[i]!);
    db.exec(MIGRATIONS[79]!);

    const cols = (
      db.prepare(`PRAGMA table_info(remote_cleanup_queue)`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    assert.equal(cols.length, 13);
    assert.deepEqual(cols, [
      "id",
      "host_id",
      "node_id",
      "repo_key",
      "delegation_id",
      "epoch",
      "worktree_path",
      "branch",
      "cache_root",
      "attempts",
      "last_error",
      "next_retry_at",
      "created_at",
    ]);

    const store = new DelegationStore(db);
    const repoKey = sha256Hex("proj_a:repo");
    const first = store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey,
      delegationId: 42,
      epoch: 1,
      worktreePath: "/var/tmp/del/42-a1",
      branch: "bb/plug-707-d42/a1",
      lastError: "offline-1",
      nextRetryAt: 5000,
      now: 1000,
    });
    const second = store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey,
      delegationId: 42,
      epoch: 1,
      worktreePath: "/var/tmp/del/42-a1",
      lastError: "offline-2",
      nextRetryAt: 3000,
      now: 2000,
    });
    assert.equal(first.id, second.id, "UPSERT updates in place without duplicates");
    assert.equal(store.countRemoteCleanupQueue(), 1);
    assert.equal(second.last_error, "offline-2");
    assert.equal(second.next_retry_at, 3000, "MIN(next_retry_at, excluded.next_retry_at)");
  } finally {
    db.close();
  }
});

// ── P8 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P8) offline cleanup enqueues, janitor and node-healthy drain pre-kill processes with exponential backoff and delete row on success or missing dir", async () => {
  const tmp = makeTempDir("orch-p8-");
  const repo = join(tmp, "repo");
  const bareOrigin = join(tmp, "origin.git");
  const dataDir = join(tmp, "data");
  const tempDir = join(tmp, "temp");
  const baseSha = initRepo(repo);
  mkdirSync(bareOrigin, { recursive: true });
  git(bareOrigin, ["init", "--bare", "-q"]);
  git(repo, ["remote", "add", "origin", bareOrigin]);
  git(repo, ["push", "-q", "origin", "main"]);

  const { db, store, janitorStore } = openTestStore();
  let monoNow = 10_000;
  let wallNow = 1_700_000_000_000;
  const killCalls: Array<{ directories: readonly string[]; graceMs?: number }> = [];
  const fakeHost = makeFakeHostContext(dataDir, tempDir);
  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    wallNowMs: () => wallNow,
    kernelBootId: "kboot-8",
    daemonInstanceId: "d8",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 40_000,
    killProcessesWithCwdUnder: async (args) => {
      killCalls.push(args);
      return [{ pid: 8801, cwd: args.directories[0]! }];
    },
  });

  let cleanupRpcCalls = 0;
  let forceCleanupError = false;
  let workerOffline = false;
  const hostClient = makeWorkerHostClient(
    { "worker-a": { runtime, ctx: fakeHost.ctx } },
    {
      intercept: async (method, _hostId, _input, next) => {
        if (method === "worker-pool.cleanupDelegation") {
          cleanupRpcCalls += 1;
          if (forceCleanupError) {
            throw new Error("EIO: transient worker cleanup failure");
          }
        }
        if (workerOffline && method === "worker-pool.ping") {
          throw new Error("ETIMEDOUT");
        }
        return next();
      },
    },
  );

  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () =>
        makePoolConfig([{ id: "node-a", hostId: "worker-a", maxCheckSlots: 0, maxDelegateSlots: 1 }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    await pool.pingNode("node-a");

    // Materialize two remote workspaces: #1 (inactive done) and #2 (active running)
    const rowDone = store.insert({
      taskKey: "PLUG-708",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setStatus(rowDone.id, "running");
    const remoteProber = createRemoteSandboxProber(pool);
    const prep1 = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: rowDone.id,
      taskKey: "PLUG-708",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep1.mode, "remote");
    // Write a fence marker for #1 so we verify cleanupDelegation removes BOTH workspace and marker
    await hostClient.call(
      "worker-pool.fenceDelegation",
      { delegationId: rowDone.id, epoch: prep1.epoch, reason: "done" },
      { hostId: "worker-a", timeoutMs: 15_000 },
    );
    store.setStatus(rowDone.id, "done");
    pool.releaseDelegateSlot(rowDone.id);

    const rowActive = store.insert({
      taskKey: "PLUG-708",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "review",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setStatus(rowActive.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-708",
      delegationId: rowActive.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
    });
    // Reserve delegate slot so node transitions to "busy" when exiting cooldown!
    const releaseBusySlot = pool.tryAcquireDelegateSlot("node-a")!;
    assert.ok(releaseBusySlot);

    // Put worker-a into cooldown (offline)
    pool.reportNodeFailure("node-a", "offline-test");
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "cooldown");

    // (a) taskCleanup enqueues inactive remote rowDone and SKIPS active running rowActive
    let janitorMode: "report" | "apply" = "apply";
    let janitorEnabled = true;
    const janitor = createJanitor({
      store,
      janitor: janitorStore,
      workerPoolHealth: pool,
      bbCli: {
        run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
      },
      cmd: {
        run: async (bin, args) => {
          const out = execFileSync(bin, args, { encoding: "utf8" });
          return { exitCode: 0, stdout: out, stderr: "" };
        },
      },
      threads: {
        send: async () => ({}),
        list: async () => [],
      },
      loadConfig: () => ({
        config: {
          enabled: janitorEnabled,
          mode: janitorMode,
          afterMergeMs: 10 * 3_600_000,
          abandonedAfterMs: 10 * 86_400_000,
          serviceWorktreeTimeoutMs: 2 * 3_600_000,
          afterZeroCommitFinishMs: 3_600_000,
          supersededAfterTaskDoneMs: 48 * 3_600_000,
          intervalMinutes: 60,
          excludeProjects: [],
          protectedBranches: ["main"],
          deleteBranches: false,
          scope: "workers",
        },
        errors: [],
      }),
      now: () => wallNow,
    });

    await janitor.taskCleanup({
      taskKey: "PLUG-708",
      repoPath: repo,
      targetBranch: "main",
      publishedSha: baseSha,
    });
    assert.equal(store.countRemoteCleanupQueue(), 1, "only inactive remote delegation enqueued");
    const queued1 = store.listDueRemoteCleanups(wallNow + 1);
    assert.equal(queued1[0]!.delegation_id, rowDone.id, "active running delegation skipped by taskCleanup");

    // (b) While node is in cooldown: drain sends 0 RPCs and does NOT burn attempts
    cleanupRpcCalls = 0;
    const skippedRes = await drainRemoteCleanupQueue({
      store,
      workerPoolHealth: pool,
      now: wallNow,
    });
    assert.equal(cleanupRpcCalls, 0);
    assert.equal(skippedRes.skipped, 1);
    assert.equal(store.listDueRemoteCleanups(wallNow)[0]!.attempts, 0);

    // Recover worker-a through 3 consecutive healthy pings -> enters "busy" (since delegate slot is busy)
    // and fires `onNodeHealthy`!
    const healthyEvents: Array<{ nodeId: string; hostId: string }> = [];
    const unsubHealthy = pool.onNodeHealthy((info) => {
      healthyEvents.push(info);
    });
    monoNow += COOLDOWN_STEPS_MS[0] + 1;
    await pool.pingNode("node-a");
    await pool.pingNode("node-a");
    assert.equal(healthyEvents.length, 0);
    const p3 = await pool.pingNode("node-a");
    assert.equal(p3.state, "busy", "busy node still counts as available on recovery");
    assert.equal(healthyEvents.length, 1, "onNodeHealthy fires on cooldown -> busy transition");
    assert.deepEqual(healthyEvents[0], { nodeId: "node-a", hostId: "worker-a" });
    unsubHealthy();
    releaseBusySlot();

    // (b2) Verify §15 invariants: `--dry-run`, `mode: "report"`, and `enabled: false` send 0 RPCs and mutate nothing!
    cleanupRpcCalls = 0;
    await janitor.run({ dryRun: true });
    assert.equal(cleanupRpcCalls, 0, "janitor.run({ dryRun: true }) must send 0 cleanup RPCs");
    assert.equal(store.countRemoteCleanupQueue(), 1);

    janitorMode = "report";
    await janitor.run();
    assert.equal(cleanupRpcCalls, 0, "janitor.run() in mode:report must send 0 cleanup RPCs");
    assert.equal(store.countRemoteCleanupQueue(), 1);

    janitorEnabled = false;
    await janitor.run();
    assert.equal(cleanupRpcCalls, 0, "janitor.run() when disabled must send 0 cleanup RPCs");
    assert.equal(store.countRemoteCleanupQueue(), 1);

    // (e) Verify exponential backoff on RPC failure (30 s -> 60 s -> 120 s ..., cap 1 h)
    assert.equal(computeRemoteCleanupBackoffMs(1), REMOTE_CLEANUP_BACKOFF_BASE_MS);
    assert.equal(computeRemoteCleanupBackoffMs(2), 60_000);
    assert.equal(computeRemoteCleanupBackoffMs(3), 120_000);
    assert.equal(computeRemoteCleanupBackoffMs(20), REMOTE_CLEANUP_BACKOFF_MAX_MS);

    forceCleanupError = true;
    const fail1 = await drainRemoteCleanupQueue({ store, workerPoolHealth: pool, now: wallNow });
    assert.equal(fail1.failed, 1);
    const afterFail1 = store.listDueRemoteCleanups(wallNow + 30_000)[0]!;
    assert.equal(afterFail1.attempts, 1);
    assert.equal(afterFail1.next_retry_at, wallNow + 30_000);
    assert.match(afterFail1.last_error ?? "", /transient worker cleanup failure/);

    wallNow += 30_000;
    const fail2 = await drainRemoteCleanupQueue({ store, workerPoolHealth: pool, now: wallNow });
    assert.equal(fail2.failed, 1);
    const afterFail2 = store.listDueRemoteCleanups(wallNow + 60_000)[0]!;
    assert.equal(afterFail2.attempts, 2);
    assert.equal(afterFail2.next_retry_at, wallNow + 60_000);

    // (c) & (d) Now succeed via janitor.run() in apply mode: pre-kills processes, removes workspace + marker, deletes queue row!
    forceCleanupError = false;
    wallNow += 60_000;
    janitorEnabled = true;
    janitorMode = "apply";
    const killsBeforeDrain = killCalls.length;
    const cacheRoot = join(dataDir, "worker-pool");
    const markerPath = resolveDelegationFenceMarkerPath(cacheRoot, rowDone.id, prep1.epoch);
    assert.equal(existsSync(prep1.workspacePath), true);
    assert.equal(existsSync(markerPath), true);

    await janitor.run();
    assert.equal(store.countRemoteCleanupQueue(), 0, "queue row deleted after successful drain");
    assert.ok(killCalls.length > killsBeforeDrain, "cleanupDelegation pre-killed cwd processes");
    assert.equal(existsSync(prep1.workspacePath), false, "workspace removed");
    assert.equal(existsSync(markerPath), false, "fence marker removed");

    // (d2) Missing directory (`alreadyGone: true`) also deletes queue row cleanly!
    const missingWs = resolveDelegationWorkspaceDir(cacheRoot, 999, 1);
    store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey: sha256Hex("proj_a:repo"),
      delegationId: 999,
      epoch: 1,
      worktreePath: missingWs,
      nextRetryAt: wallNow,
      now: wallNow,
    });
    assert.equal(store.countRemoteCleanupQueue(), 1);
    const drainGone = await drainRemoteCleanupQueue({
      store,
      workerPoolHealth: pool,
      now: wallNow,
    });
    assert.equal(drainGone.drained, 1);
    assert.equal(store.countRemoteCleanupQueue(), 0, "alreadyGone deletes queue row");

    // Also verify cleanupRemoteDelegationOrEnqueue enqueues directly on RPC error
    forceCleanupError = true;
    const enqRes = await cleanupRemoteDelegationOrEnqueue({
      store,
      workerPoolHealth: pool,
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey: sha256Hex("proj_a:repo"),
      delegationId: 1001,
      epoch: 1,
      worktreePath: missingWs,
      now: wallNow,
    });
    assert.equal(enqRes.cleaned, false);
    assert.equal(enqRes.enqueued, true);
    assert.equal(store.countRemoteCleanupQueue(), 1);
  } finally {
    await runtime.dispose();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── P9 ───────────────────────────────────────────────────────────────────────

test("PLUG-487 (P9) experimental_host.deleted purges remote_cleanup_queue rows for deleted host only", async () => {
  const tmp = makeTempDir("orch-p9-");
  const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: tmp,
    settings: {
      workGraph: "off",
      approvalMode: "",
      language: "ru",
    },
  });
  const origOn = host.bb.events.on.bind(host.bb.events);
  (host.bb.events as { on: (name: string, fn: (p: unknown) => void) => void }).on = (
    name: string,
    fn: (p: unknown) => void,
  ) => {
    const list = eventHandlers.get(name) ?? [];
    list.push(fn);
    eventHandlers.set(name, list);
    return origOn(name as never, fn as never);
  };

  try {
    const plugin = await createPlugin(host.bb, {
      bbCli: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      cmd: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    });
    const { store } = plugin;
    const repoKey = sha256Hex("proj_a:repo");

    store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey,
      delegationId: 10,
      epoch: 1,
      worktreePath: "/var/tmp/del/10-a1",
      now: 1000,
    });
    store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey,
      delegationId: 11,
      epoch: 2,
      worktreePath: "/var/tmp/del/11-a2",
      now: 1000,
    });
    store.enqueueRemoteCleanup({
      hostId: "worker-b",
      nodeId: "node-b",
      repoKey,
      delegationId: 12,
      epoch: 1,
      worktreePath: "/var/tmp/del/12-a1",
      now: 1000,
    });
    assert.equal(store.countRemoteCleanupQueue(), 3);

    const handlers = eventHandlers.get("experimental_host.deleted") ?? [];
    assert.ok(handlers.length >= 1, "server.ts must subscribe to experimental_host.deleted");

    for (const h of handlers) {
      h({ host: { id: "worker-a" } });
    }

    assert.equal(store.countRemoteCleanupQueue(), 1, "all worker-a rows purged");
    const remaining = store.listDueRemoteCleanups(999_999);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.host_id, "worker-b", "other host rows remain untouched");
  } finally {
    await host.harness.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── Code-review-1 regressions (Б1, Б2, п.3–п.5) ─────────────────────────────

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("PLUG-487 (B1 regression) slow/timed-out fenceDelegation clamps lease loop immediately so setInterval cannot send out-of-window renewDelegationLease", async () => {
  const tmp = makeTempDir("orch-b1-");
  const repo = join(tmp, "repo");
  const dataDirA = join(tmp, "data-a");
  const tempDirA = join(tmp, "temp-a");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();

  let monoNow = 100_000; // logical t = 0 s
  let wallNow = 1_700_000_000_000;
  const fakeA = makeFakeHostContext(dataDirA, tempDirA);
  const runtimeA = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    wallNowMs: () => wallNow,
    kernelBootId: "kboot-b1",
    daemonInstanceId: "db1",
    probeBwrap: async () => true,
    probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 40_000,
    listProcessesWithCwdUnder: async (dirs) => [{ pid: 6101, cwd: dirs[0]! }],
    killProcessesWithCwdUnder: async (args) => [{ pid: 6101, cwd: args.directories[0]! }],
  });

  // Track every renewDelegationLease that reaches the worker (even if server response is dropped!)
  let workerReceivedRenews = 0;
  let serverRenewCalls = 0;
  let dropRenewResponse = false;
  let pendingFence: ReturnType<typeof createDeferred<unknown>> | null = null;
  let fenceCalls = 0;

  const hostClient = makeWorkerHostClient(
    { "worker-a": { runtime: runtimeA, ctx: fakeA.ctx } },
    {
      intercept: async (method, _hostId, _input, next) => {
        if (method === "worker-pool.renewDelegationLease") {
          serverRenewCalls += 1;
          // One-way partition: request reaches worker and extends worker lease,
          // then response is lost and server times out after 10 s.
          const res = await next();
          workerReceivedRenews += 1;
          if (dropRenewResponse) {
            monoNow += WORKER_POOL_RPC_TIMEOUTS.renewDelegationLeaseMs; // +10 s timeout
            throw new Error("ETIMEDOUT: one-way response loss");
          }
          return res;
        }
        if (method === "worker-pool.fenceDelegation") {
          fenceCalls += 1;
          if (pendingFence) {
            return pendingFence.promise;
          }
          throw new Error("ETIMEDOUT: fence timeout");
        }
        return next();
      },
    },
  );

  const timers = createFakeTimers();
  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    store.onDelegationFinished = (id) => pool.releaseDelegateSlot(id);
    await pool.pingNode("node-a");

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        firstResponseSeconds: 30,
        levels: {
          single: { chain: ["r1"], autoFallback: true },
        },
        routes: {
          r1: { preset: "p1", provider: "codex" },
        },
      }),
      new Set(["p1"]),
    ).policy!;

    const reissuedRows: Array<{ id: number; route: string }> = [];
    const wd = createWatchdog({
      store,
      workerPoolHealth: pool,
      resolveRepoRoot: async () => repo,
      now: () => wallNow,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      bbCli: {
        run: async (args) => {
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
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
      threads: {
        get: async () => ({ id: "thr_b1", status: "active" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => {} },
        send: async () => ({}),
        stop: async () => {
          throw new Error("EHOSTUNREACH");
        },
        output: async () => ({ output: "" }),
        update: async () => ({}),
      },
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async (nextRow) => {
        reissuedRows.push({ id: nextRow.id, route: nextRow.route });
        store.setThreadInfo(nextRow.id, `thr_re${nextRow.id}`);
        store.setStatus(nextRow.id, "running");
        return { threadId: `thr_re${nextRow.id}`, status: "running", setupErrors: [] };
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: (fn) => fn(),
    });

    const row = store.insert({
      taskKey: "PLUG-711",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "single",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(row.id, "thr_b1");
    store.setTurnStarted(row.id, wallNow);
    store.setStatus(row.id, "running");

    const remoteProber = createRemoteSandboxProber(pool);
    const prep = await prepareRemoteDelegation({
      store,
      workerPoolHealth: pool,
      delegationId: row.id,
      taskKey: "PLUG-711",
      projectId: "proj_a",
      repoPath: repo,
      repoKey: sha256Hex("proj_a:repo"),
      baseSha,
      probeRemoteSandbox: (t) =>
        probeSandboxForTarget(t, "primary-host", undefined, { remoteProber }),
    });
    assert.equal(prep.mode, "remote");

    const t0 = monoNow; // t = 0 s
    const leaseHandle = wd.startRemoteLease(store.get(row.id)!)!;
    assert.ok(leaseHandle);

    // 1) t = 0 s: renew #1 succeeds -> lastConfirmed = t0, quarantineMode = "none"
    await leaseHandle.triggerNow();
    assert.equal(leaseHandle.getLastConfirmedMonoMs(), t0);
    assert.equal(leaseHandle.getQuarantineMode(), "none");
    assert.equal(workerReceivedRenews, 1);

    // 2) t = 10 s: renew #2 sent; one-way response loss starts; fenceDelegation will hang 15 s
    monoNow = t0 + 10_000;
    dropRenewResponse = true;
    pendingFence = createDeferred<unknown>();
    await leaseHandle.triggerNow();
    await flushMicrotasks();

    // At t = 20 s: renew #2 timed out -> quarantineMode MUST already be "lease-only"
    // while fenceDelegation is STILL awaiting!
    assert.equal(monoNow, t0 + 20_000);
    assert.equal(workerReceivedRenews, 2);
    assert.equal(fenceCalls, 1, "fenceDelegation started and is currently pending");
    assert.equal(
      leaseHandle.getQuarantineMode(),
      "lease-only",
      "startDelegationLeaseLoop must switch quarantineMode to lease-only synchronously before onLeaseLost",
    );

    // 3) t = 30 s (while fenceDelegation is STILL hung!): 10 s setInterval fires!
    // Must NOT send renew #3 because 30_000 + 10_000 > safeWindowCeiling (25_000).
    monoNow = t0 + 30_000;
    const serverRenewsBeforeTick = serverRenewCalls;
    const workerRenewsBeforeTick = workerReceivedRenews;
    timers.fireAllIntervals();
    await flushMicrotasks();

    assert.equal(
      serverRenewCalls,
      serverRenewsBeforeTick,
      "setInterval during hung fenceDelegation MUST NOT send renew #3 outside safe window",
    );
    assert.equal(
      workerReceivedRenews,
      workerRenewsBeforeTick,
      "worker lease MUST NOT be extended at t = 30 s",
    );
    assert.equal(reissuedRows.length, 0, "a<N+1> must NOT start while fence is pending");

    // 4) t = 35 s: fenceDelegation finally times out -> LeaseFailoverQuarantine holds remaining 25 s
    monoNow = t0 + 35_000;
    pendingFence.reject(new Error("ETIMEDOUT: fenceDelegation 15s timeout"));
    pendingFence = null;
    await flushMicrotasks();

    assert.equal(wd.hasRemoteLeaseQuarantine(row.id), true);
    assert.equal(reissuedRows.length, 0, "a<N+1> must NOT start at t = 35 s");
    assert.equal(timers.timeouts.size, 1);
    const [qTimer] = [...timers.timeouts.values()];
    assert.equal(
      qTimer!.delayMs,
      SERVER_LEASE_EXPIRE_MS - 35_000,
      "quarantine waits remaining 25 s until t = 60 s",
    );

    // 5) t = 55 s: worker self-fenced (last received renew at t<=20 s + 30 s + 5 s = 55 s),
    // and server still holds a<N+1> until t = 60 s.
    monoNow = t0 + 55_000;
    assert.equal(reissuedRows.length, 0);

    // 6) t = 60 s: quarantine barrier fires -> a<N+1> starts cleanly without split-brain!
    monoNow = t0 + SERVER_LEASE_EXPIRE_MS;
    timers.fireAllTimeouts();
    await waitUntil(
      () => store.get(row.id)?.status === "reissued",
      "row reissued after 60 s barrier in B1 scenario",
    );
    assert.equal(reissuedRows.length, 1);

    // 7) Also verify non-lease gate (onThreadFailed) sets "failover" BEFORE awaiting fenceDelegation
    // so setInterval at t = 5 s (inside safe window!) sends 0 renewals during pending fence,
    // and never downgrades "failover" back to "lease-only".
    const row2 = store.insert({
      taskKey: "PLUG-711B",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "single",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(row2.id, "thr_b1b");
    store.setStatus(row2.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-711B",
      delegationId: row2.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: "kboot-b1:db1",
    });
    dropRenewResponse = false;
    const h2 = wd.startRemoteLease(store.get(row2.id)!)!;
    assert.equal(h2.getQuarantineMode(), "none");

    pendingFence = createDeferred<unknown>();
    const failPromise = wd.onThreadFailed({ id: "thr_b1b", status: "error" }, "thread crashed");
    await flushMicrotasks();

    assert.equal(
      h2.getQuarantineMode(),
      "failover",
      "gateRemoteDelegationForFailover must set failover mode BEFORE awaiting fenceDelegation",
    );
    const renewsBeforeFailoverTick = serverRenewCalls;
    timers.fireAllIntervals();
    await flushMicrotasks();
    assert.equal(
      serverRenewCalls,
      renewsBeforeFailoverTick,
      "setInterval must send 0 renew RPCs while non-lease fenceDelegation is pending",
    );

    pendingFence.reject(new Error("ETIMEDOUT: fence timeout"));
    pendingFence = null;
    await failPromise;
    assert.equal(h2.getQuarantineMode(), "failover");

    // 8) Verify startDelegationLeaseLoop synchronously transitions quarantineMode
    // none -> lease-only BEFORE invoking onLeaseLost for !res.alive AND protocolVersion !== v3.
    for (const errCase of [
      {
        label: "not-alive",
        response: {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId: "kboot-b1:db1",
          alive: false,
          fenced: false,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: "workspace-missing",
        },
      },
      {
        label: "protocol-mismatch",
        response: {
          protocolVersion: 2,
          sandboxBootId: "kboot-b1:db1",
          alive: true,
          fenced: false,
          processesAlive: true,
          activeProcesses: 1,
        },
      },
    ]) {
      let modeInsideCallback: string | null = null;
      const stubPool = new WorkerPoolHealth({
        hostClient: {
          call: (async () => errCase.response) as WorkerPoolHostClient["call"],
        },
        readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
        readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
        monotonicNowMs: () => monoNow,
      });
      let loopRef: ReturnType<typeof startDelegationLeaseLoop> | null = null;
      loopRef = startDelegationLeaseLoop({
        delegationId: 9001,
        epoch: 1,
        hostId: "worker-a",
        nodeId: "node-a",
        workerPoolHealth: stubPool,
        setIntervalFn: timers.setIntervalFn,
        clearIntervalFn: timers.clearIntervalFn,
        onLeaseLost: () => {
          modeInsideCallback = loopRef?.getQuarantineMode() ?? null;
        },
      });
      await loopRef.triggerNow();
      assert.equal(
        modeInsideCallback,
        "lease-only",
        `startDelegationLeaseLoop (${errCase.label}) must set lease-only BEFORE onLeaseLost`,
      );
      await loopRef.stopAndWait();
    }

    await wd.stopAllRemoteLeases();
  } finally {
    await runtimeA.dispose();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("PLUG-487 (B2 regression) in-flight renewDelegationLease resolving during failover quarantine preserves failover mode and reschedules 60s barrier from renewAckMonoMs", async () => {
  const tmp = makeTempDir("orch-b2-");
  const repo = join(tmp, "repo");
  const baseSha = initRepo(repo);
  const { db, store } = openTestStore();

  let monoNow = 200_000;
  let wallNow = 1_700_000_000_000;
  let renewCalls = 0;
  let nextRenewDeferred: ReturnType<typeof createDeferred<unknown>> | null = null;
  let nextFenceDeferred: ReturnType<typeof createDeferred<unknown>> | null = null;

  const hostClient: WorkerPoolHostClient = {
    call: (async (method: string) => {
      if (method === "worker-pool.ping") {
        return healthyHeartbeat({ sandbox_boot_id: "boot-b2:d1" });
      }
      if (method === "worker-pool.renewDelegationLease") {
        renewCalls += 1;
        if (nextRenewDeferred) {
          const d = nextRenewDeferred;
          nextRenewDeferred = null;
          return d.promise;
        }
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId: "boot-b2:d1",
          alive: true,
          fenced: false,
          processesAlive: true,
          activeProcesses: 1,
        };
      }
      if (method === "worker-pool.fenceDelegation") {
        if (nextFenceDeferred) {
          const d = nextFenceDeferred;
          nextFenceDeferred = null;
          return d.promise;
        }
        throw new Error("ECONNRESET: fence transport error");
      }
      if (method === "worker-pool.cleanupDelegation") {
        throw new Error("EHOSTUNREACH");
      }
      throw new Error(`unexpected RPC: ${method}`);
    }) as WorkerPoolHostClient["call"],
  };

  const timers = createFakeTimers();
  try {
    const pool = new WorkerPoolHealth({
      hostClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    store.onDelegationFinished = (id) => pool.releaseDelegateSlot(id);
    await pool.pingNode("node-a");

    const policy = parsePolicy(
      JSON.stringify({
        version: 1,
        levels: { single: { chain: ["r1"], autoFallback: true } },
        routes: { r1: { preset: "p1", provider: "codex" } },
      }),
      new Set(["p1"]),
    ).policy!;

    const reissuedIds: number[] = [];
    const wd = createWatchdog({
      store,
      workerPoolHealth: pool,
      resolveRepoRoot: async () => repo,
      now: () => wallNow,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      bbCli: {
        run: async (args) => {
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
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
      threads: {
        get: async () => ({ id: "thr_b2a", status: "active" }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [], delete: async () => {} },
        send: async () => ({}),
        stop: async () => {
          throw new Error("EHOSTUNREACH");
        },
        output: async () => ({ output: "" }),
        update: async () => ({}),
      },
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async (nextRow) => {
        reissuedIds.push(nextRow.id);
        store.setThreadInfo(nextRow.id, `thr_re${nextRow.id}`);
        store.setStatus(nextRow.id, "running");
        return { threadId: `thr_re${nextRow.id}`, status: "running", setupErrors: [] };
      },
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: (fn) => fn(),
    });

    // ── Sub-case A: in-flight renew resolves AFTER failover quarantine is scheduled ──
    const rowA = store.insert({
      taskKey: "PLUG-712A",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "single",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowA.id, "thr_b2a");
    store.setStatus(rowA.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-712A",
      delegationId: rowA.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: "boot-b2:d1",
    });

    const t0 = monoNow; // t = 0 s
    const handleA = wd.startRemoteLease(store.get(rowA.id)!)!;
    await handleA.triggerNow();
    assert.equal(handleA.getLastConfirmedMonoMs(), t0);

    // t = 10 s: renew #2 starts and stays in-flight
    monoNow = t0 + 10_000;
    const inFlightRenewA = createDeferred<unknown>();
    nextRenewDeferred = inFlightRenewA;
    const renew2Promise = handleA.triggerNow();

    // t = 10.5 s: onThreadFailed arrives -> fence fails by transport -> enters "failover" quarantine
    // initially scheduled from lastConfirmed = t0 (remaining = 49.5 s -> target t = 60 s)
    monoNow = t0 + 10_500;
    await wd.onThreadFailed({ id: "thr_b2a", status: "error" }, "silent disconnect");
    await flushMicrotasks();
    assert.equal(handleA.getQuarantineMode(), "failover");
    assert.equal(wd.hasRemoteLeaseQuarantine(rowA.id), true);
    assert.equal(timers.timeouts.size, 1);
    const [initialTimer] = [...timers.timeouts.values()];
    assert.equal(initialTimer!.delayMs, SERVER_LEASE_EXPIRE_MS - 10_500);

    // t = 12 s: in-flight renew #2 resolves with alive: true!
    monoNow = t0 + 12_000;
    inFlightRenewA.resolve({
      protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
      sandboxBootId: "boot-b2:d1",
      alive: true,
      fenced: false,
      processesAlive: true,
      activeProcesses: 1,
    });
    await renew2Promise;
    await flushMicrotasks();

    // Assertions for Б2 fixes #1 and #3:
    assert.equal(
      handleA.getQuarantineMode(),
      "failover",
      "in-flight renew MUST NOT reset failover quarantineMode back to none",
    );
    assert.equal(handleA.getLastConfirmedMonoMs(), t0 + 12_000);
    assert.equal(wd.hasRemoteLeaseQuarantine(rowA.id), true, "failover quarantine stays active");
    assert.equal(timers.timeouts.size, 1, "old 60s timer replaced by single rescheduled timer");
    const [rescheduledTimer] = [...timers.timeouts.values()];
    assert.equal(
      rescheduledTimer!.delayMs,
      SERVER_LEASE_EXPIRE_MS,
      "quarantine barrier rescheduled for full 60 s from renewAckMonoMs (target t = 72 s)",
    );
    assert.equal(initialTimer!.active, false, "old timer targeting t = 60 s was cancelled");

    // t = 20, 30, 40, 50 s: setInterval ticks MUST send 0 additional renewDelegationLease RPCs!
    const renewCountAfterInFlight = renewCalls;
    for (const offset of [20_000, 30_000, 40_000, 50_000]) {
      monoNow = t0 + offset;
      timers.fireAllIntervals();
      await flushMicrotasks();
    }
    assert.equal(
      renewCalls,
      renewCountAfterInFlight,
      "loop stays clamped in failover mode and sends 0 renews at t=20..50 s",
    );

    // At t = 60 s: a<N+1> has NOT started yet (barrier was moved to t = 72 s)
    monoNow = t0 + 60_000;
    assert.equal(reissuedIds.length, 0);

    // At t = 72 s: rescheduled quarantine timer fires -> cleanly reissues a<N+1>
    monoNow = t0 + 72_000;
    timers.fireAllTimeouts();
    await waitUntil(
      () => store.get(rowA.id)?.status === "reissued",
      "rowA reissued at t = 72 s after rescheduled failover quarantine",
    );
    assert.equal(reissuedIds.length, 1);

    // ── Sub-case B: in-flight renew resolves WHILE await fenceDelegation is pending ──
    const rowB = store.insert({
      taskKey: "PLUG-712B",
      projectId: "proj_a",
      coordinatorThreadId: "thr_c",
      level: "single",
      route: "r1",
      preset: "p1",
      provider: "codex",
    });
    store.setThreadInfo(rowB.id, "thr_b2b");
    store.setStatus(rowB.id, "running");
    store.allocateRemoteEpoch({
      taskKey: "PLUG-712B",
      delegationId: rowB.id,
      hostId: "worker-a",
      nodeId: "node-a",
      baseSha,
      bootId: "boot-b2:d1",
    });

    const tB0 = monoNow;
    const handleB = wd.startRemoteLease(store.get(rowB.id)!)!;
    await handleB.triggerNow();
    assert.equal(handleB.getLastConfirmedMonoMs(), tB0);

    // tB0 + 10 s: renew starts and stays in-flight
    monoNow = tB0 + 10_000;
    const inFlightRenewB = createDeferred<unknown>();
    nextRenewDeferred = inFlightRenewB;
    const renewBPromise = handleB.triggerNow();

    // tB0 + 10.5 s: onThreadFailed enters gate and pauses inside await fenceDelegation
    monoNow = tB0 + 10_500;
    const pendingFenceB = createDeferred<unknown>();
    nextFenceDeferred = pendingFenceB;
    const failBPromise = wd.onThreadFailed({ id: "thr_b2b", status: "error" }, "silent disconnect");
    await flushMicrotasks();
    assert.equal(handleB.getQuarantineMode(), "failover");

    // tB0 + 12 s: in-flight renew resolves BEFORE fenceDelegation finishes!
    monoNow = tB0 + 12_000;
    inFlightRenewB.resolve({
      protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
      sandboxBootId: "boot-b2:d1",
      alive: true,
      fenced: false,
      processesAlive: true,
      activeProcesses: 1,
    });
    await renewBPromise;
    await flushMicrotasks();
    assert.equal(handleB.getQuarantineMode(), "failover");
    assert.equal(handleB.getLastConfirmedMonoMs(), tB0 + 12_000);

    // tB0 + 25.5 s: fenceDelegation times out -> gate MUST re-read lastConfirmed = tB0 + 12_000
    // so remainingMs = 60_000 - (25_500 - 12_000) = 46_500 (NOT 34_500 from stale tB0!)
    monoNow = tB0 + 25_500;
    pendingFenceB.reject(new Error("ETIMEDOUT: fence timeout"));
    await failBPromise;
    await flushMicrotasks();

    assert.equal(wd.hasRemoteLeaseQuarantine(rowB.id), true);
    assert.equal(timers.timeouts.size, 1);
    const [timerB] = [...timers.timeouts.values()];
    assert.equal(
      timerB!.delayMs,
      SERVER_LEASE_EXPIRE_MS - (25_500 - 12_000),
      "gateRemoteDelegationForFailover re-reads lastConfirmed after await fenceDelegation",
    );

    await wd.stopAllRemoteLeases();
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("PLUG-487 (review remarks 3-5) protocol-version-mismatch cooldown on cleanup/drain, renewDelegationLease TOCTOU guard and cleanupDelegation awaiting fenceInFlight", async () => {
  // ── Remark 3: protocol-version-mismatch on cleanupRemoteDelegationOrEnqueue & drainRemoteCleanupQueue ──
  const { db, store } = openTestStore();
  let monoNow = 50_000;
  let cleanupCalls = 0;
  const v2CleanupClient: WorkerPoolHostClient = {
    call: (async (method: string) => {
      if (method === "worker-pool.ping") {
        return healthyHeartbeat({ protocolVersion: WORKER_POOL_PROTOCOL_VERSION });
      }
      if (method === "worker-pool.cleanupDelegation") {
        cleanupCalls += 1;
        return {
          protocolVersion: 2,
          removed: false,
          alreadyGone: false,
          killedPids: [],
        };
      }
      throw new Error(`unexpected RPC: ${method}`);
    }) as WorkerPoolHostClient["call"],
  };

  const tmp = makeTempDir("orch-r345-");
  try {
    const pool = new WorkerPoolHealth({
      hostClient: v2CleanupClient,
      readAcceptedPoolRaw: () => makePoolConfig([{ id: "node-a", hostId: "worker-a" }]),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
      monotonicNowMs: () => monoNow,
    });
    await pool.pingNode("node-a");
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");

    // (3a) cleanupRemoteDelegationOrEnqueue puts node in cooldown on v2 response
    const enqRes = await cleanupRemoteDelegationOrEnqueue({
      store,
      workerPoolHealth: pool,
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey: sha256Hex("proj_a:repo"),
      delegationId: 101,
      epoch: 1,
      worktreePath: "/var/tmp/del/101-a1",
      now: 1000,
    });
    assert.equal(enqRes.cleaned, false);
    assert.equal(enqRes.enqueued, true);
    assert.match(enqRes.error ?? "", /protocol-version-mismatch/);
    assert.equal(
      pool.getNodeByHostId("worker-a")?.state,
      "cooldown",
      "cleanupRemoteDelegationOrEnqueue must put v2 node into cooldown",
    );

    // Recover node-a to healthy and enqueue 2 more rows (3 total due rows on worker-a)
    monoNow += COOLDOWN_STEPS_MS[0] + 1;
    for (let i = 0; i < COOLDOWN_RECOVERY_PINGS; i++) {
      await pool.pingNode("node-a");
    }
    assert.equal(pool.getNodeByHostId("worker-a")?.state, "healthy");

    store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey: sha256Hex("proj_a:repo"),
      delegationId: 102,
      epoch: 1,
      worktreePath: "/var/tmp/del/102-a1",
      nextRetryAt: 1000,
      now: 1000,
    });
    store.enqueueRemoteCleanup({
      hostId: "worker-a",
      nodeId: "node-a",
      repoKey: sha256Hex("proj_a:repo"),
      delegationId: 103,
      epoch: 1,
      worktreePath: "/var/tmp/del/103-a1",
      nextRetryAt: 1000,
      now: 1000,
    });

    // (3b) drainRemoteCleanupQueue puts node into cooldown on FIRST v2 response
    // and skips remaining rows without sending extra RPCs or burning attempts!
    cleanupCalls = 0;
    const drainRes = await drainRemoteCleanupQueue({
      store,
      workerPoolHealth: pool,
      now: 2000,
    });
    assert.equal(cleanupCalls, 1, "drain stops sending RPCs to v2 host after first mismatch");
    assert.equal(drainRes.processed, 1);
    assert.equal(drainRes.failed, 1);
    assert.equal(drainRes.skipped, 2);
    assert.equal(
      pool.getNodeByHostId("worker-a")?.state,
      "cooldown",
      "drainRemoteCleanupQueue must put v2 node into cooldown",
    );
    const untouched = store
      .listDueRemoteCleanups(2000)
      .filter((r) => r.delegation_id === 102 || r.delegation_id === 103);
    assert.equal(untouched.length, 2);
    assert.ok(
      untouched.every((r) => r.attempts === 0),
      "skipped rows must not burn attempts or backoff",
    );

    // ── Remark 4: renewDelegationLease TOCTOU vs concurrent fenceDelegation ──
    const dataDir4 = join(tmp, "data-4");
    const tempDir4 = join(tmp, "temp-4");
    const cacheRoot4 = join(dataDir4, "worker-pool");
    const ws4 = resolveDelegationWorkspaceDir(cacheRoot4, 404, 1);
    mkdirSync(ws4, { recursive: true });
    const fake4 = makeFakeHostContext(dataDir4, tempDir4);
    const runtime4 = createWorkerHostRuntime({
      monotonicNowMs: () => monoNow,
      kernelBootId: "kboot-r4",
      daemonInstanceId: "dr4",
      probeBwrap: async () => true,
      probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
      checkExecutables: async () => true,
      readMemAvailableMb: async () => 8192,
      readGuestDiskMb: async () => 40_000,
      listProcessesWithCwdUnder: async () => [],
      killProcessesWithCwdUnder: async () => [],
    });
    try {
      // Prime ensureActivated + getSandboxBootId (global retainedLease = 1)
      await runtime4.handlers["worker-pool.ping"]({}, fake4.ctx);
      assert.equal(fake4.getActiveRetains(), 1);
      assert.equal(runtime4.getActiveDelegationLeaseCount(), 0);

      // Fire renewDelegationLease (yields on lstat) and fenceDelegation concurrently:
      // even if renew passes initial marker lstat before fence writes the marker,
      // post-lstat check prevents resurrecting the fenced epoch or leaking workerLease.
      const renewP = runtime4.handlers["worker-pool.renewDelegationLease"](
        { delegationId: 404, epoch: 1, leaseId: formatDelegationLeaseId(404, 1) },
        fake4.ctx,
      );
      const fenceP = runtime4.handlers["worker-pool.fenceDelegation"](
        { delegationId: 404, epoch: 1, reason: "concurrent-fence" },
        fake4.ctx,
      );
      const [renewRes, fenceRes] = await Promise.all([renewP, fenceP]);
      assert.equal(fenceRes.fenced, true);
      assert.equal(renewRes.fenced, true);
      assert.equal(renewRes.alive, false);
      assert.equal(
        runtime4.getActiveDelegationLeaseCount(),
        0,
        "fenced epoch must NOT be resurrected in activeDelegationLeases",
      );
      assert.equal(
        fake4.getActiveRetains(),
        1,
        "only global retainedLease remains; zero leaked per-delegation workerLease",
      );
    } finally {
      await runtime4.dispose();
    }

    // ── Remark 5: cleanupDelegation waits for fenceInFlight before removing marker & dir ──
    const dataDir5 = join(tmp, "data-5");
    const tempDir5 = join(tmp, "temp-5");
    const cacheRoot5 = join(dataDir5, "worker-pool");
    const ws5 = resolveDelegationWorkspaceDir(cacheRoot5, 505, 1);
    const marker5 = resolveDelegationFenceMarkerPath(cacheRoot5, 505, 1);
    mkdirSync(ws5, { recursive: true });
    const fake5 = makeFakeHostContext(dataDir5, tempDir5);

    let killCallNum = 0;
    const fenceKillStarted = createDeferred<void>();
    const releaseFenceKill = createDeferred<Array<{ pid: number; cwd: string }>>();
    const runtime5 = createWorkerHostRuntime({
      monotonicNowMs: () => monoNow,
      kernelBootId: "kboot-r5",
      daemonInstanceId: "dr5",
      probeBwrap: async () => true,
      probeSandboxDetailed: async () => ({ available: true, stderr: "", loopbackIsolated: true }),
      checkExecutables: async () => true,
      readMemAvailableMb: async () => 8192,
      readGuestDiskMb: async () => 40_000,
      listProcessesWithCwdUnder: async () => [],
      killProcessesWithCwdUnder: async (args) => {
        killCallNum += 1;
        if (killCallNum === 1) {
          fenceKillStarted.resolve();
          return releaseFenceKill.promise;
        }
        return [{ pid: 9505, cwd: args.directories[0]! }];
      },
    });
    try {
      await runtime5.handlers["worker-pool.ping"]({}, fake5.ctx);
      // Start fenceDelegation and pause inside killProcessesWithCwdUnder (fenceInFlight active)
      const fenceInFlightP = runtime5.handlers["worker-pool.fenceDelegation"](
        { delegationId: 505, epoch: 1, reason: "slow-fence" },
        fake5.ctx,
      );
      await fenceKillStarted.promise;
      assert.equal(existsSync(marker5), true, "fence marker written before kill step");

      // Invoke cleanupDelegation while fenceInFlight is still running
      let cleanupResolved = false;
      const cleanupP = runtime5.handlers["worker-pool.cleanupDelegation"](
        { delegationId: 505, epoch: 1 },
        fake5.ctx,
      ).then((r) => {
        cleanupResolved = true;
        return r;
      });
      await flushMicrotasks();
      assert.equal(
        cleanupResolved,
        false,
        "cleanupDelegation must wait for fenceInFlight before removing marker/workspace",
      );

      // Release in-flight fence -> cleanup proceeds and leaves zero orphaned marker or workspace
      releaseFenceKill.resolve([{ pid: 9504, cwd: ws5 }]);
      const [fRes, cRes] = await Promise.all([fenceInFlightP, cleanupP]);
      assert.equal(fRes.fenced, true);
      assert.equal(cRes.removed, true);
      assert.equal(existsSync(ws5), false, "workspace removed");
      assert.equal(existsSync(marker5), false, "fence marker removed with zero orphan");
    } finally {
      await runtime5.dispose();
    }
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

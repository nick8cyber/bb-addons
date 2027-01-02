import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  AGY_POOL_ACTIVE_MIN_INTERVAL_MS,
  AGY_POOL_DISK_CACHE_MAX_AGE_MS,
  AGY_POOL_FAILURE_BACKOFF_MS,
  AGY_POOL_FORCE_MIN_SPACING_MS,
  AGY_POOL_IDLE_TTL_MS,
  AGY_POOL_PROBE_SPACING_MS,
  AGY_POOL_PROCESS_TIMEOUT_MS,
  createAgyPoolUsage,
  type AgyInstallInfo,
} from "./agy-pool-usage";
import { STALE_USAGE_WARNING } from "./collector-adapter";

function makeUsagePayload(usedPercent: number, resetsAt: string | null = "2027-01-03T00:00:00.000Z") {
  const remaining = Math.max(0, Math.min(1, 1 - usedPercent / 100));
  return JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [
              {
                name: "Gemini 5h",
                window: "5h",
                remaining_fraction: remaining,
                reset_time: resetsAt,
              },
            ],
          },
        ],
      },
    },
  });
}

function makeFakeProc() {
  const proc = new EventEmitter() as any;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.pid = 0;
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
  });
  return proc;
}

describe("PLUG-669 agy-pool-usage scheduler, disk cache, and targeted invalidation", () => {
  let tmpHome: string;
  let baseDir: string;
  let statePath: string;
  let threadStatePath: string;
  let diskCachePath: string;
  let disposers: Array<() => void>;

  function createAccount(label: string, tokenContent = "secret-oauth-token-never-read") {
    const cliDir = path.join(baseDir, label, ".gemini", "antigravity-cli");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, "antigravity-oauth-token"), tokenContent);
  }

  function writeAccountsState(accounts: Record<string, Record<string, unknown>>) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ accounts }, null, 2));
  }

  function writeThreadAccountsState(threads: Record<string, Record<string, unknown>>) {
    fs.mkdirSync(path.dirname(threadStatePath), { recursive: true });
    fs.writeFileSync(threadStatePath, JSON.stringify({ threads }, null, 2));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T10:00:00.000Z"));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pool-test-"));
    const bridgeData = path.join(tmpHome, ".bb", "plugins", "provider-agy", "bridge-data");
    baseDir = path.join(bridgeData, "accounts");
    statePath = path.join(bridgeData, "accounts-state.json");
    threadStatePath = path.join(bridgeData, "thread-accounts-state.json");
    diskCachePath = path.join(tmpHome, ".bb", "plugins", "usage-pro", "agy-pool-usage-cache.json");
    disposers = [];
  });

  afterEach(() => {
    for (const d of disposers.splice(0)) d();
    vi.useRealTimers();
    vi.restoreAllMocks();
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } catch {}
  });

  it("exports expected default spacing, TTL, backoff, and cache constants", () => {
    expect(AGY_POOL_PROBE_SPACING_MS).toBe(60_000);
    expect(AGY_POOL_IDLE_TTL_MS).toBe(60 * 60_000);
    expect(AGY_POOL_ACTIVE_MIN_INTERVAL_MS).toBe(3 * 60_000);
    expect(AGY_POOL_FORCE_MIN_SPACING_MS).toBe(15_000);
    expect(AGY_POOL_FAILURE_BACKOFF_MS).toBe(10 * 60_000);
    expect(AGY_POOL_DISK_CACHE_MAX_AGE_MS).toBe(24 * 60 * 60_000);
    expect(AGY_POOL_PROCESS_TIMEOUT_MS).toBe(15_000);
  });

  it("T1: 18 accounts on cold start/prewarm enforce maxConcurrency=1, 60s spacing, priority order, and exclusions", async () => {
    const accountsState: Record<string, Record<string, unknown>> = {};
    // 14 rotating accounts (various priorities), plus 1 parkedReason, 1 install.unavailable, 2 priority=0 = 18 total
    for (let i = 1; i <= 14; i++) {
      const label = `rot-${String(i).padStart(2, "0")}@example.com`;
      createAccount(label);
      accountsState[label] = { priority: i === 12 ? 50 : i === 7 ? 30 : 10 };
    }
    createAccount("parked-tos@example.com");
    accountsState["parked-tos@example.com"] = { priority: 100, parkedReason: "tos-disabled" };

    createAccount("broken-inst@example.com");
    accountsState["broken-inst@example.com"] = { priority: 100 };

    createAccount("out-a@example.com");
    accountsState["out-a@example.com"] = { priority: 0 };

    createAccount("out-b@example.com");
    accountsState["out-b@example.com"] = { priority: 0 };

    writeAccountsState(accountsState);

    let active = 0;
    let maxActive = 0;
    const spawnedLabels: string[] = [];
    const spawnTimes: number[] = [];

    const spawn = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      const label = path.basename(opts?.env?.HOME ?? "");
      spawnedLabels.push(label);
      spawnTimes.push(Date.now());
      active += 1;
      maxActive = Math.max(maxActive, active);
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(makeUsagePayload(25)));
        active -= 1;
        proc.emit("close", 0);
      });
      return proc;
    });

    const getInstalls = (dir: string): Map<string, AgyInstallInfo> => {
      const m = new Map<string, AgyInstallInfo>();
      for (const label of fs.readdirSync(dir)) {
        if (label === "broken-inst@example.com") {
          m.set(label, { name: "bad-inst", bin: null, env: {}, unavailable: "missing binary" });
        } else {
          m.set(label, { name: null, bin: null, env: {}, unavailable: null });
        }
      }
      return m;
    };

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
      getInstalls,
    });
    disposers.push(() => pool.dispose());

    // Cold start / prewarm immediately polls exactly 1 account (highest priority > 0)
    const views = await pool.fetchAccounts(false, 300_000);
    expect(views).toHaveLength(18);
    expect(spawnedLabels).toEqual(["rot-12@example.com"]);
    expect(maxActive).toBe(1);

    // Remaining 13 rotating accounts queued without duplicates
    const stateAfterFirst = pool.getDebugState();
    expect(stateAfterFirst.pendingQueue.map((e) => e.label)).toEqual([
      "rot-07@example.com",
      "rot-01@example.com",
      "rot-02@example.com",
      "rot-03@example.com",
      "rot-04@example.com",
      "rot-05@example.com",
      "rot-06@example.com",
      "rot-08@example.com",
      "rot-09@example.com",
      "rot-10@example.com",
      "rot-11@example.com",
      "rot-13@example.com",
      "rot-14@example.com",
    ]);
    expect(stateAfterFirst.hasTimer).toBe(true);

    // Repeated non-forced fetch within 60s neither launches nor duplicates queue entries
    await pool.fetchAccounts(false, 300_000);
    expect(spawnedLabels).toHaveLength(1);
    expect(pool.getDebugState().pendingQueue).toHaveLength(13);

    // Before 60s elapses, no background probe fires
    await vi.advanceTimersByTimeAsync(59_999);
    expect(spawnedLabels).toHaveLength(1);

    // At 60s, the second account probes
    await vi.advanceTimersByTimeAsync(1);
    expect(spawnedLabels).toEqual(["rot-12@example.com", "rot-07@example.com"]);

    // Drain remaining 12 rotating accounts, one per 60s
    for (let step = 0; step < 12; step++) {
      await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    }

    expect(spawnedLabels).toHaveLength(14);
    expect(maxActive).toBe(1);
    // Excluded accounts were never spawned
    expect(spawnedLabels).not.toContain("parked-tos@example.com");
    expect(spawnedLabels).not.toContain("broken-inst@example.com");
    expect(spawnedLabels).not.toContain("out-a@example.com");
    expect(spawnedLabels).not.toContain("out-b@example.com");

    // Spacing between consecutive probes is >= 60s
    for (let i = 1; i < spawnTimes.length; i++) {
      expect(spawnTimes[i] - spawnTimes[i - 1]).toBeGreaterThanOrEqual(AGY_POOL_PROBE_SPACING_MS);
    }

    // Queue empty -> timer stopped
    expect(pool.getDebugState().pendingQueue).toHaveLength(0);
    expect(pool.getDebugState().hasTimer).toBe(false);
  });

  it("T2: force=true runs serially (maxConcurrency=1), throttles at 15s, deduplicates queue, and never overlaps inFlight", async () => {
    createAccount("a-rot@example.com");
    createAccount("b-rot@example.com");
    createAccount("c-out@example.com");
    createAccount("d-parked@example.com");
    createAccount("e-unavail@example.com");

    writeAccountsState({
      "a-rot@example.com": { priority: 20 },
      "b-rot@example.com": { priority: 10 },
      "c-out@example.com": { priority: 0 },
      "d-parked@example.com": { priority: 50, parkedReason: "validation-required" },
      "e-unavail@example.com": { priority: 50 },
    });

    const getInstalls = (dir: string): Map<string, AgyInstallInfo> => {
      const m = new Map<string, AgyInstallInfo>();
      for (const label of fs.readdirSync(dir)) {
        m.set(
          label,
          label === "e-unavail@example.com"
            ? { name: "gone", bin: null, env: {}, unavailable: "not found" }
            : { name: null, bin: null, env: {}, unavailable: null },
        );
      }
      return m;
    };

    let active = 0;
    let maxActive = 0;
    const pendingProcs: Array<{ label: string; finish: () => void }> = [];
    const spawnedLabels: string[] = [];

    const spawn = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      const label = path.basename(opts?.env?.HOME ?? "");
      spawnedLabels.push(label);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const proc = makeFakeProc();
      pendingProcs.push({
        label,
        finish: () => {
          proc.stdout.emit("data", Buffer.from(makeUsagePayload(40)));
          active -= 1;
          proc.emit("close", 0);
        },
      });
      return proc;
    });

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
      getInstalls,
    });
    disposers.push(() => pool.dispose());

    // First force=true launches ONLY 1 account (a-rot) and stays inFlight
    const p1 = pool.fetchAccounts(true, 0);
    expect(spawnedLabels).toEqual(["a-rot@example.com"]);
    expect(maxActive).toBe(1);

    // Concurrent force=true while inFlight MUST NOT launch a second process
    const concurrentViews = await pool.fetchAccounts(true, 0);
    expect(concurrentViews).toHaveLength(5);
    expect(spawnedLabels).toEqual(["a-rot@example.com"]);
    expect(maxActive).toBe(1);
    // Queue has b-rot and c-out (no duplicates, no inFlight a-rot, no parked/unavail)
    expect(pool.getDebugState().pendingQueue.map((q) => q.label)).toEqual([
      "b-rot@example.com",
      "c-out@example.com",
    ]);

    // Finish first inFlight probe
    pendingProcs.shift()!.finish();
    await p1;

    // Repeat force=true after < 15s -> 0 immediate launches, no duplicate queue entries
    await vi.advanceTimersByTimeAsync(AGY_POOL_FORCE_MIN_SPACING_MS - 1);
    await pool.fetchAccounts(true, 0);
    expect(spawnedLabels).toEqual(["a-rot@example.com"]);
    expect(pool.getDebugState().pendingQueue.map((q) => q.label)).toEqual([
      "b-rot@example.com",
      "c-out@example.com",
      "a-rot@example.com",
    ]);

    // Repeat force=true at >= 15s -> launches next top candidate (b-rot) and removes it from pendingQueue
    await vi.advanceTimersByTimeAsync(1);
    const p2 = pool.fetchAccounts(true, 0);
    expect(spawnedLabels).toEqual(["a-rot@example.com", "b-rot@example.com"]);
    expect(pool.getDebugState().pendingQueue.map((q) => q.label)).toEqual([
      "c-out@example.com",
      "a-rot@example.com",
    ]);
    pendingProcs.shift()!.finish();
    await p2;

    // Background timer 60s later runs c-out (priority=0 allowed because queued by force=true),
    // and does NOT re-probe b-rot (which was removed from pendingQueue when launched immediately)
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawnedLabels).toEqual(["a-rot@example.com", "b-rot@example.com", "c-out@example.com"]);
    pendingProcs.shift()!.finish();
    await Promise.resolve();
    await Promise.resolve();

    // Next 60s tick runs the remaining queued a-rot, then queue is empty and timer stops
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawnedLabels).toEqual([
      "a-rot@example.com",
      "b-rot@example.com",
      "c-out@example.com",
      "a-rot@example.com",
    ]);
    pendingProcs.shift()!.finish();
    await Promise.resolve();
    await Promise.resolve();

    expect(maxActive).toBe(1);
    expect(spawnedLabels).not.toContain("d-parked@example.com");
    expect(spawnedLabels).not.toContain("e-unavail@example.com");
    expect(pool.getDebugState().pendingQueue).toHaveLength(0);
    expect(pool.getDebugState().hasTimer).toBe(false);
  });

  it("T3: thread.idle/thread.failed from non-agy providers leave 0 dirty marks, preserve loadedAt, and trigger 0 spawns", async () => {
    createAccount("a@example.com");
    createAccount("b@example.com");
    writeAccountsState({
      "a@example.com": { priority: 20 },
      "b@example.com": { priority: 10 },
    });

    const spawn = vi.fn((_bin: string, _args: string[], _opts?: Record<string, any>) => {
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(makeUsagePayload(10)));
        proc.emit("close", 0);
      });
      return proc;
    });

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
    });
    disposers.push(() => pool.dispose());

    // Populate both accounts
    await pool.fetchAccounts(false, 300_000);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawn).toHaveBeenCalledTimes(2);

    const loadedABefore = pool.getLoadedAt("a@example.com");
    const loadedBBefore = pool.getLoadedAt("b@example.com");

    // Advance past 3m active interval (still < 60m idle TTL)
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    // Events from codex, claude-code, acp-devin
    pool.markDirty({ thread: { id: "thread-1", providerId: "codex" } });
    pool.markDirty({ thread: { id: "thread-2", providerId: "claude-code" } });
    pool.markDirty({ thread: { id: "thread-3", providerId: "acp-devin" } });

    const dbg = pool.getDebugState();
    expect(dbg.cache.get("a@example.com")?.dirty).toBe(false);
    expect(dbg.cache.get("b@example.com")?.dirty).toBe(false);
    expect(pool.getLoadedAt("a@example.com")).toBe(loadedABefore);
    expect(pool.getLoadedAt("b@example.com")).toBe(loadedBBefore);

    spawn.mockClear();
    await pool.fetchAccounts(false, 0);
    expect(spawn).not.toHaveBeenCalled();
    expect(pool.getDebugState().hasTimer).toBe(false);
  });

  it("T4: targeted markDirty marks active account + fresh previousAccountLabel, falls back to accounts-state and rotating pool with 3m/60s barriers", async () => {
    createAccount("acc-1@example.com");
    createAccount("acc-2@example.com");
    createAccount("acc-3@example.com");
    createAccount("acc-out@example.com");
    createAccount("acc-parked@example.com");
    writeAccountsState({
      "acc-1@example.com": { priority: 30 },
      "acc-2@example.com": { priority: 20 },
      "acc-3@example.com": { priority: 10 },
      "acc-out@example.com": { priority: 0 },
      "acc-parked@example.com": { priority: 50, parkedReason: "auth-dead" },
    });

    const spawned: string[] = [];
    const spawn = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      spawned.push(path.basename(opts?.env?.HOME ?? ""));
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(makeUsagePayload(30)));
        proc.emit("close", 0);
      });
      return proc;
    });

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
    });
    disposers.push(() => pool.dispose());

    // Hydrate all 3 rotating accounts
    await pool.fetchAccounts(false, 0);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawned).toEqual(["acc-1@example.com", "acc-2@example.com", "acc-3@example.com"]);

    // Case 1: thread-accounts-state.json maps thread to acc-2 with fresh rotation from acc-1
    const loaded1 = pool.getLoadedAt("acc-1@example.com")!;
    writeThreadAccountsState({
      "thread-agy-1": {
        accountLabel: "acc-2@example.com",
        previousAccountLabel: "acc-1@example.com",
        switchedAtMs: loaded1 + 500,
      },
    });

    spawned.length = 0;
    pool.markDirty({ thread: { id: "thread-agy-1", providerId: "agy" } });

    // markDirty itself spawns 0 processes and arms 0 timers
    expect(spawned).toHaveLength(0);
    expect(pool.getDebugState().hasTimer).toBe(false);
    expect(pool.getDebugState().cache.get("acc-2@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.get("acc-1@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.get("acc-3@example.com")?.dirty).toBe(false);
    // loadedAt was NOT zeroed
    expect(pool.getLoadedAt("acc-1@example.com")).toBe(loaded1);

    // Before 3 min interval passes for acc-2, wait 60s -> acc-1 is already at 3m? Wait:
    // acc-1 was polled at t=0, acc-2 at t=60s, acc-3 at t=120s. Currently t=120s.
    // At t=120s + 60s = 180s: acc-1 has age 180s (>= 3m), acc-2 has age 120s (< 3m).
    await vi.advanceTimersByTimeAsync(60_000);
    await pool.fetchAccounts(false, 0);
    expect(spawned).toEqual(["acc-1@example.com"]);
    // acc-2 still dirty because age < 3m at t=180s
    expect(pool.getDebugState().cache.get("acc-2@example.com")?.dirty).toBe(true);

    // At t=240s: acc-2 has age 180s (>= 3m) and global spacing 60s is open -> acc-2 polls, acc-3 untouched
    await vi.advanceTimersByTimeAsync(60_000);
    await pool.fetchAccounts(false, 0);
    expect(spawned).toEqual(["acc-1@example.com", "acc-2@example.com"]);
    expect(pool.getDebugState().cache.get("acc-3@example.com")?.dirty).toBe(false);

    // Case 2: stale previousAccountLabel (switchedAtMs <= loadedAt) is NOT marked dirty
    writeThreadAccountsState({
      "thread-agy-2": {
        accountLabel: "acc-3@example.com",
        previousAccountLabel: "acc-2@example.com",
        switchedAtMs: pool.getLoadedAt("acc-2@example.com")! - 1000,
      },
    });
    pool.markDirty({ thread: { id: "thread-agy-2", providerId: "agy" } });
    expect(pool.getDebugState().cache.get("acc-3@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.get("acc-2@example.com")?.dirty).toBe(false);
    // Clear acc-3 dirty by polling after 3m
    await vi.advanceTimersByTimeAsync(AGY_POOL_ACTIVE_MIN_INTERVAL_MS);
    spawned.length = 0;
    await pool.fetchAccounts(false, 0);
    expect(spawned).toEqual(["acc-3@example.com"]);

    // Case 3: fallback to accounts-state.json timestamps when thread is absent from thread-accounts-state.json
    const freshStamp = Date.now() + 1000;
    writeAccountsState({
      "acc-1@example.com": { priority: 30, lastUsedMs: 0 },
      "acc-2@example.com": { priority: 20, cooldownUpdatedAtMs: freshStamp },
      "acc-3@example.com": { priority: 10, lastUsedMs: 0 },
      "acc-out@example.com": { priority: 0, lastUsedMs: freshStamp },
      "acc-parked@example.com": { priority: 50, parkedReason: "auth-dead", lastUsedMs: freshStamp },
    });
    pool.markDirty({ thread: { id: "thread-unknown", providerId: "agy" } });
    expect(pool.getDebugState().cache.get("acc-1@example.com")?.dirty).toBe(false);
    expect(pool.getDebugState().cache.get("acc-2@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.get("acc-3@example.com")?.dirty).toBe(false);
    expect(pool.getDebugState().cache.has("acc-out@example.com")).toBe(false);
    expect(pool.getDebugState().cache.has("acc-parked@example.com")).toBe(false);

    // Case 4: fallback when event.thread is absent -> marks rotating non-parked accounts only
    writeAccountsState({
      "acc-1@example.com": { priority: 30 },
      "acc-2@example.com": { priority: 20 },
      "acc-3@example.com": { priority: 10 },
      "acc-out@example.com": { priority: 0 },
      "acc-parked@example.com": { priority: 50, parkedReason: "auth-dead" },
    });
    pool.markDirty({});
    expect(pool.getDebugState().cache.get("acc-1@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.get("acc-2@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.get("acc-3@example.com")?.dirty).toBe(true);
    expect(pool.getDebugState().cache.has("acc-out@example.com")).toBe(false);
    expect(pool.getDebugState().cache.has("acc-parked@example.com")).toBe(false);
  });

  it("T5: expired resetsAt with usedPercent > 0 promotes idle account to echelon 2; usedPercent===0 or epoch/invalid resetsAt does not", async () => {
    createAccount("used-expired@example.com");
    createAccount("zero-epoch@example.com");
    createAccount("used-invalid@example.com");
    createAccount("used-epoch@example.com");
    writeAccountsState({
      "used-expired@example.com": { priority: 40 },
      "zero-epoch@example.com": { priority: 30 },
      "used-invalid@example.com": { priority: 20 },
      "used-epoch@example.com": { priority: 10 },
    });

    const resetAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const spawned: string[] = [];
    const spawn = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      const label = path.basename(opts?.env?.HOME ?? "");
      spawned.push(label);
      const proc = makeFakeProc();
      let payload: string;
      if (label === "used-expired@example.com") {
        payload = makeUsagePayload(45, resetAt);
      } else if (label === "zero-epoch@example.com") {
        payload = makeUsagePayload(0, "1970-01-01T00:00:00Z");
      } else if (label === "used-invalid@example.com") {
        payload = makeUsagePayload(60, "not-a-valid-date");
      } else {
        payload = makeUsagePayload(60, "1970-01-01T00:00:00Z");
      }
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(payload));
        proc.emit("close", 0);
      });
      return proc;
    });

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
    });
    disposers.push(() => pool.dispose());

    // Initial cold population of all 4 accounts (0s, 60s, 120s, 180s)
    await pool.fetchAccounts(false, 0);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawned).toHaveLength(4);

    // Advance past resetAt (5m from start; age < 60m, >= 3m)
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    spawned.length = 0;

    await pool.fetchAccounts(false, 0);
    // Only used-expired@example.com re-polls; the other 3 stay cached
    expect(spawned).toEqual(["used-expired@example.com"]);
    expect(pool.getDebugState().pendingQueue).toHaveLength(0);
    expect(pool.getDebugState().hasTimer).toBe(false);
  });

  it("T6: persists cache atomically across restarts, drops >24h entries, handles corrupt JSON/version fail-open, and stores 0 OAuth tokens", async () => {
    const tokenSecret = "ya29.SUPER_SECRET_OAUTH_TOKEN_SHOULD_NEVER_LEAK";
    createAccount("fresh@example.com", tokenSecret);
    createAccount("stale24h@example.com", tokenSecret);
    writeAccountsState({
      "fresh@example.com": { priority: 20 },
      "stale24h@example.com": { priority: 10 },
    });

    const readSpy = vi.spyOn(fs, "readFileSync");
    const renameSpy = vi.spyOn(fs, "renameSync");

    const spawn1 = vi.fn((_bin: string, _args: string[], _opts?: Record<string, any>) => {
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(makeUsagePayload(35)));
        proc.emit("close", 0);
      });
      return proc;
    });

    const pool1 = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn: spawn1,
    });
    disposers.push(() => pool1.dispose());

    await pool1.fetchAccounts(false, 300_000);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawn1).toHaveBeenCalledTimes(2);
    pool1.dispose();

    // Atomic write via .tmp + renameSync
    expect(renameSpy).toHaveBeenCalled();
    const renameCall = renameSpy.mock.calls.find((c) => String(c[1]) === diskCachePath);
    expect(renameCall).toBeDefined();
    expect(String(renameCall![0])).toMatch(/\.tmp$/);

    // No lingering .tmp files
    const cacheDirFiles = fs.readdirSync(path.dirname(diskCachePath));
    expect(cacheDirFiles.filter((f) => f.endsWith(".tmp"))).toHaveLength(0);

    // Verify disk cache contents and 0 OAuth tokens / 0 reads of token files
    const rawCache = fs.readFileSync(diskCachePath, "utf8");
    expect(rawCache).not.toContain(tokenSecret);
    expect(rawCache).not.toContain("antigravity-oauth-token");
    expect(rawCache).not.toContain("access_token");
    expect(rawCache).not.toContain("refresh_token");
    expect(rawCache).not.toContain("Bearer");
    expect(
      readSpy.mock.calls.filter((c) => String(c[0]).endsWith("antigravity-oauth-token")),
    ).toHaveLength(0);

    const parsedCache = JSON.parse(rawCache);
    expect(parsedCache.version).toBe(1);
    expect(Object.keys(parsedCache.accounts).sort()).toEqual([
      "fresh@example.com",
      "stale24h@example.com",
    ]);

    // Restart 1: within 60m -> hydrates fresh records and does 0 agy launches on prewarm/fetch
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const spawn2 = vi.fn(() => {
      throw new Error("Should not spawn on hydrated fresh cache");
    });
    const pool2 = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn: spawn2,
    });
    disposers.push(() => pool2.dispose());

    const views2 = await pool2.fetchAccounts(false, 300_000);
    expect(spawn2).not.toHaveBeenCalled();
    expect(pool2.getDebugState().hasTimer).toBe(false);
    expect(views2.find((v) => v.label === "fresh@example.com")?.usage?.windows[0].usedPercent).toBe(35);
    pool2.dispose();

    // Restart 2: age stale24h > 24h on disk while fresh stays within 24h
    const mutated = JSON.parse(fs.readFileSync(diskCachePath, "utf8"));
    mutated.accounts["stale24h@example.com"].loadedAt = Date.now() - AGY_POOL_DISK_CACHE_MAX_AGE_MS - 1000;
    mutated.accounts["fresh@example.com"].loadedAt = Date.now() - 10 * 60_000;
    fs.writeFileSync(diskCachePath, JSON.stringify(mutated));

    const spawn3Labels: string[] = [];
    const spawn3 = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      spawn3Labels.push(path.basename(opts?.env?.HOME ?? ""));
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(makeUsagePayload(15)));
        proc.emit("close", 0);
      });
      return proc;
    });
    const pool3 = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn: spawn3,
    });
    disposers.push(() => pool3.dispose());

    expect(pool3.getLoadedAt("stale24h@example.com")).toBeUndefined();
    expect(pool3.getLoadedAt("fresh@example.com")).toBeDefined();
    await pool3.fetchAccounts(false, 0);
    expect(spawn3Labels).toEqual(["stale24h@example.com"]);
    pool3.dispose();

    // Restart 3: corrupt JSON is fail-open
    fs.writeFileSync(diskCachePath, "{not-valid-json");
    expect(() => {
      const p = createAgyPoolUsage({ userHome: () => tmpHome, now: () => Date.now(), spawn: spawn1 });
      p.dispose();
    }).not.toThrow();

    // Restart 4: wrong version is ignored fail-open
    fs.writeFileSync(diskCachePath, JSON.stringify({ version: 99, lastPoolProbeAtMs: Date.now(), accounts: mutated.accounts }));
    const poolWrongVer = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn: spawn1,
    });
    disposers.push(() => poolWrongVer.dispose());
    expect(poolWrongVer.getLoadedAt("fresh@example.com")).toBeUndefined();
  });

  it("T7: process failure/timeout applies 10m backoff + STALE_USAGE_WARNING, keeps cold failure null, clears on recovery, preserves code=0 Quota fallback", async () => {
    createAccount("cold-fail@example.com");
    createAccount("warm-fail@example.com");
    createAccount("fallback@example.com");
    writeAccountsState({
      "cold-fail@example.com": { priority: 30 },
      "warm-fail@example.com": { priority: 20 },
      "fallback@example.com": { priority: 10, cooldownUntilMs: Date.now() + 30 * 60_000 },
    });

    type Mode = "ok" | "exit1" | "spawn-error" | "timeout" | "no-json";
    const modes: Record<string, Mode> = {
      "cold-fail@example.com": "spawn-error",
      "warm-fail@example.com": "ok",
      "fallback@example.com": "no-json",
    };

    const spawn = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      const label = path.basename(opts?.env?.HOME ?? "");
      const mode = modes[label] ?? "ok";
      const proc = makeFakeProc();
      if (mode === "ok") {
        queueMicrotask(() => {
          proc.stdout.emit("data", Buffer.from(makeUsagePayload(22)));
          proc.emit("close", 0);
        });
      } else if (mode === "exit1") {
        queueMicrotask(() => {
          proc.stderr.emit("data", Buffer.from("HTTP 503"));
          proc.emit("close", 1);
        });
      } else if (mode === "spawn-error") {
        queueMicrotask(() => {
          proc.emit("error", new Error("ENOENT"));
        });
      } else if (mode === "no-json") {
        queueMicrotask(() => {
          proc.stdout.emit("data", Buffer.from("plain text output without json"));
          proc.emit("close", 0);
        });
      }
      // mode === "timeout" intentionally never emits close/error
      return proc;
    });

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
    });
    disposers.push(() => pool.dispose());

    // Step 1: cold-fail fails with spawn error -> usage=null, warning=null, 10m backoff, NOT written to disk cache
    const v1 = await pool.fetchAccounts(false, 0);
    const coldView = v1.find((v) => v.label === "cold-fail@example.com")!;
    expect(coldView.usage).toBeNull();
    expect(coldView.warning).toBeNull();
    expect(pool.getDebugState().cache.get("cold-fail@example.com")?.failureBackoffUntilMs).toBe(
      Date.now() + AGY_POOL_FAILURE_BACKOFF_MS,
    );
    expect(fs.existsSync(diskCachePath)).toBe(false);

    // Step 2: 60s later warm-fail succeeds with ok windows; 60s later fallback gets legacy Quota window (Cooldown)
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);

    const cachedViews = pool.getCachedAccounts();
    const warmLoadedAt = pool.getLoadedAt("warm-fail@example.com")!;
    expect(cachedViews.find((v) => v.label === "warm-fail@example.com")?.usage?.windows[0].usedPercent).toBe(22);
    const fallbackView = cachedViews.find((v) => v.label === "fallback@example.com")!;
    expect(fallbackView.usage?.planLabel).toBe("Cooldown");
    expect(fallbackView.usage?.windows[0]).toMatchObject({ label: "Quota", usedPercent: 100 });
    expect(fallbackView.warning).toBeNull();
    expect(pool.getDebugState().cache.get("fallback@example.com")?.dirty).toBe(false);

    // Disk cache must NOT contain cold-fail (empty record)
    const disk = JSON.parse(fs.readFileSync(diskCachePath, "utf8"));
    expect(disk.accounts["cold-fail@example.com"]).toBeUndefined();
    expect(disk.accounts["warm-fail@example.com"]).toBeDefined();
    expect(disk.accounts["fallback@example.com"]).toBeDefined();

    // Step 3: warm-fail fails with exit code 1 -> preserves old ok windows & loadedAt, sets STALE_USAGE_WARNING + 10m backoff
    modes["warm-fail@example.com"] = "exit1";
    writeThreadAccountsState({
      "thread-warm-fail": { accountLabel: "warm-fail@example.com" },
    });
    pool.markDirty({ thread: { id: "thread-warm-fail", providerId: "agy" } });
    await vi.advanceTimersByTimeAsync(AGY_POOL_ACTIVE_MIN_INTERVAL_MS);
    const vFail = await pool.fetchAccounts(false, 0);
    const warmFailed = vFail.find((v) => v.label === "warm-fail@example.com")!;
    expect(warmFailed.usage?.windows[0].usedPercent).toBe(22);
    expect(warmFailed.warning).toBe(STALE_USAGE_WARNING);
    expect(pool.getLoadedAt("warm-fail@example.com")).toBe(warmLoadedAt);

    // During 10m backoff (at t=9m: cold-fail expires at 10m, warm-fail at 15m), both are skipped on force=false
    const spawnsBeforeBackoffCheck = spawn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await pool.fetchAccounts(false, 0);
    const warmCallsDuringBackoff = spawn.mock.calls
      .slice(spawnsBeforeBackoffCheck)
      .filter((c) => path.basename(c[2]?.env?.HOME ?? "") === "warm-fail@example.com");
    expect(warmCallsDuringBackoff).toHaveLength(0);
    expect(spawn.mock.calls.length).toBe(spawnsBeforeBackoffCheck);

    // Step 4: timeout after 15s on cold-fail once its 10m backoff expires (at t=11m; warm-fail still backed off until 15m)
    modes["cold-fail@example.com"] = "timeout";
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const timeoutPromise = pool.fetchAccounts(false, 0);
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROCESS_TIMEOUT_MS);
    await timeoutPromise;
    expect(pool.getDebugState().cache.get("cold-fail@example.com")?.usage).toBeNull();
    expect(pool.getDebugState().cache.get("cold-fail@example.com")?.failureBackoffUntilMs).toBe(
      Date.now() + AGY_POOL_FAILURE_BACKOFF_MS,
    );

    // Step 5: recovery on warm-fail once its 10m backoff expires (at t=16m15s) clears warning and backoff
    modes["warm-fail@example.com"] = "ok";
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const vRecovered = await pool.fetchAccounts(false, 0);
    const warmRecovered = vRecovered.find((v) => v.label === "warm-fail@example.com")!;
    expect(warmRecovered.warning).toBeNull();
    expect(pool.getLoadedAt("warm-fail@example.com")).toBeGreaterThan(warmLoadedAt);
    expect(pool.getDebugState().cache.get("warm-fail@example.com")?.failureBackoffUntilMs).toBe(0);
  });

  it("T8: stops timers on empty queue and dispose(), and re-validates dir/token/parked/install/priority before background probes", async () => {
    createAccount("a-first@example.com");
    createAccount("b-deleted@example.com");
    createAccount("c-parked@example.com");
    createAccount("d-unavail@example.com");
    createAccount("e-out@example.com");
    createAccount("f-valid@example.com");

    writeAccountsState({
      "a-first@example.com": { priority: 60 },
      "b-deleted@example.com": { priority: 50 },
      "c-parked@example.com": { priority: 40 },
      "d-unavail@example.com": { priority: 30 },
      "e-out@example.com": { priority: 20 },
      "f-valid@example.com": { priority: 10 },
    });

    let dUnavailable = false;
    const getInstalls = (dir: string): Map<string, AgyInstallInfo> => {
      const m = new Map<string, AgyInstallInfo>();
      for (const label of fs.readdirSync(dir)) {
        m.set(
          label,
          label === "d-unavail@example.com" && dUnavailable
            ? { name: "inst-d", bin: null, env: {}, unavailable: "removed" }
            : { name: null, bin: null, env: {}, unavailable: null },
        );
      }
      return m;
    };

    const spawned: string[] = [];
    const spawn = vi.fn((_bin: string, _args: string[], opts?: Record<string, any>) => {
      spawned.push(path.basename(opts?.env?.HOME ?? ""));
      const proc = makeFakeProc();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from(makeUsagePayload(12)));
        proc.emit("close", 0);
      });
      return proc;
    });

    const pool = createAgyPoolUsage({
      userHome: () => tmpHome,
      now: () => Date.now(),
      spawn,
      getInstalls,
    });
    disposers.push(() => pool.dispose());

    // Initial fetch runs a-first and queues b, c, d, e, f
    await pool.fetchAccounts(false, 0);
    expect(spawned).toEqual(["a-first@example.com"]);
    expect(pool.getDebugState().pendingQueue.map((q) => q.label)).toEqual([
      "b-deleted@example.com",
      "c-parked@example.com",
      "d-unavail@example.com",
      "e-out@example.com",
      "f-valid@example.com",
    ]);

    // Mutate disk state BEFORE background timer fires:
    // - delete b-deleted directory
    fs.rmSync(path.join(baseDir, "b-deleted@example.com"), { recursive: true, force: true });
    // - park c-parked and set e-out priority to 0
    writeAccountsState({
      "a-first@example.com": { priority: 60 },
      "c-parked@example.com": { priority: 40, parkedReason: "tos-disabled" },
      "d-unavail@example.com": { priority: 30 },
      "e-out@example.com": { priority: 0 },
      "f-valid@example.com": { priority: 10 },
    });
    // - mark d-unavail install as unavailable
    dUnavailable = true;

    // Next tick skips b, c, d, e and runs only f-valid
    await vi.advanceTimersByTimeAsync(AGY_POOL_PROBE_SPACING_MS);
    expect(spawned).toEqual(["a-first@example.com", "f-valid@example.com"]);
    expect(pool.getDebugState().pendingQueue).toHaveLength(0);
    expect(pool.getDebugState().hasTimer).toBe(false);

    // Advancing virtual time by 5 hours launches 0 processes when queue is empty
    await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
    expect(spawned).toEqual(["a-first@example.com", "f-valid@example.com"]);

    // Verify dispose() cancels active pending timer
    createAccount("g-queued@example.com");
    createAccount("h-queued@example.com");
    await pool.fetchAccounts(false, 0);
    expect(pool.getDebugState().hasTimer).toBe(true);
    const countBeforeDispose = spawned.length;
    pool.dispose();
    expect(pool.getDebugState().hasTimer).toBe(false);
    expect(pool.getDebugState().pendingQueue).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
    expect(spawned).toHaveLength(countBeforeDispose);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  KV_SNAPSHOT_KEY,
  SWR_FAST_BUDGET_MS,
  SWR_MAX_STALE_MS,
  normalizeUsageScopeKey,
  wrapGetUsageWithFastCache,
  type GetUsageInput,
  type GetUsageSnapshot,
} from "./usage-fast-cache";
import { createUsageFastCacheProxy } from "./server";

const pluginDir = path.dirname(new URL(import.meta.url).pathname);

function makeProvider(providerId: string, usedPercent = 25, suffix = "1") {
  return {
    id: `${providerId}:${suffix}`,
    providerId,
    accountLabel: null,
    displayName: providerId,
    logoUrl: null,
    icon: null,
    strings: { iconTint: null },
    signInHint: "Sign in",
    expiredHint: "Expired",
    usage: {
      status: "ok",
      accountEmail: null,
      planLabel: "Pro",
      install: null,
      windows: [{ label: "Weekly limit", usedPercent, resetsAt: null, cost: null }],
    },
    warning: null,
    accountKey: null,
    observedAt: 1_700_000_000_000,
  };
}

function makeMachine(
  id: string,
  providers: ReturnType<typeof makeProvider>[] = [],
  server = false,
) {
  return {
    id,
    displayName: id,
    status: "connected",
    providers,
    error: null,
    server,
    updatedAtMs: 1_700_000_000_000,
  };
}

function makeSnapshot(
  machines: ReturnType<typeof makeMachine>[],
): GetUsageSnapshot {
  return { machines };
}

function makeInput(overrides: Partial<GetUsageInput> = {}): GetUsageInput {
  return {
    force: false,
    machineIds: null,
    providerId: null,
    maxAgeMs: 120_000,
    ...overrides,
  };
}

function createMemoryKv(initial?: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initial ?? {}));
  const get = vi.fn(async <T>(key: string): Promise<T | undefined> => {
    return store.get(key) as T | undefined;
  });
  const set = vi.fn(async (key: string, value: unknown): Promise<void> => {
    store.set(key, value);
  });
  return { store, get, set };
}

function createMockLog() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PLUG-668 server SWR + Single-Flight + KV fast cache", () => {
  it("AC-1: createUsageFastCacheProxy wraps getUsage on bb.rpc.register without touching other handlers or server.ts wiring", async () => {
    const kv = createMemoryKv();
    const log = createMockLog();
    const registered: Array<{ contract: unknown; handlers: Record<string, (...args: any[]) => any> }> = [];

    const rawBb = {
      storage: { kv },
      log,
      rpc: {
        register: vi.fn((contract: unknown, handlers: Record<string, (...args: any[]) => any>) => {
          registered.push({ contract, handlers });
        }),
      },
      otherFlag: 42,
    } as unknown as BbPluginApi;

    const proxied = createUsageFastCacheProxy(rawBb);
    expect((proxied as any).otherFlag).toBe(42);

    const baseGetUsage = vi.fn(async () =>
      makeSnapshot([makeMachine("m1", [makeProvider("codex")], true)]),
    );
    const otherHandler = vi.fn(async () => ({ ok: true }));

    proxied.rpc.register({} as any, { getUsage: baseGetUsage, other: otherHandler } as any);
    proxied.rpc.register({} as any, { ping: otherHandler } as any);

    expect(registered).toHaveLength(2);
    expect(registered[0]!.handlers.getUsage).not.toBe(baseGetUsage);
    expect(registered[0]!.handlers.other).toBe(otherHandler);
    expect(registered[1]!.handlers.ping).toBe(otherHandler);

    const snap = await registered[0]!.handlers.getUsage(makeInput());
    expect(snap.machines).toHaveLength(1);
    expect(baseGetUsage).toHaveBeenCalledTimes(1);
    expect(kv.set).toHaveBeenCalledWith(
      KV_SNAPSHOT_KEY,
      expect.objectContaining({ snapshot: snap }),
    );

    const serverSrc = fs.readFileSync(path.join(pluginDir, "server.ts"), "utf8");
    expect(serverSrc).toContain("providerUsagePlugin(createUsageFastCacheProxy(bb))");
    expect(serverSrc).toContain("registerCreditRetry(bb)");
    expect(serverSrc).toContain("registerClaudeKey(bb)");
  });

  it("AC-2: deduplicates parallel force:false requests with identical normalized scopeKey and clears inFlight in finally", async () => {
    expect(normalizeUsageScopeKey({ machineIds: null, providerId: null })).toBe("*|*");
    expect(normalizeUsageScopeKey({ machineIds: ["b", "a"], providerId: "codex" })).toBe(
      "a,b|codex",
    );
    expect(normalizeUsageScopeKey({ machineIds: ["a", "b", "a"], providerId: "codex" })).toBe(
      "a,b|codex",
    );

    const d1 = deferred<GetUsageSnapshot>();
    const snap1 = makeSnapshot([
      makeMachine("a", [makeProvider("codex", 10)], true),
      makeMachine("b", [makeProvider("codex", 20)]),
    ]);
    const snap2 = makeSnapshot([
      makeMachine("a", [makeProvider("codex", 35)], true),
      makeMachine("b", [makeProvider("codex", 45)]),
    ]);

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockImplementationOnce(() => d1.promise)
      .mockResolvedValueOnce(snap2);

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage);

    const p1 = wrapped(makeInput({ machineIds: ["b", "a"], providerId: "codex" }));
    const p2 = wrapped(makeInput({ machineIds: ["a", "b"], providerId: "codex" }));
    const p3 = wrapped(makeInput({ machineIds: ["b", "a", "b"], providerId: "codex" }));

    expect(baseGetUsage).toHaveBeenCalledTimes(1);
    d1.resolve(snap1);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(snap1);
    expect(r2).toEqual(snap1);
    expect(r3).toEqual(snap1);

    // Subsequent call after settlement starts a fresh live request (inFlight cleared).
    const r4 = await wrapped(makeInput({ machineIds: ["a", "b"], providerId: "codex" }));
    expect(baseGetUsage).toHaveBeenCalledTimes(2);
    expect(r4).toEqual(snap2);
  });

  it("AC-3: returns fresh snapshot within SWR budget (<= 2500ms), clears budget timer, and updates cache + KV", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const kv = createMemoryKv();
    const log = createMockLog();

    const snap1 = makeSnapshot([makeMachine("m1", [makeProvider("codex", 15)], true)]);
    const snap2 = makeSnapshot([makeMachine("m1", [makeProvider("codex", 42)], true)]);

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockResolvedValueOnce(snap1)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(snap2), 500);
          }),
      );

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    // Warm cache
    expect(await wrapped(makeInput())).toEqual(snap1);
    expect(kv.set).toHaveBeenCalledTimes(1);

    clock += 10_000;
    const pending = wrapped(makeInput());
    await vi.advanceTimersByTimeAsync(500);
    const fresh = await pending;

    expect(fresh).toEqual(snap2);
    expect(vi.getTimerCount()).toBe(0);
    expect(kv.set).toHaveBeenCalledTimes(2);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("AC-4: returns cached fallback on SWR budget timeout (> 2500ms), logs warn, and finishes background refresh without UnhandledPromiseRejection", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const kv = createMemoryKv();
    const log = createMockLog();

    const snap1 = makeSnapshot([makeMachine("m1", [makeProvider("codex", 10)], true)]);
    const snap2 = makeSnapshot([makeMachine("m1", [makeProvider("codex", 65)], true)]);

    const slowSuccess = deferred<GetUsageSnapshot>();
    const slowFailure = deferred<GetUsageSnapshot>();

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockResolvedValueOnce(snap1)
      .mockImplementationOnce(() => slowSuccess.promise)
      .mockImplementationOnce(() => slowFailure.promise);

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    expect(await wrapped(makeInput())).toEqual(snap1);

    // 1. Slow live refresh exceeds 2500ms budget -> returns cached snap1, later updates cache to snap2
    clock += 5_000;
    const req2 = wrapped(makeInput());
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await req2).toEqual(snap1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Background completion updates cache + KV
    clock += 4_000;
    slowSuccess.resolve(snap2);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(kv.set).toHaveBeenCalledTimes(2);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snap2);

    // 2. Next slow request times out and then REJECTS in background -> serves snap2, no unhandled rejection
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      clock += 5_000;
      const req3 = wrapped(makeInput());
      await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
      expect(await req3).toEqual(snap2);

      slowFailure.reject(new Error("upstream socket reset"));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
      expect(log.warn.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("AC-5: returns fallback with warn on baseGetUsage error when fresh cache exists, and throws on cold start or expired cache (> 30 min)", async () => {
    let clock = 1_700_000_000_000;
    const log = createMockLog();
    const snap1 = makeSnapshot([makeMachine("m1", [makeProvider("claude-code", 30)], true)]);

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockRejectedValueOnce(new Error("cold failure"))
      .mockResolvedValueOnce(snap1)
      .mockRejectedValueOnce(new Error("transient failure"))
      .mockRejectedValueOnce(new Error("expired cache failure"));

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      log,
      now: () => clock,
    });

    // Cold start error propagates
    await expect(wrapped(makeInput())).rejects.toThrow("cold failure");

    // Populate cache
    expect(await wrapped(makeInput())).toEqual(snap1);

    // Within 30 min -> fallback served with warn
    clock += SWR_MAX_STALE_MS - 1_000;
    expect(await wrapped(makeInput())).toEqual(snap1);
    expect(log.warn).toHaveBeenCalledTimes(1);

    // Past 30 min -> cache expired, error propagates
    clock += 2_000;
    await expect(wrapped(makeInput())).rejects.toThrow("expired cache failure");
  });

  it("AC-6: lazily loads and validates KV usage-snapshot:v1 once across concurrent reads, and fails open on corrupt/invalid/expired/throwing KV", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const validSnap = makeSnapshot([
      makeMachine("m1", [makeProvider("codex", 12)], true),
      makeMachine("m2", [makeProvider("claude-code", 40)]),
    ]);

    // 1. Cold restart reads valid KV once (deduped across parallel scopes) and serves fallback on slow live call
    const kv = createMemoryKv({
      [KV_SNAPSHOT_KEY]: { savedAtMs: clock - 60_000, snapshot: validSnap },
    });
    const log = createMockLog();
    const slowA = deferred<GetUsageSnapshot>();
    const slowB = deferred<GetUsageSnapshot>();
    const baseSlow = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockImplementationOnce(() => slowA.promise)
      .mockImplementationOnce(() => slowB.promise);

    const wrappedValid = wrapGetUsageWithFastCache(baseSlow, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    const pA = wrappedValid(makeInput({ machineIds: ["m1"], providerId: "codex" }));
    const pB = wrappedValid(makeInput({ machineIds: ["m2"], providerId: "claude-code" }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);

    expect(await pA).toEqual(validSnap);
    expect(await pB).toEqual(validSnap);
    expect(kv.get).toHaveBeenCalledTimes(1);

    // Resolve background promises cleanly
    slowA.resolve(validSnap);
    slowB.resolve(validSnap);
    await Promise.resolve();

    // 2. Corrupt / schema-invalid / expired / throwing KV all fail-open without crashing RPC
    const liveSnap = makeSnapshot([makeMachine("m1", [makeProvider("codex", 5)], true)]);

    for (const badPayload of [
      "not-an-object-corrupt-json",
      { savedAtMs: "bad", snapshot: validSnap },
      { savedAtMs: clock - 1_000, snapshot: { machines: [{ invalid: true }] } },
      { savedAtMs: clock - SWR_MAX_STALE_MS - 1_000, snapshot: validSnap },
      { savedAtMs: clock - 1_000, snapshot: { machines: [] } },
    ]) {
      const badKv = createMemoryKv({ [KV_SNAPSHOT_KEY]: badPayload });
      const badLog = createMockLog();
      const base = vi.fn(async () => liveSnap);
      const wrapped = wrapGetUsageWithFastCache(base, {
        storageKv: badKv,
        log: badLog,
        now: () => clock,
      });
      expect(await wrapped(makeInput())).toEqual(liveSnap);
      expect(base).toHaveBeenCalledTimes(1);
    }

    // Throwing KV get & set fail-open with log.warn
    const throwingKv = {
      get: vi.fn(async () => {
        throw new Error("kv read failed");
      }),
      set: vi.fn(async () => {
        throw new Error("kv write failed");
      }),
    };
    const errLog = createMockLog();
    const wrappedErr = wrapGetUsageWithFastCache(async () => liveSnap, {
      storageKv: throwingKv,
      log: errLog,
      now: () => clock,
    });
    expect(await wrappedErr(makeInput())).toEqual(liveSnap);
    await Promise.resolve();
    expect(errLog.warn.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("AC-7: checks narrow scope coverage before using fullCached, preserves all machines/tabs, and never overwrites fullSnapshot/KV with partial or empty responses", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const kv = createMemoryKv();
    const log = createMockLog();

    const fullSnap = makeSnapshot([
      makeMachine("m1", [makeProvider("codex", 10), makeProvider("claude-code", 20)], true),
      makeMachine("m2", [makeProvider("codex", 30)]),
    ]);
    const narrowDevinSnap = makeSnapshot([
      makeMachine("m1", [makeProvider("codex", 10), makeProvider("acp-devin", 50)], true),
      makeMachine("m2", [makeProvider("codex", 30)]),
    ]);
    const newMachineSnap = makeSnapshot([
      makeMachine("m1", [makeProvider("codex", 10)], true),
      makeMachine("m2", [makeProvider("codex", 30)]),
      makeMachine("m3", [makeProvider("codex", 70)]),
    ]);

    const slowCovered = deferred<GetUsageSnapshot>();
    const slowMissingProvider = deferred<GetUsageSnapshot>();
    const slowMissingMachine = deferred<GetUsageSnapshot>();

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockResolvedValueOnce(fullSnap) // 1. warm full snapshot
      .mockImplementationOnce(() => slowCovered.promise) // 2. covered narrow scope -> returns fullSnap intact
      .mockImplementationOnce(() => slowMissingProvider.promise) // 3. provider missing in m2 -> MUST wait live
      .mockImplementationOnce(() => slowMissingMachine.promise) // 4. machine m3 missing -> MUST wait live
      .mockResolvedValueOnce(makeSnapshot([])); // 5. empty snapshot must NOT overwrite cache or KV

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    // 1. Warm full snapshot
    expect(await wrapped(makeInput())).toEqual(fullSnap);
    expect(kv.set).toHaveBeenCalledTimes(1);

    // 2. Covered narrow scope: m1 has claude-code -> serves fullSnap intact (preserving m2 and codex!)
    const pCovered = wrapped(makeInput({ machineIds: ["m1"], providerId: "claude-code" }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    const coveredRes = await pCovered;
    expect(coveredRes).toEqual(fullSnap);
    expect(coveredRes.machines.map((m) => m.id)).toEqual(["m1", "m2"]);
    slowCovered.resolve(fullSnap);
    await Promise.resolve();

    // 3. Uncovered provider: m2 does NOT have claude-code -> must NOT return fullSnap at 2500ms, waits for live!
    let providerSettled = false;
    const pMissingProv = wrapped(
      makeInput({ machineIds: ["m2"], providerId: "claude-code" }),
    ).then((r) => {
      providerSettled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS + 1_000);
    expect(providerSettled).toBe(false);
    slowMissingProvider.resolve(narrowDevinSnap);
    expect(await pMissingProv).toEqual(narrowDevinSnap);
    // Partial response must NOT overwrite fullSnapshot or KV!
    expect(kv.set).toHaveBeenCalledTimes(1);

    // 4. Uncovered machine: m3 not in fullSnap -> must wait live
    let machineSettled = false;
    const pMissingMach = wrapped(makeInput({ machineIds: ["m3"], providerId: null })).then((r) => {
      machineSettled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS + 1_000);
    expect(machineSettled).toBe(false);
    slowMissingMachine.resolve(newMachineSnap);
    expect(await pMissingMach).toEqual(newMachineSnap);
    expect(kv.set).toHaveBeenCalledTimes(1);

    // 5. Empty full response does NOT overwrite KV or fullSnapshot
    expect(await wrapped(makeInput())).toEqual({ machines: [] });
    expect(kv.set).toHaveBeenCalledTimes(1);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(fullSnap);
  });

  it("AC-8: force:true waits past 2500ms without fallback, propagates errors, does not share force:false inFlight, and updates cache/KV on success", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const kv = createMemoryKv();
    const log = createMockLog();

    const snap1 = makeSnapshot([makeMachine("m1", [makeProvider("codex", 10)], true)]);
    const snapForced = makeSnapshot([makeMachine("m1", [makeProvider("codex", 88)], true)]);

    const slowNormal = deferred<GetUsageSnapshot>();
    const slowForced = deferred<GetUsageSnapshot>();

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockResolvedValueOnce(snap1)
      .mockImplementationOnce(() => slowNormal.promise)
      .mockImplementationOnce(() => slowForced.promise)
      .mockRejectedValueOnce(new Error("forced error"));

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    // Warm cache
    expect(await wrapped(makeInput())).toEqual(snap1);

    // Start slow force:false AND parallel force:true
    const pNormal = wrapped(makeInput({ force: false }));
    let forcedDone = false;
    const pForced = wrapped(makeInput({ force: true })).then((res) => {
      forcedDone = true;
      return res;
    });

    // Both called baseGetUsage separately (not sharing inFlight)
    expect(baseGetUsage).toHaveBeenCalledTimes(3);

    // After 2500ms: force:false returns fallback snap1, force:true STILL waits for live response
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS + 1_000);
    expect(await pNormal).toEqual(snap1);
    expect(forcedDone).toBe(false);

    // Resolving force:true returns snapForced and updates KV
    clock += 5_000;
    slowForced.resolve(snapForced);
    expect(await pForced).toEqual(snapForced);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snapForced);

    // Cleanup slowNormal
    slowNormal.resolve(snap1);
    await Promise.resolve();

    // force:true error is NEVER replaced with stale cache
    await expect(wrapped(makeInput({ force: true }))).rejects.toThrow("forced error");
  });

  it("AC-8b: stale background force:false completing after newer force:true never overwrites scopeCache, fullSnapshot, or KV", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const kv = createMemoryKv();
    const log = createMockLog();

    const snapInitial = makeSnapshot([makeMachine("m1", [makeProvider("codex", 10)], true)]);
    const snapNormal = makeSnapshot([makeMachine("m1", [makeProvider("codex", 25)], true)]);
    const snapForced = makeSnapshot([makeMachine("m1", [makeProvider("codex", 91)], true)]);

    const slowNormal = deferred<GetUsageSnapshot>();
    const fastForced = deferred<GetUsageSnapshot>();
    const laterSlowFull = deferred<GetUsageSnapshot>();
    const laterSlowScoped = deferred<GetUsageSnapshot>();

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockResolvedValueOnce(snapInitial)
      .mockImplementationOnce(() => slowNormal.promise)
      .mockImplementationOnce(() => fastForced.promise)
      .mockImplementationOnce(() => laterSlowFull.promise)
      .mockImplementationOnce(() => laterSlowScoped.promise);

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    // Warm cache with snapInitial
    expect(await wrapped(makeInput())).toEqual(snapInitial);
    expect(kv.set).toHaveBeenCalledTimes(1);

    // t0: slow force:false starts and exceeds SWR budget -> returns snapInitial while staying in flight
    clock += 1_000;
    const pSlowNormal = wrapped(makeInput({ force: false }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pSlowNormal).toEqual(snapInitial);

    // t1 -> t2: newer force:true starts and completes with snapForced
    clock += 5_000;
    const pForced = wrapped(makeInput({ force: true }));
    fastForced.resolve(snapForced);
    expect(await pForced).toEqual(snapForced);
    expect(kv.set).toHaveBeenCalledTimes(2);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snapForced);

    // t3 > t2: older slowNormal finally resolves with stale snapNormal -> MUST NOT overwrite cache or KV
    clock += 5_000;
    slowNormal.resolve(snapNormal);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(kv.set).toHaveBeenCalledTimes(2);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snapForced);

    // Subsequent slow full request hits scopeCache["*|*"] and MUST receive snapForced (not snapNormal)
    clock += 1_000;
    const pAfterFull = wrapped(makeInput({ force: false }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pAfterFull).toEqual(snapForced);

    // Subsequent slow scoped request hits fullSnapshot and MUST also receive snapForced (not snapNormal)
    const pAfterScoped = wrapped(makeInput({ force: false, machineIds: ["m1"], providerId: "codex" }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pAfterScoped).toEqual(snapForced);

    // Clean up pending background promises
    laterSlowFull.resolve(snapForced);
    laterSlowScoped.resolve(snapForced);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });

  it("AC-8c: two parallel force:true requests preserve the later-started snapshot in scopeCache, fullSnapshot, and KV when the earlier one finishes last", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const kv = createMemoryKv();
    const log = createMockLog();

    const snapOlderFull = makeSnapshot([makeMachine("m1", [makeProvider("codex", 18)], true)]);
    const snapNewerFull = makeSnapshot([makeMachine("m1", [makeProvider("codex", 77)], true)]);
    const snapOlderScoped = makeSnapshot([makeMachine("m1", [makeProvider("claude-code", 22)], true)]);
    const snapNewerScoped = makeSnapshot([makeMachine("m1", [makeProvider("claude-code", 84)], true)]);

    const forcedFull1 = deferred<GetUsageSnapshot>();
    const forcedFull2 = deferred<GetUsageSnapshot>();
    const probeFull = deferred<GetUsageSnapshot>();
    const forcedScoped1 = deferred<GetUsageSnapshot>();
    const forcedScoped2 = deferred<GetUsageSnapshot>();
    const probeScoped = deferred<GetUsageSnapshot>();

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockImplementationOnce(() => forcedFull1.promise)
      .mockImplementationOnce(() => forcedFull2.promise)
      .mockImplementationOnce(() => probeFull.promise)
      .mockImplementationOnce(() => forcedScoped1.promise)
      .mockImplementationOnce(() => forcedScoped2.promise)
      .mockImplementationOnce(() => probeScoped.promise);

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv: kv,
      log,
      now: () => clock,
    });

    // 1. Two parallel full-scope force:true calls; #2 starts after #1 and finishes first
    const pFull1 = wrapped(makeInput({ force: true }));
    clock += 1_000;
    const pFull2 = wrapped(makeInput({ force: true }));

    clock += 1_000;
    forcedFull2.resolve(snapNewerFull);
    expect(await pFull2).toEqual(snapNewerFull);
    expect(kv.set).toHaveBeenCalledTimes(1);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snapNewerFull);

    // #1 finishes later with stale data -> must NOT overwrite memory or KV
    clock += 5_000;
    forcedFull1.resolve(snapOlderFull);
    expect(await pFull1).toEqual(snapOlderFull);

    expect(kv.set).toHaveBeenCalledTimes(1);
    expect((kv.store.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snapNewerFull);

    const pProbeFull = wrapped(makeInput({ force: false }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pProbeFull).toEqual(snapNewerFull);

    // 2. Two parallel narrow-scope force:true calls; #2 wins in scopeCache even though #1 finishes last
    const narrowInput = makeInput({ force: true, machineIds: ["m1"], providerId: "claude-code" });
    const pScoped1 = wrapped(narrowInput);
    clock += 1_000;
    const pScoped2 = wrapped(narrowInput);

    clock += 1_000;
    forcedScoped2.resolve(snapNewerScoped);
    expect(await pScoped2).toEqual(snapNewerScoped);

    clock += 5_000;
    forcedScoped1.resolve(snapOlderScoped);
    expect(await pScoped1).toEqual(snapOlderScoped);

    const pProbeScoped = wrapped(
      makeInput({ force: false, machineIds: ["m1"], providerId: "claude-code" }),
    );
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pProbeScoped).toEqual(snapNewerScoped);
    // Narrow requests also did not touch KV
    expect(kv.set).toHaveBeenCalledTimes(1);

    probeFull.resolve(snapNewerFull);
    probeScoped.resolve(snapNewerScoped);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });

  it("AC-8d: slow KV hydration (seq=0) never overwrites a live snapshot (seq>=1) completed while KV read was pending", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const log = createMockLog();

    const snapKv = makeSnapshot([makeMachine("m1", [makeProvider("codex", 15)], true)]);
    const snapLive = makeSnapshot([makeMachine("m1", [makeProvider("codex", 95)], true)]);

    const kvRead = deferred<unknown>();
    const kvStore = new Map<string, unknown>();
    const storageKv = {
      get: vi.fn(async () => kvRead.promise),
      set: vi.fn(async (key: string, value: unknown) => {
        kvStore.set(key, value);
      }),
    };

    const slowFirst = deferred<GetUsageSnapshot>();
    const probeAfter = deferred<GetUsageSnapshot>();

    const baseGetUsage = vi
      .fn<Parameters<typeof wrapGetUsageWithFastCache>[0]>()
      .mockImplementationOnce(() => slowFirst.promise)
      .mockResolvedValueOnce(snapLive)
      .mockImplementationOnce(() => probeAfter.promise);

    const wrapped = wrapGetUsageWithFastCache(baseGetUsage, {
      storageKv,
      log,
      now: () => clock,
    });

    // Starts a cold force:false that awaits storageKv.get()
    const pCold = wrapped(makeInput({ force: false }));
    await Promise.resolve();

    // While KV read is pending, a live force:true finishes with snapLive (seq >= 1)
    expect(await wrapped(makeInput({ force: true }))).toEqual(snapLive);
    expect((kvStore.get(KV_SNAPSHOT_KEY) as any).snapshot).toEqual(snapLive);

    // KV read now resolves with older snapshot (even with a slightly future savedAtMs)
    kvRead.resolve({ savedAtMs: clock + 500, snapshot: snapKv });
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pCold).toEqual(snapLive);

    // Next slow request MUST still get snapLive, never snapKv
    const pProbe = wrapped(makeInput({ force: false }));
    await vi.advanceTimersByTimeAsync(SWR_FAST_BUDGET_MS);
    expect(await pProbe).toEqual(snapLive);

    slowFirst.resolve(snapKv);
    probeAfter.resolve(snapLive);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
});

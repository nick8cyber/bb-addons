import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  blockedWindowResetAtMs,
  creditRetryAt,
  DELAYS_MINUTES,
  isWorkspaceCreditFailure,
  queueBlocksRetry,
  registerCreditRetry,
} from "./credit-retry";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const failure = (overrides: Partial<ReturnType<typeof makeTurnFailedEvent>> = {}) => makeTurnFailedEvent({
  threadId:"thread-credit",requestId:"creq-captured",turnId:"turn-credit",attemptNumber:1,inputAccepted:true,
  errorInfo:{category:"rate-limit",providerCode:"usageLimitExceeded",httpStatusCode:null},
  rateLimits:{providerId:"codex",status:"blocked",kind:"credits",windows:[],
    reachedReason:"workspace_member_credits_depleted",overageStatus:null,overageReason:null},
  ...overrides,
});
function setup(opts: {
  getSettings?: ReturnType<typeof vi.fn>;
  envGet?: ReturnType<typeof vi.fn>;
} = {}) {
  const get = vi.fn(async () => makeThreadResponse({id:"thread-credit",providerId:"codex",status:"error"}));
  const list = vi.fn(async () => [] as ReturnType<typeof makeQueueEntry>[]);
  const retry = vi.fn(async (_input: unknown) => ({}));
  const discover = vi.fn(async () => [] as {pluginId:string}[]);
  const callRpc = vi.fn(async () => ({kind:"not-routed"} as Record<string,unknown>));
  const getSettings = opts.getSettings ?? vi.fn(async () => ({
    ok: true as const,
    schema: {},
    values: { maximumWait: "No limit" },
  }));
  const envGet = opts.envGet ?? vi.fn(async ({ environmentId }: { environmentId: string }) => ({
    id: environmentId,
    hostId: "host-default",
  }));
  const host = createFakePluginHost({pluginId:"usage-pro",sdk:{
    threads:{get,queue:{list},retry},
    plugins:{experimental_discoverRpc:discover,callRpc,getSettings},
    environments:{get:envGet},
  }});
  registerCreditRetry(host.bb);
  return {...host,get,list,retry,discover,callRpc,getSettings,envGet};
}

describe("retry alongside a later scheduled draft", () => {
  const future = (overrides: Parameters<typeof makeQueueEntry>[0] = {}) => makeQueueEntry({
    id: "future-user", payload: {kind: "inline"}, state: "scheduled",
    waitingOn: {kind: "time"}, sendAt: Date.now() + 86_400_000, groupWithNext: false, ...overrides,
  });
  it("allows multiple later drafts without mutating them", () => {
    const rows = [future(),future({id:"another",sendAt:20_000_000})];
    const before = JSON.stringify(rows);
    expect(queueBlocksRetry(rows,1_900_000)).toBe(false);
    expect(JSON.stringify(rows)).toBe(before);
  });
  it.each([
    ["due first", {sendAt:1_899_999}],
    ["same time", {sendAt:1_900_000}],
    ["missing clock", {sendAt:null}],
    ["invalid clock", {sendAt:Number.NaN}],
    ["grouped", {groupWithNext:true}],
    ["claimed", {state:"claimed" as const}],
    ["failed", {state:"failed_exhausted" as const}],
    ["retrying failure", {state:"failed_retrying" as const}],
    ["ready", {state:"queued" as const}],
    ["waiting for interaction", {state:"waiting" as const,waitingOn:{kind:"interaction" as const}}],
    ["other retry", {payload:{kind:"retry" as const,retryOfTurnRequestId:"other",attempt:2,reason:"retry"}}],
  ])("blocks %s", (_name,overrides) => {
    expect(queueBlocksRetry([future(overrides)],1_900_000)).toBe(true);
  });
  it("allows waiting on plugin under BB 0.52.1", () => {
    expect(queueBlocksRetry([future({state:"waiting",waitingOn:{kind:"plugin",pluginId:"owner",reason:"hold"}})],1_900_000)).toBe(false);
  });
  it("emits turn.failed -> durable SDK retry, preserves later draft, deduplicates after reload", async () => {
    vi.spyOn(Date,"now").mockReturnValue(1_000_000); vi.spyOn(Math,"random").mockReturnValue(0);
    const h=setup(),later=future(),before=JSON.stringify(later);
    const queue=[later]; h.list.mockImplementation(async()=>queue);
    h.retry.mockImplementation(async input=>{
      const r=input as {sendAt:number;reason:string;turnRequestId:string};
      queue.push(makeQueueEntry({id:"native-retry",state:"scheduled",sendAt:r.sendAt,waitingOn:{kind:"time"},
        payload:{kind:"retry",retryOfTurnRequestId:r.turnRequestId,attempt:2,reason:r.reason}}));
      return {};
    });
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({turnRequestId:"creq-captured",sendAt:1_900_000}));
    expect(queue).toHaveLength(2); expect(JSON.stringify(queue[0])).toBe(before);
    expect(queue[1]!.sendAt).toBeLessThan(queue[0]!.sendAt!);
    await h.harness.lifecycle.reload(async bb=>registerCreditRetry(bb));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(queue).toHaveLength(2); expect(h.retry).toHaveBeenCalledTimes(1);
    await h.harness.lifecycle.dispose();
  });
  it("blocks a mixed queue if even one ordinary message takes precedence", async () => {
    const h=setup(); h.list.mockResolvedValue([future(),makeQueueEntry({state:"queued",waitingOn:null})]);
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();
    expect(await h.harness.behavior.callRpc("creditRetry.status",{threadId:"thread-credit"}))
      .toMatchObject({last:{outcome:"declined",reason:"queue-takes-precedence"}});
    expect(JSON.stringify(h.harness.logEntries)).toContain("queue-takes-precedence");
    await h.harness.lifecycle.dispose();
  });
  it("rechecks queue before scheduling after a ready message appears", async () => {
    const h=setup(); h.list.mockResolvedValueOnce([future()]).mockResolvedValueOnce([makeQueueEntry({state:"queued",waitingOn:null})]);
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled(); expect(h.list).toHaveBeenCalledTimes(2);
    await h.harness.lifecycle.dispose();
  });
  it("rechecks thread before scheduling after manual stop", async () => {
    const h=setup(); h.get.mockResolvedValueOnce(makeThreadResponse({providerId:"codex",status:"error"}))
      .mockResolvedValueOnce(makeThreadResponse({providerId:"codex",status:"idle"}));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();
    await h.harness.lifecycle.dispose();
  });
  it("does not report a committed retry as declined when diagnostics storage fails", async () => {
    const h=setup(); vi.spyOn(h.bb.storage.kv,"set").mockRejectedValue(new Error("disk unavailable"));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).toHaveBeenCalledTimes(1);
    const logs=JSON.stringify(h.harness.logEntries);
    expect(logs).toContain("queued but diagnostic");
    expect(logs).not.toContain("could not be queued");
    await h.harness.lifecycle.dispose();
  });
  it("does not overwrite deduplication history when its initial read fails", async () => {
    const h=setup();
    vi.spyOn(h.bb.storage.kv,"get").mockRejectedValue(new Error("read unavailable"));
    const set=vi.spyOn(h.bb.storage.kv,"set");
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
    await h.harness.lifecycle.dispose();
  });
});

describe("Codex credit retry", () => {
  it("recognizes the captured structured out-of-credits failure", () => {
    expect(isWorkspaceCreditFailure(failure())).toBe(true);
  });
  it.each([null, {...failure().rateLimits!,providerId:"claude-code"},
    {...failure().rateLimits!,kind:"subscription-window" as const},
    {...failure().rateLimits!,kind:"spend-control" as const},
    {...failure().rateLimits!,reachedReason:"workspace_credits_depleted"},
    {...failure().rateLimits!,status:"allowed" as const}])("does not extend policy to another limit", rateLimits => {
    expect(isWorkspaceCreditFailure(failure({rateLimits}))).toBe(false);
  });
  it("does not treat overload/auth as a credit failure", () => {
    for(const category of ["overloaded","unauthorized"] as const) {
      expect(isWorkspaceCreditFailure(failure({errorInfo:{category,providerCode:null,httpStatusCode:null}}))).toBe(false);
    }
  });
  it.each(DELAYS_MINUTES.map((delay,i)=>[i+1,delay]))("attempt%s delays %s minutes", (attempt,delay) => {
    expect(creditRetryAt(attempt!,1_000,0)).toBe(1_000+delay!*60_000);
    expect(creditRetryAt(attempt!,1_000,1)).toBe(1_000+delay!*60_000+30_000);
  });
  it.each([0,5,-1,1.5])("caps invalid/exhausted attempt%s", attempt => {
    expect(creditRetryAt(attempt,0,0)).toBeNull();
  });
  it("queues the captured failure BY REFERENCE with a durable sendAt", async () => {
    vi.spyOn(Date,"now").mockReturnValue(1_000_000);
    vi.spyOn(Math,"random").mockReturnValue(0);
    const h=setup();
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).toHaveBeenCalledExactlyOnceWith({
      threadId:"thread-credit",turnRequestId:"creq-captured",sendAt:1_900_000,
      reason:"Временный отказ Codex — автоматический повтор",
    });
    expect(await h.harness.behavior.callRpc("creditRetry.status",{threadId:"thread-credit"}))
      .toMatchObject({enabled:true,delaysMinutes:[15,30,60,120],last:{outcome:"scheduled",sendAt:1_900_000}});
    await h.harness.lifecycle.dispose();
  });
  it("deduplicates concurrent, later and reload deliveries, even after queue cancellation", async () => {
    const h=setup(),event=failure();
    await Promise.all([h.harness.behavior.emitThreadEvent("turn.failed",event),h.harness.behavior.emitThreadEvent("turn.failed",event)]);
    await h.harness.behavior.emitThreadEvent("turn.failed",event);
    await h.harness.lifecycle.reload(async bb=>registerCreditRetry(bb));
    await h.harness.behavior.emitThreadEvent("turn.failed",event); // queue empty: user cancellation does not resurrect it
    expect(h.retry).toHaveBeenCalledTimes(1);
    await h.harness.lifecycle.dispose();
  });
  it("allows four retries in a chain and stops on attempt5", async () => {
    const h=setup();
    for(let i=1;i<=5;i++) await h.harness.behavior.emitThreadEvent("turn.failed",failure({attemptNumber:i,requestId:"request-"+i}));
    expect(h.retry).toHaveBeenCalledTimes(4);
    expect(await h.harness.behavior.callRpc("creditRetry.status",{threadId:"thread-credit"}))
      .toMatchObject({last:{outcome:"declined",reason:"attempts-exhausted"}});
    await h.harness.lifecycle.dispose();
  });
  it.each(["active","idle","stopping","pending"] as const)("skips a thread already%s", async status => {
    const h=setup();
    h.get.mockResolvedValue(makeThreadResponse({providerId:"codex",status}));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();await h.harness.lifecycle.dispose();
  });
  it.each([{archivedAt:100},{deletedAt:100},{providerId:"claude-code"}])("skips archived/deleted/provider-changed", async extra => {
    const h=setup();h.get.mockResolvedValue(makeThreadResponse({providerId:"codex",status:"error",...extra}));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();await h.harness.lifecycle.dispose();
  });
  it("does not append a retry behind a user message or another retry", async () => {
    const h=setup();h.list.mockResolvedValue([makeQueueEntry({state:"queued",waitingOn:null})]);
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();await h.harness.lifecycle.dispose();
  });
  it.each([{kind:"ready"},{kind:"blocked",retryAt:10},{kind:"unavailable",reason:"authentication"}])("does not override a routed pool", async availability => {
    const h=setup();h.discover.mockResolvedValue([{pluginId:"account-pool"}]);h.callRpc.mockResolvedValue(availability);
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();await h.harness.lifecycle.dispose();
  });
  it("fails closed on unavailable or malformed RPC source", async () => {
    const h=setup();h.discover.mockResolvedValue([{pluginId:"pool"}]);h.callRpc.mockRejectedValue(new Error("Unavailable"));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).not.toHaveBeenCalled();await h.harness.lifecycle.dispose();
  });
  it("uses fallback only when every availability source says not-routed", async () => {
    const h=setup();h.discover.mockResolvedValue([{pluginId:"pool"}]);
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(h.retry).toHaveBeenCalledTimes(1);await h.harness.lifecycle.dispose();
  });
  it("logs a core race rejection and never claims a scheduled retry", async () => {
    const h=setup();h.retry.mockRejectedValue(new Error("no_failed_turn"));
    await h.harness.behavior.emitThreadEvent("turn.failed",failure());
    expect(await h.harness.behavior.callRpc("creditRetry.status",{threadId:"thread-credit"})).toMatchObject({last:{outcome:"declined",reason:"scheduling-error"}});
    expect(h.harness.logEntries.some(e=>e.level==="warn")).toBe(true);await h.harness.lifecycle.dispose();
  });
  it("does not replay old failures at startup or emit work after dispose", async () => {
    const h=setup();expect(h.retry).not.toHaveBeenCalled();await h.harness.lifecycle.dispose();
    expect(h.retry).not.toHaveBeenCalled();
  });
});

const makeWindow = (
  status: "allowed" | "blocked" | "unknown" | "warning",
  resetsAtMs: number | null,
  label: string | null = "5h",
) => ({ label, providerKey: label, resetsAtMs, status });

const windowFailure = (
  resetsAtMs: number,
  reachedReason: string = "workspace_member_credits_depleted",
  overrides: Partial<ReturnType<typeof makeTurnFailedEvent>> = {},
) => failure({
  rateLimits: {
    providerId: "codex",
    status: "blocked",
    kind: "credits",
    windows: [makeWindow("blocked", resetsAtMs)],
    reachedReason,
    overageStatus: null,
    overageReason: null,
  },
  ...overrides,
});

describe("T1. Exact resetsAtMs and blockedWindowResetAtMs", () => {
  it("extracts max blocked resetsAtMs and ignores allowed/invalid windows", () => {
    expect(blockedWindowResetAtMs(null)).toBeNull();
    expect(blockedWindowResetAtMs(undefined)).toBeNull();
    expect(blockedWindowResetAtMs({ ...failure().rateLimits!, windows: [] })).toBeNull();
    expect(blockedWindowResetAtMs({
      ...failure().rateLimits!,
      windows: [
        makeWindow("blocked", 5_000_000, "5h"),
        makeWindow("blocked", 8_000_000, "7d"),
        makeWindow("allowed", 99_000_000, "other"),
      ],
    })).toBe(8_000_000);
    expect(blockedWindowResetAtMs({
      ...failure().rateLimits!,
      windows: [
        makeWindow("allowed", 3_000_000, "a"),
        makeWindow("warning", 7_000_000, "b"),
      ],
    })).toBe(7_000_000);
    expect(blockedWindowResetAtMs({
      ...failure().rateLimits!,
      windows: [
        makeWindow("blocked", null),
        makeWindow("blocked", Number.NaN),
        makeWindow("blocked", 0),
        makeWindow("blocked", -100),
        makeWindow("allowed", 9_000_000),
      ],
    })).toBeNull();
    expect(blockedWindowResetAtMs({
      ...failure().rateLimits!,
      windows: [
        makeWindow("allowed", null),
        makeWindow("allowed", Number.NaN),
        makeWindow("allowed", 0),
        makeWindow("allowed", -50),
      ],
    })).toBeNull();
  });

  it.each([
    ["workspace_member_credits_depleted", 0, 15_000],
    ["workspace_member_credits_depleted", 1, 45_000],
    ["workspace_credits_depleted", 0, 15_000],
    ["workspace_credits_depleted", 1, 45_000],
  ])("schedules %s with random=%s at resetsAtMs + %sms", async (reachedReason, random, offsetMs) => {
    const now = 10_000_000;
    const resetsAtMs = now + 3_600_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(random);
    const h = setup();
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs, reachedReason));
    expect(h.retry).toHaveBeenCalledExactlyOnceWith({
      threadId: "thread-credit",
      turnRequestId: "creq-captured",
      sendAt: resetsAtMs + offsetMs,
      reason: "Лимит окна Codex — автоповтор после сброса",
    });
    expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
      .toMatchObject({ last: { outcome: "scheduled", reason: "subscription-window-reset", sendAt: resetsAtMs + offsetMs } });
    await h.harness.lifecycle.dispose();
  });
});

describe("T2. Failures without future resetsAtMs", () => {
  it("rejects workspace_credits_depleted without valid resetsAtMs", async () => {
    const ev = failure({
      rateLimits: {
        ...failure().rateLimits!,
        reachedReason: "workspace_credits_depleted",
        windows: [makeWindow("blocked", null)],
      },
    });
    expect(isWorkspaceCreditFailure(ev)).toBe(false);
    const h = setup();
    await h.harness.behavior.emitThreadEvent("turn.failed", ev);
    expect(h.retry).not.toHaveBeenCalled();
    await h.harness.lifecycle.dispose();
  });

  it.each([0, 1])("uses [15, 30, 60, 120] min ladder for workspace_member_credits_depleted without windows (random=%s)", async random => {
    const now = 10_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(random);
    const h = setup();
    for (let i = 0; i < DELAYS_MINUTES.length; i++) {
      const attempt = i + 1;
      await h.harness.behavior.emitThreadEvent("turn.failed", failure({ attemptNumber: attempt, requestId: "req-" + attempt }));
      const expected = now + DELAYS_MINUTES[i]! * 60_000 + random * 30_000;
      expect(h.retry).toHaveBeenNthCalledWith(attempt, {
        threadId: "thread-credit",
        turnRequestId: "req-" + attempt,
        sendAt: expected,
        reason: "Временный отказ Codex — автоматический повтор",
      });
      expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
        .toMatchObject({ last: { outcome: "scheduled", reason: "workspace-member-credits", sendAt: expected } });
    }
    await h.harness.lifecycle.dispose();
  });

  it.each([0, -60_000])("falls back to ladder when resetsAtMs <= now (delta=%s)", async delta => {
    const now = 10_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const h = setup();
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + delta));
    expect(h.retry).toHaveBeenCalledExactlyOnceWith({
      threadId: "thread-credit",
      turnRequestId: "creq-captured",
      sendAt: now + 15 * 60_000,
      reason: "Временный отказ Codex — автоматический повтор",
    });
    expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
      .toMatchObject({ last: { outcome: "scheduled", reason: "workspace-member-credits" } });
    await h.harness.lifecycle.dispose();
  });

  it("declines attempt 5 as attempts-exhausted both with and without resetsAtMs, still recording closed window", async () => {
    const now = 10_000_000;
    const resetsAtMs = now + 3_600_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const h = setup();
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs, "workspace_credits_depleted", { attemptNumber: 5, requestId: "req-5-win" }));
    expect(h.retry).not.toHaveBeenCalled();
    expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
      .toMatchObject({ last: { outcome: "declined", reason: "attempts-exhausted" } });
    const dispatchHook = h.harness.inspection.registrations.hooks["message.dispatch"]!;
    const decision = await dispatchHook(makeMessageDispatchHookContext({
      requestedExecution: { providerId: "codex" },
    }));
    expect(decision.action).toBe("wait");

    await h.harness.behavior.emitThreadEvent("turn.failed", failure({ attemptNumber: 5, requestId: "req-5-no-win" }));
    expect(h.retry).not.toHaveBeenCalled();
    expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
      .toMatchObject({ last: { outcome: "declined", reason: "attempts-exhausted", requestId: "req-5-no-win" } });
    await h.harness.lifecycle.dispose();
  });
});

describe("T3. provider-retry maximumWait limit", () => {
  it.each([
    ["6 hours", 21_600_000],
    ["24 hours", 86_400_000],
  ])("enforces exact boundary for maximumWait = %s", async (setting, limitMs) => {
    const now = 10_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const getSettings = vi.fn(async () => ({ ok: true as const, schema: {}, values: { maximumWait: setting } }));
    const h = setup({ getSettings });

    // Exactly at limit -> allowed
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + limitMs, "workspace_credits_depleted", { requestId: "req-exact" }));
    expect(h.retry).toHaveBeenCalledTimes(1);

    // 1 ms beyond limit -> declined, but window still recorded
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + limitMs + 1, "workspace_credits_depleted", { requestId: "req-over" }));
    expect(h.retry).toHaveBeenCalledTimes(1);
    expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
      .toMatchObject({ last: { outcome: "declined", reason: "beyond-maximum-wait", requestId: "req-over" } });
    const dispatchHook = h.harness.inspection.registrations.hooks["message.dispatch"]!;
    const decision = await dispatchHook(makeMessageDispatchHookContext({
      requestedExecution: { providerId: "codex" },
    }));
    expect(decision.action).toBe("wait");
    await h.harness.lifecycle.dispose();
  });

  it("reads schema.maximumWait.default when values.maximumWait is absent", async () => {
    const now = 10_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const getSettings = vi.fn(async () => ({
      ok: true as const,
      schema: {
        maximumWait: { type: "select" as const, label: "Max wait", options: ["6 hours", "24 hours", "No limit"], default: "6 hours" },
      },
      values: {},
    }));
    const h = setup({ getSettings });
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + 21_600_001));
    expect(h.retry).not.toHaveBeenCalled();
    expect(await h.harness.behavior.callRpc("creditRetry.status", { threadId: "thread-credit" }))
      .toMatchObject({ last: { outcome: "declined", reason: "beyond-maximum-wait" } });
    await h.harness.lifecycle.dispose();
  });

  it("allows 7-day reset under 'No limit'", async () => {
    const now = 10_000_000;
    const sevenDays = 7 * 86_400_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const h = setup();
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + sevenDays));
    expect(h.retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sendAt: now + sevenDays + 15_000 }));
    await h.harness.lifecycle.dispose();
  });

  it("fails open when getSettings is missing, throws, or returns an unknown value", async () => {
    const now = 10_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);

    // Throwing getSettings
    const hThrow = setup({ getSettings: vi.fn(async () => { throw new Error("unavailable"); }) });
    await hThrow.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + 100_000_000));
    expect(hThrow.retry).toHaveBeenCalledTimes(1);
    await hThrow.harness.lifecycle.dispose();

    // Unknown value
    const hUnknown = setup({ getSettings: vi.fn(async () => ({ ok: true as const, schema: {}, values: { maximumWait: "3 days" } })) });
    await hUnknown.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + 100_000_000));
    expect(hUnknown.retry).toHaveBeenCalledTimes(1);
    await hUnknown.harness.lifecycle.dispose();

    // Missing getSettings method altogether
    const retry = vi.fn(async () => ({}));
    const host = createFakePluginHost({
      pluginId: "usage-pro",
      sdk: {
        threads: {
          get: vi.fn(async () => makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error" })),
          queue: { list: vi.fn(async () => []) },
          retry,
        },
        plugins: {
          experimental_discoverRpc: vi.fn(async () => []),
          callRpc: vi.fn(async () => ({ kind: "not-routed" })),
        },
      },
    });
    const pluginsWithoutGetSettings = new Proxy(host.bb.sdk.plugins, {
      get(target, prop, receiver) {
        if (prop === "getSettings") return undefined;
        return Reflect.get(target, prop, receiver);
      },
    });
    const sdkWithoutGetSettings = new Proxy(host.bb.sdk, {
      get(target, prop, receiver) {
        if (prop === "plugins") return pluginsWithoutGetSettings;
        return Reflect.get(target, prop, receiver);
      },
    });
    const bbNoGetSettings = {
      ...host.bb,
      sdk: sdkWithoutGetSettings,
    } as unknown as BbPluginApi;
    registerCreditRetry(bbNoGetSettings);
    await host.harness.behavior.emitThreadEvent("turn.failed", windowFailure(now + 100_000_000));
    expect(retry).toHaveBeenCalledTimes(1);
    await host.harness.lifecycle.dispose();
  });

  it("does not cap fallback ladder without resetsAtMs by maximumWait", async () => {
    const now = 10_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const getSettings = vi.fn(async () => ({ ok: true as const, schema: {}, values: { maximumWait: "6 hours" } }));
    const h = setup({ getSettings });
    await h.harness.behavior.emitThreadEvent("turn.failed", failure({ attemptNumber: 4 }));
    expect(h.retry).toHaveBeenCalledTimes(1);
    expect(getSettings).not.toHaveBeenCalled();
    await h.harness.lifecycle.dispose();
  });
});

describe("T4. BB 0.52.1 queue compatibility", () => {
  const retryAt = 5_000_000;
  const row = (overrides: Record<string, unknown>) => makeQueueEntry(overrides as Parameters<typeof makeQueueEntry>[0]);

  it.each([
    ["waiting thread-busy", { state: "waiting", waitingOn: { kind: "thread-busy" } }],
    ["waiting turn-starting", { state: "waiting", waitingOn: { kind: "turn-starting" } }],
    ["waiting stopping", { state: "waiting", waitingOn: { kind: "stopping" } }],
    ["waiting provisioning", { state: "waiting", waitingOn: { kind: "provisioning" } }],
    ["waiting plugin", { state: "waiting", waitingOn: { kind: "plugin", pluginId: "p", reason: "hold" } }],
    ["scheduled time later", { state: "scheduled", waitingOn: { kind: "time" }, sendAt: retryAt + 1 }],
    ["scheduled plugin later", { state: "scheduled", waitingOn: { kind: "plugin", pluginId: "p", reason: "hold" }, sendAt: retryAt + 1 }],
    ["dead retry failed_exhausted", { state: "failed_exhausted", waitingOn: null, payload: { kind: "retry", retryOfTurnRequestId: "old", attempt: 1, reason: "r" } }],
    ["dead retry superseded", { state: "waiting", waitingOn: { kind: "superseded" }, payload: { kind: "retry", retryOfTurnRequestId: "old", attempt: 1, reason: "r" } }],
  ])("does NOT block on %s", (_label, overrides) => {
    expect(queueBlocksRetry([row(overrides)], retryAt)).toBe(false);
  });

  it.each([
    ["live retry scheduled", { state: "scheduled", waitingOn: { kind: "time" }, sendAt: retryAt + 10_000, payload: { kind: "retry", retryOfTurnRequestId: "r", attempt: 1, reason: "r" } }],
    ["live retry waiting", { state: "waiting", waitingOn: { kind: "thread-busy" }, payload: { kind: "retry", retryOfTurnRequestId: "r", attempt: 1, reason: "r" } }],
    ["groupWithNext on waiting plugin", { state: "waiting", waitingOn: { kind: "plugin", pluginId: "p", reason: "hold" }, groupWithNext: true }],
    ["waiting interaction", { state: "waiting", waitingOn: { kind: "interaction" } }],
    ["waiting host-offline", { state: "waiting", waitingOn: { kind: "host-offline", hostName: "m1" } }],
    ["waiting app-update", { state: "waiting", waitingOn: { kind: "app-update" } }],
    ["state queued", { state: "queued", waitingOn: null }],
    ["state claimed", { state: "claimed", waitingOn: null }],
    ["state failed_retrying", { state: "failed_retrying", waitingOn: null }],
    ["state failed_exhausted", { state: "failed_exhausted", waitingOn: null }],
    ["scheduled null sendAt", { state: "scheduled", waitingOn: { kind: "time" }, sendAt: null }],
    ["scheduled NaN sendAt", { state: "scheduled", waitingOn: { kind: "time" }, sendAt: Number.NaN }],
    ["scheduled earlier sendAt", { state: "scheduled", waitingOn: { kind: "time" }, sendAt: retryAt - 1 }],
    ["scheduled equal sendAt", { state: "scheduled", waitingOn: { kind: "time" }, sendAt: retryAt }],
    ["unknown waitingOn.kind", { state: "waiting", waitingOn: { kind: "future-wait-kind" } }],
  ])("blocks on %s", (_label, overrides) => {
    expect(queueBlocksRetry([row(overrides)], retryAt)).toBe(true);
  });

  it("full path: schedules retry ahead of waiting thread-busy and plugin rows without mutating them", async () => {
    const now = 10_000_000;
    const resetsAtMs = now + 1_800_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const h = setup();
    const rows = [
      makeQueueEntry({ id: "q-busy", state: "waiting", waitingOn: { kind: "thread-busy" } }),
      makeQueueEntry({ id: "q-plug", state: "waiting", waitingOn: { kind: "plugin", pluginId: "usage-pro", reason: "hold" } }),
    ];
    const snapshot = JSON.stringify(rows);
    h.list.mockResolvedValue(rows);
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));
    expect(h.retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sendAt: resetsAtMs + 15_000 }));
    expect(JSON.stringify(rows)).toBe(snapshot);
    await h.harness.lifecycle.dispose();
  });
});

describe("T5. message.dispatch hold and thread.idle early clear", () => {
  const ctxCodex = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) =>
    makeMessageDispatchHookContext({
      thread: { id: "thread-other", providerId: "codex" },
      environment: { hostId: "host-a" },
      requestedExecution: { providerId: "codex" },
      attempt: "start-turn",
      initiator: "user",
      queuedMessages: [],
      ...overrides,
    });

  it("holds another Codex start-turn on same host with UTC HH:MM reason and 45..60s jitter", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 5, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    h.get.mockResolvedValue(makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error", environmentId: "env-a" }));

    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));
    const hook = h.harness.inspection.registrations.hooks["message.dispatch"]!;

    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(await hook(ctxCodex())).toEqual({
      action: "wait",
      reason: "Лимит окна Codex до 07:05 UTC",
      sendAt: resetsAtMs + 45_000,
    });

    vi.spyOn(Math, "random").mockReturnValue(1);
    expect(await hook(ctxCodex())).toEqual({
      action: "wait",
      reason: "Лимит окна Codex до 07:05 UTC",
      sendAt: resetsAtMs + 60_000,
    });
    await h.harness.lifecycle.dispose();
  });

  it("proceeds for join-turn, other provider, other host, retry in queuedMessages, pool-routed, expired window, and after dispose", async () => {
    let now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 0, 0);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    h.get.mockResolvedValue(makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error", environmentId: "env-a" }));
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));
    const hook = h.harness.inspection.registrations.hooks["message.dispatch"]!;

    expect(await hook(ctxCodex({ attempt: "join-turn" }))).toEqual({ action: "proceed" });
    expect(await hook(ctxCodex({ requestedExecution: { providerId: "claude-code" } }))).toEqual({ action: "proceed" });
    expect(await hook(ctxCodex({ environment: { hostId: "host-b" } }))).toEqual({ action: "proceed" });
    expect(await hook(ctxCodex({
      queuedMessages: [makeQueueEntry({ payload: { kind: "retry", retryOfTurnRequestId: "r1", attempt: 1, reason: "r" } })],
    }))).toEqual({ action: "proceed" });

    // Pool-routed thread proceeds
    h.discover.mockResolvedValue([{ pluginId: "account-pool" }]);
    h.callRpc.mockResolvedValueOnce({ kind: "ready" });
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });
    h.discover.mockResolvedValue([]);

    // Still active -> wait
    expect((await hook(ctxCodex())).action).toBe("wait");

    // Expired window -> proceed
    now = resetsAtMs;
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });

    // Re-open window, then dispose -> proceed
    now = resetsAtMs - 60_000;
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs, "workspace_credits_depleted", { requestId: "req-2" }));
    expect((await hook(ctxCodex())).action).toBe("wait");
    await h.harness.lifecycle.dispose();
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });
  });

  it("allows own threads.retry pass through message.dispatch and resumes holding after both success and throw", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    h.get.mockResolvedValue(makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error", environmentId: "env-a" }));
    const hook = h.harness.inspection.registrations.hooks["message.dispatch"]!;

    const systemSelfCtx = () => ctxCodex({
      thread: { id: "thread-credit", providerId: "codex" },
      initiator: "system",
      queuedMessages: [],
    });

    // 1. Success path: inside threads.retry -> proceed; afterwards -> wait
    let decisionDuringSuccess: unknown;
    h.retry.mockImplementationOnce(async () => {
      decisionDuringSuccess = await hook(systemSelfCtx());
      return {};
    });
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs, "workspace_credits_depleted", { requestId: "req-ok" }));
    expect(decisionDuringSuccess).toEqual({ action: "proceed" });
    expect((await hook(systemSelfCtx())).action).toBe("wait");

    // 2. Throw path: inside threads.retry -> proceed; after throw -> wait
    let decisionDuringThrow: unknown;
    h.retry.mockImplementationOnce(async () => {
      decisionDuringThrow = await hook(systemSelfCtx());
      throw new Error("core rejected");
    });
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs, "workspace_credits_depleted", { requestId: "req-err" }));
    expect(decisionDuringThrow).toEqual({ action: "proceed" });
    expect((await hook(systemSelfCtx())).action).toBe("wait");
    await h.harness.lifecycle.dispose();
  });

  it("keeps the larger resetsAtMs across two failures and persists across reload", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const earlier = Date.UTC(2027, 0, 1, 7, 0, 0);
    const later = Date.UTC(2027, 0, 1, 9, 30, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    h.get.mockResolvedValue(makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error", environmentId: "env-a" }));

    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(later, "workspace_credits_depleted", { requestId: "req-later" }));
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(earlier, "workspace_credits_depleted", { requestId: "req-earlier" }));

    const reloaded = await h.harness.lifecycle.reload(async bb => registerCreditRetry(bb));
    const hook = reloaded.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect(await hook(ctxCodex())).toEqual({
      action: "wait",
      reason: "Лимит окна Codex до 09:30 UTC",
      sendAt: later + 45_000,
    });
    await reloaded.harness.lifecycle.dispose();
  });

  it("does not let a late KV read overwrite a newer in-memory clear", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 8, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    await h.bb.storage.kv.set("codex-window:host-a", { blockedUntilMs: resetsAtMs });
    const reloaded = await h.harness.lifecycle.reload(async bb => registerCreditRetry(bb));
    const hook = reloaded.harness.inspection.registrations.hooks["message.dispatch"]!;

    // Delay the first KV read from message.dispatch while thread.idle clears the window
    let releaseFirstRead!: (v: unknown) => void;
    const origGet = reloaded.bb.storage.kv.get.bind(reloaded.bb.storage.kv);
    const getSpy = vi.spyOn(reloaded.bb.storage.kv, "get").mockImplementationOnce(
      () => new Promise(resolve => { releaseFirstRead = resolve; }),
    ).mockImplementation(origGet);

    const slowDispatch = hook(ctxCodex());
    await reloaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-local", providerId: "codex", environmentId: "env-a" }),
      lastAssistantText: "Ответ получен",
    });
    // Now resolve the stale KV read with the old blockedUntilMs
    releaseFirstRead({ blockedUntilMs: resetsAtMs });
    expect(await slowDispatch).toEqual({ action: "proceed" });
    // Subsequent dispatch must still see the cleared state, not the stale KV value
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });
    getSpy.mockRestore();
    await reloaded.harness.lifecycle.dispose();
  });

  it("proceeds without calling RPC when no closed window exists, and fails open on KV error, RPC error, or hanging RPC within 3s", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    h.get.mockResolvedValue(makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error", environmentId: "env-a" }));
    const hook = h.harness.inspection.registrations.hooks["message.dispatch"]!;

    // No window -> zero RPC calls
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.callRpc).not.toHaveBeenCalled();

    // KV error on cold host -> proceed
    const kvGetSpy = vi.spyOn(h.bb.storage.kv, "get").mockRejectedValueOnce(new Error("kv down"));
    expect(await hook(ctxCodex({ environment: { hostId: "host-cold" } }))).toEqual({ action: "proceed" });
    kvGetSpy.mockRestore();

    // Record active window
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));

    // Availability RPC error -> proceed
    h.discover.mockResolvedValue([{ pluginId: "pool" }]);
    h.callRpc.mockRejectedValueOnce(new Error("rpc boom"));
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });

    // Hanging RPC that ignores AbortSignal -> proceed within 3s
    vi.useFakeTimers();
    vi.setSystemTime(now);
    h.callRpc.mockImplementationOnce(() => new Promise(() => {}));
    const pending = hook(ctxCodex());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toEqual({ action: "proceed" });
    vi.useRealTimers();
    await h.harness.lifecycle.dispose();
  });

  it("does not record a closed window when the failing thread is pool-routed", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const h = setup({
      envGet: vi.fn(async () => ({ id: "env-a", hostId: "host-a" })),
    });
    h.discover.mockResolvedValue([{ pluginId: "account-pool" }]);
    h.callRpc.mockResolvedValueOnce({ kind: "blocked", retryAt: resetsAtMs });
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));
    expect(h.retry).not.toHaveBeenCalled();

    h.discover.mockClear();
    const hook = h.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });
    expect(h.discover).not.toHaveBeenCalled();
    await h.harness.lifecycle.dispose();
  });

  it("clears window and calls recheck on valid Codex thread.idle, ignoring invalid idle events", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const envGet = vi.fn(async ({ environmentId }: { environmentId: string }) => ({
      id: environmentId,
      hostId: environmentId === "env-b" ? "host-b" : "host-a",
    }));
    const h = setup({ envGet });
    h.get.mockResolvedValue(makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error", environmentId: "env-a" }));
    await h.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));
    const hook = h.harness.inspection.registrations.hooks["message.dispatch"]!;
    expect((await hook(ctxCodex())).action).toBe("wait");

    // 1. Empty / whitespace / null lastAssistantText -> no clear
    for (const lastAssistantText of [null, "", "   \n"]) {
      await h.harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "t-idle", providerId: "codex", environmentId: "env-a" }),
        lastAssistantText,
      });
    }
    // 2. Other provider -> no clear
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-claude", providerId: "claude-code", environmentId: "env-a" }),
      lastAssistantText: "done",
    });
    // 3. Other host -> no clear
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-other-host", providerId: "codex", environmentId: "env-b" }),
      lastAssistantText: "done",
    });
    // 4. Pool-routed thread -> no clear
    h.discover.mockResolvedValue([{ pluginId: "account-pool" }]);
    h.callRpc.mockResolvedValueOnce({ kind: "ready" });
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-pool", providerId: "codex", environmentId: "env-a" }),
      lastAssistantText: "done",
    });
    // 5. Availability check error -> no clear
    h.callRpc.mockRejectedValueOnce(new Error("rpc fail"));
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-rpc-err", providerId: "codex", environmentId: "env-a" }),
      lastAssistantText: "done",
    });

    expect(h.harness.inspection.recheckCount).toBe(0);
    h.discover.mockResolvedValue([]);
    expect((await hook(ctxCodex())).action).toBe("wait");

    // 6. Valid local Codex idle with non-empty text -> clears memory + KV and calls recheck once
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-local", providerId: "codex", environmentId: "env-a" }),
      lastAssistantText: "Готово!",
    });
    expect(h.harness.inspection.recheckCount).toBe(1);
    expect(await h.bb.storage.kv.get("codex-window:host-a")).toBeUndefined();
    expect(await hook(ctxCodex())).toEqual({ action: "proceed" });

    // Second idle when already cleared -> recheckCount does NOT increment
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "t-local-2", providerId: "codex", environmentId: "env-a" }),
      lastAssistantText: "Ещё ответ",
    });
    expect(h.harness.inspection.recheckCount).toBe(1);
    await h.harness.lifecycle.dispose();
  });

  it("loads cleanly and still schedules retries on a host without experimental_hooks", async () => {
    const now = Date.UTC(2027, 0, 1, 6, 0, 0);
    const resetsAtMs = Date.UTC(2027, 0, 1, 7, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const retry = vi.fn(async () => ({}));
    const host = createFakePluginHost({
      pluginId: "usage-pro",
      sdk: {
        threads: {
          get: vi.fn(async () => makeThreadResponse({ id: "thread-credit", providerId: "codex", status: "error" })),
          queue: { list: vi.fn(async () => []) },
          retry,
        },
        plugins: {
          experimental_discoverRpc: vi.fn(async () => []),
          callRpc: vi.fn(async () => ({ kind: "not-routed" })),
          getSettings: vi.fn(async () => ({ ok: true as const, schema: {}, values: { maximumWait: "No limit" } })),
        },
      },
    });
    const bbNoHooks = { ...host.bb, experimental_hooks: undefined } as unknown as BbPluginApi;
    registerCreditRetry(bbNoHooks);
    await host.harness.behavior.emitThreadEvent("turn.failed", windowFailure(resetsAtMs));
    expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sendAt: resetsAtMs + 15_000 }));
    await host.harness.lifecycle.dispose();
  });
});

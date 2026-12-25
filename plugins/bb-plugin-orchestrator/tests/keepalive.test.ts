import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  KeepAliveService,
  buildKeepAliveSummary,
  getKeepAliveStatus,
  formatWarmRolesLine,
  isVisibleRootDto,
  keepAliveOpenWork,
  parseCacheProfiles,
  parseKeepAlive,
  resolveLocalRootRole,
  selectProfile,
  warmEnabled,
  warmRoles,
  type KeepAliveJournalEvent,
  type KeepAliveProviderUsage,
  type KeepAliveThreadDto,
} from "../src/keepalive.js";
import { createWatchdog, type WatchdogDeps, type WatchdogThreadDto } from "../src/watchdog.js";
import { createT } from "../src/i18n/index.js";

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const t = createT("en");

type JE = KeepAliveJournalEvent;

function makeStore() {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.exec(migration);
  return new DelegationStore(db);
}

function ev(seq: number, type: string, createdAt: number, data: unknown = {}, turnId?: string): JE {
  return { seq, type, createdAt, data, ...(turnId ? { scope: { kind: "turn", turnId } } : {}) };
}

function request(seq: number, at: number, text: string, requestId: string, extra: Record<string, unknown> = {}): JE {
  return ev(seq, "client/turn/requested", at, {
    requestId,
    input: [{ type: "text", text, mentions: [], ...extra }],
  });
}

function compactRequest(seq: number, at: number, requestId: string): JE {
  return ev(seq, "client/turn/requested", at, {
    requestId,
    input: [{ type: "text", text: "/compact", mentions: [{ kind: "command", name: "compact" }] }],
  });
}

function createCtx(opts: {
  profiles?: unknown;
  keepAlive?: unknown;
  now?: number;
  usage?: Record<string, KeepAliveProviderUsage> | null;
  warm?: Record<string, unknown>;
} = {}) {
  let now = opts.now ?? T0;
  let warmSettings: Record<string, unknown> | undefined = opts.warm;
  const store = makeStore();
  let keepAliveRaw: string | undefined = JSON.stringify(opts.keepAlive ?? { enabled: true });
  let cacheProfilesRaw: string | undefined = JSON.stringify(opts.profiles ?? {
    "pa": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: 300000, compactOnSleep: true },
    "pa/fast": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: 300000 },
  });
  store.metaSet("keepalive_enabled_last", "true");
  store.metaSet("keepalive_installed_at", String(now - 120 * MIN));

  const threads = new Map<string, KeepAliveThreadDto>();
  const contexts = new Map<string, number | null>();
  const options = new Map<string, { model?: string }>();
  const snapshotModels = new Map<string, string | undefined>();
  const journal = new Map<string, JE[]>();
  const sends: Array<{ threadId: string; text: string }> = [];
  const compacts: string[] = [];
  const markReads: string[] = [];
  const contextCalls: string[] = [];
  const usageCalls: Array<{ refresh?: boolean; providerId?: string; hasSignal?: boolean }> = [];
  let currentUsage = opts.usage;
  let sendError: Error | null = null;
  let compactError: Error | null = null;
  let getHook: ((threadId: string, callCount: number) => void) | null = null;
  const getCounts = new Map<string, number>();

  const addThread = (id: string, partial: Partial<KeepAliveThreadDto> = {}) => {
    threads.set(id, {
      id,
      status: "idle",
      providerId: "pa",
      projectId: "project-a",
      queuedMessageCount: 0,
      archivedAt: null,
      deletedAt: null,
      lastReadAt: now,
      latestAttentionAt: now,
      ...partial,
    });
    contexts.set(id, 1500);
    journal.set(id, []);
    return threads.get(id)!;
  };
  const addEvents = (id: string, events: JE[]) => {
    const arr = journal.get(id) ?? [];
    arr.push(...events);
    arr.sort((a, b) => a.seq - b.seq);
    journal.set(id, arr);
  };

  const mockThreads = {
    get: async ({ threadId }: { threadId: string }) => {
      const nextCount = (getCounts.get(threadId) ?? 0) + 1;
      getCounts.set(threadId, nextCount);
      getHook?.(threadId, nextCount);
      const row = threads.get(threadId);
      if (!row) throw new Error("not found");
      return { ...row };
    },
    context: async ({ threadId }: { threadId: string }) => {
      contextCalls.push(threadId);
      const usedTokens = contexts.get(threadId);
      if (usedTokens == null) return null;
      const model = snapshotModels.has(threadId) ? snapshotModels.get(threadId) : options.get(threadId)?.model;
      return { usage: { usedTokens, snapshot: { model } } };
    },
    defaultExecutionOptions: async ({ threadId }: { threadId: string }) => options.get(threadId) ?? null,
    compact: async ({ threadId }: { threadId: string }) => {
      if (compactError) throw compactError;
      compacts.push(threadId);
      return {};
    },
    markRead: async ({ threadId }: { threadId: string }) => {
      markReads.push(threadId);
      return {};
    },
    send: async ({ threadId, input }: { threadId: string; input: Array<{ text: string }> }) => {
      if (sendError) throw sendError;
      sends.push({ threadId, text: input[0]?.text ?? "" });
      return {};
    },
    events: {
      list: async (args: {
        threadId: string;
        order?: "asc" | "desc";
        types?: string[];
        limit?: string;
        afterSeq?: string;
      }) => {
        let rows = [...(journal.get(args.threadId) ?? [])];
        if (args.afterSeq != null) rows = rows.filter((e) => e.seq > Number(args.afterSeq));
        if (args.types?.length) rows = rows.filter((e) => args.types!.includes(e.type));
        rows.sort((a, b) => args.order === "desc" ? b.seq - a.seq : a.seq - b.seq);
        if (args.limit != null) rows = rows.slice(0, Number(args.limit));
        return rows;
      },
    },
  };

  const service = new KeepAliveService({
    store,
    threads: mockThreads as never,
    usageLimits: async (args?: { refresh?: boolean; signal?: AbortSignal }) => {
      usageCalls.push({ refresh: args?.refresh, providerId: (args as { providerId?: string } | undefined)?.providerId, hasSignal: Boolean(args?.signal) });
      if (!currentUsage) throw new Error("usage unavailable");
      return currentUsage;
    },
    trackerTaskClosed: () => false,
    keepAliveRaw: () => keepAliveRaw,
    cacheProfilesRaw: () => cacheProfilesRaw,
    warmSettingsRaw: () => warmSettings,
    t,
    now: () => now,
  });

  return {
    store,
    service,
    threads,
    contexts,
    options,
    snapshotModels,
    journal,
    sends,
    compacts,
    markReads,
    contextCalls,
    usageCalls,
    addThread,
    addEvents,
    now: () => now,
    advance(ms: number) { now += ms; },
    setSendError(e: Error | null) { sendError = e; },
    setCompactError(e: Error | null) { compactError = e; },
    setUsage(u: Record<string, KeepAliveProviderUsage> | null) { currentUsage = u; },
    setGetHook(fn: ((threadId: string, callCount: number) => void) | null) { getHook = fn; },
    resetGetCounts() { getCounts.clear(); },
    setKeepAliveRaw(raw: string | undefined) { keepAliveRaw = raw; },
    setCacheProfilesRaw(raw: string | undefined) { cacheProfilesRaw = raw; },
    setWarm(next: Record<string, unknown> | undefined) { warmSettings = next; },
  };
}

function seedWarm(ctx: ReturnType<typeof createCtx>, id: string, turnEnd: number) {
  ctx.store.setThreadRole(id, "orchestrator", "owner");
  ctx.addThread(id);
  ctx.addEvents(id, [ev(1, "turn/completed", turnEnd, { status: "completed" }, "turn-old")]);
}

test("§36.2 settings and profiles: defaults, precedence, invalid entries", () => {
  const parsed = parseKeepAlive(JSON.stringify({ enabled: true }));
  assert.equal(parsed.config.enabled, true);
  assert.equal(parsed.config.limitCompactPercent, 85);
  assert.equal(parsed.config.limitSkipPercent, 95);
  const invalid = parseKeepAlive(JSON.stringify({ enabled: true, limitCompactPercent: 95, limitSkipPercent: 90 }));
  assert.deepEqual([invalid.config.limitCompactPercent, invalid.config.limitSkipPercent], [85, 95]);
  assert.ok(invalid.errors.length > 0);

  const profiles = parseCacheProfiles(JSON.stringify({
    p: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 100, maxWarmHours: 4 },
    "p/m": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 10, maxWarmHours: 4, compactAtTokens: null },
    bad: { ttlMinutes: 1, marginMinutes: 1, minContextTokens: 0, maxWarmHours: 1 },
  }));
  assert.equal(profiles.profiles.p?.compactAtTokens, 700000);
  assert.equal(profiles.profiles["p/m"]?.compactAtTokens, null);
  assert.equal(selectProfile(profiles.profiles, "p", "m")?.key, "p/m");
  assert.equal(selectProfile(profiles.profiles, "p", "other")?.key, "p");
  assert.equal(selectProfile(profiles.profiles, "unknown", "m"), null);
  assert.ok(profiles.errors.some((e) => e.includes("bad")));
});

test("§36.3 open work is local and role-scoped", () => {
  const store = makeStore();
  store.insertTask({ taskKey: "X-1", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  assert.equal(keepAliveOpenWork(store, "coord", "orchestrator", () => false), true);
  store.keepAliveUpsert({ thread_id: "coord", role: "orchestrator", project_id: "project-a" }, T0);
  assert.equal(keepAliveOpenWork(store, "arch", "architect", () => false, "project-a"), true);
  assert.equal(keepAliveOpenWork(store, "arch", "architect", () => false, "other-project"), false);
});

test("§36.4 warm ping timing: nothing before due, one at due, dedupe by turn end", async () => {
  const ctx = createCtx();
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.store.insertTask({ taskKey: "X-2", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "initial tracking must not dump/send");
  ctx.advance(54 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0);
  ctx.advance(MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  assert.ok(ctx.sends[0].text.startsWith("[orchestrator:keepalive]"));
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1, "same turn end is not pinged twice");
});

test("§36.4 disabled, small context, busy thread and wrong role do nothing", async () => {
  const off = createCtx({ keepAlive: { enabled: false } });
  seedWarm(off, "coord", T0 - 60 * MIN);
  off.advance(55 * MIN);
  await off.service.keepAlivePass();
  assert.equal(off.sends.length + off.compacts.length, 0);

  const ctx = createCtx();
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.contexts.set("coord", 100);
  ctx.store.insertTask({ taskKey: "X-3", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length + ctx.compacts.length, 0);

  const exec = createCtx();
  exec.store.setThreadRole("worker", "executor", "delegate");
  exec.addThread("worker", { parentThreadId: "coord", visibility: "hidden" });
  exec.addEvents("worker", [ev(1, "turn/completed", turnEnd, {}, "turn-old")]);
  exec.store.setThreadRole("helper-t", "helper", "hook");
  exec.addThread("helper-t");
  exec.addEvents("helper-t", [ev(1, "turn/completed", turnEnd, {}, "turn-helper")]);
  exec.store.setThreadRole("ra-t", "release-auditor", "hook");
  exec.addThread("ra-t");
  exec.addEvents("ra-t", [ev(1, "turn/completed", turnEnd, {}, "turn-ra")]);
  await exec.service.onThreadIdle({ id: "worker" });
  await exec.service.onThreadIdle({ id: "helper-t" });
  await exec.service.onThreadIdle({ id: "ra-t" });
  exec.advance(55 * MIN);
  await exec.service.keepAlivePass();
  assert.equal(exec.sends.length + exec.compacts.length, 0);
  assert.equal(exec.store.keepAliveGet("worker"), null);
  assert.equal(exec.store.keepAliveGet("helper-t"), null);
  assert.equal(exec.store.keepAliveGet("ra-t"), null);
});

test("§36.4 no open work compacts once and sleeps; real owner turn wakes", async () => {
  const ctx = createCtx();
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.compacts, ["coord"]);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "asleep");
  assert.equal(ctx.sends.length, 0);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1, "no repeated sleep compaction");

  const wakeAt = ctx.now() + 1000;
  ctx.advance(1000);
  ctx.addEvents("coord", [request(10, wakeAt, "continue", "req-owner")]);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.wake"));
});

test("§36.4 max warm hours uses fresh relevant events and then sleeps", async () => {
  const ctx = createCtx({ profiles: {
    pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1, maxWarmHours: 1, compactAtTokens: null },
  } });
  const turnEnd = T0 - 60 * MIN;
  seedWarm(ctx, "coord", turnEnd);
  ctx.store.keepAliveUpsert({ thread_id: "coord", role: "orchestrator", mode: "warm", turn_end_at: turnEnd, last_event_at: turnEnd, profile_key: "pa" }, turnEnd);
  ctx.store.insertTask({ taskKey: "X-4", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  const freshEventAt = ctx.now() - 10 * MIN;
  ctx.store.recordTaskEvent("delegation.done", { coordinatorThreadId: "coord", taskKey: "X-4" }, freshEventAt);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm", "fresh event prevents max-warm sleep");
});

test("§36.4 L1: 85% compacts and sleeps, 95% skips every provider-spending action", async () => {
  const usage85 = { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 85, resetsAt: new Date(T0 + 80 * MIN).toISOString() }] } };
  const ctx = createCtx({ usage: usage85 });
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.advance(10 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 0, "L1 stage 1 must not compact before due");
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");

  ctx.advance(45 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  const state = ctx.store.keepAliveGet("coord");
  assert.equal(state?.mode, "asleep");
  assert.equal(state?.sleep_reason, "limit");
  assert.equal(ctx.store.eventsForSummary(0).find((e) => e.kind === "keepalive.sleep")?.payload.includes('"stage":"compact"'), true);

  const usage95 = { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 95, resetsAt: new Date(T0 + 30 * MIN).toISOString() }] } };
  const skip = createCtx({ usage: usage95 });
  seedWarm(skip, "coord", turnEnd);
  skip.advance(10 * MIN);
  await skip.service.keepAliveUsageRefresh();
  await skip.service.keepAlivePass();
  assert.equal(skip.compacts.length + skip.sends.length, 0);
  assert.equal(skip.store.keepAliveGet("coord")?.mode, "warm", "zero-spend skip does not sleep before due");
});

test("§36.4 L3 requires strict reset of original and all applicable windows", async () => {
  const ctx = createCtx();
  const asleepAt = T0;
  ctx.store.setThreadRole("coord", "orchestrator", "owner");
  ctx.addThread("coord");
  ctx.store.insertTask({ taskKey: "X-5", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, asleepAt);
  ctx.store.keepAliveUpsert({
    thread_id: "coord", role: "orchestrator", mode: "asleep", asleep_at: asleepAt,
    sleep_reason: "limit", sleep_window: "five-hour", sleep_resets_at: asleepAt + 10 * MIN,
    turn_end_at: asleepAt - MIN, profile_key: "pa", journal_seq: "0",
  }, asleepAt);
  ctx.service.setUsageCache({
    pa: { status: "ok", fetchedAt: asleepAt + 11 * MIN, windows: [
      { label: "five-hour", key: "five-hour", usedPercent: 20, resetsAtMs: asleepAt + 10 * MIN },
      { label: "weekly", key: "weekly", usedPercent: 90, resetsAtMs: null },
    ] },
  });
  ctx.advance(11 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "another applicable window above threshold blocks L3");
  ctx.service.setUsageCache({
    pa: { status: "ok", fetchedAt: asleepAt + 12 * MIN, windows: [
      { label: "five-hour", key: "five-hour", usedPercent: 20, resetsAtMs: asleepAt + 10 * MIN },
      { label: "weekly", key: "weekly", usedPercent: 20, resetsAtMs: null },
    ] },
  });
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");
});

test("§36.8 async compaction closes only by correlated request and compaction evidence", async () => {
  const ctx = createCtx();
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  const at = ctx.now();
  ctx.addEvents("coord", [
    compactRequest(2, at + 1, "req-compact"),
    ev(3, "turn/input/accepted", at + 2, { clientRequestId: "req-compact" }, "compact-turn"),
    ev(4, "item/completed", at + 3, { item: { type: "contextCompaction" } }, "compact-turn"),
    ev(5, "turn/completed", at + 4, { status: "completed" }, "compact-turn"),
  ]);
  await ctx.service.keepAlivePass();
  const compactEvents = ctx.store.eventsForSummary(0).filter((e) => e.kind === "keepalive.compact");
  assert.ok(compactEvents.some((e) => e.payload.includes('"outcome":"confirmed"')));
  const state = ctx.store.keepAliveGet("coord");
  assert.equal(state?.compact_requested_at, null);
  assert.equal(state?.compact_request_id, null);
});

test("§36.4 send failure clears in-flight but keeps dedupe; successful send advances cursors", async () => {
  const ctx = createCtx();
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.store.insertTask({ taskKey: "X-6", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  ctx.advance(55 * MIN);
  ctx.setSendError(new Error("network"));
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0);
  const failed = ctx.store.keepAliveGet("coord");
  assert.equal(failed?.ping_in_flight, 0);
  assert.equal(failed?.last_ping_turn_end, turnEnd);
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.ping" && e.payload.includes('"outcome":"failed"')));
});

test("§36.5 summary includes relevant events once and otherwise says no changes", () => {
  const store = makeStore();
  store.setThreadRole("coord", "orchestrator", "owner");
  store.insertTask({ taskKey: "X-7", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  store.keepAliveUpsert({ thread_id: "coord", role: "orchestrator", project_id: "project-a" }, T0);
  store.recordTaskEvent("delegation.failed", { coordinatorThreadId: "coord", taskKey: "X-7", reason: "boom" }, T0 + 1);
  const first = buildKeepAliveSummary(store, "coord", "orchestrator", { summaryEventId: 0, summaryTransitionId: 0, lastPingAt: null }, t);
  assert.equal(first.hasChanges, true);
  assert.ok(first.lines.some((line) => line.includes("X-7")));
  const second = buildKeepAliveSummary(store, "coord", "orchestrator", { summaryEventId: first.newSummaryEventId, summaryTransitionId: first.newSummaryTransitionId, lastPingAt: T0 + 1 }, t);
  assert.equal(second.hasChanges, false);
});

test("§36.6 usage refresh uses refresh:true once per five minutes and is single-flight", async () => {
  const ctx = createCtx({ usage: { pa: { status: "ok", windows: [] } } });
  seedWarm(ctx, "coord", T0 - MIN);
  await Promise.all([ctx.service.keepAliveUsageRefresh(), ctx.service.keepAliveUsageRefresh()]);
  assert.equal(ctx.usageCalls.length, 1);
  assert.equal(ctx.usageCalls[0].refresh, true);
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 1);
  ctx.advance(5 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 2);
});

test("§36.4 L2 size compaction is once per turn end and does not sleep", async () => {
  const ctx = createCtx();
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.store.insertTask({ taskKey: "X-L2", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  ctx.contexts.set("coord", 310000);
  ctx.advance(10 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 0, "no L2 before due (10 min)");
  ctx.advance(44 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 0, "no L2 before due (54 min)");
  ctx.advance(MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  assert.equal(ctx.sends.length, 0);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"size"')));
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1, "same turn end cannot compact twice");

  const interrupted = createCtx();
  interrupted.store.setThreadRole("coord-int", "orchestrator", "owner");
  interrupted.addThread("coord-int");
  interrupted.addEvents("coord-int", [ev(1, "turn/completed", turnEnd, { status: "interrupted" }, "turn-int")]);
  interrupted.store.insertTask({ taskKey: "X-L2I", projectId: "project-a", coordinatorThreadId: "coord-int", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  interrupted.contexts.set("coord-int", 310000);
  interrupted.advance(10 * MIN);
  await interrupted.service.keepAlivePass();
  interrupted.advance(44 * MIN);
  await interrupted.service.keepAlivePass();
  assert.equal(interrupted.compacts.length, 0, "interrupted turn does not trigger L2 before due");
  interrupted.advance(MIN);
  await interrupted.service.keepAlivePass();
  assert.equal(interrupted.compacts.length, 1, "L2 fires at due");
  assert.equal(interrupted.store.keepAliveGet("coord-int")?.mode, "warm");
});

test("§36.6 resetsAt accepts ISO/null and invalid values become warnings", async () => {
  const ctx = createCtx({ usage: { pa: { status: "ok", windows: [
    { label: "bad", usedPercent: 1, resetsAt: "not-a-date" },
    { label: "null", usedPercent: 1, resetsAt: null },
  ] } } });
  seedWarm(ctx, "coord", T0);
  await ctx.service.keepAliveUsageRefresh();
  assert.ok(ctx.service.getUsageErrors().some((e) => e.includes("resetsAt")));
  const cache = ctx.service.getUsageCache()!;
  assert.equal(cache.pa.windows[0].resetsAtMs, null);
  assert.equal(cache.pa.windows[1].resetsAtMs, null);
});

test("§36.12 (1,32,33) disabled/empty/invalid JSON, null limitCompactPercent and invalid thresholds", async () => {
  for (const raw of ["", "{bad", JSON.stringify({ enabled: false })]) {
    const ctx = createCtx({ keepAlive: raw === "" || raw === "{bad" ? undefined : JSON.parse(raw) });
    if (raw === "" || raw === "{bad") ctx.setKeepAliveRaw(raw);
    seedWarm(ctx, "coord", T0 - 60 * MIN);
    ctx.store.insertTask({ taskKey: "X-D", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
    for (let h = 0; h < 24; h++) {
      ctx.advance(60 * MIN);
      await ctx.service.keepAlivePass();
    }
    assert.equal(ctx.sends.length + ctx.compacts.length, 0);
    assert.equal(ctx.store.eventsForSummary(0).filter((e) => e.kind.startsWith("keepalive.")).length, 0);
  }

  const nullCompact = parseKeepAlive(JSON.stringify({ enabled: true, limitCompactPercent: null }));
  assert.equal(nullCompact.config.limitCompactPercent, null);
  assert.equal(nullCompact.config.limitSkipPercent, 90);
  assert.equal(nullCompact.config.sleepThreshold, 90);
  assert.equal(nullCompact.errors.length, 0);

  const ctx89 = createCtx({
    keepAlive: { enabled: true, limitCompactPercent: null },
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 89, resetsAt: null }] } },
  });
  seedWarm(ctx89, "coord", T0);
  ctx89.store.insertTask({ taskKey: "X-89", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  await ctx89.service.keepAliveUsageRefresh();
  ctx89.advance(55 * MIN);
  await ctx89.service.keepAlivePass();
  assert.equal(ctx89.compacts.length, 0);
  assert.equal(ctx89.sends.length, 1);

  const ctx90 = createCtx({
    keepAlive: { enabled: true, limitCompactPercent: null },
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 90, resetsAt: null }] } },
  });
  seedWarm(ctx90, "coord", T0);
  await ctx90.service.keepAliveUsageRefresh();
  await ctx90.service.keepAlivePass();
  assert.equal(ctx90.compacts.length + ctx90.sends.length, 0);
  ctx90.advance(50 * MIN);
  await ctx90.service.keepAliveUsageRefresh();
  ctx90.advance(5 * MIN);
  await ctx90.service.keepAlivePass();
  assert.equal(ctx90.store.keepAliveGet("coord")?.mode, "asleep");
  assert.ok(ctx90.store.eventsForSummary(0).some((e) => e.kind === "keepalive.sleep" && e.payload.includes('"stage":"skip"') && e.payload.includes('"compactRequested":false')));

  const ctx97 = createCtx({
    keepAlive: { enabled: true, limitCompactPercent: null, limitSkipPercent: 97 },
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 96, resetsAt: null }] } },
  });
  seedWarm(ctx97, "coord", T0);
  ctx97.store.insertTask({ taskKey: "X-97", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  await ctx97.service.keepAliveUsageRefresh();
  ctx97.advance(55 * MIN);
  await ctx97.service.keepAlivePass();
  assert.equal(ctx97.sends.length, 1);

  for (const bad of [
    { enabled: true, limitCompactPercent: 90, limitSkipPercent: 90 },
    { enabled: true, limitCompactPercent: 90, limitSkipPercent: 80 },
    { enabled: true, limitCompactPercent: 96 },
  ]) {
    const p = parseKeepAlive(JSON.stringify(bad));
    assert.deepEqual([p.config.limitCompactPercent, p.config.limitSkipPercent], [85, 95]);
    assert.ok(p.errors.some((e) => e.includes("must be > limitCompactPercent")));
    const st = getKeepAliveStatus(makeStore(), JSON.stringify(bad), "{}");
    assert.ok(st.errors.some((e) => e.includes("limitSkipPercent")));
  }
  for (const badCompact of [49, 100, 85.5, "85"]) {
    const p = parseKeepAlive(JSON.stringify({ enabled: true, limitCompactPercent: badCompact }));
    assert.equal(p.config.limitCompactPercent, 85);
    assert.ok(p.errors.some((e) => e.includes("limitCompactPercent")));
  }
  for (const badSkip of [101, 49]) {
    const p = parseKeepAlive(JSON.stringify({ enabled: true, limitSkipPercent: badSkip }));
    assert.equal(p.config.limitSkipPercent, 95);
    assert.ok(p.errors.some((e) => e.includes("limitSkipPercent")));
  }
  assert.equal(parseKeepAlive(JSON.stringify({ enabled: true, limitCompactPercent: null, limitSkipPercent: 101 })).config.limitSkipPercent, 90);

  const fallbackPass = createCtx({
    keepAlive: { enabled: true, limitCompactPercent: 90, limitSkipPercent: 80 },
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 85, resetsAt: null }] } },
  });
  seedWarm(fallbackPass, "coord", T0);
  await fallbackPass.service.keepAliveUsageRefresh();
  await fallbackPass.service.keepAlivePass();
  assert.equal(fallbackPass.compacts.length, 0, "before due L1 stage 1 does not compact");
  fallbackPass.advance(55 * MIN);
  await fallbackPass.service.keepAliveUsageRefresh();
  await fallbackPass.service.keepAlivePass();
  assert.equal(fallbackPass.compacts.length, 1);
});

test("§36.12 (2) second warm ping schedules from ping turn completion", async () => {
  const ctx = createCtx();
  seedWarm(ctx, "coord", T0);
  ctx.store.insertTask({ taskKey: "X-P2", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);

  const pingStart = ctx.now() + 1000;
  const pingEnd = ctx.now() + 2000;
  ctx.advance(2000);
  ctx.addEvents("coord", [
    ev(2, "client/turn/requested", pingStart, { requestId: "req-ping-1", input: [{ type: "text", text: "[orchestrator:keepalive] check" }] }),
    ev(3, "turn/started", pingStart + 10, {}, "turn-ping-1"),
    ev(4, "turn/input/accepted", pingStart + 20, { clientRequestId: "req-ping-1" }, "turn-ping-1"),
    ev(5, "turn/completed", pingEnd, { status: "completed" }, "turn-ping-1"),
  ]);
  await ctx.service.onThreadIdle({ id: "coord" });

  ctx.advance(54 * MIN + 59_000);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1, "no second ping at 54:59 after ping turn");
  ctx.advance(1000);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 2, "second ping at 55:00 after ping turn");
});

test("§36.12 (4) maxWarmHours sleeps after 12h of pings without real events", async () => {
  const ctx = createCtx({
    profiles: { pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: null } },
  });
  seedWarm(ctx, "coord", T0);
  ctx.store.insertTask({ taskKey: "X-MW", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  let seq = 2;
  for (let i = 0; i < 13; i++) {
    ctx.advance(55 * MIN);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.sends.length, i + 1);
    const reqAt = ctx.now() + 500;
    const endAt = ctx.now() + 1000;
    ctx.advance(1000);
    ctx.addEvents("coord", [
      ev(seq++, "client/turn/requested", reqAt, { requestId: `kp-${i}`, input: [{ type: "text", text: "[orchestrator:keepalive] ping" }] }),
      ev(seq++, "turn/completed", endAt, { status: "completed" }, `turn-kp-${i}`),
    ]);
    await ctx.service.onThreadIdle({ id: "coord" });
  }
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  const state = ctx.store.keepAliveGet("coord");
  assert.equal(state?.mode, "asleep");
  assert.equal(state?.sleep_reason, "max-warm");
  assert.equal(ctx.compacts.length, 1);
});

test("review #4853: Rule 14 skips repeat compact when last_compact_turn_end === turnEnd and thread.idle tracks latest owner turn", async () => {
  const ctx = createCtx();
  seedWarm(ctx, "coord", T0);
  ctx.store.insertTask({ taskKey: "R-4853", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  ctx.contexts.set("coord", 350000);
  ctx.advance(10 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 0, "L2 does not fire before due");

  ctx.advance(45 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  assert.equal(ctx.store.keepAliveGet("coord")?.last_compact_turn_end, T0);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");

  ctx.advance(MIN);
  const closed = ctx.store.transitionTask({
    taskKey: "R-4853",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "start",
    toStatus: "done",
    actor: "orchestrator",
    reason: "completed",
  }, ctx.now());
  assert.equal(closed.ok, true);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1, "sleep rule must not send repeat /compact for same turnEnd");
  const st = ctx.store.keepAliveGet("coord");
  assert.equal(st?.mode, "asleep");
  assert.equal(st?.sleep_reason, "no-open-work");
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.sleep" && e.payload.includes('"compactRequested":false')));

  // Multiple owner requests before thread.idle: last_event_at tracks the latest one.
  const wakeCtx = createCtx();
  seedWarm(wakeCtx, "coord", T0);
  await wakeCtx.service.keepAlivePass();
  wakeCtx.advance(5 * MIN);
  const t1 = wakeCtx.now();
  wakeCtx.advance(5 * MIN);
  const t2 = wakeCtx.now();
  wakeCtx.addEvents("coord", [
    request(2, t1, "first owner turn", "req-o1"),
    ev(3, "turn/input/accepted", t1 + 1, { clientRequestId: "req-o1" }, "turn-o1"),
    ev(4, "turn/completed", t1 + 2, { status: "completed" }, "turn-o1"),
    request(5, t2, "second owner turn", "req-o2"),
    ev(6, "turn/input/accepted", t2 + 1, { clientRequestId: "req-o2" }, "turn-o2"),
    ev(7, "turn/completed", t2 + 2, { status: "completed" }, "turn-o2"),
  ]);
  await wakeCtx.service.onThreadIdle({ id: "coord" });
  assert.equal(wakeCtx.store.keepAliveGet("coord")?.last_event_at, t2);
});

test("§36.12 (5,6,7) provider isolation, model override, TTL 60 vs 1440, and zero provider strings in src", async () => {
  const srcKeepalive = readFileSync(join(import.meta.dirname, "../src/keepalive.ts"), "utf8");
  const forbidden = new RegExp(["cla" + "ude", "co" + "dex", "a" + "gy", "gem" + "ini"].join("|"), "i");
  assert.equal(forbidden.test(srcKeepalive), false, "src/keepalive.ts must not mention provider names");

  const ctx = createCtx({
    profiles: {
      "prov-alpha": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 },
      "prov-alpha/model-x": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 },
      "prov-gamma": { ttlMinutes: 1440, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 168 },
    },
  });
  ctx.store.setThreadRole("t-alpha-y", "orchestrator", "owner");
  ctx.addThread("t-alpha-y", { providerId: "prov-alpha" });
  ctx.options.set("t-alpha-y", { model: "model-y" });
  ctx.addEvents("t-alpha-y", [ev(1, "turn/completed", T0, {}, "t1")]);

  ctx.store.setThreadRole("t-alpha-x", "orchestrator", "owner");
  ctx.addThread("t-alpha-x", { providerId: "prov-alpha" });
  ctx.options.set("t-alpha-x", { model: "model-x" });
  ctx.addEvents("t-alpha-x", [ev(1, "turn/completed", T0, {}, "t2")]);

  ctx.store.setThreadRole("t-beta", "orchestrator", "owner");
  ctx.addThread("t-beta", { providerId: "prov-beta" });
  ctx.addEvents("t-beta", [ev(1, "turn/completed", T0, {}, "t3")]);

  ctx.store.setThreadRole("t-gamma", "orchestrator", "owner");
  ctx.addThread("t-gamma", { providerId: "prov-gamma" });
  ctx.addEvents("t-gamma", [ev(1, "turn/completed", T0, {}, "t4")]);

  for (const id of ["t-alpha-y", "t-alpha-x", "t-beta", "t-gamma"]) {
    ctx.store.insertTask({ taskKey: `T-${id}`, projectId: "project-a", coordinatorThreadId: id, route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  }

  ctx.advance(25 * MIN);
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.sends.map((s) => s.threadId), ["t-alpha-x"]);

  ctx.advance(30 * MIN);
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.sends.map((s) => s.threadId), ["t-alpha-x", "t-alpha-y"]);

  for (let h = 1; h <= 12; h++) {
    ctx.advance(60 * MIN);
    await ctx.service.keepAlivePass();
  }
  assert.equal(ctx.sends.filter((s) => s.threadId === "t-beta").length, 0);
  assert.equal(ctx.sends.filter((s) => s.threadId === "t-gamma").length, 0);
  assert.equal(ctx.store.keepAliveGet("t-beta")?.profile_key, null);
});

test("§36.12 (8,9,14,21) small/unknown context, busy/archived, cold thread skips L1/L2", async () => {
  const ctx = createCtx({
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 90, resetsAt: null }] } },
  });
  seedWarm(ctx, "small", T0);
  ctx.contexts.set("small", 500);
  seedWarm(ctx, "unknown-ctx", T0);
  ctx.contexts.set("unknown-ctx", null);
  seedWarm(ctx, "busy", T0);
  ctx.threads.get("busy")!.status = "active";
  seedWarm(ctx, "arch-t", T0);
  ctx.threads.get("arch-t")!.archivedAt = T0;
  seedWarm(ctx, "cold-t", T0 - 65 * MIN);
  ctx.contexts.set("cold-t", 400000);
  ctx.store.metaSet("keepalive_installed_at", String(T0 - 120 * MIN));

  await ctx.service.keepAliveUsageRefresh();
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();

  assert.equal(ctx.sends.length + ctx.compacts.length, 0);
  const skips = ctx.store.eventsForSummary(0).filter((e) => e.kind === "keepalive.skip").map((e) => JSON.parse(e.payload));
  assert.ok(skips.some((s) => s.threadId === "small" && s.reason === "context-small"));
  assert.ok(skips.some((s) => s.threadId === "unknown-ctx" && s.reason === "context-unknown"));
  assert.ok(skips.some((s) => s.threadId === "busy" && s.reason === "thread-busy"));
  assert.ok(skips.some((s) => s.threadId === "cold-t" && s.reason === "cache-expired"));
});

test("§36.12 (10,24) summary dedupe/truncation/no-network and architect project scoping", () => {
  const store = makeStore();
  store.setThreadRole("c1", "orchestrator", "owner");
  store.setThreadRole("c2", "orchestrator", "owner");
  store.setThreadRole("arch", "architect", "owner");
  store.keepAliveUpsert({ thread_id: "c1", role: "orchestrator", project_id: "project-a" }, T0);
  store.keepAliveUpsert({ thread_id: "c2", role: "orchestrator", project_id: "project-b" }, T0);
  store.keepAliveUpsert({ thread_id: "arch", role: "architect", project_id: "project-a" }, T0);

  store.insertTask({ taskKey: "A-1", projectId: "project-a", coordinatorThreadId: "c1", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  store.transitionTask({ taskKey: "A-1", expectedNode: "start", expectedStatus: "queued", toNode: "start", toStatus: "blocked", actor: "orchestrator", reason: "old" }, T0);
  const oldTrId = store.maxTaskTransitionId();
  const oldEvId = store.maxEventId();

  store.insertTask({ taskKey: "A-2", projectId: "project-a", coordinatorThreadId: "c1", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0 + 1);
  store.transitionTask({ taskKey: "A-2", expectedNode: "start", expectedStatus: "queued", toNode: "start", toStatus: "blocked", actor: "orchestrator", reason: "limit-3" }, T0 + 2);
  store.recordTaskEvent("release.published", { coordinatorThreadId: "c1", taskKey: "A-2", sha: "abcdef123" }, T0 + 3);
  store.recordTaskEvent("delegation.failed", { coordinatorThreadId: "c2", taskKey: "B-1", reason: "other-coord" }, T0 + 4);

  const sum = buildKeepAliveSummary(store, "c1", "orchestrator", { summaryEventId: oldEvId, summaryTransitionId: oldTrId, lastPingAt: null }, t);
  assert.equal(sum.lines.filter((l) => l.includes("A-2") && l.includes("limit-3")).length, 1, "task.blocked + transition deduped");
  assert.ok(sum.lines.some((l) => l.includes("release published (abcdef1)")));
  assert.ok(!sum.lines.some((l) => l.includes("A-1")));
  assert.ok(!sum.lines.some((l) => l.includes("B-1")));

  const archSum = buildKeepAliveSummary(store, "arch", "architect", { summaryEventId: oldEvId, summaryTransitionId: oldTrId, lastPingAt: null }, t);
  assert.ok(archSum.lines.every((l) => l.startsWith("@thread:c1 ")));
  assert.ok(!archSum.lines.some((l) => l.includes("B-1")));

  for (let i = 0; i < 25; i++) {
    store.recordTaskEvent("delegation.done", { coordinatorThreadId: "c1", taskKey: `M-${i}` }, T0 + 10 + i);
  }
  const trunc = buildKeepAliveSummary(store, "c1", "orchestrator", { summaryEventId: sum.newSummaryEventId, summaryTransitionId: sum.newSummaryTransitionId, lastPingAt: null }, t);
  assert.equal(trunc.lines.length, 21);
  assert.ok(trunc.lines[20]!.includes("5"));
});

test("§36.12 (24) architect sleeps when only other project works, stays warm when own coordinator has no profile", async () => {
  const ctx = createCtx({
    profiles: { pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } },
  });
  ctx.store.setThreadRole("arch", "architect", "owner");
  ctx.addThread("arch", { providerId: "pa", projectId: "project-a" });
  ctx.addEvents("arch", [ev(1, "turn/completed", T0, {}, "ta")]);

  ctx.store.setThreadRole("coord-no-prof", "orchestrator", "owner");
  ctx.addThread("coord-no-prof", { providerId: "prov-none", projectId: "project-a" });
  ctx.addEvents("coord-no-prof", [ev(1, "turn/completed", T0, {}, "tc")]);
  ctx.store.insertTask({ taskKey: "NP-1", projectId: "project-a", coordinatorThreadId: "coord-no-prof", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);

  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("arch")?.mode, "warm");
  assert.equal(ctx.sends.length, 1);

  const ctx2 = createCtx({
    profiles: { pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } },
  });
  ctx2.store.setThreadRole("arch2", "architect", "owner");
  ctx2.addThread("arch2", { providerId: "pa", projectId: "project-a" });
  ctx2.addEvents("arch2", [ev(1, "turn/completed", T0, {}, "ta2")]);
  ctx2.store.setThreadRole("coord-b", "orchestrator", "owner");
  ctx2.addThread("coord-b", { providerId: "pa", projectId: "project-b" });
  ctx2.addEvents("coord-b", [ev(1, "turn/completed", T0, {}, "tb")]);
  ctx2.store.insertTask({ taskKey: "OB-1", projectId: "project-b", coordinatorThreadId: "coord-b", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);

  ctx2.advance(55 * MIN);
  await ctx2.service.keepAlivePass();
  assert.equal(ctx2.store.keepAliveGet("arch2")?.mode, "asleep");
});

test("§36.12 (11,34,35) L1 edge cases, compactOnSleep:false on L1, zero-spend stage 2", async () => {
  // 84% -> warm ping, 85%+350k -> limit (not size), 95%+350k -> zero-spend skip
  const ctx84 = createCtx({ usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 84, resetsAt: null }] } } });
  seedWarm(ctx84, "coord", T0);
  ctx84.store.insertTask({ taskKey: "X-84", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  ctx84.advance(50 * MIN);
  await ctx84.service.keepAliveUsageRefresh();
  ctx84.advance(5 * MIN);
  await ctx84.service.keepAlivePass();
  assert.equal(ctx84.sends.length, 1);
  assert.ok(ctx84.store.eventsForSummary(0).some((e) => e.kind === "keepalive.ping" && e.payload.includes('"usedPercent":84')));

  const ctx85Big = createCtx({ usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 85, resetsAt: null }] } } });
  seedWarm(ctx85Big, "coord", T0);
  ctx85Big.contexts.set("coord", 350000);
  await ctx85Big.service.keepAliveUsageRefresh();
  ctx85Big.advance(5 * MIN);
  await ctx85Big.service.keepAlivePass();
  assert.equal(ctx85Big.compacts.length, 0, "before due L1 stage 1 stays warm with 0 compacts");
  assert.equal(ctx85Big.store.keepAliveGet("coord")?.mode, "warm");
  ctx85Big.advance(50 * MIN);
  await ctx85Big.service.keepAliveUsageRefresh();
  await ctx85Big.service.keepAlivePass();
  assert.equal(ctx85Big.compacts.length, 1);
  assert.equal(ctx85Big.store.keepAliveGet("coord")?.mode, "asleep");
  assert.ok(ctx85Big.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"limit"')));

  // Test 34: compactOnSleep: false at 85%
  const ctxNoCompact = createCtx({
    profiles: { pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: 300000, compactOnSleep: false } },
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 85, resetsAt: null }] } },
  });
  seedWarm(ctxNoCompact, "coord", T0);
  ctxNoCompact.store.insertTask({ taskKey: "X-34", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  await ctxNoCompact.service.keepAliveUsageRefresh();
  ctxNoCompact.advance(5 * MIN);
  await ctxNoCompact.service.keepAlivePass();
  assert.equal(ctxNoCompact.compacts.length + ctxNoCompact.sends.length, 0);
  assert.equal(ctxNoCompact.store.keepAliveGet("coord")?.mode, "warm", "before due stays warm");
  ctxNoCompact.advance(50 * MIN);
  await ctxNoCompact.service.keepAliveUsageRefresh();
  await ctxNoCompact.service.keepAlivePass();
  assert.equal(ctxNoCompact.compacts.length + ctxNoCompact.sends.length, 0);
  assert.equal(ctxNoCompact.store.keepAliveGet("coord")?.mode, "asleep");
  assert.ok(ctxNoCompact.store.eventsForSummary(0).some((e) => e.kind === "keepalive.sleep" && e.payload.includes('"compactRequested":false')));

  // Test 35: stage 2 throwing send/compact never calls them across 0, 30, 55, 120 min, then wakes on owner turn
  const ctx95 = createCtx({ usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 95, resetsAt: null }] } } });
  seedWarm(ctx95, "coord", T0);
  ctx95.contexts.set("coord", 350000);
  ctx95.store.insertTask({ taskKey: "X-35", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  await ctx95.service.keepAliveUsageRefresh();
  ctx95.setSendError(new Error("must not call send"));
  ctx95.setCompactError(new Error("must not call compact"));
  await ctx95.service.keepAlivePass();
  ctx95.advance(30 * MIN);
  await ctx95.service.keepAlivePass();
  ctx95.advance(15 * MIN);
  await ctx95.service.keepAliveUsageRefresh();
  ctx95.advance(10 * MIN);
  await ctx95.service.keepAlivePass();
  assert.equal(ctx95.store.keepAliveGet("coord")?.mode, "asleep");
  ctx95.advance(65 * MIN);
  await ctx95.service.keepAlivePass();
  assert.equal(ctx95.store.eventsForSummary(0).filter((e) => e.kind === "keepalive.skip").length, 1);

  const wakeAt = ctx95.now() + 1000;
  ctx95.advance(1000);
  ctx95.addEvents("coord", [
    request(2, wakeAt, "owner back", "req-35"),
    ev(3, "turn/input/accepted", wakeAt + 1, { clientRequestId: "req-35" }, "turn-35"),
    ev(4, "turn/completed", wakeAt + 2, { status: "completed" }, "turn-35"),
  ]);
  await ctx95.service.keepAlivePass();
  assert.equal(ctx95.store.keepAliveGet("coord")?.mode, "warm");
  ctx95.setUsage({ pa: { status: "ok", windows: [{ label: "w", usedPercent: 95, resetsAt: null }] } });
  ctx95.advance(6 * MIN);
  await ctx95.service.keepAliveUsageRefresh();
  await ctx95.service.keepAlivePass();
  assert.equal(ctx95.store.eventsForSummary(0).filter((e) => e.kind === "keepalive.skip").length, 2);
});

test("§36.12 (12,29,40) L3 threshold 85% vs 84%, missing/model windows, resetsAt ISO/null/invalid", async () => {
  const isoReset = "2026-12-06T02:48:36.000Z";
  const resetMs = Date.parse(isoReset);
  const base = resetMs - 30 * MIN;
  const ctx = createCtx({
    now: base,
    usage: { pa: { status: "ok", windows: [{ label: "weekly", usedPercent: 86, resetsAt: isoReset }] } },
  });
  seedWarm(ctx, "coord", base - 55 * MIN);
  ctx.options.set("coord", { model: "model-z" });
  ctx.store.insertTask({ taskKey: "X-40", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, base);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  const st = ctx.store.keepAliveGet("coord")!;
  assert.equal(st.sleep_resets_at, resetMs);
  assert.equal(typeof st.sleep_resets_at, "number");

  // 1ms before resetMs -> no L3
  ctx.advance(30 * MIN - 1);
  ctx.setUsage({ pa: { status: "ok", windows: [{ label: "weekly", usedPercent: 10, resetsAt: isoReset }] } });
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0);

  // At exact resetMs with 85% -> no L3; with 84% -> L3!
  ctx.advance(1);
  ctx.setUsage({ pa: { status: "ok", windows: [{ label: "weekly", usedPercent: 85, resetsAt: isoReset }] } });
  ctx.advance(5 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "85% is not strictly < 85%");

  ctx.setUsage({ pa: { status: "ok", windows: [
    { label: "weekly", usedPercent: 10, resetsAt: isoReset },
    { label: "cap", usedPercent: 95, resetsAt: null, model: "model-z" },
  ] } });
  ctx.advance(5 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "model-scoped window at 95% blocks L3 even with provider-only profile");

  ctx.setUsage({ pa: { status: "ok", windows: [
    { label: "weekly", usedPercent: 84, resetsAt: isoReset },
    { label: "cap", usedPercent: 84, resetsAt: null, model: "model-z" },
  ] } });
  ctx.advance(5 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");

  // Invalid resetsAt (including numeric) produces null and error in status without numeric string bug
  const badCtx = createCtx({
    usage: { pa: { status: "ok", windows: [{ label: "weekly", usedPercent: 90, resetsAt: 1795900000000 as unknown as string }] } },
  });
  seedWarm(badCtx, "coord", T0);
  await badCtx.service.keepAliveUsageRefresh();
  assert.ok(badCtx.service.getUsageErrors().some((e) => e.includes("resetsAt: invalid")));
  const status = getKeepAliveStatus(badCtx.store, JSON.stringify({ enabled: true }), JSON.stringify({ pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } }), badCtx.service.getUsageErrors());
  assert.ok(status.errors.some((e) => e.includes("resetsAt: invalid")));
});

test("§36.12 (15,16,22,25,28) ping-in-flight, stuck guard, markRead, race cancel & provider switch", async () => {
  const ctx = createCtx();
  seedWarm(ctx, "coord", T0);
  ctx.store.insertTask({ taskKey: "X-R", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  assert.equal(ctx.store.keepAliveGet("coord")?.ping_in_flight, 1);

  // Even if turn/completed exists in journal, before onThreadIdle no second ping
  ctx.addEvents("coord", [ev(2, "turn/completed", ctx.now() + 100, { status: "completed" }, "t-ping")]);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);

  // While active at 10:01 min -> stuck guard does NOT clear
  ctx.threads.get("coord")!.status = "active";
  ctx.advance(10 * MIN + 1000);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("coord")?.ping_in_flight, 1);

  // Idle at >10 min -> stuck guard clears flag & emits ping-stuck without sending
  ctx.threads.get("coord")!.status = "idle";
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("coord")?.ping_in_flight, 0);
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.skip" && e.payload.includes("ping-stuck")));

  // Test 22: markRead only when read and no changes
  const mrCtx = createCtx();
  seedWarm(mrCtx, "read-t", T0);
  mrCtx.store.insertTask({ taskKey: "MR-1", projectId: "project-a", coordinatorThreadId: "read-t", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  mrCtx.advance(55 * MIN);
  await mrCtx.service.keepAlivePass();
  mrCtx.advance(1000);
  mrCtx.addEvents("read-t", [ev(2, "turn/completed", mrCtx.now(), { status: "completed" }, "t-mr")]);
  await mrCtx.service.onThreadIdle({ id: "read-t" });
  assert.deepEqual(mrCtx.markReads, ["read-t"]);

  const unreadCtx = createCtx();
  seedWarm(unreadCtx, "unread-t", T0);
  unreadCtx.threads.get("unread-t")!.lastReadAt = T0 - 10;
  unreadCtx.threads.get("unread-t")!.latestAttentionAt = T0;
  unreadCtx.store.insertTask({ taskKey: "MR-2", projectId: "project-a", coordinatorThreadId: "unread-t", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  unreadCtx.advance(55 * MIN);
  await unreadCtx.service.keepAlivePass();
  unreadCtx.advance(1000);
  unreadCtx.addEvents("unread-t", [ev(2, "turn/completed", unreadCtx.now(), { status: "completed" }, "t-unr")]);
  await unreadCtx.service.onThreadIdle({ id: "unread-t" });
  assert.equal(unreadCtx.markReads.length, 0);

  // Test 25 & 28: race cancel on new owner turn and on providerId change, plus L3 independent dedupe after warm fail
  const raceCtx = createCtx();
  seedWarm(raceCtx, "coord", T0);
  raceCtx.store.insertTask({ taskKey: "RC-1", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  raceCtx.advance(55 * MIN);
  raceCtx.setGetHook((id, count) => {
    if (id === "coord" && count === 2) {
      raceCtx.threads.get("coord")!.providerId = "prov-other";
    }
  });
  await raceCtx.service.keepAlivePass();
  assert.equal(raceCtx.sends.length, 0, "provider change on final get cancels send");

  // L3 dedupe independent from failed warm send
  const l3Ctx = createCtx({ usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 10, resetsAt: null }] } } });
  seedWarm(l3Ctx, "coord", T0);
  l3Ctx.store.insertTask({ taskKey: "L3-1", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  l3Ctx.advance(55 * MIN);
  l3Ctx.setSendError(new Error("warm fail"));
  await l3Ctx.service.keepAlivePass();
  assert.equal(l3Ctx.store.keepAliveGet("coord")?.last_ping_turn_end, T0);
  l3Ctx.setSendError(null);
  l3Ctx.setUsage({ pa: { status: "ok", windows: [{ label: "w", usedPercent: 86, resetsAt: null }] } });
  l3Ctx.advance(1000);
  await l3Ctx.service.keepAliveUsageRefresh();
  // simulate new turnEnd and sleep via L1, or force sleep with previous failed warm ping turnEnd
  l3Ctx.store.keepAliveUpsert({ thread_id: "coord", role: "orchestrator", mode: "asleep", asleep_at: l3Ctx.now(), sleep_reason: "limit", sleep_window: "w", sleep_resets_at: null }, l3Ctx.now());
  l3Ctx.advance(5 * MIN);
  l3Ctx.setUsage({ pa: { status: "ok", windows: [{ label: "w", usedPercent: 20, resetsAt: null }] } });
  await l3Ctx.service.keepAliveUsageRefresh();
  await l3Ctx.service.keepAlivePass();
  assert.equal(l3Ctx.sends.length, 1, "first L3 sends despite prior failed warm send on same turnEnd");
});

test("§36.12 (27) 100 cold threads do not starve 1 warm thread from context budget", async () => {
  const ctx = createCtx({
    profiles: { "pa/current": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } },
  });
  for (let i = 0; i < 100; i++) {
    const id = `cold-${i}`;
    ctx.store.setThreadRole(id, "orchestrator", "owner");
    ctx.addThread(id, { providerId: "pa" });
    ctx.addEvents(id, [ev(1, "turn/completed", T0 - 90 * MIN, {}, `tc-${i}`)]);
  }
  ctx.store.setThreadRole("warm-1", "orchestrator", "owner");
  ctx.addThread("warm-1", { providerId: "pa" });
  ctx.snapshotModels.set("warm-1", "current");
  ctx.addEvents("warm-1", [ev(1, "turn/completed", T0, {}, "tw-1")]);
  ctx.store.insertTask({ taskKey: "W-1", projectId: "project-a", coordinatorThreadId: "warm-1", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);

  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.sends.map((s) => s.threadId), ["warm-1"]);
  assert.deepEqual(ctx.contextCalls, ["warm-1"]);
});

test("§36.12 (18) lesson 8 resets state on re-enable and skips pre-install history", async () => {
  const ctx = createCtx();
  seedWarm(ctx, "coord", T0 - 150 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length + ctx.compacts.length, 0);

  ctx.setKeepAliveRaw(JSON.stringify({ enabled: false }));
  await ctx.service.keepAlivePass();
  ctx.setKeepAliveRaw(JSON.stringify({ enabled: true }));
  ctx.advance(60 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("coord")?.turn_end_at, T0 - 150 * MIN);
  assert.equal(ctx.sends.length + ctx.compacts.length, 0);
});

test("§36.12 (26,30,36,37,38,39) compaction correlation, negative outcomes, paginated journal, live service tail, episode close", async () => {
  // Test 39 + Refinements 1 & 2: live BB 0.50.1 journal shape + tail + episode close + compact_pre_seq journal_seq
  const ctx = createCtx();
  seedWarm(ctx, "coord", T0);
  ctx.contexts.set("coord", 350000);
  ctx.store.insertTask({ taskKey: "X-39", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);

  const tReq = ctx.now() + 1000;
  ctx.addEvents("coord", [
    compactRequest(2, tReq, "R-live"),
    ev(3, "turn/started", tReq + 10, {}, "X-turn"),
    ev(4, "item/started", tReq + 20, { item: { type: "contextCompaction" } }, "X-turn"),
    ev(5, "turn/input/accepted", tReq + 30, { clientRequestId: "R-live" }, "X-turn"),
    ev(6, "thread/compacted", tReq + 40, {}, "X-turn"),
    ev(7, "turn/completed", tReq + 10_000, { status: "completed" }, "X-turn"),
  ]);
  ctx.advance(10_000);
  await ctx.service.onThreadIdle({ id: "coord" });

  let st = ctx.store.keepAliveGet("coord")!;
  assert.equal(st.turn_end_at, T0);
  assert.equal(st.compact_requested_at, null);
  assert.deepEqual(JSON.parse(st.episode_request_ids!), ["R-live"]);

  // Service tail at +64s without request or accepted
  const tailStart = tReq + 74_000;
  ctx.advance(64_000);
  ctx.addEvents("coord", [
    ev(8, "turn/started", tailStart, {}, "Y-tail"),
    ev(9, "item/completed", tailStart + 500, { item: { type: "agentMessage", text: "Context compacted" } }, "Y-tail"),
    ev(10, "turn/completed", tailStart + 1000, { status: "completed" }, "Y-tail"),
  ]);
  await ctx.service.onThreadIdle({ id: "coord" });
  st = ctx.store.keepAliveGet("coord")!;
  assert.equal(st.turn_end_at, T0, "tail does not move turnEnd");
  assert.equal(st.last_event_at, T0, "tail does not move last_event_at");

  // Still 350k inside [due, cold) at T0 + 57m -> 0 repeated L2 compacts; warm ping fires
  ctx.advance(57 * MIN - (ctx.now() - T0));
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  assert.equal(ctx.sends.length, 1);

  // Real owner turn O + background turn W after tail -> closes episode_pre_seq=null, counts W, keeps R-live excluded forever
  const oAt = ctx.now() + 2000;
  ctx.advance(2000);
  ctx.addEvents("coord", [
    request(11, oAt, "next task", "O-req"),
    ev(12, "turn/started", oAt + 10, {}, "Z-turn"),
    ev(13, "turn/input/accepted", oAt + 20, { clientRequestId: "O-req" }, "Z-turn"),
    ev(14, "turn/completed", oAt + 1000, { status: "completed" }, "Z-turn"),
  ]);
  await ctx.service.onThreadIdle({ id: "coord" });
  st = ctx.store.keepAliveGet("coord")!;
  assert.equal(st.episode_pre_seq, null, "episode_pre_seq closed after countable non-candidate turn");
  assert.equal(st.turn_end_at, oAt + 1000);

  const wAt = oAt + 5000;
  ctx.addEvents("coord", [
    ev(15, "turn/started", wAt, {}, "W-bg"),
    ev(16, "turn/completed", wAt + 1000, { status: "completed" }, "W-bg"),
  ]);
  await ctx.service.onThreadIdle({ id: "coord" });
  assert.equal(ctx.store.keepAliveGet("coord")?.turn_end_at, wAt + 1000);

  // Verify R-live is never treated as real request even after episode closed and sleeping
  const epCtx = createCtx();
  seedWarm(epCtx, "coord", T0);
  epCtx.store.insertTask({ taskKey: "X-EP", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  epCtx.contexts.set("coord", 350000);
  epCtx.advance(55 * MIN);
  await epCtx.service.keepAlivePass();
  assert.equal(epCtx.compacts.length, 1);
  const rAt = epCtx.now() + 1000;
  epCtx.addEvents("coord", [
    compactRequest(2, rAt, "R-live"),
    ev(3, "turn/input/accepted", rAt + 10, { clientRequestId: "R-live" }, "X-t"),
    ev(4, "thread/compacted", rAt + 20, {}, "X-t"),
    ev(5, "turn/completed", rAt + 30, { status: "completed" }, "X-t"),
  ]);
  await epCtx.service.onThreadIdle({ id: "coord" });
  epCtx.advance(5000);
  const o2At = epCtx.now();
  epCtx.addEvents("coord", [
    request(6, o2At, "owner", "O2"),
    ev(7, "turn/input/accepted", o2At + 10, { clientRequestId: "O2" }, "Z-t"),
    ev(8, "turn/completed", o2At + 20, { status: "completed" }, "Z-t"),
  ]);
  await epCtx.service.onThreadIdle({ id: "coord" });
  assert.equal(epCtx.store.keepAliveGet("coord")?.episode_pre_seq, null);
  epCtx.store.keepAliveUpsert({ thread_id: "coord", role: "orchestrator", mode: "asleep", asleep_at: rAt - 1, journal_seq: "1" }, epCtx.now());
  epCtx.journal.set("coord", (epCtx.journal.get("coord") ?? []).filter((e) => e.seq <= 5));
  await epCtx.service.keepAlivePass();
  assert.equal(epCtx.store.keepAliveGet("coord")?.mode, "asleep", "R-live must never wake after episode close");

  // Test 26 + 36 + 37 + 38: paginated >50 events, owner O beside /compact R, foreign compaction ignored, 2 candidates
  const pCtx = createCtx();
  seedWarm(pCtx, "coord", T0);
  pCtx.store.insertTask({ taskKey: "X-PG", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  pCtx.contexts.set("coord", 350000);
  pCtx.advance(55 * MIN);
  await pCtx.service.keepAlivePass();
  assert.equal(pCtx.compacts.length, 1);
  const baseAt = pCtx.now();
  const filler: JE[] = [];
  for (let i = 2; i <= 55; i++) {
    filler.push(ev(i, "item/completed", baseAt + i, { item: { type: "agentMessage", text: "filler" } }, "A-owner"));
  }
  pCtx.addEvents("coord", [
    ...filler,
    request(56, baseAt + 60, "owner alongside", "O-beside"),
    compactRequest(57, baseAt + 61, "R-paginated"),
    ev(58, "turn/started", baseAt + 62, {}, "A-owner"),
    ev(59, "turn/input/accepted", baseAt + 63, { clientRequestId: "O-beside" }, "A-owner"),
    ev(60, "item/completed", baseAt + 64, { item: { type: "contextCompaction" } }, "A-owner"),
    ev(61, "turn/completed", baseAt + 65, { status: "completed" }, "A-owner"),
  ]);
  await pCtx.service.keepAlivePass();
  assert.notEqual(pCtx.store.keepAliveGet("coord")?.compact_requested_at, null, "foreign auto-compaction in A-owner does not confirm");

  pCtx.addEvents("coord", [
    ev(62, "turn/started", baseAt + 70, {}, "B-compact"),
    ev(63, "turn/input/accepted", baseAt + 71, { clientRequestId: "R-paginated" }, "B-compact"),
    ev(64, "thread/compacted", baseAt + 72, {}, "B-compact"),
    ev(65, "turn/completed", baseAt + 73, { status: "completed" }, "B-compact"),
  ]);
  await pCtx.service.keepAlivePass();
  assert.equal(pCtx.store.keepAliveGet("coord")?.compact_requested_at, null);
  assert.ok(pCtx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"outcome":"confirmed"')));
  assert.equal(await pCtx.service.computeTurnEnd("coord", pCtx.store.keepAliveGet("coord")!), baseAt + 65);

  // Test 30 negative outcomes + Test 38 two candidates timeout
  for (const variant of ["turn-failed", "turn-interrupted", "not-confirmed", "rejected", "timeout", "two-candidates", "thread-failed", "call-throws"] as const) {
    const nCtx = createCtx();
    seedWarm(nCtx, "coord", T0);
    if (variant === "call-throws") nCtx.setCompactError(new Error("busy"));
    nCtx.advance(55 * MIN);
    await nCtx.service.keepAlivePass();
    const at = nCtx.now();
    assert.equal(nCtx.store.keepAliveGet("coord")?.mode, "asleep");
    assert.equal(nCtx.store.keepAliveGet("coord")?.journal_seq, "1", "journal_seq initialized to compact_pre_seq");
    if (variant === "call-throws") {
      assert.equal(nCtx.store.keepAliveGet("coord")?.compact_requested_at, null);
      nCtx.advance(1000);
      nCtx.addEvents("coord", [request(2, nCtx.now(), "wake", "req-w")]);
      await nCtx.service.keepAlivePass();
      assert.equal(nCtx.store.keepAliveGet("coord")?.mode, "warm");
      continue;
    }
    if (variant === "two-candidates") {
      nCtx.addEvents("coord", [
        compactRequest(2, at + 1, "R1"),
        compactRequest(3, at + 2, "R2"),
        ev(4, "turn/input/accepted", at + 3, { clientRequestId: "R1" }, "T1"),
        ev(5, "thread/compacted", at + 4, {}, "T1"),
      ]);
      await nCtx.service.keepAlivePass();
      assert.equal(nCtx.store.keepAliveGet("coord")?.compact_request_id, null);
      nCtx.advance(15 * MIN);
      await nCtx.service.keepAlivePass();
      assert.ok(nCtx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"error":"timeout"')));
      continue;
    }
    nCtx.addEvents("coord", [compactRequest(2, at + 1, "R-neg")]);
    if (variant === "rejected") {
      nCtx.addEvents("coord", [ev(3, "client/turn/rejected", at + 2, { requestId: "R-neg" })]);
      await nCtx.service.keepAlivePass();
    } else if (variant === "thread-failed") {
      await nCtx.service.onThreadFailed({ id: "coord" });
    } else if (variant === "timeout") {
      nCtx.advance(15 * MIN - 1);
      await nCtx.service.keepAlivePass();
      assert.notEqual(nCtx.store.keepAliveGet("coord")?.compact_requested_at, null);
      nCtx.advance(1);
      await nCtx.service.keepAlivePass();
    } else {
      const status = variant === "turn-failed" ? "failed" : variant === "turn-interrupted" ? "interrupted" : "completed";
      nCtx.addEvents("coord", [
        ev(3, "turn/input/accepted", at + 2, { clientRequestId: "R-neg" }, "T-neg"),
        ev(4, "turn/completed", at + 3, { status }, "T-neg"),
      ]);
      await nCtx.service.keepAlivePass();
    }
    assert.equal(nCtx.store.keepAliveGet("coord")?.compact_requested_at, null);
    assert.ok(nCtx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes(`"error":"${variant}"`)));
    nCtx.advance(1000);
    nCtx.addEvents("coord", [request(10, nCtx.now(), "owner wake", "req-wake-neg")]);
    await nCtx.service.keepAlivePass();
    assert.equal(nCtx.store.keepAliveGet("coord")?.mode, "warm");
  }
});

test("§36.12 (17,20) watchdog idle_since preservation and compactionReminders suppression", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  let nowMs = T0;
  const sends: Array<{ threadId: string; text: string }> = [];
  const journal = new Map<string, JE[]>();
  const dtos = new Map<string, WatchdogThreadDto & KeepAliveThreadDto>();
  const mockThreads = {
    get: async ({ threadId }: { threadId: string }) => ({ ...dtos.get(threadId)! }),
    context: async () => ({ usage: { usedTokens: 150000 } }),
    defaultExecutionOptions: async () => ({ model: "m1" }),
    compact: async ({ threadId }: { threadId: string }) => {
      const arr = journal.get(threadId) ?? [];
      arr.push(ev(arr.length + 1, "thread/compacted", nowMs, {}, "tc"));
      journal.set(threadId, arr);
      return {};
    },
    markRead: async () => ({}),
    send: async (args: { threadId: string; mode: string; input: Array<{ text?: string }> }) => {
      sends.push({ threadId: args.threadId, text: args.input[0]?.text ?? "" });
      return {};
    },
    queuedMessages: { list: async () => [] },
    events: {
      list: async (args: { threadId: string; order?: "asc" | "desc"; types?: readonly string[]; limit?: string; afterSeq?: string }) => {
        let rows = [...(journal.get(args.threadId) ?? [])];
        if (args.afterSeq != null) rows = rows.filter((e) => e.seq > Number(args.afterSeq));
        if (args.types?.length) rows = rows.filter((e) => args.types!.includes(e.type));
        rows.sort((a, b) => args.order === "desc" ? b.seq - a.seq : a.seq - b.seq);
        if (args.limit != null) rows = rows.slice(0, Number(args.limit));
        return rows;
      },
    },
    stop: async () => ({}),
    output: async () => ({ output: null }),
    update: async () => ({}),
  };
  const watchdogDeps: WatchdogDeps = {
    store,
    bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) },
    threads: mockThreads as never,
    loadPolicy: async () => ({ policy: { version: 1, levels: {}, routes: {} }, errors: [], warnings: [], unavailableRoutes: [] }),
    dispatch: async () => ({ ok: true }) as never,
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: async (fn) => fn(),
    now: () => nowMs,
  };
  const watchdog = createWatchdog(watchdogDeps);
  const keepAlive = new KeepAliveService({
    store,
    threads: mockThreads as never,
    trackerTaskClosed: watchdog.trackerTaskClosed,
    keepAliveRaw: () => JSON.stringify({ enabled: true }),
    cacheProfilesRaw: () => JSON.stringify({
      pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 },
    }),
    t,
    now: () => nowMs,
  });

  store.metaSet("keepalive_enabled_last", "true");
  store.metaSet("keepalive_installed_at", String(T0 - 60 * MIN));
  store.setThreadRole("coord", "orchestrator", "owner");
  store.insertTask({ taskKey: "W-17", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  dtos.set("coord", {
    id: "coord", status: "idle", parentThreadId: null, providerId: "pa", projectId: "project-a",
    queuedMessageCount: 0, archivedAt: null, deletedAt: null, lastReadAt: T0, latestAttentionAt: T0,
  });
  journal.set("coord", [ev(1, "turn/completed", T0, { status: "completed" }, "t0")]);
  const idleAnchor = T0 + 10 * MIN;
  store.coordinatorWatchdogPatch("coord", { last_activity_at: T0, idle_since: idleAnchor, nudge_count: 0 });

  nowMs = T0 + 55 * MIN;
  await keepAlive.keepAlivePass(nowMs);
  assert.equal(sends.length, 1);
  assert.equal(store.keepAlivePingInFlight("coord"), true);

  await watchdog.onThreadActive({ ...dtos.get("coord")!, status: "active" });
  assert.equal(store.coordinatorWatchdogGet("coord")?.idle_since, idleAnchor, "onThreadActive preserves idle_since while ping_in_flight");

  nowMs += 1000;
  journal.get("coord")!.push(ev(2, "turn/completed", nowMs, { status: "completed" }, "t-p"));
  await watchdog.onThreadIdle(dtos.get("coord")!);
  assert.equal(store.coordinatorWatchdogGet("coord")?.idle_since, idleAnchor, "watchdog.onThreadIdle preserves idle_since");
  assert.equal(store.keepAlivePingInFlight("coord"), true, "cleared strictly after watchdog.onThreadIdle");
  await keepAlive.onThreadIdle({ id: "coord" });
  assert.equal(store.keepAlivePingInFlight("coord"), false);
  assert.equal(store.coordinatorWatchdogGet("coord")?.last_activity_at, T0);
  assert.equal(store.coordinatorWatchdogGet("coord")?.nudge_count, 0);

  // Test 20: compactionReminders skips keepalive compaction
  store.metaSet("keepalive_compact:coord", String(nowMs));
  journal.get("coord")!.push(ev(3, "thread/compacted", nowMs + 500, {}, "tc"));
  await watchdog.reconcile();
  assert.equal(sends.length, 1, "compactionReminders must not send after keepalive compaction");
});

test("§36.12 (41) one usageLimits({ refresh: true }) per pass, cached only for providers with profile, expiry & error resilience", async () => {
  const ctx = createCtx({
    profiles: { pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } },
    usage: {
      pa: { status: "ok", windows: [{ label: "w", usedPercent: 50, resetsAt: null }] },
      pb: { status: "ok", windows: [{ label: "w", usedPercent: 99, resetsAt: null }] },
    },
  });
  seedWarm(ctx, "coord-a", T0);
  ctx.store.setThreadRole("coord-b", "orchestrator", "owner");
  ctx.addThread("coord-b", { providerId: "pb" });
  ctx.addEvents("coord-b", [ev(1, "turn/completed", T0, {}, "tb")]);

  await ctx.service.keepAlivePass();
  assert.equal(ctx.usageCalls.length, 0, "keepAlivePass must never call usageLimits");
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 1);
  assert.deepEqual(ctx.usageCalls[0], { refresh: true, providerId: undefined, hasSignal: true });
  assert.ok(ctx.service.getUsageCache()?.pa);
  assert.equal(ctx.service.getUsageCache()?.pb, undefined);

  // At t + 15m still fresh; at t + 15m + 1ms stale (usedPercent null)
  const ctx2 = createCtx({
    profiles: { pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } },
    usage: { pa: { status: "ok", windows: [{ label: "w", usedPercent: 50, resetsAt: null }] } },
  });
  seedWarm(ctx2, "coord-a", T0);
  ctx2.store.insertTask({ taskKey: "X-41", projectId: "project-a", coordinatorThreadId: "coord-a", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  ctx2.advance(40 * MIN);
  await ctx2.service.keepAliveUsageRefresh();
  const fetchedAt = ctx2.service.getUsageCache()!.pa!.fetchedAt;
  ctx2.advance(fetchedAt + 15 * MIN + 1 - ctx2.now());
  await ctx2.service.keepAlivePass();
  assert.ok(ctx2.store.eventsForSummary(0).some((e) => e.kind === "keepalive.ping" && e.payload.includes('"usedPercent":null')));

  // Error preserves previous usageCache without fallback call
  ctx.setUsage(null);
  ctx.advance(5 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 2);
  assert.ok(ctx.service.getUsageCache()?.pa, "previous cache entry kept on error");

  // No profiled threads -> 0 calls
  const noProf = createCtx({ profiles: {} });
  seedWarm(noProf, "coord-b", T0);
  noProf.threads.get("coord-b")!.providerId = "pb";
  await noProf.service.keepAlivePass();
  await noProf.service.keepAliveUsageRefresh();
  assert.equal(noProf.usageCalls.length, 0);
});

test("review #4881: limit-asleep thread whose profile was removed from accepted cacheProfiles — no L3 message, profile_key NULL, no usageLimits", async () => {
  const asleepAt = T0;
  const ctx = createCtx({
    profiles: {},
    usage: { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 10, resetsAt: null }] } },
  });
  ctx.store.setThreadRole("coord", "orchestrator", "owner");
  ctx.addThread("coord");
  ctx.store.insertTask({ taskKey: "X-4881", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, asleepAt);
  ctx.store.keepAliveUpsert({
    thread_id: "coord", role: "orchestrator", mode: "asleep", asleep_at: asleepAt,
    sleep_reason: "limit", sleep_window: "five-hour", sleep_resets_at: asleepAt + 10 * MIN,
    turn_end_at: asleepAt - MIN, profile_key: "pa", journal_seq: "0",
  }, asleepAt);
  // The window has reset (fresh snapshot after asleep_at, everything far below the threshold).
  ctx.service.setUsageCache({
    pa: { status: "ok", fetchedAt: asleepAt + 11 * MIN, windows: [
      { label: "five-hour", key: "five-hour", usedPercent: 10, resetsAtMs: asleepAt + 10 * MIN },
    ] },
  });
  ctx.advance(11 * MIN);

  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 0, "a stale profile_key of a removed provider does not trigger usageLimits");

  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "no limit-reset message without a profile (§36.1 п.2, §36.4 rule 3)");
  assert.equal(ctx.compacts.length, 0);
  const state = ctx.store.keepAliveGet("coord")!;
  assert.equal(state.profile_key, null, "profile_key reset to NULL");
  assert.equal(ctx.store.eventsForSummary(0).filter((e) => e.kind.startsWith("keepalive.")).length, 0, "rule 3: no events");

  // Later passes and refreshes stay silent too.
  ctx.advance(10 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.usageCalls.length, 0);
  assert.equal(ctx.sends.length, 0);
});

test("review #4881: usageLimits is one call per refresh even with two profiled providers", async () => {
  const ctx = createCtx({
    profiles: {
      "prov-alpha": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 },
      "prov-beta": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 },
    },
    usage: {
      "prov-alpha": { status: "ok", windows: [{ label: "w", usedPercent: 10, resetsAt: null }] },
      "prov-beta": { status: "ok", windows: [{ label: "w", usedPercent: 20, resetsAt: null }] },
      "prov-gamma": { status: "ok", windows: [{ label: "w", usedPercent: 30, resetsAt: null }] },
    },
  });
  for (const [id, prov] of [["coord-a", "prov-alpha"], ["coord-b", "prov-beta"]] as const) {
    ctx.store.setThreadRole(id, "orchestrator", "owner");
    ctx.addThread(id, { providerId: prov });
    ctx.addEvents(id, [ev(1, "turn/completed", T0, {}, `t-${id}`)]);
  }
  await ctx.service.keepAlivePass();
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 1);
  assert.deepEqual(ctx.usageCalls[0], { refresh: true, providerId: undefined, hasSignal: true });
  const cache = ctx.service.getUsageCache()!;
  assert.deepEqual(Object.keys(cache).sort(), ["prov-alpha", "prov-beta"]);
});

test("review #4881: status texts are localized via keepalive.status.* (§18.1)", () => {
  const store = makeStore();
  store.keepAliveUpsert({ thread_id: "no-prof", role: "orchestrator", profile_key: null }, T0);
  store.keepAliveUpsert({ thread_id: "sleepy", role: "orchestrator", profile_key: "pa", mode: "asleep", sleep_reason: "limit", asleep_at: T0 }, T0);
  store.keepAliveUpsert({ thread_id: "warm", role: "architect", profile_key: "pa", mode: "warm", turn_end_at: T0, context_tokens: 200000 }, T0);
  const profiles = JSON.stringify({ pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 } });
  const byId = (lang: "ru" | "en") => Object.fromEntries(
    getKeepAliveStatus(store, JSON.stringify({ enabled: true }), profiles, [], createT(lang)).threads.map((x) => [x.threadId, x.statusText]),
  );
  const en = byId("en");
  assert.equal(en["no-prof"], "no profile");
  assert.match(en["sleepy"]!, /^asleep until limit reset since \d\d:\d\d$/);
  assert.match(en["warm"]!, /^warm until \d\d:\d\d$/);
  const ru = byId("ru");
  assert.equal(ru["no-prof"], "без профиля");
  assert.match(ru["sleepy"]!, /^спит до сброса лимита с \d\d:\d\d$/);
  assert.match(ru["warm"]!, /^тёплый до \d\d:\d\d$/);
  assert.equal(createT("en")("keepalive.status.header"), "keepalive:");
});

test("review #4902: asleep thread with a model-only profile wakes on an owner turn — model from the threads.context() snapshot", async () => {
  const fastOnly = { "pa/fast": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: 300000, compactOnSleep: true } };
  const ctx = createCtx({ profiles: fastOnly });
  seedWarm(ctx, "coord", T0);
  // defaultExecutionOptions → null; the model is known only from the snapshot.
  ctx.snapshotModels.set("coord", "fast");

  // No open work → sleeps with the model-only profile.
  ctx.advance(25 * MIN);
  await ctx.service.keepAlivePass();
  let state = ctx.store.keepAliveGet("coord")!;
  assert.equal(state.mode, "asleep");
  assert.equal(state.profile_key, "pa/fast");

  // The owner removes the profile → profile_key NULL (§36.4 rule 3).
  ctx.setCacheProfilesRaw(JSON.stringify({}));
  ctx.advance(MIN);
  await ctx.service.keepAlivePass();
  state = ctx.store.keepAliveGet("coord")!;
  assert.equal(state.mode, "asleep");
  assert.equal(state.profile_key, null);

  // The profile comes back and the owner writes → the thread wakes within 2 passes.
  ctx.setCacheProfilesRaw(JSON.stringify(fastOnly));
  ctx.advance(MIN);
  ctx.addEvents("coord", [request(10, ctx.now(), "continue", "req-owner")]);
  const contextCallsBefore = ctx.contextCalls.length;
  // No open work, so after waking the thread may fall asleep again on a later
  // pass — check the state right after the pass that wakes it.
  for (let pass = 0; pass < 2; pass++) {
    await ctx.service.keepAlivePass();
    state = ctx.store.keepAliveGet("coord")!;
    if (state.mode !== "asleep") break;
  }
  assert.notEqual(state.mode, "asleep", "owner turn wakes the thread (rule 6а)");
  assert.equal(state.profile_key, "pa/fast", "profile_key restored from the snapshot model");
  assert.ok(ctx.contextCalls.length > contextCallsBefore, "the snapshot was read");
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.wake" && e.payload.includes('"reason":"turn"')));
});

// ---------------------------------------------------------------------------
// §36.12 п.42: the shared budget of 20 threads.context() reads per pass,
// including the sleep branch (§36.6 п.2 cases «а», «б», «в»).
// ---------------------------------------------------------------------------

const P42 = { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 };
const P42_FAST = { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 };

function seedAsleep42(
  ctx: ReturnType<typeof createCtx>,
  id: string,
  opts: { profileKey: string | null; reason: "limit" | "no-open-work"; asleepAt: number; openWork: boolean; contextCheckedAt?: number | null },
) {
  const turnEnd = opts.asleepAt - 10 * MIN;
  ctx.store.setThreadRole(id, "orchestrator", "owner");
  ctx.addThread(id, { providerId: "prov-alpha" });
  ctx.addEvents(id, [ev(1, "turn/completed", turnEnd, { status: "completed" }, `t-${id}`)]);
  if (opts.openWork) {
    ctx.store.insertTask({ taskKey: `K-${id}`, projectId: "project-a", coordinatorThreadId: id, route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, opts.asleepAt - 20 * MIN);
  }
  ctx.store.keepAliveUpsert({
    thread_id: id, role: "orchestrator", project_id: "project-a", project_checked_at: ctx.now(),
    mode: "asleep", asleep_at: opts.asleepAt, sleep_reason: opts.reason,
    sleep_window: opts.reason === "limit" ? "five-hour" : null, sleep_resets_at: null,
    turn_end_at: turnEnd, last_event_at: turnEnd, profile_key: opts.profileKey, journal_seq: "1",
    ...(opts.contextCheckedAt != null ? { context_checked_at: opts.contextCheckedAt } : {}),
  }, opts.asleepAt);
}

/** Fresh limits snapshot: both windows reset; one carries `model` (§36.6 п.3г). */
function setResetUsage42(ctx: ReturnType<typeof createCtx>) {
  ctx.service.setUsageCache({
    "prov-alpha": { status: "ok", fetchedAt: ctx.now() - MIN, windows: [
      { label: "five-hour", key: "five-hour", usedPercent: 10, resetsAtMs: null },
      { label: "cap", key: "cap", usedPercent: 10, resetsAtMs: null, model: "fast" },
    ] },
  });
}

function limitResetSends(ctx: ReturnType<typeof createCtx>) {
  const header = t("keepalive.limitResetHeader");
  return ctx.sends.filter((s) => s.text.includes(header));
}

function wakeLimitResetThreads(ctx: ReturnType<typeof createCtx>) {
  return ctx.store.eventsForSummary(0)
    .filter((e) => e.kind === "keepalive.wake" && e.payload.includes('"reason":"limit-reset"'))
    .map((e) => (JSON.parse(e.payload) as { threadId: string }).threadId);
}

test("§36.12 (42) L3: 25 limit-asleep threads — 20 snapshot reads and 20 limit-reset messages, the other 5 first on the next pass", async () => {
  const ctx = createCtx({ profiles: { "prov-alpha": P42 } });
  const ids = Array.from({ length: 25 }, (_, i) => `l3-${String(i).padStart(2, "0")}`);
  ids.forEach((id, i) => {
    seedAsleep42(ctx, id, { profileKey: "prov-alpha", reason: "limit", asleepAt: T0 - 30 * MIN - i * 1000, openWork: true });
    ctx.snapshotModels.set(id, "fast");
  });
  setResetUsage42(ctx);

  await ctx.service.keepAlivePass();
  const pass1Reads = [...ctx.contextCalls];
  assert.equal(pass1Reads.length, 20, "exactly 20 threads.context() calls on the first pass");
  assert.equal(new Set(pass1Reads).size, 20, "one read per thread");
  const sent1 = limitResetSends(ctx).map((s) => s.threadId);
  assert.equal(sent1.length, 20, "exactly 20 keepalive.limitReset messages");
  assert.deepEqual([...sent1].sort(), [...pass1Reads].sort(), "only threads with a read snapshot get the message");
  assert.deepEqual(wakeLimitResetThreads(ctx).sort(), [...pass1Reads].sort());
  const deferred = ids.filter((id) => !pass1Reads.includes(id));
  assert.equal(deferred.length, 5);
  for (const id of deferred) {
    const st = ctx.store.keepAliveGet(id)!;
    assert.equal(st.mode, "asleep", `${id} stays asleep`);
    assert.equal(st.sleep_reason, "limit", `${id} keeps sleep_reason=limit`);
    assert.equal(st.last_limit_reset_sleep_at, null, `${id}: L3 not decided`);
  }

  ctx.advance(MIN);
  ctx.contextCalls.length = 0;
  await ctx.service.keepAlivePass();
  assert.deepEqual([...ctx.contextCalls].sort(), [...deferred].sort(), "the 5 deferred threads are read first, 5 calls");
  const sent2 = limitResetSends(ctx).map((s) => s.threadId).slice(20);
  assert.deepEqual([...sent2].sort(), [...deferred].sort(), "exactly 5 more limit-reset messages");
  assert.equal(limitResetSends(ctx).length, 25, "no repeat message to the 20 already woken threads");
});

test("§36.12 (42) sleep-branch profile re-selection: 25 asleep threads — ≤20 reads, the rest keep profile_key until the next pass", async () => {
  const ctx = createCtx({ profiles: { "prov-alpha/fast": P42_FAST } });
  const ids = Array.from({ length: 25 }, (_, i) => `rs-${String(i).padStart(2, "0")}`);
  ids.forEach((id, i) => {
    // Half with NULL, half with another provider's key.
    seedAsleep42(ctx, id, { profileKey: i % 2 ? "prov-beta" : null, reason: "no-open-work", asleepAt: T0 - 30 * MIN - i * 1000, openWork: false });
    ctx.snapshotModels.set(id, "fast");
  });

  await ctx.service.keepAlivePass();
  const pass1Reads = [...ctx.contextCalls];
  assert.ok(pass1Reads.length <= 20, `at most 20 reads, got ${pass1Reads.length}`);
  assert.equal(pass1Reads.length, 20);
  for (const id of pass1Reads) assert.equal(ctx.store.keepAliveGet(id)!.profile_key, "prov-alpha/fast");
  const deferred = ids.filter((id) => !pass1Reads.includes(id));
  assert.equal(deferred.length, 5);
  for (const id of deferred) {
    const i = ids.indexOf(id);
    assert.equal(ctx.store.keepAliveGet(id)!.profile_key, i % 2 ? "prov-beta" : null, `${id}: profile_key neither changed nor reset`);
  }
  assert.equal(ctx.store.eventsForSummary(0).filter((e) => e.kind.startsWith("keepalive.")).length, 0, "no events");

  ctx.advance(MIN);
  ctx.contextCalls.length = 0;
  await ctx.service.keepAlivePass();
  assert.deepEqual([...ctx.contextCalls].sort(), [...deferred].sort(), "the 5 deferred threads are read on the next pass");
  for (const id of deferred) assert.equal(ctx.store.keepAliveGet(id)!.profile_key, "prov-alpha/fast");
});

test("§36.12 (42) mix: 10 L3 + 10 sleep re-selection + 10 warm rule-10 + 1 busy model-profile thread — ≤20 reads, busy read counts", async () => {
  const ctx = createCtx({ profiles: { "prov-alpha": P42, "prov-alpha/fast": P42_FAST } });
  // The busy thread first, with NULL context_checked_at — it lands in pass 1.
  const busy = "busy";
  ctx.store.setThreadRole(busy, "orchestrator", "owner");
  ctx.addThread(busy, { providerId: "prov-alpha", status: "running" });
  ctx.snapshotModels.set(busy, "fast");
  ctx.addEvents(busy, [ev(1, "turn/completed", T0 - 26 * MIN, { status: "completed" }, "t-busy")]);

  const l3 = Array.from({ length: 10 }, (_, i) => `mx-l3-${i}`);
  const rs = Array.from({ length: 10 }, (_, i) => `mx-rs-${i}`);
  const warm = Array.from({ length: 10 }, (_, i) => `mx-warm-${i}`);
  l3.forEach((id, i) => {
    seedAsleep42(ctx, id, { profileKey: "prov-alpha", reason: "limit", asleepAt: T0 - 30 * MIN - i * 1000, openWork: true, contextCheckedAt: 1 });
    ctx.snapshotModels.set(id, "fast");
  });
  rs.forEach((id, i) => {
    seedAsleep42(ctx, id, { profileKey: "prov-beta", reason: "no-open-work", asleepAt: T0 - 30 * MIN - i * 1000, openWork: false, contextCheckedAt: 1 });
    ctx.snapshotModels.set(id, "fast");
  });
  warm.forEach((id) => {
    const turnEnd = T0 - 10 * MIN;
    ctx.store.setThreadRole(id, "orchestrator", "owner");
    ctx.addThread(id, { providerId: "prov-alpha" });
    ctx.options.set(id, { model: "slow" }); // model known → profile "prov-alpha", no rule-8 read
    ctx.contexts.set(id, 500); // context-small: stays warm, re-read every pass
    ctx.addEvents(id, [ev(1, "turn/completed", turnEnd, { status: "completed" }, `t-${id}`)]);
    ctx.store.keepAliveUpsert({
      thread_id: id, role: "orchestrator", project_id: "project-a", project_checked_at: ctx.now(),
      mode: "warm", warm_since: turnEnd, turn_end_at: turnEnd, last_event_at: turnEnd,
      journal_seq: "1", context_checked_at: 1,
    }, turnEnd);
  });
  setResetUsage42(ctx);

  await ctx.service.keepAlivePass();
  const pass1Reads = [...ctx.contextCalls];
  assert.equal(pass1Reads.length, 20, "the shared budget caps the pass at 20 reads");
  assert.equal(new Set(pass1Reads).size, pass1Reads.length, "one read per thread");
  assert.ok(pass1Reads.includes(busy), "the busy thread's rule-8 read is in the budget");
  assert.equal(ctx.store.keepAliveGet(busy)!.profile_key, "prov-alpha/fast");
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.skip" && e.payload.includes(`"threadId":"${busy}"`) && e.payload.includes('"reason":"thread-busy"')));
  const all = [busy, ...l3, ...rs, ...warm];
  const deferred = all.filter((id) => !pass1Reads.includes(id));
  assert.equal(deferred.length, 11);
  for (const id of deferred.filter((x) => l3.includes(x))) {
    assert.equal(ctx.store.keepAliveGet(id)!.mode, "asleep");
    assert.ok(!limitResetSends(ctx).some((s) => s.threadId === id), `${id}: L3 deferred`);
  }
  for (const id of deferred.filter((x) => rs.includes(x))) {
    assert.equal(ctx.store.keepAliveGet(id)!.profile_key, "prov-beta", `${id}: profile not decided yet`);
  }

  ctx.advance(MIN);
  ctx.contextCalls.length = 0;
  await ctx.service.keepAlivePass();
  assert.ok(ctx.contextCalls.length <= 20, `≤20 reads on pass 2, got ${ctx.contextCalls.length}`);
  assert.deepEqual([...ctx.contextCalls.slice(0, deferred.length)].sort(), [...deferred].sort(), "deferred threads get the budget first");
});

test("§36.12 (42) one read per thread: sleep re-selection to a model-less key reuses the snapshot for L3; warm rule 8 reuses it on rule 10", async () => {
  const ctx = createCtx({ profiles: { "prov-alpha": P42, "prov-alpha/fast": P42_FAST } });
  seedAsleep42(ctx, "sleeper", { profileKey: "prov-beta", reason: "limit", asleepAt: T0 - 30 * MIN, openWork: true });
  ctx.snapshotModels.set("sleeper", "slow"); // → model-less key "prov-alpha"
  setResetUsage42(ctx);

  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.contextCalls, ["sleeper"], "exactly 1 threads.context() call for the sleeper");
  assert.equal(ctx.store.keepAliveGet("sleeper")!.profile_key, "prov-alpha");
  assert.equal(limitResetSends(ctx).length, 1, "L3 decided from the same snapshot");

  const warmCtx = createCtx({ profiles: { "prov-alpha/fast": P42_FAST } });
  warmCtx.store.setThreadRole("warm", "orchestrator", "owner");
  warmCtx.addThread("warm", { providerId: "prov-alpha" });
  warmCtx.snapshotModels.set("warm", "fast");
  warmCtx.addEvents("warm", [ev(1, "turn/completed", T0, { status: "completed" }, "t-warm")]);
  warmCtx.store.insertTask({ taskKey: "W-42", projectId: "project-a", coordinatorThreadId: "warm", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  warmCtx.advance(25 * MIN);
  await warmCtx.service.keepAlivePass();
  assert.deepEqual(warmCtx.contextCalls, ["warm"], "rule-8 snapshot reused on rule 10");
  assert.equal(warmCtx.sends.length, 1, "the warm ping is sent");
});

// ---------------------------------------------------------------------------
// PLUG-504 acceptance criteria P1..P4
// ---------------------------------------------------------------------------

test("PLUG-504 (P1) L2 size compaction fires strictly in [due, cold) without hardcoded minutes and ignores interrupted turns before due", async () => {
  const cases = [
    { name: "45/5", providerId: "prov-45", ttlMinutes: 45, marginMinutes: 5, dueMin: 40, coldMin: 45 },
    { name: "60/10", providerId: "prov-60", ttlMinutes: 60, marginMinutes: 10, dueMin: 50, coldMin: 60 },
  ] as const;

  for (const c of cases) {
    // Profile omits compactAtTokens -> parseCacheProfiles default 700000
    const profiles = {
      [c.providerId]: {
        ttlMinutes: c.ttlMinutes,
        marginMinutes: c.marginMinutes,
        minContextTokens: 1000,
        maxWarmHours: 12,
      },
    };

    // (a) 650000 < default 700000 -> 0 compacts at due, regular warm ping
    const below = createCtx({ profiles });
    below.store.setThreadRole("coord-below", "orchestrator", "owner");
    below.addThread("coord-below", { providerId: c.providerId });
    below.addEvents("coord-below", [ev(1, "turn/completed", T0, { status: "completed" }, "t-below")]);
    below.store.insertTask({
      taskKey: `P1A-${c.ttlMinutes}`, projectId: "project-a", coordinatorThreadId: "coord-below",
      route: "feature", level: "simple", priority: 1, confirmationMode: "auto",
    }, T0);
    below.contexts.set("coord-below", 650000);
    below.advance(c.dueMin * MIN);
    await below.service.keepAlivePass();
    assert.equal(below.compacts.length, 0, `${c.name}: 650k < 700k default must not trigger L2`);
    assert.equal(below.sends.length, 1, `${c.name}: 650k at due sends warm ping`);

    // (b)-(c) 750000 >= 700000: 0 compacts/sends before due (5s, 1m, due-1s) for both completed & interrupted;
    // exactly 1 compact (reason: size, mode: warm) at due, and no repeat on same turnEnd.
    for (const status of ["completed", "interrupted"] as const) {
      const ctx = createCtx({ profiles });
      const id = `coord-${c.ttlMinutes}-${status}`;
      ctx.store.setThreadRole(id, "orchestrator", "owner");
      ctx.addThread(id, { providerId: c.providerId });
      ctx.addEvents(id, [ev(1, "turn/completed", T0, { status }, `t-${status}`)]);
      ctx.store.insertTask({
        taskKey: `P1B-${c.ttlMinutes}-${status}`, projectId: "project-a", coordinatorThreadId: id,
        route: "feature", level: "simple", priority: 1, confirmationMode: "auto",
      }, T0);
      ctx.contexts.set(id, 750000);

      for (const offsetMs of [5_000, MIN, c.dueMin * MIN - 1_000]) {
        ctx.advance(T0 + offsetMs - ctx.now());
        await ctx.service.keepAlivePass();
        assert.equal(ctx.compacts.length, 0, `${c.name} (${status}) at +${offsetMs}ms: 0 compacts before due`);
        assert.equal(ctx.sends.length, 0, `${c.name} (${status}) at +${offsetMs}ms: 0 sends before due`);
      }

      // Exactly at due -> 1 L2 compact (reason: size), mode stays warm, 0 sends
      ctx.advance(T0 + c.dueMin * MIN - ctx.now());
      await ctx.service.keepAlivePass();
      assert.equal(ctx.compacts.length, 1, `${c.name} (${status}): 1 L2 compact at due`);
      assert.equal(ctx.sends.length, 0, `${c.name} (${status}): no ping on L2 tick`);
      assert.equal(ctx.store.keepAliveGet(id)?.mode, "warm");
      assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"size"')));

      // Repeat pass at same turnEnd -> 0 additional compacts
      ctx.advance(10_000);
      await ctx.service.keepAlivePass();
      assert.equal(ctx.compacts.length, 1, `${c.name} (${status}): no repeat L2 for same turnEnd`);
    }

    // (d) 750000 at now >= cold without prior pass in [due, cold) -> 0 compacts, cache-expired skip
    const coldCtx = createCtx({ profiles });
    coldCtx.store.setThreadRole("coord-cold", "orchestrator", "owner");
    coldCtx.addThread("coord-cold", { providerId: c.providerId });
    coldCtx.addEvents("coord-cold", [ev(1, "turn/completed", T0, { status: "completed" }, "t-cold")]);
    coldCtx.store.insertTask({
      taskKey: `P1D-${c.ttlMinutes}`, projectId: "project-a", coordinatorThreadId: "coord-cold",
      route: "feature", level: "simple", priority: 1, confirmationMode: "auto",
    }, T0);
    coldCtx.contexts.set("coord-cold", 750000);
    coldCtx.advance(c.coldMin * MIN);
    await coldCtx.service.keepAlivePass();
    assert.equal(coldCtx.compacts.length, 0, `${c.name}: 0 compacts at now >= cold`);
    assert.equal(coldCtx.sends.length, 0);
    assert.ok(coldCtx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.skip" && e.payload.includes('"reason":"cache-expired"')));
  }
});

test("PLUG-504 (P2) visible root Class B threads without human turn compact once before sleep, ignore L3, and stay quiet after waking on owner turn", async () => {
  const variants: Array<{ id: string; role?: string; source?: "owner" | "hook"; expectedRole: string }> = [
    { id: "root-exec", role: "executor", source: "owner", expectedRole: "executor" },
    { id: "root-aud", role: "auditor", source: "hook", expectedRole: "auditor" },
    { id: "root-res", role: "researcher", source: "hook", expectedRole: "researcher" },
    { id: "root-none", role: "none", source: "hook", expectedRole: "none" },
    { id: "root-no-row", expectedRole: "none" },
  ];

  // Part 1: without human turn -> [due, cold) warm compaction before sleep;
  // Wake on the next owner turn, recording last_human_turn_at without sending a ping.
  for (const v of variants) {
    const ctx = createCtx();
    if (v.role && v.source) ctx.store.setThreadRole(v.id, v.role, v.source);
    ctx.addThread(v.id, { providerId: "pa" });
    ctx.contexts.set(v.id, 800000);
    ctx.addEvents(v.id, [ev(1, "turn/completed", T0, { status: "completed" }, "t-1")]);

    // (a) Before onThreadIdle, keepAlivePass ignores Class B completely
    ctx.advance(55 * MIN);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.store.keepAliveGet(v.id), null, `${v.id}: untouched before onThreadIdle`);
    assert.equal(ctx.compacts.length + ctx.sends.length, 0);

    // Reset clock to T0 + 1m and register via onThreadIdle
    const fresh = createCtx();
    if (v.role && v.source) fresh.store.setThreadRole(v.id, v.role, v.source);
    fresh.addThread(v.id, { providerId: "pa" });
    fresh.contexts.set(v.id, 800000);
    fresh.addEvents(v.id, [ev(1, "turn/completed", T0, { status: "completed" }, "t-1")]);

    // (b) onThreadIdle registers Class B in keepalive_state as warm (no human request -> last_human_turn_at is null)
    await fresh.service.onThreadIdle({ id: v.id });
    const reg = fresh.store.keepAliveGet(v.id);
    assert.ok(reg, `${v.id}: registered after onThreadIdle`);
    assert.equal(reg.mode, "warm");
    assert.equal(reg.role, v.expectedRole);
    assert.equal(reg.last_human_turn_at, null, `${v.id}: no human request in journal -> last_human_turn_at is null`);

    // (c) Before due (even at 800k tokens): 0 compacts, 0 sends
    fresh.advance(54 * MIN);
    await fresh.service.keepAlivePass();
    assert.equal(fresh.compacts.length, 0, `${v.id}: 0 compacts before due`);
    assert.equal(fresh.sends.length, 0, `${v.id}: 0 sends before due`);

    // (d) In [due, cold) without human turn: 1 warm compact (no-open-work), mode = asleep, 0 sends
    fresh.advance(MIN);
    await fresh.service.keepAlivePass();
    assert.equal(fresh.compacts.length, 1, `${v.id}: 1 warm compact at due`);
    assert.equal(fresh.sends.length, 0, `${v.id}: 0 pings without human turn`);
    const asleepState = fresh.store.keepAliveGet(v.id)!;
    assert.equal(asleepState.mode, "asleep");
    assert.equal(asleepState.sleep_reason, "no-open-work");
    assert.ok(fresh.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"no-open-work"')));

    // Confirm compaction in journal + idle
    const cAt = fresh.now() + 1000;
    fresh.advance(2000);
    fresh.addEvents(v.id, [
      compactRequest(2, cAt, `req-c1-${v.id}`),
      ev(3, "turn/input/accepted", cAt + 10, { clientRequestId: `req-c1-${v.id}` }, "turn-c1"),
      ev(4, "thread/compacted", cAt + 20, {}, "turn-c1"),
      ev(5, "turn/completed", cAt + 30, { status: "completed" }, "turn-c1"),
    ]);
    await fresh.service.onThreadIdle({ id: v.id });
    assert.equal(fresh.store.keepAliveGet(v.id)?.mode, "asleep", `${v.id}: compact turn does not wake`);

    // (f) Next real owner turn wakes back to warm, records last_human_turn_at,
    // and stays warm without sending or compacting in the next [due, cold) window.
    fresh.contexts.set(v.id, 150_000);
    fresh.advance(10 * MIN);
    const ownerReqAt = fresh.now();
    const ownerEndAt = ownerReqAt + 2000;
    fresh.addEvents(v.id, [
      request(10, ownerReqAt, "next session", `req-owner-${v.id}`),
      ev(11, "turn/input/accepted", ownerReqAt + 100, { clientRequestId: `req-owner-${v.id}` }, "turn-owner-2"),
      ev(12, "turn/completed", ownerEndAt, { status: "completed" }, "turn-owner-2"),
    ]);
    fresh.advance(2000);
    await fresh.service.onThreadIdle({ id: v.id });
    const woken = fresh.store.keepAliveGet(v.id)!;
    assert.equal(woken.mode, "warm", `${v.id}: wakes on next owner turn`);
    assert.equal(woken.turn_end_at, ownerEndAt);
    assert.equal(woken.last_human_turn_at, ownerReqAt, `${v.id}: owner wake updates last_human_turn_at`);
    assert.ok(fresh.store.eventsForSummary(0).some((e) => e.kind === "keepalive.wake" && e.payload.includes('"reason":"turn"')));

    fresh.advance(55 * MIN);
    await fresh.service.keepAlivePass();
    assert.equal(fresh.compacts.length, 1, `${v.id}: no sleep compaction in Phase 1 after owner wake`);
    assert.equal(fresh.sends.length, 0, `${v.id}: no ping after owner wake`);
    assert.equal(fresh.store.keepAliveGet(v.id)?.mode, "warm");
  }

  // Part 2 (d + e): L1 stage 1 at 88% fires strictly inside [due, cold) -> 1 compact (reason: limit), asleep;
  // limit reset to 5% -> 0 L3 sends, stays asleep, 0 usageLimits calls while asleep.
  for (const v of variants) {
    const resetAtIso = new Date(T0 + 80 * MIN).toISOString();
    const ctx = createCtx({
      usage: { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 88, resetsAt: resetAtIso }] } },
    });
    if (v.role && v.source) ctx.store.setThreadRole(v.id, v.role, v.source);
    ctx.addThread(v.id, { providerId: "pa" });
    ctx.contexts.set(v.id, 800000);
    ctx.addEvents(v.id, [ev(1, "turn/completed", T0, { status: "completed" }, "t-l1")]);

    await ctx.service.onThreadIdle({ id: v.id });
    ctx.advance(10 * MIN);
    await ctx.service.keepAliveUsageRefresh();
    assert.equal(ctx.usageCalls.length, 1, `${v.id}: warm Class B fetches usage`);
    await ctx.service.keepAlivePass();

    assert.equal(ctx.compacts.length, 0, `${v.id}: L1 stage 1 must NOT compact before due`);
    assert.equal(ctx.store.keepAliveGet(v.id)?.mode, "warm");

    ctx.advance(45 * MIN);
    await ctx.service.keepAliveUsageRefresh();
    const usageCallsBeforeSleep = ctx.usageCalls.length;
    await ctx.service.keepAlivePass();

    assert.equal(ctx.compacts.length, 1, `${v.id}: L1 stage 1 compacts inside [due, cold) at 88%`);
    assert.equal(ctx.sends.length, 0, `${v.id}: 0 sends on L1`);
    const st = ctx.store.keepAliveGet(v.id)!;
    assert.equal(st.mode, "asleep");
    assert.equal(st.sleep_reason, "limit");
    assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"limit"')));

    // After reset time with 5% usage: asleep Class B does NOT trigger usageLimits and NEVER gets L3
    ctx.advance(30 * MIN);
    ctx.setUsage({ pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 5, resetsAt: resetAtIso }] } });
    await ctx.service.keepAliveUsageRefresh();
    assert.equal(ctx.usageCalls.length, usageCallsBeforeSleep, `${v.id}: asleep Class B with sleep_reason=limit does not poll usageLimits`);

    // Even if cache already has fresh 5% snapshot (e.g. refreshed for another thread), Class B gets 0 L3 sends
    ctx.service.setUsageCache({
      pa: { status: "ok", fetchedAt: ctx.now(), windows: [{ label: "five-hour", key: "five-hour", usedPercent: 5, resetsAtMs: Date.parse(resetAtIso) }] },
    });
    await ctx.service.keepAlivePass();
    assert.equal(ctx.sends.length, 0, `${v.id}: Class B never receives L3`);
    assert.equal(ctx.store.keepAliveGet(v.id)?.mode, "asleep");
  }
});

test("PLUG-504 (P3) all 7 child, hidden, delegated, helper and plugin-originated thread traits are strictly rejected", async () => {
  type TraitCase = {
    name: string;
    setup: (ctx: ReturnType<typeof createCtx>, id: string) => void;
    mutateAfterRegister: (ctx: ReturnType<typeof createCtx>, id: string) => void;
  };

  const traits: TraitCase[] = [
    {
      name: "visibility:hidden",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "none", "hook");
        ctx.addThread(id, { visibility: "hidden" });
      },
      mutateAfterRegister: (ctx, id) => { ctx.threads.get(id)!.visibility = "hidden"; },
    },
    {
      name: "parentThreadId",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "executor", "owner");
        ctx.addThread(id, { parentThreadId: "t-parent" });
      },
      mutateAfterRegister: (ctx, id) => { ctx.threads.get(id)!.parentThreadId = "t-parent"; },
    },
    {
      name: "sourceThreadId",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "executor", "owner");
        ctx.addThread(id, { sourceThreadId: "t-src" });
      },
      mutateAfterRegister: (ctx, id) => { ctx.threads.get(id)!.sourceThreadId = "t-src"; },
    },
    {
      name: "originPluginId",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "none", "hook");
        ctx.addThread(id, { originPluginId: "orchestrator" });
      },
      mutateAfterRegister: (ctx, id) => { ctx.threads.get(id)!.originPluginId = "orchestrator"; },
    },
    {
      name: "thread_roles.source=delegate (architect)",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "architect", "delegate");
        ctx.addThread(id);
      },
      mutateAfterRegister: (ctx, id) => { ctx.store.setThreadRole(id, "architect", "delegate"); },
    },
    {
      name: "delegations row",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "executor", "owner");
        ctx.addThread(id);
        const del = ctx.store.insert({
          taskKey: "P3-DEL", projectId: "project-a", coordinatorThreadId: "coord-x",
          level: "simple", route: "feature", preset: "p", provider: "pa", now: T0,
        });
        ctx.store.setThreadInfo(del.id, id);
      },
      mutateAfterRegister: (ctx, id) => {
        const del = ctx.store.insert({
          taskKey: "P3-DEL-2", projectId: "project-a", coordinatorThreadId: "coord-x",
          level: "simple", route: "feature", preset: "p", provider: "pa", now: T0,
        });
        ctx.store.setThreadInfo(del.id, id);
      },
    },
    {
      name: "helpers row",
      setup: (ctx, id) => {
        ctx.store.setThreadRole(id, "researcher", "hook");
        ctx.addThread(id);
        const h = ctx.store.insertHelperChecked({
          callerThreadId: "coord-x", coordinatorThreadId: "coord-x", projectId: "project-a", preset: "p",
        }, { perCaller: 3 });
        ctx.store.setHelperThread(h.id, id);
      },
      mutateAfterRegister: (ctx, id) => {
        const h = ctx.store.insertHelperChecked({
          callerThreadId: "coord-x", coordinatorThreadId: "coord-x", projectId: "project-a", preset: "p",
        }, { perCaller: 3 });
        ctx.store.setHelperThread(h.id, id);
      },
    },
  ];

  for (const tr of traits) {
    // 1) Fresh thread with negative trait -> rejected in onThreadIdle & keepAlivePass
    const ctx = createCtx();
    const id = `rej-${tr.name.replace(/[^a-z0-9]/gi, "-")}`;
    tr.setup(ctx, id);
    ctx.contexts.set(id, 800000);
    ctx.addEvents(id, [ev(1, "turn/completed", T0, { status: "completed" }, "t-1")]);

    const localOk = resolveLocalRootRole(ctx.store, id) != null;
    const dtoOk = isVisibleRootDto(ctx.threads.get(id));
    assert.equal(localOk && dtoOk, false, `${tr.name}: two-stage predicate must reject`);

    await ctx.service.onThreadIdle({ id });
    ctx.advance(55 * MIN);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.compacts.length, 0, `${tr.name}: 0 compacts`);
    assert.equal(ctx.sends.length, 0, `${tr.name}: 0 sends`);
    assert.equal(ctx.store.keepAliveGet(id), null, `${tr.name}: no keepalive_state row`);

    // 2) Pre-existing row before negative trait appears -> deleted via keepAliveDelete
    const existing = createCtx();
    const id2 = `pre-${tr.name.replace(/[^a-z0-9]/gi, "-")}`;
    existing.store.setThreadRole(id2, "executor", "owner");
    existing.addThread(id2);
    existing.contexts.set(id2, 800000);
    existing.addEvents(id2, [ev(1, "turn/completed", T0, { status: "completed" }, "t-1")]);
    await existing.service.onThreadIdle({ id: id2 });
    assert.ok(existing.store.keepAliveGet(id2), `${tr.name}: row created while valid`);

    tr.mutateAfterRegister(existing, id2);
    existing.advance(55 * MIN);
    await existing.service.keepAlivePass();
    assert.equal(existing.compacts.length, 0, `${tr.name}: 0 compacts after mutation`);
    assert.equal(existing.sends.length, 0, `${tr.name}: 0 sends after mutation`);
    assert.equal(existing.store.keepAliveGet(id2), null, `${tr.name}: existing row deleted via keepAliveDelete`);
  }
});

test("PLUG-504 (P4) historical and asleep Class B threads spend zero get/context calls and onThreadGone removes state", async () => {
  const ctx = createCtx({
    usage: { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 10, resetsAt: null }] } },
  });
  const getCalls: string[] = [];
  ctx.setGetHook((id) => getCalls.push(id));

  // 300 historical thread_roles rows with role = "none", source = "hook"
  for (let i = 0; i < 300; i++) {
    const id = `hist-none-${i}`;
    ctx.store.setThreadRole(id, "none", "hook");
    ctx.addThread(id);
    ctx.addEvents(id, [ev(1, "turn/completed", T0, { status: "completed" }, `th-${i}`)]);
  }

  // 50 asleep visible Class B threads in keepalive_state (compact_requested_at = null)
  for (let i = 0; i < 50; i++) {
    const id = `asleep-b-${i}`;
    ctx.store.setThreadRole(id, "none", "hook");
    ctx.addThread(id);
    ctx.store.keepAliveUpsert({
      thread_id: id, role: "none", project_id: "project-a", profile_key: "pa",
      mode: "asleep", asleep_at: T0 - 10 * MIN, sleep_reason: i % 2 === 0 ? "limit" : "no-open-work",
      sleep_window: i % 2 === 0 ? "five-hour" : null, turn_end_at: T0 - 65 * MIN, journal_seq: "1",
    }, T0 - 10 * MIN);
  }

  // (d) keepAliveUsageRefresh does NOT poll usageLimits for asleep Class B threads (even sleep_reason = "limit")
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 0, "asleep Class B threads must not trigger usageLimits");

  // 1 warm coordinator with open work
  seedWarm(ctx, "coord-warm", T0);
  ctx.store.insertTask({
    taskKey: "P4-1", projectId: "project-a", coordinatorThreadId: "coord-warm",
    route: "feature", level: "simple", priority: 1, confirmationMode: "auto",
  }, T0);

  // (a) keepAlivePass spends 0 get and 0 context calls on 300 historical + 50 asleep threads; coord-warm pings on pass 1
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.deepEqual(getCalls.filter((id) => id !== "coord-warm"), [], "0 threads.get() for 300 historical + 50 asleep");
  assert.deepEqual(ctx.contextCalls, ["coord-warm"], "only coord-warm uses context budget");
  assert.deepEqual(ctx.sends.map((s) => s.threadId), ["coord-warm"]);

  // (c) onThreadGone removes state immediately (thread.archived / thread.deleted)
  assert.ok(ctx.store.keepAliveGet("asleep-b-0"));
  assert.ok(ctx.store.keepAliveGet("coord-warm"));
  await ctx.service.onThreadGone({ id: "asleep-b-0" });
  await ctx.service.onThreadGone({ id: "coord-warm" });
  await ctx.service.onThreadGone({ id: "nonexistent-thread" });
  assert.equal(ctx.store.keepAliveGet("asleep-b-0"), null);
  assert.equal(ctx.store.keepAliveGet("coord-warm"), null);

  // (b) Tie-breaker priority at equal context_checked_at: orchestrator -> architect -> Class B
  const prio = createCtx();
  for (let i = 0; i < 10; i++) {
    const id = `o-${i}`;
    prio.store.setThreadRole(id, "orchestrator", "owner");
    prio.addThread(id);
    prio.contexts.set(id, 500);
    prio.addEvents(id, [ev(1, "turn/completed", T0, { status: "completed" }, `to-${i}`)]);
  }
  for (let i = 0; i < 10; i++) {
    const id = `a-${i}`;
    prio.store.setThreadRole(id, "architect", "owner");
    prio.addThread(id);
    prio.contexts.set(id, 500);
    prio.addEvents(id, [ev(1, "turn/completed", T0, { status: "completed" }, `ta-${i}`)]);
  }
  for (let i = 0; i < 5; i++) {
    const id = `b-${i}`;
    prio.store.setThreadRole(id, "executor", "owner");
    prio.addThread(id);
    prio.contexts.set(id, 500);
    prio.addEvents(id, [ev(1, "turn/completed", T0, { status: "completed" }, `tb-${i}`)]);
    await prio.service.onThreadIdle({ id });
  }

  prio.advance(10 * MIN);
  await prio.service.keepAlivePass();
  assert.equal(prio.contextCalls.length, 20, "budget cap 20");
  assert.ok(prio.contextCalls.slice(0, 10).every((id) => id.startsWith("o-")), "first 10 are orchestrators");
  assert.ok(prio.contextCalls.slice(10, 20).every((id) => id.startsWith("a-")), "next 10 are architects");
  assert.ok(!prio.contextCalls.some((id) => id.startsWith("b-")), "Class B deferred behind Class A on tie");

  prio.advance(MIN);
  prio.contextCalls.length = 0;
  await prio.service.keepAlivePass();
  assert.ok(prio.contextCalls.slice(0, 5).every((id) => id.startsWith("b-")), "deferred Class B threads served first on next pass");
});

// ---------------------------------------------------------------------------
// PLUG-509 acceptance tests (P3, P4, P5)
// ---------------------------------------------------------------------------

test("PLUG-509 (P3) L1 stage 1 fires strictly inside [due, cold) and never compacts during active dialog before due", async () => {
  const usage88 = {
    pa: {
      status: "ok",
      windows: [{ label: "weekly", usedPercent: 88, resetsAt: new Date(T0 + 24 * 60 * MIN).toISOString() }],
    },
  };
  const ctx = createCtx({ usage: usage88 });
  seedWarm(ctx, "coord", T0);
  ctx.contexts.set("coord", 250_000);
  ctx.store.insertTask({
    taskKey: "P3-1",
    projectId: "project-a",
    coordinatorThreadId: "coord",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, T0);

  // Ticks before due (1m, 15m, 54m59s) — 0 compacts, stays warm
  for (const targetMin of [1, 15, 54]) {
    const delta = T0 + targetMin * MIN - ctx.now();
    if (delta > 0) ctx.advance(delta);
    await ctx.service.keepAliveUsageRefresh();
    await ctx.service.keepAlivePass();
    assert.equal(ctx.compacts.length, 0, `0 compacts at +${targetMin}m (< due)`);
    assert.equal(ctx.sends.length, 0);
    assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");
  }
  ctx.advance(59_000); // 54m59s
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 0, "0 compacts at 54m59s (< due)");
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");

  // Active dialog: owner sends a fresh turn before due -> resets turnEnd, still 0 compacts across subsequent ticks < due
  const turn2At = ctx.now() + 500;
  ctx.advance(500);
  ctx.addEvents("coord", [
    request(10, turn2At, "owner step 2", "req-p3-2"),
    ev(11, "turn/input/accepted", turn2At + 1, { clientRequestId: "req-p3-2" }, "turn-p3-2"),
    ev(12, "turn/completed", turn2At + 2, { status: "completed" }, "turn-p3-2"),
  ]);
  await ctx.service.onThreadIdle({ id: "coord" });
  ctx.advance(10 * MIN);
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 0, "active dialog turn does not trigger L1 stage 1 before new due");
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");

  // Advance to exact new due (turn2At + 2 + 55 * MIN) -> inside [due, cold): exactly 1 compact (reason: limit) + asleep (stage: compact)
  const due2 = turn2At + 2 + 55 * MIN;
  ctx.advance(due2 - ctx.now());
  await ctx.service.keepAliveUsageRefresh();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1, "L1 stage 1 fires once inside [due, cold)");
  assert.equal(ctx.sends.length, 0);
  const st = ctx.store.keepAliveGet("coord")!;
  assert.equal(st.mode, "asleep");
  assert.equal(st.sleep_reason, "limit");
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"limit"')));
  assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.sleep" && e.payload.includes('"stage":"compact"')));

  // Stage 2 (>= 95%): 0 spending actions both before and at due
  const usage96 = {
    pa: {
      status: "ok",
      windows: [{ label: "weekly", usedPercent: 96, resetsAt: new Date(T0 + 24 * 60 * MIN).toISOString() }],
    },
  };
  const ctx2 = createCtx({ usage: usage96 });
  seedWarm(ctx2, "coord-s2", T0);
  ctx2.contexts.set("coord-s2", 250_000);
  ctx2.advance(10 * MIN);
  await ctx2.service.keepAliveUsageRefresh();
  await ctx2.service.keepAlivePass();
  assert.equal(ctx2.compacts.length + ctx2.sends.length, 0);
  assert.equal(ctx2.store.keepAliveGet("coord-s2")?.mode, "warm");
  assert.ok(ctx2.store.eventsForSummary(0).some((e) => e.kind === "keepalive.skip" && e.payload.includes('"reason":"limit"')));

  ctx2.advance(45 * MIN); // 55m = due
  await ctx2.service.keepAliveUsageRefresh();
  await ctx2.service.keepAlivePass();
  assert.equal(ctx2.compacts.length + ctx2.sends.length, 0, "stage 2 spends 0 calls at due");
  const st2 = ctx2.store.keepAliveGet("coord-s2")!;
  assert.equal(st2.mode, "asleep");
  assert.equal(st2.sleep_reason, "limit");
  assert.ok(ctx2.store.eventsForSummary(0).some((e) => e.kind === "keepalive.sleep" && e.payload.includes('"stage":"skip"') && e.payload.includes('"compactRequested":false')));
});

test("PLUG-509 (P4) Class A threads with fresh human turn keep warm pings up to maxWarmHours without local task_queue work and ignore system/ping turns", async () => {
  const profile45 = {
    "prov-alpha": {
      ttlMinutes: 45,
      marginMinutes: 5,
      minContextTokens: 1000,
      maxWarmHours: 3,
      compactAtTokens: 700_000,
      compactOnSleep: true,
    },
  };

  for (const [id, role] of [["t-arch", "architect"], ["t-coord", "orchestrator"]] as const) {
    const ctx = createCtx({ profiles: profile45 });
    ctx.store.setThreadRole(id, role, "owner");
    ctx.addThread(id, { providerId: "prov-alpha" });
    ctx.contexts.set(id, 150_000);
    // No tasks in task_queue at all; start from absent keepalive_state (blind spot classA && !state)
    let seq = 1;
    ctx.addEvents(id, [
      request(seq++, T0, "let us discuss the design", "req-human-1"),
      ev(seq++, "turn/input/accepted", T0 + 1, { clientRequestId: "req-human-1" }, "turn-h1"),
      ev(seq++, "turn/completed", T0 + 2, { status: "completed" }, "turn-h1"),
    ]);
    await ctx.service.onThreadIdle({ id });
    const initial = ctx.store.keepAliveGet(id);
    assert.ok(initial, `${id}: onThreadIdle created state for Class A`);
    assert.equal(initial!.last_human_turn_at, T0, `${id}: initial last_human_turn_at recorded`);

    // 40m, 80m, 120m, 160m pauses (< 3h = 180m): each boundary sends a warm ping (NOT no-open-work sleep/compact)
    for (let pingIdx = 1; pingIdx <= 4; pingIdx++) {
      const targetDue = T0 + 2 + pingIdx * 40 * MIN;
      ctx.advance(targetDue - ctx.now());
      await ctx.service.keepAlivePass();
      assert.equal(ctx.sends.length, pingIdx, `${id}: warm ping #${pingIdx} at +${pingIdx * 40}m`);
      assert.equal(ctx.compacts.length, 0, `${id}: no premature no-open-work compaction at ping #${pingIdx}`);
      assert.equal(ctx.store.keepAliveGet(id)?.mode, "warm");

      // Simulate ping turn completion — must NOT shift last_human_turn_at
      const pingTurnEnd = targetDue;
      ctx.addEvents(id, [
        request(seq++, pingTurnEnd - 10, "[orchestrator:keepalive] ping", `req-ping-${pingIdx}`),
        ev(seq++, "turn/input/accepted", pingTurnEnd - 5, { clientRequestId: `req-ping-${pingIdx}` }, `turn-p-${pingIdx}`),
        ev(seq++, "turn/completed", pingTurnEnd, { status: "completed" }, `turn-p-${pingIdx}`),
      ]);
      await ctx.service.onThreadIdle({ id });
      assert.equal(ctx.store.keepAliveGet(id)?.last_human_turn_at, T0, `${id}: ping does not shift last_human_turn_at`);
    }

    // System [orchestrator] and inter-agent [bb message from thread:...] messages do NOT shift last_human_turn_at
    const sysAt = ctx.now() + MIN;
    ctx.advance(MIN);
    ctx.addEvents(id, [
      request(seq++, sysAt, "[orchestrator] watchdog notice", "req-sys-1"),
      request(seq++, sysAt + 1, "[bb message from thread:peer-1] status update", "req-peer-1"),
      ev(seq++, "turn/input/accepted", sysAt + 2, { clientRequestId: "req-peer-1" }, "turn-sys"),
      ev(seq++, "turn/completed", sysAt + 3, { status: "completed" }, "turn-sys"),
    ]);
    await ctx.service.onThreadIdle({ id });
    assert.equal(ctx.store.keepAliveGet(id)?.last_human_turn_at, T0, `${id}: system & inter-agent messages do not shift last_human_turn_at`);

    // Past 3h (maxWarmHours) since T0: on next due without open work, thread sleeps instead of pinging
    ctx.advance(40 * MIN + 10);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.sends.length, 4, `${id}: no 5th ping after maxWarmHours`);
    assert.equal(ctx.store.keepAliveGet(id)?.mode, "asleep");
    assert.equal(ctx.compacts.length, 1, `${id}: compacts once on sleep after maxWarmHours`);
  }

  // Pure max-warm reason check (no intervening system messages that bump last_event_at):
  const pureCtx = createCtx({ profiles: profile45 });
  pureCtx.store.setThreadRole("t-arch-pure", "architect", "owner");
  pureCtx.addThread("t-arch-pure", { providerId: "prov-alpha" });
  pureCtx.contexts.set("t-arch-pure", 150_000);
  let pSeq = 1;
  pureCtx.addEvents("t-arch-pure", [
    request(pSeq++, T0, "design review", "req-h-pure"),
    ev(pSeq++, "turn/input/accepted", T0 + 1, { clientRequestId: "req-h-pure" }, "t-hp"),
    ev(pSeq++, "turn/completed", T0 + 2, { status: "completed" }, "t-hp"),
  ]);
  await pureCtx.service.onThreadIdle({ id: "t-arch-pure" });
  for (let i = 1; i <= 4; i++) {
    const due = T0 + 2 + i * 40 * MIN;
    pureCtx.advance(due - pureCtx.now());
    await pureCtx.service.keepAlivePass();
    pureCtx.addEvents("t-arch-pure", [
      request(pSeq++, due - 5, "[orchestrator:keepalive] ping", `req-pp-${i}`),
      ev(pSeq++, "turn/input/accepted", due - 2, { clientRequestId: `req-pp-${i}` }, `tp-${i}`),
      ev(pSeq++, "turn/completed", due, { status: "completed" }, `tp-${i}`),
    ]);
    await pureCtx.service.onThreadIdle({ id: "t-arch-pure" });
  }
  assert.equal(pureCtx.sends.length, 4);
  pureCtx.advance(40 * MIN); // 200m >= 180m (3h)
  await pureCtx.service.keepAlivePass();
  assert.equal(pureCtx.sends.length, 4);
  const pureSt = pureCtx.store.keepAliveGet("t-arch-pure")!;
  assert.equal(pureSt.mode, "asleep");
  assert.equal(pureSt.sleep_reason, "max-warm");

  // Class B with a fresh human turn stays warm through the quiet window.
  const ctxB = createCtx({ profiles: profile45 });
  ctxB.store.setThreadRole("t-class-b", "executor", "owner");
  ctxB.addThread("t-class-b", { providerId: "prov-alpha" });
  ctxB.contexts.set("t-class-b", 150_000);
  ctxB.addEvents("t-class-b", [
    request(1, T0, "owner chat in class B", "req-b-1"),
    ev(2, "turn/input/accepted", T0 + 1, { clientRequestId: "req-b-1" }, "turn-b1"),
    ev(3, "turn/completed", T0 + 2, { status: "completed" }, "turn-b1"),
  ]);
  await ctxB.service.onThreadIdle({ id: "t-class-b" });
  assert.equal(ctxB.store.keepAliveGet("t-class-b")?.last_human_turn_at, T0);
  ctxB.advance(40 * MIN + 2);
  await ctxB.service.keepAlivePass();
  assert.equal(ctxB.sends.length, 0, "Class B with fresh human turn stays quiet");
  assert.equal(ctxB.compacts.length, 0, "Class B with fresh human turn does not compact on first due");
  assert.equal(ctxB.store.keepAliveGet("t-class-b")?.mode, "warm");

  // Class B without human turn after keepalive_installed_at: still sleeps with no-open-work on first due
  const ctxBNoHuman = createCtx({ profiles: profile45 });
  ctxBNoHuman.store.setThreadRole("t-class-b-nh", "executor", "owner");
  ctxBNoHuman.addThread("t-class-b-nh", { providerId: "prov-alpha" });
  ctxBNoHuman.contexts.set("t-class-b-nh", 150_000);
  ctxBNoHuman.addEvents("t-class-b-nh", [
    ev(1, "turn/completed", T0 + 2, { status: "completed" }, "turn-b-nh"),
  ]);
  await ctxBNoHuman.service.onThreadIdle({ id: "t-class-b-nh" });
  assert.equal(ctxBNoHuman.store.keepAliveGet("t-class-b-nh")?.last_human_turn_at, null);
  ctxBNoHuman.advance(40 * MIN + 2);
  await ctxBNoHuman.service.keepAlivePass();
  assert.equal(ctxBNoHuman.sends.length, 0, "Class B without human turn gets 0 pings");
  assert.equal(ctxBNoHuman.compacts.length, 1, "Class B without human turn compacts on first due");
  assert.equal(ctxBNoHuman.store.keepAliveGet("t-class-b-nh")?.mode, "asleep");
  assert.equal(ctxBNoHuman.store.keepAliveGet("t-class-b-nh")?.sleep_reason, "no-open-work");
});

test("PLUG-509 (P5) compactAtTokens null with compactOnSleep false guarantees zero threads.compact calls across all Class A and Class B scenarios", async () => {
  const noCompactProfiles = {
    "prov-alpha": {
      ttlMinutes: 45,
      marginMinutes: 5,
      minContextTokens: 1000,
      maxWarmHours: 2,
      compactAtTokens: null,
      compactOnSleep: false,
    },
  };

  // Scenario 1: Class A — active dialog (< due), warm ping on due, max-warm sleep (all with 900k tokens)
  const ctxA = createCtx({ profiles: noCompactProfiles });
  ctxA.store.setThreadRole("a-warm", "architect", "owner");
  ctxA.addThread("a-warm", { providerId: "prov-alpha" });
  ctxA.contexts.set("a-warm", 900_000);
  let seq = 1;
  ctxA.addEvents("a-warm", [
    request(seq++, T0, "owner start", "req-p5-a"),
    ev(seq++, "turn/input/accepted", T0 + 1, { clientRequestId: "req-p5-a" }, "t-p5-a"),
    ev(seq++, "turn/completed", T0 + 2, { status: "completed" }, "t-p5-a"),
  ]);
  await ctxA.service.onThreadIdle({ id: "a-warm" });
  ctxA.advance(10 * MIN);
  await ctxA.service.keepAlivePass(); // < due
  assert.equal(ctxA.compacts.length, 0);

  // Warm pings at 40m and 80m (< 2h = 120m) — even with 900k tokens, compactAtTokens: null => 0 compacts
  for (let i = 1; i <= 2; i++) {
    const due = T0 + 2 + i * 40 * MIN;
    ctxA.advance(due - ctxA.now());
    await ctxA.service.keepAlivePass();
    assert.equal(ctxA.sends.length, i);
    assert.equal(ctxA.compacts.length, 0);
    ctxA.addEvents("a-warm", [
      request(seq++, due - 5, "[orchestrator:keepalive] ping", `req-p5-ping-${i}`),
      ev(seq++, "turn/input/accepted", due - 2, { clientRequestId: `req-p5-ping-${i}` }, `t-p5-p-${i}`),
      ev(seq++, "turn/completed", due, { status: "completed" }, `t-p5-p-${i}`),
    ]);
    await ctxA.service.onThreadIdle({ id: "a-warm" });
  }
  // Max-warm sleep at 120m -> asleep without compact
  ctxA.advance(40 * MIN);
  await ctxA.service.keepAlivePass();
  assert.equal(ctxA.store.keepAliveGet("a-warm")?.mode, "asleep");
  assert.equal(ctxA.store.keepAliveGet("a-warm")?.sleep_reason, "max-warm");
  assert.equal(ctxA.compacts.length, 0);

  // Scenario 1b: Class B with a fresh human turn and 900k tokens expires without compacting.
  const ctxBWarm = createCtx({ profiles: noCompactProfiles });
  ctxBWarm.store.setThreadRole("b-warm", "none", "hook");
  ctxBWarm.addThread("b-warm", { providerId: "prov-alpha" });
  ctxBWarm.contexts.set("b-warm", 900_000);
  ctxBWarm.addEvents("b-warm", [
    request(1, T0, "owner opens class B chat", "req-p5-b1"),
    ev(2, "turn/input/accepted", T0 + 1, { clientRequestId: "req-p5-b1" }, "t-p5-b1"),
    ev(3, "turn/completed", T0 + 2, { status: "completed" }, "t-p5-b1"),
  ]);
  await ctxBWarm.service.onThreadIdle({ id: "b-warm" });
  ctxBWarm.advance(10 * MIN);
  await ctxBWarm.service.keepAlivePass();
  assert.equal(ctxBWarm.compacts.length, 0);
  ctxBWarm.advance(30 * MIN + 2);
  await ctxBWarm.service.keepAlivePass();
  assert.equal(ctxBWarm.store.keepAliveGet("b-warm")?.mode, "warm");
  ctxBWarm.advance(5 * MIN);
  await ctxBWarm.service.keepAlivePass();
  assert.equal(ctxBWarm.store.keepAliveGet("b-warm"), null);
  assert.equal(ctxBWarm.sends.length, 0);
  assert.equal(ctxBWarm.compacts.length, 0);

  // Scenario 2: Class A no-open-work sleep (no human turn, no tasks) + Class B no-open-work sleep
  const ctxNoWork = createCtx({ profiles: noCompactProfiles });
  ctxNoWork.store.setThreadRole("a-nowork", "orchestrator", "owner");
  ctxNoWork.addThread("a-nowork", { providerId: "prov-alpha" });
  ctxNoWork.contexts.set("a-nowork", 900_000);
  ctxNoWork.addEvents("a-nowork", [ev(1, "turn/completed", T0, { status: "completed" }, "t-nw-a")]);
  ctxNoWork.store.setThreadRole("b-nowork", "executor", "owner");
  ctxNoWork.addThread("b-nowork", { providerId: "prov-alpha" });
  ctxNoWork.contexts.set("b-nowork", 900_000);
  ctxNoWork.addEvents("b-nowork", [ev(1, "turn/completed", T0, { status: "completed" }, "t-nw-b")]);
  await ctxNoWork.service.onThreadIdle({ id: "b-nowork" });
  ctxNoWork.advance(40 * MIN);
  await ctxNoWork.service.keepAlivePass();
  assert.equal(ctxNoWork.store.keepAliveGet("a-nowork")?.mode, "asleep");
  assert.equal(ctxNoWork.store.keepAliveGet("b-nowork")?.mode, "asleep");
  assert.equal(ctxNoWork.compacts.length, 0);

  // Scenario 3: L1 stage 1 (88%) and stage 2 (96%) before and at due for Class A & Class B
  for (const usedPercent of [88, 96]) {
    const ctxLim = createCtx({
      profiles: noCompactProfiles,
      usage: { "prov-alpha": { status: "ok", windows: [{ label: "weekly", usedPercent, resetsAt: null }] } },
    });
    ctxLim.store.setThreadRole("a-lim", "orchestrator", "owner");
    ctxLim.addThread("a-lim", { providerId: "prov-alpha" });
    ctxLim.contexts.set("a-lim", 900_000);
    ctxLim.addEvents("a-lim", [ev(1, "turn/completed", T0, { status: "completed" }, "t-la")]);
    ctxLim.store.setThreadRole("b-lim", "executor", "owner");
    ctxLim.addThread("b-lim", { providerId: "prov-alpha" });
    ctxLim.contexts.set("b-lim", 900_000);
    ctxLim.addEvents("b-lim", [ev(1, "turn/completed", T0, { status: "completed" }, "t-lb")]);
    await ctxLim.service.onThreadIdle({ id: "b-lim" });

    ctxLim.advance(10 * MIN);
    await ctxLim.service.keepAliveUsageRefresh();
    await ctxLim.service.keepAlivePass();
    assert.equal(ctxLim.compacts.length, 0, `0 compacts at ${usedPercent}% before due`);

    ctxLim.advance(30 * MIN); // 40m = due
    await ctxLim.service.keepAliveUsageRefresh();
    await ctxLim.service.keepAlivePass();
    assert.equal(ctxLim.store.keepAliveGet("a-lim")?.mode, "asleep");
    assert.equal(ctxLim.store.keepAliveGet("b-lim")?.mode, "asleep");
    assert.equal(ctxLim.compacts.length, 0, `0 compacts at ${usedPercent}% at due`);
  }
});

test("PLUG-510 (P4) orchestrator_tell wakes asleep coordinator without shifting last_human_turn_at or last_owner_thread_id and auto-spawned root coordinator passes keepAlive", async () => {
  const profiles = {
    "prov-alpha": {
      ttlMinutes: 45,
      marginMinutes: 5,
      minContextTokens: 1000,
      maxWarmHours: 3,
      compactAtTokens: 700_000,
      compactOnSleep: true,
    },
  };
  const ctx = createCtx({ profiles });
  const initialHumanAt = T0 - 50 * MIN;

  // Auto-spawned visible root coordinator: originPluginId="orchestrator", source="owner"
  ctx.store.setThreadRole("t-coord-auto", "orchestrator", "owner");
  ctx.store.metaSet("last_owner_thread_id", "t-owner-human");
  ctx.addThread("t-coord-auto", {
    providerId: "prov-alpha",
    originPluginId: "orchestrator",
    visibility: "visible",
    parentThreadId: null,
    sourceThreadId: null,
  });
  ctx.contexts.set("t-coord-auto", 120_000);
  ctx.addEvents("t-coord-auto", [
    request(1, initialHumanAt - 1000, "Owner initial message", "req-h0"),
    ev(2, "turn/input/accepted", initialHumanAt - 500, { clientRequestId: "req-h0" }, "turn-h0"),
    ev(3, "turn/completed", initialHumanAt, { status: "completed" }, "turn-h0"),
  ]);

  // Put auto-spawned coordinator in asleep state with recorded last_human_turn_at
  await ctx.service.onThreadIdle({ id: "t-coord-auto" });
  const initState = ctx.store.keepAliveGet("t-coord-auto");
  assert.ok(initState, "auto-spawned root coordinator registers in keepalive_state");
  ctx.store.keepAliveUpsert(
    {
      thread_id: "t-coord-auto",
      role: "orchestrator",
      mode: "asleep",
      asleep_at: T0 - 10 * MIN,
      sleep_reason: "no-open-work",
      last_human_turn_at: initialHumanAt,
      journal_seq: "3",
    },
    T0 - 10 * MIN,
  );

  // Incoming [orchestrator:tell ...] message arrives while coordinator is asleep
  const tellAt = T0 - 2 * MIN;
  ctx.addEvents("t-coord-auto", [
    request(
      4,
      tellAt,
      "[orchestrator:tell from=@thread:t-arch role=architect]\n\nStart implementation wave",
      "req-tell-1",
    ),
    ev(5, "turn/input/accepted", tellAt + 50, { clientRequestId: "req-tell-1" }, "turn-tell-1"),
    ev(6, "turn/completed", tellAt + 1000, { status: "completed" }, "turn-tell-1"),
  ]);

  await ctx.service.onThreadIdle({ id: "t-coord-auto" });
  const woken = ctx.store.keepAliveGet("t-coord-auto")!;
  assert.equal(woken.mode, "warm", "orchestrator_tell wakes asleep coordinator to warm");
  assert.equal(
    woken.last_human_turn_at,
    initialHumanAt,
    "orchestrator_tell must NOT shift last_human_turn_at",
  );
  assert.equal(
    ctx.store.metaGet("last_owner_thread_id"),
    "t-owner-human",
    "orchestrator_tell must NOT overwrite last_owner_thread_id",
  );
  const wakeEv = ctx.store.listEvents("keepalive.wake").at(-1);
  assert.ok(wakeEv);
  assert.equal(JSON.parse(wakeEv.payload).reason, "turn");

  // Auto-spawned root coordinator also passes keepAlivePass and gets warm ping when open work exists
  ctx.store.insert({
    taskKey: "P4-OPEN",
    projectId: "project-a",
    coordinatorThreadId: "t-coord-auto",
    level: "simple",
    route: "r1",
    preset: "p1",
    provider: "prov-alpha",
    now: T0,
  });
  ctx.advance(40 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  assert.equal(ctx.sends[0]!.threadId, "t-coord-auto");

  // Negative checks: non-orchestrator roles with originPluginId="orchestrator",
  // delegated coordinators, hidden/child threads, and foreign plugins stay rejected
  const autoDto = ctx.threads.get("t-coord-auto")!;
  assert.equal(isVisibleRootDto(autoDto), false);
  assert.equal(isVisibleRootDto(autoDto, { allowOwnRootOrchestrator: true }), true);
  assert.equal(
    isVisibleRootDto({ ...autoDto, originPluginId: "foreign" }, { allowOwnRootOrchestrator: true }),
    false,
  );

  ctx.store.setThreadRole("t-exec-own", "executor", "owner");
  ctx.addThread("t-exec-own", { providerId: "prov-alpha", originPluginId: "orchestrator" });
  await ctx.service.onThreadIdle({ id: "t-exec-own" });
  assert.equal(ctx.store.keepAliveGet("t-exec-own"), null);

  ctx.store.setThreadRole("t-deleg-coord", "orchestrator", "delegate");
  ctx.addThread("t-deleg-coord", { providerId: "prov-alpha", originPluginId: "orchestrator" });
  await ctx.service.onThreadIdle({ id: "t-deleg-coord" });
  assert.equal(ctx.store.keepAliveGet("t-deleg-coord"), null);
});

test("PLUG-523 (C1) KeepAlive registers only the marked handoff successor", async () => {
  const ctx = createCtx();
  ctx.addThread("handoff-root", { originPluginId: "handoff" });
  ctx.store.setThreadRole("handoff-root", "orchestrator", "owner");
  await ctx.service.onThreadIdle({ id: "handoff-root" });
  assert.equal(ctx.store.keepAliveGet("handoff-root"), null);
  ctx.store.metaSet("handoff_role:handoff-root", JSON.stringify({ via: "attachment", source: "source", at: T0 }));
  await ctx.service.onThreadIdle({ id: "handoff-root" });
  assert.ok(ctx.store.keepAliveGet("handoff-root"));
});

// ---------------------------------------------------------------------------
// PLUG-529 acceptance tests (K1, K2, K3, K4; §36.12 test 50)
// ---------------------------------------------------------------------------

test("PLUG-568: warm Class B roots with a fresh human turn stay quiet until cache-expired", async () => {
  const variants = [
    { id: "executor", role: "executor", source: "owner" },
    { id: "auditor", role: "auditor", source: "hook" },
    { id: "researcher", role: "researcher", source: "hook" },
    { id: "none", role: "none", source: "hook" },
    { id: "no-role-row" },
  ] as const;
  const ctx = createCtx();
  const turnEnd = T0 + 2;
  for (const variant of variants) {
    const { id } = variant;
    if ("role" in variant) ctx.store.setThreadRole(id, variant.role, variant.source);
    ctx.addThread(id);
    ctx.addEvents(id, [
      request(1, T0, "owner starts thread", `request-${id}`),
      ev(2, "turn/input/accepted", T0 + 1, { clientRequestId: `request-${id}` }, "turn-owner"),
      ev(3, "turn/completed", turnEnd, { status: "completed" }, "turn-owner"),
    ]);
    await ctx.service.onThreadIdle({ id });
    assert.equal(ctx.store.keepAliveGet(id)?.last_human_turn_at, T0, id);
  }

  ctx.advance(55 * MIN + 2);
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.sends, []);
  assert.deepEqual(ctx.compacts, []);
  assert.equal(ctx.store.eventsForSummary(0).some(({ kind }) => kind === "keepalive.ping"), false);
  for (const { id } of variants) assert.equal(ctx.store.keepAliveGet(id)?.mode, "warm", id);

  ctx.advance(5 * MIN);
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.sends, []);
  assert.deepEqual(ctx.compacts, []);
  for (const { id } of variants) assert.equal(ctx.store.keepAliveGet(id), null, id);
  const expired = ctx.store.eventsForSummary(0)
    .filter(({ kind }) => kind === "keepalive.skip")
    .map(({ payload }) => JSON.parse(payload))
    .filter(({ reason }) => reason === "cache-expired");
  assert.deepEqual(expired.map(({ threadId }) => threadId).sort(), variants.map(({ id }) => id).sort());
});

test("PLUG-568 (§36.12 test 50 «Происхождение хода»): orchestrator and automations requests do not start or extend a human session; owner window and other plugins do", async () => {
  // Fragments of §36.0 row 7 (live BB journal, IDs and message content removed). Synthetic text for journal replay.
  const samples = JSON.parse(readFileSync(new URL("./fixtures/bb-turn-request-origins.json", import.meta.url), "utf8"));
  assert.equal("originPluginId" in samples.owner.data, false, "owner window message carries no originPluginId");
  for (const role of ["orchestrator", "architect", "none"]) {
    const ctx = createCtx();
    // `none` set by the owner is an explicit role removal (§36.14); a hook-set `none` is a plain chat.
    ctx.store.setThreadRole(role, role, role === "none" ? "hook" : "owner");
    ctx.addThread(role);
    let seq = 1;

    async function completeTurn(type: string, data: object, expectedHumanAt: number | null) {
      const requestId = `request-${seq}`;
      const turnId = `turn-${seq}`;
      const at = ctx.now();
      ctx.addEvents(role, [
        ev(seq++, type, at, { ...data, requestId, input: [{ type: "text", text: "Review the update" }] }),
        ev(seq++, "turn/input/accepted", at + 1, { clientRequestId: requestId }, turnId),
        ev(seq++, "turn/completed", at + 2, { status: "completed" }, turnId),
      ]);
      ctx.advance(2);
      await ctx.service.onThreadIdle({ id: role });
      assert.equal(ctx.store.keepAliveGet(role)?.last_human_turn_at, expectedHumanAt);
      ctx.advance(MIN);
    }

    await completeTurn(samples.automations.type, samples.automations.data, null);
    const ownerAt = ctx.now();
    await completeTurn(samples.owner.type, samples.owner.data, ownerAt);
    await completeTurn(samples.automations.type, samples.automations.data, ownerAt);
    await completeTurn(samples.orchestrator.type, samples.orchestrator.data, ownerAt);
    await completeTurn(samples.owner.type, { ...samples.owner.data, originPluginId: "another-plugin" }, ctx.now());
  }
});

test("Class B compacts once and sleeps when its warm window starts after maxWarmHours, then wakes on owner turn", async () => {
  const variants: Array<{ id: string; role?: string; source?: "owner" | "hook" }> = [
    { id: "k2-exec", role: "executor", source: "owner" },
    { id: "k2-aud", role: "auditor", source: "hook" },
    { id: "k2-res", role: "researcher", source: "hook" },
    { id: "k2-none", role: "none", source: "hook" },
    { id: "k2-no-row" },
  ];
  const longTtlProfile = {
    "prov-alpha": {
      ttlMinutes: 240,
      marginMinutes: 5,
      minContextTokens: 1000,
      maxWarmHours: 3,
      compactAtTokens: 700_000,
      compactOnSleep: true,
    },
  };

  for (const v of variants) {
    const ctx = createCtx({
      profiles: longTtlProfile,
      usage: { "prov-alpha": { status: "ok", windows: [{ label: "five-hour", usedPercent: 10, resetsAt: null }] } },
    });
    if (v.role && v.source) ctx.store.setThreadRole(v.id, v.role, v.source);
    ctx.addThread(v.id, { providerId: "prov-alpha" });
    ctx.contexts.set(v.id, 150_000);
    let seq = 1;
    ctx.addEvents(v.id, [
      request(seq++, T0, "owner starts thread", `req-k2-h1-${v.id}`),
      ev(seq++, "turn/input/accepted", T0 + 1, { clientRequestId: `req-k2-h1-${v.id}` }, "turn-k2-h1"),
      ev(seq++, "turn/completed", T0 + 2, { status: "completed" }, "turn-k2-h1"),
    ]);
    await ctx.service.onThreadIdle({ id: v.id });

    // A long TTL keeps the first due window warm even after maxWarmHours.
    ctx.advance(235 * MIN + 1);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.sends.length, 0);
    assert.equal(ctx.compacts.length, 0);
    ctx.advance(1);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.sends.length, 0);
    assert.equal(ctx.compacts.length, 1, `${v.id}: exactly 1 warm compact on Phase 2 sleep`);
    const asleep = ctx.store.keepAliveGet(v.id)!;
    assert.equal(asleep.mode, "asleep");
    assert.equal(asleep.sleep_reason, "max-warm");
    assert.ok(ctx.store.eventsForSummary(0).some((e) =>
      e.kind === "keepalive.compact" && e.payload.includes('"reason":"max-warm"') && e.payload.includes('"outcome":"requested"'),
    ), `${v.id}: keepalive.compact reason=max-warm recorded`);
    assert.ok(ctx.store.eventsForSummary(0).some((e) =>
      e.kind === "keepalive.sleep" && e.payload.includes('"reason":"max-warm"') && e.payload.includes('"compactRequested":true'),
    ), `${v.id}: keepalive.sleep reason=max-warm recorded`);

    // Confirm compaction in journal + idle -> stays asleep, compact markers cleared
    const cAt = ctx.now() + 1000;
    ctx.advance(2000);
    ctx.addEvents(v.id, [
      compactRequest(seq++, cAt, `req-k2-c-${v.id}`),
      ev(seq++, "turn/input/accepted", cAt + 10, { clientRequestId: `req-k2-c-${v.id}` }, "turn-k2-c"),
      ev(seq++, "thread/compacted", cAt + 20, {}, "turn-k2-c"),
      ev(seq++, "turn/completed", cAt + 30, { status: "completed" }, "turn-k2-c"),
    ]);
    await ctx.service.onThreadIdle({ id: v.id });
    assert.equal(ctx.store.keepAliveGet(v.id)?.mode, "asleep");
    assert.equal(ctx.store.keepAliveGet(v.id)?.compact_requested_at, null);

    // While asleep: 0 threads.get(), 0 threads.context(), 0 usageLimits()
    const getCalls: string[] = [];
    ctx.setGetHook((id) => getCalls.push(id));
    ctx.contextCalls.length = 0;
    ctx.usageCalls.length = 0;
    ctx.advance(10 * MIN);
    await ctx.service.keepAliveUsageRefresh();
    await ctx.service.keepAlivePass();
    assert.equal(getCalls.length, 0, `${v.id}: asleep Class B spends 0 threads.get()`);
    assert.equal(ctx.contextCalls.length, 0, `${v.id}: asleep Class B spends 0 threads.context()`);
    assert.equal(ctx.usageCalls.length, 0, `${v.id}: asleep Class B spends 0 usageLimits()`);
    ctx.setGetHook(null);

    // A genuine human turn wakes the thread.
    const wakeReqAt = ctx.now() + 1000;
    const wakeEndAt = wakeReqAt + 2000;
    ctx.advance(3000);
    ctx.addEvents(v.id, [
      request(seq++, wakeReqAt, "owner returns for a second cycle", `req-k2-h2-${v.id}`),
      ev(seq++, "turn/input/accepted", wakeReqAt + 100, { clientRequestId: `req-k2-h2-${v.id}` }, "turn-k2-h2"),
      ev(seq++, "turn/completed", wakeEndAt, { status: "completed" }, "turn-k2-h2"),
    ]);
    await ctx.service.onThreadIdle({ id: v.id });
    const woken = ctx.store.keepAliveGet(v.id)!;
    assert.equal(woken.mode, "warm", `${v.id}: wakes on next human turn`);
    assert.equal(woken.last_human_turn_at, wakeReqAt, `${v.id}: last_human_turn_at updated on wake`);
    assert.ok(ctx.store.eventsForSummary(0).some((e) => e.kind === "keepalive.wake" && e.payload.includes('"reason":"turn"')));
  }
});

test("PLUG-529 (K3) Class B non-human start sleeps with no-open-work, L2 runs in [due, cold) during active session, and non-human turns ignore last_human_turn_at", async () => {
  const profile45 = {
    "prov-alpha": {
      ttlMinutes: 45,
      marginMinutes: 5,
      minContextTokens: 1000,
      maxWarmHours: 3,
      compactAtTokens: 300_000,
      compactOnSleep: true,
    },
  };

  // Part 1: non-human starts -> last_human_turn_at IS NULL -> immediate no-open-work sleep + 1 compact on first [due, cold)
  const nonHumanCases: Array<{ name: string; req: (seq: number) => JE | null }> = [
    { name: "no-request", req: () => null },
    { name: "orchestrator-tell", req: (s) => request(s, T0, "[orchestrator:tell from=@thread:t-arch role=architect] sync", "req-nh-tell") },
    { name: "orchestrator-notice", req: (s) => request(s, T0, "[orchestrator] watchdog notice", "req-nh-sys") },
    { name: "bb-message", req: (s) => request(s, T0, "[bb message from thread:t-peer] ping", "req-nh-bb") },
    {
      name: "senderThreadId",
      req: (s) => ev(s, "client/turn/requested", T0, {
        requestId: "req-nh-sender",
        senderThreadId: "t-peer",
        input: [{ type: "text", text: "forwarded message", mentions: [] }],
      }),
    },
    {
      name: "non-user-initiator",
      req: (s) => ev(s, "client/turn/requested", T0, {
        requestId: "req-nh-init",
        initiator: "system",
        input: [{ type: "text", text: "automated turn", mentions: [] }],
      }),
    },
    { name: "manual-compact", req: (s) => compactRequest(s, T0, "req-nh-compact") },
  ];

  for (const c of nonHumanCases) {
    const ctx = createCtx({ profiles: profile45 });
    const id = `k3-${c.name}`;
    ctx.store.setThreadRole(id, "none", "hook");
    ctx.addThread(id, { providerId: "prov-alpha" });
    ctx.contexts.set(id, 150_000);
    const reqEv = c.req(1);
    const events: JE[] = [];
    if (reqEv) events.push(reqEv);
    events.push(ev(2, "turn/completed", T0 + 2, { status: "completed" }, "t-nh"));
    ctx.addEvents(id, events);

    await ctx.service.onThreadIdle({ id });
    const reg = ctx.store.keepAliveGet(id)!;
    assert.ok(reg, `${c.name}: registered`);
    assert.equal(reg.last_human_turn_at, null, `${c.name}: must NOT set last_human_turn_at`);

    ctx.advance(40 * MIN + 2);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.sends.length, 0, `${c.name}: 0 pings`);
    assert.equal(ctx.compacts.length, 1, `${c.name}: 1 compact on first due`);
    assert.equal(ctx.store.keepAliveGet(id)?.mode, "asleep");
    assert.equal(ctx.store.keepAliveGet(id)?.sleep_reason, "no-open-work");
  }

  // Part 2: L2 size compaction in [due, cold) during active Class B human session (stays warm and does not repeat on the same turnEnd)
  const ctxL2 = createCtx({ profiles: profile45 });
  ctxL2.store.setThreadRole("k3-l2", "none", "hook");
  ctxL2.addThread("k3-l2", { providerId: "prov-alpha" });
  ctxL2.contexts.set("k3-l2", 350_000); // >= compactAtTokens (300_000)
  let seq = 1;
  ctxL2.addEvents("k3-l2", [
    request(seq++, T0, "long owner discussion", "req-l2-h"),
    ev(seq++, "turn/input/accepted", T0 + 1, { clientRequestId: "req-l2-h" }, "t-l2-h"),
    ev(seq++, "turn/completed", T0 + 2, { status: "completed" }, "t-l2-h"),
  ]);
  await ctxL2.service.onThreadIdle({ id: "k3-l2" });

  // Non-human inter-agent message during active session must not shift last_human_turn_at
  const peerAt = T0 + 5 * MIN;
  ctxL2.advance(5 * MIN);
  ctxL2.addEvents("k3-l2", [
    request(seq++, peerAt, "[bb message from thread:peer-2] fyi", "req-l2-peer"),
    ev(seq++, "turn/input/accepted", peerAt + 1, { clientRequestId: "req-l2-peer" }, "t-l2-peer"),
    ev(seq++, "turn/completed", peerAt + 2, { status: "completed" }, "t-l2-peer"),
  ]);
  await ctxL2.service.onThreadIdle({ id: "k3-l2" });
  assert.equal(ctxL2.store.keepAliveGet("k3-l2")?.last_human_turn_at, T0, "non-human turn does not shift last_human_turn_at");

  // Before due (+39m after peerAt + 2): 0 compacts, 0 sends
  ctxL2.advance(39 * MIN);
  await ctxL2.service.keepAlivePass();
  assert.equal(ctxL2.compacts.length, 0, "L2 does not fire before due");
  assert.equal(ctxL2.sends.length, 0);

  // At due (+40m after peerAt + 2): L2 fires (reason: size), mode stays warm, 0 pings on this tick
  ctxL2.advance(MIN + 2);
  await ctxL2.service.keepAlivePass();
  assert.equal(ctxL2.compacts.length, 1, "L2 fires once inside [due, cold)");
  assert.equal(ctxL2.sends.length, 0, "no ping on the L2 tick");
  assert.equal(ctxL2.store.keepAliveGet("k3-l2")?.mode, "warm", "L2 keeps mode warm");
  assert.ok(ctxL2.store.eventsForSummary(0).some((e) => e.kind === "keepalive.compact" && e.payload.includes('"reason":"size"')));

  // Confirm L2 compaction in journal + idle
  const cAt = ctxL2.now() + 1000;
  ctxL2.advance(2000);
  ctxL2.addEvents("k3-l2", [
    compactRequest(seq++, cAt, "req-l2-c"),
    ev(seq++, "turn/input/accepted", cAt + 10, { clientRequestId: "req-l2-c" }, "turn-l2-c"),
    ev(seq++, "thread/compacted", cAt + 20, {}, "turn-l2-c"),
    ev(seq++, "turn/completed", cAt + 30, { status: "completed" }, "turn-l2-c"),
  ]);
  await ctxL2.service.onThreadIdle({ id: "k3-l2" });

  // The next tick before cold with unchanged large context neither compacts nor pings.
  ctxL2.advance(2 * MIN);
  await ctxL2.service.keepAlivePass();
  assert.equal(ctxL2.compacts.length, 1, "last_compact_turn_end prevents repeat L2");
  assert.equal(ctxL2.sends.length, 0, "no ping after L2");
  assert.equal(ctxL2.store.keepAliveGet("k3-l2")?.mode, "warm");
});

test("PLUG-529 (K4) 7 negative traits with genuine human turns are rejected and historical/asleep Class B threads spend zero get/context/usageLimits and no L3", async () => {
  // Part 1: all 7 negative traits WITH genuine human turns -> 0 rows, 0 sends, 0 compacts
  const traits: Array<{ name: string; setup: (ctx: ReturnType<typeof createCtx>, id: string) => void }> = [
    { name: "hidden", setup: (c, id) => { c.store.setThreadRole(id, "none", "hook"); c.addThread(id, { visibility: "hidden" }); } },
    { name: "parent", setup: (c, id) => { c.store.setThreadRole(id, "executor", "owner"); c.addThread(id, { parentThreadId: "t-parent" }); } },
    { name: "source", setup: (c, id) => { c.store.setThreadRole(id, "executor", "owner"); c.addThread(id, { sourceThreadId: "t-src" }); } },
    { name: "foreign-plugin", setup: (c, id) => { c.store.setThreadRole(id, "none", "hook"); c.addThread(id, { originPluginId: "other-plugin" }); } },
    { name: "delegate-role", setup: (c, id) => { c.store.setThreadRole(id, "executor", "delegate"); c.addThread(id); } },
    {
      name: "delegations-row",
      setup: (c, id) => {
        c.store.setThreadRole(id, "executor", "owner");
        c.addThread(id);
        const del = c.store.insert({
          taskKey: "K4-DEL", projectId: "project-a", coordinatorThreadId: "coord-x",
          level: "simple", route: "feature", preset: "p", provider: "pa", now: T0,
        });
        c.store.setThreadInfo(del.id, id);
      },
    },
    {
      name: "helpers-row",
      setup: (c, id) => {
        c.store.setThreadRole(id, "researcher", "hook");
        c.addThread(id);
        const h = c.store.insertHelperChecked({
          callerThreadId: "coord-x", coordinatorThreadId: "coord-x", projectId: "project-a", preset: "p",
        }, { perCaller: 3 });
        c.store.setHelperThread(h.id, id);
      },
    },
  ];

  for (const tr of traits) {
    const ctx = createCtx();
    const id = `k4-neg-${tr.name}`;
    tr.setup(ctx, id);
    ctx.contexts.set(id, 150_000);
    ctx.addEvents(id, [
      request(1, T0, "human message in rejected thread", `req-k4-${tr.name}`),
      ev(2, "turn/input/accepted", T0 + 1, { clientRequestId: `req-k4-${tr.name}` }, "t-k4"),
      ev(3, "turn/completed", T0 + 2, { status: "completed" }, "t-k4"),
    ]);
    await ctx.service.onThreadIdle({ id });
    ctx.advance(55 * MIN + 2);
    await ctx.service.keepAlivePass();
    assert.equal(ctx.store.keepAliveGet(id), null, `${tr.name}: 0 keepalive_state rows even with human turn`);
    assert.equal(ctx.sends.length, 0, `${tr.name}: 0 sends`);
    assert.equal(ctx.compacts.length, 0, `${tr.name}: 0 compacts`);
  }

  // Part 2: 300 historical none rows (with human turns) + 50 asleep Class B (limit & max-warm)
  // spend 0 get/context/usageLimits and never get L3; 1 warm Class B with human turn gets its ping
  const resetIso = new Date(T0 - MIN).toISOString();
  const ctx = createCtx({
    usage: { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 5, resetsAt: resetIso }] } },
  });
  const getCalls: string[] = [];
  ctx.setGetHook((id) => getCalls.push(id));

  for (let i = 0; i < 300; i++) {
    const id = `k4-hist-${i}`;
    ctx.store.setThreadRole(id, "none", "hook");
    ctx.addThread(id);
    ctx.addEvents(id, [
      request(1, T0, "historical human message", `req-hist-${i}`),
      ev(2, "turn/completed", T0 + 2, { status: "completed" }, `th-${i}`),
    ]);
  }
  for (let i = 0; i < 50; i++) {
    const id = `k4-asleep-${i}`;
    ctx.store.setThreadRole(id, "none", "hook");
    ctx.addThread(id);
    ctx.store.keepAliveUpsert({
      thread_id: id,
      role: "none",
      project_id: "project-a",
      profile_key: "pa",
      mode: "asleep",
      asleep_at: T0 - 10 * MIN,
      sleep_reason: i % 2 === 0 ? "limit" : "max-warm",
      sleep_window: i % 2 === 0 ? "five-hour" : null,
      sleep_resets_at: i % 2 === 0 ? Date.parse(resetIso) : null,
      turn_end_at: T0 - 65 * MIN,
      last_human_turn_at: T0 - 200 * MIN,
      journal_seq: "1",
    }, T0 - 10 * MIN);
  }

  // Only historical + asleep Class B exist -> 0 usageLimits calls
  await ctx.service.keepAliveUsageRefresh();
  assert.equal(ctx.usageCalls.length, 0, "0 usageLimits for historical + asleep Class B");

  // Even with fresh 5% usage snapshot in cache, asleep limit Class B gets 0 L3 sends
  ctx.service.setUsageCache({
    pa: { status: "ok", fetchedAt: ctx.now(), windows: [{ label: "five-hour", key: "five-hour", usedPercent: 5, resetsAtMs: Date.parse(resetIso) }] },
  });

  // Add 1 warm Class B thread with fresh human turn via onThreadIdle
  ctx.store.setThreadRole("k4-warm-b", "none", "hook");
  ctx.addThread("k4-warm-b");
  ctx.contexts.set("k4-warm-b", 150_000);
  ctx.addEvents("k4-warm-b", [
    request(1, T0, "active user chat", "req-k4-warm"),
    ev(2, "turn/input/accepted", T0 + 1, { clientRequestId: "req-k4-warm" }, "t-k4-warm"),
    ev(3, "turn/completed", T0 + 2, { status: "completed" }, "t-k4-warm"),
  ]);
  await ctx.service.onThreadIdle({ id: "k4-warm-b" });
  getCalls.length = 0;

  ctx.advance(55 * MIN + 2);
  await ctx.service.keepAlivePass();
  assert.deepEqual(getCalls.filter((id) => id !== "k4-warm-b"), [], "0 threads.get() for 300 historical + 50 asleep Class B");
  assert.deepEqual(ctx.contextCalls, ["k4-warm-b"], "0 threads.context() for 300 historical + 50 asleep Class B");
  assert.deepEqual(ctx.sends, [], "Class B sends neither warm pings nor L3 messages");
});

// ---------------------------------------------------------------------------
// PLUG-568 acceptance (§36.2а; §36.12 tests 50–51; spec review remarks)
// ---------------------------------------------------------------------------

const WARM_OFF = {
  warmOrchestrator: false, warmArchitect: false, warmExecutor: false,
  warmAuditor: false, warmResearcher: false, warmNoRole: false,
};

/** One owner turn: request at `reqAt` (the human time), completed 2 ms later. */
async function ownerTurn(
  ctx: ReturnType<typeof createCtx>,
  id: string,
  seq: number,
  reqAt: number,
  data: Record<string, unknown> = {},
  text = "owner message",
): Promise<number> {
  const rid = `req-${id}-${seq}`;
  ctx.addEvents(id, [
    ev(seq, "client/turn/requested", reqAt, { ...data, requestId: rid, input: [{ type: "text", text, mentions: [] }] }),
    ev(seq + 1, "turn/input/accepted", reqAt + 1, { clientRequestId: rid }, `turn-${id}-${seq}`),
    ev(seq + 2, "turn/completed", reqAt + 2, { status: "completed" }, `turn-${id}-${seq}`),
  ]);
  await ctx.service.onThreadIdle({ id });
  return reqAt + 2;
}

/** The ping turn finishes `after` ms past now. */
async function pingTurnDone(ctx: ReturnType<typeof createCtx>, id: string, seq: number, after = 1000): Promise<number> {
  const at = ctx.now();
  const text = ctx.sends.filter((x) => x.threadId === id).at(-1)!.text;
  ctx.addEvents(id, [
    request(seq, at + 1, text, `req-ping-${id}-${seq}`),
    ev(seq + 1, "turn/input/accepted", at + 2, { clientRequestId: `req-ping-${id}-${seq}` }, `turn-ping-${id}-${seq}`),
    ev(seq + 2, "turn/completed", at + after, { status: "completed" }, `turn-ping-${id}-${seq}`),
  ]);
  ctx.advance(after);
  await ctx.service.onThreadIdle({ id });
  return at + after;
}

function keepAliveEvents(ctx: ReturnType<typeof createCtx>, kind?: string) {
  return ctx.store.eventsForSummary(0)
    .filter((e) => (kind ? e.kind === kind : e.kind.startsWith("keepalive.")))
    .map((e) => ({ kind: e.kind, ...JSON.parse(e.payload) as Record<string, any> }) as Record<string, any>);
}

test("PLUG-568 (§36.2а п.1, п.7) warmEnabled/warmRoles: table defaults, non-boolean falls back to the default, status warmRoles and line", () => {
  assert.deepEqual(
    ["orchestrator", "architect", "executor", "auditor", "researcher", "none"].map((r) => warmEnabled(r, undefined)),
    [true, true, false, false, false, false],
  );
  assert.equal(warmEnabled("helper", { warmNoRole: true }), false, "service roles are never warmed");
  assert.equal(warmEnabled("orchestrator", { warmOrchestrator: "false" }), true, "string → default");
  assert.equal(warmEnabled("none", { warmNoRole: 1 }), false, "number → default");
  assert.equal(warmEnabled("none", { warmNoRole: true }), true);
  assert.deepEqual(warmRoles(undefined), ["orchestrator", "architect"]);
  assert.deepEqual(warmRoles(WARM_OFF), []);
  assert.deepEqual(warmRoles({ ...WARM_OFF, warmNoRole: true, warmAuditor: true }), ["auditor", "none"]);

  const store = makeStore();
  const ru = createT("ru");
  const on = JSON.stringify({ enabled: true });
  const st = getKeepAliveStatus(store, on, "", [], ru);
  assert.deepEqual(st.warmRoles, ["orchestrator", "architect"]);
  assert.equal(formatWarmRolesLine(st, ru).trim(), "греем: orchestrator, architect");
  assert.equal(formatWarmRolesLine(getKeepAliveStatus(store, on, "", [], ru, WARM_OFF), ru).trim(), "греем: никого");
  const withNone = getKeepAliveStatus(store, on, "", [], ru, { warmNoRole: true });
  assert.deepEqual(withNone.warmRoles, ["orchestrator", "architect", "none"]);
  assert.equal(formatWarmRolesLine(withNone, ru).trim(), "греем: orchestrator, architect, без роли");
  assert.equal(formatWarmRolesLine(withNone, t).trim(), "warming: orchestrator, architect, no role");
  // Review remark 3: keepAlive off → nobody is warmed; JSON still follows the switches.
  const off = getKeepAliveStatus(store, JSON.stringify({ enabled: false }), "", [], ru);
  assert.deepEqual(off.warmRoles, ["orchestrator", "architect"]);
  assert.equal(formatWarmRolesLine(off, ru).trim(), "греем: никого (keepAlive выключен)");
});

test("PLUG-568 (§36.12 test 51 «Каждый переключатель отдельно») each switch alone: on → one warm ping at due, off → 0 send and cache-expired on cold", async () => {
  const cases: Array<{ key: keyof typeof WARM_OFF; role: string; noRow?: boolean }> = [
    { key: "warmOrchestrator", role: "orchestrator" },
    { key: "warmArchitect", role: "architect" },
    { key: "warmExecutor", role: "executor" },
    { key: "warmAuditor", role: "auditor" },
    { key: "warmResearcher", role: "researcher" },
    { key: "warmNoRole", role: "none" },
    { key: "warmNoRole", role: "none", noRow: true },
  ];
  for (const c of cases) {
    for (const value of [true, false]) {
      const others = Object.fromEntries(Object.keys(WARM_OFF).map((k) => [k, !value]));
      const ctx = createCtx({ warm: { ...others, [c.key]: value } });
      const id = `${c.role}${c.noRow ? "-no-row" : ""}`;
      const label = `${id} ${c.key}=${value}`;
      if (!c.noRow) ctx.store.setThreadRole(id, c.role, c.role === "none" ? "hook" : "owner");
      ctx.addThread(id);
      ctx.contexts.set(id, 150_000);
      const turnEnd = await ownerTurn(ctx, id, 1, T0);
      assert.equal(ctx.store.keepAliveGet(id)?.last_human_turn_at, T0, label);
      ctx.advance(turnEnd + 55 * MIN - ctx.now());
      await ctx.service.keepAlivePass();
      ctx.advance(4 * MIN);
      await ctx.service.keepAlivePass();
      const pings = keepAliveEvents(ctx, "keepalive.ping");
      if (value) {
        assert.equal(ctx.sends.length, 1, `${label}: one ping in [due, cold)`);
        assert.equal(pings.length, 1, label);
        assert.equal(pings[0]!.trigger, "warm", label);
        assert.equal(pings[0]!.role, c.role, label);
      } else {
        assert.equal(ctx.sends.length, 0, `${label}: 0 send in [due, cold)`);
        assert.equal(pings.length, 0, label);
        assert.equal(ctx.store.keepAliveGet(id)?.mode, "warm", label);
        ctx.advance(turnEnd + 60 * MIN - ctx.now());
        await ctx.service.keepAlivePass();
        assert.equal(ctx.sends.length, 0, label);
        assert.deepEqual(keepAliveEvents(ctx, "keepalive.skip").map((e) => e.reason), ["cache-expired"], label);
        if (isClassA(c.role)) assert.equal(ctx.store.keepAliveGet(id)?.mode, "warm", `${label}: Class A row stays`);
        else assert.equal(ctx.store.keepAliveGet(id), null, `${label}: Class B row deleted`);
      }
      assert.equal(ctx.compacts.length, 0, label);
    }
  }
});

function isClassA(role: string): boolean {
  return role === "orchestrator" || role === "architect";
}

test("PLUG-568 (§36.12 test 50 «Класс А») defaults: orchestrator, architect and a role pack extending architect get warm pings", async () => {
  const ctx = createCtx();
  ctx.store.setThreadRole("orch", "orchestrator", "owner");
  ctx.store.setThreadRole("arch", "architect", "owner");
  ctx.store.setThreadRole("pack", "architect", "owner", { packId: "custom-architect", rev: 1 });
  assert.equal(ctx.store.threadRolePack("pack")?.packId, "custom-architect");
  let turnEnd = 0;
  for (const id of ["orch", "arch", "pack"]) {
    ctx.addThread(id);
    turnEnd = await ownerTurn(ctx, id, 1, T0);
  }
  ctx.advance(turnEnd + 55 * MIN - ctx.now());
  await ctx.service.keepAlivePass();
  assert.deepEqual(ctx.sends.map((x) => x.threadId).sort(), ["arch", "orch", "pack"]);
});

test("PLUG-568 (§36.12 test 50 Class B) new owner turn after cache-expired re-registers via ensureState without wake; L2 then cold expires and deletes", async () => {
  // (а) cache-expired → row deleted → next owner turn registers a fresh warm row, no keepalive.wake.
  const ctx = createCtx();
  ctx.store.setThreadRole("b", "executor", "owner");
  ctx.addThread("b");
  const firstEnd = await ownerTurn(ctx, "b", 1, T0);
  ctx.advance(firstEnd + 60 * MIN - ctx.now());
  await ctx.service.keepAlivePass();
  assert.equal(ctx.store.keepAliveGet("b"), null);
  ctx.advance(30 * MIN);
  const secondReq = ctx.now();
  await ownerTurn(ctx, "b", 10, secondReq);
  const row = ctx.store.keepAliveGet("b")!;
  assert.equal(row.mode, "warm");
  assert.equal(row.last_human_turn_at, secondReq);
  assert.equal(keepAliveEvents(ctx, "keepalive.wake").length, 0, "the thread did not sleep");
  assert.equal(ctx.sends.length, 0);

  // (б) L2 at ≥ compactAtTokens: one size compaction, stays warm, no repeat and no ping, then cache-expired + deletion.
  const l2 = createCtx();
  l2.store.setThreadRole("b2", "none", "hook");
  l2.addThread("b2");
  l2.contexts.set("b2", 400_000);
  const end = await ownerTurn(l2, "b2", 1, T0);
  l2.advance(end + 55 * MIN - l2.now());
  await l2.service.keepAlivePass();
  assert.deepEqual(l2.compacts, ["b2"]);
  assert.equal(keepAliveEvents(l2, "keepalive.compact")[0]!.reason, "size");
  assert.equal(l2.store.keepAliveGet("b2")?.mode, "warm");
  l2.advance(2 * MIN);
  await l2.service.keepAlivePass();
  assert.equal(l2.compacts.length, 1, "no repeat L2 on the same turnEnd");
  assert.equal(l2.sends.length, 0, "no ping after L2 with default switches");
  l2.advance(end + 60 * MIN - l2.now());
  await l2.service.keepAlivePass();
  assert.ok(keepAliveEvents(l2, "keepalive.skip").some((e) => e.reason === "cache-expired"));
  assert.equal(l2.store.keepAliveGet("b2"), null);
});

test("PLUG-568 (spec review remark 2) warmOrchestrator off with open work: one cache-expired on cold, row stays, 12 h of 0 send / 0 compact / 0 new events", async () => {
  const ctx = createCtx({ warm: { warmOrchestrator: false } });
  seedWarm(ctx, "coord", T0);
  ctx.contexts.set("coord", 150_000);
  ctx.store.insertTask({ taskKey: "X-568", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, T0);
  assert.equal(keepAliveOpenWork(ctx.store, "coord", "orchestrator", () => false, null), true);
  await ctx.service.keepAlivePass();
  ctx.advance(55 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "no ping in [due, cold)");
  ctx.advance(5 * MIN);
  await ctx.service.keepAlivePass();
  const afterCold = keepAliveEvents(ctx);
  assert.deepEqual(afterCold.map((e) => `${e.kind}:${e.reason ?? ""}`), ["keepalive.skip:cache-expired"]);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm", "Class A row stays warm");
  for (let i = 0; i < 72; i++) {
    ctx.advance(10 * MIN);
    await ctx.service.keepAlivePass();
  }
  assert.equal(ctx.sends.length, 0);
  assert.equal(ctx.compacts.length, 0);
  assert.equal(keepAliveEvents(ctx).length, afterCold.length, "no repeat events in 12 h");
  assert.ok(ctx.store.keepAliveGet("coord"));
});

test("PLUG-568 (§36.12 test 51 «Л3») L3 limit-reset message only while warmOrchestrator is on", async () => {
  const ctx = createCtx({ warm: { warmOrchestrator: false } });
  const asleepAt = T0;
  ctx.store.setThreadRole("coord", "orchestrator", "owner");
  ctx.addThread("coord");
  ctx.store.insertTask({ taskKey: "X-568", projectId: "project-a", coordinatorThreadId: "coord", route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, asleepAt);
  ctx.store.keepAliveUpsert({
    thread_id: "coord", role: "orchestrator", mode: "asleep", asleep_at: asleepAt,
    sleep_reason: "limit", sleep_window: "five-hour", sleep_resets_at: asleepAt + 10 * MIN,
    turn_end_at: asleepAt - MIN, profile_key: "pa", journal_seq: "0",
  }, asleepAt);
  ctx.advance(11 * MIN);
  ctx.service.setUsageCache({
    pa: { status: "ok", fetchedAt: ctx.now(), windows: [
      { label: "five-hour", key: "five-hour", usedPercent: 20, resetsAtMs: asleepAt + 10 * MIN },
    ] },
  });
  await ctx.service.keepAlivePass();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 0, "switch off → 0 limit-reset messages");
  const row = ctx.store.keepAliveGet("coord")!;
  assert.equal(row.mode, "asleep");
  assert.equal(row.sleep_reason, "limit");
  assert.equal(row.last_limit_reset_sleep_at, null, "no L3 dedupe key burnt while off");

  ctx.setWarm({ warmOrchestrator: true });
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1, "switched on → one message on the next pass");
  assert.equal(keepAliveEvents(ctx, "keepalive.ping")[0]!.trigger, "limit-reset");
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");
});

test("PLUG-568 (§36.12 test 51 «Выключение между проходами») warmArchitect switched off after the first ping → 0 send on the next due, no restart", async () => {
  const ctx = createCtx({ warm: { warmArchitect: true } });
  ctx.store.setThreadRole("arch", "architect", "owner");
  ctx.addThread("arch");
  ctx.contexts.set("arch", 150_000);
  const end = await ownerTurn(ctx, "arch", 1, T0);
  ctx.advance(end + 55 * MIN - ctx.now());
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  const pingEnd = await pingTurnDone(ctx, "arch", 10);
  assert.equal(ctx.store.keepAliveGet("arch")?.ping_in_flight, 0);
  ctx.setWarm({ warmArchitect: false });
  ctx.advance(pingEnd + 55 * MIN - ctx.now());
  await ctx.service.keepAlivePass();
  ctx.advance(4 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1, "0 new send after switching off");
  assert.equal(ctx.store.keepAliveGet("arch")?.mode, "warm");
  // (No card / confirmation row for warm* — see project-config-settings-guard.test.ts, PLUG-568.)
});

test("PLUG-568 (§36.12 test 51 «warmNoRole и автоматизация») an automations turn does not extend warming; the same turn from the owner window does", async () => {
  const samples = JSON.parse(readFileSync(new URL("./fixtures/bb-turn-request-origins.json", import.meta.url), "utf8"));
  // Spot-check remarks: request time == T0; context explicitly in [minContextTokens, compactAtTokens);
  // usageLimits unavailable → usageMax unknown, so L1 stage 1 cannot intercept the decision.
  const profiles = {
    pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 3, compactAtTokens: 300_000 },
  };
  const run = async (lateTurn: Record<string, unknown>) => {
    const ctx = createCtx({ profiles, usage: null, warm: { warmNoRole: true } });
    ctx.addThread("chat");
    ctx.contexts.set("chat", 150_000);
    let end = await ownerTurn(ctx, "chat", 1, T0, samples.owner.data);
    assert.equal(ctx.store.keepAliveGet("chat")?.last_human_turn_at, T0);
    let seq = 10;
    for (let i = 1; i <= 3; i++) {
      ctx.advance(end + 55 * MIN - ctx.now());
      await ctx.service.keepAlivePass();
      assert.equal(ctx.sends.length, i, `ping #${i} at ≈ T0 + ${i * 55} min`);
      end = await pingTurnDone(ctx, "chat", seq);
      seq += 3;
    }
    assert.ok(ctx.now() < T0 + 170 * MIN);
    ctx.advance(T0 + 170 * MIN - ctx.now());
    end = await ownerTurn(ctx, "chat", seq, T0 + 170 * MIN, lateTurn, "automation run");
    ctx.advance(end + 55 * MIN - ctx.now());
    await ctx.service.keepAlivePass();
    return ctx;
  };

  const auto = await run(samples.automations.data);
  assert.equal(auto.store.keepAliveGet("chat")?.last_human_turn_at, T0, "automation turn is not human");
  assert.equal(auto.sends.length, 3, "0 send on the due after the automation turn");
  assert.deepEqual(auto.compacts, ["chat"]);
  assert.equal(keepAliveEvents(auto, "keepalive.compact")[0]!.reason, "no-open-work");
  const sleep = keepAliveEvents(auto, "keepalive.sleep");
  assert.equal(sleep.length, 1);
  assert.equal(sleep[0]!.reason, "no-open-work");
  assert.equal(auto.store.keepAliveGet("chat")?.mode, "asleep");
  assert.equal(auto.usageCalls.every((c) => c.refresh === true), true);

  const owner = await run(samples.owner.data);
  assert.equal(owner.store.keepAliveGet("chat")?.last_human_turn_at, T0 + 170 * MIN);
  assert.equal(owner.sends.length, 4, "1 warm ping on the same due");
  assert.equal(keepAliveEvents(owner, "keepalive.ping").at(-1)!.trigger, "warm");
  assert.equal(owner.compacts.length, 0);
});

test("PLUG-568 (§36.12 test 51 «Пинг чату без роли — и ничего больше») warmNoRole: one ping with «no changes», read chat is marked read again", async () => {
  const ctx = createCtx({ warm: { warmNoRole: true } });
  ctx.store.setThreadRole("chat", "none", "hook");
  ctx.addThread("chat");
  ctx.contexts.set("chat", 150_000);
  const end = await ownerTurn(ctx, "chat", 1, T0);
  const dto = ctx.threads.get("chat")!;
  dto.lastReadAt = end + 10;
  dto.latestAttentionAt = end;
  ctx.advance(end + 55 * MIN - ctx.now());
  await ctx.service.keepAlivePass();
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1, "exactly one message in [due, cold)");
  assert.ok(ctx.sends[0]!.text.startsWith("[orchestrator:keepalive]"));
  assert.ok(ctx.sends[0]!.text.includes(t("keepalive.noChanges")));
  const reads = ctx.markReads.length;
  await pingTurnDone(ctx, "chat", 10);
  assert.equal(ctx.markReads.length, reads + 1, "read before the ping → read again");
  ctx.advance(3 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.sends.length, 1);
  assert.equal(ctx.compacts.length, 0);
});

test("PLUG-568 (§36.12 test 51 «Сжатие не зависит от переключателей») all six off: L2, sleep compaction and L1 stage 1 still compact for Class A and Class B", async () => {
  for (const role of ["orchestrator", "none"]) {
    // L2 (size) during an active human session.
    const l2 = createCtx({ warm: WARM_OFF });
    l2.store.setThreadRole("x", role, role === "none" ? "hook" : "owner");
    l2.addThread("x");
    l2.contexts.set("x", 400_000);
    const e1 = await ownerTurn(l2, "x", 1, T0);
    l2.advance(e1 + 55 * MIN - l2.now());
    await l2.service.keepAlivePass();
    assert.deepEqual(keepAliveEvents(l2, "keepalive.compact").map((e) => e.reason), ["size"], `${role}: L2`);

    // Sleep compaction: no human turn, no open work.
    const sl = createCtx({ warm: WARM_OFF });
    sl.store.setThreadRole("x", role, role === "none" ? "hook" : "owner");
    sl.addThread("x");
    sl.contexts.set("x", 150_000);
    const e2 = await ownerTurn(sl, "x", 1, T0, samples568().automations.data, "automation run");
    if (!sl.store.keepAliveGet("x")) await sl.service.keepAlivePass();
    assert.equal(sl.store.keepAliveGet("x")?.last_human_turn_at ?? null, null);
    sl.advance(e2 + 55 * MIN - sl.now());
    await sl.service.keepAlivePass();
    assert.deepEqual(keepAliveEvents(sl, "keepalive.compact").map((e) => e.reason), ["no-open-work"], `${role}: sleep`);
    assert.equal(sl.store.keepAliveGet("x")?.mode, "asleep");

    // L1 stage 1 (85% ≤ usage < 95%).
    const l1 = createCtx({ warm: WARM_OFF });
    l1.store.setThreadRole("x", role, role === "none" ? "hook" : "owner");
    l1.addThread("x");
    l1.contexts.set("x", 150_000);
    const e3 = await ownerTurn(l1, "x", 1, T0);
    l1.advance(e3 + 55 * MIN - l1.now());
    l1.service.setUsageCache({
      pa: { status: "ok", fetchedAt: l1.now(), windows: [{ label: "five-hour", key: "five-hour", usedPercent: 90, resetsAtMs: null }] },
    });
    await l1.service.keepAlivePass();
    assert.deepEqual(keepAliveEvents(l1, "keepalive.compact").map((e) => e.reason), ["limit"], `${role}: L1 stage 1`);
    for (const c of [l2, sl, l1]) assert.equal(c.sends.length, 0, `${role}: no send with all switches off`);
  }
});

function samples568() {
  return JSON.parse(readFileSync(new URL("./fixtures/bb-turn-request-origins.json", import.meta.url), "utf8"));
}

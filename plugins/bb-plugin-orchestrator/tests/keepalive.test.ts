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
  keepAliveOpenWork,
  parseCacheProfiles,
  parseKeepAlive,
  selectProfile,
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
} = {}) {
  let now = opts.now ?? T0;
  const store = makeStore();
  store.metaSet("keepalive_accepted:keepAlive", JSON.stringify(opts.keepAlive ?? { enabled: true }));
  store.metaSet("keepalive_accepted:cacheProfiles", JSON.stringify(opts.profiles ?? {
    "pa": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: 300000, compactOnSleep: true },
    "pa/fast": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12, compactAtTokens: 300000 },
  }));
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
  exec.store.setThreadRole("worker", "executor", "owner");
  exec.addThread("worker");
  exec.addEvents("worker", [ev(1, "turn/completed", turnEnd, {}, "turn-old")]);
  exec.advance(55 * MIN);
  await exec.service.keepAlivePass();
  assert.equal(exec.sends.length + exec.compacts.length, 0);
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
  const usage85 = { pa: { status: "ok", windows: [{ label: "five-hour", usedPercent: 85, resetsAt: new Date(T0 + 30 * MIN).toISOString() }] } };
  const ctx = createCtx({ usage: usage85 });
  const turnEnd = T0;
  seedWarm(ctx, "coord", turnEnd);
  ctx.advance(10 * MIN);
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
  ctx.contexts.set("coord", 310000);
  ctx.advance(10 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  assert.equal(ctx.store.keepAliveGet("coord")?.mode, "warm");
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1, "same turn end cannot compact twice");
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
    if (raw === "" || raw === "{bad") ctx.store.metaSet("keepalive_accepted:keepAlive", raw);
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
  ctx.contexts.set("coord", 350000);
  ctx.advance(10 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1);
  assert.equal(ctx.store.keepAliveGet("coord")?.last_compact_turn_end, T0);

  ctx.advance(45 * MIN);
  await ctx.service.keepAlivePass();
  assert.equal(ctx.compacts.length, 1, "Rule 14 must not send repeat /compact for same turnEnd");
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
  assert.equal(ctx85Big.compacts.length, 1);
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
  seedWarm(ctx, "coord", base);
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

  ctx.store.metaSet("keepalive_accepted:keepAlive", JSON.stringify({ enabled: false }));
  await ctx.service.keepAlivePass();
  ctx.store.metaSet("keepalive_accepted:keepAlive", JSON.stringify({ enabled: true }));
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
  ctx.advance(10 * MIN);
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

  // Still 350k before due -> 0 repeated L2 compacts; ping fires at T0 + 55m
  ctx.advance(55 * MIN - (ctx.now() - T0));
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
  epCtx.contexts.set("coord", 350000);
  epCtx.advance(10 * MIN);
  await epCtx.service.keepAlivePass();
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
  pCtx.contexts.set("coord", 350000);
  pCtx.advance(10 * MIN);
  await pCtx.service.keepAlivePass();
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
    t,
    now: () => nowMs,
  });

  store.metaSet("keepalive_accepted:keepAlive", JSON.stringify({ enabled: true }));
  store.metaSet("keepalive_accepted:cacheProfiles", JSON.stringify({
    pa: { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 1000, maxWarmHours: 12 },
  }));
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
  ctx.store.metaSet("keepalive_accepted:cacheProfiles", JSON.stringify({}));
  ctx.advance(MIN);
  await ctx.service.keepAlivePass();
  state = ctx.store.keepAliveGet("coord")!;
  assert.equal(state.mode, "asleep");
  assert.equal(state.profile_key, null);

  // The profile comes back and the owner writes → the thread wakes within 2 passes.
  ctx.store.metaSet("keepalive_accepted:cacheProfiles", JSON.stringify(fastOnly));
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

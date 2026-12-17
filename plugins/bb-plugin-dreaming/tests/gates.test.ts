import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import {
  evaluateGates,
  isLocalTimeInWindow,
  runScheduledSweepTick,
  type GateThreadInfo,
  type ThreadsGateApi,
} from "../src/gates.js";
import { parseDreamingSettings, type DreamingSettings } from "../src/settings.js";
import {
  DREAM_MIGRATIONS,
  commitRunProposalsAndThemes,
  getRunRow,
  listRunRows,
  recoverStaleLocks,
  tryAcquireRunLock,
  updateRun,
} from "../src/store.js";

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of DREAM_MIGRATIONS) {
    db.exec(sql);
  }
  return db;
}

function makeLocalTimeMs(hour: number, minute: number, dayOffset = 0): number {
  const d = new Date(2026, 11, 17 + dayOffset, hour, minute, 0, 0);
  return d.getTime();
}

function makeSettings(overrides: Partial<DreamingSettings> = {}): DreamingSettings {
  const base = parseDreamingSettings({}).settings;
  return { ...base, ...overrides };
}

function makeThreadsApi(
  threads: GateThreadInfo[],
  running: Array<{ id: string; hostId: string | null }> = [],
): ThreadsGateApi {
  return {
    async list(args) {
      if (args.archived) return [];
      return threads.slice(args.offset, args.offset + args.limit);
    },
    async listRunning() {
      return running;
    },
  };
}

test("D3 gates: scheduleEnabled defaults to false and tick touches neither DB nor SDK", async () => {
  const db = createTestDb();
  try {
    let sdkCalled = false;
    const settings = makeSettings();
    assert.equal(settings.scheduleEnabled, false);

    const res = await runScheduledSweepTick({
      db,
      loadSettings: async () => settings,
      listAllProjectIds: async () => {
        sdkCalled = true;
        return ["proj_demo"];
      },
      threads: {
        async list() {
          sdkCalled = true;
          return [];
        },
        async listRunning() {
          sdkCalled = true;
          return [];
        },
      },
      executeLockedRun: async () => {
        sdkCalled = true;
      },
    });

    assert.deepEqual(res, { status: "disabled" });
    assert.equal(sdkCalled, false);
    assert.equal(listRunRows(db, 10).length, 0);
  } finally {
    db.close();
  }
});

test("D3 gates: individually closed Time, Activity, and Quiet gates give skipped/gates-closed; all open starts run", async () => {
  const now = makeLocalTimeMs(3, 0, 0); // 03:00 local, inside 02:00-06:00
  const goodThreads: GateThreadInfo[] = [
    { id: "thr_demo1", title: "1", createdAt: makeLocalTimeMs(10, 0, -2), updatedAt: now - 60 * 60_000, parentThreadId: null, originPluginId: null },
    { id: "thr_demo2", title: "2", createdAt: makeLocalTimeMs(11, 0, -2), updatedAt: now - 60 * 60_000, parentThreadId: null, originPluginId: null },
    { id: "thr_demo3", title: "3", createdAt: makeLocalTimeMs(10, 0, -1), updatedAt: now - 60 * 60_000, parentThreadId: null, originPluginId: null },
    { id: "thr_demo4", title: "4", createdAt: makeLocalTimeMs(12, 0, -1), updatedAt: now - 60 * 60_000, parentThreadId: null, originPluginId: null },
    { id: "thr_demo5", title: "5", createdAt: makeLocalTimeMs(14, 0, -1), updatedAt: now - 60 * 60_000, parentThreadId: null, originPluginId: null },
  ];

  // 1. Time gate closed (last successful full run 10 hours ago)
  {
    const db = createTestDb();
    const lk = tryAcquireRunLock(db, { projectId: "proj_demo", trigger: "manual", mode: "full", applyMode: "smart-auto", startedAt: now - 11 * 3_600_000 });
    assert.equal(lk.ok, true);
    updateRun(db, lk.runId, { status: "succeeded", finished_at: now - 10 * 3_600_000 });

    const tick = await runScheduledSweepTick({
      db,
      loadSettings: async () => makeSettings({ scheduleEnabled: true, projectIds: ["proj_demo"] }),
      listAllProjectIds: async () => ["proj_demo"],
      threads: makeThreadsApi(goodThreads),
      executeLockedRun: async () => {
        throw new Error("should not start");
      },
      nowFn: () => now,
    });
    assert.equal(tick.status, "skipped");
    if (tick.status === "skipped") {
      assert.equal(tick.skipReason, "gates-closed");
      assert.equal(tick.snapshots?.proj_demo.time.open, false);
    }
    db.close();
  }

  // 2. Activity gate closed: 4 threads
  {
    const db = createTestDb();
    const ev = await evaluateGates("proj_demo", now, {
      db,
      settings: makeSettings({ scheduleEnabled: true }),
      threads: makeThreadsApi(goodThreads.slice(0, 4)),
    });
    assert.equal(ev.snapshot.activity.open, false);
    assert.equal(ev.snapshot.open, false);
    db.close();
  }

  // 3. Activity gate closed: 5 threads all on 1 calendar day
  {
    const db = createTestDb();
    const oneDayThreads = goodThreads.map((t, i) => ({
      ...t,
      createdAt: makeLocalTimeMs(10 + i, 0, -1),
    }));
    const ev = await evaluateGates("proj_demo", now, {
      db,
      settings: makeSettings({ scheduleEnabled: true }),
      threads: makeThreadsApi(oneDayThreads),
    });
    assert.equal(ev.snapshot.activity.newThreads, 5);
    assert.equal(ev.snapshot.activity.distinctDays, 1);
    assert.equal(ev.snapshot.activity.open, false);
    db.close();
  }

  // 4. Quiet gate closed: running thread, activity 10 min ago, outside window
  {
    const db = createTestDb();
    const evRunning = await evaluateGates("proj_demo", now, {
      db,
      settings: makeSettings({ scheduleEnabled: true }),
      threads: makeThreadsApi(goodThreads, [{ id: "thr_demo1", hostId: null }]),
    });
    assert.equal(evRunning.snapshot.quiet.open, false);

    const recentThreads = goodThreads.map((t, i) =>
      i === 0 ? { ...t, updatedAt: now - 10 * 60_000 } : t,
    );
    const evRecent = await evaluateGates("proj_demo", now, {
      db,
      settings: makeSettings({ scheduleEnabled: true }),
      threads: makeThreadsApi(recentThreads),
    });
    assert.equal(evRecent.snapshot.quiet.open, false);

    const outsideWindowNow = makeLocalTimeMs(12, 0, 0);
    const evWindow = await evaluateGates("proj_demo", outsideWindowNow, {
      db,
      settings: makeSettings({ scheduleEnabled: true }),
      threads: makeThreadsApi(goodThreads),
    });
    assert.equal(evWindow.snapshot.quiet.inWindow, false);
    assert.equal(evWindow.snapshot.quiet.open, false);
    db.close();
  }

  // 5. Window crossing midnight (23:00 -> 03:00)
  assert.equal(isLocalTimeInWindow(makeLocalTimeMs(23, 30), "23:00", "03:00"), true);
  assert.equal(isLocalTimeInWindow(makeLocalTimeMs(1, 15), "23:00", "03:00"), true);
  assert.equal(isLocalTimeInWindow(makeLocalTimeMs(3, 0), "23:00", "03:00"), false);
  assert.equal(isLocalTimeInWindow(makeLocalTimeMs(15, 0), "23:00", "03:00"), false);

  // 6. All three gates open -> starts run
  {
    const db = createTestDb();
    let executedRunId: number | null = null;
    const tick = await runScheduledSweepTick({
      db,
      loadSettings: async () => makeSettings({ scheduleEnabled: true, projectIds: ["proj_demo"] }),
      listAllProjectIds: async () => ["proj_demo"],
      threads: makeThreadsApi(goodThreads),
      executeLockedRun: async ({ runId }) => {
        executedRunId = runId;
        updateRun(db, runId, { status: "succeeded", finished_at: now + 1000 });
      },
      nowFn: () => now,
    });
    assert.equal(tick.status, "started");
    assert.ok(executedRunId !== null);
    db.close();
  }
});

test("D3 gates: single-flight lock returns locked, stale running lock becomes failed/stale-lock", () => {
  const db = createTestDb();
  try {
    const first = tryAcquireRunLock(db, {
      projectId: "proj_demo",
      trigger: "manual",
      mode: "full",
      applyMode: "smart-auto",
      startedAt: 1000,
    });
    assert.equal(first.ok, true);

    const second = tryAcquireRunLock(db, {
      projectId: "proj_demo",
      trigger: "manual",
      mode: "full",
      applyMode: "smart-auto",
      startedAt: 2000,
    });
    assert.deepEqual(second, { ok: false, reason: "locked" });

    // Recover stale lock older than maxAgeMs
    const recovered = recoverStaleLocks(db, 45 * 60_000, 1000 + 60 * 60_000);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].runId, first.runId);
    const row = getRunRow(db, first.runId);
    assert.equal(row?.status, "failed");
    assert.equal(row?.error, "stale-lock");

    // Lock can now be acquired again
    const third = tryAcquireRunLock(db, {
      projectId: "proj_demo",
      trigger: "manual",
      mode: "full",
      applyMode: "smart-auto",
      startedAt: 1000 + 61 * 60_000,
    });
    assert.equal(third.ok, true);
  } finally {
    db.close();
  }
});

test("D3/D6 server integration: scheduled no-signals skips LLM, gates-closed invalidates cache, getProposal uses memory/<name>.md diff header", async () => {
  const db = new Database(":memory:");
  let scheduledHandler: (() => Promise<void>) | null = null;
  let rpcHandlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {};
  const invalidatedTags: string[][] = [];
  const logErrors: string[] = [];
  let spawnCalls = 0;

  const nowHour = new Date().getHours();
  const winStart = `${String(nowHour).padStart(2, "0")}:00`;
  const winEnd = `${String((nowHour + 2) % 24).padStart(2, "0")}:00`;

  let currentSettings: Record<string, unknown> = {
    scheduleEnabled: true,
    projectIds: "proj_demo",
    knowledgeRoots: "",
    dreamsExportPath: "",
    activityMinThreads: 0,
    activityMinDays: 0,
    timeGateHours: 1,
    quietMinutes: 0,
    windowStart: winStart,
    windowEnd: winEnd,
    scanClaudeMemory: false,
  };

  const mockBb = {
    settings: {
      define() {
        return {
          async get() {
            return currentSettings;
          },
          onChange() {
            return () => {};
          },
        };
      },
    },
    storage: {
      database() {
        return db;
      },
      migrate(targetDb: Database.Database, migrations: readonly string[]) {
        for (const sql of migrations) targetDb.exec(sql);
      },
    },
    background: {
      schedule(_name: string, _cron: string, fn: () => Promise<void>) {
        scheduledHandler = fn;
      },
    },
    rpc: {
      register(_contract: unknown, handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>>) {
        rpcHandlers = handlers;
      },
      experimental_invalidate(tags: readonly string[]) {
        invalidatedTags.push([...tags]);
      },
    },
    cli: {
      register() {},
    },
    log: {
      info() {},
      warn() {},
      error(msg: string) {
        logErrors.push(msg);
      },
    },
    sdk: {
      projects: {
        async list() {
          return [{ id: "proj_demo", sources: [] }];
        },
        async get() {
          return { id: "proj_demo", sources: [] };
        },
      },
      plugins: {
        async callRpc() {
          return { memories: [] };
        },
      },
      providers: {
        async models() {
          return { providers: [] };
        },
      },
      threads: {
        async list() {
          return [];
        },
        async listRunning() {
          return [];
        },
        async spawn() {
          spawnCalls++;
          return { id: "thr_should_not_spawn" };
        },
        async wait() {
          return { matched: true };
        },
        async get() {
          return { status: "idle" };
        },
        async output() {
          return { output: null };
        },
        async stop() {},
        async archive() {},
      },
    },
  } as unknown as BbPluginApi;

  try {
    await plugin(mockBb);
    const runTick = scheduledHandler as (() => Promise<void>) | null;
    assert.ok(runTick, "dream-sweep handler must be registered");

    // 1. Scheduled run with 0 signals and 0 new threads executes real server.ts executeLockedRun -> skipped/no-signals, 0 spawns
    await runTick();
    assert.deepEqual(logErrors, []);
    assert.equal(spawnCalls, 0);
    const runsAfterNoSignals = listRunRows(db, 10);
    assert.equal(runsAfterNoSignals.length, 1);
    assert.equal(runsAfterNoSignals[0].status, "skipped");
    assert.equal(runsAfterNoSignals[0].skip_reason, "no-signals");

    // 2. Scheduled tick with gates closed (activityMinThreads: 99) invalidates dreaming:runs and dreaming:diary
    invalidatedTags.length = 0;
    currentSettings = { ...currentSettings, activityMinThreads: 99, activityMinDays: 2 };
    await runTick();
    const runsAfterClosed = listRunRows(db, 10);
    assert.equal(runsAfterClosed.length, 2);
    assert.equal(runsAfterClosed[0].status, "skipped");
    assert.equal(runsAfterClosed[0].skip_reason, "gates-closed");
    const flatTags = invalidatedTags.flat();
    assert.ok(flatTags.includes("dreaming:runs"));
    assert.ok(flatTags.includes(`dreaming:run:${runsAfterClosed[0].id}`));
    assert.ok(flatTags.includes("dreaming:diary"));

    // 3. getProposal builds unifiedPatch headers with memory/<name>.md for update, prune, merge, pinned.conflict
    const runId = runsAfterClosed[0].id;
    const inserted = commitRunProposalsAndThemes(db, {
      runId,
      themesJson: "[]",
      proposals: [
        {
          runId,
          projectId: "proj_demo",
          kind: "memory.update",
          semanticTitle: "Update note",
          themeId: "t1",
          rationale: "r",
          payloadJson: JSON.stringify({ memoryId: "mem_1", expectedVersion: 1, summary: "New" }),
          beforeJson: JSON.stringify({ id: "mem_1", name: "deploy-rule" }),
          afterJson: JSON.stringify({ id: "mem_1", name: "deploy-rule" }),
          beforeText: "old line\n",
          afterText: "new line\n",
          signalsJson: "{}",
          score: 80,
          evidenceRefsJson: "[]",
          fingerprint: "fp-hdr-update",
          createdAt: 1000,
        },
        {
          runId,
          projectId: "proj_demo",
          kind: "memory.merge",
          semanticTitle: "Merge notes",
          themeId: "t1",
          rationale: "r",
          payloadJson: JSON.stringify({ keepId: "mem_1", mergeIds: ["mem_2"] }),
          beforeJson: JSON.stringify({ keep: { id: "mem_1", name: "canonical-rule" }, merge: [] }),
          afterJson: JSON.stringify({ keep: { id: "mem_1", name: "canonical-rule" } }),
          beforeText: "a\n",
          afterText: "b\n",
          signalsJson: "{}",
          score: 80,
          evidenceRefsJson: "[]",
          fingerprint: "fp-hdr-merge",
          createdAt: 1001,
        },
        {
          runId,
          projectId: "proj_demo",
          kind: "memory.prune",
          semanticTitle: "Prune note",
          themeId: "t1",
          rationale: "r",
          payloadJson: JSON.stringify({ memoryId: "mem_3", expectedVersion: 1 }),
          beforeJson: JSON.stringify({ id: "mem_3", name: "obsolete-rule" }),
          afterJson: JSON.stringify(null),
          beforeText: "gone\n",
          afterText: "",
          signalsJson: "{}",
          score: 80,
          evidenceRefsJson: "[]",
          fingerprint: "fp-hdr-prune",
          createdAt: 1002,
        },
        {
          runId,
          projectId: "proj_demo",
          kind: "pinned.conflict",
          semanticTitle: "Pinned conflict",
          themeId: "t1",
          rationale: "r",
          payloadJson: JSON.stringify({ memoryId: "mem_4", expectedVersion: 1, conflictType: "broken-path", suggested: {} }),
          beforeJson: JSON.stringify({ id: "mem_4", name: "pinned-policy" }),
          afterJson: JSON.stringify({ id: "mem_4", name: "pinned-policy" }),
          beforeText: "same\n",
          afterText: "changed\n",
          signalsJson: "{}",
          score: 80,
          evidenceRefsJson: "[]",
          fingerprint: "fp-hdr-pinned",
          createdAt: 1003,
        },
      ],
      initialDroppedCount: 0,
      now: 1000,
    });

    const expectedNames = ["deploy-rule", "canonical-rule", "obsolete-rule", "pinned-policy"];
    for (let i = 0; i < expectedNames.length; i++) {
      const detail = (await rpcHandlers.getProposal(
        { id: inserted.insertedIds[i] },
        { experimental_caller: { kind: "client" } },
      )) as { proposal: { unifiedPatch: string } | null };
      assert.ok(detail.proposal, `Proposal #${i} must exist`);
      assert.ok(
        detail.proposal.unifiedPatch.includes(`--- a/memory/${expectedNames[i]}.md`),
        `Expected memory/${expectedNames[i]}.md in patch header, got:\n${detail.proposal.unifiedPatch}`,
      );
      assert.ok(
        detail.proposal.unifiedPatch.includes(`+++ b/memory/${expectedNames[i]}.md`),
        `Expected +++ b/memory/${expectedNames[i]}.md in patch header`,
      );
    }
  } finally {
    db.close();
  }
});

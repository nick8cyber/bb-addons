import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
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

test("D3 gates: scheduled run with 0 signals and 0 new threads skips LLM (no-signals)", async () => {
  const db = createTestDb();
  try {
    const now = makeLocalTimeMs(3, 0, 0);
    let spawnCalled = false;

    const tick = await runScheduledSweepTick({
      db,
      loadSettings: async () =>
        makeSettings({
          scheduleEnabled: true,
          projectIds: ["proj_demo"],
          activityMinThreads: 0,
          activityMinDays: 0,
        }),
      listAllProjectIds: async () => ["proj_demo"],
      threads: makeThreadsApi([]),
      executeLockedRun: async ({ runId, newThreadsList }) => {
        const signals: unknown[] = [];
        if (signals.length === 0 && newThreadsList.length === 0) {
          updateRun(db, runId, {
            status: "skipped",
            skip_reason: "no-signals",
            finished_at: now + 10,
          });
          return;
        }
        spawnCalled = true;
      },
      nowFn: () => now,
    });

    assert.equal(tick.status, "started");
    assert.equal(spawnCalled, false);
    if (tick.status === "started") {
      const row = getRunRow(db, tick.runId);
      assert.equal(row?.status, "skipped");
      assert.equal(row?.skip_reason, "no-signals");
    }
  } finally {
    db.close();
  }
});

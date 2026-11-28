import assert from "node:assert/strict";
import test from "node:test";
import { runThreadsArchiveIdle } from "../src/modules/threads-archive-idle.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { emptyProtectionSnapshot } from "../src/protection.js";

function makeJournal() {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();
  return journal;
}

test("blocker 2: archiveIdle uses runtime automation protection data", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];
  const protection = emptyProtectionSnapshot();
  protection.automationTargets.add("thr-duty");

  const res = await runThreadsArchiveIdle(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async () => [
          { id: "thr-duty", status: "idle", updatedAt: now - 60 * 86400000, eventCount: 1 },
        ],
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => protection,
    },
    "apply",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((reason) => reason.includes("automation target")));
});

test("blocker 2: archiveIdle fails closed when protection data is unavailable", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const res = await runThreadsArchiveIdle(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async () => [{ id: "thr-root", status: "idle", updatedAt: now - 60 * 86400000 }],
        archive: async () => {},
      },
      journal,
      nowMs: () => now,
    },
    "report",
  );

  assert.equal(res.status, "skipped");
  assert.equal(res.itemsActioned, 0);
});

test("owner requirement 3: archiveHiddenSubagents archives idle hidden subagents if clean, skips orchestrator and dirty worktrees", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const threads = [
    // 1. Task subagent with clean worktree, 4 days idle -> should be archived
    {
      id: "thr-tasks-clean",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 4 * 86400000,
    },
    // 2. Advisor subagent with dirty worktree, 4 days idle -> should NOT be archived
    {
      id: "thr-advisor-dirty",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "advisor",
      updatedAt: now - 4 * 86400000,
    },
    // 3. Orchestrator subagent -> should NOT be touched (owned by janitor)
    {
      id: "thr-orchestrator",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "orchestrator",
      updatedAt: now - 4 * 86400000,
    },
  ];

  const res = await runThreadsArchiveIdle(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.archiveIdle": {
          enabled: true,
          afterDays: 30,
          schedule: "0 2 * * *",
          archiveHiddenSubagents: {
            enabled: true,
            afterDays: 2,
            origins: ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
          },
        },
      },
    },
    {
      sdkThreads: {
        list: async () => threads,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
      },
      checkWorktreeClean: async (threadId) => {
        return threadId === "thr-tasks-clean";
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(archived, ["thr-tasks-clean"]);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((k) => k.includes("uncommitted changes")));
});

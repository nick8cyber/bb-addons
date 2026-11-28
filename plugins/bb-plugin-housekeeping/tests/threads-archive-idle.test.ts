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

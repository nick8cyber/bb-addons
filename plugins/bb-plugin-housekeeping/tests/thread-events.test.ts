import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteThreadEventReader } from "../src/thread-events.js";

test("SqliteThreadEventReader: reads max sequence, caches, and supports bypassCache/clearCache", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "housekeeping-events-test-"));
  const dbPath = join(tmpDir, "bb.db");

  try {
    // Setup test DB with events table and covering index
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL
      );
      CREATE INDEX events_thread_sequence_idx ON events (thread_id, sequence);
    `);

    db.exec(`
      INSERT INTO events (id, thread_id, sequence, type) VALUES
        ('e1', 'thr-1', 1, 'turn/started'),
        ('e2', 'thr-1', 5, 'turn/completed'),
        ('e3', 'thr-2', 12, 'item/started');
    `);
    db.close();

    const reader = new SqliteThreadEventReader(dbPath);

    // 1. Initial read
    const count1 = await reader.getEventCount("thr-1");
    assert.equal(count1, 5);

    const count2 = await reader.getEventCount("thr-2");
    assert.equal(count2, 12);

    const countMissing = await reader.getEventCount("thr-nonexistent");
    assert.equal(countMissing, 0);

    // 2. Insert new event into db behind the reader's back
    const dbWrite = new DatabaseSync(dbPath);
    dbWrite.exec("INSERT INTO events (id, thread_id, sequence, type) VALUES ('e4', 'thr-1', 42, 'turn/completed')");
    dbWrite.close();

    // Without bypassCache, cached count (5) is returned
    const cachedCount = await reader.getEventCount("thr-1");
    assert.equal(cachedCount, 5);

    // With bypassCache: true, fresh count (42) is returned
    const freshCount = await reader.getEventCount("thr-1", { bypassCache: true });
    assert.equal(freshCount, 42);

    // Insert another event
    const dbWrite2 = new DatabaseSync(dbPath);
    dbWrite2.exec("INSERT INTO events (id, thread_id, sequence, type) VALUES ('e5', 'thr-1', 99, 'turn/completed')");
    dbWrite2.close();

    // After clearCache(), normal read returns fresh count
    reader.clearCache();
    const afterClear = await reader.getEventCount("thr-1");
    assert.equal(afterClear, 99);

    // Batch getEventCounts
    const countsMap = await reader.getEventCounts(["thr-1", "thr-2", "thr-nonexistent"]);
    assert.equal(countsMap.get("thr-1"), 99);
    assert.equal(countsMap.get("thr-2"), 12);
    assert.equal(countsMap.get("thr-nonexistent"), 0);

    reader.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SqliteThreadEventReader: fails closed on nonexistent or corrupted DB", async () => {
  const nonExistentPath = join(tmpdir(), "nonexistent-dir-12345", "bb.db");
  const reader = new SqliteThreadEventReader(nonExistentPath);

  await assert.rejects(
    async () => {
      await reader.getEventCount("thr-1");
    },
    /unable to open database file/i,
  );
});

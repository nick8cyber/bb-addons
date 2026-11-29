import assert from "node:assert/strict";
import test from "node:test";
import { runHostTmp, getNewestMtimeMs } from "../src/modules/host-tmp.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { mkdtempSync, writeFileSync, utimesSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("§11.5 / §5.3: Directory in tmp with recent file inside is protected even if top directory is old", async () => {
  const baseTmp = mkdtempSync(join(tmpdir(), "housekeeping-tmp-test-"));
  const subDir = join(baseTmp, "old-dir-with-new-file");
  mkdirSync(subDir);

  const now = Date.now();
  const oldTime = (now - 20 * 86400000) / 1000; // 20 days ago

  // Make top dir old
  utimesSync(subDir, oldTime, oldTime);

  // Put a FRESH file inside subDir (created just now)
  const freshFile = join(subDir, "fresh.log");
  writeFileSync(freshFile, "fresh content");

  const newestMtime = await getNewestMtimeMs(subDir);
  assert.ok(now - newestMtime < 60000, "Newest mtime reflects the fresh file inside");

  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const res = await runHostTmp(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      tmpDir: baseTmp,
      journal,
      nowMs: () => now,
    },
    "report",
  );

  // Directory should NOT be actioned because it contains a fresh file inside!
  assert.equal(res.itemsActioned, 0);
  assert.equal(res.skippedReasons!["Recent activity inside (< 7d)"], 1);
});

test("§11.6 / §5.4: Directory containing a BB environment is protected", async () => {
  const baseTmp = mkdtempSync(join(tmpdir(), "housekeeping-tmp-test-"));
  const envDir = join(baseTmp, "stale-env-dir");
  mkdirSync(envDir);

  const now = Date.now();
  const oldTime = (now - 20 * 86400000) / 1000;
  utimesSync(envDir, oldTime, oldTime);

  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const res = await runHostTmp(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      tmpDir: baseTmp,
      journal,
      nowMs: () => now,
      hasBbEnvironmentInDir: (dir) => dir.includes("stale-env-dir"),
    },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(res.skippedReasons!["BB environment present inside"], 1);
});

test("§5.5: Directory with active running process cwd is protected", async () => {
  const baseTmp = mkdtempSync(join(tmpdir(), "housekeeping-tmp-test-"));
  const busyDir = join(baseTmp, "busy-process-dir");
  mkdirSync(busyDir);

  const now = Date.now();
  const oldTime = (now - 20 * 86400000) / 1000;
  utimesSync(busyDir, oldTime, oldTime);

  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const res = await runHostTmp(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      tmpDir: baseTmp,
      journal,
      nowMs: () => now,
      hasProcessInDir: (dir) => dir.includes("busy-process-dir"),
    },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(res.skippedReasons!["Active process is running with cwd inside"], 1);
});

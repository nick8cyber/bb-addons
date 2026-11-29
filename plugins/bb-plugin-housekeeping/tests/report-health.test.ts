import assert from "node:assert/strict";
import test from "node:test";
import { runReportHealth } from "../src/modules/report-health.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { MockThreadEventReader } from "../src/thread-events.js";

test("§12.5 / §6.7: report.health identifies heavy threads and protects live ones", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const mockArchived = [
    { id: "thr-archived-heavy", title: "Old Heavy Task", archivedAt: Date.now() - 50000 },
    { id: "thr-archived-normal", title: "Old Short Task", archivedAt: Date.now() - 50000 },
  ];
  const mockActive = [
    { id: "thr-live-giant", title: "Active Coordinator", status: "active" },
    { id: "thr-live-normal", title: "Active Normal", status: "active" },
  ];

  const eventReader = new MockThreadEventReader({
    "thr-archived-heavy": 28000,
    "thr-archived-normal": 150,
    "thr-live-giant": 35000,
    "thr-live-normal": 200,
  });

  const { result, data } = await runReportHealth(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async (args) => (args?.archived ? mockArchived : mockActive),
      },
      journal,
      eventReader,
      mockDiskStats: { totalBytes: 100 * 1024 * 1024 * 1024, freeBytes: 14 * 1024 * 1024 * 1024 },
      mockDbStats: { dbSizeBytes: 8 * 1024 * 1024 * 1024, walSizeBytes: 200 * 1024 * 1024, freePages: 89 },
    },
  );

  assert.equal(result.status, "ok");
  assert.equal(data.giantThreads.length, 2); // 2 threads >= 25,000 events
  assert.equal(data.database.totalThreads, 4);
  assert.equal(data.disk.freeGb, 14);

  const liveGiant = data.giantThreads.find((t) => t.threadId === "thr-live-giant");
  assert.ok(liveGiant);
  assert.equal(liveGiant.isProtected, true);
  assert.ok(liveGiant.recommendation.includes("FORBIDDEN (VETO)"));
});

test("report.health fails closed when eventReader is missing or fails", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  // 1. Missing eventReader
  const resMissing = await runReportHealth(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: { list: async () => [] },
      journal,
    },
  );
  assert.equal(resMissing.result.status, "error");
  assert.ok(resMissing.result.error?.includes("reader is unavailable"));

  // 2. Failing eventReader
  const failingReader = new MockThreadEventReader();
  failingReader.shouldFail = true;
  const resFailing = await runReportHealth(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: { list: async () => [{ id: "thr-1" }] },
      journal,
      eventReader: failingReader,
    },
  );
  assert.equal(resFailing.result.status, "error");
  assert.ok(resFailing.result.error?.includes("Failed to query event counts"));
});

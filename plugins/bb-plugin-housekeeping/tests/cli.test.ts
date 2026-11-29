import assert from "node:assert/strict";
import test from "node:test";
import { HousekeepingEngine } from "../src/engine.js";
import { executeHousekeepingCli } from "../src/cli.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { MockThreadEventReader } from "../src/thread-events.js";

function setupEngine() {
  const db = createTestDb();
  const sdkThreads = {
    list: async () => [
      { id: "thr-1", title: "Task 1", archivedAt: Date.now() - 20 * 86400000, status: "idle" },
    ],
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      title: "Task 1",
      projectId: "proj-test",
      status: "active",
      archivedAt: Date.now() - 20 * 86400000,
    }),
    delete: async () => {},
  };

  const eventReader = new MockThreadEventReader({ "thr-1": 30000 });

  const engine = new HousekeepingEngine({
    config: { ...DEFAULT_CONFIG, enabled: true },
    db,
    sdkThreads: sdkThreads as never,
    eventReader,
  });

  return { engine, db };
}

test("CLI: status command formats text and json", async () => {
  const { engine } = setupEngine();

  const textRes = await executeHousekeepingCli(["status"], engine);
  assert.equal(textRes.exitCode, 0);
  assert.ok(textRes.stdout.includes("Housekeeping status:"));
  assert.ok(textRes.stdout.includes("threads.deleteArchived"));

  const jsonRes = await executeHousekeepingCli(["status", "--json"], engine);
  assert.equal(jsonRes.exitCode, 0);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.enabled, true);
  assert.ok(parsed.modules["threads.deleteArchived"]);
});

test("CLI: config validate command passes on valid config", async () => {
  const { engine } = setupEngine();

  const res = await executeHousekeepingCli(["config", "validate"], engine);
  assert.equal(res.exitCode, 0);
  assert.ok(res.stdout.includes("Configuration is valid"));

  const jsonRes = await executeHousekeepingCli(["config", "validate", "--json"], engine);
  assert.equal(jsonRes.exitCode, 0);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.valid, true);
});

test("CLI: report command runs preview without modifying state", async () => {
  const { engine } = setupEngine();

  const res = await executeHousekeepingCli(["report", "--module", "threads.deleteArchived"], engine);
  assert.equal(res.exitCode, 0);
  assert.ok(res.stdout.includes("Housekeeping preview report"));
  assert.ok(res.stdout.includes("threads.deleteArchived"));
});

test("CLI: journal command lists recorded actions", async () => {
  const { engine } = setupEngine();
  // Record an action
  engine.getJournal().record({
    timestamp: new Date().toISOString(),
    module: "threads.deleteArchived",
    mode: "report",
    action: "report",
    targetId: "thr-test",
    targetType: "thread",
    status: "ok",
    reason: "Test entry",
  });

  const res = await executeHousekeepingCli(["journal"], engine);
  assert.equal(res.exitCode, 0);
  assert.ok(res.stdout.includes("thr-test"));
  assert.ok(res.stdout.includes("Test entry"));

  const jsonRes = await executeHousekeepingCli(["journal", "--json"], engine);
  assert.equal(jsonRes.exitCode, 0);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].targetId, "thr-test");
});

test("CLI: giant-thread-summary command outputs markdown", async () => {
  const { engine } = setupEngine();

  const res = await executeHousekeepingCli(["giant-thread-summary", "thr-1"], engine);
  assert.equal(res.exitCode, 0);
  assert.ok(res.stdout.includes("Giant Thread Handoff Summary"));
  assert.ok(res.stdout.includes("thr-1"));
});

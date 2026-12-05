import assert from "node:assert/strict";
import test from "node:test";
import { HousekeepingEngine } from "../src/engine.js";
import { executeHousekeepingCli } from "../src/cli.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { MockThreadEventReader } from "../src/thread-events.js";
import { emptyProtectionSnapshot } from "../src/protection.js";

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

// §9 / §11.17: report --module (diagnostic) vs report vs run [--dry-run].
function modesEngine(overrides: { enabled: boolean; moduleEnabled: boolean; mode?: "report" | "apply" }) {
  const now = Date.now();
  const archived: string[] = [];
  const protectionCalls: string[][] = [];
  const sub = {
    id: "thr-sub",
    parentThreadId: "thr-coord",
    visibility: "hidden",
    status: "idle",
    originPluginId: "tasks",
    updatedAt: now - 10 * 86400000,
  };
  const engine = new HousekeepingEngine({
    config: {
      ...DEFAULT_CONFIG,
      enabled: overrides.enabled,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.deleteArchived": { ...DEFAULT_CONFIG.modules["threads.deleteArchived"], enabled: false },
        "storage.native": { ...DEFAULT_CONFIG.modules["storage.native"], enabled: false },
        "report.health": { ...DEFAULT_CONFIG.modules["report.health"], enabled: false },
        "threads.archiveIdle": {
          ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
          enabled: overrides.moduleEnabled,
          mode: overrides.mode ?? "report",
          archiveHiddenSubagents: { enabled: true, afterDays: 2, origins: ["tasks"] },
        },
      },
    },
    db: createTestDb(),
    sdkThreads: {
      list: async () => [sub],
      get: async () => sub,
      archive: async ({ threadId }: { threadId: string }) => {
        archived.push(threadId);
      },
      delete: async () => assert.fail("must not delete"),
      experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
      }),
    } as never,
    eventReader: new MockThreadEventReader({}),
    protectionProvider: async (ids) => {
      protectionCalls.push(ids);
      return { ...emptyProtectionSnapshot(), checked: { automations: true, orchestrator: true } };
    },
  });
  return { engine, archived, protectionCalls };
}

for (const scenario of [
  { name: "module disabled", enabled: true, moduleEnabled: false },
  { name: "plugin disabled", enabled: false, moduleEnabled: true },
  { name: "both disabled", enabled: false, moduleEnabled: false },
]) {
  test(`§9: report --module runs a dry-run even when ${scenario.name}, never applying`, async () => {
    const { engine, archived, protectionCalls } = modesEngine({ ...scenario, mode: "apply" });
    const res = await executeHousekeepingCli(["report", "--module", "threads.archiveIdle", "--json"], engine);
    assert.equal(res.exitCode, 0);
    const results = JSON.parse(res.stdout);
    assert.equal(results.length, 1);
    assert.equal(results[0].module, "threads.archiveIdle");
    assert.equal(results[0].status, "ok");
    assert.equal(results[0].mode, "report");
    assert.equal(results[0].itemsActioned, 1); // eligible, only reported
    assert.deepEqual(results[0].protection.checked, { automations: true, orchestrator: true });
    assert.deepEqual(archived, []);
    assert.equal(protectionCalls.length, 1);
  });
}

test("§9: report without --module runs nothing when config.enabled is false", async () => {
  const { engine, protectionCalls } = modesEngine({ enabled: false, moduleEnabled: true });
  const res = await executeHousekeepingCli(["report", "--json"], engine);
  assert.deepEqual(JSON.parse(res.stdout), []);
  assert.equal(protectionCalls.length, 0);
});

test("§9: report without --module runs only enabled modules", async () => {
  const off = modesEngine({ enabled: true, moduleEnabled: false });
  assert.deepEqual(JSON.parse((await executeHousekeepingCli(["report", "--json"], off.engine)).stdout), []);
  const on = modesEngine({ enabled: true, moduleEnabled: true, mode: "apply" });
  const results = JSON.parse((await executeHousekeepingCli(["report", "--json"], on.engine)).stdout);
  assert.deepEqual(results.map((r: { module: string }) => r.module), ["threads.archiveIdle"]);
  assert.equal(results[0].mode, "report");
  assert.deepEqual(on.archived, []);
});

for (const argv of [
  ["run", "--module", "threads.archiveIdle", "--dry-run", "--json"],
  ["run", "--module", "threads.archiveIdle", "--json"],
]) {
  test(`§9: ${argv.slice(0, -1).join(" ")} honours module and plugin switches`, async () => {
    for (const scenario of [
      { enabled: true, moduleEnabled: false },
      { enabled: false, moduleEnabled: true },
    ]) {
      const { engine, archived, protectionCalls } = modesEngine({ ...scenario, mode: "apply" });
      const results = JSON.parse((await executeHousekeepingCli(argv, engine)).stdout);
      assert.equal(results.length, 1);
      assert.equal(results[0].status, "skipped");
      assert.equal(results[0].itemsExamined, 0);
      assert.deepEqual(archived, []);
      assert.equal(protectionCalls.length, 0);
    }
  });
}

test("§9: run --dry-run without --module runs nothing when config.enabled is false", async () => {
  const { engine, protectionCalls } = modesEngine({ enabled: false, moduleEnabled: true });
  assert.deepEqual(JSON.parse((await executeHousekeepingCli(["run", "--dry-run", "--json"], engine)).stdout), []);
  assert.equal(protectionCalls.length, 0);
});

test("§9: run --dry-run on an enabled apply module only reports", async () => {
  const { engine, archived } = modesEngine({ enabled: true, moduleEnabled: true, mode: "apply" });
  const results = JSON.parse(
    (await executeHousekeepingCli(["run", "--module", "threads.archiveIdle", "--dry-run", "--json"], engine)).stdout,
  );
  assert.equal(results[0].mode, "report");
  assert.equal(results[0].itemsActioned, 1);
  assert.deepEqual(archived, []);
});

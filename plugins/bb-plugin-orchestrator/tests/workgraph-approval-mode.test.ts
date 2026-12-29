import {
  decideSettingChange, assertCardClosed, decideOnCard, settingChange,
} from "./helpers/setting-confirmations.js";
import assert from "node:assert/strict";
import test, { beforeEach, afterEach, after } from "node:test";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { CmdRunner } from "../src/cmd.js";
import {
  runRunQueue,
  runEnqueue,
  runApprove,
  runDefer,
  runDequeue,
  runReject,
  runResume,
} from "../src/workgraph.js";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { makeTempDir } from "./helpers/temp.js";
import { KeepAliveService } from "../src/keepalive.js";
import { createT } from "../src/i18n/index.js";
import { saveLiveCheckoutRequest } from "../src/live-checkout.js";

function createStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
delete process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) {
    process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
  } else {
    delete process.env.BB_THREAD_ID;
  }
});

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function fakeCli(): BbCli {
  return {
    run: async () => ok(),
  };
}

function fakeCmd(): CmdRunner {
  return {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
}

test("§29.2: setTaskConfirmationMode and getTaskConfirmationMode in store", () => {
  const store = createStore();
  store.insertTask({
    taskKey: "PLUG-101",
    projectId: "default",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    priority: 100,
    confirmationMode: "manual",
    branch: "bb/plug-101-test",
    actor: "owner",
  });

  assert.equal(store.getTaskConfirmationMode("PLUG-101"), "manual");
  const updated = store.setTaskConfirmationMode("PLUG-101", "auto");
  assert.equal(updated, true);
  assert.equal(store.getTaskConfirmationMode("PLUG-101"), "auto");

  // Non-existent task returns null
  assert.equal(store.getTaskConfirmationMode("PLUG-999"), null);
  assert.equal(store.setTaskConfirmationMode("PLUG-999", "auto"), false);
});

test("§29.3: resolution order 1 - explicit --mode auto|manual by owner", async () => {
  const store = createStore();
  const resAuto = await runEnqueue(
    { taskKey: "PLUG-102", route: "feature", level: "complex", mode: "auto" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {}, // Human/owner
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-102", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
    },
  );
  assert.equal(resAuto.task.confirmation_mode, "auto");

  const resManual = await runEnqueue(
    { taskKey: "PLUG-103", route: "fix", level: "simple", mode: "manual", acceptance: "check tests" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {}, // Human/owner
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-103", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: "auto", // Overridden by explicit flag
    },
  );
  assert.equal(resManual.task.confirmation_mode, "manual");

  // Invalid mode rejects
  await assert.rejects(
    () =>
      runEnqueue(
        { taskKey: "PLUG-104", route: "feature", level: "complex", mode: "invalid_mode" },
        {
          store,
          cmd: fakeCmd(),
          bbCli: fakeCli(),
          ctx: {},
          workGraphMode: "strict",
          confirmedProject: { status: "unlinked", taskKey: "PLUG-104", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
          repoRoot: "/tmp",
          mergeBaseBranch: "main",
        },
      ),
    (err: any) => err.code === "invalid-arguments",
  );
});

test("§29.3: resolution order 1 - agent passing --mode is rejected with permission-denied: owner-only", async () => {
  const store = createStore();
  await assert.rejects(
    () =>
      runEnqueue(
        { taskKey: "PLUG-105", route: "feature", level: "complex", mode: "auto" },
        {
          store,
          cmd: fakeCmd(),
          bbCli: fakeCli(),
          ctx: { threadId: "thr_agent" },
          workGraphMode: "strict",
          confirmedProject: { status: "unlinked", taskKey: "PLUG-105", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
          repoRoot: "/tmp",
          mergeBaseBranch: "main",
        },
      ),
    /owner-only/,
  );

  process.env.BB_THREAD_ID = "thr_agent_env";
  await assert.rejects(
    () =>
      runEnqueue(
        { taskKey: "PLUG-106", route: "feature", level: "complex", mode: "manual" },
        {
          store,
          cmd: fakeCmd(),
          bbCli: fakeCli(),
          ctx: {},
          workGraphMode: "strict",
          confirmedProject: { status: "unlinked", taskKey: "PLUG-106", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
          repoRoot: "/tmp",
          mergeBaseBranch: "main",
        },
      ),
    /owner-only/,
  );
  delete process.env.BB_THREAD_ID;
});

test("§29.3: resolution order 2 - project setting orchestrator.approvalMode applies when no flag", async () => {
  const store = createStore();
  // Project setting approvalMode = "auto"
  const resAuto = await runEnqueue(
    { taskKey: "PLUG-107", route: "feature", level: "complex" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-107", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: "auto",
    },
  );
  assert.equal(resAuto.task.confirmation_mode, "auto");

  // Agent call with approvalMode = "auto"
  const resAgentAuto = await runEnqueue(
    { taskKey: "PLUG-108", route: "feature", level: "complex" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: { threadId: "thr_coord" },
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-108", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: "auto",
    },
  );
  assert.equal(resAgentAuto.task.confirmation_mode, "auto");

  // Project setting approvalMode = "manual"
  const resManual = await runEnqueue(
    { taskKey: "PLUG-109", route: "fix", level: "simple", acceptance: "verify fix" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-109", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: "manual",
    },
  );
  assert.equal(resManual.task.confirmation_mode, "manual");
});

test("§29.3: resolution order 3 - fallback per route when approvalMode is null", async () => {
  const store = createStore();
  // route feature -> manual
  const resFeat = await runEnqueue(
    { taskKey: "PLUG-110", route: "feature", level: "complex" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-110", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: null,
    },
  );
  assert.equal(resFeat.task.confirmation_mode, "manual");

  // route fix -> auto
  const resFix = await runEnqueue(
    { taskKey: "PLUG-111", route: "fix", level: "simple", acceptance: "check" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-111", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: null,
    },
  );
  assert.equal(resFix.task.confirmation_mode, "auto");

  // route simple -> auto
  const resSimple = await runEnqueue(
    { taskKey: "PLUG-112", route: "simple", level: "simple", acceptance: "check" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-112", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: null,
    },
  );
  assert.equal(resSimple.task.confirmation_mode, "auto");

  // route docs -> auto
  const resDocs = await runEnqueue(
    { taskKey: "PLUG-113", route: "docs", level: "spec" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-113", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: null,
    },
  );
  assert.equal(resDocs.task.confirmation_mode, "auto");

  // route research -> auto
  const resRes = await runEnqueue(
    { taskKey: "PLUG-114", route: "research", level: "research" },
    {
      store,
      cmd: fakeCmd(),
      bbCli: fakeCli(),
      ctx: {},
      workGraphMode: "strict",
      confirmedProject: { status: "unlinked", taskKey: "PLUG-114", trackerProjectIds: [], attempts: 1, elapsedMs: 1 },
      repoRoot: "/tmp",
      mergeBaseBranch: "main",
      approvalMode: null,
    },
  );
  assert.equal(resRes.task.confirmation_mode, "auto");
});

test("§29.4: all 7 human-only commands reject agent callers with permission-denied: owner-only", async () => {
  const store = createStore();
  store.insertTask({
    taskKey: "PLUG-120",
    projectId: "default",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    priority: 100,
    confirmationMode: "manual",
    actor: "owner",
  });

  const agentCtx = { threadId: "thr_agent_123" };

  // 1) approve
  await assert.rejects(
    () => runApprove("PLUG-120", "comment", { store, ctx: agentCtx, workGraphMode: "strict" }),
    /owner-only/,
  );

  // 2) defer
  await assert.rejects(
    () => runDefer("PLUG-120", "defer reason", { store, ctx: agentCtx, workGraphMode: "strict" }),
    /owner-only/,
  );

  // 3) dequeue
  await assert.rejects(
    () => runDequeue("PLUG-120", "dequeue reason", {
      store,
      cmd: fakeCmd(),
      ctx: agentCtx,
      workGraphMode: "strict",
      repoRoot: "/tmp",
    }),
    /owner-only/,
  );

  // 4) resume from blocked
  store.transitionTask({
    taskKey: "PLUG-120",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "code",
    toStatus: "blocked",
    actor: "run-queue",
    reason: "ceiling reached",
  });
  await assert.rejects(
    () => runResume("PLUG-120", "code", { store, ctx: agentCtx, workGraphMode: "strict" }),
    /owner-only/,
  );

  // 5) resume from deferred
  store.transitionTask({
    taskKey: "PLUG-120",
    expectedNode: "code",
    expectedStatus: "blocked",
    toNode: "code",
    toStatus: "deferred",
    actor: "owner",
    reason: "deferred",
  });
  await assert.rejects(
    () => runResume("PLUG-120", undefined, { store, ctx: agentCtx, workGraphMode: "strict" }),
    /owner-only/,
  );

  // 6) reject at owner_gate
  store.transitionTask({
    taskKey: "PLUG-120",
    expectedNode: "code",
    expectedStatus: "deferred",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "run-queue",
    reason: "enter gate",
  });
  await assert.rejects(
    () => runReject("PLUG-120", "spec", "reject reason", { store, ctx: agentCtx, workGraphMode: "strict" }),
    /owner-only/,
  );

  // 7) enqueue --mode or --acceptance
  await assert.rejects(
    () => runEnqueue(
      { taskKey: "PLUG-121", route: "feature", level: "complex", mode: "auto" },
      { store, cmd: fakeCmd(), bbCli: fakeCli(), ctx: agentCtx, workGraphMode: "strict", confirmedProject: { status: "unlinked", taskKey: "PLUG-121", trackerProjectIds: [], attempts: 1, elapsedMs: 1 }, repoRoot: "/tmp", mergeBaseBranch: "main" },
    ),
    /owner-only/,
  );
  await assert.rejects(
    () => runEnqueue(
      { taskKey: "PLUG-122", route: "fix", level: "simple", acceptance: "contract" },
      { store, cmd: fakeCmd(), bbCli: fakeCli(), ctx: agentCtx, workGraphMode: "strict", confirmedProject: { status: "unlinked", taskKey: "PLUG-122", trackerProjectIds: [], attempts: 1, elapsedMs: 1 }, repoRoot: "/tmp", mergeBaseBranch: "main" },
    ),
    /owner-only/,
  );
});

test("§29.1, §29.2: owner_gate interaction request in run-queue", async () => {
  const store = createStore();
  store.insertTask({
    taskKey: "PLUG-130",
    projectId: "default",
    coordinatorThreadId: "thr_coord_130",
    route: "feature",
    level: "complex",
    priority: 100,
    confirmationMode: "manual",
    actor: "owner",
  });

  // Advance task to owner_gate in waiting_approval
  store.transitionTask({
    taskKey: "PLUG-130",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "run-queue",
    reason: "feature spec review passed OK",
    updates: {
      payload: JSON.stringify({ gate_stage: "pre_code" }),
      spec_sha: "abcd123",
      acceptance_sha: "beef456",
    },
  });

  let interactionRequestedWith: { taskKey: string; gateStage: string } | null = null;
  const requestOwnerGateInteraction = async (task: any, gateStage: any) => {
    interactionRequestedWith = { taskKey: task.task_key, gateStage };
    return "interact_req_999";
  };

  // Run run-queue: should request interaction and record interaction_id
  await runRunQueue({
    store,
    workGraphMode: "strict",
    autoAdvance: true,
    maxActiveTasks: 1,
    repoRoot: "/tmp",
    requestOwnerGateInteraction,
  });

  assert.deepEqual(interactionRequestedWith, { taskKey: "PLUG-130", gateStage: "pre_code" });
  let task = store.getTask("PLUG-130");
  assert.equal(task?.interaction_id, "interact_req_999");
  assert.equal(task?.node, "owner_gate");
  assert.equal(task?.status, "waiting_approval");

  // Next run-queue tick should NOT re-trigger interaction while interaction_id is set
  interactionRequestedWith = null;
  await runRunQueue({
    store,
    workGraphMode: "strict",
    autoAdvance: true,
    maxActiveTasks: 1,
    repoRoot: "/tmp",
    requestOwnerGateInteraction,
  });
  assert.equal(interactionRequestedWith, null);

  // Card times out / cancelled -> transition owner_gate_timeout resets interaction_id
  store.transitionTask({
    taskKey: "PLUG-130",
    expectedNode: "owner_gate",
    expectedStatus: "waiting_approval",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "orchestrator",
    reason: "gate-timeout: card cancelled (timeout)",
    updates: { interaction_id: null },
  });
  task = store.getTask("PLUG-130");
  assert.equal(task?.interaction_id, null);

  // Next run-queue tick re-requests interaction since interaction_id was reset
  interactionRequestedWith = null;
  await runRunQueue({
    store,
    workGraphMode: "strict",
    autoAdvance: true,
    maxActiveTasks: 1,
    repoRoot: "/tmp",
    requestOwnerGateInteraction,
  });
  assert.deepEqual(interactionRequestedWith, { taskKey: "PLUG-130", gateStage: "pre_code" });
  task = store.getTask("PLUG-130");
  assert.equal(task?.interaction_id, "interact_req_999");

  // Owner approves via runApprove: advances to code, interaction_id is reset to null
  const approved = await runApprove("PLUG-130", "LGTM", {
    store,
    ctx: {}, // Owner
    workGraphMode: "strict",
  });
  assert.equal(approved.task.node, "code");
  assert.equal(approved.task.status, "running");
  assert.equal(approved.task.interaction_id, null);
});

test("§29.2: toggle behavior scope (r34.2) - executor changes task only, coordinator changes project only", () => {
  const store = createStore();
  // Insert two tasks
  store.insertTask({
    taskKey: "PLUG-141",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "manual",
    actor: "owner",
  });
  store.insertTask({
    taskKey: "PLUG-142",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "manual",
    actor: "owner",
  });

  // Link executor delegation to thread
  store.insert({
    taskKey: "PLUG-141",
    level: "complex",
    route: "feature",
    preset: "test",
    provider: "test",
    coordinatorThreadId: "thr_coord",
  });

  // Executor toggles task PLUG-141 to auto
  const updated = store.setTaskConfirmationMode("PLUG-141", "auto");
  assert.equal(updated, true);

  // PLUG-141 changed to auto, PLUG-142 remains manual
  assert.equal(store.getTaskConfirmationMode("PLUG-141"), "auto");
  assert.equal(store.getTaskConfirmationMode("PLUG-142"), "manual");
});

test("§29.2: owner gate reject at pre_release can route to code, spec, or design", async () => {
  const store = createStore();
  store.insertTask({
    taskKey: "PLUG-150",
    projectId: "default",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    priority: 100,
    confirmationMode: "manual",
    actor: "owner",
  });

  // Task at owner_gate pre_release
  store.transitionTask({
    taskKey: "PLUG-150",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "run-queue",
    reason: "design_check passed",
    updates: {
      payload: JSON.stringify({ gate_stage: "pre_release" }),
      result_sha: "1111aaa",
      spec_sha: "2222bbb",
      acceptance_sha: "3333ccc",
    },
  });

  // Owner rejects with target code
  const rejCode = await runReject("PLUG-150", "code", "rework needed", {
    store,
    ctx: {},
    workGraphMode: "strict",
  });
  assert.equal(rejCode.task.node, "code");
  assert.equal(rejCode.task.status, "running");

  // Advance back to owner_gate pre_release
  store.transitionTask({
    taskKey: "PLUG-150",
    expectedNode: "code",
    expectedStatus: "running",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "run-queue",
    reason: "design_check passed again",
    updates: {
      payload: JSON.stringify({ gate_stage: "pre_release" }),
    },
  });

  // Owner rejects with target spec
  const rejSpec = await runReject("PLUG-150", "spec", "spec flaw", {
    store,
    ctx: {},
    workGraphMode: "strict",
    cmd: fakeCmd(),
    repoRoot: "/tmp",
  });
  assert.equal(rejSpec.task.node, "spec");
  assert.equal(rejSpec.task.status, "running");

  // Advance back to owner_gate pre_release
  store.transitionTask({
    taskKey: "PLUG-150",
    expectedNode: "spec",
    expectedStatus: "running",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "run-queue",
    reason: "design_check passed again",
    updates: {
      payload: JSON.stringify({ gate_stage: "pre_release" }),
    },
  });

  // Owner rejects with target design
  const rejDesign = await runReject("PLUG-150", "design", "redesign needed", {
    store,
    ctx: {},
    workGraphMode: "strict",
  });
  assert.equal(rejDesign.task.node, "design");
  assert.equal(rejDesign.task.status, "running");
});

test("§29.2: owner defer moves task to deferred and resume restores status with interaction_id reset", async () => {
  const store = createStore();
  store.insertTask({
    taskKey: "PLUG-160",
    projectId: "default",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    priority: 100,
    confirmationMode: "manual",
    actor: "owner",
  });

  store.transitionTask({
    taskKey: "PLUG-160",
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "owner_gate",
    toStatus: "waiting_approval",
    actor: "run-queue",
    reason: "ready for review",
    updates: {
      payload: JSON.stringify({ gate_stage: "pre_code" }),
      interaction_id: "interact_old_card_123",
    },
  });

  // Verify interaction_id is present initially
  assert.equal(store.getTask("PLUG-160")?.interaction_id, "interact_old_card_123");

  // Owner defers task -> interaction_id is reset to null!
  const deferred = await runDefer("PLUG-160", "wait for client feedback", {
    store,
    ctx: {},
    workGraphMode: "strict",
  });
  assert.equal(deferred.task.status, "deferred");
  assert.equal(deferred.task.node, "owner_gate");
  assert.equal(deferred.task.deferred_by, "owner");
  assert.equal(deferred.task.deferred_reason, "wait for client feedback");
  assert.equal(deferred.task.interaction_id, null);

  // Owner resumes task from deferred -> interaction_id is null and waiting_approval restored
  const resumed = await runResume("PLUG-160", undefined, {
    store,
    ctx: {},
    workGraphMode: "strict",
  });
  assert.equal(resumed.task.status, "waiting_approval");
  assert.equal(resumed.task.node, "owner_gate");
  assert.equal(resumed.task.interaction_id, null);

  // Run run-queue: verifies interaction is re-requested and advancedCount is 0 (card request doesn't inflate advancedCount)
  let requested = false;
  const resQueue = await runRunQueue({
    store,
    workGraphMode: "strict",
    autoAdvance: true,
    maxActiveTasks: 1,
    repoRoot: "/tmp",
    requestOwnerGateInteraction: async (task, stage) => {
      requested = true;
      return "interact_fresh_456";
    },
  });
  assert.equal(requested, true);
  assert.equal(resQueue.advancedCount, 0); // Not counted as task advance!
  assert.equal(store.getTask("PLUG-160")?.interaction_id, "interact_fresh_456");
});

const testHosts: Array<{ harness: { dispose: () => Promise<void> } }> = [];
afterEach(async () => {
  while (testHosts.length > 0) {
    const h = testHosts.pop();
    if (h) await h.harness.dispose();
  }
});

const flushSettingsAlert = () => new Promise((resolve) => setTimeout(resolve, 0));

async function createTestHost(
  settings: Record<string, string | boolean> = {},
  opts?: {
    threadsGet?: (args: { threadId: string }) => Promise<unknown>;
    threadsSend?: (args: { threadId: string; input: Array<{ text: string }> }) => Promise<unknown>;
    now?: () => number;
  },
) {
  let latestSettings: Record<string, unknown> = {
    workGraph: "off",
    approvalMode: "",
    language: "ru",
    ...settings,
  };
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-test-plug360-"),
    settings: {
      workGraph: "off",
      approvalMode: "",
      language: "ru",
      ...settings,
    },
    sdk: {
      threads: {
        get:
          opts?.threadsGet ??
          (async (args: { threadId: string }) => ({
            id: args.threadId,
            archivedAt: null,
            deletedAt: null,
          })),
        send: opts?.threadsSend ?? (async () => ({})),
      },
    } as never,
  });
  testHosts.push(host);

  const instance = await createPlugin(host.bb, {
    bbCli: fakeCli(),
    cmd: fakeCmd(),
    ...(opts?.now ? { now: opts.now } : {}),
  });
  instance.settings.onChange((next: unknown) => {
    if (next && typeof next === "object") {
      latestSettings = { ...latestSettings, ...(next as Record<string, unknown>) };
    }
  });

  // Register a test orchestrator thread so alert cards have a valid target (after migrations create thread_roles)
  const db = host.bb.storage.database();
  db.prepare(
    "INSERT OR REPLACE INTO thread_roles (thread_id, role, decided_at, source) VALUES (?, ?, ?, ?)",
  ).run("thr_test_coordinator", "orchestrator", Date.now(), "owner");

  return {
    ...host,
    getSettings: async () => instance.settings.get(),
    getSettingsSync: () => latestSettings,
  };
}

test("§32.3 п.5 (1): Тест меню владельца - интерфейсный вызов изменяет настройку с source: 'menu'", async () => {
  const host = await createTestHost({ approvalMode: "" });

  // Interface call from owner menu (setProjectApprovalMode)
  const rpcRes = (await host.harness.callRpc("setProjectApprovalMode", {
    mode: "auto",
  })) as { ok: true };
  assert.equal(rpcRes.ok, true);

  // Setting is updated
  const current = await host.getSettings();
  assert.equal(current.approvalMode, "auto");

  // Interaction card is NOT created for menu changes
  assert.equal(host.harness.pendingInteractions.length, 0);

  // Machine event recorded in events table with source: 'menu'
  const db = host.bb.storage.database();
  const events = db
    .prepare("SELECT * FROM events WHERE kind = 'setting.changed' ORDER BY id DESC")
    .all() as { id: number; kind: string; payload: string }[];
  assert.ok(events.length >= 1);
  const payload = JSON.parse(events[0]!.payload);
  assert.equal(payload.setting, "approvalMode");
  assert.equal(payload.oldValue, "");
  assert.equal(payload.newValue, "auto");
  assert.equal(payload.source, "menu");
  assert.ok(typeof payload.timestamp === "number");
});

test("§32.3 п.5 (2): Тест смены вне меню - изменение настройки без метки фиксирует source: 'outside_menu' и создаёт карточку", async () => {
  const host = await createTestHost({ workGraph: "off" });

  // Outside menu change (e.g. platform/CLI settings write without menu intent)
  await host.harness.setSettings({ workGraph: "strict" });
  await flushSettingsAlert();

  // Event recorded with source: 'outside_menu'
  const db = host.bb.storage.database();
  const events = db
    .prepare("SELECT * FROM events WHERE kind = 'setting.changed' ORDER BY id DESC")
    .all() as { id: number; kind: string; payload: string }[];
  assert.ok(events.length >= 1);
  const payload = JSON.parse(events[0]!.payload);
  assert.equal(payload.setting, "workGraph");
  assert.equal(payload.oldValue, "off");
  assert.equal(payload.newValue, "strict");
  assert.equal(payload.source, "outside_menu");
  assert.ok(typeof payload.timestamp === "number");

  // Card created for owner
  assert.equal(host.harness.pendingInteractions.length, 1);
  const interaction = host.harness.pendingInteractions[0]!;
  assert.equal(interaction.rendererId, "orchestrator-settings-alert");
  assert.equal(
    interaction.title,
    "⚠️ Настройка workGraph оркестратора изменена вне меню плагина (было: off, стало: strict)",
  );
  const { recordId, newValueHash, ...rest } = interaction.payload as Record<string, unknown>;
  assert.equal(typeof recordId, "number");
  assert.match(String(newValueHash), /^[0-9a-f]{64}$/);
  assert.deepEqual(rest, {
    cardVersion: 2,
    kind: "critical",
    setting: "workGraph",
    revision: 0,
    oldValue: "off",
    newValue: "strict",
    source: "outside_menu",
  });
});

test("§32.3 п.5 (3): Тест записи в журнал с source в обоих случаях (menu и outside_menu)", async () => {
  const host = await createTestHost({ approvalMode: "", workGraph: "off" });

  // 1) Menu change
  await host.harness.callRpc("setProjectApprovalMode", { mode: "manual" });

  // 2) Outside menu change
  await host.harness.setSettings({ workGraph: "shadow" });

  const db = host.bb.storage.database();
  const events = db
    .prepare("SELECT * FROM events WHERE kind = 'setting.changed' ORDER BY id ASC")
    .all() as { id: number; kind: string; payload: string }[];
  assert.equal(events.length, 2);

  const menuEvent = JSON.parse(events[0]!.payload);
  assert.equal(menuEvent.setting, "approvalMode");
  assert.equal(menuEvent.oldValue, "");
  assert.equal(menuEvent.newValue, "manual");
  assert.equal(menuEvent.source, "menu");

  const outsideEvent = JSON.parse(events[1]!.payload);
  assert.equal(outsideEvent.setting, "workGraph");
  assert.equal(outsideEvent.oldValue, "off");
  assert.equal(outsideEvent.newValue, "shadow");
  assert.equal(outsideEvent.source, "outside_menu");

  // Verify command_runs entries logged for both with terminal status 'ok' (not queued)
  const commandRuns = db
    .prepare("SELECT * FROM command_runs WHERE source = 'setting.change' ORDER BY id ASC")
    .all() as { id: number; name: string; stdin: string; status: string; exit_code: number }[];
  assert.equal(commandRuns.length, 2);
  assert.match(commandRuns[0]!.name, /setting:approvalMode/);
  assert.match(commandRuns[1]!.name, /setting:workGraph/);
  assert.equal(commandRuns[0]!.status, "ok");
  assert.equal(commandRuns[0]!.exit_code, 0);
  assert.equal(commandRuns[1]!.status, "ok");
  assert.equal(commandRuns[1]!.exit_code, 0);

  // Ensure commandRunner queue has 0 queued items from settings changes
  const queued = db
    .prepare("SELECT * FROM command_runs WHERE status = 'queued'")
    .all();
  assert.equal(queued.length, 0);
});

test("§32.3 п.5 (4): Тест кнопки возврата - [ Вернуть прежнее значение ] восстанавливает oldValue", async () => {
  const host = await createTestHost({ approvalMode: "manual" });

  // Outside menu change
  await host.harness.setSettings({ approvalMode: "auto" });
  await flushSettingsAlert();
  assert.equal(host.harness.pendingInteractions.length, 1);
  const card = host.harness.pendingInteractions[0]!;

  // Owner clicks [ Вернуть прежнее значение ] (submits interaction with { action: "revert" })
  await decideOnCard(host.harness, card, "revert");
  await new Promise((r) => setTimeout(r, 50));

  // Setting is restored to oldValue ("manual")
  const restored = await host.getSettings();
  assert.equal(restored.approvalMode, "manual");

  // Interaction card closed
  assert.equal(host.harness.pendingInteractions.length, 0);

  // The revert itself was performed with menu intent, so events record source: 'menu'
  const db = host.bb.storage.database();
  const events = db
    .prepare("SELECT * FROM events WHERE kind = 'setting.changed' ORDER BY id DESC")
    .all() as { id: number; kind: string; payload: string }[];
  const revertEvent = JSON.parse(events[0]!.payload);
  assert.equal(revertEvent.setting, "approvalMode");
  assert.equal(revertEvent.oldValue, "auto");
  assert.equal(revertEvent.newValue, "manual");
  assert.equal(revertEvent.source, "menu");
});

test("§32.3 п.5 (5): Тест кнопки подтверждения - [ Оставить ] сохраняет newValue", async () => {
  const host = await createTestHost({ workGraph: "off" });

  // Outside menu change
  await host.harness.setSettings({ workGraph: "strict" });
  await flushSettingsAlert();
  assert.equal(host.harness.pendingInteractions.length, 1);
  const card = host.harness.pendingInteractions[0]!;

  // Owner clicks [ Оставить ] (submits interaction with { action: "keep" })
  await decideOnCard(host.harness, card, "keep");
  await new Promise((r) => setTimeout(r, 50));

  // Setting is kept at newValue ("strict")
  const current = await host.getSettings();
  assert.equal(current.workGraph, "strict");

  // Interaction card closed
  assert.equal(host.harness.pendingInteractions.length, 0);
});

test("§32.3 п.5 (6): Тест CLI-защиты - вызов с BB_THREAD_ID отклоняется с permission-denied: owner-only", async () => {
  const host = await createTestHost({ workGraph: "off" });

  // 1) Agent call with ctx.threadId
  const resAgentCtx = await host.harness.runCli(
    ["config", "set", "workGraph", "strict", "--json"],
    { threadId: "thr_agent_42" },
  );
  assert.equal(resAgentCtx.exitCode, 1);
  const errAgentCtx = JSON.parse(resAgentCtx.stdout);
  assert.equal(errAgentCtx.error.code, "permission-denied");
  assert.equal(errAgentCtx.error.message, "owner-only");

  // 2) Agent call with process.env.BB_THREAD_ID
  process.env.BB_THREAD_ID = "thr_agent_env_99";
  try {
    const resEnv = await host.harness.runCli([
      "config",
      "set",
      "workGraph",
      "strict",
      "--json",
    ]);
    assert.equal(resEnv.exitCode, 1);
    const errEnv = JSON.parse(resEnv.stdout);
    assert.equal(errEnv.error.code, "permission-denied");
    assert.equal(errEnv.error.message, "owner-only");

    // Also test mode command
    const resModeEnv = await host.harness.runCli([
      "mode",
      "auto",
      "--json",
    ]);
    assert.equal(resModeEnv.exitCode, 1);
    const errModeEnv = JSON.parse(resModeEnv.stdout);
    assert.equal(errModeEnv.error.code, "permission-denied");
    assert.equal(errModeEnv.error.message, "owner-only");
  } finally {
    delete process.env.BB_THREAD_ID;
  }

  // 3) Owner call (no threadId, no BB_THREAD_ID) succeeds
  const resOwner = await host.harness.runCli([
    "config",
    "set",
    "workGraph",
    "shadow",
    "--json",
  ]);
  assert.equal(resOwner.exitCode, 0);
  const okOwner = JSON.parse(resOwner.stdout);
  assert.equal(okOwner.ok, true);
  const current = await host.getSettings();
  assert.equal(current.workGraph, "shadow");
});

test("§32.3: latestCoordinatorThreadId & orchestratorThreadIds ordering and safety", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  // 1. Initially empty: returns undefined / empty array
  assert.equal(store.latestCoordinatorThreadId(), undefined);
  assert.deepEqual(store.orchestratorThreadIds(), []);

  // 2. Insert into delegations
  store.insert({
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_coord_old",
    level: "simple",
    route: "fix",
    preset: "gemini-38-wt",
    provider: "agy",
  });
  assert.equal(store.latestCoordinatorThreadId(), "thr_coord_old");

  // 3. Insert newer task into task_queue with updated_at
  store.insertTask({
    taskKey: "PLUG-2",
    coordinatorThreadId: "thr_coord_new",
    projectId: "proj_1",
    route: "fix",
    level: "simple",
  });
  // Update task's updated_at in database to simulate newer update
  db.prepare("UPDATE task_queue SET updated_at = 2000 WHERE task_key = 'PLUG-2'").run();

  // Should pick thr_coord_new from task_queue without crashing on missing id column
  assert.equal(store.latestCoordinatorThreadId(), "thr_coord_new");

  // 4. Test orchestratorThreadIds ordered by decided_at DESC
  db.prepare("INSERT INTO thread_roles (thread_id, role, decided_at, source) VALUES (?, ?, ?, ?)").run(
    "thr_orch_1",
    "orchestrator",
    100,
    "owner",
  );
  db.prepare("INSERT INTO thread_roles (thread_id, role, decided_at, source) VALUES (?, ?, ?, ?)").run(
    "thr_orch_2",
    "orchestrator",
    500,
    "owner",
  );
  db.prepare("INSERT INTO thread_roles (thread_id, role, decided_at, source) VALUES (?, ?, ?, ?)").run(
    "thr_exec",
    "executor",
    300,
    "delegate",
  );

  const orchs = store.orchestratorThreadIds();
  assert.deepEqual(orchs, ["thr_orch_2", "thr_orch_1"]);
});

test("§36.11 keepalive critical cards: short title, payload values, keep writes accepted copy", async () => {
  const host = await createTestHost({ cacheProfiles: "" });
  const longProfile = JSON.stringify({
    "provider-one": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 100000, maxWarmHours: 12, compactAtTokens: 300000 },
    "provider-two/model-with-a-very-long-realistic-name": { ttlMinutes: 120, marginMinutes: 10, minContextTokens: 200000, maxWarmHours: 24, compactAtTokens: 400000, compactOnSleep: false },
  });
  await host.harness.setSettings({ cacheProfiles: longProfile });
  await flushSettingsAlert();
  assert.equal(host.harness.pendingInteractions.length, 1);
  const card = host.harness.pendingInteractions[0]!;
  assert.ok(card.title.length <= 160, `title is ${card.title.length} chars`);
  const cardPayload = card.payload as Record<string, unknown>;
  assert.equal(cardPayload.setting, "cacheProfiles");
  assert.equal(cardPayload.newValue, longProfile);
  assert.equal(cardPayload.revision, 1);
  assert.match(String(cardPayload.newValueHash), /^[0-9a-f]{64}$/);

  // PLUG-509: direct model — no keepalive_accepted:* copy in plugin_meta, «Оставить» closes without DB/settings mutation.
  await decideOnCard(host.harness, card, "keep");
  await new Promise((r) => setTimeout(r, 50));
  const db = host.bb.storage.database();
  const accepted = db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:cacheProfiles'").get() as { value: string } | undefined;
  assert.equal(accepted, undefined, "keepalive_accepted:cacheProfiles must not exist");
  assert.equal((await host.getSettings()).cacheProfiles, longProfile);
});

test("§36.11 keepalive critical cards: first answer after two edits is stale and rejected", async () => {
  const host = await createTestHost({ keepAlive: "" });
  const first = JSON.stringify({ enabled: true, limitCompactPercent: 85 });
  const second = JSON.stringify({ enabled: true, limitCompactPercent: null, limitSkipPercent: 90 });
  await host.harness.setSettings({ keepAlive: first });
  await flushSettingsAlert();
  const firstCard = host.harness.pendingInteractions[0]!;
  const firstItem = await settingChange(host.harness, "keepAlive");
  await host.harness.setSettings({ keepAlive: second });
  await flushSettingsAlert();
  const secondCard = host.harness.pendingInteractions.find((x) => x.id !== firstCard.id)!;
  assert.equal((firstCard.payload as Record<string, unknown>).revision, 1);
  assert.equal((secondCard.payload as Record<string, unknown>).revision, 2);

  const staleDesc = await firstCard.describeSubmission?.({ action: "keep" });
  assert.equal(staleDesc?.title, "keepAlive: заменено более новой правкой — решение по ней");
  assertCardClosed(host.harness, firstCard);
  await assert.rejects(() => decideSettingChange(host.harness, firstItem, "keep"), { code: "forbidden" });
  await new Promise((r) => setTimeout(r, 50));
  const db = host.bb.storage.database();
  const stale = db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'setting.confirm_refused'").get() as { n: number };
  assert.equal(stale.n, 1);
  assert.equal((await host.getSettings()).keepAlive, second);

  const freshDesc = await secondCard.describeSubmission?.({ action: "keep" });
  assert.equal(freshDesc?.title, "keepAlive: решение не принято — оно ждёт в окне настроек плагина");
  await decideOnCard(host.harness, secondCard, "keep");
  await new Promise((r) => setTimeout(r, 50));
  const acceptedAfter = db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:keepAlive'").get() as { value: string } | undefined;
  assert.equal(acceptedAfter, undefined, "keepalive_accepted:keepAlive must not be written");
  assert.equal((await host.getSettings()).keepAlive, second);
});

/** §36.12 (23/31): a real KeepAliveService over the plugin's own DB with
 * stub thread seams — one idle orchestrator thread with open work. */
function keepAliveOnHostDb(
  db: Database.Database,
  clock: { now: number },
  readSettings: () => Record<string, unknown>,
) {
  const store = new DelegationStore(db);
  const threadId = "thr_test_coordinator";
  const turnEnd = clock.now;
  const sends: string[] = [];
  store.insertTask({ taskKey: "KA-23", projectId: "project-a", coordinatorThreadId: threadId, route: "feature", level: "simple", priority: 1, confirmationMode: "auto" }, turnEnd);
  const service = new KeepAliveService({
    store,
    threads: {
      get: async () => ({
        id: threadId, status: "idle", providerId: "prov-alpha", projectId: "project-a",
        queuedMessageCount: 0, archivedAt: null, deletedAt: null, lastReadAt: turnEnd, latestAttentionAt: turnEnd,
      }),
      context: async () => ({ usage: { usedTokens: 150_000, snapshot: {} } }),
      defaultExecutionOptions: async () => null,
      compact: async () => ({}),
      markRead: async () => ({}),
      send: async (a: { input: Array<{ text: string }> }) => { sends.push(a.input[0]?.text ?? ""); return {}; },
      events: {
        list: async (a: { types?: string[]; afterSeq?: string }) => {
          const all = [{ seq: 1, type: "turn/completed", createdAt: turnEnd, data: { status: "completed" }, scope: { kind: "turn", turnId: "turn-1" } }];
          return all.filter((e) => (!a.types?.length || a.types.includes(e.type)) && (a.afterSeq == null || e.seq > Number(a.afterSeq)));
        },
      },
    } as never,
    trackerTaskClosed: () => false,
    keepAliveRaw: () => String(readSettings().keepAlive ?? ""),
    cacheProfilesRaw: () => String(readSettings().cacheProfiles ?? ""),
    t: createT("ru"),
    now: () => clock.now,
  });
  return { store, service, sends, threadId };
}

const KA_PROFILES = JSON.stringify({
  "prov-alpha": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 100000, maxWarmHours: 12 },
});

test("§36.12 (23) keepAlive changed outside the menu: the alarm runs on the old accepted copy until «Оставить»", async () => {
  const MIN = 60_000;
  const oldValue = JSON.stringify({ enabled: true });
  const host = await createTestHost({ keepAlive: oldValue, cacheProfiles: KA_PROFILES });
  const db = host.bb.storage.database();
  const clock = { now: Date.now() };
  const ka = keepAliveOnHostDb(db, clock, host.getSettingsSync);
  await ka.service.keepAlivePass(clock.now); // lesson 8: start tracking, nothing sent
  assert.equal(ka.sends.length, 0);
  // Re-anchor installation before the seeded turn so the turn counts.
  ka.store.metaSet("keepalive_installed_at", String(clock.now - MIN));

  const newValue = JSON.stringify({ enabled: false });
  await host.harness.setSettings({ keepAlive: newValue });
  await flushSettingsAlert();
  const changed = db.prepare("SELECT payload FROM events WHERE kind = 'setting.changed'").all() as { payload: string }[];
  assert.ok(changed.some((r) => r.payload.includes('"keepAlive"') && r.payload.includes("outside_menu")), "setting.changed outside_menu recorded");
  const card = host.harness.pendingInteractions.find((x) => (x.payload as Record<string, unknown>).setting === "keepAlive")!;
  assert.ok(card, "keepAlive card created");
  const acceptedBefore = db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:keepAlive'").get();
  assert.equal(acceptedBefore, undefined, "no keepalive_accepted shadow copy exists");

  // PLUG-509: outside_menu change applies immediately BEFORE clicking the card (enabled: false -> 0 pings at 55 min).
  clock.now += 55 * MIN;
  await ka.service.keepAlivePass(clock.now);
  assert.equal(ka.sends.length, 0, "new setting applies immediately before card response");
  assert.equal(ka.store.metaGet("keepalive_enabled_last"), "false");

  // Clicking «Вернуть прежнее значение» reverts to oldValue via menu (no second card) and alarm pings again on due.
  const cardsBeforeRevert = host.harness.pendingInteractions.length;
  await decideOnCard(host.harness, card, "revert");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await host.getSettings()).keepAlive, oldValue);
  assert.equal(host.harness.pendingInteractions.length, cardsBeforeRevert - 1, "revert via menu must not open another card");
  const changedAfterRevert = db.prepare("SELECT payload FROM events WHERE kind = 'setting.changed' ORDER BY id DESC").all() as { payload: string }[];
  assert.ok(changedAfterRevert[0]!.payload.includes('"source":"menu"'), "revert logged with source: menu");

  await ka.service.keepAlivePass(clock.now); // lesson 8 re-enable
  ka.store.metaSet("keepalive_installed_at", String(clock.now - 60 * MIN));
  await ka.service.keepAlivePass(clock.now);
  assert.equal(ka.sends.length, 1, "after revert alarm pings again on due");
  assert.ok(ka.sends[0]!.startsWith("[orchestrator:keepalive]"));
});

for (const setting of ["keepAlive", "cacheProfiles"] as const) {
  for (const staleAction of ["keep", "revert"] as const) {
  test(`§36.12 (31) ${setting}: two edits in a row — «${staleAction === "keep" ? "Оставить" : "Вернуть прежнее значение"}» in stale card 1 is rejected, card 2 keeps C`, async () => {
    const values = setting === "keepAlive"
      ? [
          JSON.stringify({ enabled: false }),
          JSON.stringify({ enabled: true, limitCompactPercent: 85 }),
          JSON.stringify({ enabled: true, limitCompactPercent: null, limitSkipPercent: 90 }),
        ]
      : [
          KA_PROFILES,
          JSON.stringify({
            "prov-alpha": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 100000, maxWarmHours: 12, compactAtTokens: 300000 },
            "prov-beta": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 50000, maxWarmHours: 6 },
            "prov-beta/model-with-a-long-name": { ttlMinutes: 1440, marginMinutes: 10, minContextTokens: 50000, maxWarmHours: 24, compactOnSleep: false },
          }),
          JSON.stringify({ "prov-beta": { ttlMinutes: 45, marginMinutes: 5, minContextTokens: 80000, maxWarmHours: 8 } }),
        ];
    const [a, b, c] = values as [string, string, string];
    const host = await createTestHost({ [setting]: a });
    const db = host.bb.storage.database();
    const acceptedRow = () =>
      db.prepare(`SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:${setting}'`).get();
    const staleRows = () =>
      db.prepare("SELECT payload FROM events WHERE kind = 'setting.confirm_refused' ORDER BY id").all() as { payload: string }[];
    const currentValue = async () => String((await host.getSettings() as Record<string, unknown>)[setting]);
    assert.equal(acceptedRow(), undefined, "no shadow accepted copy on startup");

    await host.harness.setSettings({ [setting]: b });
    await flushSettingsAlert();
    const card1 = host.harness.pendingInteractions.find((x) => (x.payload as Record<string, unknown>).setting === setting)!;
    const firstItem = await settingChange(host.harness, setting);
    await host.harness.setSettings({ [setting]: c });
    await flushSettingsAlert();
    const card2 = host.harness.pendingInteractions.find((x) => x.id !== card1.id && (x.payload as Record<string, unknown>).setting === setting)!;
    const p1 = card1.payload as Record<string, unknown>;
    const p2 = card2.payload as Record<string, unknown>;
    assert.equal(p2.revision, Number(p1.revision) + 1);
    for (const card of [card1, card2]) {
      assert.ok(card.title.length <= 160);
      const p = card.payload as Record<string, string>;
      assert.ok(!p.oldValue || !card.title.includes(p.oldValue));
      assert.ok(!card.title.includes(p.newValue!));
    }

    // C is already effective immediately before answering any card.
    assert.equal(await currentValue(), c);

    // Both answers in the stale card 1 are described as stale.
    assertCardClosed(host.harness, card1);
    await assert.rejects(() => decideSettingChange(host.harness, firstItem, staleAction), { code: "forbidden" });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(staleRows().length, 1);
    assert.match(staleRows()[0]!.payload, new RegExp(`"action":"${staleAction}"`));
    assert.equal(acceptedRow(), undefined, "no keepalive_accepted shadow copy created");
    assert.equal(await currentValue(), c, "the setting value stays C");

    // «Оставить» in card 2 confirms without DB/settings mutations; C stays active.
    await decideOnCard(host.harness, card2, "keep");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(acceptedRow(), undefined);
    assert.equal(await currentValue(), c);
    assert.equal(staleRows().length, 1);
  });
  }
}

// ---------------------------------------------------------------------------
// PLUG-509 acceptance tests (P1, P2)
// ---------------------------------------------------------------------------

test("PLUG-509 (P1) global critical cards route to last_owner_thread_id and stale shadow-reconcile rows do not hijack alertActiveCoordinatorThreadIds", async () => {
  const nowRef = { value: 1_800_000_000_000 };
  const threadDtos = new Map<string, Record<string, unknown>>([
    ["t-owner", { id: "t-owner", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, projectId: "proj-b" }],
    ["t-coord", { id: "t-coord", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, projectId: "proj-a" }],
    ["t-hidden", { id: "t-hidden", archivedAt: null, deletedAt: null, visibility: "hidden", parentThreadId: null, sourceThreadId: null, originPluginId: null }],
    ["t-child", { id: "t-child", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: "t-owner", sourceThreadId: null, originPluginId: null }],
    ["t-source-child", { id: "t-source-child", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: "t-owner", originPluginId: null }],
    ["t-plugin", { id: "t-plugin", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: "some-plugin" }],
    ["t-archived", { id: "t-archived", archivedAt: 100, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null }],
    ["t-slow", { id: "t-slow", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null }],
    ["t-fast", { id: "t-fast", archivedAt: null, deletedAt: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null }],
  ]);

  const slowGate: { release: (() => void) | null } = { release: null };
  const sentMessages: Array<{ threadId: string; text: string }> = [];
  const host = await createTestHost(
    { workGraph: "off" },
    {
      now: () => nowRef.value,
      threadsGet: async ({ threadId }) => {
        if (threadId === "t-slow") {
          await new Promise<void>((resolve) => { slowGate.release = resolve; });
        }
        const dto = threadDtos.get(threadId);
        if (!dto) throw new Error(`missing thread ${threadId}`);
        return { ...dto };
      },
      threadsSend: async ({ threadId, input }) => {
        sentMessages.push({ threadId, text: input[0]?.text ?? "" });
        return {};
      },
    },
  );
  const db = host.bb.storage.database();
  const store = new DelegationStore(db);
  // Replace default thr_test_coordinator with explicit t-coord (orchestrator) and t-owner (architect)
  db.prepare("DELETE FROM thread_roles").run();
  store.setThreadRole("t-coord", "orchestrator", "owner");
  store.setThreadRole("t-owner", "architect", "owner");

  // (1a) Real user message via entry.content records last_owner_thread_id / last_owner_message_at
  // Also pre-create a Class A keepalive_state row for t-owner to verify synchronous last_human_turn_at update.
  store.keepAliveUpsert({ thread_id: "t-owner", role: "architect", mode: "warm", last_human_turn_at: nowRef.value - 5000 }, nowRef.value - 5000);
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: {
      threadId: "t-owner",
      initiator: "user",
      systemNotice: null,
      originPluginId: null,
      content: [{ type: "text", text: "let us review architecture", mentions: [] }],
    },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-owner");
  assert.equal(store.metaGet("last_owner_message_at"), String(nowRef.value));
  assert.equal(store.keepAliveGet("t-owner")?.last_human_turn_at, nowRef.value);

  // (1b) Fallback entry.input also works
  nowRef.value += 1000;
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: {
      threadId: "t-owner",
      initiator: "user",
      input: [{ type: "text", text: "second message via input", mentions: [] }],
    },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_message_at"), String(nowRef.value));

  // (1c) Ignored entries must NOT overwrite last_owner_thread_id
  const ignoredEntries = [
    { threadId: "t-coord", initiator: "user", content: [{ type: "text", text: "[orchestrator] system line", mentions: [] }] },
    { threadId: "t-coord", initiator: "user", content: [{ type: "text", text: "/compact", mentions: [] }] },
    { threadId: "t-coord", initiator: "user", content: [{ type: "text", text: "compress please", mentions: [{ kind: "command", name: "compact" }] }] },
    { threadId: "t-coord", initiator: "user", content: [{ type: "text", text: "compress resource", mentions: [{ resource: { kind: "command", name: "compact" } }] }] },
    { threadId: "t-coord", initiator: "system", content: [{ type: "text", text: "system msg", mentions: [] }] },
    { threadId: "t-coord", initiator: "user", systemNotice: { kind: "info" }, content: [{ type: "text", text: "notice", mentions: [] }] },
    { threadId: "t-coord", initiator: "user", originPluginId: "other-plugin", content: [{ type: "text", text: "plugin msg", mentions: [] }] },
    { threadId: "t-hidden", initiator: "user", content: [{ type: "text", text: "hidden thread", mentions: [] }] },
    { threadId: "t-child", initiator: "user", content: [{ type: "text", text: "child thread", mentions: [] }] },
    { threadId: "t-source-child", initiator: "user", content: [{ type: "text", text: "source child", mentions: [] }] },
    { threadId: "t-plugin", initiator: "user", content: [{ type: "text", text: "plugin thread", mentions: [] }] },
    { threadId: "t-archived", initiator: "user", content: [{ type: "text", text: "archived thread", mentions: [] }] },
  ];
  for (const entry of ignoredEntries) {
    nowRef.value += 100;
    await host.harness.emitThreadEvent("message.dispatched", { entry } as never);
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-owner", "all non-owner / system / compact / non-root dispatches ignored");

  // (1d) Async threads.get race protection: older slow dispatch must not overwrite newer fast dispatch
  nowRef.value += 1000;
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: { threadId: "t-slow", initiator: "user", content: [{ type: "text", text: "earlier", mentions: [] }] },
  } as never);
  nowRef.value += 1000;
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: { threadId: "t-fast", initiator: "user", content: [{ type: "text", text: "later", mentions: [] }] },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-fast");
  slowGate.release?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-fast", "stale slow threads.get did not overwrite newer owner thread");

  // Restore t-owner as latest owner thread
  nowRef.value += 1000;
  await host.harness.emitThreadEvent("message.dispatched", {
    entry: { threadId: "t-owner", initiator: "user", content: [{ type: "text", text: "back to owner", mentions: [] }] },
  } as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.metaGet("last_owner_thread_id"), "t-owner");

  // (2) Global critical setting card delivers to t-owner (even though t-coord is orchestrator)
  await host.harness.setSettings({ workGraph: "strict" });
  await flushSettingsAlert();
  assert.equal(host.harness.pendingInteractions.length, 1);
  assert.equal(host.harness.pendingInteractions[0]!.threadId, "t-owner", "global card routed to last_owner_thread_id");

  // (3) Project-scoped resolveAlertThreadId({ projectId: "proj-a" }) is NOT hijacked by foreign last_owner_thread_id
  store.insertTask({
    taskKey: "P1-SCOPED",
    projectId: "proj-a",
    coordinatorThreadId: "t-coord",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, nowRef.value);
  saveLiveCheckoutRequest(store, {
    id: "req-p1-scoped",
    projectId: "proj-a",
    repoRoot: "/tmp/p1-repo",
    canonicalRoot: "/tmp/p1-repo",
    liveDir: "/tmp/p1-live",
    targetBranch: "main",
    requestedBy: "t-owner",
    requestedAt: nowRef.value,
    status: "pending",
  });
  const rejectRes = await host.harness.runCli(["live-checkout", "reject", "req-p1-scoped", "--json"], {});
  assert.equal(rejectRes.exitCode, 0, `${rejectRes.stdout}\n${rejectRes.stderr}`);
  assert.deepEqual(sentMessages.map((m) => m.threadId), ["t-coord"], "project-scoped alert went to proj-a coordinator, not foreign last_owner_thread_id");

  // (2b) Archiving t-owner falls back to active/orchestrator coordinator t-coord
  threadDtos.set("t-owner", { ...threadDtos.get("t-owner")!, archivedAt: nowRef.value });
  await host.harness.setSettings({ workGraph: "shadow" });
  await flushSettingsAlert();
  assert.equal(host.harness.pendingInteractions.length, 1, "the newer change replaces the card");
  assert.equal(host.harness.pendingInteractions[0]!.threadId, "t-coord", "archived last_owner_thread_id falls back to coordinator");

  // (4) alertActiveCoordinatorThreadIds: stale (>24h) shadow rows with bumped updated_at are skipped
  const dbQ = new Database(":memory:");
  for (const m of MIGRATIONS) dbQ.exec(m);
  const storeQ = new DelegationStore(dbQ);
  const tNow = 1_800_000_000_000;
  const HOUR = 3_600_000;
  // Stale shadow-adopt row (entered 48h ago, updated_at bumped to tNow by shadow-reconcile)
  storeQ.insertTask({
    taskKey: "SH-OLD-1",
    projectId: "proj-old",
    coordinatorThreadId: "t-old",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, tNow - 48 * HOUR);
  dbQ
    .prepare("UPDATE task_queue SET payload = ?, updated_at = ? WHERE task_key = ?")
    .run(JSON.stringify({ origin: "shadow-adopt" }), tNow, "SH-OLD-1");

  // Stale shadow-actor row (only shadow:reconcile transition 30h ago, updated_at = tNow)
  storeQ.insertTask({
    taskKey: "SH-OLD-2",
    projectId: "proj-old-2",
    coordinatorThreadId: "t-old-actor",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, tNow - 30 * HOUR);
  dbQ.prepare("DELETE FROM task_transitions WHERE task_key = ?").run("SH-OLD-2");
  dbQ
    .prepare(
      `INSERT INTO task_transitions (task_key, from_node, to_node, from_status, to_status, actor, reason, created_at)
       VALUES (?, 'start', 'code', 'queued', 'running', 'shadow:reconcile', 'sync', ?)`,
    )
    .run("SH-OLD-2", tNow - 30 * HOUR);
  dbQ.prepare("UPDATE task_queue SET updated_at = ? WHERE task_key = ?").run(tNow, "SH-OLD-2");

  // Stale shadow-project row (isShadowProject returns true, entered 25h ago, updated_at = tNow)
  storeQ.insertTask({
    taskKey: "SH-OLD-3",
    projectId: "proj-shadow-cfg",
    coordinatorThreadId: "t-old-proj",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, tNow - 25 * HOUR);
  dbQ.prepare("UPDATE task_queue SET updated_at = ? WHERE task_key = ?").run(tNow, "SH-OLD-3");

  // Fresh shadow row (entered 2h ago) and strict row (entered 48h ago, real transition 1h ago)
  storeQ.insertTask({
    taskKey: "SH-FRESH",
    projectId: "proj-shadow-cfg",
    coordinatorThreadId: "t-fresh-shadow",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, tNow - 2 * HOUR);
  dbQ
    .prepare("UPDATE task_queue SET payload = ?, updated_at = ? WHERE task_key = ?")
    .run(JSON.stringify({ origin: "shadow-adopt" }), tNow - 2 * HOUR, "SH-FRESH");

  storeQ.insertTask({
    taskKey: "STR-REAL",
    projectId: "proj-strict",
    coordinatorThreadId: "t-strict",
    route: "feature",
    level: "simple",
    priority: 1,
    confirmationMode: "auto",
  }, tNow - 48 * HOUR);
  dbQ
    .prepare(
      `INSERT INTO task_transitions (task_key, from_node, to_node, from_status, to_status, actor, reason, created_at)
       VALUES (?, 'code', 'review', 'running', 'running', 'coordinator', 'advance', ?)`,
    )
    .run("STR-REAL", tNow - 1 * HOUR);
  dbQ.prepare("UPDATE task_queue SET updated_at = ? WHERE task_key = ?").run(tNow - 40 * HOUR, "STR-REAL");

  const active = storeQ.alertActiveCoordinatorThreadIds({
    now: tNow,
    isShadowProject: (pid) => pid === "proj-shadow-cfg",
  });
  assert.deepEqual(active, ["t-strict", "t-fresh-shadow"], "stale shadow rows skipped; ordering uses realAt, not updated_at");
});

test("PLUG-509 (P2) keepAlive and cacheProfiles apply immediately without accepted copy, revert restores oldValue via menu and rejects stale cards", async () => {
  const MIN = 60_000;
  const kaA = JSON.stringify({ enabled: false });
  const kaB = JSON.stringify({ enabled: true, limitCompactPercent: 85, limitSkipPercent: 95 });
  const kaC = JSON.stringify({ enabled: true, limitCompactPercent: null, limitSkipPercent: 90 });
  const profA = JSON.stringify({
    "prov-alpha": { ttlMinutes: 60, marginMinutes: 5, minContextTokens: 100000, maxWarmHours: 12 },
  });
  const profB = JSON.stringify({
    "prov-alpha": { ttlMinutes: 30, marginMinutes: 5, minContextTokens: 100000, maxWarmHours: 12 },
  });
  const profC = JSON.stringify({
    "prov-alpha": { ttlMinutes: 45, marginMinutes: 5, minContextTokens: 100000, maxWarmHours: 12 },
  });

  const host = await createTestHost({ keepAlive: kaA, cacheProfiles: profA });
  const db = host.bb.storage.database();

  // Verify PLUG-485 workerpool_accepted:* untouched while keepalive_accepted:* absent
  assert.ok(db.prepare("SELECT value FROM plugin_meta WHERE key = 'workerpool_accepted:workerPool'").get(), "PLUG-485 workerpool_accepted:workerPool preserved");
  assert.ok(db.prepare("SELECT value FROM plugin_meta WHERE key = 'workerpool_accepted:allowRemoteWorkers'").get(), "PLUG-485 workerpool_accepted:allowRemoteWorkers preserved");
  assert.equal(db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:keepAlive'").get(), undefined);
  assert.equal(db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:cacheProfiles'").get(), undefined);

  const clock = { now: Date.now() };
  const ka = keepAliveOnHostDb(db, clock, host.getSettingsSync);
  await ka.service.keepAlivePass(clock.now);
  assert.equal(ka.sends.length, 0);

  // Outside-menu change of keepAlive A -> B takes effect on the very next pass WITHOUT clicking the card
  await host.harness.setSettings({ keepAlive: kaB });
  await flushSettingsAlert();
  await ka.service.keepAlivePass(clock.now); // enables tracking immediately
  ka.store.metaSet("keepalive_installed_at", String(clock.now - MIN));
  // Outside-menu change of cacheProfiles A (60/5) -> B (30/5): due drops from 55m to 25m immediately
  await host.harness.setSettings({ cacheProfiles: profB });
  await flushSettingsAlert();
  clock.now += 25 * MIN;
  await ka.service.keepAlivePass(clock.now);
  assert.equal(ka.sends.length, 1, "both keepAlive and cacheProfiles applied immediately without clicking cards");

  // Confirming («Оставить») closes card cleanly without creating keepalive_accepted:*
  const profCard1 = host.harness.pendingInteractions.find((x) => (x.payload as Record<string, unknown>).setting === "cacheProfiles")!;
  await decideOnCard(host.harness, profCard1, "keep");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_accepted:cacheProfiles'").get(), undefined);
  assert.equal((await host.getSettings()).cacheProfiles, profB);

  // Two edits in a row on keepAlive: B -> C (with existing card1 for A -> B)
  const kaCard1 = host.harness.pendingInteractions.find((x) => (x.payload as Record<string, unknown>).setting === "keepAlive")!;
  const kaItem1 = await settingChange(host.harness, "keepAlive");
  await host.harness.setSettings({ keepAlive: kaC });
  await flushSettingsAlert();
  const kaCard2 = host.harness.pendingInteractions.find((x) => x.id !== kaCard1.id && (x.payload as Record<string, unknown>).setting === "keepAlive")!;

  // Stale card 1 revert is rejected with setting.card_stale and leaves C intact
  assertCardClosed(host.harness, kaCard1);
  await assert.rejects(() => decideSettingChange(host.harness, kaItem1, "revert"), { code: "forbidden" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await host.getSettings()).keepAlive, kaC, "stale card 1 revert must not overwrite C");
  const staleEvents = db.prepare("SELECT payload FROM events WHERE kind = 'setting.confirm_refused'").all() as { payload: string }[];
  assert.equal(staleEvents.length, 1);

  // Fresh card 2 revert restores C -> B via source: menu, bumps revision and opens NO new card
  const revBeforeRevert = Number((db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_setting_rev:keepAlive'").get() as { value: string }).value);
  const cardsBeforeRevert = host.harness.pendingInteractions.length;
  await decideOnCard(host.harness, kaCard2, "revert");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await host.getSettings()).keepAlive, kaB, "fresh card 2 revert restores C -> B");
  assert.equal(host.harness.pendingInteractions.length, cardsBeforeRevert - 1, "revert via menu opens no new card");
  const revAfterRevert = Number((db.prepare("SELECT value FROM plugin_meta WHERE key = 'keepalive_setting_rev:keepAlive'").get() as { value: string }).value);
  assert.equal(revAfterRevert, revBeforeRevert + 1, "revert increments setting revision");
  const latestChanged = db.prepare("SELECT payload FROM events WHERE kind = 'setting.changed' ORDER BY id DESC LIMIT 1").get() as { payload: string };
  assert.ok(latestChanged.payload.includes('"keepAlive"') && latestChanged.payload.includes('"source":"menu"'));

  // Verify cacheProfiles stale rejection + fresh revert C -> B as well
  await host.harness.setSettings({ cacheProfiles: profC });
  await flushSettingsAlert();
  const profCard2 = host.harness.pendingInteractions.find((x) => x.id !== profCard1.id && (x.payload as Record<string, unknown>).setting === "cacheProfiles")!;
  const cardsBeforeProfRevert = host.harness.pendingInteractions.length;
  await decideOnCard(host.harness, profCard2, "revert");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await host.getSettings()).cacheProfiles, profB, "cacheProfiles fresh revert restores C -> B");
  assert.equal(host.harness.pendingInteractions.length, cardsBeforeProfRevert - 1, "cacheProfiles revert opens no new card");
});

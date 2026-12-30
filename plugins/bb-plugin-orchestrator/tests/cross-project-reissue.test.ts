import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { settleTaskProject } from "../src/task-project.js";
import { runDelegate, dispatchToRoute, type DelegateDeps, type DispatchStepsDeps } from "../src/delegate.js";
import { createWatchdog } from "../src/watchdog.js";
import { parsePolicy } from "../src/policy.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { ThreadFacts } from "../src/agent-config.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

test("settleTaskProject: history that disagrees with the tracker moves to its project", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  // Historical delegations exist across all 6 non-active statuses with proj_old
  const statuses = ["done", "failed", "cancelled", "reissued", "stalled", "quota"] as const;
  const delIds: number[] = [];
  for (const st of statuses) {
    const d = store.insert({
      taskKey: "CONFLICT-1",
      projectId: "proj_old",
      coordinatorThreadId: "thr_coord",
      level: "simple",
      route: "simple",
      preset: "preset_1",
      provider: "provider_1",
      round: 1,
    });
    store.setStatus(d.id, st);
    delIds.push(d.id);
  }

  const bbCli: BbCli = {
    run: async () =>
      ok(JSON.stringify({
        task: { key: "CONFLICT-1", projectId: "trk_1" },
        project: { id: "trk_1", linkedBbProjectId: "proj_a" },
      })),
  };
  const notices: string[] = [];
  const settle = () =>
    settleTaskProject(
      { store, bbCli, t: T_RU, notifyCoordinator: async (_id, text) => void notices.push(text) },
      { taskKey: "CONFLICT-1", caller: "merge" },
    );

  const settled = await settle();
  assert.equal(settled.projectId, "proj_a");
  assert.equal(settled.moved, true);
  for (const id of delIds) {
    const moved = store.get(id)!;
    assert.equal(moved.project_id, "proj_a", `row #${id} status ${moved.status} should be moved`);
  }
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /proj_old → proj_a/);

  // Nothing is left to move the second time.
  assert.equal((await settle()).moved, false);
  assert.equal(notices.length, 1);
  assert.equal(store.listEvents("task-project.moved").length, 1);
});

test("connected cross-project scenario: coordinator in proj_coord, task in proj_task, transient failure → watchdog reissue", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  const REPO_COORD = "/work/bb/repo-coord";
  const REPO_TASK = "/work/bb/repo-task";
  const ACCEPTED_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  const BASE_SHA = "0000111122223333444455556666777788889999";

  const POLICY_TEXT = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_task"],
    approvalMode: "auto",
    levels: {
      medium: { chain: ["route-primary", "route-fallback"], autoFallback: true },
    },
    routes: {
      "route-primary": { preset: "p-primary", provider: "acp-primary" },
      "route-fallback": { preset: "p-fallback", provider: "acp-fallback" },
    },
  });
  const policy = parsePolicy(POLICY_TEXT, new Set(["p-primary", "p-fallback"]));

  // Pre-seed accepted spec contract for the task in proj_task
  store.saveSpecContract({
    taskKey: "CROSS-1",
    kind: "behavior_change",
    specPath: "docs/specs/test.md",
    specSha: ACCEPTED_SHA,
    approvalId: `appr:proj_task:CROSS-1:${ACCEPTED_SHA}:123456`,
    projectId: "proj_task",
  });

  // Track all git calls and their cwd
  const gitCalls: { cmd: string; args: string[]; cwd: string }[] = [];
  const fakeCmd = {
    run: async (cmdName: string, args: string[], opts?: { cwd?: string }) => {
      const cwd = opts?.cwd ?? "";
      gitCalls.push({ cmd: cmdName, args, cwd });
      if (cmdName === "git") {
        if (args.includes("rev-parse")) {
          return { exitCode: 0, stdout: BASE_SHA, stderr: "" };
        }
        if (args.includes("cat-file")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args.includes("--is-ancestor")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const spawnArgs: Record<string, unknown>[] = [];
  const threadDtos = new Map<string, any>();
  const cli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return ok(
          JSON.stringify({
            task: { id: "t-cross-1", key: "CROSS-1", title: "cross task", status: "todo", projectId: "proj_task" },
            project: { name: "task-project", linkedBbProjectId: "proj_task" },
            subtasks: [],
            attachments: [],
            comments: [],
          }),
        );
      }
      if (key.startsWith("tasks preset show")) {
        return ok(
          JSON.stringify({
            preset: {
              providerId: args[3] === "p-fallback" ? "acp-fallback" : "acp-primary",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      }
      if (key.startsWith("thread show")) {
        const id = args[2]!;
        const dto = threadDtos.get(id) ?? {
          id,
          parentThreadId: "thr_coord",
          parentNotifications: "auto",
          visibility: "hidden",
        };
        return ok(JSON.stringify({ thread: dto }));
      }
      return ok();
    },
  };

  let nextThreadNum = 1;
  const delegateDeps: DelegateDeps = {
    store,
    bbCli: cli,
    threads: {
      spawn: async (args) => {
        const id = `thr_exec_${nextThreadNum++}`;
        spawnArgs.push({ ...args, id });
        threadDtos.set(id, { id, status: "idle", parentThreadId: "thr_coord" });
        return { id };
      },
      list: async () => [],
      getPluginMetadata: async () => null,
      update: async () => ({}),
      stop: async () => ({}),
    },
    loadPolicy: async () => policy,
    probes: {
      delegationByThreadId: (id) => store.byThreadId(id),
      hasFreshDispatching: (s, scope) => store.hasFreshDispatching(s, scope),
      roleByThreadId: (id) => store.threadRole(id)?.role,
    },
    primaryHostId: async () => "host_1",
    cmd: fakeCmd as any,
    workGraphMode: (pid?: string) => (pid === "proj_task" ? "shadow" : "off"),
    repoRoot: REPO_TASK,
    resolveProject: (pid: string) => ({ id: pid, approvalMode: "auto" } as any),
  };

  const COORDINATOR: ThreadFacts = {
    threadId: "thr_coord",
    parentThreadId: null,
    title: "coordinate",
    originPluginId: null,
    projectId: "proj_coord", // Coordinator belongs to proj_coord
  };

  // Simulate historical state before PLUG-395: stale row with proj_coord
  const staleRow = store.insert({
    taskKey: "CROSS-1",
    projectId: "proj_coord",
    coordinatorThreadId: "thr_coord",
    level: "medium",
    route: "route-primary",
    preset: "preset_1",
    provider: "provider_1",
    round: 1,
  });
  store.setStatus(staleRow.id, "failed");

  // The tracker names the project; the stale row moves with the task.
  const { projectId: resolvedPid } = await settleTaskProject(
    { store, bbCli: cli },
    { taskKey: "CROSS-1", caller: "delegate" },
  );
  assert.equal(resolvedPid, "proj_task");
  assert.equal(store.get(staleRow.id)!.project_id, "proj_task");

  // 1. Initial delegation of CROSS-1 (task belongs to proj_task)
  const initialRes = await runDelegate(
    {
      taskKey: "CROSS-1",
      level: "medium",
      route: "route-primary",
      from: ACCEPTED_SHA,
      caller: COORDINATOR,
      projectId: resolvedPid!,
    },
    delegateDeps,
  );

  assert.equal(initialRes.ok, true);
  const row1 = store.get(initialRes.delegationId)!;
  assert.equal(row1.project_id, "proj_task");
  assert.equal(row1.continue_from, ACCEPTED_SHA);
  assert.equal(row1.status, "running");
  assert.equal(spawnArgs[0]?.projectId, "proj_task");
  const threadId1 = initialRes.threadId!;

  // Setup watchdog stepsDeps
  const stepsDeps: DispatchStepsDeps = {
    store,
    bbCli: cli,
    threads: delegateDeps.threads as any,
    primaryHostId: delegateDeps.primaryHostId,
    cmd: fakeCmd as any,
    policy: () => policy.policy,
    t: T_RU,
    now: () => Date.now(),
    unavailableRoutes: () => new Set(),
    workGraphMode: (pid?: string) => (pid === "proj_task" ? "shadow" : "off"),
    resolveRepoRoot: async (r) => (r.project_id === "proj_task" ? REPO_TASK : REPO_COORD),
    resolveProject: (pid: string) => ({ id: pid, approvalMode: "auto" } as any),
  };

  // Create real watchdog with stepsDeps wired to dispatchToRoute
  const wd = createWatchdog({
    store,
    bbCli: cli,
    threads: {
      get: async (a) => ({ id: a.threadId, status: "error" }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      send: async () => ({}),
      stop: async () => ({}),
      output: async () => null,
      update: async () => ({}),
    },
    loadPolicy: async () => policy,
    dispatch: async (fresh, opts) => dispatchToRoute(fresh, opts ?? {}, stepsDeps),
    finalize: async () => ({ status: "running" as const, setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: async (fn) => fn(),
    t: T_RU,
    now: () => Date.now(),
    workGraphMode: () => "shadow",
    resolveProject: (pid: string) => ({ id: pid, approvalMode: "auto" } as any),
  });

  // 2. First executor experiences transient failure
  // Watchdog receives onThreadFailed
  await wd.onThreadFailed(
    { id: threadId1, status: "error" },
    "Provider error: model ended turn without response",
  );

  // Verify first delegation was marked reissued (superseded by reissue)
  const failedRow = store.get(row1.id)!;
  assert.equal(failedRow.status, "reissued");

  // Verify reissued delegation was created and dispatched
  const reissues = store.delegationsByTask("CROSS-1");
  const fresh = reissues.find((d) => d.reissue_of === row1.id);
  assert.ok(fresh, "expected reissue row to be created by watchdog");
  assert.equal(fresh.project_id, "proj_task"); // Inherits task's project ID!
  assert.equal(fresh.continue_from, ACCEPTED_SHA); // Inherits accepted spec SHA!
  assert.equal(fresh.route, "route-fallback");
  assert.equal(fresh.status, "running");

  // Reissued thread spawned in proj_task
  assert.equal(spawnArgs[1]?.projectId, "proj_task");

  // 3. Verify Git-calls isolation:
  // All git calls MUST have cwd === REPO_TASK. ZERO git calls in REPO_COORD.
  assert.ok(gitCalls.length > 0, "expected git calls during spec gate verification");
  for (const call of gitCalls) {
    assert.equal(
      call.cwd,
      REPO_TASK,
      `Git call ${call.cmd} ${call.args.join(" ")} should have targeted REPO_TASK but targeted ${call.cwd}`,
    );
    assert.notEqual(call.cwd, REPO_COORD, `Git call must NOT target REPO_COORD`);
  }
});

test("watchdog reissue: moves historical delegations to the tracker project when the task has no queue row", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  const POLICY_TEXT = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main", "proj_task"],
    approvalMode: "auto",
    levels: {
      medium: { chain: ["route-primary", "route-fallback"], autoFallback: true },
    },
    routes: {
      "route-primary": { preset: "p-primary", provider: "acp-primary" },
      // §58.7: a moved chain takes only trusted routes.
      "route-fallback": { preset: "p-fallback", provider: "acp-fallback", trust: "trusted-cloud" },
    },
  });
  const policy = parsePolicy(POLICY_TEXT, new Set(["p-primary", "p-fallback"]));

  // 1. Historical delegation under proj_coord
  const oldRow = store.insert({
    taskKey: "WATCH-HEAL-1",
    projectId: "proj_coord",
    coordinatorThreadId: "thr_coord",
    level: "medium",
    route: "route-primary",
    preset: "preset_1",
    provider: "provider_1",
    round: 1,
  });
  store.setStatus(oldRow.id, "failed");

  // 2. Active delegation that was also created under proj_coord before failure
  const activeRow = store.insert({
    taskKey: "WATCH-HEAL-1",
    projectId: "proj_coord",
    coordinatorThreadId: "thr_coord",
    level: "medium",
    route: "route-primary",
    preset: "preset_1",
    provider: "provider_1",
    round: 2,
  });
  store.setThreadInfo(activeRow.id, "thr_active");
  store.setStatus(activeRow.id, "running");

  // Verify task_queue has NO row for WATCH-HEAL-1
  assert.equal(store.getTask("WATCH-HEAL-1"), null);

  const cli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return ok(
          JSON.stringify({
            task: { id: "t-wh-1", key: "WATCH-HEAL-1", title: "watch heal task", status: "todo", projectId: "proj_task" },
            project: { name: "task-project", linkedBbProjectId: "proj_task" },
            subtasks: [],
            attachments: [],
            comments: [],
          }),
        );
      }
      if (key.startsWith("tasks preset show")) {
        return ok(
          JSON.stringify({
            preset: {
              providerId: "acp-fallback",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      }
      return ok();
    },
  };

  let dispatchedRow: any = null;
  const wd = createWatchdog({
    store,
    bbCli: cli,
    threads: {
      get: async (a) => ({ id: a.threadId, status: "error" }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      send: async () => ({}),
      stop: async () => ({}),
      output: async () => null,
      update: async () => ({}),
    },
    loadPolicy: async () => policy,
    dispatch: async (fresh) => {
      dispatchedRow = fresh;
      return { threadId: "thr_dispatched", status: "running" as const, setupErrors: [] };
    },
    finalize: async () => ({ status: "running" as const, setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: async (fn) => fn(),
    t: T_RU,
    now: () => Date.now(),
    workGraphMode: () => "off",
    resolveProject: (pid: string) => ({ id: pid, approvalMode: "auto" } as any),
  });

  // Active delegation encounters error
  await wd.onThreadFailed(
    { id: "thr_active", status: "error" },
    "error",
  );

  // Watchdog reissue must resolve task project from tracker, move the DB rows, and reissue with proj_task
  assert.ok(dispatchedRow, "expected fresh delegation to be dispatched");
  assert.equal(dispatchedRow.project_id, "proj_task");

  const fresh = store.delegationsByTask("WATCH-HEAL-1").find((d) => d.reissue_of === activeRow.id)!;
  assert.ok(fresh, "expected reissue row in store");
  assert.equal(fresh.project_id, "proj_task");

  // Historical rows must be moved to proj_task in DB
  assert.equal(store.get(oldRow.id)!.project_id, "proj_task");
  assert.equal(store.get(activeRow.id)!.project_id, "proj_task");
});

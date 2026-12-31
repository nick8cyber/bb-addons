import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import {
  createFakePluginHost,
  makeQueueEntry,
} from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import {
  CoordinatorWorktreeStore,
  DelegationStore,
  MIGRATIONS,
} from "../src/store.js";
import { KeepAliveService, resolveLocalRootRole, type KeepAliveThreadDto } from "../src/keepalive.js";
import { createWatchdog } from "../src/watchdog.js";
import {
  SELF_RELOAD_RUN_KEY,
  deliverReleaseNotice,
  handleSelfReloadClaim,
  pumpReleases,
  runRelease,
  type ReleaseDeps,
} from "../src/release.js";
import { dispatchToRoute } from "../src/delegate.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { parsePolicy, type Policy } from "../src/policy.js";
import { runMerge } from "../src/merge.js";
import { createHelperWatchdog, runRoleSet, type HelperDeps } from "../src/helper.js";
import { runRoleCli } from "../src/role-cli.js";
import { runOrchestratorTell } from "../src/tell.js";
import { runRunQueue } from "../src/workgraph.js";
import { createCoordinatorRebinder, createPlugin, threadRoleRpc } from "../server.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCliResult } from "../src/bb-cli.js";

const AT = 1_700_000_000_000;
const PROJECT = "proj_alpha";
const OTHER_PROJECT = "proj_beta";

const ok = (payload?: unknown): BbCliResult => ({
  exitCode: 0,
  stdout: payload === undefined ? "" : JSON.stringify(payload),
  stderr: "",
});

const notFoundErr = (code?: string) => makeBbThreadGoneError(code);

function makeDb(t: TestContext) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  t.after(() => db.close());
  return {
    db,
    store: new DelegationStore(db),
    copies: new CoordinatorWorktreeStore(db),
  };
}

// ── И1: KeepAlive onRoleRemoved + rule 1a (§43.7 п.1, keepalive §36.14 п.4) ──

test("PLUG-553 (И1) setThreadRole(none) sleeps warm Class A/B without compact, excludes until role returned, and handles handoff successor & CLI", async (t) => {
  const { store } = makeDb(t);
  let now = AT;
  const compacts: string[] = [];
  const sends: string[] = [];
  const threads = new Map<string, KeepAliveThreadDto & { title?: string }>();
  const makeDto = (
    id: string,
    extra: Partial<KeepAliveThreadDto & { title?: string }> = {},
  ): KeepAliveThreadDto & { title?: string } => ({
    id,
    projectId: PROJECT,
    status: "idle",
    visibility: "visible",
    parentThreadId: null,
    sourceThreadId: null,
    originPluginId: null,
    providerId: "codex",
    queuedMessageCount: 0,
    ...extra,
  });

  threads.set("thr_classA", makeDto("thr_classA", { title: "Main coord" }));
  threads.set("thr_classB", makeDto("thr_classB", { title: "Exec chat" }));
  threads.set("thr_handoff", makeDto("thr_handoff", { originPluginId: "handoff", title: "Handoff coord" }));
  threads.set("thr_hook_none", makeDto("thr_hook_none", { title: "Plain chat" }));
  threads.set("thr_handoff_none", makeDto("thr_handoff_none", { originPluginId: "handoff", title: "Handoff plain" }));
  threads.set("thr_cli_none", makeDto("thr_cli_none", { title: "CLI demoted" }));

  const keepAlive = new KeepAliveService({
    store,
    threads: {
      get: async ({ threadId }) => {
        const dto = threads.get(threadId);
        if (!dto) throw notFoundErr();
        return { ...dto };
      },
      context: async () => ({
        usage: { usedTokens: 50_000, snapshot: { model: "gpt-5" } },
      }),
      defaultExecutionOptions: async () => ({ model: "gpt-5" }),
      compact: async ({ threadId }) => {
        compacts.push(threadId);
        return {};
      },
      markRead: async () => {},
      send: async ({ threadId }) => {
        sends.push(threadId);
        return {};
      },
      events: {
        list: async () => [
          { seq: 1, type: "turn/completed", createdAt: now - 3 * 60_000 },
        ],
      },
    },
    trackerTaskClosed: () => false,
    keepAliveRaw: () => JSON.stringify({ enabled: true, maxWarmHours: 4 }),
    cacheProfilesRaw: () =>
      JSON.stringify({
        codex: { ttlMinutes: 5, marginMinutes: 1, minContextTokens: 1_000, maxWarmHours: 4 },
      }),
    t: T_RU,
    now: () => now,
  });

  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: { run: async () => ok() },
    threads: {
      get: async ({ threadId }) => {
        const dto = threads.get(threadId);
        if (!dto) throw notFoundErr();
        return { ...dto };
      },
      send: async () => ({}),
    },
    onRoleRemoved: (tid, at) => keepAlive.onRoleRemoved(tid, at),
    now: () => now,
  });

  const rpc = threadRoleRpc(store, {
    getThread: async (threadId) => {
      const dto = threads.get(threadId)!;
      return {
        parentThreadId: dto.parentThreadId ?? null,
        projectId: dto.projectId ?? null,
        originPluginId: dto.originPluginId ?? null,
        title: dto.title ?? null,
      };
    },
    afterRoleWrite: rebinder.afterRoleWrite,
  });

  // 1. Warm Class A -> UI setThreadRole(none) -> immediate asleep without compact/send
  store.setThreadRole("thr_classA", "orchestrator", "owner");
  store.metaSet("keepalive_compact:thr_classA", String(now));
  store.keepAliveUpsert({
    thread_id: "thr_classA",
    role: "orchestrator",
    project_id: PROJECT,
    mode: "warm",
    warm_since: now - 60_000,
    last_human_turn_at: now - 30_000,
    ping_in_flight: 1,
    compact_requested_at: now - 10_000,
    compact_pre_seq: "5",
    compact_request_id: "req_1",
    compact_turn_id: "turn_1",
  }, now);

  await rpc.setThreadRole({ threadId: "thr_classA", role: "none" });
  assert.notEqual(store.metaGet("role_removed:thr_classA"), undefined);
  assert.equal(store.metaGet("keepalive_compact:thr_classA"), undefined);
  assert.equal(store.roleExplicitlyRemoved("thr_classA"), true);
  assert.equal(resolveLocalRootRole(store, "thr_classA"), null);
  const kaA = store.keepAliveGet("thr_classA");
  assert.equal(kaA?.mode, "asleep");
  assert.equal(kaA?.sleep_reason, null);
  assert.equal(kaA?.last_human_turn_at, null);
  assert.equal(kaA?.warm_since, null);
  assert.equal(kaA?.ping_in_flight, 0);
  assert.equal(kaA?.compact_requested_at, null);
  assert.equal(kaA?.compact_pre_seq, null);
  assert.equal(kaA?.compact_request_id, null);
  assert.equal(kaA?.compact_turn_id, null);
  assert.equal(compacts.length, 0);
  assert.equal(sends.length, 0);
  const sleepEvents = store.listEvents("keepalive.sleep").map((e) => JSON.parse(e.payload));
  assert.equal(sleepEvents.at(-1)?.reason, "role-removed");
  assert.equal(sleepEvents.at(-1)?.compactRequested, false);

  // Late onThreadIdle from the in-flight ping must delete row and NOT return to warm.
  await keepAlive.onThreadIdle({ id: "thr_classA" });
  assert.equal(store.keepAliveGet("thr_classA"), null);
  assert.equal(sends.length, 0);

  // Re-insert asleep row to verify keepAlivePass deletes it before any SDK call.
  store.keepAliveUpsert({ thread_id: "thr_classA", role: "orchestrator", mode: "asleep" }, now);
  await keepAlive.keepAlivePass(now);
  assert.equal(store.keepAliveGet("thr_classA"), null);

  // Subsequent owner idle creates 0 rows and sends 0 pings across [due, cold).
  now += 4 * 60_000 + 5_000;
  await keepAlive.onThreadIdle({ id: "thr_classA" });
  assert.equal(store.keepAliveGet("thr_classA"), null);
  await keepAlive.keepAlivePass(now);
  assert.equal(sends.filter((id) => id === "thr_classA").length, 0);

  // Returning role `executor` clears role_removed -> next onThreadIdle registers Class B.
  await rpc.setThreadRole({ threadId: "thr_classA", role: "executor" });
  assert.equal(store.metaGet("role_removed:thr_classA"), undefined);
  assert.equal(store.roleExplicitlyRemoved("thr_classA"), false);
  await keepAlive.onThreadIdle({ id: "thr_classA" });
  assert.equal(store.keepAliveGet("thr_classA")?.role, "executor");

  // 2. Class B (`executor` -> `none` via UI) -> asleep, then removed.
  store.setThreadRole("thr_classB", "executor", "owner");
  store.keepAliveUpsert({
    thread_id: "thr_classB",
    role: "executor",
    project_id: PROJECT,
    mode: "warm",
    warm_since: now - 60_000,
    last_human_turn_at: now - 10_000,
  }, now);
  await rpc.setThreadRole({ threadId: "thr_classB", role: "none" });
  assert.equal(store.keepAliveGet("thr_classB")?.mode, "asleep");
  assert.equal(resolveLocalRootRole(store, "thr_classB"), null);
  await keepAlive.keepAlivePass(now);
  assert.equal(store.keepAliveGet("thr_classB"), null);

  // 3. Handoff successor inherited `orchestrator` -> owner removes role via UI ->
  // handoffInherited stays true, lineage stays intact, role_removed excludes from keepalive;
  // returning `orchestrator` restores warm tracking.
  store.setThreadRole("thr_handoff", "orchestrator", "owner");
  store.metaSet(
    "handoff_role:thr_handoff",
    JSON.stringify({ source: "thr_orig", role: "orchestrator", via: "failover", at: now, listChecked: true }),
  );
  store.keepAliveUpsert({
    thread_id: "thr_handoff",
    role: "orchestrator",
    project_id: PROJECT,
    mode: "warm",
    warm_since: now - 60_000,
    last_human_turn_at: now - 10_000,
  }, now);
  assert.equal(store.handoffInherited("thr_handoff"), true);

  await rpc.setThreadRole({ threadId: "thr_handoff", role: "none" });
  assert.notEqual(store.metaGet("role_removed:thr_handoff"), undefined);
  assert.equal(store.handoffInherited("thr_handoff"), true);
  assert.deepEqual(store.coordinatorLineage("thr_handoff"), ["thr_handoff", "thr_orig"]);
  assert.equal(store.roleExplicitlyRemoved("thr_handoff"), true);
  assert.equal(resolveLocalRootRole(store, "thr_handoff"), null);
  assert.equal(store.keepAliveGet("thr_handoff")?.mode, "asleep");
  assert.equal(compacts.length, 0);
  await keepAlive.keepAlivePass(now);
  assert.equal(store.keepAliveGet("thr_handoff"), null);
  await keepAlive.onThreadIdle({ id: "thr_handoff" });
  assert.equal(store.keepAliveGet("thr_handoff"), null);

  await rpc.setThreadRole({ threadId: "thr_handoff", role: "orchestrator" });
  assert.equal(store.metaGet("role_removed:thr_handoff"), undefined);
  assert.equal(resolveLocalRootRole(store, "thr_handoff"), "orchestrator");
  await keepAlive.keepAlivePass(now);
  assert.equal(store.keepAliveGet("thr_handoff")?.role, "orchestrator");

  // 4. CLI `role set T none` (`source = "delegate"`) -> same sleep + exclude.
  store.setThreadRole("thr_cli_none", "orchestrator", "owner");
  store.keepAliveUpsert({
    thread_id: "thr_cli_none",
    role: "orchestrator",
    project_id: PROJECT,
    mode: "warm",
    warm_since: now - 60_000,
    last_human_turn_at: now - 10_000,
  }, now);
  const helperDeps: HelperDeps = {
    store,
    threads: {
      get: async ({ threadId }) => threads.get(threadId) as never,
      spawn: async () => { throw new Error("unused"); },
      send: async () => ({}),
      stop: async () => ({}),
      list: async () => [],
      updatePluginMetadata: async () => ({}),
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    afterRoleWrite: rebinder.afterRoleWrite,
    loadPolicy: async () => ({ policy: null, errors: [], warnings: [], unavailableRoutes: [] }),
    helpers: () => ({ maxActive: 3 }),
    callerFacts: async () => { throw new Error("unused"); },
    presetShow: async () => ({}),
    t: T_RU,
  };
  await runRoleSet({ threadId: "thr_cli_none", role: "none" }, helperDeps);
  assert.equal(store.keepAliveGet("thr_cli_none")?.mode, "asleep");
  assert.equal(store.roleExplicitlyRemoved("thr_cli_none"), true);
  assert.equal(resolveLocalRootRole(store, "thr_cli_none"), null);

  // 5. Hook `none` and handoff successor with inherited `none` (without afterRoleWrite) stay Class B!
  store.setThreadRole("thr_hook_none", "none", "hook");
  store.setThreadRole("thr_handoff_none", "none", "owner");
  store.metaSet(
    "handoff_role:thr_handoff_none",
    JSON.stringify({ source: "thr_plain_src", role: "none", via: "attachment", at: now, listChecked: true }),
  );
  assert.equal(store.roleExplicitlyRemoved("thr_hook_none"), false);
  assert.equal(store.roleExplicitlyRemoved("thr_handoff_none"), false);
  assert.equal(resolveLocalRootRole(store, "thr_hook_none"), "none");
  assert.equal(resolveLocalRootRole(store, "thr_handoff_none"), "none");
  await keepAlive.onThreadIdle({ id: "thr_hook_none" });
  await keepAlive.onThreadIdle({ id: "thr_handoff_none" });
  assert.equal(store.keepAliveGet("thr_hook_none")?.role, "none");
  assert.equal(store.keepAliveGet("thr_handoff_none")?.role, "none");
  await rebinder.waitForBackground();
});

// ── И2: Detached thread excluded from selectors, last_owner, sends, reissue, run-queue, attach-verified (§43.7 п.2) ──

test("PLUG-553 (И2) store selectors, last_owner_thread_id, tell, watchdog, merge, release notice, helper callerSend, reissue, run-queue & attach-verified", async (t) => {
  const { db, store, copies } = makeDb(t);
  const DEMOTED = "thr_demoted";
  const LIVE = "thr_live_coord";

  store.setThreadRole(DEMOTED, "orchestrator", "owner");
  store.setThreadRole(LIVE, "orchestrator", "owner");
  store.metaSet("last_owner_thread_id", DEMOTED);
  store.metaSet("last_owner_message_at", String(AT));

  const del = store.insert({
    taskKey: "DET-1",
    coordinatorThreadId: DEMOTED,
    projectId: PROJECT,
    level: "simple",
    route: "r1",
    preset: "p1",
    provider: "agy",
  });
  store.setThreadInfo(del.id, "thr_exec_1");
  store.setStatus(del.id, "running");
  store.addSetupError(del.id, "attach-verified", "auto");

  const doneDel = store.insert({
    taskKey: "DET-2",
    coordinatorThreadId: DEMOTED,
    projectId: PROJECT,
    level: "simple",
    route: "r1",
    preset: "p1",
    provider: "agy",
  });
  store.setThreadInfo(doneDel.id, "thr_exec_2");
  db.prepare(
    `UPDATE delegations SET status = 'done', finished_at = ?, updated_at = ? WHERE id = ?`,
  ).run(AT - 120_000, AT - 120_000, doneDel.id);
  store.addSetupError(doneDel.id, "result-window", String(AT - 120_000));

  const failedDel = store.insert({
    taskKey: "DET-3",
    coordinatorThreadId: DEMOTED,
    projectId: PROJECT,
    level: "simple",
    route: "r1",
    preset: "p1",
    provider: "agy",
  });
  store.setOutcomeStatus(failedDel.id, "quota", AT - 60_000);

  const rel = store.insertRelease({
    taskKey: "DET-10",
    coordinatorThreadId: DEMOTED,
    projectId: PROJECT,
    repoPath: "/tmp/repo",
    branch: "feat/det-10",
    targetAction: "pr",
    targetBranch: "main",
  });
  store.setReleaseNotice(rel.id, "published", "Release DET-10 published");

  const helper = store.insertHelperChecked(
    {
      callerThreadId: DEMOTED,
      coordinatorThreadId: DEMOTED,
      projectId: PROJECT,
      preset: "p1",
    },
    { perCaller: 3 },
  );
  store.setHelperThread(helper.id, "thr_hlp_1");
  store.setHelperStatus(helper.id, "running");

  store.insertTask(
    {
      taskKey: "DET-20",
      projectId: PROJECT,
      coordinatorThreadId: DEMOTED,
      route: "simple",
      level: "simple",
    },
    AT,
  );
  copies.register({ coordinatorThreadId: DEMOTED, projectId: PROJECT, envId: "env_dem" }, AT);

  // Also seed LIVE with a row so selectors can return LIVE instead of DEMOTED.
  store.insert({
    taskKey: "LIVE-1",
    coordinatorThreadId: LIVE,
    projectId: PROJECT,
    level: "simple",
    route: "r1",
    preset: "p1",
    provider: "agy",
  });

  // Demote via setRoleManual(none) -> atomically clears last_owner_thread_id & last_owner_message_at!
  store.setRoleManual(DEMOTED, "none", "ui", "owner");
  assert.equal(store.metaGet("last_owner_thread_id"), undefined);
  assert.equal(store.metaGet("last_owner_message_at"), undefined);

  // All store selectors exclude DEMOTED.
  assert.ok(!store.alertActiveCoordinatorThreadIds({ projectId: PROJECT, now: AT }).includes(DEMOTED));
  assert.ok(!store.alertActiveCoordinatorThreadIds({ now: AT }).includes(DEMOTED));
  assert.ok(!store.projectCoordinatorThreadIds({ projectId: PROJECT }).includes(DEMOTED));
  assert.ok(!store.coordinatorThreadIdsByRecency().includes(DEMOTED));
  assert.notEqual(store.latestCoordinatorThreadIdForProject(PROJECT), DEMOTED);
  assert.ok(store.alertActiveCoordinatorThreadIds({ projectId: PROJECT, now: AT }).includes(LIVE));

  // Stale pre-r34.65 last_owner_thread_id pointing to DEMOTED is deleted by tell.
  store.metaSet("last_owner_thread_id", DEMOTED);
  store.metaSet("last_owner_message_at", String(AT));
  store.setThreadRole("thr_arch", "architect", "owner");
  const tellRes = await runOrchestratorTell(
    { callerThreadId: "thr_arch", targetRole: "orchestrator", message: "hello coordinator" },
    {
      store,
      threads: {
        get: async ({ threadId }) => ({
          id: threadId,
          projectId: PROJECT,
          status: "active",
          visibility: "visible",
          parentThreadId: null,
          sourceThreadId: null,
          originPluginId: null,
        }),
        send: async () => ({ ok: true }),
        spawn: async () => { throw new Error("unexpected spawn"); },
      },
    },
  );
  assert.equal(tellRes.targetThreadId, LIVE);
  assert.equal(store.metaGet("last_owner_thread_id"), undefined);
  assert.equal(store.metaGet("last_owner_message_at"), undefined);

  // deliverReleaseNotice returns false BEFORE claimReleaseNotify; notice_text & notified_at untouched.
  const relSends: string[] = [];
  const deliveredRel = await deliverReleaseNotice(
    {
      store,
      threads: { send: async ({ threadId }) => { relSends.push(threadId); return {}; } },
      bbCli: { run: async () => ok() },
    },
    store.getRelease(rel.id)!,
  );
  assert.equal(deliveredRel, false);
  assert.equal(relSends.length, 0);
  const relAfter = store.getRelease(rel.id)!;
  assert.equal(relAfter.notified_at, null);
  assert.equal(relAfter.notice_text, "Release DET-10 published");

  // Helper watchdog callerSend suppressed and notified_at stays NULL.
  const helperSends: string[] = [];
  const helperWd = createHelperWatchdog({
    store,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "idle" }),
      spawn: async () => { throw new Error("unused"); },
      send: async () => ({}),
      stop: async () => ({}),
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => ({ policy: null, errors: [], warnings: [], unavailableRoutes: [] }),
    helpers: () => ({ maxActive: 3 }),
    callerFacts: async () => { throw new Error("unused"); },
    presetShow: async () => ({}),
    callerSend: async (tid) => { helperSends.push(tid); },
    t: T_RU,
  });
  await helperWd.onInteractionPending({ id: "thr_hlp_1" });
  await helperWd.onThreadFailed({ id: "thr_hlp_1" }, { message: "boom" });
  assert.equal(helperSends.length, 0);
  assert.equal(store.helper(helper.id)?.notified_at, null);

  // Watchdog: deliverResult, notifyCoordinator, coordinatorPass, reissue §5.4, attach-verified -> off.
  const wdSends: string[] = [];
  const cliCalls: string[][] = [];
  let dispatchCalls = 0;
  const policy: Policy = {
    version: 1,
    routes: {
      r1: { provider: "agy", preset: "p1" },
      r2: { provider: "codex", preset: "p2" },
    },
    levels: {
      simple: { chain: ["r1", "r2"], autoFallback: true },
    },
  };
  store.clearSetupError(del.id, "attach-verified");
  const wd = createWatchdog({
    store,
    now: () => AT,
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
    dispatch: async () => {
      dispatchCalls++;
      return { threadId: "thr_unexpected", status: "running", setupErrors: [] };
    },
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    threads: {
      get: async ({ threadId }) => ({
        id: threadId,
        status: "idle",
        projectId: PROJECT,
        visibility: threadId.startsWith("thr_exec") ? "hidden" : "visible",
      }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      send: async ({ threadId }) => { wdSends.push(threadId); return {}; },
      stop: async () => ({}),
      output: async () => ({ output: "all done" }),
      update: async () => ({}),
    },
    bbCli: {
      run: async (args) => {
        cliCalls.push(args);
        if (args[0] === "thread" && args[1] === "show") {
          return ok({
            thread: {
              parentThreadId: DEMOTED,
              parentNotifications: "auto",
              visibility: "hidden",
            },
          });
        }
        return ok();
      },
    },
  });

  await wd.reconcile();
  await wd.checkTimers();

  assert.equal(wdSends.filter((id) => id === DEMOTED).length, 0);
  assert.equal(store.get(doneDel.id)?.result_notified_at, null);
  assert.equal(store.get(doneDel.id)?.retry_count, 0);
  assert.equal(dispatchCalls, 0, "reissue must not spawn child under detached coordinator");
  assert.equal(store.get(failedDel.id)?.status, "quota");
  assert.ok(
    cliCalls.some(
      (a) =>
        a[0] === "thread" &&
        a[1] === "update" &&
        a[2] === "thr_exec_1" &&
        a.includes("--parent-notifications") &&
        a.includes("off"),
    ),
    "attach-verified must switch running executor to parentNotifications=off",
  );

  // run-queue must defer queued task of detached coordinator without mutating row or dispatching.
  let rqDispatches = 0;
  await runRunQueue({
    store,
    policy,
    workGraphMode: "strict",
    repoRoot: "/tmp",
    bbCli: { run: async () => ok() },
    dispatchNode: async () => { rqDispatches++; },
    now: () => AT,
  });
  assert.equal(rqDispatches, 0);
  assert.equal(store.getTask("DET-20")?.status, "queued");
  assert.equal(store.getTask("DET-20")?.node, "start");

  // Merge notifyCoordinator suppresses send to detached coordinator on manual conflict.
  const mergeSends: string[] = [];
  const mergeDel = store.insert({
    taskKey: "DET-MERGE",
    coordinatorThreadId: DEMOTED,
    projectId: PROJECT,
    level: "simple",
    route: "r1",
    preset: "p1",
    provider: "agy",
  });
  db.prepare(
    `UPDATE delegations SET status = 'done', result_branch = 'b-det', result_sha = '1111111111111111111111111111111111111111', result_commits = 1, result_dirty = 0 WHERE id = ?`,
  ).run(mergeDel.id);
  await runMerge(
    { ref: "DET-MERGE", callerThreadId: LIVE },
    {
      store,
      bbCli: { run: async () => ok() },
      callerIsCoordinator: async () => true,
      environment: async () => ({ path: "/tmp/coord", branchName: "feat/main" }),
      threads: {
        send: async ({ threadId }) => { mergeSends.push(threadId); return {}; },
      },
      delegate: async () => { throw new Error("unused"); },
      git: async (_repo, args) => {
        if (args.includes("--is-inside-work-tree")) return { exitCode: 0, stdout: "true\n", stderr: "" };
        if (args.includes("status") && args.includes("--porcelain")) return { exitCode: 0, stdout: "", stderr: "" };
        if (args.includes("symbolic-ref") || args.includes("--abbrev-ref")) return { exitCode: 0, stdout: "feat/main\n", stderr: "" };
        if (args.includes("rev-parse") && args.includes("HEAD")) return { exitCode: 0, stdout: "2222222222222222222222222222222222222222\n", stderr: "" };
        if (args.includes("rev-parse") && args.includes("--verify")) return { exitCode: 0, stdout: "1111111111111111111111111111111111111111\n", stderr: "" };
        if (args.includes("--is-ancestor")) return { exitCode: 1, stdout: "", stderr: "" };
        if (args.includes("merge") && args.includes("--no-ff")) return { exitCode: 1, stdout: "CONFLICT", stderr: "" };
        if (args.includes("--diff-filter=U")) return { exitCode: 0, stdout: "a.ts\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(mergeSends.filter((id) => id === DEMOTED).length, 0);
});

test("PLUG-553 (И2) message.dispatched in detached thread does not overwrite last_owner_thread_id", async (t) => {
  const threads = new Map<string, Record<string, unknown>>([
    ["thr_live", { id: "thr_live", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, status: "idle" }],
    ["thr_det", { id: "thr_det", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, status: "idle" }],
  ]);
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("plug553-dispatched-"),
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const dto = threads.get(threadId);
          if (!dto) throw notFoundErr();
          return { ...dto } as never;
        },
      },
    },
  });
  await createPlugin(host.bb, { now: () => AT });
  t.after(() => host.bb.storage.database().close());

  const store = new DelegationStore(host.bb.storage.database());
  store.setThreadRole("thr_live", "orchestrator", "owner");
  store.setThreadRole("thr_det", "none", "owner");
  store.metaSet("last_owner_thread_id", "thr_live");
  store.metaSet("last_owner_message_at", String(AT - 1000));

  await host.harness.emitThreadEvent("message.dispatched", {
    entry: makeQueueEntry({ threadId: "thr_det", initiator: "user", originPluginId: null }),
  } as never);
  await setImmediate();
  await setImmediate();

  assert.equal(store.metaGet("last_owner_thread_id"), "thr_live");
});

// ── И2 (вариант А): runRelease before insertReleaseAuditBinding (§43.7 п.2 а & б) ──

test("PLUG-553 (И2 variant A) runRelease re-reads coordinator_thread_id before insertReleaseAuditBinding (rebound vs still-detached)", async (t) => {
  const makeGitRepo = () => {
    const base = makeTempDir("plug553-rel-");
    const bare = join(base, "remote.git");
    const repo = join(base, "wt");
    const g = (cwd: string, args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", repo]);
    g(repo, ["config", "user.name", "Agent"]);
    g(repo, ["config", "user.email", "agent@x.io"]);
    g(repo, ["remote", "add", "origin", bare]);
    writeFileSync(join(repo, "README.md"), "init\n");
    g(repo, ["add", "README.md"]);
    g(repo, ["commit", "-m", "init"]);
    g(repo, ["push", "-u", "origin", "main"]);
    g(repo, ["checkout", "-b", "feat/rel-1"]);
    writeFileSync(join(repo, "src.ts"), "export const x = 1;\n");
    g(repo, ["add", "src.ts"]);
    g(repo, ["commit", "-m", "feat: rel-1"]);
    const sha = g(repo, ["rev-parse", "HEAD"]);
    assert.equal(g(repo, ["status", "--porcelain"]), "");
    return { repo, sha };
  };

  for (const mode of ["rebound", "detached"] as const) {
    await t.test(mode, async (t) => {
      const { repo, sha } = makeGitRepo();
      const { db, store } = makeDb(t);
      const OLD = "thr_rel_old";
      const NEW = "thr_rel_new";
      store.setThreadRole(OLD, "orchestrator", "owner");
      store.setThreadRole(NEW, "orchestrator", "owner");
      store.noteThreadSeen(OLD, AT, PROJECT, null);
      store.noteThreadSeen(NEW, AT, PROJECT, null);

      const execDel = store.insert({
        taskKey: "REL-1",
        coordinatorThreadId: OLD,
        projectId: PROJECT,
        level: "simple",
        route: "r1",
        preset: "p1",
        provider: "agy",
      });
      store.setThreadInfo(execDel.id, "thr_exec_rel");
      store.setStatus(execDel.id, "done");
      store.setResultNotified(execDel.id, "plugin");
      db.prepare(`UPDATE delegations SET merge_status = 'merged' WHERE id = ?`).run(execDel.id);
      store.setRoundResult(execDel.id, {
        branch: "feat/rel-1",
        sha,
        commits: 1,
        dirty: false,
      });
      const revDel = store.insert({
        taskKey: "REL-1",
        coordinatorThreadId: OLD,
        projectId: PROJECT,
        level: "review",
        route: "r1",
        preset: "p1",
        provider: "agy",
        continueFrom: sha,
      });
      store.setThreadInfo(revDel.id, "thr_rev_rel");
      store.setStatus(revDel.id, "running");
      store.setStatusIf(revDel.id, "running", "done", {
        reviewVerdict: { verdict: "OK", blockers: 0 },
      });
      store.setResultNotified(revDel.id, "plugin");

      const spawns: Array<{ parentThreadId?: string }> = [];
      const sends: string[] = [];
      const policyText = JSON.stringify({
        version: 1,
        publicProjects: [PROJECT],
        levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
        routes: { ra: { preset: "ra", provider: "agy", trust: "trusted-cloud" } },
      });
      const releaseText = JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { [PROJECT]: {} },
      });
      const bbCli = {
        run: async (args: string[]) => {
          const key = args.join(" ");
          if (key.startsWith("tasks show")) {
            return ok({
              task: { id: "t1", key: "REL-1", title: "rel", status: "in_review" },
              project: { name: "p", linkedBbProjectId: PROJECT },
              subtasks: [],
              attachments: [],
              comments: [{ kind: "agent", threadId: "thr_rev_rel", body: '{"verdict":"OK","blockers":0}', createdAt: "2026-01-01" }],
            });
          }
          if (key.startsWith("tasks preset show")) {
            return ok({
              preset: {
                providerId: "agy",
                modelId: "gemini",
                reasoningLevel: "medium",
                permissionMode: "auto",
                environmentKind: "project-default",
              },
            });
          }
          if (key.startsWith("project list")) {
            return ok([{ id: PROJECT, sources: [{ type: "local_path", path: repo, isDefault: true }] }]);
          }
          if (key.startsWith("thread show")) {
            return ok({ thread: { parentThreadId: OLD, parentNotifications: "auto", visibility: "hidden" } });
          }
          return ok();
        },
      };
      const coordEnv = {
        id: "env_rel",
        projectId: PROJECT,
        hostId: "host_test",
        path: repo,
        isGitRepo: true,
        status: "ready",
        branchName: "feat/rel-1",
      };
      const threads = {
        get: async ({ threadId }: { threadId: string }) =>
          threadId === "thr_exec_rel"
            ? { id: threadId, status: "idle", environmentPath: repo, environmentBranchName: "feat/rel-1", parentThreadId: null }
            : { id: threadId, status: "active", parentThreadId: null, projectId: PROJECT, environment: coordEnv },
        send: async ({ threadId }: { threadId: string }) => { sends.push(threadId); return {}; },
        output: async () => ({ output: null }),
        events: { list: async () => [] },
      };

      const cmdRunner = {
        run: async (file: string, args: string[], o?: { cwd?: string; stdin?: string; env?: NodeJS.ProcessEnv }) => {
          if (file === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
          try {
            const out = execFileSync(file, args, {
              cwd: o?.cwd,
              encoding: "utf8",
              input: o?.stdin,
              env: { ...process.env, ...(o?.env ?? {}) },
            });
            return { exitCode: 0, stdout: out, stderr: "" };
          } catch (e: unknown) {
            const x = e as { status?: number; stdout?: string; stderr?: string };
            return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
          }
        },
      };

      const run = () =>
        runRelease(
          {
            taskKey: "REL-1",
            caller: { threadId: OLD, parentThreadId: null, title: "coord", originPluginId: null, projectId: PROJECT },
          },
          {
            store,
            bbCli,
            threads: threads as never,
            cmd: cmdRunner,
            loadPolicy: async () => parsePolicy(policyText),
            loadReleaseConfig: () => parseReleaseConfig(releaseText),
            probes: {
              delegationByThreadId: (id: string) => store.byThreadId(id),
              hasFreshDispatching: () => false,
              roleByThreadId: (id: string) => store.threadRole(id)?.role,
            },
            hooksDir: () => makeTempDir("plug553-hooks-"),
            hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
            packetDir: () => makeTempDir("plug553-pkt-"),
            localHostId: async () => "host_test",
            serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
            enqueue: async <R>(fn: () => Promise<R>) => {
              // Simulate role removal (and optional rebind) happening while steps 2–4 ran!
              store.setRoleManual(OLD, "none", "ui", "owner");
              if (mode === "rebound") {
                store.rebindCoordinator(OLD, NEW, { projectId: PROJECT, worktrees: false });
              }
              return fn();
            },
            stepsDeps: {
              store,
              bbCli,
              cmd: cmdRunner,
              policy: () => parsePolicy(policyText).policy,
              serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
              threads: {
                get: threads.get,
                spawn: async (args: { parentThreadId?: string }) => {
                  spawns.push(args);
                  return { id: "thr_audit_1" };
                },
                list: async () => [],
                update: async () => ({}),
                stop: async () => ({}),
                queuedMessages: { list: async () => [], delete: async () => ({}) },
                updatePluginMetadata: async () => ({}),
              } as never,
              primaryHostId: async () => "host_test",
              localHostId: async () => "host_test",
            } as never,
            t: T_RU,
          } as never,
        );

      if (mode === "rebound") {
        const res = await run();
        assert.equal(res.status, "auditing");
        assert.equal(spawns.length, 1);
        const relRow = store.getRelease(res.releaseId)!;
        assert.equal(relRow.coordinator_thread_id, NEW);
        const auditDel = store.get(relRow.audit_delegation_id!)!;
        assert.equal(auditDel.coordinator_thread_id, NEW);
      } else {
        await assert.rejects(run, (err: unknown) => (err as { code?: string })?.code === "coordinator-detached");
        assert.equal(spawns.length, 0, "must not spawn review thread when coordinator is detached");
        assert.equal(sends.filter((id) => id === OLD).length, 0);
        const relRow = store.latestReleaseByTask("REL-1")!;
        assert.equal(relRow.status, "failed");
        assert.equal(relRow.audit_delegation_id, null);
        assert.equal(relRow.worktree_path, null);
        assert.equal(relRow.notice_text, null);
        // Active unique index is freed: new coordinator can insert a new release for REL-1!
        const nextRel = store.insertRelease({
          taskKey: "REL-1",
          coordinatorThreadId: NEW,
          projectId: PROJECT,
          repoPath: repo,
          branch: "feat/rel-1",
          targetAction: "push",
          targetBranch: "main",
        });
        assert.equal(nextRel.status, "auditing");
        // Closed failed row without notice_text must NOT appear in detachedCoordinatorIds or be rebound!
        assert.deepEqual(store.detachedCoordinatorIds(), []);
        assert.deepEqual(store.detachedCoordinatorIds(PROJECT), []);
        const counts = store.rebindCoordinator(OLD, NEW, { projectId: PROJECT, worktrees: false });
        assert.equal(counts.releases, 0);
        assert.equal(store.getRelease(relRow.id)?.coordinator_thread_id, OLD);
      }
    });
  }
});

// ── И3: rebindProjectCoordinatorWork, reconcile 60s pass, worktree create, null project, release-audit, CLI role-active (§43.7 п.3) ──

test("PLUG-553 (И3) rebindProjectCoordinatorWork transfers project work including release-audit and null-project helpers, leaves worktrees/other project untouched", async (t) => {
  const { db, store, copies } = makeDb(t);
  let now = AT;
  const OLD = "thr_old_coord";
  const NEW = "thr_new_coord";

  store.setThreadRole(OLD, "orchestrator", "owner");
  store.setThreadRole(NEW, "orchestrator", "owner");
  store.noteThreadSeen(OLD, now, PROJECT, null);
  store.noteThreadSeen(NEW, now, PROJECT, null);

  // Project P rows: active delegation, undelivered done delegation, auditing release + terminal release-audit with reissue-pending,
  // helper with project_id = P, helper with project_id IS NULL, queued task.
  const delAct = store.insert({
    taskKey: "RB-1", coordinatorThreadId: OLD, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  store.setThreadInfo(delAct.id, "thr_w1");
  store.setStatus(delAct.id, "running");
  store.addSetupError(delAct.id, "attach-verified", "auto");

  const delDone = store.insert({
    taskKey: "RB-2", coordinatorThreadId: OLD, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  store.setThreadInfo(delDone.id, "thr_w2");
  db.prepare(`UPDATE delegations SET status = 'done', finished_at = ? WHERE id = ?`).run(now, delDone.id);

  // Completed & notified delegation should stay with OLD.
  const delFinished = store.insert({
    taskKey: "RB-DONE", coordinatorThreadId: OLD, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  db.prepare(`UPDATE delegations SET status = 'done', result_notified_at = ?, merge_status = 'merged', finished_at = ? WHERE id = ?`)
    .run(now, now, delFinished.id);

  // Other project delegation should stay with OLD.
  const delOther = store.insert({
    taskKey: "RB-OTHER", coordinatorThreadId: OLD, projectId: OTHER_PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });

  // Auditing release + terminal release-audit with reissue-pending (ADR-0049 §7).
  const rel = store.insertRelease({
    taskKey: "RB-REL", coordinatorThreadId: OLD, projectId: PROJECT, repoPath: "/tmp/repo",
    branch: "feat/rb-rel", targetAction: "pr", targetBranch: "main",
  });
  const auditRow = store.insertReleaseAuditBinding(
    rel.id,
    {
      taskKey: "RB-REL", projectId: PROJECT, coordinatorThreadId: OLD,
      level: "release-audit", route: "audit-r", preset: "audit-p", provider: "agy",
    },
    { auditPacketPath: "/tmp/p.md", auditHeadSha: "1111111" },
  );
  db.prepare(`UPDATE delegations SET status = 'quota', finished_at = ? WHERE id = ?`).run(now, auditRow.id);
  store.addSetupError(auditRow.id, "reissue-pending", "quota");

  // Helper in project P + helper with project_id IS NULL (belongs to OLD's project P).
  const h1 = store.insertHelperChecked(
    { callerThreadId: OLD, coordinatorThreadId: OLD, projectId: PROJECT, preset: "p1" },
    { perCaller: 5 },
  );
  store.setHelperThread(h1.id, "thr_h1");
  store.setHelperStatus(h1.id, "running");

  const hNull = store.insertHelperChecked(
    { callerThreadId: OLD, coordinatorThreadId: OLD, projectId: null, preset: "p1" },
    { perCaller: 5 },
  );
  store.setHelperThread(hNull.id, "thr_hnull");
  store.setHelperStatus(hNull.id, "running");

  // Queued task in P and another in OTHER_PROJECT.
  store.insertTask({ taskKey: "RB-Q1", projectId: PROJECT, coordinatorThreadId: OLD, route: "simple", level: "simple" }, now);
  store.insertTask({ taskKey: "RB-Q2", projectId: OTHER_PROJECT, coordinatorThreadId: OLD, route: "simple", level: "simple" }, now);

  // Coordinator worktree must NOT be touched.
  const wt = copies.register({ coordinatorThreadId: OLD, projectId: PROJECT, envId: "env_old" }, now);

  const threads = new Map<string, KeepAliveThreadDto & { title?: string }>([
    [OLD, { id: OLD, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "Old Main Coord" }],
    [NEW, { id: NEW, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "New Main Coord" }],
  ]);
  const sends: Array<{ threadId: string; text: string }> = [];
  const cliCalls: string[][] = [];

  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: {
      run: async (args) => {
        cliCalls.push(args);
        if (args[0] === "thread" && args[1] === "show") {
          return ok({ thread: { parentThreadId: OLD, parentNotifications: "stuck" } });
        }
        return ok();
      },
    },
    threads: {
      get: async ({ threadId }) => {
        const dto = threads.get(threadId);
        if (!dto) throw notFoundErr();
        return { ...dto };
      },
      send: async ({ threadId, input }) => {
        sends.push({ threadId, text: input[0]?.text ?? "" });
        return {};
      },
    },
    now: () => now,
  });

  const rpc = threadRoleRpc(store, {
    getThread: async (threadId) => {
      const dto = threads.get(threadId)!;
      return {
        parentThreadId: dto.parentThreadId ?? null,
        projectId: dto.projectId ?? null,
        originPluginId: dto.originPluginId ?? null,
        title: dto.title ?? null,
      };
    },
    afterRoleWrite: rebinder.afterRoleWrite,
  });

  await rpc.setThreadRole({ threadId: OLD, role: "none" });
  await rebinder.waitForBackground();

  // Verify transfers in project P.
  assert.equal(store.get(delAct.id)?.coordinator_thread_id, NEW);
  assert.ok(!store.get(delAct.id)?.setup_errors?.includes("attach-verified"));
  assert.equal(store.get(delDone.id)?.coordinator_thread_id, NEW);
  assert.equal(store.get(auditRow.id)?.coordinator_thread_id, NEW);
  assert.equal(store.getRelease(rel.id)?.coordinator_thread_id, NEW);
  assert.equal(store.helper(h1.id)?.coordinator_thread_id, NEW);
  assert.equal(store.helper(h1.id)?.caller_thread_id, NEW);
  assert.equal(store.helper(hNull.id)?.coordinator_thread_id, NEW);
  assert.equal(store.helper(hNull.id)?.caller_thread_id, NEW);
  assert.equal(store.getTask("RB-Q1")?.coordinator_thread_id, NEW);

  // §47.5 / §47.9 п.11: the other project's delegation and queue task move
  // to N with everything else; finished rows and coordinator_worktrees stay.
  assert.equal(store.get(delFinished.id)?.coordinator_thread_id, OLD);
  assert.equal(store.get(delOther.id)?.coordinator_thread_id, NEW);
  assert.equal(store.getTask("RB-Q2")?.coordinator_thread_id, NEW);
  assert.equal(copies.byId(wt.id)?.coordinator_thread_id, OLD);

  // Helper threads reparented to NEW preserving parentNotifications = "stuck".
  assert.ok(
    cliCalls.some(
      (a) =>
        a[0] === "thread" &&
        a[1] === "update" &&
        a[2] === "thr_h1" &&
        a[4] === NEW &&
        a[6] === "stuck",
    ),
  );
  assert.ok(
    cliCalls.some(
      (a) =>
        a[0] === "thread" &&
        a[1] === "update" &&
        a[2] === "thr_hnull" &&
        a[4] === NEW &&
        a[6] === "stuck",
    ),
  );

  // One summary line to NEW (with title, NOT raw thread id!), 0 to OLD.
  assert.equal(sends.filter((s) => s.threadId === OLD).length, 0);
  const toNew = sends.filter((s) => s.threadId === NEW);
  assert.equal(toNew.length, 1);
  assert.ok(toNew[0]!.text.includes("Old Main Coord"));
  assert.ok(!toNew[0]!.text.includes(OLD));
  assert.ok(toNew[0]!.text.length <= 420);

  // Event coordinator.rebind recorded.
  const [ev] = store.listEvents("coordinator.rebind").map((e) => JSON.parse(e.payload));
  assert.equal(ev.outcome, "rebound");
  assert.equal(ev.projectId, PROJECT);
  assert.equal(ev.project, PROJECT);
  assert.equal(ev.toThreadId, NEW);
  assert.deepEqual(ev.fromThreadIds, [OLD]);
  assert.equal(ev.rebound.delegations, 4); // delAct + delDone + auditRow + delOther
  assert.equal(ev.rebound.releases, 1);
  assert.equal(ev.rebound.helpers, 2);
  assert.equal(ev.rebound.tasks, 2);
  assert.equal(ev.skippedNoProject, 0);
  assert.equal(ev.via, "home-single");
});

test("PLUG-553 (И3) skippedNoProject for unknown-project null helpers/delegations, worktree-create candidate, no-coordinator/ambiguous/deferred, 60s reconcile dedup & pending helpers, parallel serialization, executor switch & role-active", async (t) => {
  const { db, store } = makeDb(t);
  let now = AT;
  const ORPHAN = "thr_orphan";
  const WT_CAND = "thr_wt_create";
  const CAND2 = "thr_cand2";

  // 1. Unknown-project null helper stays behind and counts in skippedNoProject.
  store.setThreadRole(ORPHAN, "none", "owner");
  const delP = store.insert({
    taskKey: "NP-1", coordinatorThreadId: ORPHAN, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  const hUnknown = store.insertHelperChecked(
    { callerThreadId: ORPHAN, coordinatorThreadId: ORPHAN, projectId: null, preset: "p1" },
    { perCaller: 3 },
  );
  // Worktree create candidate: role=orchestrator, source=delegate, originPluginId=orchestrator, NOT in delegations/helpers.
  store.setThreadRole(WT_CAND, "orchestrator", "delegate");
  // Also add non-eligible orchestrator rows (delegation thread, helper thread, child thread) that must be rejected!
  const dummyDel = store.insert({
    taskKey: "D-NO", coordinatorThreadId: WT_CAND, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  store.setThreadInfo(dummyDel.id, "thr_bad_del");
  store.setThreadRole("thr_bad_del", "orchestrator", "owner");
  store.setThreadRole("thr_bad_child", "orchestrator", "owner");

  const threads = new Map<string, KeepAliveThreadDto & { title?: string }>([
    [ORPHAN, { id: ORPHAN, status: "idle", projectId: null, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "Orphan" }],
    [WT_CAND, { id: WT_CAND, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: "orchestrator", title: "Worktree Coord" }],
    ["thr_bad_del", { id: "thr_bad_del", status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null }],
    ["thr_bad_child", { id: "thr_bad_child", status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: WT_CAND, sourceThreadId: null, originPluginId: null }],
  ]);

  let getCalls = 0;
  let transientErr = false;
  let helperShowReadable = false;
  const sends: string[] = [];

  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: {
      run: async (args) => {
        if (args[0] === "thread" && args[1] === "show") {
          return helperShowReadable
            ? ok({ thread: { parentThreadId: ORPHAN, parentNotifications: "auto" } })
            : ok({ thread: {} });
        }
        return ok();
      },
    },
    threads: {
      get: async ({ threadId }) => {
        getCalls++;
        if (transientErr && threadId === WT_CAND) throw new Error("network blip");
        const dto = threads.get(threadId);
        if (!dto) throw notFoundErr();
        return { ...dto };
      },
      send: async ({ threadId }) => { sends.push(threadId); return {}; },
    },
    now: () => now,
  });

  // §47.9 п.11: an orphan without a home project (DTO projectId null,
  // thread_facts empty) — no-coordinator with reason home-unknown, rows stay.
  const homeless = await rebinder.rebindProjectCoordinatorWork({
    projectId: PROJECT,
    trigger: "reconcile",
    threadId: null,
  });
  assert.equal(homeless.outcome, "no-coordinator");
  assert.equal(homeless.reason, "home-unknown");
  assert.equal(store.get(delP.id)?.coordinator_thread_id, ORPHAN);
  assert.equal(store.helper(hUnknown.id)?.coordinator_thread_id, ORPHAN);
  // The rest of the test: the orphan gets a home project, its removal is
  // recorded (`role_removed:`), and WT_CAND holds unfinished work in it.
  threads.set(ORPHAN, { ...threads.get(ORPHAN)!, projectId: PROJECT });
  store.metaSet(`role_removed:${ORPHAN}`, String(now));

  // Transient error -> deferred.
  transientErr = true;
  const defRes = await rebinder.rebindProjectCoordinatorWork({
    projectId: PROJECT,
    trigger: "reconcile",
    threadId: null,
  });
  assert.equal(defRes.outcome, "deferred");
  assert.equal(store.get(delP.id)?.coordinator_thread_id, ORPHAN);

  // Two live candidates -> ambiguous.
  transientErr = false;
  store.setThreadRole(CAND2, "orchestrator", "owner");
  threads.set(CAND2, {
    id: CAND2, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null,
  });
  const ambRes = await rebinder.rebindProjectCoordinatorWork({
    projectId: PROJECT,
    trigger: "reconcile",
    threadId: null,
  });
  assert.equal(ambRes.outcome, "ambiguous");
  assert.equal(store.get(delP.id)?.coordinator_thread_id, ORPHAN);

  // Repeated reconcile with unchanged ambiguous -> deduplicated (no duplicate event).
  const evBefore = store.listEvents("coordinator.rebind").length;
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.equal(store.listEvents("coordinator.rebind").length, evBefore);

  // Remove CAND2 -> only worktree-create candidate WT_CAND remains -> parallel calls serialize & rebound once!
  store.setRoleManual(CAND2, "none", "ui", "owner");
  store.metaSet(`role_removed:${CAND2}`, String(now));
  const [p1, p2] = await Promise.all([
    rebinder.rebindProjectCoordinatorWork({ projectId: PROJECT, trigger: "reconcile", threadId: null }),
    rebinder.rebindProjectCoordinatorWork({ projectId: PROJECT, trigger: "reconcile", threadId: null }),
  ]);
  assert.equal(p1.outcome, "rebound");
  assert.equal(p2.outcome, "rebound");
  assert.equal(p1.toThreadId, WT_CAND);
  // §47.5 п.1: everything moves, the null-project helper included.
  assert.equal(p1.skippedNoProject, 0);
  assert.equal(store.get(delP.id)?.coordinator_thread_id, WT_CAND);
  assert.equal(store.helper(hUnknown.id)?.coordinator_thread_id, WT_CAND);
  assert.equal(sends.filter((id) => id === WT_CAND).length, 1);

  // Empty detachedCoordinatorIds -> reconcile makes 0 threads.get calls!
  // (Clean up hUnknown by giving it terminal status so no orphans remain.)
  store.setHelperTerminal(hUnknown.id, "done");
  getCalls = 0;
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.equal(getCalls, 0);

  // Deferred helper reparent via rebind_helper_pending:* completes on next reconcile pass.
  // §60.6: only a helper is left — the mark says that ORPHAN was a coordinator.
  store.metaSet(`role_before_none:${ORPHAN}`, "orchestrator");
  const h2 = store.insertHelperChecked(
    { callerThreadId: ORPHAN, coordinatorThreadId: ORPHAN, projectId: PROJECT, preset: "p1" },
    { perCaller: 3 },
  );
  store.setHelperThread(h2.id, "thr_h_defer");
  store.setHelperStatus(h2.id, "running");
  helperShowReadable = false;
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.notEqual(store.metaGet(`rebind_helper_pending:${h2.id}`), undefined);
  helperShowReadable = true;
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.equal(store.metaGet(`rebind_helper_pending:${h2.id}`), undefined);

  // No-coordinator -> assign orchestrator via owner CLI -> role-assigned rebind!
  store.setRoleManual(WT_CAND, "none", "ui", "owner");
  store.metaSet(`role_removed:${WT_CAND}`, String(now));
  const delWait = store.insert({
    taskKey: "WAIT-1", coordinatorThreadId: WT_CAND, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  const noRes = await rebinder.rebindProjectCoordinatorWork({
    projectId: PROJECT,
    trigger: "role-removed",
    threadId: WT_CAND,
  });
  assert.equal(noRes.outcome, "no-coordinator");
  assert.equal(store.get(delWait.id)?.coordinator_thread_id, WT_CAND);
  // Deduplication of repeated reconcile no-coordinator events.
  const countNoCoord = store.listEvents("coordinator.rebind").length;
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.equal(store.listEvents("coordinator.rebind").length, countNoCoord);

  // Owner assigns orchestrator via runRoleCli -> triggers immediate role-assigned rebind!
  const FRESH = "thr_fresh_coord";
  threads.set(FRESH, {
    id: FRESH, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null,
  });
  await runRoleCli(["set", FRESH, "orchestrator"], {}, {
    store,
    runRoleSet: async () => { throw new Error("unused"); },
    getThread: async (tid) => threads.get(tid)!,
    afterRoleWrite: rebinder.afterRoleWrite,
  });
  await rebinder.waitForBackground();
  assert.equal(store.get(delWait.id)?.coordinator_thread_id, FRESH);
  const lastRebind = store.listEvents("coordinator.rebind").map((e) => JSON.parse(e.payload)).at(-1);
  assert.equal(lastRebind.trigger, "role-assigned");
  assert.equal(lastRebind.outcome, "rebound");

  // orchestrator -> executor (§25 п.5): rows stay untouched, result still deliverable to same thread!
  const delExecSwitch = store.insert({
    taskKey: "SW-1", coordinatorThreadId: FRESH, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  db.prepare(`UPDATE delegations SET status = 'done', finished_at = ? WHERE id = ?`).run(now, delExecSwitch.id);
  const rpc = threadRoleRpc(store, {
    getThread: async (tid) => ({
      parentThreadId: threads.get(tid)?.parentThreadId ?? null,
      projectId: threads.get(tid)?.projectId ?? null,
    }),
    afterRoleWrite: rebinder.afterRoleWrite,
  });
  await rpc.setThreadRole({ threadId: FRESH, role: "executor" });
  await rebinder.waitForBackground();
  assert.equal(store.isRoleDetached(FRESH), false);
  assert.equal(store.get(delExecSwitch.id)?.coordinator_thread_id, FRESH);

  // CLI runRoleSet `role-active` refusal -> no onRoleRemoved, no role_removed:<T>, no rebind.
  const BUSY = "thr_busy_cli";
  store.setThreadRole(BUSY, "orchestrator", "owner");
  threads.set(BUSY, {
    id: BUSY, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null,
  });
  store.insert({
    taskKey: "BUSY-1", coordinatorThreadId: BUSY, projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });
  let afterCalled = false;
  await assert.rejects(
    () =>
      runRoleSet(
        { threadId: BUSY, role: "none" },
        {
          store,
          threads: {
            get: async ({ threadId }) => threads.get(threadId) as never,
            spawn: async () => { throw new Error("unused"); },
            send: async () => ({}),
            stop: async () => ({}),
            list: async () => [],
            events: { list: async () => [] },
          },
          enqueue: (fn) => fn(),
          afterRoleWrite: () => { afterCalled = true; },
          loadPolicy: async () => ({ policy: null, errors: [], warnings: [], unavailableRoutes: [] }),
          helpers: () => ({ maxActive: 3 }),
          callerFacts: async () => { throw new Error("unused"); },
          presetShow: async () => ({}),
          t: T_RU,
        },
      ),
    (err: unknown) => (err as { code?: string })?.code === "role-active",
  );
  assert.equal(afterCalled, false);
  assert.equal(store.metaGet(`role_removed:${BUSY}`), undefined);
  assert.equal(store.threadRole(BUSY)?.role, "orchestrator");
});

// ── И4: No archive + skill item 15 verbatim (§43.7 п.4) ──

test("PLUG-553 (И4) role removal and rebind never call threads.archive; skills contain item 15 verbatim", async (t) => {
  const archiveCalls: string[] = [];
  const threads = new Map<string, Record<string, unknown>>([
    ["thr_a", { id: "thr_a", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "Coord A" }],
    ["thr_b", { id: "thr_b", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "Coord B" }],
  ]);
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("plug553-i4-"),
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const dto = threads.get(threadId);
          if (!dto) throw notFoundErr();
          return { ...dto } as never;
        },
        archive: async ({ threadId }) => {
          archiveCalls.push(threadId);
          return {} as never;
        },
        send: async () => ({} as never),
        updatePluginMetadata: async () => ({} as never),
      },
    },
  });

  await createPlugin(host.bb, { now: () => AT });
  t.after(() => host.bb.storage.database().close());

  const store = new DelegationStore(host.bb.storage.database());
  store.setThreadRole("thr_a", "orchestrator", "owner");
  store.setThreadRole("thr_b", "orchestrator", "owner");
  store.insert({
    taskKey: "I4-1", coordinatorThreadId: "thr_a", projectId: PROJECT, level: "simple", route: "r1", preset: "p1", provider: "agy",
  });

  await host.harness.callRpc("setThreadRole", { threadId: "thr_a", role: "none" });
  await setImmediate();
  await setImmediate();

  assert.equal(archiveCalls.length, 0);
  assert.equal(store.threadRole("thr_a")?.role, "none");
  assert.equal(store.activeByTaskKey("I4-1")?.coordinator_thread_id, "thr_b");

  // Skills contain item 15 verbatim per §43.5 п.2.
  const enSkill = readFileSync(
    join(import.meta.dirname, "../skills/orchestrator-coordinator/SKILL.md"),
    "utf8",
  );
  const ruSkill = readFileSync(
    join(import.meta.dirname, "../skills/orchestrator-coordinator-ru/SKILL.md"),
    "utf8",
  );
  assert.ok(
    enSkill.includes(
      "15. **Never archive the owner's root chats** — yours or others', demoted ones included; `bb thread archive` is only for hidden child threads of your own delegations and helpers.",
    ),
    "EN skill must contain item 15 verbatim",
  );
  assert.ok(
    ruSkill.includes(
      "15. **Корневые чаты владельца не архивируй** — ни свои, ни чужие, в том числе разжалованные; `bb thread archive` — только для скрытых дочерних тредов своих раздач и помощников.",
    ),
    "RU skill must contain item 15 verbatim",
  );
});

test("PLUG-553 (И1+И3) onRoleRemoved works with keepAlive disabled; reconcile picks up hook/handoff/auto-created/failover coordinators and delivers pending result + reissues release-audit from N", async (t) => {
  // 1. onRoleRemoved puts row asleep even when keepAlive.enabled === false.
  {
    const { store } = makeDb(t);
    store.keepAliveUpsert({
      thread_id: "thr_off",
      role: "orchestrator",
      project_id: PROJECT,
      mode: "warm",
      warm_since: AT - 10_000,
      last_human_turn_at: AT - 5_000,
    }, AT);
    const kaOff = new KeepAliveService({
      store,
      threads: {
        get: async () => { throw new Error("unexpected sdk call"); },
        context: async () => ({}) as never,
        defaultExecutionOptions: async () => null,
        compact: async () => { throw new Error("unexpected compact"); },
        markRead: async () => {},
        send: async () => { throw new Error("unexpected send"); },
        events: { list: async () => [] },
      },
      trackerTaskClosed: () => false,
      keepAliveRaw: () => JSON.stringify({ enabled: false }),
      cacheProfilesRaw: () => "{}",
      t: T_RU,
      now: () => AT,
    });
    kaOff.onRoleRemoved("thr_off", AT);
    assert.equal(store.keepAliveGet("thr_off")?.mode, "asleep");
    assert.equal(store.keepAliveGet("thr_off")?.warm_since, null);
    assert.equal(store.keepAliveGet("thr_off")?.last_human_turn_at, null);
  }

  // 2. Reconcile picks up new coordinator created via hook, bb handoff, auto-spawn (§39.2), or failover (§5.7 п.7.1).
  for (const origin of ["hook", "handoff", "auto-spawn", "failover"] as const) {
    await t.test(`reconcile picks up ${origin} coordinator`, async (t) => {
      const { db, store } = makeDb(t);
      const OLD = `thr_old_${origin}`;
      const NEW = `thr_new_${origin}`;
      store.setThreadRole(OLD, "none", "owner");
      // §47.9 п.11: direct role write without `role_removed:` — the fixture
      // writes the mark with the current time; the new coordinator comes later.
      store.metaSet(`role_removed:${OLD}`, String(AT));
      store.noteThreadSeen(OLD, AT, PROJECT, null);

      const doneDel = store.insert({
        taskKey: `REC-${origin}`,
        coordinatorThreadId: OLD,
        projectId: PROJECT,
        level: "simple",
        route: "r1",
        preset: "p1",
        provider: "agy",
      });
      store.setThreadInfo(doneDel.id, `thr_exec_${origin}`);
      db.prepare(
        `UPDATE delegations SET status = 'done', finished_at = ?, updated_at = ? WHERE id = ?`,
      ).run(AT - 120_000, AT - 120_000, doneDel.id);
      store.addSetupError(doneDel.id, "result-window", String(AT - 120_000));

      // Also seed an auditing release + terminal release-audit with reissue-pending + refusal marker (ADR-0049 §7).
      const pktDir = makeTempDir("plug553-reissue-pkt-");
      const pktPath = join(pktDir, "packet.md");
      writeFileSync(pktPath, "# Release audit packet\n");
      const rel = store.insertRelease({
        taskKey: `AUD-${origin}`,
        coordinatorThreadId: OLD,
        projectId: PROJECT,
        repoPath: "/tmp/repo",
        branch: `feat/${origin}`,
        targetAction: "pr",
        targetBranch: "main",
      });
      const auditDel = store.insertReleaseAuditBinding(
        rel.id,
        {
          taskKey: `AUD-${origin}`,
          projectId: PROJECT,
          coordinatorThreadId: OLD,
          level: "release-audit",
          route: "audit-r1",
          preset: "audit-p1",
          provider: "agy",
        },
        { auditPacketPath: pktPath, auditHeadSha: "1111111" },
      );
      db.prepare(`UPDATE delegations SET status = 'quota', finished_at = ? WHERE id = ?`).run(AT, auditDel.id);
      store.addSetupError(auditDel.id, "reissue-pending", "quota");
      store.addSetupError(auditDel.id, "dispatch-refused:quota", "quota exceeded");

      // New coordinator appears outside afterRoleWrite:
      if (origin === "hook") {
        store.setThreadRole(NEW, "orchestrator", "hook");
      } else if (origin === "handoff") {
        store.setThreadRole(NEW, "orchestrator", "owner");
        store.metaSet(`handoff_role:${NEW}`, JSON.stringify({ source: OLD, role: "orchestrator", via: "attachment", at: AT, listChecked: true }));
      } else if (origin === "auto-spawn") {
        store.setThreadRole(NEW, "orchestrator", "owner");
      } else {
        store.setThreadRole(NEW, "orchestrator", "owner");
        store.metaSet(`handoff_role:${NEW}`, JSON.stringify({ source: OLD, role: "orchestrator", via: "failover", at: AT, listChecked: true }));
      }

      const threads = new Map<string, KeepAliveThreadDto & { title?: string }>([
        [OLD, { id: OLD, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "Old" }],
        [NEW, {
          id: NEW,
          status: "idle",
          projectId: PROJECT,
          visibility: "visible",
          parentThreadId: null,
          sourceThreadId: null,
          originPluginId: origin === "handoff" || origin === "failover"
            ? "handoff"
            : origin === "auto-spawn"
              ? "orchestrator"
              : null,
          title: "New",
        }],
      ]);

      const rebinder = createCoordinatorRebinder({
        store,
        bbCli: { run: async () => ok() },
        threads: {
          get: async ({ threadId }) => {
            const dto = threads.get(threadId);
            if (!dto) throw notFoundErr();
            return { ...dto };
          },
          send: async () => ({}),
        },
        now: () => AT,
      });

      await rebinder.reconcileCoordinatorRebinds("reconcile");
      assert.equal(store.get(doneDel.id)?.coordinator_thread_id, NEW);
      assert.equal(store.getRelease(rel.id)?.coordinator_thread_id, NEW);
      assert.equal(store.get(auditDel.id)?.coordinator_thread_id, NEW);
      const ev = store.listEvents("coordinator.rebind").map((e) => JSON.parse(e.payload)).at(-1);
      assert.equal(ev.trigger, "reconcile");
      assert.equal(ev.outcome, "rebound");
      // §47.8: the first rule that fired — the bb handoff pair for handoff/failover.
      assert.equal(
        ev.via,
        origin === "handoff" || origin === "failover" ? "handoff-pair" : "home-single",
      );

      // After rebind: watchdog delivers pending result to NEW and reissues release-audit from NEW!
      const deliveredTo: string[] = [];
      const reissuedFrom: string[] = [];
      const policy: Policy = {
        version: 1,
        routes: {
          r1: { provider: "agy", preset: "p1", trust: "trusted-cloud" },
          "audit-r1": { provider: "agy", preset: "audit-p1", trust: "trusted-cloud" },
          "audit-r2": { provider: "codex", preset: "audit-p2", trust: "trusted-cloud" },
        },
        levels: {
          simple: { chain: ["r1"] },
          "release-audit": { chain: ["audit-r1", "audit-r2"], autoFallback: true, role: "auditor" },
        },
      };
      const wd = createWatchdog({
        store,
        now: () => AT,
        policy: () => policy,
        loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
        dispatch: async (row) => {
          reissuedFrom.push(row.coordinator_thread_id);
          return { threadId: `thr_reissued_${origin}`, status: "running", setupErrors: [] };
        },
        finalize: async () => ({ status: "running", setupErrors: [] }),
        retrySetup: async () => [],
        enqueue: (fn) => fn(),
        threads: {
          get: async ({ threadId }) => ({ id: threadId, status: "idle", projectId: PROJECT }),
          events: { list: async () => [] },
          queuedMessages: { list: async () => [] },
          send: async ({ threadId }) => { deliveredTo.push(threadId); return {}; },
          stop: async () => ({}),
          output: async () => ({ output: "worker summary" }),
          update: async () => ({}),
        },
        bbCli: {
          run: async (args) => {
            if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
              return ok({
                preset: {
                  id: "audit-p2",
                  name: "audit-p2",
                  providerId: "codex",
                  modelId: "gpt-5",
                  reasoningLevel: "medium",
                  permissionMode: "auto",
                  environmentKind: "project-default",
                },
              });
            }
            return ok();
          },
        },
      });
      await wd.reconcile();
      assert.ok(deliveredTo.includes(NEW), "pending result must be delivered to NEW");
      assert.ok(!deliveredTo.includes(OLD), "OLD must never receive messages");
      assert.deepEqual(reissuedFrom, [NEW], "release-audit must be reissued under NEW");
    });
  }
});

// ── Review regressions (PLUG-553 Заход 9) ──

test("PLUG-553 review regression (1): activeCoordinatorThreadIds and compactionReminders skip detached threads before and after await", async (t) => {
  const { db, store } = makeDb(t);
  const C_DET = "thr_cmp_det";
  const C_A = "thr_cmp_a";
  const C_B = "thr_cmp_b";
  const C_MID = "thr_cmp_mid";
  const C_LIVE = "thr_cmp_live";
  const C_UNREC = "thr_cmp_unrec";

  store.setThreadRole(C_DET, "none", "owner");
  store.setThreadRole(C_A, "orchestrator", "owner");
  store.setThreadRole(C_B, "orchestrator", "owner");
  store.setThreadRole(C_MID, "orchestrator", "owner");
  store.setThreadRole(C_LIVE, "orchestrator", "owner");

  const seedActive = (coordId: string, idx: number) => {
    const row = store.insert({
      taskKey: `CMP-${idx}`,
      coordinatorThreadId: coordId,
      projectId: PROJECT,
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "agy",
    });
    store.setThreadInfo(row.id, `thr_cmp_exec_${idx}`);
    store.addSetupError(row.id, "attach-verified", "1");
    store.metaSet(`compact-seq:${coordId}`, "10");
    return row;
  };

  seedActive(C_DET, 1);
  seedActive(C_A, 2);
  seedActive(C_B, 3);
  seedActive(C_MID, 4);
  seedActive(C_LIVE, 5);
  const unrecRow = seedActive(C_UNREC, 6);

  // activeCoordinatorThreadIds() must exclude role='none' while keeping orchestrator & unrecorded threads.
  const activeIds = store.activeCoordinatorThreadIds();
  assert.ok(!activeIds.includes(C_DET), "detached coordinator must be excluded from activeCoordinatorThreadIds");
  assert.ok(activeIds.includes(C_A));
  assert.ok(activeIds.includes(C_B));
  assert.ok(activeIds.includes(C_MID));
  assert.ok(activeIds.includes(C_LIVE));
  assert.ok(activeIds.includes(C_UNREC));

  // Finish the unrecorded row so compactionReminders tests focus on C_DET, C_A, C_B, C_MID, C_LIVE.
  db.prepare(
    `UPDATE delegations SET status = 'done', finished_at = ?, result_notified_at = ? WHERE id = ?`,
  ).run(AT, AT, unrecRow.id);

  const polledCompaction: string[] = [];
  const sends: string[] = [];
  const policy: Policy = {
    version: 1,
    routes: { r1: { provider: "agy", preset: "p1" } },
    levels: { simple: { chain: ["r1"] } },
  };

  const wd = createWatchdog({
    store,
    now: () => AT,
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
    dispatch: async () => ({ threadId: "thr_unused", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    threads: {
      get: async ({ threadId }) => {
        if (threadId === C_MID) {
          // Role flips to none during await before threads.send.
          store.setThreadRole(C_MID, "none", "owner");
        }
        return {
          id: threadId,
          status: "idle",
          projectId: PROJECT,
          visibility: threadId.startsWith("thr_cmp_exec_") ? "hidden" : "visible",
        };
      },
      events: {
        list: async ({ threadId, types }) => {
          if (types?.includes("thread/compacted")) {
            polledCompaction.push(threadId);
            if (threadId === C_A) {
              // Detach C_B while C_A is awaiting — loop-top check must skip C_B without polling it.
              store.setThreadRole(C_B, "none", "owner");
              return [];
            }
            if (threadId === C_MID || threadId === C_LIVE) {
              return [{ seq: 15, type: "thread/compacted", createdAt: AT }];
            }
          }
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
      send: async ({ threadId }) => {
        sends.push(threadId);
        return {};
      },
      stop: async () => ({}),
      output: async () => ({ output: "" }),
      update: async () => ({}),
    },
    bbCli: { run: async () => ok() },
  });

  await wd.reconcile();

  assert.ok(!polledCompaction.includes(C_DET), "detached thread must not be polled by compactionReminders");
  assert.ok(!polledCompaction.includes(C_B), "thread detached before its loop iteration must not be polled");
  assert.ok(polledCompaction.includes(C_MID), "C_MID was polled before mid-await detach");
  assert.ok(sends.includes(C_LIVE), "non-detached coordinator must still receive compaction reminder");
  assert.ok(!sends.includes(C_DET), "C_DET must not receive compaction reminder");
  assert.ok(!sends.includes(C_B), "C_B must not receive compaction reminder");
  assert.ok(!sends.includes(C_MID), "C_MID detached during await must not receive compaction reminder");
  assert.equal(store.metaGet(`compact-reminded:${C_MID}`), undefined, "C_MID reminder mark must stay unset");
  assert.equal(store.metaGet(`compact-seq:${C_MID}`), "10", "C_MID cursor must stay unchanged when skipped");
  assert.equal(store.metaGet(`compact-reminded:${C_LIVE}`), "15:compacted");
});

test("PLUG-553 review regression (2): server pushToThread skips detached threads on owner RPC actions", async (t) => {
  const sends: Array<{ threadId: string; text: string }> = [];
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("plug553-push-to-thread-"),
    settings: {
      workGraph: "strict",
      language: "ru",
      policy: JSON.stringify({
        version: 1,
        routes: { r1: { provider: "agy", preset: "p1" } },
        levels: { simple: { chain: ["r1"] } },
      }),
    },
    sdk: {
      threads: {
        get: async ({ threadId }) => ({
          id: threadId,
          projectId: PROJECT,
          visibility: "visible",
          parentThreadId: null,
          sourceThreadId: null,
          originPluginId: null,
          status: "idle",
        }) as never,
        send: async ({ threadId, input }) => {
          const text = input
            ?.map((item) => ("text" in item ? item.text : ""))
            .join("\n") ?? "";
          sends.push({ threadId, text });
          return {} as never;
        },
      },
    },
  });
  await createPlugin(host.bb, {
    now: () => AT,
    bbCli: { run: async () => ok() },
  });
  t.after(() => host.bb.storage.database().close());

  const store = new DelegationStore(host.bb.storage.database());
  const DET = "thr_rpc_det";
  const LIVE = "thr_rpc_live";
  store.setThreadRole(DET, "none", "owner");
  store.setThreadRole(LIVE, "orchestrator", "owner");

  store.insertTask({
    taskKey: "PUSH-DET",
    projectId: PROJECT,
    coordinatorThreadId: DET,
    route: "feature",
    level: "simple",
    confirmationMode: "manual",
  });
  store.insertTask({
    taskKey: "PUSH-LIVE",
    projectId: PROJECT,
    coordinatorThreadId: LIVE,
    route: "feature",
    level: "simple",
    confirmationMode: "manual",
  });

  const prevThreadEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const modeRes = await host.harness.callRpc("setTaskConfirmationMode", {
      taskKey: "PUSH-DET",
      mode: "auto",
    });
    assert.deepEqual(modeRes, { ok: true });
    assert.equal(store.getTask("PUSH-DET")?.confirmation_mode, "auto");

    const deferRes = (await host.harness.callRpc("ownerDefer", {
      taskKey: "PUSH-DET",
      reason: "deferred by owner",
    })) as { ok: boolean };
    assert.equal(deferRes.ok, true);
    assert.equal(store.getTask("PUSH-DET")?.status, "deferred");

    const liveRes = await host.harness.callRpc("setTaskConfirmationMode", {
      taskKey: "PUSH-LIVE",
      mode: "auto",
    });
    assert.deepEqual(liveRes, { ok: true });
  } finally {
    if (prevThreadEnv !== undefined) process.env.BB_THREAD_ID = prevThreadEnv;
  }

  await setImmediate();
  await setImmediate();

  assert.equal(
    sends.filter((s) => s.threadId === DET).length,
    0,
    "pushToThread must never send to a detached thread",
  );
  assert.equal(
    sends.filter((s) => s.threadId === LIVE).length,
    1,
    "pushToThread must still send to a non-detached thread",
  );
});

test("PLUG-553 review regression (3): coordinatorPass re-checks isRoleDetached before nudge send and before parent escalation", async (t) => {
  const { db, store } = makeDb(t);
  const C_NUDGE = "thr_cp_nudge";
  const C_ESC_PARENT = "thr_cp_esc_parent";
  const P_DET = "thr_cp_parent_det";
  const C_ESC_SELF = "thr_cp_esc_self";
  const C_CONTROL = "thr_cp_control";

  store.setThreadRole(C_NUDGE, "orchestrator", "owner");
  store.setThreadRole(C_ESC_PARENT, "orchestrator", "owner");
  store.setThreadRole(P_DET, "none", "owner");
  store.setThreadRole(C_ESC_SELF, "orchestrator", "owner");
  store.setThreadRole(C_CONTROL, "orchestrator", "owner");

  store.metaSet("coordinator_watchdog_installed_at", String(AT - 60_000));
  store.metaSet("coordinator_watchdog_enabled_last", "true");

  const seedPendingDone = (coordId: string, key: string) => {
    const row = store.insert({
      taskKey: key,
      coordinatorThreadId: coordId,
      projectId: PROJECT,
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "agy",
    });
    db.prepare(
      `UPDATE delegations
       SET status = 'done', finished_at = ?, updated_at = ?,
           result_notified_at = ?, result_commits = 1,
           result_sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
       WHERE id = ?`,
    ).run(AT - 10_000, AT - 10_000, AT - 10_000, row.id);
    return row;
  };

  seedPendingDone(C_NUDGE, "CP-1");
  seedPendingDone(C_ESC_PARENT, "CP-2");
  seedPendingDone(C_ESC_SELF, "CP-3");
  seedPendingDone(C_CONTROL, "CP-4");

  store.coordinatorWatchdogEnsure(C_NUDGE);
  store.coordinatorWatchdogPatch(C_NUDGE, {
    last_activity_at: AT - 20 * 60_000,
    idle_since: AT - 20 * 60_000,
    nudge_count: 0,
  });

  store.coordinatorWatchdogEnsure(C_ESC_PARENT);
  store.coordinatorWatchdogPatch(C_ESC_PARENT, {
    last_activity_at: AT - 10 * 60_000,
    idle_since: AT - 120 * 60_000,
    nudge_count: 2,
  });

  store.coordinatorWatchdogEnsure(C_ESC_SELF);
  store.coordinatorWatchdogPatch(C_ESC_SELF, {
    last_activity_at: AT - 10 * 60_000,
    idle_since: AT - 120 * 60_000,
    nudge_count: 2,
  });

  store.coordinatorWatchdogEnsure(C_CONTROL);
  store.coordinatorWatchdogPatch(C_CONTROL, {
    last_activity_at: AT - 20 * 60_000,
    idle_since: AT - 20 * 60_000,
    nudge_count: 0,
  });

  const policy: Policy = {
    version: 1,
    routes: { r1: { provider: "agy", preset: "p1" } },
    levels: { simple: { chain: ["r1"] } },
    timing: {
      coordinatorWatchdogEnabled: true,
      coordinatorIdleMinutes: 10,
      coordinatorMaxNudges: 2,
      coordinatorMaxThreadAgeHours: 24,
    },
  };

  let armMidAwaitDetach = false;
  const sends: string[] = [];
  const pushCalls: string[][] = [];

  const wd = createWatchdog({
    store,
    now: () => AT,
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
    dispatch: async () => ({ threadId: "thr_unused", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    threads: {
      get: async ({ threadId }) => {
        if (armMidAwaitDetach && (threadId === C_NUDGE || threadId === C_ESC_SELF)) {
          // Role changes to none while coordinatorPass is awaiting threads.get.
          store.setThreadRole(threadId, "none", "owner");
        }
        return {
          id: threadId,
          status: "idle",
          projectId: PROJECT,
          visibility: "visible",
          parentThreadId: threadId === C_ESC_PARENT ? P_DET : null,
        };
      },
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      send: async ({ threadId }) => {
        sends.push(threadId);
        return {};
      },
      stop: async () => ({}),
      output: async () => ({ output: "" }),
      update: async () => ({}),
    },
    bbCli: {
      run: async (args) => {
        if (args[0] === "push-notifications") pushCalls.push(args);
        return ok();
      },
    },
  });

  // Warm up tracker cache via reconcileUpstream() (does not run coordinatorPass).
  await wd.reconcileUpstream();

  armMidAwaitDetach = true;
  await wd.checkTimers();

  assert.ok(sends.includes(C_CONTROL), "control coordinator must still receive nudge");
  assert.ok(!sends.includes(C_NUDGE), "C_NUDGE detached during await must not receive nudge");
  assert.ok(!sends.includes(P_DET), "detached parentThreadId must not receive escalation alert");
  assert.ok(!sends.includes(C_ESC_SELF), "C_ESC_SELF detached during await must not be nudged/escalated");
  assert.equal(pushCalls.length, 0, "C_ESC_SELF detached during await must not trigger push escalation");
  assert.equal(store.coordinatorWatchdogGet(C_NUDGE)?.nudge_count, 0);
  assert.equal(store.coordinatorWatchdogGet(C_ESC_PARENT)?.escalated_at, null);
  assert.equal(store.coordinatorWatchdogGet(C_ESC_SELF)?.escalated_at, null);
  assert.equal(store.coordinatorWatchdogGet(C_CONTROL)?.nudge_count, 1);
});

test("PLUG-553 review regression (5): chained helper rebind C1->C2->C3 preserves original fromThreadId for deferred reparent", async (t) => {
  const { store } = makeDb(t);
  const C1 = "thr_chain_c1";
  const C2 = "thr_chain_c2";
  const C3 = "thr_chain_c3";
  const HELPER_THR = "thr_chain_helper";

  store.setThreadRole(C1, "none", "owner");
  // §47.9 п.11: a direct role write without `role_removed:` — the fixture
  // writes the mark itself so the В2 day window applies.
  store.metaSet(`role_removed:${C1}`, String(AT));
  // §60.6: only a helper is left — the mark says that C1 was a coordinator.
  store.metaSet(`role_before_none:${C1}`, "orchestrator");
  store.setThreadRole(C2, "orchestrator", "owner");
  store.noteThreadSeen(C1, AT, PROJECT, null);
  store.noteThreadSeen(C2, AT, PROJECT, null);
  store.noteThreadSeen(C3, AT, PROJECT, null);

  const h = store.insertHelperChecked(
    {
      callerThreadId: C1,
      coordinatorThreadId: C1,
      projectId: PROJECT,
      preset: "p1",
    },
    { perCaller: 5 },
  );
  store.setHelperThread(h.id, HELPER_THR);
  store.setHelperStatus(h.id, "running");

  let bbParent = C1;
  let failUpdate = true;
  const updateCalls: string[][] = [];

  const threads = new Map<string, KeepAliveThreadDto & { title?: string }>([
    [C1, { id: C1, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "C1" }],
    [C2, { id: C2, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "C2" }],
    [C3, { id: C3, status: "idle", projectId: PROJECT, visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, title: "C3" }],
  ]);

  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: {
      run: async (args) => {
        if (args[0] === "thread" && args[1] === "show" && args[2] === HELPER_THR) {
          return ok({
            thread: {
              id: HELPER_THR,
              parentThreadId: bbParent,
              parentNotifications: "auto",
            },
          });
        }
        if (args[0] === "thread" && args[1] === "update" && args[2] === HELPER_THR) {
          updateCalls.push(args);
          if (failUpdate) {
            return { exitCode: 1, stdout: "", stderr: "transient error" };
          }
          const idx = args.indexOf("--parent-thread");
          if (idx >= 0 && args[idx + 1]) bbParent = args[idx + 1]!;
          return ok();
        }
        return ok();
      },
    },
    threads: {
      get: async ({ threadId }) => {
        const dto = threads.get(threadId);
        if (!dto) throw notFoundErr();
        return { ...dto };
      },
      send: async () => ({}),
    },
    now: () => AT,
  });

  // Step 1: C1 -> C2 while bb thread update fails transiently.
  const r1 = await rebinder.rebindProjectCoordinatorWork({
    projectId: PROJECT,
    trigger: "role-removed",
    threadId: C1,
  });
  assert.equal(r1.outcome, "rebound");
  assert.equal(r1.toThreadId, C2);
  assert.equal(store.helper(h.id)?.caller_thread_id, C2);
  assert.equal(bbParent, C1, "BB parent must remain C1 after failed update");
  const mark1 = JSON.parse(store.metaGet(`rebind_helper_pending:${h.id}`)!);
  assert.equal(mark1.fromThreadId, C1);
  assert.equal(mark1.toThreadId, C2);

  // Step 2: C2 -> C3 before reparent succeeded — pending mark must keep fromThreadId=C1.
  store.setThreadRole(C2, "none", "owner");
  store.metaSet(`role_removed:${C2}`, String(AT));
  store.metaSet(`role_before_none:${C2}`, "orchestrator");
  store.setThreadRole(C3, "orchestrator", "owner");
  const r2 = await rebinder.rebindProjectCoordinatorWork({
    projectId: PROJECT,
    trigger: "role-removed",
    threadId: C2,
  });
  assert.equal(r2.outcome, "rebound");
  assert.equal(r2.toThreadId, C3);
  assert.equal(store.helper(h.id)?.caller_thread_id, C3);
  assert.equal(bbParent, C1);
  const mark2 = JSON.parse(store.metaGet(`rebind_helper_pending:${h.id}`)!);
  assert.equal(mark2.fromThreadId, C1, "chained rebind must preserve original fromThreadId (C1)");
  assert.equal(mark2.toThreadId, C3);

  // Step 3: Next reconcile recovers and reparents helper directly from C1 to C3.
  failUpdate = false;
  await rebinder.reconcileCoordinatorRebinds("reconcile");
  assert.equal(bbParent, C3, "deferred reparent must succeed from C1 to C3");
  assert.equal(store.metaGet(`rebind_helper_pending:${h.id}`), undefined, "pending mark must clear after reparent");
  assert.ok(
    updateCalls.some(
      (a) =>
        a[0] === "thread" &&
        a[1] === "update" &&
        a[2] === HELPER_THR &&
        a.includes("--parent-thread") &&
        a.includes(C3),
    ),
  );
});

test("PLUG-553 review regression (6): release selfReload (PR merged & push published) re-reads coordinator before claimReleaseNotify and createSelfReloadAutomation", async (t) => {
  const makeSelfReloadRepo = () => {
    const base = makeTempDir("plug553-sr-");
    const remote = join(base, "remote.git");
    const seed = join(base, "seed");
    const repo = join(base, "wt");
    const g = (cwd: string, args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "--bare", "-b", "main", remote]);
    execFileSync("git", ["init", "-b", "main", seed]);
    g(seed, ["config", "user.name", "Agent"]);
    g(seed, ["config", "user.email", "agent@x.io"]);
    writeFileSync(join(seed, "base.txt"), "base\n");
    g(seed, ["add", "."]);
    g(seed, ["commit", "-m", "chore: base"]);
    g(seed, ["remote", "add", "origin", remote]);
    g(seed, ["push", "-u", "origin", "main"]);

    execFileSync("git", ["clone", remote, repo]);
    g(repo, ["config", "user.name", "Agent"]);
    g(repo, ["config", "user.email", "agent@x.io"]);
    mkdirSync(join(repo, "plugins", "bb-plugin-orchestrator", "src"), {
      recursive: true,
    });
    writeFileSync(
      join(repo, "plugins", "bb-plugin-orchestrator", "src", "x.ts"),
      "export const v = 1;\n",
    );
    g(repo, ["add", "."]);
    g(repo, ["commit", "-m", "feat: orchestrator update"]);
    g(repo, ["push", "origin", "main"]);
    const sha = g(repo, ["rev-parse", "HEAD"]);
    return { repo, seed, sha };
  };

  for (const kind of ["pr-merged", "push-published"] as const) {
    for (const mode of ["detached", "rebound"] as const) {
      await t.test(`${kind} / ${mode}`, async (t) => {
        const { repo, seed, sha } = makeSelfReloadRepo();
        const { db, store } = makeDb(t);
        const OLD = "thr_sr_old";
        const NEW = "thr_sr_new";
        store.setThreadRole(OLD, "orchestrator", "owner");
        store.setThreadRole(NEW, "orchestrator", "owner");
        store.noteThreadSeen(OLD, AT, PROJECT, null);
        store.noteThreadSeen(NEW, AT, PROJECT, null);

        const rel = store.insertRelease({
          taskKey: "SR-1",
          projectId: PROJECT,
          settingsProjectId: PROJECT,
          coordinatorThreadId: OLD,
          repoPath: repo,
          branch: "feat/sr",
          targetAction: kind === "pr-merged" ? "pr" : "push",
          targetBranch: "main",
        });
        if (kind === "pr-merged") {
          store.updateRelease(rel.id, {
            status: "published",
            headSha: sha,
            publishedSha: sha,
            prUrl: "https://github.com/org/repo/pull/77",
          });
          db.prepare(
            `UPDATE releases SET pr_state = 'merging', pr_merge_sha = ?, notice_kind = NULL, notice_text = NULL, notified_at = ? WHERE id = ?`,
          ).run(sha, AT, rel.id);
        } else {
          store.updateRelease(rel.id, {
            status: "published",
            headSha: sha,
            publishedSha: sha,
          });
          db.prepare(
            `UPDATE releases SET notice_kind = NULL, notice_text = NULL, notified_at = NULL WHERE id = ?`,
          ).run(rel.id);
        }

        const releaseText = JSON.stringify({
          commitIdentity: "Agent <agent@x.io>",
          defaults: {
            target: { action: kind === "pr-merged" ? "pr" : "push", branch: "main" },
            checks: [],
          },
          projects: {
            [PROJECT]: {
              postPublish: {
                checkout: seed,
                branch: "main",
                reloadPlugins: true,
              },
            },
          },
        });
        const policyText = JSON.stringify({
          version: 1,
          publicProjects: [PROJECT],
          levels: { simple: { chain: ["r1"] } },
          routes: { r1: { preset: "p1", provider: "agy" } },
        });

        const autoCalls: string[][] = [];
        let roleChanged = false;
        const bbCli = {
          run: async (args: string[]) => {
            const key = args.join(" ");
            if (key.startsWith("plugin list")) {
              // Mutate coordinator role/binding mid-postPublish (after `fresh` was loaded).
              if (!roleChanged) {
                roleChanged = true;
                store.setThreadRole(OLD, "none", "owner");
                if (mode === "rebound") {
                  db.prepare(
                    `UPDATE releases SET coordinator_thread_id = ? WHERE id = ?`,
                  ).run(NEW, rel.id);
                }
              }
              return ok([
                {
                  id: "orchestrator",
                  rootDir: join(seed, "plugins", "bb-plugin-orchestrator"),
                },
              ]);
            }
            if (key.startsWith("provider list")) return ok([]);
            if (key.startsWith("automation create")) {
              autoCalls.push(args);
              return ok();
            }
            if (key.startsWith("project list")) {
              return ok([
                {
                  id: PROJECT,
                  sources: [{ type: "local_path", path: repo, isDefault: true }],
                },
              ]);
            }
            return ok();
          },
        };

        const cmd = {
          run: async (bin: string, args: string[]) => {
            try {
              const stdout = execFileSync(bin, args, {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              });
              return { exitCode: 0, stdout, stderr: "" };
            } catch (e) {
              const err = e as {
                status?: number;
                stdout?: string;
                stderr?: string;
              };
              return {
                exitCode: err.status ?? 1,
                stdout: String(err.stdout ?? ""),
                stderr: String(err.stderr ?? ""),
              };
            }
          },
        };

        const releaseDeps: ReleaseDeps = {
          store,
          bbCli,
          cmd,
          threads: {
            get: async ({ threadId }) => ({
              id: threadId,
              status: "idle",
              projectId: threadId === NEW ? PROJECT : OTHER_PROJECT,
              parentThreadId: null,
            }),
            events: { list: async () => [] },
            send: async () => ({}),
            output: async () => ({ output: "" }),
          },
          probes: {
            delegationByThreadId: (id: string) => store.byThreadId(id),
            hasFreshDispatching: () => false,
            roleByThreadId: (id: string) => store.threadRole(id)?.role,
          },
          packetDir: () => makeTempDir("plug553-pkt-"),
          enqueue: (fn) => fn(),
          stepsDeps: {
            store,
            bbCli,
            policy: () => parsePolicy(policyText).policy,
            primaryHostId: async () => "host_test",
            threads: {
              spawn: async () => ({ id: "thr_unused" }),
              list: async () => [],
              update: async () => ({}),
              stop: async () => ({}),
            },
          },
          loadPolicy: async () => parsePolicy(policyText),
          loadReleaseConfig: () => parseReleaseConfig(releaseText),
          hooksDir: () => makeTempDir("plug553-hooks-"),
          now: () => AT + 5000,
          t: T_RU,
        };

        // Такт 1 (§48.3): postPublish ставит метку selfreload_pending; такт 2 создаёт автоматизацию.
        await pumpReleases(releaseDeps);
        await pumpReleases(releaseDeps);

        assert.equal(roleChanged, true, "postPublish plugin list hook must have run");
        const after = store.getRelease(rel.id)!;
        assert.equal(
          store.metaGet(`release-pp:${rel.id}`),
          undefined,
          "ppMarker must be deleted after selfReload handling",
        );
        if (kind === "pr-merged") {
          assert.equal(after.pr_state, "merged");
        }
        assert.equal(autoCalls.length, 1, "both detached and rebound trigger §48.3 self-reload automation");
        const args = autoCalls[0]!;
        const script = args[args.indexOf("--script") + 1]!;
        assert.match(script, /bb plugin reload orchestrator/);
        assert.doesNotMatch(script, /COORD=|TEXT=/);
        assert.equal(args[args.indexOf("--project") + 1], PROJECT);
        assert.equal(after.notice_kind, "self-reload-pending");
        const marker = JSON.parse(store.metaGet(`selfreload_pending:${rel.id}`)!);
        assert.equal(marker.targetKind, kind === "pr-merged" ? "pr" : "published");
        assert.ok(
          after.notice_text != null && after.notice_text.length > 0,
          "notice_text must stay untouched for post-reload delivery",
        );
        assert.equal(
          after.notified_at,
          null,
          "notified_at must stay null until post-reload delivery",
        );

        const run = JSON.parse(store.metaGet(SELF_RELOAD_RUN_KEY)!) as { runId: string };
        const claim = handleSelfReloadClaim(releaseDeps, run.runId);
        assert.equal(claim.status, "claimed");
        if (mode === "detached") {
          assert.deepEqual(
            claim.coordinators,
            [],
            "claim must NOT include detached OLD coordinator",
          );
        } else {
          assert.deepEqual(
            claim.coordinators,
            [NEW],
            "claim must target rebound NEW coordinator, not stale OLD",
          );
        }
      });
    }
  }
});

test("PLUG-553 review regression (7): watchdog reconcileDispatching skips deps.dispatch for detached coordinator (queued & reissue) and delegate refuseDispatch skips bb thread tell for detached coordinator", async (t) => {
  // Part A & B: watchdog reconcileDispatching (queued pre-spawn + reissue_of)
  for (const scenario of ["queued", "reissue"] as const) {
    for (const mode of ["detached-before", "detached-mid-await", "rebound-before"] as const) {
      await t.test(`reconcileDispatching ${scenario} / ${mode}`, async (t) => {
        const { db, store } = makeDb(t);
        const OLD = "thr_wd_disp_old";
        const NEW = "thr_wd_disp_new";
        store.setThreadRole(OLD, mode === "detached-before" ? "none" : "orchestrator", "owner");
        store.setThreadRole(NEW, "orchestrator", "owner");

        let reissueOf: number | undefined;
        if (scenario === "reissue") {
          const prev = store.insert({
            taskKey: "WD-DISP-1",
            coordinatorThreadId: OLD,
            projectId: PROJECT,
            level: "simple",
            route: "r1",
            preset: "p1",
            provider: "agy",
          });
          store.setThreadInfo(prev.id, "thr_prev_exec");
          store.setStatus(prev.id, "quota");
          reissueOf = prev.id;
        }

        const row = store.insert({
          taskKey: "WD-DISP-1",
          coordinatorThreadId: OLD,
          projectId: PROJECT,
          level: "simple",
          route: "r2",
          preset: "p2",
          provider: "codex",
        });
        if (reissueOf != null) {
          db.prepare(`UPDATE delegations SET reissue_of = ? WHERE id = ?`).run(
            reissueOf,
            row.id,
          );
        }
        if (scenario === "queued") {
          store.setQueuedAt(row.id, AT - 5_000);
        } else {
          // Past postDispatchGraceMinutes so reconcileDispatching enters lost-dispatch branch.
          db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
            AT - 10 * 60_000,
            row.id,
          );
        }
        if (mode === "rebound-before") {
          store.setThreadRole(OLD, "none", "owner");
          db.prepare(
            `UPDATE delegations SET coordinator_thread_id = ? WHERE id = ?`,
          ).run(NEW, row.id);
        }

        const dispatched: string[] = [];
        const policy: Policy = {
          version: 1,
          routes: {
            r1: { provider: "agy", preset: "p1" },
            r2: { provider: "codex", preset: "p2" },
          },
          levels: { simple: { chain: ["r1", "r2"], autoFallback: true } },
        };

        const wd = createWatchdog({
          store,
          now: () => AT,
          policy: () => policy,
          loadPolicy: async () => {
            // PLUG-601 removed the pre-dispatch `threads.get` lookup; detach
            // during the policy await that runs inside `reconcileDispatching`.
            if (mode === "detached-mid-await") {
              store.setThreadRole(OLD, "none", "owner");
            }
            return {
              policy,
              errors: [],
              warnings: [],
              unavailableRoutes: [],
            };
          },
          dispatch: async (d) => {
            dispatched.push(d.coordinator_thread_id);
            return { threadId: "thr_spawned", status: "running", setupErrors: [] };
          },
          finalize: async () => ({ status: "running", setupErrors: [] }),
          retrySetup: async () => [],
          enqueue: (fn) => fn(),
          threads: {
            get: async ({ threadId }) => ({
              id: threadId,
              status: "idle",
              projectId: PROJECT,
              visibility: "visible",
            }),
            list: async () => [],
            events: { list: async () => [] },
            queuedMessages: { list: async () => [] },
            send: async () => ({}),
            stop: async () => ({}),
            output: async () => ({ output: "" }),
            update: async () => ({}),
          },
          bbCli: {
            run: async (args) => {
              if (args[0] === "thread" && args[1] === "list") return ok([]);
              if (args[0] === "tasks" && args[1] === "threads") return ok([]);
              return ok();
            },
          },
        });

        await wd.reconcile();

        if (mode === "rebound-before") {
          assert.deepEqual(
            dispatched,
            [NEW],
            "rebound delegation must dispatch with NEW coordinator_thread_id",
          );
        } else {
          assert.deepEqual(
            dispatched,
            [],
            `detached coordinator (${mode}) must skip deps.dispatch in reconcileDispatching (${scenario})`,
          );
        }
      });
    }
  }

  // Part C: delegate.ts refuseDispatch -> bb thread tell guard
  for (const mode of ["detached", "live"] as const) {
    await t.test(`delegate refuseDispatch bb thread tell / ${mode}`, async (t) => {
      const { store } = makeDb(t);
      const COORD = `thr_del_refuse_${mode}`;
      store.setThreadRole(COORD, mode === "detached" ? "none" : "orchestrator", "owner");

      const policyText = JSON.stringify({
        version: 1,
        publicProjects: [PROJECT],
        levels: {
          research: { role: "researcher", chain: ["busy-route"] },
        },
        routes: {
          "busy-route": {
            preset: "p-busy",
            provider: "prov-x",
            maxActive: 1,
            routeBusyWaitSeconds: 60,
          },
        },
      });
      const parsed = parsePolicy(policyText);

      // Occupy the single slot on busy-route.
      const blocker = store.insert({
        taskKey: "BUSY-BLOCK",
        coordinatorThreadId: "thr_other_coord",
        projectId: PROJECT,
        level: "research",
        route: "busy-route",
        preset: "p-busy",
        provider: "prov-x",
      });
      store.setThreadInfo(blocker.id, "thr_busy_exec");
      store.setStatus(blocker.id, "running");

      // Insert queued row whose wait already expired -> triggers RouteBusyExpired -> refuseDispatch.
      const queued = store.insert({
        taskKey: "BUSY-EXPIRED",
        coordinatorThreadId: COORD,
        projectId: PROJECT,
        level: "research",
        route: "busy-route",
        preset: "p-busy",
        provider: "prov-x",
      });
      store.setQueuedAt(queued.id, AT - 120_000);

      const tellCalls: string[][] = [];
      await assert.rejects(
        () =>
          dispatchToRoute(
            store.get(queued.id)!,
            { onDispatchFailure: "fail" },
            {
              store,
              now: () => AT,
              policy: () => parsed.policy,
              primaryHostId: async () => "host_test",
              t: T_RU,
              bbCli: {
                run: async (args) => {
                  if (args[0] === "thread" && args[1] === "tell") {
                    tellCalls.push(args);
                  }
                  if (args[0] === "tasks" && args[1] === "preset" && args[2] === "show") {
                    return ok({
                      preset: {
                        providerId: "prov-x",
                        modelId: "m1",
                        reasoningLevel: "medium",
                        serviceTier: null,
                        permissionMode: "auto",
                        environmentKind: "project-default",
                        baseBranch: null,
                        machineId: null,
                        instructions: "",
                      },
                    });
                  }
                  if (args[0] === "tasks" && args[1] === "show") {
                    return ok({
                      task: {
                        id: "task-1",
                        key: "BUSY-EXPIRED",
                        title: "t",
                        description: "d",
                        status: "todo",
                      },
                      project: { name: "p", linkedBbProjectId: PROJECT },
                      subtasks: [],
                      attachments: [],
                      comments: [],
                    });
                  }
                  return ok();
                },
              },
              threads: {
                spawn: async () => ({ id: "thr_unused" }),
                list: async () => [],
                update: async () => ({}),
                stop: async () => ({}),
              },
            },
          ),
        (err: unknown) => (err as { code?: string }).code === "route-busy-timeout",
      );

      assert.equal(store.get(queued.id)?.status, "failed");
      if (mode === "detached") {
        assert.equal(
          tellCalls.length,
          0,
          "detached coordinator must not receive bb thread tell on refuseDispatch",
        );
      } else {
        assert.equal(
          tellCalls.length,
          1,
          "live coordinator must receive bb thread tell on refuseDispatch",
        );
        assert.equal(tellCalls[0]?.[2], COORD);
      }
    });
  }
});

test("PLUG-553 review regression (8): helper notifyOnce re-reads store.helper(r.id) so rebound caller receives notice and detached caller is skipped", async (t) => {
  for (const mode of ["rebound-mid-finish", "detached-mid-finish"] as const) {
    await t.test(mode, async (t) => {
      const { db, store } = makeDb(t);
      const OLD = "thr_hlp_old";
      const NEW = "thr_hlp_new";
      const HELPER_THR = `thr_hlp_child_${mode}`;
      store.setThreadRole(OLD, "orchestrator", "owner");
      store.setThreadRole(NEW, "orchestrator", "owner");

      const h = store.insertHelperChecked(
        {
          callerThreadId: OLD,
          coordinatorThreadId: OLD,
          projectId: PROJECT,
          preset: "p1",
        },
        { perCaller: 5 },
      );
      store.setHelperThread(h.id, HELPER_THR);
      store.setHelperStatus(h.id, "running");

      const sends: Array<{ threadId: string; text: string }> = [];
      const helperWd = createHelperWatchdog({
        store,
        threads: {
          get: async ({ threadId }) => ({ id: threadId, status: "failed", projectId: PROJECT }),
          list: async () => [],
          spawn: async () => ({ id: "thr_unused" }),
          send: async () => ({}),
          events: { list: async () => [] },
          stop: async () => {
            // Mutate role / caller_thread_id while finish() awaits threads.stop before notifyOnce().
            store.setThreadRole(OLD, "none", "owner");
            if (mode === "rebound-mid-finish") {
              db.prepare(
                `UPDATE helpers SET caller_thread_id = ?, coordinator_thread_id = ? WHERE id = ?`,
              ).run(NEW, NEW, h.id);
            }
            return {};
          },
        },
        enqueue: (fn) => fn(),
        loadPolicy: async () => ({ policy: null, errors: [], warnings: [], unavailableRoutes: [] }),
        helpers: () => ({ maxActive: 5 }),
        callerFacts: async () => { throw new Error("unused"); },
        presetShow: async () => ({}),
        callerSend: async (threadId, text) => {
          sends.push({ threadId, text });
        },
        now: () => AT,
        t: T_RU,
      });

      await helperWd.onThreadFailed({ id: HELPER_THR }, { message: "boom" });

      if (mode === "rebound-mid-finish") {
        assert.equal(sends.length, 1, "rebound NEW caller must receive helper failure notice");
        assert.equal(sends[0]?.threadId, NEW);
        assert.ok(
          store.helper(h.id)?.notified_at != null,
          "notified_at must be set after delivering to rebound caller",
        );
      } else {
        assert.equal(sends.length, 0, "detached caller must not receive helper notice");
        assert.equal(
          store.helper(h.id)?.notified_at,
          null,
          "notified_at must remain null when caller is detached",
        );
      }
    });
  }
});

// ── PLUG-557 (§46.3 п.3 & п.4): confirmed thread absence in coordinator rebind ──

test("PLUG-557 (§46.3 п.3/4): deleted candidate without thread_facts.project_id -> rebound for thread_not_found and legacy not_found; network/plugin_not_found/500 -> deferred", async (t) => {
  for (const goneCode of ["thread_not_found", "not_found"] as const) {
    await t.test(`deleted candidate (${goneCode}) without thread_facts.project_id -> rebound`, async (t) => {
      const { store } = makeDb(t);
      const ORPHAN = "thr_orphan_557";
      const DELETED_CAND = "thr_deleted_cand_557";
      const LIVE_COORD = "thr_live_coord_557";

      store.setThreadRole(ORPHAN, "none", "owner");
      const del = store.insert({
        taskKey: "PLUG-557-A",
        coordinatorThreadId: ORPHAN,
        projectId: PROJECT,
        level: "simple",
        route: "r1",
        preset: "p1",
        provider: "agy",
      });

      // Candidate 1: deleted thread with role=orchestrator and NO thread_facts.project_id!
      store.setThreadRole(DELETED_CAND, "orchestrator", "owner");
      assert.equal(store.threadFacts(DELETED_CAND)?.projectId ?? null, null);
      // Candidate 2: the single live visible root orchestrator of PROJECT.
      store.setThreadRole(LIVE_COORD, "orchestrator", "owner");
      // §47.9 п.11: the live candidate meets the В2 condition — a delegation
      // in the orphan's work project within the last 7 days.
      store.insert({
        taskKey: "PLUG-557-OWN",
        coordinatorThreadId: LIVE_COORD,
        projectId: PROJECT,
        level: "simple",
        route: "r1",
        preset: "p1",
        provider: "agy",
      });

      const sends: string[] = [];
      const warnings: string[] = [];
      const rebinder = createCoordinatorRebinder({
        store,
        bbCli: { run: async () => ok() },
        threads: {
          get: async ({ threadId }) => {
            if (threadId === DELETED_CAND) throw notFoundErr(goneCode);
            if (threadId === LIVE_COORD) {
              return {
                id: LIVE_COORD,
                status: "idle",
                projectId: PROJECT,
                visibility: "visible",
                parentThreadId: null,
                sourceThreadId: null,
                originPluginId: null,
                title: "Live Coord",
              };
            }
            if (threadId === ORPHAN) {
              return {
                id: ORPHAN,
                status: "idle",
                projectId: PROJECT,
                visibility: "visible",
                parentThreadId: null,
                sourceThreadId: null,
                originPluginId: null,
                title: "Detached Coord",
              };
            }
            throw notFoundErr(goneCode);
          },
          send: async ({ threadId }) => {
            sends.push(threadId);
            return {};
          },
        },
        log: { warn: (msg) => warnings.push(msg) },
        now: () => AT,
      });

      const res = await rebinder.rebindProjectCoordinatorWork({
        projectId: PROJECT,
        trigger: "reconcile",
        threadId: null,
      });
      assert.equal(res.outcome, "rebound");
      assert.equal(res.toThreadId, LIVE_COORD);
      assert.equal(store.get(del.id)?.coordinator_thread_id, LIVE_COORD);
      assert.deepEqual(sends, [LIVE_COORD]);
      assert.equal(
        warnings.filter((w) => w.includes("rebind candidate read")).length,
        0,
        `expected no rebind candidate read warning, got: ${warnings.join("; ")}`,
      );

      const events = store
        .listEvents("coordinator.rebind")
        .map((e) => JSON.parse(e.payload) as { outcome: string; candidates: number; toThreadId: string });
      assert.equal(events.length, 1);
      assert.equal(events[0]!.outcome, "rebound");
      assert.equal(events[0]!.candidates, 1);
      assert.equal(events[0]!.toThreadId, LIVE_COORD);
      assert.equal((events[0] as { via?: string }).via, "home-single");
    });
  }

  await t.test("§47.9 п.11: the same deleted candidate skipped, live candidate without the В2 condition -> needs-owner", async (t) => {
    const { store } = makeDb(t);
    const ORPHAN = "thr_orphan_557_n";
    const DELETED_CAND = "thr_deleted_cand_557_n";
    const LIVE_COORD = "thr_live_coord_557_n";
    store.setThreadRole(ORPHAN, "none", "owner");
    const del = store.insert({
      taskKey: "PLUG-557-N", coordinatorThreadId: ORPHAN, projectId: PROJECT,
      level: "simple", route: "r1", preset: "p1", provider: "agy",
    });
    store.setThreadRole(DELETED_CAND, "orchestrator", "owner");
    store.setThreadRole(LIVE_COORD, "orchestrator", "owner");
    const sends: string[] = [];
    const rebinder = createCoordinatorRebinder({
      store,
      bbCli: { run: async () => ok() },
      threads: {
        get: async ({ threadId }) => {
          if (threadId === DELETED_CAND) throw notFoundErr("thread_not_found");
          if (threadId === LIVE_COORD || threadId === ORPHAN) {
            return {
              id: threadId, status: "idle", projectId: PROJECT, visibility: "visible",
              parentThreadId: null, sourceThreadId: null, originPluginId: null, title: threadId === ORPHAN ? "Detached" : "Live",
            };
          }
          throw notFoundErr();
        },
        send: async ({ threadId }) => { sends.push(threadId); return {}; },
      },
      now: () => AT,
    });
    const res = await rebinder.rebindProjectCoordinatorWork({ projectId: PROJECT, trigger: "reconcile", threadId: null });
    assert.equal(res.outcome, "needs-owner");
    assert.equal(res.reason, "candidate-unproven");
    assert.equal(res.candidates, 1);
    assert.equal(store.get(del.id)?.coordinator_thread_id, ORPHAN);
    assert.deepEqual(sends, []);
    assert.ok(store.metaGet(`orphan_since:${ORPHAN}`));
    await rebinder.reconcileCoordinatorRebinds("reconcile");
    const events = store.listEvents("coordinator.rebind").map((e) => JSON.parse(e.payload) as { outcome: string });
    assert.equal(events.length, 1, "dedup per orphan");
  });

  const transientCases: Array<{ label: string; makeErr: () => Error }> = [
    {
      label: "network ECONNRESET",
      makeErr: () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    },
    {
      label: "foreign 404 plugin_not_found",
      makeErr: () => makeBbThreadGoneError("plugin_not_found"),
    },
    {
      label: "HTTP 500",
      makeErr: () => {
        const err = new Error("HTTP 500: Internal Server Error");
        err.name = "BbHttpError";
        return Object.assign(err, {
          code: "internal_error",
          status: 500,
          body: { code: "internal_error", message: "Internal Server Error" },
        });
      },
    },
  ];

  for (const { label, makeErr } of transientCases) {
    await t.test(`transient candidate failure (${label}) -> deferred`, async (t) => {
      const { store } = makeDb(t);
      const ORPHAN = "thr_orphan_557_t";
      const BAD_CAND = "thr_bad_cand_557";
      const LIVE_COORD = "thr_live_coord_557_t";

      store.setThreadRole(ORPHAN, "none", "owner");
      const del = store.insert({
        taskKey: "PLUG-557-T",
        coordinatorThreadId: ORPHAN,
        projectId: PROJECT,
        level: "simple",
        route: "r1",
        preset: "p1",
        provider: "agy",
      });
      store.setThreadRole(BAD_CAND, "orchestrator", "owner");
      store.setThreadRole(LIVE_COORD, "orchestrator", "owner");

      const sends: string[] = [];
      const rebinder = createCoordinatorRebinder({
        store,
        bbCli: { run: async () => ok() },
        threads: {
          get: async ({ threadId }) => {
            if (threadId === BAD_CAND) throw makeErr();
            if (threadId === LIVE_COORD) {
              return {
                id: LIVE_COORD,
                status: "idle",
                projectId: PROJECT,
                visibility: "visible",
                parentThreadId: null,
                sourceThreadId: null,
                originPluginId: null,
                title: "Live Coord",
              };
            }
            if (threadId === ORPHAN) {
              return {
                id: ORPHAN,
                status: "idle",
                projectId: PROJECT,
                visibility: "visible",
                parentThreadId: null,
                sourceThreadId: null,
                originPluginId: null,
                title: "Detached Coord",
              };
            }
            throw notFoundErr();
          },
          send: async ({ threadId }) => {
            sends.push(threadId);
            return {};
          },
        },
        now: () => AT,
      });

      const res = await rebinder.rebindProjectCoordinatorWork({
        projectId: PROJECT,
        trigger: "reconcile",
        threadId: null,
      });
      assert.equal(res.outcome, "deferred");
      assert.equal(store.get(del.id)?.coordinator_thread_id, ORPHAN, "rows must stay unchanged");
      assert.equal(sends.length, 0, "no threads may be woken on deferred");
    });
  }
});

// ── orchestrator §53.2 п.5 (PLUG-631) ──────────────────────────────────

test("PLUG-631 §53.2 п.5: the code under a delivered review moves to the successor, the review stays", (t) => {
  const { db, store } = makeDb(t);
  store.metaSet("step_guard_since", "0");
  const add = (taskKey: string, noCode: boolean, merge: string | null = null) => {
    const row = store.insert({
      taskKey, projectId: PROJECT, coordinatorThreadId: "thr_demo_old",
      level: noCode ? "review" : "simple", route: "r", preset: "p", provider: "acp", noCode,
    });
    store.setStatus(row.id, "done");
    store.setResultNotified(row.id, "plugin");
    db.prepare("UPDATE delegations SET merge_status = ?, merged_at = 1 WHERE id = ?").run(merge, row.id);
    return row.id;
  };
  const code = add("DEMO-1", false);
  const review = add("DEMO-1", true);
  const landed = add("DEMO-2", false, "merged");
  const step = add("DEMO-2", true);
  store.setThreadRole("thr_demo_old", "none", "owner");
  assert.deepEqual(store.detachedCoordinatorIds(PROJECT), ["thr_demo_old"]);
  assert.deepEqual(store.detachedCoordinatorIds(), [
    { projectId: PROJECT, coordinatorThreadId: "thr_demo_old" },
  ]);
  const moved = store.rebindCoordinatorDetailed("thr_demo_old", "thr_demo_new", { projectId: PROJECT });
  assert.equal(moved.delegations, 1);
  assert.deepEqual(moved.taskKeys, ["DEMO-1"]);
  const owner = (id: number) => store.get(id)!.coordinator_thread_id;
  assert.equal(owner(code), "thr_demo_new");
  for (const id of [review, landed, step]) assert.equal(owner(id), "thr_demo_old");
  assert.deepEqual(store.detachedCoordinatorIds(), []);
});

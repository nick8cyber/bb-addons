import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import type { BbCliResult } from "../src/bb-cli.js";
import type { CoordinatorFailoverConfig, Policy } from "../src/policy.js";
import { CoordinatorWorktreeStore, DelegationStore, MIGRATIONS } from "../src/store.js";
import { KeepAliveService } from "../src/keepalive.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { deliverReleaseNotice } from "../src/release.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import {
  COORD_FAILOVER_FIRST_TURN_MS,
  createWatchdog,
  noteCoordinatorFailoverPolicy,
  type WatchdogDeps,
  type WatchdogThreadDto,
  type WatchdogThreadEvent,
} from "../src/watchdog.js";

const AT = 1_700_000_000_000;
const ROOT = "thr_source";
const NEXT = "thr_successor";
const PROJECT = "proj_fixture";
const KEY = "coord_failover:" + ROOT;
const QUOTA = "weekly usage quota has been exhausted";

const ok = (payload?: unknown): BbCliResult => ({
  exitCode: 0, stdout: payload === undefined ? "" : JSON.stringify(payload), stderr: "",
});
const failed = (): BbCliResult => ({ exitCode: 1, stdout: "", stderr: "command failed" });
const gone = (code?: string) => makeBbThreadGoneError(code);
const event = (type: string, createdAt = AT, data?: Record<string, unknown>, seq = 1): WatchdogThreadEvent =>
  ({ type, createdAt, data, seq });

const CLEAN_TURN = [
  event("turn/completed", AT + 1, { status: "completed" }, 2), event("turn/started", AT, undefined, 1),
];

function harness(
  t: TestContext,
  config?: Partial<CoordinatorFailoverConfig>,
  options?: {
    loadPolicyForProject?: WatchdogDeps["loadPolicyForProject"];
    deps?: Partial<WatchdogDeps>;
  },
) {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.exec(migration);
  t.after(() => db.close());
  const store = new DelegationStore(db);
  const copies = new CoordinatorWorktreeStore(db);
  const policy: Policy = { version: 1, levels: {}, routes: {}, coordinatorFailover: {
    enabled: true, cooldownMinutes: 30, maxFailoversPerHour: 2,
    chain: [{ provider: "agy", model: "gemini-4-neon", effort: "high" }],
    ...config,
  } };
  const threads = new Map<string, WatchdogThreadDto>();
  const root: WatchdogThreadDto = {
    id: ROOT, status: "error", projectId: PROJECT, providerId: "codex",
    createdAt: AT - 60_000, visibility: "visible", parentThreadId: null,
  };
  threads.set(ROOT, root);
  // §59.8: the default successor answers its first turn cleanly.
  threads.set(NEXT, {
    id: NEXT, status: "idle", projectId: PROJECT, providerId: "agy",
    createdAt: AT, visibility: "visible", parentThreadId: null,
  });
  store.setThreadRole(ROOT, "orchestrator", "owner");
  const history: { sourceThreadId: string; targetThreadId: string; at: number; targetProvider?: string; verification?: string }[] = [];
  const calls: string[] = [];
  const commands: { args: string[]; timeout?: number }[] = [];
  const warnings: string[] = [];
  let now = AT;
  let journals = [event("provider/error", AT, { message: QUOTA })];
  const ownJournals = new Map<string, WatchdogThreadEvent[] | Error>();
  const answers = new Map<string, string | null | Error>();
  let inQueue = false;
  let queue: Promise<unknown> = Promise.resolve();
  let onHandoff = async (provider: string) => {
    history.unshift({ sourceThreadId: ROOT, targetThreadId: NEXT, at: now, targetProvider: provider });
    return ok();
  };
  let beforeStop: ((id: string) => Promise<void>) | undefined;
  let getError: Error | undefined;
  let metadataError: ((threadId: string) => Error | undefined) | undefined;
  let journalError: Error | undefined;
  let beforeEvents: (() => Promise<void>) | undefined;
  let notifyMode: string | undefined = "stuck";
  let retryPending = false;
  let failCancel = false;
  // PLUG-643: per-thread provider retries, reads and hooks of a successor.
  const ownRetries = new Set<string>();
  const ownGetErrors = new Map<string, Error>();
  const infos: string[] = [];
  const ownHooks: {
    sleep?: () => void; show?: (id: string) => Promise<void>; send?: (id: string) => void;
  } = {};
  const sends: Array<{ threadId: string; text: string }> = [];
  const keepAlive = new KeepAliveService({
    store,
    threads: {
      get: async ({ threadId }) => threads.get(threadId) as never,
      context: async () => ({}) as never,
      defaultExecutionOptions: async () => null,
      compact: async () => { calls.push("keepalive-compact"); return {} as never; },
      markRead: async () => {},
      send: async () => { calls.push("keepalive-send"); return {} as never; },
      events: { list: async () => [] },
    },
    trackerTaskClosed: () => false,
    keepAliveRaw: () => JSON.stringify({ enabled: true }),
    cacheProfilesRaw: () => "{}",
    t: T_RU,
    now: () => now,
  });
  const deps: WatchdogDeps = {
    store, coordinatorWorktreeStore: copies,
    afterRoleWrite(input) {
      calls.push(`afterRoleWrite:${input.threadId}:${input.role}:${input.actor}`);
      if (input.role === "none") {
        store.metaSet(`role_removed:${input.threadId}`, String(now));
        keepAlive.onRoleRemoved(input.threadId, now);
        for (const d of store.listActive()) {
          if (d.coordinator_thread_id === input.threadId) {
            store.clearSetupError(d.id, "attach-verified");
          }
        }
      }
    },
    now: () => now,
    experimentalDataDir: "/tmp/bb-test-data",
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
    ...(options?.loadPolicyForProject ? { loadPolicyForProject: options.loadPolicyForProject } : {}),
    dispatch: async () => { throw new Error("unexpected worker dispatch"); },
    finalize: async () => { throw new Error("unexpected worker finalize"); },
    retrySetup: async () => [],
    enqueue(fn) {
      const result = queue.then(async () => {
        inQueue = true;
        try { return await fn(); } finally { inQueue = false; }
      });
      queue = result.catch(() => {});
      return result;
    },
    providerRetry: {
      pending: async (threadId) => {
        calls.push("retry-status");
        return retryPending || ownRetries.has(threadId) ? [{}] : [];
      },
      cancel: async (threadId) => {
        calls.push("retry-cancel", "retry-cancel:" + threadId);
        ownRetries.delete(threadId);
        if (failCancel) throw new Error("retry cancellation failed");
        retryPending = false;
      },
    },
    threads: {
      get: async ({ threadId }) => {
        calls.push("get:" + threadId);
        if (threadId === ROOT && getError) throw getError;
        const ownError = ownGetErrors.get(threadId);
        if (ownError) throw ownError;
        const dto = threads.get(threadId);
        if (!dto) throw gone();
        return { ...dto };
      },
      events: { list: async (args) => {
        calls.push("events:" + args.threadId);
        assert.equal(args.limit, "100");
        assert.equal(args.order, "desc");
        await beforeEvents?.();
        if (args.threadId !== ROOT) {
          const own = ownJournals.get(args.threadId) ?? CLEAN_TURN;
          if (own instanceof Error) throw own;
          return own;
        }
        if (journalError) throw journalError;
        return journals;
      } },
      queuedMessages: { list: async () => [] },
      send: async ({ threadId, input }) => {
        const text = Array.isArray(input)
          ? String((input[0] as { text?: string } | undefined)?.text ?? "")
          : "";
        ownHooks.send?.(threadId);
        sends.push({ threadId, text });
        return {};
      },
      output: async ({ threadId }) => {
        const answer = answers.has(threadId) ? answers.get(threadId)! : "Handoff accepted.";
        if (answer instanceof Error) throw answer;
        return { output: answer };
      },
      update: async () => ({}),
      updatePluginMetadata: async ({ threadId, pluginId, set, remove }) => {
        assert.equal(pluginId, "orchestrator");
        const err = metadataError?.(threadId);
        if (err) throw err;
        if (set?.role) calls.push("metadata:" + threadId + ":" + set.role);
        if (remove?.length) calls.push("metadata-remove:" + threadId + ":" + remove.join(","));
      },
      stop: async ({ threadId }) => {
        calls.push("stop:" + threadId);
        const dto = threads.get(threadId);
        if (dto) dto.status = "idle";
        await beforeStop?.(threadId);
      },
      list: async ({ parentThreadId, includeHidden, offset, limit }) => {
        calls.push("list:" + parentThreadId);
        assert.equal(includeHidden, true);
        return [...threads.values()].filter((row) => row.parentThreadId === parentThreadId).slice(offset, (offset ?? 0) + (limit ?? 100));
      },
    },
    bbCli: { run: async (args, opts) => {
      commands.push({ args, timeout: opts?.timeoutMs });
      if (args[0] === "handoff" && args[1] !== "list") {
        assert.equal(inQueue, false, "handoff must run off the queue");
        calls.push("handoff:" + args[3]);
        return onHandoff(args[3]!);
      }
      if (args.join(" ") === "handoff list --json") return ok({ handoffs: history });
      if (args[0] === "thread" && args[1] === "show") {
        calls.push("show:" + args[2]);
        await ownHooks.show?.(args[2]!);
        return ok({ thread: { parentNotifications: notifyMode } });
      }
      if (args[0] === "thread" && args[1] === "update") {
        calls.push("update:" + args[2]);
        threads.get(args[2]!)!.parentThreadId = args[4];
        return ok();
      }
      if (args[0] === "push-notifications") {
        calls.push("push");
        return ok();
      }
      throw new Error("unexpected command");
    } },
    log: { warn: (warning) => warnings.push(warning), info: (line) => infos.push(line) },
    sleep: async () => { ownHooks.sleep?.(); },
    ...options?.deps,
  };
  noteCoordinatorFailoverPolicy(store, policy, now);
  let watchdog = createWatchdog(deps);
  return {
    db, store, copies, policy, threads, root, calls, commands, history, warnings, sends, keepAlive,
    ownJournals, answers, ownRetries, ownGetErrors, infos, ownHooks,
    get watchdog() { return watchdog; },
    restart() { watchdog = createWatchdog(deps); },
    now: () => now,
    advance(ms: number) { now += ms; },
    handoffs: () => commands.filter(({ args }) => args[0] === "handoff" && args[1] !== "list"),
    lock: (id = ROOT) => JSON.parse(store.metaGet("coord_failover:" + id) ?? "null"),
    seedLock(state: string, extra: Record<string, unknown> = {}) {
      store.metaSet(KEY, JSON.stringify({
        state, at: now, detectedAt: now, fromProvider: "codex", projectId: PROJECT, role: "orchestrator", ...extra,
      }));
    },
    payloads: (kind = "coordinator.failover") => store.listEvents(kind).map((row) => JSON.parse(row.payload)),
    setJournal(rows: WatchdogThreadEvent[]) { journals = rows; },
    setGetError(error?: Error) { getError = error; },
    setMetadataError(fn?: (threadId: string) => Error | undefined) { metadataError = fn; },
    setJournalError(error?: Error) { journalError = error; },
    setBeforeEvents(cb: typeof beforeEvents) { beforeEvents = cb; },
    setBeforeStop(cb: typeof beforeStop) { beforeStop = cb; },
    setNotifyMode(mode?: string) { notifyMode = mode; },
    setRetry(pending: boolean, fail = false) { retryPending = pending; failCancel = fail; },
    setHandoff(fn: typeof onHandoff) { onHandoff = fn; },
    async fail(error: string | null = QUOTA) { await watchdog.onThreadFailed(root, error); await setImmediate(); },
    async scan() { await watchdog.reconcileCoordinatorFailovers(); await setImmediate(); },
  };
}

test("PLUG-523 (C4) rebinds open work, preserves child notifications and detaches after moving children", async (t) => {
  const h = harness(t, { chain: [
    { provider: "codex" }, { provider: "claude-code", model: "held-model" },
    { provider: "agy", model: "gemini-4-neon", effort: "high" },
  ] });
  h.policy.routes["held"] = { provider: "claude-code", model: "held-model", preset: "held", quotaGroup: "held-pool" };
  h.store.hold("held-pool", AT + 1_000, "quota");
  h.threads.set("thr_child", { id: "thr_child", parentThreadId: ROOT, visibility: "hidden" });
  h.threads.set("thr_archived", { id: "thr_archived", parentThreadId: ROOT, archivedAt: AT });
  const put = (taskKey: string) => h.store.insert({
    taskKey, coordinatorThreadId: ROOT, projectId: PROJECT, level: "simple", route: "simple", preset: "simple", provider: "agy",
  });
  const active = put("FIX-1");
  const claim = put("FIX-2");
  const pending = put("FIX-3");
  const delivered = put("FIX-4");
  h.store.addSetupError(active.id, "attach-verified", "1");
  h.db.prepare("UPDATE delegations SET status = ?, result_notified_at = ?, finished_at = ?, merge_status = ? WHERE id = ?")
    .run("done", -1, AT, "merged", claim.id);
  h.db.prepare("UPDATE delegations SET status = 'failed', finished_at = ? WHERE id = ?").run(AT, pending.id);
  h.db.prepare("UPDATE delegations SET status = 'done', result_notified_at = ?, merge_status = 'merged' WHERE id = ?")
    .run(AT, delivered.id);
  const release = (taskKey: string) => h.store.insertRelease({
    taskKey, coordinatorThreadId: ROOT, projectId: PROJECT, repoPath: "/tmp/repo",
    branch: taskKey, targetAction: "pr", targetBranch: "main",
  });
  const activeRelease = release("FIX-10");
  const notice = release("FIX-11");
  const pr = release("FIX-12");
  const closed = release("FIX-13");
  h.db.prepare("UPDATE releases SET status = 'published', notified_at = ?, notice_text = 'queued' WHERE id = ?").run(AT, notice.id);
  h.db.prepare("UPDATE releases SET status = 'published', notified_at = ?, pr_state = 'merging', pr_url = ? WHERE id = ?")
    .run(AT, "https://example.test/pr/1", pr.id);
  h.db.prepare("UPDATE releases SET status = 'published', notified_at = ? WHERE id = ?").run(AT, closed.id);
  const helper = h.store.insertHelperChecked({
    callerThreadId: ROOT, coordinatorThreadId: ROOT, projectId: PROJECT, preset: "simple",
  }, { perCaller: 1 });
  h.store.insertTask({ taskKey: "FIX-20", projectId: PROJECT, coordinatorThreadId: ROOT, route: "feature", level: "simple" }, AT);
  h.store.insertTask({ taskKey: "FIX-21", projectId: PROJECT, coordinatorThreadId: ROOT, route: "feature", level: "simple" }, AT);
  h.db.prepare("UPDATE task_queue SET status = 'done' WHERE task_key = 'FIX-21'").run();
  const copy = h.copies.register({ coordinatorThreadId: ROOT, projectId: PROJECT, envId: "env_reuse" }, AT);
  const other = h.copies.register({ coordinatorThreadId: NEXT, projectId: PROJECT, envId: "env_other" }, AT);
  h.store.eventHooksProvider = () => ({
    cwd: "/tmp", hooks: [{ name: "fixture-hook", on: ["coordinator.failover"], projects: [PROJECT], run: ["fixture"] }],
  });
  h.setBeforeStop(async (id) => {
    await h.watchdog.onThreadIdle({ id, status: "idle" });
    assert.equal(h.lock().state, "detected");
    assert.equal(h.lock().selfStopped, true);
  });
  await Promise.all([h.fail(), h.fail(), h.watchdog.onTurnFailed({ threadId: ROOT, errorInfo: { category: "rate-limit" } })]);
  assert.equal(h.handoffs().length, 1, h.warnings.join("\n"));
  const [handoff] = h.handoffs();
  assert.equal(handoff?.timeout, 120_000);
  assert.deepEqual(handoff?.args.slice(0, -1), [
    "handoff", ROOT, "--to", "agy", "--model", "gemini-4-neon", "--effort", "high", "--workspace", "reuse", "--instructions",
  ]);
  assert.match(handoff!.args.at(-1)!, /\/tmp\/bb-test-data\/thread-storage\/thr_source\/HANDOFF\.md/);
  assert.ok(!handoff!.args.at(-1)!.includes("$BB_THREAD_STORAGE"));
  assert.equal(h.store.threadRole(NEXT)?.role, "orchestrator");
  assert.equal(h.store.threadRole(NEXT)?.source, "owner");
  assert.equal(h.store.handoffRoleMark(NEXT)?.via, "failover");
  for (const row of [active, claim, pending]) assert.equal(h.store.get(row.id)?.coordinator_thread_id, NEXT);
  assert.ok(!h.store.get(active.id)?.setup_errors?.includes("attach-verified"));
  assert.equal(h.store.get(delivered.id)?.coordinator_thread_id, ROOT);
  for (const row of [activeRelease, notice, pr]) assert.equal(h.store.getRelease(row.id)?.coordinator_thread_id, NEXT);
  assert.equal(h.store.getRelease(closed.id)?.coordinator_thread_id, ROOT);
  assert.equal(h.store.helper(helper.id)?.coordinator_thread_id, NEXT);
  assert.equal(h.store.helper(helper.id)?.caller_thread_id, NEXT);
  assert.equal(h.store.getTask("FIX-20")?.coordinator_thread_id, NEXT);
  assert.equal(h.store.getTask("FIX-21")?.coordinator_thread_id, ROOT);
  assert.equal(h.copies.byId(copy.id)?.coordinator_thread_id, NEXT);
  assert.equal(h.copies.byId(other.id)?.state, "removed");
  assert.ok(h.store.isHeld("coordinator-failover:codex", AT, "quota"));
  const update = h.commands.find(({ args }) => args[1] === "update");
  assert.deepEqual(update?.args, ["thread", "update", "thr_child", "--parent-thread", NEXT, "--parent-notifications", "stuck"]);
  assert.ok(h.calls.indexOf("retry-status") < h.calls.indexOf("stop:" + ROOT));
  assert.ok(h.calls.indexOf("stop:" + ROOT) < h.calls.indexOf("handoff:agy"));
  assert.ok(h.calls.indexOf("show:thr_child") < h.calls.indexOf("update:thr_child"));
  assert.ok(h.calls.indexOf("update:thr_child") < h.calls.indexOf("metadata-remove:" + ROOT + ":role,rolePack"));
  assert.ok(!h.calls.includes("show:thr_archived"));
  assert.equal(h.store.threadRole(ROOT)?.role, "none");
  assert.equal(h.store.threadRole(ROOT)?.source, "delegate");
  assert.equal(h.store.isRoleDetached(ROOT), true);
  assert.equal(h.store.roleExplicitlyRemoved(ROOT), true);
  assert.ok(h.calls.includes("afterRoleWrite:" + ROOT + ":none:failover"));
  assert.notEqual(h.store.metaGet("role_removed:" + ROOT), undefined);
  const [payload] = h.payloads();
  assert.deepEqual(payload.rebound, { delegations: 3, releases: 3, helpers: 1, tasks: 1, worktrees: 1 });
  assert.equal(payload.detached, true);
  assert.equal(payload.liveChildren, 0);
  assert.equal("archived" in payload, false);
  assert.equal(payload.reason, "quota");
  assert.equal(payload.project, PROJECT);
  assert.equal(payload.toThreadId, NEXT);
  const [run] = h.db.prepare("SELECT env FROM command_runs").all() as { env: string }[];
  assert.ok(run?.env.includes(PROJECT));
  assert.equal(h.lock().state, "done");
  await h.fail();
  h.restart();
  await h.scan();
  assert.equal(h.handoffs().length, 1);
  assert.equal(h.payloads().length, 1);
});

test("PLUG-523 (C4) recognises live and journal quota signatures and buffers a second signal", async (t) => {
  for (const [kind, value] of [
    ["live", "resource_exhausted"], ["live", "out of credits"], ["live", "Third-party quota reached"],
    ["live", "provider cap of the fixture"],
    ["journal", "errorInfo"], ["journal", "nestedErrorInfo"],
  ] as const) {
    await t.test(kind + " " + value, async (t) => {
      const h = harness(t);
      h.policy.routes["quota"] = { provider: "codex", preset: "fixture", quotaPatterns: ["provider cap of the fixture"] };
      if (kind === "live") {
        await h.fail(value);
      } else {
        const errorInfo = { category: "billing" };
        h.setJournal(value === "errorInfo"
          ? [event("turn/failed", AT, { errorInfo })]
          : [event("turn/completed", AT, { error: { errorInfo } })]);
        await h.scan();
      }
      assert.equal(h.handoffs().length, 1, h.warnings.join("\n"));
    });
  }
  const h = harness(t);
  let enter!: () => void;
  let leave!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const resume = new Promise<void>((resolve) => { leave = resolve; });
  h.setJournal([]);
  h.setBeforeEvents(async () => { enter(); await resume; });
  await h.watchdog.onThreadFailed(h.root, "unknown");
  await entered;
  await h.watchdog.onTurnFailed({ threadId: ROOT, errorInfo: { category: "rate-limit" } });
  leave();
  await setImmediate();
  assert.equal(h.handoffs().length, 1);
});

test("PLUG-523 (C4) returns the interim copy before detach and tries the next trusted provider", async (t) => {
  const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] });
  const interim = "thr_interim";
  h.threads.set(interim, {
    id: interim, status: "idle", projectId: PROJECT, providerId: "agy",
    createdAt: AT, visibility: "visible", parentThreadId: null,
  });
  const bind = { projectId: PROJECT, envId: "env_reuse" };
  const copy = h.copies.register({ ...bind, coordinatorThreadId: ROOT }, AT);
  h.setHandoff(async (provider) => {
    const isIntermediate = provider === "agy";
    const target = isIntermediate ? interim : NEXT;
    if (!isIntermediate) {
      h.store.setThreadRole(target, "orchestrator", "owner");
    }
    h.store.metaSet("handoff_role:" + target, JSON.stringify({ via: "attachment", source: ROOT, at: AT }));
    if (!isIntermediate) {
      assert.equal(h.copies.byId(copy.id)?.coordinator_thread_id, ROOT);
      assert.equal(h.copies.byId(copy.id)?.state, "active");
      assert.equal(h.store.threadRole(interim)?.role, "none");
      assert.equal(h.store.threadRole(interim)?.source, "delegate");
      assert.ok(h.calls.includes("metadata-remove:" + interim + ":role,rolePack"));
      assert.ok(h.calls.includes("afterRoleWrite:" + interim + ":none:failover"));
    }
    h.copies.register({ ...bind, coordinatorThreadId: target }, AT);
    if (isIntermediate) h.copies.setState(copy.id, "remove_pending", null, AT);
    h.history.unshift({
      sourceThreadId: ROOT, targetThreadId: target, at: AT, targetProvider: provider,
      verification: isIntermediate ? "failed" : "verified",
    });
    return failed(); // A recorded verified successor wins even over a non-zero CLI result.
  });
  await h.fail();
  assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy", "claude-code"]);
  assert.equal(h.copies.byId(copy.id)?.coordinator_thread_id, NEXT);
  assert.equal(h.store.handoffRoleMark(interim)?.via, "unresolved");
  assert.equal(h.store.threadRole(interim)?.role, "none");
  assert.equal(h.store.threadRole(interim)?.source, "delegate");
  assert.equal(h.store.roleExplicitlyRemoved(interim), true);
  assert.equal(h.lock(interim).state, "failed");
  assert.ok(h.calls.indexOf("stop:" + interim) < h.calls.indexOf("metadata-remove:" + interim + ":role,rolePack"));
  assert.equal(h.payloads()[0]?.toProvider, "claude-code");
});

test("PLUG-523 (C4/C5) recovers a confirmed handing-off record without a fresh handoff or duplicate role write", async (t) => {
  for (const kind of ["archived", "deleted", "missing", "temporary", "idle"] as const) {
    await t.test(kind, async (t) => {
      const h = harness(t);
      h.seedLock("handing-off", {
        detectedAt: AT - 60_000, toProvider: "agy", model: "model", effort: "high", selfStopped: true, role: "architect",
      });
      delete h.policy.coordinatorFailover;
      h.store.metaSet("coord_failover_epoch", String(AT + 1));
      h.history.push({ sourceThreadId: ROOT, targetThreadId: NEXT, at: AT });
      h.root.status = "idle";
      if (kind === "archived") h.root.archivedAt = AT;
      if (kind === "deleted") h.root.deletedAt = AT;
      if (kind === "missing") h.setGetError(gone());
      if (kind === "temporary") h.setGetError(new Error("archived or not found"));
      h.restart();
      await h.scan();
      assert.equal(h.handoffs().length, 0);
      assert.equal(h.calls.includes("metadata-remove:" + ROOT + ":role,rolePack"), kind === "idle");
      assert.equal(h.store.threadRole(NEXT)?.role, "architect");
      if (kind === "temporary") {
        assert.equal(h.payloads().length, 0);
        assert.equal(h.lock().state, "handing-off");
        h.setGetError();
        await h.scan();
      }
      assert.equal(h.store.threadRole(ROOT)?.role, "none");
      assert.equal(h.store.threadRole(ROOT)?.source, "delegate");
      const [payload] = h.payloads();
      assert.equal(payload.detached, true);
      assert.equal(payload.liveChildren, 0);
      assert.equal("archived" in payload, false);
      assert.equal(payload.projectId, PROJECT);
      assert.equal(payload.project, PROJECT);
      assert.equal(payload.role, "architect");
      assert.equal(payload.toProvider, "agy");
      assert.equal(payload.model, "model");
      assert.equal(payload.effort, "high");
    });
  }
});

test("PLUG-523 (C4/C5) waits to detach if a child notification mode cannot be read", async (t) => {
  const h = harness(t);
  h.threads.set("thr_child", { id: "thr_child", parentThreadId: ROOT });
  h.setNotifyMode(undefined);
  await h.fail();
  assert.equal(h.lock().state, "handing-off");
  assert.equal(h.calls.includes("metadata-remove:" + ROOT + ":role,rolePack"), false);
  assert.equal(h.payloads().length, 0);
  h.setNotifyMode("off");
  h.restart();
  await h.scan();
  assert.equal(h.handoffs().length, 1);
  assert.equal(h.payloads()[0]?.detached, true);
  assert.equal(h.payloads()[0]?.liveChildren, 0);
  assert.equal("archived" in h.payloads()[0]!, false);
});

test("PLUG-523 (C5) leaves non-quota, pre-epoch and non-root threads alone", async (t) => {
  const cases: Record<string, (h: ReturnType<typeof harness>) => void> = {
    "non-quota error": (h) => h.setJournal([event("turn/failed", AT, { message: "provider crashed" })]),
    "pre-epoch quota": (h) => h.setJournal([event("provider/error", AT - 1, { message: QUOTA })]),
    "previous turn quota": (h) => h.setJournal([
      event("turn/completed", AT + 1), event("turn/started", AT), event("provider/error", AT - 1, { message: QUOTA }),
    ]),
    "retrying provider": (h) => h.setJournal([event("provider/error", AT, { message: QUOTA, willRetry: true })]),
    "response after provider error": (h) => h.setJournal([
      event("item/agentMessage/delta", AT + 1), event("provider/error", AT, { message: QUOTA }),
    ]),
    "no journal": (h) => h.setJournalError(new Error("network")),
    "absent policy block": (h) => { delete h.policy.coordinatorFailover; },
    "disabled policy block": (h) => { h.policy.coordinatorFailover!.enabled = false; },
    "hidden thread": (h) => { h.root.visibility = "hidden"; },
    "child": (h) => { h.root.parentThreadId = "parent"; },
    "no provider": (h) => { h.root.providerId = null; },
    "no project": (h) => { h.root.projectId = null; },
    "executor": (h) => h.store.setThreadRole(ROOT, "executor", "owner"),
    "delegated coordinator": (h) => h.store.setThreadRole(ROOT, "orchestrator", "delegate"),
  };
  for (const [label, set] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      const h = harness(t);
      set(h);
      await h.scan();
      assert.equal(h.lock(), null);
      assert.equal(h.handoffs().length, 0);
      assert.equal(h.payloads().length, 0);
      assert.equal(h.payloads("coordinator.failover_blocked").length, 0);
    });
  }
});

test("PLUG-523 (C5) enforces hourly limits and candidate trust before stopping a coordinator", async (t) => {
  for (const reason of ["hourly-limit", "no-candidate"] as const) {
    await t.test(reason, async (t) => {
      const h = harness(t, { maxFailoversPerHour: 1 });
      if (reason === "hourly-limit") {
        h.store.recordTaskEvent("coordinator.failover", { projectId: PROJECT, role: "orchestrator" }, AT - 59_000);
      } else {
        h.policy.coordinatorFailover!.chain = [{ provider: "untrusted" }];
      }
      h.store.eventHooksProvider = () => ({
        cwd: "/tmp", hooks: [{ name: "fixture-hook", on: ["coordinator.failover_blocked"], projects: [PROJECT], run: ["fixture"] }],
      });
      await h.fail();
      await h.fail();
      await h.scan();
      assert.equal(h.handoffs().length, 0);
      assert.equal(h.calls.filter((call) => call === "push").length, 1);
      assert.equal(h.root.status, "error");
      assert.ok(!h.calls.includes("retry-cancel"));
      assert.ok(!h.calls.includes("stop:" + ROOT));
      const payloads = h.payloads("coordinator.failover_blocked");
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0]?.reason, reason);
      assert.equal(payloads[0]?.project, PROJECT);
      const runs = h.db.prepare("SELECT count(*) AS n FROM command_runs").get() as { n: number };
      assert.equal(runs.n, 1);
      h.root.status = "idle";
      await h.watchdog.onThreadIdle(h.root);
      assert.equal(h.lock(), null);
      h.advance(60 * 60_000);
      h.policy.coordinatorFailover!.chain = [{ provider: "agy" }];
      h.root.status = "error";
      await h.fail();
      assert.equal(h.handoffs().length, 1);
    });
  }
});

test("PLUG-523 (C5) keeps the first detection during provider retry deferral", async (t) => {
  const h = harness(t, { cooldownMinutes: 1 });
  h.setRetry(true);
  await h.fail();
  assert.equal(h.lock().state, "detected");
  assert.equal(h.lock().detectedAt, AT);
  h.advance(30_000);
  await h.fail();
  assert.equal(h.lock().detectedAt, AT);
  assert.equal(h.handoffs().length, 0);
  h.advance(30_000);
  await h.scan();
  assert.equal(h.handoffs().length, 1);
  assert.ok(h.calls.indexOf("retry-cancel") < h.calls.indexOf("stop:" + ROOT));
});

test("PLUG-523 (C5) recovery before stopping drops a detected lock without a handoff", async (t) => {
  const h = harness(t, { cooldownMinutes: 1 });
  let probes = 0;
  let entered!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const unpause = new Promise<void>((resolve) => { resume = resolve; });
  h.setBeforeEvents(async () => {
    if (++probes === 1) { entered(); await unpause; }
  });
  const failure = h.fail(null);
  await waiting;
  h.root.status = "active";
  await h.watchdog.onThreadActive(h.root);
  resume();
  await failure;
  assert.equal(h.lock(), null);
  assert.ok(!h.calls.includes("stop:" + ROOT));
  assert.equal(h.handoffs().length, 0);
});

test("PLUG-523 (C5) failed retry cancellation, stop or intermediate cleanup prevents unsafe handoff", async (t) => {
  for (const at of ["cancel", "stop", "intermediate"] as const) {
    await t.test(at, async (t) => {
      const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] });
      if (at === "cancel") {
        h.seedLock("detected");
        h.advance(31 * 60_000);
        h.setRetry(true, true);
      } else {
        h.setBeforeStop(async (id) => {
          if (at === "stop" || id !== ROOT) throw new Error("stop failed");
        });
        if (at === "intermediate") {
          h.setHandoff(async () => {
            h.threads.set("thr_demo_interim", { id: "thr_demo_interim", status: "idle", projectId: PROJECT, providerId: "agy" });
            h.history.push({ sourceThreadId: ROOT, targetThreadId: "thr_demo_interim", verification: "failed", at: AT });
            return ok();
          });
        }
      }
      await h.fail();
      assert.equal(h.handoffs().length, at === "intermediate" ? 1 : 0);
      assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
      assert.ok(!h.calls.includes("metadata-remove:" + ROOT + ":role,rolePack"));
      if (at === "intermediate") {
        assert.equal(h.lock().reason, "intermediate-cleanup-failed");
        assert.equal(h.payloads("coordinator.failover_blocked").length, 1);
      } else {
        assert.equal(h.lock().state, "detected");
        assert.equal(h.lock().selfStopped, true);
      }
    });
  }
});

test("PLUG-523 (C5) exhausted candidates retain the self-stopped lock until a real recovery", async (t) => {
  for (const exit of [0, 1]) {
    await t.test("exit " + exit, async (t) => {
      const h = harness(t);
      h.setHandoff(async () => exit === 0 ? ok() : failed());
      await h.fail();
      assert.equal(h.lock().reason, exit === 0 ? "handoff-unconfirmed" : "handoff-failed");
      assert.equal(h.lock().selfStopped, true);
      assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
      assert.equal(h.calls.includes("metadata-remove:" + ROOT + ":role,rolePack"), false);
      await h.scan();
      assert.equal(h.handoffs().length, 1);
      assert.equal(h.lock().state, "failed");
      h.root.status = "active";
      await h.watchdog.onThreadActive(h.root);
      assert.equal(h.lock(), null);
    });
  }
});

test("PLUG-523 (C4/C5) only a new completed clean turn proves recovery from an own stop", async (t) => {
  const cases: Record<string, WatchdogThreadEvent[] | Error> = {
    empty: [],
    unfinished: [event("item/agentMessage/delta", AT + 1)],
    interrupted: [event("turn/completed", AT + 1, { status: "interrupted" })],
    "system/thread/interrupted": [event("system/thread/interrupted", AT + 2), event("turn/completed", AT + 1)],
    stale: [event("turn/completed", AT)],
    fresh: [event("turn/completed", AT + 1)],
    unreadable: new Error("network"),
  };
  for (const [label, tail] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      const h = harness(t);
      h.root.status = "idle";
      if (tail instanceof Error) h.setJournalError(tail);
      else h.setJournal(tail);
      h.seedLock("failed", { selfStopped: true });
      await h.watchdog.onThreadIdle(h.root);
      await setImmediate();
      assert.equal(h.lock() === null, label === "fresh");
      h.seedLock("detected", { selfStopped: true });
      await h.scan();
      assert.equal(h.lock() === null, label === "fresh");
      assert.equal(h.handoffs().length, label === "fresh" || label === "unreadable" ? 0 : 1);
      if (label === "unreadable") assert.equal(h.lock().state, "detected");
    });
  }
});

test("PLUG-523 (C5) drops dead coordinator locks using structured absence without reading journals", async (t) => {
  for (const state of ["detected", "blocked", "failed"]) {
    for (const kind of ["thread_not_found", "not_found", "archived", "deleted", "network", "plugin_not_found"]) {
      await t.test(state + " " + kind, async (t) => {
        const h = harness(t);
        h.seedLock(state, { selfStopped: true });
        h.root.status = "idle";
        if (kind === "thread_not_found") h.setGetError(gone());
        if (kind === "not_found") h.setGetError(gone("not_found"));
        if (kind === "archived") h.root.archivedAt = AT;
        if (kind === "deleted") h.root.deletedAt = AT;
        if (kind === "network") h.setGetError(new Error("not found or archived"));
        if (kind === "plugin_not_found") h.setGetError(gone("plugin_not_found"));
        await h.scan();
        const transient = kind === "network" || kind === "plugin_not_found";
        assert.equal(h.lock() === null, !transient);
        if (!transient) {
          assert.equal(
            h.warnings.filter((w) => w.includes("coordinator failover:")).length,
            0,
            `expected no coordinator failover warning for ${kind}, got: ${h.warnings.join("; ")}`,
          );
        }
        assert.ok(!h.calls.includes("events:" + ROOT));
        assert.ok(!h.calls.includes("stop:" + ROOT));
        assert.equal(h.handoffs().length, 0);
      });
    }
  }
});

test("PLUG-523 (C5) removes detected locks when policy, epoch or ownership changes", async (t) => {
  const changed: Record<string, (h: ReturnType<typeof harness>) => void> = {
    disabled: (h) => { h.policy.coordinatorFailover!.enabled = false; },
    removed: (h) => { delete h.policy.coordinatorFailover; },
    epoch: (h) => { h.store.metaSet("coord_failover_epoch", String(AT + 1)); },
    executor: (h) => h.store.setThreadRole(ROOT, "executor", "owner"),
    none: (h) => h.store.setThreadRole(ROOT, "none", "owner"),
    delegate: (h) => h.store.setThreadRole(ROOT, "orchestrator", "delegate"),
    delegation: (h) => {
      const row = h.store.insert({ taskKey: "FIX-1", coordinatorThreadId: "other", level: "simple", route: "simple", preset: "simple", provider: "agy" });
      h.db.prepare("UPDATE delegations SET thread_id = ? WHERE id = ?").run(ROOT, row.id);
    },
    helper: (h) => {
      const row = h.store.insertHelperChecked({ callerThreadId: "other", coordinatorThreadId: "other", preset: "simple" }, { perCaller: 1 });
      h.store.setHelperThread(row.id, ROOT);
    },
    parent: (h) => { h.root.parentThreadId = "parent"; },
    hidden: (h) => { h.root.visibility = "hidden"; },
    active: (h) => { h.root.status = "active"; },
  };
  for (const [label, set] of Object.entries(changed)) {
    await t.test(label, async (t) => {
      for (const selfStopped of [true, false]) {
        const h = harness(t);
        h.seedLock("detected", { selfStopped });
        set(h);
        await h.scan();
        assert.equal(h.lock(), null);
        assert.equal(h.handoffs().length, 0);
        assert.ok(!h.calls.includes("stop:" + ROOT));
      }
    });
  }
});

test("PLUG-523 (C5) reserves hourly capacity for transfers awaiting recovery", async (t) => {
  const h = harness(t, { maxFailoversPerHour: 1 });
  h.store.metaSet("coord_failover:thr_other", JSON.stringify({
    state: "handing-off", at: AT, detectedAt: AT, projectId: PROJECT,
    fromProvider: "codex", toProvider: "agy", role: "orchestrator",
  }));
  await h.fail();
  assert.equal(h.lock().state, "detected");
  assert.equal(h.handoffs().length, 0);
  assert.ok(!h.calls.includes("stop:" + ROOT));
  assert.equal(h.payloads("coordinator.failover_blocked").length, 0);
  h.store.metaDelete("coord_failover:thr_other");
  await h.fail();
  assert.equal(h.handoffs().length, 1);
});

test("PLUG-539 (CR2) a pack coordinator's failover moves role and binding in one write; a non-root target gets no role", async (t) => {
  const { compileRolePackFiles, installRolePackRevision } = await import("../src/role-packs.js");
  for (const isRoot of [true, false]) {
    await t.test(isRoot ? "root successor" : "parented successor", async (t) => {
      const h = harness(t);
      const md = `---\n${JSON.stringify({ id: "coord-pack", name: "Coord", description: "Synthetic", extends: "orchestrator" })}\n---\nBody.\n`;
      const compiled = compileRolePackFiles(new Map([["ROLE.md", new TextEncoder().encode(md)]]), { scope: "*" });
      assert.ok(compiled.ok);
      const { revId } = installRolePackRevision(h.store, compiled.compiled, { scope: "*", sourceKind: "test" });
      h.store.setThreadRole(ROOT, "orchestrator", "owner", { packId: "coord-pack", rev: revId });
      h.threads.set(NEXT, {
        id: NEXT, status: "idle", projectId: PROJECT, providerId: "agy", visibility: "visible",
        parentThreadId: isRoot ? null : "thr_elsewhere",
      });
      await h.fail();
      const row = h.store.threadRole(NEXT);
      if (!isRoot) {
        assert.equal(row, undefined, "no role on a target failing §9");
        assert.equal(h.lock().state, "failed");
        assert.equal(h.lock().reason, "handoff-failed");
        return;
      }
      assert.equal(row?.role, "orchestrator");
      assert.equal(row?.source, "owner");
      assert.equal(row?.role_pack, "coord-pack");
      assert.equal(row?.role_pack_rev, revId);
      const mark = h.store.handoffRoleMark(NEXT);
      assert.equal(mark?.via, "failover");
      assert.equal(mark?.rolePack, "coord-pack");
      assert.equal(mark?.rolePackRev, revId);
      const inherited = h.store.listEvents("role.inherited").map((e) => JSON.parse(e.payload));
      assert.equal(inherited.length, 1);
      assert.equal(inherited[0].rolePack, "coord-pack");
      assert.ok(h.calls.includes(`metadata:${NEXT}:orchestrator`));
      // a second pass changes nothing
      const before = JSON.stringify(h.store.threadRole(NEXT));
      await h.scan();
      assert.equal(JSON.stringify(h.store.threadRole(NEXT)), before);
      assert.equal(h.store.listEvents("role.inherited").length, 1);
    });
  }
});

test("PLUG-553 (§43.7 п.5) failover detaches predecessor without archive, preserves lineage, clears last_owner and sleeps keepalive", async (t) => {
  const h = harness(t);
  h.store.metaSet("handoff_role:" + ROOT, JSON.stringify({
    via: "failover", source: "thr_grandparent", role: "orchestrator", at: AT - 120_000, listChecked: true,
  }));
  h.store.metaSet("last_owner_thread_id", ROOT);
  h.store.metaSet("last_owner_message_at", String(AT - 5_000));
  h.store.keepAliveUpsert({
    thread_id: ROOT,
    role: "orchestrator",
    project_id: PROJECT,
    mode: "warm",
    warm_since: AT - 60_000,
    last_human_turn_at: AT - 5_000,
    ping_in_flight: 1,
  }, AT - 5_000);

  await h.fail();

  assert.equal(h.store.threadRole(ROOT)?.role, "none");
  assert.equal(h.store.threadRole(ROOT)?.source, "delegate");
  assert.equal(h.store.isRoleDetached(ROOT), true);
  assert.equal(h.store.roleExplicitlyRemoved(ROOT), true);
  assert.equal(h.store.handoffInherited(ROOT), false);
  assert.equal(h.store.handoffRoleMark(ROOT)?.via, "failover");
  assert.equal(h.store.handoffRoleMark(ROOT)?.source, "thr_grandparent");
  assert.deepEqual(h.store.coordinatorLineage(NEXT), [NEXT, ROOT, "thr_grandparent"]);
  assert.equal(h.store.metaGet("last_owner_thread_id"), undefined);
  assert.equal(h.store.metaGet("last_owner_message_at"), undefined);
  assert.notEqual(h.store.metaGet("role_removed:" + ROOT), undefined);
  assert.ok(h.calls.includes("metadata-remove:" + ROOT + ":role,rolePack"));
  assert.ok(h.calls.includes("afterRoleWrite:" + ROOT + ":none:failover"));
  const ka = h.store.keepAliveGet(ROOT);
  assert.equal(ka?.mode, "asleep");
  assert.equal(ka?.last_human_turn_at, null);
  assert.equal(ka?.warm_since, null);
  assert.equal(ka?.ping_in_flight, 0);
  assert.ok(!h.calls.includes("keepalive-compact"));
  assert.ok(!h.calls.includes("keepalive-send"));
  const [payload] = h.payloads();
  assert.equal(payload.detached, true);
  assert.equal(payload.liveChildren, 0);
  assert.equal("archived" in payload, false);

  // Subsequent coordinatorPass / notifyCoordinator must send 0 messages to detached ROOT.
  const leftover = h.store.insert({
    taskKey: "FIX-99", coordinatorThreadId: ROOT, projectId: PROJECT,
    level: "simple", route: "simple", preset: "simple", provider: "agy",
  });
  h.db.prepare("UPDATE delegations SET status = 'done', finished_at = ?, updated_at = ? WHERE id = ?")
    .run(AT, AT, leftover.id);
  h.sends.length = 0;
  await h.watchdog.checkTimers();
  assert.equal(h.sends.filter((s) => s.threadId === ROOT).length, 0);
});

test("PLUG-553 (§43.7 п.5) transient updatePluginMetadata error on T_bad blocks with intermediate-cleanup-failed", async (t) => {
  const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] });
  const interim = "thr_interim_err";
  h.threads.set(interim, {
    id: interim, status: "idle", projectId: PROJECT, providerId: "agy",
    createdAt: AT, visibility: "visible", parentThreadId: null,
  });
  h.setMetadataError((tid) => (tid === interim ? new Error("transient rpc timeout") : undefined));
  h.setHandoff(async () => {
    h.history.unshift({
      sourceThreadId: ROOT, targetThreadId: interim, at: AT, targetProvider: "agy", verification: "failed",
    });
    return ok();
  });
  await h.fail();
  assert.equal(h.handoffs().length, 1);
  assert.equal(h.lock().state, "failed");
  assert.equal(h.lock().reason, "intermediate-cleanup-failed");
  assert.equal(h.payloads("coordinator.failover_blocked").length, 1);
});

test("PLUG-553 (§43.7 п.5) recovery on step 7.4 skips duplicate role.manual when role is already none", async (t) => {
  const h = harness(t);
  h.seedLock("handing-off", {
    detectedAt: AT - 60_000, toProvider: "agy", model: "model", effort: "high", selfStopped: true, role: "orchestrator",
  });
  h.history.push({ sourceThreadId: ROOT, targetThreadId: NEXT, at: AT });
  h.root.status = "idle";
  h.store.setRoleManual(ROOT, "none", "watchdog", "delegate");
  const manualBefore = h.store.listEvents("role.manual").length;
  h.restart();
  await h.scan();
  assert.equal(h.store.listEvents("role.manual").length, manualBefore);
  assert.equal(h.payloads().length, 1);
  assert.equal(h.payloads()[0]?.detached, true);
  assert.equal(h.lock().state, "done");
});

test("PLUG-553 (§43.7 п.5) child appearing after step 7.3 still detaches and sends wd.coordFailoverChildrenLeft push", async (t) => {
  let listCount = 0;
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  t.after(() => db.close());
  const store = new DelegationStore(db);
  const copies = new CoordinatorWorktreeStore(db);
  const policy: Policy = {
    version: 1, levels: {}, routes: {},
    coordinatorFailover: {
      enabled: true, cooldownMinutes: 30, maxFailoversPerHour: 2,
      chain: [{ provider: "agy" }],
    },
  };
  store.setThreadRole(ROOT, "orchestrator", "owner");
  noteCoordinatorFailoverPolicy(store, policy, AT);
  const pushes: string[] = [];
  const wd = createWatchdog({
    store,
    coordinatorWorktreeStore: copies,
    afterRoleWrite(input) {
      if (input.role === "none") store.metaSet(`role_removed:${input.threadId}`, String(AT));
    },
    now: () => AT,
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
    dispatch: async () => { throw new Error("unexpected"); },
    finalize: async () => { throw new Error("unexpected"); },
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    threads: {
      get: async ({ threadId }) => ({
        id: threadId, status: threadId === NEXT ? "idle" : "error", projectId: PROJECT, providerId: "codex",
        createdAt: AT - 60_000, visibility: "visible", parentThreadId: null,
      }),
      events: { list: async ({ threadId }) =>
        threadId === NEXT ? CLEAN_TURN : [event("provider/error", AT, { message: QUOTA })] },
      queuedMessages: { list: async () => [] },
      send: async () => ({}),
      output: async () => ({ output: "Handoff accepted." }),
      update: async () => ({}),
      updatePluginMetadata: async () => {},
      stop: async () => {},
      list: async ({ parentThreadId }) => {
        if (parentThreadId !== ROOT) return [];
        listCount++;
        return listCount === 1
          ? []
          : [{ id: "thr_late_child", parentThreadId: ROOT, visibility: "hidden" }];
      },
    },
    bbCli: {
      run: async (args) => {
        if (args[0] === "handoff" && args[1] !== "list") return ok();
        if (args.join(" ") === "handoff list --json") {
          return ok({ handoffs: [{ sourceThreadId: ROOT, targetThreadId: NEXT, at: AT, targetProvider: "agy" }] });
        }
        if (args[0] === "push-notifications") {
          const bodyIdx = args.indexOf("--body");
          if (bodyIdx >= 0) pushes.push(args[bodyIdx + 1] ?? "");
          return ok();
        }
        return ok();
      },
    },
  });
  await wd.onThreadFailed(
    { id: ROOT, status: "error", projectId: PROJECT, providerId: "codex", visibility: "visible", parentThreadId: null },
    QUOTA,
  );
  await setImmediate();
  assert.equal(store.threadRole(ROOT)?.role, "none");
  assert.equal(store.threadRole(ROOT)?.source, "delegate");
  const [payload] = store.listEvents("coordinator.failover").map((e) => JSON.parse(e.payload));
  assert.equal(payload.detached, true);
  assert.equal(payload.liveChildren, 1);
  assert.equal(payload.reason, "quota");
  assert.equal("archived" in payload, false);
  assert.deepEqual(pushes, [T_RU("wd.coordFailoverChildrenLeft")]);
});

test("PLUG-557 (§46.3 п.3/5): failover updatePluginMetadata treats thread_not_found and legacy not_found as gone without warning; plugin_not_found stays transient", async (t) => {
  for (const goneCode of ["thread_not_found", "not_found"] as const) {
    await t.test(`step 7.4 finishCoordinatorFailover ignores ${goneCode}`, async (t) => {
      const h = harness(t);
      h.setMetadataError((tid) => (tid === ROOT ? gone(goneCode) : undefined));
      await h.fail();
      assert.equal(h.lock()?.state, "done");
      assert.equal(h.payloads("coordinator.failover").length, 1);
      assert.equal(
        h.warnings.filter((w) => w.includes("coordinator failover")).length,
        0,
        `expected no coordinator failover warning, got: ${h.warnings.join("; ")}`,
      );
    });

    await t.test(`step 6.5 intermediate successor cleanup ignores ${goneCode}`, async (t) => {
      const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] });
      const interim = "thr_interim_gone_" + goneCode;
      h.threads.set(interim, {
        id: interim, status: "idle", projectId: PROJECT, providerId: "agy",
        createdAt: AT, visibility: "visible", parentThreadId: null,
      });
      h.setMetadataError((tid) => (tid === interim ? gone(goneCode) : undefined));
      let attempt = 0;
      h.setHandoff(async (provider) => {
        attempt++;
        if (attempt === 1) {
          h.history.unshift({
            sourceThreadId: ROOT, targetThreadId: interim, at: AT, targetProvider: provider, verification: "failed",
          });
        } else {
          h.history.unshift({
            sourceThreadId: ROOT, targetThreadId: NEXT, at: AT, targetProvider: provider,
          });
        }
        return ok();
      });
      await h.fail();
      assert.equal(h.lock()?.state, "done");
      assert.equal(h.payloads("coordinator.failover_blocked").length, 0);
      assert.equal(
        h.warnings.filter((w) => w.includes("coordinator failover")).length,
        0,
        `expected no coordinator failover warning, got: ${h.warnings.join("; ")}`,
      );
    });
  }

  await t.test("step 6.5 intermediate successor cleanup treats plugin_not_found as transient failure", async (t) => {
    const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] });
    const interim = "thr_interim_plugin_404";
    h.threads.set(interim, {
      id: interim, status: "idle", projectId: PROJECT, providerId: "agy",
      createdAt: AT, visibility: "visible", parentThreadId: null,
    });
    h.setMetadataError((tid) => (tid === interim ? gone("plugin_not_found") : undefined));
    h.setHandoff(async () => {
      h.history.unshift({
        sourceThreadId: ROOT, targetThreadId: interim, at: AT, targetProvider: "agy", verification: "failed",
      });
      return ok();
    });
    await h.fail();
    assert.equal(h.lock()?.state, "failed");
    assert.equal(h.lock()?.reason, "intermediate-cleanup-failed");
    assert.equal(h.payloads("coordinator.failover_blocked").length, 1);
  });
});

// ── PLUG-623 §55.5 (R9, R12): coordinator failover on rejected entry ────

test("PLUG-623 §55.5 (R9): coordinator in error with rejected entry and rate-limit triggers detected lock and handoff", async (t) => {
  const descJournal = (at: number): WatchdogThreadEvent[] => [
    event("provider/error", at, { errorInfo: { category: "rate-limit" } }, 6),
    event("system/error", at, { code: "thread_command_failed", message: "Thread command failed", detail: "send refused" }, 5),
    event("client/turn/rejected", at, { requestId: "req-1", reason: "rejected", message: "send refused" }, 4),
    event("client/turn/requested", at, { requestId: "req-1" }, 3),
    event("turn/completed", AT - 10, { status: "completed" }, 2),
    event("turn/started", AT - 20, undefined, 1),
  ];

  await t.test("without live signal", async (t) => {
    const h = harness(t);
    h.setJournal(descJournal(AT));
    await h.scan();
    assert.ok(h.lock() !== null);
    assert.equal(h.handoffs().length, 1);
    assert.equal(h.lock()?.state, "done");
  });

  await t.test("with turn.failed without category or quota text", async (t) => {
    const h = harness(t);
    h.setJournal(descJournal(AT));
    await h.watchdog.onTurnFailed({ threadId: ROOT, errorInfo: { category: null } });
    await setImmediate();
    assert.ok(h.lock() !== null);
    assert.equal(h.handoffs().length, 1);
    assert.equal(h.lock()?.state, "done");
  });
});

test("PLUG-623 §55.5 (R12): selfStopped detected lock clears on new clean turn, stays when followed by rejected entry", async (t) => {
  await t.test("new clean turn clears lock", async (t) => {
    const h = harness(t);
    h.seedLock("detected", { selfStopped: true });
    h.root.status = "idle";
    h.setJournal([
      event("turn/completed", AT + 10_000, { status: "completed" }, 2),
      event("turn/started", AT + 5_000, undefined, 1),
    ]);
    await h.scan();
    assert.equal(h.lock(), null);
    assert.equal(h.handoffs().length, 0);
  });

  await t.test("new clean turn followed by rejected entry keeps lock", async (t) => {
    const h = harness(t);
    h.seedLock("detected", { selfStopped: true });
    h.root.status = "idle";
    h.setJournal([
      event("system/error", AT + 20_000, { code: "thread_command_failed", message: "Thread command failed", detail: "send refused" }, 5),
      event("client/turn/rejected", AT + 20_000, { requestId: "req-1", reason: "rejected", message: "send refused" }, 4),
      event("client/turn/requested", AT + 20_000, { requestId: "req-1" }, 3),
      event("turn/completed", AT + 10_000, { status: "completed" }, 2),
      event("turn/started", AT + 5_000, undefined, 1),
    ]);
    await h.scan();
    assert.notEqual(h.lock(), null);
    assert.equal(h.handoffs().length, 1);
  });
});

// ── PLUG-638 §5.7 п.6 (R1–R8): candidate recheck uses project policy ────

function projectPolicy(config: Partial<CoordinatorFailoverConfig>): Policy {
  return {
    version: 1,
    levels: {},
    routes: {},
    coordinatorFailover: {
      enabled: true,
      cooldownMinutes: 30,
      maxFailoversPerHour: 2,
      chain: [{ provider: "agy", model: "gemini-4-neon", effort: "high" }],
      ...config,
    },
  };
}

function projectLoad(policy: Policy | null) {
  return {
    policy,
    errors: policy ? [] : [{ path: "coordinatorFailover", message: "invalid project layer" }],
    warnings: [],
    unavailableRoutes: [],
    projectId: PROJECT,
    source: "project" as const,
  };
}

test("PLUG-638 §5.7 п.6 (R1–R8): transferCoordinator rechecks candidates and cooldown by project policy", async (t) => {
  const onlyProject = (requested: Array<string | null | undefined>) => {
    assert.ok(requested.length > 0, "expected loadPolicyForProject to be called");
    assert.deepEqual([...new Set(requested)], [PROJECT]);
  };

  await t.test("R1: global has no coordinatorFailover block, project has agy", async (t) => {
    const requested: Array<string | null | undefined> = [];
    const proj = projectPolicy({ chain: [{ provider: "agy" }] });
    const h = harness(t, undefined, {
      loadPolicyForProject: async (pid) => {
        requested.push(pid);
        return projectLoad(proj);
      },
    });
    delete h.policy.coordinatorFailover;
    await h.fail();
    assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy"]);
    assert.equal(h.lock()?.state, "done");
    assert.equal(h.payloads("coordinator.failover").length, 1);
    assert.equal(h.payloads("coordinator.failover_blocked").length, 0);
    onlyProject(requested);
  });

  await t.test("R2: global has claude-code, project has agy", async (t) => {
    const requested: Array<string | null | undefined> = [];
    const proj = projectPolicy({ chain: [{ provider: "agy" }] });
    const h = harness(t, { chain: [{ provider: "claude-code" }] }, {
      loadPolicyForProject: async (pid) => {
        requested.push(pid);
        return projectLoad(proj);
      },
    });
    await h.fail();
    assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy"]);
    assert.equal(h.lock()?.state, "done");
    onlyProject(requested);
  });

  await t.test("R3: cooldownMinutes uses project value (45m) instead of global (30m)", async (t) => {
    const requested: Array<string | null | undefined> = [];
    const proj = projectPolicy({ cooldownMinutes: 45, chain: [{ provider: "agy" }] });
    const h = harness(t, { cooldownMinutes: 30, chain: [{ provider: "agy" }] }, {
      loadPolicyForProject: async (pid) => {
        requested.push(pid);
        return projectLoad(proj);
      },
    });
    await h.fail();
    assert.equal(h.lock()?.state, "done");
    assert.equal(h.store.isHeld("coordinator-failover:codex", AT + 45 * 60_000 - 1, "quota"), true);
    assert.equal(h.store.isHeld("coordinator-failover:codex", AT + 45 * 60_000, "quota"), false);
    onlyProject(requested);
  });

  await t.test("R4: global disabled, project has agy then claude-code; first handoff fails with exit code 1", async (t) => {
    const requested: Array<string | null | undefined> = [];
    const proj = projectPolicy({ chain: [{ provider: "agy" }, { provider: "claude-code" }] });
    const h = harness(t, { enabled: false }, {
      loadPolicyForProject: async (pid) => {
        requested.push(pid);
        return projectLoad(proj);
      },
    });
    h.setHandoff(async (provider) => {
      if (provider === "agy") return failed();
      h.history.unshift({ sourceThreadId: ROOT, targetThreadId: NEXT, at: h.now(), targetProvider: provider });
      return ok();
    });
    await h.fail();
    assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy", "claude-code"]);
    assert.equal(h.lock()?.state, "done");
    onlyProject(requested);
  });

  for (const mode of ["drop-candidate", "disable", "invalid-null"] as const) {
    await t.test(`R5 (${mode}): project policy change during failed first handoff stops second candidate`, async (t) => {
      const requested: Array<string | null | undefined> = [];
      let currentProj: Policy | null = projectPolicy({ chain: [{ provider: "agy" }, { provider: "claude-code" }] });
      const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] }, {
        loadPolicyForProject: async (pid) => {
          requested.push(pid);
          return projectLoad(currentProj);
        },
      });
      h.setHandoff(async () => {
        if (mode === "drop-candidate") {
          currentProj = projectPolicy({ chain: [{ provider: "agy" }] });
        } else if (mode === "disable") {
          currentProj = projectPolicy({ enabled: false, chain: [{ provider: "agy" }, { provider: "claude-code" }] });
        } else {
          currentProj = null;
        }
        return failed();
      });
      await h.fail();
      assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy"]);
      assert.equal(h.lock()?.state, "failed");
      assert.equal(h.lock()?.reason, "handoff-failed");
      assert.equal(h.lock()?.selfStopped, true);
      onlyProject(requested);
    });
  }

  await t.test("R6: global disabled, project has agy; reconcile resumes detected selfStopped idle lock", async (t) => {
    const requested: Array<string | null | undefined> = [];
    const proj = projectPolicy({ chain: [{ provider: "agy" }] });
    const h = harness(t, { enabled: false }, {
      loadPolicyForProject: async (pid) => {
        requested.push(pid);
        return projectLoad(proj);
      },
    });
    h.seedLock("detected", { selfStopped: true });
    h.root.status = "idle";
    h.setJournal([]);
    await h.scan();
    assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy"]);
    assert.equal(h.lock()?.state, "done");
    onlyProject(requested);
  });

  await t.test("R7: project policy becomes null during threads.stop -> fail-closed no-candidate", async (t) => {
    const requested: Array<string | null | undefined> = [];
    let currentProj: Policy | null = projectPolicy({ chain: [{ provider: "agy" }] });
    const h = harness(t, { chain: [{ provider: "agy" }] }, {
      loadPolicyForProject: async (pid) => {
        requested.push(pid);
        return projectLoad(currentProj);
      },
    });
    h.setBeforeStop(async () => {
      currentProj = null;
    });
    await h.fail();
    assert.equal(h.handoffs().length, 0);
    assert.equal(h.lock()?.state, "failed");
    assert.equal(h.lock()?.reason, "no-candidate");
    assert.equal(h.lock()?.selfStopped, true);
    assert.equal(h.payloads("coordinator.failover_blocked").length, 1);
    onlyProject(requested);
  });
});

// ── PLUG-643 §59 (F1–F43): hand over after the first clean turn ─────────

const SECOND = "thr_demo_second";
const WORKER = "thr_demo_worker";
const CHILD = "thr_demo_child";
const MINUTE = 60_000;
const TWO = [{ provider: "agy" }, { provider: "claude-code" }];
const HOLD = "coordinator-failover:agy";
type Harness = ReturnType<typeof harness>;

const started = (at = AT) => event("turn/started", at, undefined, 1);
const cleanTurn = (at: number) => [event("turn/completed", at, { status: "completed" }, 2), started(at - 1)];
const failedTurn = (at: number, text: string, category?: string) => [
  event("provider/error", at, { message: text, ...(category ? { errorInfo: { category } } : {}) }, 2), started(at - 1),
];

function addThread(h: Harness, id: string, extra: Partial<WatchdogThreadDto> = {}): WatchdogThreadDto {
  const dto: WatchdogThreadDto = {
    id, status: "idle", projectId: PROJECT, providerId: "agy",
    createdAt: AT, visibility: "visible", parentThreadId: null, ...extra,
  };
  h.threads.set(id, dto);
  return dto;
}
const running = (h: Harness, id = NEXT) => {
  h.threads.get(id)!.status = "active";
  h.ownJournals.set(id, [started(h.now())]);
};
const clean = (h: Harness, id = NEXT) => {
  h.threads.get(id)!.status = "idle";
  h.ownJournals.set(id, cleanTurn(h.now()));
};
const broken = (h: Harness, text: string, category?: string, id = NEXT) => {
  h.threads.get(id)!.status = "error";
  h.ownJournals.set(id, failedTurn(h.now(), text, category));
};
const idle = async (h: Harness, id = NEXT) => {
  await h.watchdog.onThreadIdle(h.threads.get(id)!);
  await setImmediate();
};
const threadFailed = async (h: Harness, error: string | null, id = NEXT) => {
  await h.watchdog.onThreadFailed(h.threads.get(id)!, error);
  await setImmediate();
};
/** One successor per `bb handoff`, in order. */
const successors = (h: Harness, ids: string[]) => {
  let index = 0;
  h.setHandoff(async (provider) => {
    const target = ids[index++]!;
    h.history.unshift({ sourceThreadId: ROOT, targetThreadId: target, at: h.now(), targetProvider: provider });
    return ok();
  });
};
/** The successor exists and its first turn is still running. */
async function waiting(t: TestContext, config?: Partial<CoordinatorFailoverConfig>, deps?: Partial<WatchdogDeps>) {
  const h = harness(t, config, { deps });
  running(h);
  await h.fail();
  assert.equal(h.lock()?.state, "handing-off", h.warnings.join("\n"));
  assert.equal(h.lock()?.targetThreadId, NEXT);
  return h;
}
/** One row of every kind of work, plus a child thread and a worktree. */
function giveWork(h: Harness, owner = ROOT) {
  const delegation = h.store.insert({
    taskKey: "DEMO-1", coordinatorThreadId: owner, projectId: PROJECT,
    level: "simple", route: "simple", preset: "simple", provider: "agy",
  });
  const release = h.store.insertRelease({
    taskKey: "DEMO-2", coordinatorThreadId: owner, projectId: PROJECT, repoPath: "/tmp/repo",
    branch: "DEMO-2", targetAction: "pr", targetBranch: "main",
  });
  const helper = h.store.insertHelperChecked({
    callerThreadId: owner, coordinatorThreadId: owner, projectId: PROJECT, preset: "simple",
  }, { perCaller: 1 });
  h.store.insertTask({
    taskKey: "DEMO-3", projectId: PROJECT, coordinatorThreadId: owner, route: "feature", level: "simple",
  }, AT);
  const copy = h.copies.register({ coordinatorThreadId: owner, projectId: PROJECT, envId: "env_demo" }, AT);
  addThread(h, CHILD, { parentThreadId: owner, visibility: "hidden" });
  return {
    owners: () => [
      h.store.get(delegation.id)?.coordinator_thread_id, h.store.getRelease(release.id)?.coordinator_thread_id,
      h.store.helper(helper.id)?.coordinator_thread_id, h.store.getTask("DEMO-3")?.coordinator_thread_id,
      h.copies.byId(copy.id)?.coordinator_thread_id, h.threads.get(CHILD)?.parentThreadId,
    ],
    delegation, release, copy,
  };
}
const all = (owner: string) => Array(6).fill(owner);
const BLOCKED = "coordinator.failover_blocked";
const REJECTED = "coordinator.failover_successor_failed";
const pushes = (h: Harness) => h.calls.filter((call) => call === "push").length;

test("PLUG-643 F1–F3: the source keeps role and work until the successor's first clean turn", async (t) => {
  for (const by of ["event", "reconcile"] as const) {
    await t.test(by, async (t) => {
      const h = harness(t);
      const work = giveWork(h);
      running(h);
      await h.fail();
      assert.equal(h.lock().state, "handing-off");
      assert.equal(h.lock().targetThreadId, NEXT);
      assert.equal(h.lock().targetAt, AT);
      assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
      assert.deepEqual(work.owners(), all(ROOT));
      assert.equal(h.payloads().length, 0);
      assert.equal(h.sends.length, 0);

      h.advance(MINUTE);
      clean(h);
      h.ownHooks.send = (id) => {
        assert.equal(id, NEXT);
        assert.deepEqual(work.owners(), all(NEXT), "the message comes after the work");
      };
      if (by === "event") await idle(h);
      else await h.scan();
      assert.equal(h.lock().state, "done", h.warnings.join("\n"));
      assert.equal(h.lock().confirmedAt, AT + MINUTE);
      assert.deepEqual(work.owners(), all(NEXT));
      assert.equal(h.store.threadRole(ROOT)?.role, "none");
      assert.equal(h.payloads().length, 1);
      assert.deepEqual(h.sends, [{
        threadId: NEXT, text: "[orchestrator] " + T_RU("wd.coordFailoverReady", { delegations: 1, releases: 1 }),
      }]);
      await h.scan();
      assert.equal(h.sends.length, 1);
      assert.equal(h.handoffs().length, 1);
    });
  }
  await t.test("a transient send error keeps the record and is retried", async (t) => {
    const h = await waiting(t);
    clean(h);
    h.ownHooks.send = () => { throw new Error("network"); };
    await h.scan();
    assert.equal(h.lock().state, "handing-off");
    assert.equal(h.payloads().length, 0);
    h.ownHooks.send = undefined;
    await h.scan();
    assert.equal(h.lock().state, "done");
    assert.equal(h.sends.length, 1);
    assert.equal(h.handoffs().length, 1);
  });
});

test("PLUG-643 F4: a turn finished while the server was down past the ceiling is a success", async (t) => {
  const h = await waiting(t);
  clean(h);
  h.advance(3 * 60 * MINUTE);
  h.restart();
  await h.scan();
  assert.equal(h.lock().state, "done");
  assert.equal(h.handoffs().length, 1);
  assert.equal(h.payloads(REJECTED).length, 0);
});

test("PLUG-643 F5: an inconclusive first turn waits, a later clean one succeeds", async (t) => {
  const cases: Record<string, (h: Harness) => void> = {
    interrupted: (h) => h.ownJournals.set(NEXT, [event("turn/completed", AT, { status: "interrupted" }, 2), started()]),
    "no turn/completed": (h) => h.ownJournals.set(NEXT, [event("item/agentMessage/delta", AT, undefined, 2), started()]),
    "empty answer": (h) => h.answers.set(NEXT, " "),
    "unread answer": (h) => h.answers.set(NEXT, new Error("network")),
    "unread journal": (h) => h.ownJournals.set(NEXT, new Error("network")),
    "transient threads.get": (h) => h.ownGetErrors.set(NEXT, new Error("not found or archived")),
  };
  for (const [label, set] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      const h = await waiting(t);
      clean(h);
      set(h);
      await idle(h);
      await h.scan();
      assert.equal(h.lock().state, "handing-off");
      assert.equal(h.lock().targetOutcome, undefined);
      assert.ok(!h.calls.includes("stop:" + NEXT));
      h.answers.clear();
      h.ownGetErrors.clear();
      clean(h);
      await h.scan();
      assert.equal(h.lock().state, "done");
    });
  }
});

test("PLUG-643 F6–F7: the first turn has 15 minutes, a working successor has no limit", async (t) => {
  await t.test("F6", async (t) => {
    const h = await waiting(t);
    h.advance(COORD_FAILOVER_FIRST_TURN_MS - 1_000);
    await h.scan();
    assert.equal(h.lock().state, "handing-off");
    h.advance(1_000);
    await h.scan();
    assert.equal(h.lock().state, "failed");
    assert.equal(h.lock().reason, "first-turn-timeout");
    assert.deepEqual(h.lock().skipCandidates, [{ provider: "agy", model: "gemini-4-neon" }]);
    assert.equal(h.payloads(REJECTED)[0]?.reason, "first-turn-timeout");
  });
  await t.test("F7", async (t) => {
    const h = await waiting(t);
    h.ownJournals.set(NEXT, [event("turn/started", AT + 5, undefined, 3), ...cleanTurn(AT + 2)]);
    h.advance(16 * MINUTE);
    await h.scan();
    assert.equal(h.lock().state, "handing-off");
    assert.equal(h.payloads(REJECTED).length, 0);
    clean(h);
    await h.scan();
    assert.equal(h.lock().state, "done");
  });
});

test("PLUG-643 F8: records of the previous version are carried on", async (t) => {
  const old = { toProvider: "agy", selfStopped: true };
  await t.test("already rebound", async (t) => {
    const h = harness(t);
    running(h);
    h.root.status = "idle";
    h.history.push({ sourceThreadId: ROOT, targetThreadId: NEXT, at: AT });
    h.seedLock("handing-off", {
      ...old, targetThreadId: NEXT, rebound: { delegations: 0, releases: 0, helpers: 0, tasks: 0, worktrees: 0 },
    });
    await h.scan();
    assert.equal(h.lock().state, "done");
    assert.equal(h.handoffs().length, 0);
  });
  await t.test("without new fields", async (t) => {
    const h = harness(t);
    running(h);
    h.root.status = "idle";
    h.history.push({ sourceThreadId: ROOT, targetThreadId: NEXT, at: AT });
    h.seedLock("handing-off", old);
    await h.scan();
    assert.equal(h.lock().state, "handing-off");
    assert.equal(h.lock().targetThreadId, NEXT);
    assert.equal(h.lock().targetAt, AT);
    assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
    clean(h);
    await h.scan();
    assert.equal(h.lock().state, "done");
    assert.equal(h.handoffs().length, 0);
  });
});

test("PLUG-643 F9: the take-over rules survive the 1500-character cut in both languages", async (t) => {
  const T_EN = createT("en");
  for (const [lang, translate, rules, ready] of [
    ["ru", T_RU, /Не раздавай, не вливай и не выкладывай: дела перейдут к тебе после этого хода/, /раздач — 3, выкладок — 2/],
    ["en", T_EN, /Do not delegate, merge or release: the work becomes yours after this turn/, /delegations: 3, releases: 2/],
  ] as const) {
    await t.test(lang, async (t) => {
      const h = harness(t, undefined, { deps: {
        t: translate, handoffPath: () => "/tmp/" + "nested-folder/".repeat(60) + "HANDOFF.md",
      } });
      for (let i = 0; i < 10; i++) {
        h.store.insert({
          taskKey: `DEMOLONGPREFIX${"X".repeat(80)}-${i}`, coordinatorThreadId: ROOT, projectId: PROJECT,
          level: "simple", route: "simple", preset: "simple", provider: "agy",
        });
      }
      running(h);
      await h.fail(QUOTA + " " + "detail ".repeat(100));
      const text = h.handoffs()[0]!.args.at(-1)!;
      assert.equal(text.length, 1500);
      assert.match(text, rules);
      assert.match(translate("wd.coordFailoverReady", { delegations: 3, releases: 2 }), ready);
    });
  }
});

test("PLUG-643 F10: a quota on the first turn holds the provider and moves on to the next candidate", async (t) => {
  const h = harness(t, { chain: TWO });
  const work = giveWork(h);
  successors(h, [NEXT, SECOND]);
  addThread(h, SECOND, { providerId: "claude-code" });
  h.store.setThreadRole(NEXT, "orchestrator", "owner");
  running(h);
  await h.fail();
  broken(h, "usage limit reached", "rate-limit");
  await threadFailed(h, "usage limit reached");
  assert.deepEqual(h.handoffs().map(({ args }) => args[3]), ["agy", "claude-code"], h.warnings.join("\n"));
  assert.equal(h.store.threadRole(NEXT)?.role, "none");
  assert.equal(h.store.roleExplicitlyRemoved(NEXT), true);
  assert.equal(h.store.isHeld(HOLD, h.now(), "quota"), true);
  assert.equal(h.lock().state, "done");
  assert.equal(h.lock().targetThreadId, SECOND);
  assert.deepEqual(work.owners(), all(SECOND));
  assert.ok(h.handoffs()[1]!.args.at(-1)!.includes(QUOTA), "the second candidate gets the original cause");
  assert.deepEqual(h.payloads(REJECTED).map(({ at: _at, event: _event, version: _version, ...rest }) => rest), [{
    projectId: PROJECT, project: PROJECT, role: "orchestrator", fromThreadId: ROOT, toThreadId: NEXT,
    toProvider: "agy", reason: "first-turn-quota",
  }]);
  assert.equal(h.payloads(BLOCKED).length, 0);
});

test("PLUG-643 F11: every source of the successor's quota is recognised", async (t) => {
  const cases: Record<string, (h: Harness) => Promise<void>> = {
    "journal category": async (h) => { broken(h, "send refused", "rate-limit"); await h.scan(); },
    "thread.failed text": async (h) => {
      h.threads.get(NEXT)!.status = "error";
      await threadFailed(h, "usage limit reached");
    },
    "turn.failed category": async (h) => {
      h.threads.get(NEXT)!.status = "error";
      await h.watchdog.onTurnFailed({ threadId: NEXT, errorInfo: { category: "billing" } });
      await setImmediate();
    },
    "rejected start": async (h) => {
      h.threads.get(NEXT)!.status = "idle";
      h.ownJournals.set(NEXT, [event("client/turn/rejected", AT, { message: "usage limit reached" })]);
      await idle(h);
    },
    "late provider/error": async (h) => {
      h.threads.get(NEXT)!.status = "error";
      const first = [event("system/error", AT, { message: "thread stopped" }, 2), started()];
      h.ownJournals.set(NEXT, first);
      h.ownHooks.sleep = () => h.ownJournals.set(NEXT, [
        event("provider/error", AT + 1_000, { errorInfo: { category: "rate-limit" } }, 3), ...first,
      ]);
      await threadFailed(h, "provider crashed");
    },
  };
  for (const [label, act] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      const h = await waiting(t);
      await act(h);
      assert.equal(h.lock().state, "failed");
      assert.equal(h.lock().reason, "first-turn-quota");
      assert.equal(h.store.isHeld(HOLD, h.now(), "quota"), true);
    });
  }
});

test("PLUG-643 F12: the hold of the successor's provider follows the refusal text and is never probed", async (t) => {
  for (const [text, kind, until] of [
    ["usage limit reached", "short", 30 * MINUTE],
    ["usage limit reached. Resets in 2h", "reset", 121 * MINUTE],
    ["weekly individual quota reached", "long", 90 * MINUTE],
  ] as const) {
    await t.test(kind, async (t) => {
      const h = await waiting(t);
      h.policy.timing = { longQuotaHoldMinutes: 90 };
      broken(h, text);
      await h.scan();
      const hold = h.store.getHold(HOLD, h.now(), "quota");
      assert.equal(hold?.kind, kind);
      assert.equal(hold?.until, AT + until);
      assert.equal(hold?.probe_at, null);
    });
  }
});

test("PLUG-643 F13: a failure without a quota excludes the candidate, not its provider", async (t) => {
  const cases: Record<string, (h: Harness) => void> = {
    error: (h) => broken(h, "provider crashed"),
    "rejected start": (h) => {
      h.threads.get(NEXT)!.status = "idle";
      h.ownJournals.set(NEXT, [event("client/turn/rejected", AT, { message: "send refused" })]);
    },
    "refusal answer": (h) => {
      clean(h);
      h.answers.set(NEXT, "You do not have a valid license of this product (#3501)");
    },
  };
  for (const [label, set] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      const chain = [{ provider: "agy", model: "demo-a" }, { provider: "agy", model: "demo-b" }];
      const h = harness(t, { chain });
      successors(h, [NEXT, SECOND]);
      addThread(h, SECOND);
      running(h);
      await h.fail();
      h.advance(1);
      set(h);
      await h.scan();
      assert.equal(h.payloads(REJECTED)[0]?.reason, "first-turn-failed");
      assert.equal(h.store.isHeld(HOLD, h.now(), "quota"), false);
      assert.deepEqual(h.lock().skipCandidates, [chain[0]]);
      assert.deepEqual(h.handoffs().map(({ args }) => args[5]), ["demo-a", "demo-b"]);
      assert.equal(h.lock().state, "done");
      assert.equal(h.lock().targetThreadId, SECOND);
    });
  }
});

test("PLUG-643 F14–F15: a queued provider retry delays a plain error and never a quota", async (t) => {
  await t.test("F14", async (t) => {
    const h = await waiting(t);
    broken(h, "provider crashed");
    h.ownRetries.add(NEXT);
    await threadFailed(h, "provider crashed");
    assert.equal(h.lock().state, "handing-off");
    assert.equal(h.lock().targetOutcome, undefined);
    h.ownRetries.clear();
    clean(h);
    await idle(h);
    assert.equal(h.lock().state, "done");
  });
  await t.test("F15", async (t) => {
    const h = await waiting(t);
    broken(h, "usage limit reached");
    h.ownRetries.add(NEXT);
    await threadFailed(h, "usage limit reached");
    assert.equal(h.lock().reason, "first-turn-quota");
    const cancel = h.calls.indexOf("retry-cancel:" + NEXT);
    assert.ok(cancel !== -1 && cancel < h.calls.indexOf("stop:" + NEXT));
  });
});

test("PLUG-643 F16: a missing, deleted or archived successor is dropped without a stop", async (t) => {
  for (const kind of ["missing", "deleted", "archived"] as const) {
    await t.test(kind, async (t) => {
      const h = harness(t, { chain: TWO });
      successors(h, [NEXT, SECOND]);
      addThread(h, SECOND);
      running(h);
      await h.fail();
      if (kind === "missing") h.threads.delete(NEXT);
      if (kind === "deleted") h.threads.get(NEXT)!.deletedAt = AT;
      if (kind === "archived") h.threads.get(NEXT)!.archivedAt = AT;
      await h.scan();
      assert.equal(h.payloads(REJECTED)[0]?.reason, "successor-gone");
      assert.ok(!h.calls.includes("stop:" + NEXT));
      assert.equal(h.store.threadRole(NEXT)?.role, "none");
      assert.equal(h.lock().state, "done");
      assert.equal(h.lock().targetThreadId, SECOND);
    });
  }
});

test("PLUG-643 F17: without candidates left the source keeps its role and all of its work", async (t) => {
  const h = harness(t);
  const work = giveWork(h);
  running(h);
  await h.fail();
  // The role hook has already given the reused environment to the successor.
  h.copies.transferCoordinatorWorktrees(ROOT, NEXT, h.now(), false);
  broken(h, "usage limit reached");
  await h.scan();
  assert.equal(h.lock().state, "failed");
  assert.equal(h.lock().reason, "first-turn-quota");
  assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
  assert.deepEqual(work.owners(), all(ROOT));
  assert.equal(h.copies.byId(work.copy.id)?.state, "active");
  assert.deepEqual(h.payloads(BLOCKED).map(({ reason }) => reason), ["first-turn-quota"]);
  assert.equal(pushes(h), 1);
  assert.equal(h.payloads().length, 0);
});

test("PLUG-643 F18: work the rejected successor managed to start goes to the source", async (t) => {
  const h = await waiting(t);
  const row = h.store.insert({
    taskKey: "DEMO-1", coordinatorThreadId: NEXT, projectId: PROJECT,
    level: "simple", route: "simple", preset: "simple", provider: "agy",
  });
  addThread(h, CHILD, { parentThreadId: NEXT, visibility: "hidden" });
  h.setNotifyMode("off");
  broken(h, "usage limit reached");
  await h.scan();
  assert.equal(h.store.get(row.id)?.coordinator_thread_id, ROOT);
  assert.equal(h.threads.get(CHILD)?.parentThreadId, ROOT);
  assert.deepEqual(h.commands.find(({ args }) => args[1] === "update")?.args, [
    "thread", "update", CHILD, "--parent-thread", ROOT, "--parent-notifications", "off",
  ]);
});

test("PLUG-643 F19: a restart before or in the middle of the cleanup finishes it once", async (t) => {
  for (const at of ["before", "middle"] as const) {
    await t.test(at, async (t) => {
      const h = harness(t);
      const copy = h.copies.register({ coordinatorThreadId: ROOT, projectId: PROJECT, envId: "env_demo" }, AT);
      running(h);
      await h.fail();
      h.copies.transferCoordinatorWorktrees(ROOT, NEXT, h.now(), false);
      addThread(h, CHILD, { parentThreadId: NEXT });
      const hang = () => new Promise<void>(() => {});
      if (at === "before") h.setBeforeStop(hang);
      else h.ownHooks.show = hang;
      broken(h, "usage limit reached");
      await h.scan();
      assert.equal(h.lock().state, "handing-off");
      assert.equal(h.lock().targetOutcome?.reason, "first-turn-quota");
      h.setBeforeStop(undefined);
      h.ownHooks.show = undefined;
      // The turn is not judged again: by now it looks clean.
      clean(h);
      h.restart();
      await h.scan();
      assert.equal(h.lock().state, "failed");
      assert.equal(h.payloads(REJECTED).length, 1);
      assert.equal(h.copies.byId(copy.id)?.coordinator_thread_id, ROOT);
      assert.equal(h.threads.get(CHILD)?.parentThreadId, ROOT);
      assert.equal(h.store.threadRole(NEXT)?.role, "none");
      assert.equal(h.store.listEvents("role.manual").length, 1);
    });
  }
});

test("PLUG-643 F20: a failed cleanup ends the case without another candidate", async (t) => {
  for (const at of ["stop", "retry"] as const) {
    await t.test(at, async (t) => {
      const h = await waiting(t, { chain: TWO });
      if (at === "stop") h.setBeforeStop(async () => { throw new Error("stop failed"); });
      else h.setRetry(true, true);
      broken(h, "usage limit reached");
      await h.scan();
      assert.equal(h.lock().state, "failed");
      assert.equal(h.lock().reason, "intermediate-cleanup-failed");
      assert.equal(h.payloads(BLOCKED).length, 1);
      assert.equal(h.handoffs().length, 1);
      assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
    });
  }
});

test("PLUG-643 F21: a source that came back to life stays the coordinator", async (t) => {
  const h = await waiting(t, { chain: TWO });
  h.advance(MINUTE);
  h.root.status = "idle";
  h.setJournal(cleanTurn(h.now()));
  broken(h, "usage limit reached");
  await h.scan();
  assert.equal(h.lock(), null);
  assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
  assert.equal(h.handoffs().length, 1);
  assert.equal(h.payloads(BLOCKED).length, 0);
});

test("PLUG-643 F22: a successor failing before `bb handoff` returns gets no transfer of its own", async (t) => {
  const h = harness(t);
  h.setHandoff(async (provider) => {
    h.store.setThreadRole(NEXT, "orchestrator", "owner");
    h.store.metaSet("handoff_role:" + NEXT, JSON.stringify({ source: ROOT, role: "orchestrator", via: "attachment", at: h.now() }));
    h.threads.get(NEXT)!.status = "error";
    h.ownJournals.set(NEXT, []);
    assert.equal(h.store.pendingFailoverSource(NEXT), ROOT);
    await h.watchdog.onThreadFailed(h.threads.get(NEXT)!, "usage limit reached");
    await h.watchdog.reconcileCoordinatorFailovers();
    assert.equal(h.lock(NEXT), null);
    h.history.unshift({ sourceThreadId: ROOT, targetThreadId: NEXT, at: h.now(), targetProvider: provider });
    return ok();
  });
  await h.fail();
  assert.equal(h.payloads(REJECTED)[0]?.reason, "first-turn-quota");
  assert.deepEqual(h.handoffs().map(({ args }) => args[1]), [ROOT]);
  assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
  assert.equal(h.store.pendingFailoverSource(NEXT), null);
});

test("PLUG-643 F23: results and release notices wait for whoever keeps the work", async (t) => {
  for (const outcome of ["success", "rejected"] as const) {
    await t.test(outcome, async (t) => {
      const h = await waiting(t);
      const row = h.store.insert({
        taskKey: "DEMO-1", coordinatorThreadId: ROOT, projectId: PROJECT,
        level: "simple", route: "simple", preset: "simple", provider: "agy",
      });
      h.store.setThreadInfo(row.id, WORKER);
      h.answers.set(WORKER, null);
      addThread(h, WORKER, { parentThreadId: ROOT, visibility: "hidden" });
      h.db.prepare("UPDATE delegations SET status = 'done', finished_at = ? WHERE id = ?").run(AT, row.id);
      const release = h.store.insertRelease({
        taskKey: "DEMO-2", coordinatorThreadId: ROOT, projectId: PROJECT, repoPath: "/tmp/repo",
        branch: "DEMO-2", targetAction: "pr", targetBranch: "main",
      });
      h.db.prepare("UPDATE releases SET status = 'published', notice_text = 'demo notice' WHERE id = ?").run(release.id);
      const sentTo: string[] = [];
      const results = () => h.sends.filter(({ text }) => text.includes("DEMO-1")).map(({ threadId }) => threadId);
      const notice = () => deliverReleaseNotice({
        store: h.store, bbCli: { run: async () => ok() },
        threads: { send: async ({ threadId }) => { sentTo.push(threadId); return {}; } },
      }, h.store.getRelease(release.id)!);
      const settle = async () => {
        await h.watchdog.reconcile();
        h.advance(3 * MINUTE);
        await h.watchdog.reconcile();
      };
      await settle();
      assert.equal(await notice(), false);
      assert.equal(h.sends.length, 0);
      assert.equal(sentTo.length, 0);
      assert.equal(h.store.get(row.id)?.result_notified_at, null);
      assert.equal(h.store.findSetupError(h.store.get(row.id)!, "result-window"), undefined);
      assert.equal(h.store.getRelease(release.id)?.notified_at, null);

      if (outcome === "success") clean(h);
      else broken(h, "usage limit reached");
      await h.scan();
      const owner = outcome === "success" ? NEXT : ROOT;
      h.sends.length = 0;
      await settle();
      assert.equal(await notice(), true);
      assert.deepEqual(results(), [owner]);
      assert.deepEqual(sentTo, [owner]);
    });
  }
});

test("PLUG-643 F25: a successor lost after the confirmation", async (t) => {
  await t.test("before the work moved", async (t) => {
    const h = await waiting(t);
    const work = giveWork(h);
    h.store.metaSet(KEY, JSON.stringify({ ...h.lock(), confirmedAt: AT }));
    h.threads.delete(NEXT);
    await h.scan();
    assert.equal(h.lock().state, "failed");
    assert.equal(h.lock().reason, "successor-gone");
    assert.equal(h.store.threadRole(ROOT)?.role, "orchestrator");
    assert.deepEqual(work.owners(), all(ROOT));
  });
  await t.test("after it", async (t) => {
    const h = await waiting(t);
    h.threads.delete(NEXT);
    // §47 may have detached the vanished successor already; its role is not restored.
    h.store.setRoleManual(NEXT, "none", "watchdog", "delegate");
    h.store.metaSet(KEY, JSON.stringify({
      ...h.lock(), confirmedAt: AT, rebound: { delegations: 1, releases: 0, helpers: 0, tasks: 0, worktrees: 0 },
    }));
    await h.scan();
    assert.equal(h.lock().state, "done");
    assert.equal(h.payloads().length, 1);
    assert.equal(h.store.threadRole(ROOT)?.role, "none");
    assert.equal(h.store.threadRole(NEXT)?.role, "none");
    assert.equal(h.sends.length, 0);
  });
});

/** The project's policy layer can break and be repaired; so can the global policy. */
function layered(t: TestContext) {
  const policies: { project: Policy | null; global: Policy | null } = {
    project: projectPolicy({ chain: [{ provider: "agy" }] }),
    global: { version: 1, levels: {}, routes: {} },
  };
  const on = (policy: Policy | null) => policy?.coordinatorFailover?.enabled === true;
  const h = harness(t, undefined, {
    loadPolicyForProject: async () => projectLoad(policies.project),
    deps: {
      policy: () => policies.global,
      hasAnyCoordinatorFailoverEnabled: () => on(policies.global) || on(policies.project),
      hasBrokenFailoverPolicy: () => policies.global === null || policies.project === null,
    },
  });
  return { h, policies };
}
const EPOCH = "coord_failover_epoch";

test("PLUG-643 F26–F28: a broken layer keeps `detected` untouched until it is repaired", async (t) => {
  await t.test("F26–F27", async (t) => {
    const { h, policies } = layered(t);
    h.root.status = "idle";
    h.seedLock("detected", { selfStopped: true });
    const raw = h.store.metaGet(KEY);
    const good = policies.project;
    policies.project = null;
    for (let i = 0; i < 3; i++) await h.scan();
    assert.equal(h.store.metaGet(KEY), raw);
    assert.ok(!h.calls.some((call) => call.startsWith("stop:") || call.startsWith("retry-")));
    assert.equal(h.handoffs().length, 0);
    policies.project = good;
    await h.scan();
    assert.equal(h.lock().state, "done");
    assert.equal(h.handoffs().length, 1);
  });
  for (const extra of [{}, { projectId: undefined }, { projectId: undefined, selfStopped: true }]) {
    await t.test("F28 " + JSON.stringify(Object.keys(extra)), async (t) => {
      const { h, policies } = layered(t);
      h.seedLock("detected", extra);
      const raw = h.store.metaGet(KEY);
      policies.project = null;
      await h.scan();
      await h.fail();
      assert.equal(h.store.metaGet(KEY), raw);
      assert.equal(h.handoffs().length, 0);
    });
  }
  await t.test("F28 broken between the two checks of one pass", async (t) => {
    let reads = 0;
    const h = harness(t, undefined, {
      loadPolicyForProject: async () => projectLoad(++reads === 1 ? projectPolicy({}) : null),
    });
    await h.fail();
    assert.equal(h.lock().state, "detected");
    assert.ok(!h.calls.includes("stop:" + ROOT));
    assert.equal(h.handoffs().length, 0);
  });
});

test("PLUG-643 F29–F31: epoch and other removals while a policy is broken", async (t) => {
  for (const which of ["project", "global"] as const) {
    await t.test("F29 " + which, async (t) => {
      const { h, policies } = layered(t);
      const epoch = h.store.metaGet(EPOCH);
      h.root.status = "idle";
      h.seedLock("detected", { selfStopped: true });
      const saved = { ...policies };
      // A broken global policy makes every project's policy unknown.
      policies.project = null;
      if (which === "global") policies.global = null;
      h.advance(MINUTE);
      await h.scan();
      h.restart();
      await h.scan();
      assert.equal(h.store.metaGet(EPOCH), epoch);
      Object.assign(policies, saved);
      await h.scan();
      assert.equal(h.store.metaGet(EPOCH), epoch);
      assert.equal(h.lock().state, "done");
    });
  }
  for (const project of [projectPolicy({ enabled: false }), { version: 1, levels: {}, routes: {} } satisfies Policy]) {
    await t.test("F30 " + (project.coordinatorFailover ? "disabled" : "no block"), async (t) => {
      const { h, policies } = layered(t);
      h.root.status = "idle";
      h.seedLock("detected", { selfStopped: true });
      policies.project = project;
      await h.scan();
      assert.equal(h.lock(), null);
      assert.equal(h.store.metaGet(EPOCH), undefined);
    });
  }
  const gates: Record<string, (h: Harness) => void> = {
    "role removed": (h) => h.store.setThreadRole(ROOT, "none", "owner"),
    archived: (h) => { h.root.archivedAt = AT; },
    active: (h) => { h.root.status = "active"; },
    "older than the epoch": (h) => h.store.metaSet(EPOCH, String(AT + 1)),
  };
  for (const [label, set] of Object.entries(gates)) {
    await t.test("F31 " + label, async (t) => {
      const { h, policies } = layered(t);
      h.root.status = "idle";
      h.seedLock("detected", { selfStopped: true });
      policies.project = null;
      set(h);
      await h.scan();
      assert.equal(h.lock(), null);
      assert.equal(h.handoffs().length, 0);
    });
  }
});

test("PLUG-643 F32–F33: a failed case is retried once a candidate is free", async (t) => {
  await t.test("F32", async (t) => {
    const h = harness(t);
    h.store.hold(HOLD, AT + 10 * MINUTE, "quota", "quota", { now: AT });
    await h.fail();
    assert.equal(h.lock().reason, "no-candidate");
    assert.equal(h.lock().retryAfter, undefined, "nothing was created — no pause");
    h.advance(10 * MINUTE);
    await h.scan();
    assert.equal(h.lock()?.state, "done", h.warnings.join("\n"));
    assert.equal(h.lock().detectedAt, AT);
    assert.ok(h.handoffs()[0]!.args.at(-1)!.includes(QUOTA), "the retry repeats the original cause");
  });
  await t.test("F33", async (t) => {
    const h = await waiting(t);
    broken(h, "usage limit reached");
    await h.scan();
    assert.equal(h.lock().reason, "first-turn-quota");
    assert.equal(h.root.status, "idle");
    assert.equal(h.lock().selfStopped, true);
    successors(h, [SECOND]);
    addThread(h, SECOND);
    h.advance(30 * MINUTE - 1);
    await h.scan();
    assert.equal(h.handoffs().length, 1);
    h.advance(1);
    await h.scan();
    assert.equal(h.handoffs().length, 2);
    assert.equal(h.lock().state, "done");
    assert.equal(h.lock().targetThreadId, SECOND);
  });
});

test("PLUG-643 F34–F36: a retry that cannot start leaves no trace", async (t) => {
  const untouched = async (h: Harness, scans = 3) => {
    const raw = h.store.metaGet(KEY);
    const events = h.store.listEvents().length;
    const commands = () => h.commands.filter(({ args }) => args[1] !== "list").length;
    const count = commands();
    for (let i = 0; i < scans; i++) {
      h.advance(MINUTE);
      await h.scan();
    }
    assert.equal(h.store.metaGet(KEY), raw);
    assert.equal(h.store.listEvents().length, events);
    assert.equal(commands(), count);
    assert.ok(!h.calls.includes("stop:" + ROOT));
  };
  await t.test("F34 held candidate", async (t) => {
    const h = harness(t);
    h.store.hold(HOLD, AT + 60 * MINUTE, "quota", "quota", { now: AT });
    await h.fail();
    await untouched(h, 10);
  });
  await t.test("F35 only an excluded candidate is free", async (t) => {
    const h = harness(t, { chain: TWO });
    h.seedLock("failed", { reason: "first-turn-failed", skipCandidates: [{ provider: "agy" }] });
    h.store.hold("coordinator-failover:claude-code", AT + 60 * MINUTE, "quota", "quota", { now: AT });
    await untouched(h);
  });
  await t.test("F36 hourly limit", async (t) => {
    const h = harness(t, { maxFailoversPerHour: 1 });
    h.store.recordTaskEvent("coordinator.failover", { projectId: PROJECT, role: "orchestrator" }, AT);
    h.seedLock("failed", { reason: "no-candidate" });
    await untouched(h);
    assert.equal(h.lock().state, "failed");
    h.advance(60 * MINUTE);
    await h.scan();
    assert.equal(h.lock().state, "done");
  });
  await t.test("F36 another transfer in progress", async (t) => {
    const other = "thr_demo_other";
    const h = harness(t, { maxFailoversPerHour: 1 });
    addThread(h, "thr_demo_busy", { status: "active" });
    h.ownJournals.set("thr_demo_busy", [started()]);
    h.store.metaSet("coord_failover:" + other, JSON.stringify({
      state: "handing-off", at: AT, detectedAt: AT, projectId: PROJECT, role: "orchestrator",
      fromProvider: "codex", toProvider: "agy", targetThreadId: "thr_demo_busy", targetAt: AT,
    }));
    h.seedLock("failed", { reason: "no-candidate" });
    await untouched(h);
    h.store.metaDelete("coord_failover:" + other);
    await h.scan();
    assert.equal(h.lock().state, "done");
  });
});

test("PLUG-643 F37: pauses double, the owner is told once, every rejected successor leaves an event", async (t) => {
  const h = harness(t);
  const ids = ["thr_demo_try1", "thr_demo_try2", "thr_demo_try3"];
  for (const id of ids) {
    addThread(h, id);
    broken(h, "usage limit reached", undefined, id);
  }
  successors(h, ids);
  await h.fail();
  for (const [index, pause] of [30, 60, 120].entries()) {
    assert.equal(h.handoffs().length, index + 1);
    assert.equal(h.lock().state, "failed");
    assert.equal(h.lock().attempts, index + 1);
    assert.equal(h.lock().retryAfter, h.now() + pause * MINUTE);
    h.advance(pause * MINUTE - 1);
    await h.scan();
    assert.equal(h.handoffs().length, index + 1, "the pause holds");
    if (index < 2) {
      h.advance(1);
      await h.scan();
    }
  }
  assert.equal(h.payloads(BLOCKED).length, 1);
  assert.equal(pushes(h), 1);
  assert.equal(h.payloads(REJECTED).length, 3);
  assert.equal(h.lock().detectedAt, AT);
  assert.ok(h.infos.some((line) => line.includes("first-turn-quota")));

  await t.test("the pause stops growing at 24 hours", async (t) => {
    const h = await waiting(t);
    h.store.metaSet(KEY, JSON.stringify({ ...h.lock(), attempts: 40, notified: true }));
    broken(h, "usage limit reached");
    await h.scan();
    assert.equal(h.lock().retryAfter, h.now() + 24 * 60 * MINUTE);
  });
});

test("PLUG-643 F38–F40: what is never retried, and records of the previous version", async (t) => {
  const no: Record<string, [Record<string, unknown>, ((h: Harness) => void)?]> = {
    "idle, not self-stopped": [{ reason: "no-candidate", selfStopped: false }, (h) => { h.root.status = "idle"; }],
    "new clean turn": [{ reason: "no-candidate" }, (h) => { h.root.status = "idle"; h.setJournal(cleanTurn(AT + 5)); }],
    "unread journal": [{ reason: "no-candidate" }, (h) => { h.root.status = "idle"; h.setJournalError(new Error("network")); }],
    "role removed": [{ reason: "no-candidate" }, (h) => h.store.setThreadRole(ROOT, "none", "owner")],
    disabled: [{ reason: "no-candidate" }, (h) => { h.policy.coordinatorFailover!.enabled = false; }],
    "handoff-unconfirmed": [{ reason: "handoff-unconfirmed" }],
    "intermediate-cleanup-failed": [{ reason: "intermediate-cleanup-failed" }],
    "old handoff-failed, one candidate": [{ reason: "handoff-failed", toProvider: "agy", model: "gemini-4-neon" }],
  };
  for (const [label, [extra, set]] of Object.entries(no)) {
    await t.test(label, async (t) => {
      const h = harness(t);
      h.seedLock("failed", { selfStopped: true, ...extra });
      set?.(h);
      await h.scan();
      assert.equal(h.handoffs().length, 0);
      assert.ok(!h.calls.includes("stop:" + ROOT));
    });
  }
  await t.test("blocked", async (t) => {
    const h = harness(t);
    h.seedLock("blocked", { selfStopped: true, reason: "hourly-limit" });
    await h.scan();
    assert.equal(h.lock().state, "blocked");
    assert.equal(h.handoffs().length, 0);
  });
  await t.test("the record of a rejected successor", async (t) => {
    const h = await waiting(t);
    broken(h, "usage limit reached");
    await h.scan();
    assert.equal(h.lock(NEXT).state, "failed");
    h.advance(24 * 60 * MINUTE);
    successors(h, [SECOND]);
    addThread(h, SECOND);
    await h.scan();
    assert.ok(h.handoffs().every(({ args }) => args[1] === ROOT));
  });
  for (const [label, extra, chain] of [
    ["old no-candidate", { reason: "no-candidate" }, TWO],
    ["old handoff-failed, second candidate", { reason: "handoff-failed", toProvider: "claude-code" }, TWO],
  ] as const) {
    await t.test(label, async (t) => {
      const h = harness(t, { chain: [...chain] });
      h.seedLock("failed", { selfStopped: true, ...extra });
      await h.scan();
      assert.equal(h.lock().state, "done");
      assert.equal(h.payloads(BLOCKED).length, 0);
      assert.equal(h.handoffs().length, 1);
    });
  }
});

test("PLUG-643 F41–F43: a role with its own chain never falls back to the common one", async (t) => {
  const own = { chain: [{ provider: "agy" }], chains: { architect: [{ provider: "claude-code" }, { provider: "claude-code", model: "demo-b" }] } };
  for (const role of ["architect", "orchestrator"] as const) {
    await t.test("F41 " + role, async (t) => {
      const h = harness(t, own);
      h.store.setThreadRole(ROOT, role, "owner");
      await h.fail();
      assert.equal(h.handoffs()[0]?.args[3], role === "architect" ? "claude-code" : "agy");
      assert.equal(h.lock().state, "done");
    });
  }
  await t.test("F42", async (t) => {
    const h = harness(t, own);
    h.store.setThreadRole(ROOT, "architect", "owner");
    h.store.hold("coordinator-failover:claude-code", AT + MINUTE, "quota", "quota", { now: AT });
    await h.fail();
    assert.equal(h.lock().reason, "no-candidate");
    assert.equal(h.handoffs().length, 0);
  });
  await t.test("F43", async (t) => {
    const h = harness(t, { chain: [...TWO, { provider: "claude-code", model: "demo-b" }], chains: own.chains });
    h.store.setThreadRole(ROOT, "architect", "owner");
    h.setHandoff(async () => {
      h.policy.coordinatorFailover!.chains = { architect: [{ provider: "claude-code" }] };
      return failed();
    });
    await h.fail();
    assert.equal(h.handoffs().length, 1);
    assert.equal(h.lock().reason, "handoff-failed");
  });
});

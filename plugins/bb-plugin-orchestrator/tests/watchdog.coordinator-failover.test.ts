import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import type { BbCliResult } from "../src/bb-cli.js";
import type { CoordinatorFailoverConfig, Policy } from "../src/policy.js";
import { CoordinatorWorktreeStore, DelegationStore, MIGRATIONS } from "../src/store.js";
import { KeepAliveService } from "../src/keepalive.js";
import { T_RU } from "../src/i18n/index.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import {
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

function harness(
  t: TestContext,
  config?: Partial<CoordinatorFailoverConfig>,
  options?: {
    loadPolicyForProject?: WatchdogDeps["loadPolicyForProject"];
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
  store.setThreadRole(ROOT, "orchestrator", "owner");
  const history: { sourceThreadId: string; targetThreadId: string; at: number; targetProvider?: string; verification?: string }[] = [];
  const calls: string[] = [];
  const commands: { args: string[]; timeout?: number }[] = [];
  const warnings: string[] = [];
  let now = AT;
  let journals = [event("provider/error", AT, { message: QUOTA })];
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
      pending: async () => {
        calls.push("retry-status");
        return retryPending ? [{}] : [];
      },
      cancel: async () => {
        calls.push("retry-cancel");
        if (failCancel) throw new Error("retry cancellation failed");
        retryPending = false;
      },
    },
    threads: {
      get: async ({ threadId }) => {
        calls.push("get:" + threadId);
        if (threadId === ROOT && getError) throw getError;
        const dto = threads.get(threadId);
        if (!dto) throw gone();
        return { ...dto };
      },
      events: { list: async (args) => {
        calls.push("events:" + args.threadId);
        assert.equal(args.limit, "100");
        assert.equal(args.order, "desc");
        await beforeEvents?.();
        if (journalError) throw journalError;
        return journals;
      } },
      queuedMessages: { list: async () => [] },
      send: async ({ threadId, input }) => {
        const text = Array.isArray(input)
          ? String((input[0] as { text?: string } | undefined)?.text ?? "")
          : "";
        sends.push({ threadId, text });
        return {};
      },
      output: async () => null, update: async () => ({}),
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
    log: { warn: (warning) => warnings.push(warning) },
  };
  noteCoordinatorFailoverPolicy(store, policy, now);
  let watchdog = createWatchdog(deps);
  return {
    db, store, copies, policy, threads, root, calls, commands, history, warnings, sends, keepAlive,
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
            h.history.push({ sourceThreadId: ROOT, targetThreadId: "thr_interim", verification: "failed", at: AT });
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
        id: threadId, status: "error", projectId: PROJECT, providerId: "codex",
        createdAt: AT - 60_000, visibility: "visible", parentThreadId: null,
      }),
      events: { list: async () => [event("provider/error", AT, { message: QUOTA })] },
      queuedMessages: { list: async () => [] },
      send: async () => ({}),
      output: async () => null,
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

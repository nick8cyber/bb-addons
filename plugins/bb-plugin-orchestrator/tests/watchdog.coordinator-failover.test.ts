import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import type { BbCliResult } from "../src/bb-cli.js";
import type { CoordinatorFailoverConfig, Policy } from "../src/policy.js";
import { CoordinatorWorktreeStore, DelegationStore, MIGRATIONS } from "../src/store.js";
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
const gone = () => Object.assign(new Error("thread unavailable"), { code: "not_found" });
const event = (type: string, createdAt = AT, data?: Record<string, unknown>, seq = 1): WatchdogThreadEvent =>
  ({ type, createdAt, data, seq });

function harness(t: TestContext, config?: Partial<CoordinatorFailoverConfig>) {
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
  let journalError: Error | undefined;
  let beforeEvents: (() => Promise<void>) | undefined;
  let notifyMode: string | undefined = "stuck";
  let retryPending = false;
  let failCancel = false;
  const deps: WatchdogDeps = {
    store, coordinatorWorktreeStore: copies,
    now: () => now,
    experimentalDataDir: "/tmp/bb-test-data",
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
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
      send: async () => ({}), output: async () => null, update: async () => ({}),
      updatePluginMetadata: async ({ threadId, pluginId, set }) => {
        assert.equal(pluginId, "orchestrator");
        calls.push("metadata:" + threadId + ":" + set.role);
      },
      stop: async ({ threadId }) => {
        calls.push("stop:" + threadId);
        const dto = threads.get(threadId);
        if (dto) dto.status = "idle";
        await beforeStop?.(threadId);
      },
      archive: async ({ threadId }) => {
        calls.push("archive:" + threadId);
        const dto = threads.get(threadId);
        if (dto) dto.archivedAt = now;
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
    db, store, copies, policy, threads, root, calls, commands, history, warnings,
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

test("PLUG-523 (C4) rebinds open work, preserves child notifications and archives after moving children", async (t) => {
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
  assert.ok(h.calls.indexOf("update:thr_child") < h.calls.indexOf("archive:" + ROOT));
  assert.ok(!h.calls.includes("show:thr_archived"));
  const [payload] = h.payloads();
  assert.deepEqual(payload.rebound, { delegations: 3, releases: 3, helpers: 1, tasks: 1, worktrees: 1 });
  assert.equal(payload.archived, true);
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

test("PLUG-523 (C4) returns the interim copy before archive and tries the next trusted provider", async (t) => {
  const h = harness(t, { chain: [{ provider: "agy" }, { provider: "claude-code" }] });
  const interim = "thr_interim";
  const bind = { projectId: PROJECT, envId: "env_reuse" };
  const copy = h.copies.register({ ...bind, coordinatorThreadId: ROOT }, AT);
  h.setHandoff(async (provider) => {
    const isIntermediate = provider === "agy";
    const target = isIntermediate ? interim : NEXT;
    h.store.setThreadRole(target, "orchestrator", "owner");
    h.store.metaSet("handoff_role:" + target, JSON.stringify({ via: "attachment", source: ROOT, at: AT }));
    if (!isIntermediate) {
      assert.equal(h.copies.byId(copy.id)?.coordinator_thread_id, ROOT);
      assert.equal(h.copies.byId(copy.id)?.state, "active");
      assert.ok(h.calls.includes("archive:" + interim));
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
  assert.equal(h.lock(interim).state, "failed");
  assert.ok(h.calls.indexOf("stop:" + interim) < h.calls.indexOf("archive:" + interim));
  assert.equal(h.payloads()[0]?.toProvider, "claude-code");
});

test("PLUG-523 (C4/C5) recovers a confirmed handing-off record without a fresh handoff or a second archive", async (t) => {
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
      assert.equal(h.calls.includes("archive:" + ROOT), kind === "idle");
      assert.equal(h.store.threadRole(NEXT)?.role, "architect");
      if (kind === "temporary") {
        assert.equal(h.payloads().length, 0);
        assert.equal(h.lock().state, "handing-off");
        h.setGetError();
        await h.scan();
      }
      const [payload] = h.payloads();
      assert.equal(payload.archived, true);
      assert.equal(payload.projectId, PROJECT);
      assert.equal(payload.project, PROJECT);
      assert.equal(payload.role, "architect");
      assert.equal(payload.toProvider, "agy");
      assert.equal(payload.model, "model");
      assert.equal(payload.effort, "high");
    });
  }
});

test("PLUG-523 (C4/C5) waits to archive if a child notification mode cannot be read", async (t) => {
  const h = harness(t);
  h.threads.set("thr_child", { id: "thr_child", parentThreadId: ROOT });
  h.setNotifyMode(undefined);
  await h.fail();
  assert.equal(h.lock().state, "handing-off");
  assert.equal(h.calls.includes("archive:" + ROOT), false);
  assert.equal(h.payloads().length, 0);
  h.setNotifyMode("off");
  h.restart();
  await h.scan();
  assert.equal(h.handoffs().length, 1);
  assert.equal(h.payloads()[0]?.archived, true);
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
      assert.ok(!h.calls.includes("archive:" + ROOT));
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
      assert.equal(h.calls.includes("archive:" + ROOT), false);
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
    for (const kind of ["not_found", "archived", "deleted", "network"]) {
      await t.test(state + " " + kind, async (t) => {
        const h = harness(t);
        h.seedLock(state, { selfStopped: true });
        h.root.status = "idle";
        if (kind === "not_found") h.setGetError(gone());
        if (kind === "archived") h.root.archivedAt = AT;
        if (kind === "deleted") h.root.deletedAt = AT;
        if (kind === "network") h.setGetError(new Error("not found or archived"));
        await h.scan();
        assert.equal(h.lock() === null, kind !== "network");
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

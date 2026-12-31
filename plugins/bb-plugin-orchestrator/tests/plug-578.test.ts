// orchestrator §61 (PLUG-578): role removal only by confirmed deletion,
// recent-or-live candidate proof (B2), 10-minute coord read retry log limit,
// and compact push body within BB's 180-character cap.
// Acceptance M1–M27. All ids are synthetic (thr_demo_*, proj_demo_*).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { isThreadDeletedError, isThreadGoneError, THREAD_GONE_CODES } from "../src/errors.js";
import { BB_THREAD_GONE_FIXTURE, makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import type { KeepAliveJournalEvent, KeepAliveThreadDto } from "../src/keepalive.js";
import { COORD_READ_LOG_MS, createWatchdog } from "../src/watchdog.js";
import { deliverCleanupNotice, deliverReleaseNotice } from "../src/release.js";
import { runMerge, type MergeDeps } from "../src/merge.js";
import type { Policy } from "../src/policy.js";
import {
  ORPHAN_PUSH_BODY_MAX,
  createCoordinatorRebinder,
  createPlugin,
  orphanPushBody,
  orphanStatusEntries,
} from "../server.js";
import { createT, T_RU } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";

const X = "proj_demo_x";
const Y = "proj_demo_y";
const Z = "proj_demo_z";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BASE_NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

const OWNER_TURN_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/bb-owner-mention-turn.json", import.meta.url), "utf8"),
) as Record<"idInText", KeepAliveJournalEvent>;

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
});

type Dto = KeepAliveThreadDto & { title?: string | null };

const ok = (payload?: unknown): BbCliResult => ({
  exitCode: 0,
  stdout: payload === undefined ? "" : JSON.stringify(payload),
  stderr: "",
});
const notFoundErr = () => makeBbThreadGoneError("not_found");
const threadNotFoundErr = () => makeBbThreadGoneError("thread_not_found");
const server500Err = (msg = "Internal Server Error") =>
  Object.assign(new Error(msg), { status: 500 });

const dto = (
  id: string,
  projectId: string | null,
  title: string | null,
  extra: Partial<Dto> = {},
): Dto => ({
  id,
  status: "idle",
  projectId,
  visibility: "visible",
  parentThreadId: null,
  sourceThreadId: null,
  originPluginId: null,
  title,
  ...extra,
});

function makeWorld(t: TestContext, opts: { lang?: "ru" | "en" } = {}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  t.after(() => db.close());
  const store = new DelegationStore(db);
  const clock = { now: BASE_NOW };
  const threads = new Map<string, Dto>();
  const getErrors = new Map<string, () => Error>();
  const getCalls: string[] = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const pushes: string[][] = [];
  const comments: string[][] = [];
  const logs: Array<{ level: "info" | "warn"; msg: string }> = [];
  const state = {
    pushFails: false,
    tracker: (_key: string): "closed" | "open" | "unknown" => "open",
  };
  const lang = opts.lang === "en" ? createT("en") : T_RU;
  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: {
      run: async (args) => {
        if (args[0] === "push-notifications") {
          pushes.push(args);
          return state.pushFails
            ? { exitCode: 1, stdout: "", stderr: "push failed" }
            : ok();
        }
        if (args[0] === "tasks" && args[1] === "comment") {
          comments.push(args);
          return ok();
        }
        if (args[0] === "thread" && args[1] === "show") {
          return ok({ thread: { parentThreadId: null, parentNotifications: "auto" } });
        }
        return ok();
      },
    },
    threads: {
      get: async ({ threadId }) => {
        getCalls.push(threadId);
        const err = getErrors.get(threadId);
        if (err) throw err();
        const found = threads.get(threadId);
        if (!found) throw threadNotFoundErr();
        return { ...found };
      },
      send: async ({ threadId, input }) => {
        sends.push({ threadId, text: input[0]?.text ?? "" });
        return {};
      },
    },
    trackerTaskStatuses: async (keys) => new Map(keys.map((k) => [k, state.tracker(k)])),
    resolveAlertThreadId: async () => "thr_demo_owner",
    t: () => lang,
    now: () => clock.now,
    log: {
      warn: (msg) => logs.push({ level: "warn", msg }),
      info: (msg) => logs.push({ level: "info", msg }),
    },
  });

  const addOrch = (id: string, projectId: string, title = `Orch ${id}`, decidedAt?: number) => {
    store.setThreadRole(id, "orchestrator", "owner");
    threads.set(id, dto(id, projectId, title));
    if (decidedAt !== undefined) {
      db.prepare(`UPDATE thread_roles SET decided_at = ? WHERE thread_id = ?`).run(decidedAt, id);
    }
  };
  const detach = (id: string, removedAt = clock.now) => {
    store.setThreadRole(id, "none", "owner");
    store.metaSet(`role_removed:${id}`, String(removedAt));
  };
  const del = (
    coord: string,
    taskKey: string,
    projectId: string | null,
    status: "running" | "done" | "failed" | "reissued" | "cancelled" = "running",
    opts2: { createdAt?: number; updatedAt?: number; resultNotifiedAt?: number | null } = {},
  ) => {
    const createdAt = opts2.createdAt ?? clock.now;
    const updatedAt = opts2.updatedAt ?? clock.now;
    const row = store.insert({
      taskKey,
      coordinatorThreadId: coord,
      ...(projectId ? { projectId } : {}),
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "agy",
      now: createdAt,
    });
    db.prepare(
      `UPDATE delegations SET status = ?, created_at = ?, updated_at = ?, finished_at = ?, result_notified_at = ? WHERE id = ?`,
    ).run(
      status,
      createdAt,
      updatedAt,
      status === "running" ? null : updatedAt,
      opts2.resultNotifiedAt ?? null,
      row.id,
    );
    return row;
  };
  const helper = (caller: string, projectId: string | null, updatedAt = clock.now) => {
    const h = store.insertHelperChecked(
      { callerThreadId: caller, coordinatorThreadId: caller, projectId, preset: "p1" },
      { perCaller: 20 },
    );
    store.setHelperThread(h.id, `thr_demo_helper_${h.id}`);
    store.setHelperStatus(h.id, "running");
    db.prepare(`UPDATE helpers SET updated_at = ? WHERE id = ?`).run(updatedAt, h.id);
    return h;
  };
  const queueTask = (
    coord: string,
    taskKey: string,
    projectId: string,
    enteredAt: number,
    updatedAt: number,
  ) => {
    db.prepare(
      `INSERT INTO task_queue (task_key, project_id, coordinator_thread_id, route, level, node, status, entered_at, created_at, updated_at)
       VALUES (?, ?, ?, 'feature', 'medium', 'start', 'queued', ?, ?, ?)`,
    ).run(taskKey, projectId, coord, enteredAt, enteredAt, updatedAt);
  };
  const events = () =>
    store.listEvents("coordinator.rebind").map((e) => JSON.parse(e.payload) as Record<string, any>);
  const pass = () => rebinder.reconcileCoordinatorRebinds("reconcile");
  const audit = () => rebinder.orphanAuditPass();
  const bodyOf = (args: string[]) => args[args.indexOf("--body") + 1]!;
  const goneLogs = () => logs.filter((l) => l.msg.includes("markCoordinatorGone"));
  const coordReadLogs = () =>
    logs.filter((l) => l.msg.includes("orchestrator: coordinator "));
  const makeWd = (threadOverrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const policy: Policy = {
      version: 1,
      routes: { r1: { provider: "agy", preset: "p1", trust: "trusted-cloud" } },
      levels: { simple: { chain: ["r1"] } },
    };
    return createWatchdog({
      store,
      now: () => clock.now,
      policy: () => policy,
      loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
      dispatch: async () => ({ threadId: "thr_demo_exec", status: "running", setupErrors: [] }),
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: <R>(fn: () => Promise<R>) => fn(),
      log: {
        warn: (msg: string) => logs.push({ level: "warn", msg }),
        info: (msg: string) => logs.push({ level: "info", msg }),
      },
      markCoordinatorGone: rebinder.markCoordinatorGone,
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const found = threads.get(threadId);
          if (!found) throw threadNotFoundErr();
          return { ...found };
        },
        events: { list: async () => [] },
        queuedMessages: { list: async () => [] },
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text: string }> }) => {
          sends.push({ threadId, text: input[0]?.text ?? "" });
          return {};
        },
        stop: async () => ({}),
        output: async () => ({ output: "worker summary" }),
        update: async () => ({}),
        ...threadOverrides,
      },
      bbCli: { run: async () => ok() },
      ...extra,
    } as unknown as Parameters<typeof createWatchdog>[0]);
  };
  const makeRelease = (coord: string, taskKey: string, projectId = X) => {
    const rel = store.insertRelease({
      taskKey,
      coordinatorThreadId: coord,
      projectId,
      repoPath: "/nonexistent/demo",
      branch: "feat/demo",
      targetAction: "push",
      targetBranch: `main-${taskKey}`,
    });
    db.prepare(
      `UPDATE releases SET status = 'published', notice_text = ?, notice_kind = 'published' WHERE id = ?`,
    ).run(`Выложено ${taskKey}`, rel.id);
    return store.getRelease(rel.id)!;
  };
  const makeCleanupMark = (relId: number, text = "Уборка копий: остаток 1") => {
    store.metaSet(
      `release-cleanup:${relId}`,
      JSON.stringify({
        state: "notice",
        repoPath: "/nonexistent/demo",
        starts: 1,
        retried: false,
        retryAt: null,
        text,
        claimedAt: null,
        commented: false,
        createdAt: clock.now,
      }),
    );
  };

  return {
    db, store, clock, threads, getErrors, getCalls, sends, pushes, comments, logs, state, lang,
    rebinder, addOrch, detach, del, helper, queueTask, events, pass, audit, bodyOf,
    goneLogs, coordReadLogs, makeWd, makeRelease, makeCleanupMark,
  };
}

async function makeTakeoverEnv(
  t: TestContext,
  opts: { onGet?: (threadId: string) => void } = {},
) {
  const clock = { now: BASE_NOW + MIN };
  const threads = new Map<string, Dto>();
  const getErrors = new Map<string, () => Error>();
  const journals = new Map<string, KeepAliveJournalEvent[]>();
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          opts.onGet?.(threadId);
          const err = getErrors.get(threadId);
          if (err) throw err();
          const found = threads.get(threadId);
          if (!found) throw threadNotFoundErr();
          return { ...found };
        },
        send: async () => ({}),
        stop: async () => ({}),
        archive: async () => ({}),
        output: async () => ({ output: "" }),
        events: {
          list: async (a: { threadId: string; types?: string[]; beforeSeq?: string; limit?: string }) =>
            (journals.get(a.threadId) ?? [])
              .filter((e) => !a.types || a.types.includes(e.type))
              .filter((e) => a.beforeSeq === undefined || e.seq < Number(a.beforeSeq))
              .sort((x, y) => y.seq - x.seq)
              .slice(0, Number(a.limit ?? 100)),
        },
        queuedMessages: { list: async () => [], delete: async () => ({}) },
      },
    } as never,
  });
  const plugin = await createPlugin(host.bb, {
    bbCli: {
      run: async (args) => {
        if (args[0] === "provider-retry" && args[1] === "status") return ok({ retries: [] });
        if (args[0] === "handoff" && args[1] === "list") return ok({ handoffs: [] });
        if (args[0] === "thread" && args[1] === "show") {
          return ok({ thread: { parentThreadId: null, parentNotifications: "auto" } });
        }
        return ok({});
      },
    } as BbCli,
    now: () => clock.now,
    sleep: async (ms) => { clock.now += ms; },
    cmd: { run: async () => ({ exitCode: 1, stdout: "", stderr: "no git" }) } as never,
  });
  t.after(() => {});
  const { store, coordinatorRebinder: rebinder } = plugin!;
  const addOrch = (id: string, title = `Chat ${id}`) => {
    threads.set(id, dto(id, X, title));
    store.setThreadRole(id, "orchestrator", "owner");
    host.bb.storage.database().prepare(`UPDATE thread_roles SET decided_at = ? WHERE thread_id = ?`).run(clock.now - MIN, id);
  };
  const del = (coord: string, taskKey: string) =>
    store.insert({
      taskKey,
      coordinatorThreadId: coord,
      projectId: X,
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "agy",
      now: clock.now,
    });
  const sayOwner = (caller: string, old: string) => {
    const base = structuredClone(OWNER_TURN_FIXTURE.idInText) as unknown as {
      type: string;
      seq: number;
      createdAt: number;
      data: { input: Array<{ type: string; text: string; mentions: never[] }> };
    };
    base.seq = 1;
    base.createdAt = clock.now;
    base.data.input[0]!.text = `продолжи за ${old}`;
    journals.set(caller, [base as unknown as KeepAliveJournalEvent]);
  };
  const takeover = async (caller: string, old: string) => {
    const res = await host.harness.runCli(["takeover", old, "--json"], { threadId: caller });
    return { exitCode: res.exitCode, body: JSON.parse(res.stdout) as Record<string, any> };
  };
  return { clock, threads, getErrors, journals, store, rebinder, addOrch, del, sayOwner, takeover, host };
}

// ── M1 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M1: isThreadDeletedError matches only thread_not_found; isThreadGoneError unchanged", () => {
  assert.deepEqual([...THREAD_GONE_CODES], ["not_found", "thread_not_found"]);
  assert.equal(COORD_READ_LOG_MS, 10 * MIN);
  assert.equal(ORPHAN_PUSH_BODY_MAX, 180);

  const cases: Array<[string, unknown, boolean, boolean]> = [
    ["fixture", BB_THREAD_GONE_FIXTURE.error, true, true],
    ["thread_not_found", makeBbThreadGoneError("thread_not_found"), true, true],
    ["not_found", makeBbThreadGoneError("not_found"), false, true],
    ["environment_not_found", { code: "environment_not_found", status: 404 }, false, false],
    ["bare 404", { status: 404 }, false, false],
    ["plain text", new Error("Thread not found"), false, false],
    ["null", null, false, false],
  ];
  for (const [label, value, deleted, gone] of cases) {
    assert.equal(isThreadDeletedError(value), deleted, `isThreadDeletedError(${label})`);
    assert.equal(isThreadGoneError(value), gone, `isThreadGoneError(${label})`);
  }
});

// ── M2 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M2: deliverResult coord read not_found keeps role and waits; ok read delivers once", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m2";
  e.addOrch(C, X, "M2");
  const d = e.del(C, "DEMO-M2", X, "done");
  e.store.setThreadInfo(d.id, "thr_demo_exec_m2");
  e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
  let fail = true;
  const wd = e.makeWd({
    get: async ({ threadId }: { threadId: string }) => {
      if (threadId === C && fail) throw notFoundErr();
      return dto(threadId, X, "M2");
    },
  });
  for (let i = 0; i < 3; i++) {
    await wd.reconcile();
    e.clock.now += MIN;
  }
  await e.rebinder.waitForBackground();
  assert.equal(e.store.threadRole(C)?.role, "orchestrator");
  assert.equal(e.store.get(d.id)?.result_notified_at ?? null, null);
  assert.equal(e.events().length, 0);
  assert.equal(e.sends.length, 0);
  assert.equal(e.goneLogs().length, 0);
  fail = false;
  await wd.reconcile();
  await wd.reconcile();
  assert.equal(e.sends.length, 1);
  assert.equal(e.sends[0]!.threadId, C);
  assert.ok((e.store.get(d.id)?.result_notified_at ?? 0) > 0);
});

// ── M3 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M3: deliverResult send not_found keeps role, releases claim, bumps retry", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m3";
  e.addOrch(C, X, "M3");
  const d = e.del(C, "DEMO-M3", X, "done");
  e.store.setThreadInfo(d.id, "thr_demo_exec_m3");
  e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
  const before = e.store.get(d.id)!.retry_count;
  const wd = e.makeWd({
    send: async () => { throw notFoundErr(); },
  });
  await wd.reconcile();
  await e.rebinder.waitForBackground();
  assert.equal(e.store.threadRole(C)?.role, "orchestrator");
  assert.equal(e.store.get(d.id)?.result_notified_at ?? null, null);
  assert.equal(e.store.get(d.id)?.retry_count, before + 1);
  assert.equal(e.goneLogs().length, 0);
});

// ── M4 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M4: deliverReleaseNotice send not_found keeps role and retries; next tick delivers once", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m4";
  e.addOrch(C, X, "M4");
  const rel = e.makeRelease(C, "DEMO-M4");
  let fail = true;
  const deps = {
    store: e.store,
    bbCli: { run: async (args: string[]) => { if (args[0] === "tasks") e.comments.push(args); return ok(); } },
    markCoordinatorGone: e.rebinder.markCoordinatorGone,
    threads: {
      send: async (args: { threadId: string; mode: "queue-if-active"; input: unknown[] }) => {
        if (fail) throw notFoundErr();
        e.sends.push({ threadId: args.threadId, text: (args.input[0] as { text?: string } | undefined)?.text ?? "" });
        return {};
      },
    },
  };
  assert.equal(await deliverReleaseNotice(deps, rel), false);
  assert.equal(e.store.threadRole(C)?.role, "orchestrator");
  assert.equal(e.comments.length, 0);
  assert.equal(e.store.getRelease(rel.id)?.notified_at ?? null, null);
  fail = false;
  assert.equal(await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!), true);
  assert.equal(e.sends.length, 1);
  assert.ok((e.store.getRelease(rel.id)?.notified_at ?? 0) > 0);
});

// ── M5 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M5: deliverCleanupNotice send not_found keeps role, mark and clears claimedAt", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m5";
  e.addOrch(C, X, "M5");
  const rel = e.makeRelease(C, "DEMO-M5");
  e.db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(e.clock.now, rel.id);
  e.makeCleanupMark(rel.id);
  let fail = true;
  const deps = {
    store: e.store,
    now: () => e.clock.now,
    bbCli: { run: async (args: string[]) => { if (args[0] === "tasks") e.comments.push(args); return ok(); } },
    markCoordinatorGone: e.rebinder.markCoordinatorGone,
    threads: {
      send: async (args: { threadId: string; mode: "queue-if-active"; input: unknown[] }) => {
        if (fail) throw notFoundErr();
        e.sends.push({ threadId: args.threadId, text: (args.input[0] as { text?: string } | undefined)?.text ?? "" });
        return {};
      },
    },
  };
  assert.equal(await deliverCleanupNotice(deps, rel.id), false);
  assert.equal(e.store.threadRole(C)?.role, "orchestrator");
  const mark = JSON.parse(e.store.metaGet(`release-cleanup:${rel.id}`)!) as { claimedAt: number | null };
  assert.equal(mark.claimedAt, null);
  assert.equal(e.comments.length, 0);
  fail = false;
  assert.equal(await deliverCleanupNotice(deps, rel.id), true);
  assert.equal(e.sends.length, 1);
  assert.equal(e.store.metaGet(`release-cleanup:${rel.id}`), undefined);
});

// ── M6 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M6: notifyCoordinator (watchdog & merge) and callerSend ignore not_found", async (t) => {
  // Watchdog notifyCoordinator (via stalled/failed/lost path)
  {
    const e = makeWorld(t);
    const C = "thr_demo_m6_wd";
    e.addOrch(C, X, "M6WD");
    const d = e.del(C, "DEMO-M6W", X, "running");
    e.store.setThreadInfo(d.id, "thr_demo_exec_m6w");
    e.threads.set("thr_demo_exec_m6w", dto("thr_demo_exec_m6w", X, "Exec", { status: "failed" } as Partial<Dto>));
    let sendCalls = 0;
    const wd = e.makeWd({
      send: async () => { sendCalls++; throw notFoundErr(); },
    });
    await wd.reconcile();
    await e.rebinder.waitForBackground();
    assert.ok(sendCalls >= 1, `watchdog notifyCoordinator must actually call send (got ${sendCalls})`);
    assert.equal(e.store.threadRole(C)?.role, "orchestrator");
    assert.equal(e.goneLogs().length, 0);
  }
  // Merge notifyCoordinator (via conflict without autofix)
  {
    const e = makeWorld(t);
    const C = "thr_demo_m6_mg";
    e.addOrch(C, X, "M6MG");
    const d = e.del(C, "DEMO-M6M", X, "done", { resultNotifiedAt: e.clock.now });
    const wt = mkdtempSync(join(tmpdir(), "plug578-mg-"));
    const repo = mkdtempSync(join(tmpdir(), "plug578-repo-"));
    writeFileSync(join(wt, "f.txt"), "x");
    e.db.prepare(
      `UPDATE delegations SET thread_id = 'thr_demo_exec_m6m', result_branch = 'feat/m6', result_sha = '1111111111111111111111111111111111111111', result_commits = 1, result_env_id = 'env_demo_wt' WHERE id = ?`,
    ).run(d.id);
    let sendCalls = 0;
    const fakeGit: MergeDeps["git"] = async (cwd, args) => {
      const cmd = args.join(" ");
      if (cmd.startsWith("rev-parse --show-toplevel")) return { exitCode: 0, stdout: cwd + "\n", stderr: "" };
      if (cmd.startsWith("symbolic-ref HEAD")) return { exitCode: 0, stdout: "refs/heads/work\n", stderr: "" };
      if (cmd.startsWith("check-ref-format --branch")) return { exitCode: 0, stdout: `${args[2]}\n`, stderr: "" };
      if (cmd.startsWith("show-ref --verify")) return { exitCode: 0, stdout: "2222222222222222222222222222222222222222 refs/heads/work\n", stderr: "" };
      if (cmd.startsWith("rev-parse --verify")) return { exitCode: 0, stdout: "2222222222222222222222222222222222222222\n", stderr: "" };
      if (cmd.startsWith("status --porcelain")) return { exitCode: 0, stdout: "", stderr: "" };
      if (cmd.startsWith("merge-base")) return { exitCode: 1, stdout: "", stderr: "" };
      if (cmd.startsWith("merge --no-ff")) return { exitCode: 1, stdout: "CONFLICT\n", stderr: "" };
      if (cmd.startsWith("diff --name-only --diff-filter=U")) return { exitCode: 0, stdout: "a.ts\n", stderr: "" };
      if (cmd.startsWith("merge --abort")) return { exitCode: 0, stdout: "", stderr: "" };
      if (cmd.startsWith("rev-parse HEAD")) return { exitCode: 0, stdout: (cwd === wt ? "1111111111111111111111111111111111111111" : "2222222222222222222222222222222222222222") + "\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const mgRes = await runMerge(
      { ref: String(d.id), into: "work", noAutofix: true, callerThreadId: C },
      {
        store: e.store,
        bbCli: { run: async () => ok() },
        environment: async () => ({ path: repo }),
        environmentById: async () => ({ path: wt }),
        delegate: async () => { throw new Error("unexpected autofix"); },
        threads: {
          send: async () => { sendCalls++; throw notFoundErr(); },
        },
        git: fakeGit,
        markCoordinatorGone: e.rebinder.markCoordinatorGone,
        log: { warn: (m) => e.logs.push({ level: "warn", msg: m }) },
      },
    );
    await e.rebinder.waitForBackground();
    assert.equal("mergeStatus" in mgRes ? mgRes.mergeStatus : null, "conflict");
    assert.equal(sendCalls, 1, "merge notifyCoordinator must actually have thrown not_found");
    assert.equal(e.store.threadRole(C)?.role, "orchestrator");
    assert.equal(e.goneLogs().length, 0);
  }
  // callerSend via createPlugin helper watchdog
  {
    const clock = { now: BASE_NOW };
    let sendCalls = 0;
    const host = createFakePluginHost({
      pluginId: "orchestrator",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => dto(threadId, X, "Caller"),
          send: async () => { sendCalls++; throw notFoundErr(); },
          stop: async () => ({}),
          events: { list: async () => [] },
          output: async () => ({ output: "helper out" }),
          queuedMessages: { list: async () => [] },
        },
      } as never,
    });
    const plugin = await createPlugin(host.bb, {
      bbCli: { run: async () => ok({}) } as BbCli,
      now: () => clock.now,
    });
    const C = "thr_demo_m6_hlp";
    plugin!.store.setThreadRole(C, "orchestrator", "owner");
    const h = plugin!.store.insertHelperChecked(
      { callerThreadId: C, coordinatorThreadId: C, projectId: X, preset: "p1" },
      { perCaller: 9 },
    );
    plugin!.store.setHelperThread(h.id, "thr_demo_h_m6");
    plugin!.store.setHelperStatus(h.id, "running");
    const svc = host.harness.runService("orchestrator-watchdog");
    t.after(() => svc.controller.abort());
    await new Promise((r) => setTimeout(r, 20));
    await host.harness.emitThreadEvent("thread.archived", {
      thread: { id: "thr_demo_h_m6", archivedAt: clock.now },
    } as never);
    await new Promise((r) => setTimeout(r, 50));
    await plugin!.coordinatorRebinder.waitForBackground();
    assert.ok(sendCalls >= 1, `callerSend must actually call send (got ${sendCalls})`);
    assert.equal(plugin!.store.threadRole(C)?.role, "orchestrator");
    assert.equal(plugin!.store.isRoleDetached(C), false);
    svc.controller.abort();
    await svc.done.catch(() => {});
  }
});

// ── M7 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M7: orphanAuditPass with not_found removes 0 roles, moves 0 rows, keeps archived_work", async (t) => {
  const e = makeWorld(t);
  for (let i = 0; i < 5; i++) {
    const C = `thr_demo_aud_${i}`;
    e.addOrch(C, X, `Aud ${i}`);
    e.del(C, `DEMO-A${i}`, X, "running");
    e.getErrors.set(C, notFoundErr);
  }
  e.store.metaSet(
    "archived_work:thr_demo_aud_0",
    JSON.stringify({
      since: e.clock.now - HOUR,
      title: "Aud 0",
      taskKeys: ["DEMO-A0"],
      counts: { delegations: 1, releases: 0, helpers: 0, tasks: 0 },
      freshAt: e.clock.now,
    }),
  );
  await e.audit();
  await e.rebinder.waitForBackground();
  for (let i = 0; i < 5; i++) {
    const C = `thr_demo_aud_${i}`;
    assert.equal(e.store.threadRole(C)?.role, "orchestrator");
    assert.equal(e.store.isRoleDetached(C), false);
  }
  assert.equal(e.events().length, 0);
  assert.ok(e.store.metaGet("archived_work:thr_demo_aud_0") !== undefined);
  assert.equal(e.goneLogs().length, 0);
});

// ── M8 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M8: thread_not_found and deletedAt detach coordinator and wait for successor", async (t) => {
  // deliverResult read: thread_not_found
  {
    const e = makeWorld(t);
    const C = "thr_demo_m8_r";
    e.addOrch(C, X, "M8R");
    const d = e.del(C, "DEMO-M8R", X, "done");
    e.store.setThreadInfo(d.id, "thr_demo_exec_m8r");
    e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
    const wd = e.makeWd({
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === C) throw threadNotFoundErr();
        return dto(threadId, X, "M8R");
      },
    });
    await wd.reconcile();
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached(C), true);
    assert.equal(e.store.get(d.id)?.result_notified_at ?? null, null);
  }
  // deliverResult read: deletedAt
  {
    const e = makeWorld(t);
    const C = "thr_demo_m8_d";
    e.addOrch(C, X, "M8D");
    const d = e.del(C, "DEMO-M8D", X, "done");
    e.store.setThreadInfo(d.id, "thr_demo_exec_m8d");
    e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
    const wd = e.makeWd({
      get: async ({ threadId }: { threadId: string }) =>
        dto(threadId, X, "M8D", threadId === C ? { deletedAt: e.clock.now } : {}),
    });
    await wd.reconcile();
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached(C), true);
    assert.equal(e.store.get(d.id)?.result_notified_at ?? null, null);
  }
  // deliverReleaseNotice: thread_not_found
  {
    const e = makeWorld(t);
    const C = "thr_demo_m8_rel";
    e.addOrch(C, X, "M8Rel");
    const rel = e.makeRelease(C, "DEMO-M8REL");
    const res = await deliverReleaseNotice(
      {
        store: e.store,
        bbCli: { run: async (a) => { if (a[0] === "tasks") e.comments.push(a); return ok(); } },
        markCoordinatorGone: e.rebinder.markCoordinatorGone,
        threads: { send: async () => { throw threadNotFoundErr(); } },
      },
      rel,
    );
    assert.equal(res, false);
    assert.equal(e.store.isRoleDetached(C), true);
    assert.equal(e.comments.length, 1);
    assert.equal(e.store.getRelease(rel.id)?.notified_at ?? null, null);
  }
  // deliverCleanupNotice: thread_not_found
  {
    const e = makeWorld(t);
    const C = "thr_demo_m8_cl";
    e.addOrch(C, X, "M8Cl");
    const rel = e.makeRelease(C, "DEMO-M8CL");
    e.db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(e.clock.now, rel.id);
    e.makeCleanupMark(rel.id);
    const res = await deliverCleanupNotice(
      {
        store: e.store,
        now: () => e.clock.now,
        bbCli: { run: async (a) => { if (a[0] === "tasks") e.comments.push(a); return ok(); } },
        markCoordinatorGone: e.rebinder.markCoordinatorGone,
        threads: { send: async () => { throw threadNotFoundErr(); } },
      },
      rel.id,
    );
    assert.equal(res, false);
    assert.equal(e.store.isRoleDetached(C), true);
    assert.equal(e.comments.length, 1);
  }
  // orphanAuditPass: thread_not_found and deletedAt
  {
    const e = makeWorld(t);
    e.addOrch("thr_demo_m8_a1", X, "A1");
    e.addOrch("thr_demo_m8_a2", X, "A2");
    e.del("thr_demo_m8_a1", "DEMO-A1", X, "running");
    e.del("thr_demo_m8_a2", "DEMO-A2", X, "running");
    e.getErrors.set("thr_demo_m8_a1", threadNotFoundErr);
    e.threads.set("thr_demo_m8_a2", dto("thr_demo_m8_a2", X, "A2", { deletedAt: e.clock.now }));
    await e.audit();
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached("thr_demo_m8_a1"), true);
    assert.equal(e.store.isRoleDetached("thr_demo_m8_a2"), true);
  }
});

// ── M9 ──────────────────────────────────────────────────────────────────

test("PLUG-578 M9: takeover rejects not_found at step 4 and step 8; thread_not_found transfers", async (t) => {
  // Step 4, no owner word, not_found -> takeover-read-failed
  {
    const e = await makeTakeoverEnv(t);
    e.addOrch("thr_demo_old4", "Old 4");
    e.addOrch("thr_demo_new4", "New 4");
    const d = e.del("thr_demo_old4", "DEMO-T4");
    e.getErrors.set("thr_demo_old4", notFoundErr);
    const res = await e.takeover("thr_demo_new4", "thr_demo_old4");
    assert.notEqual(res.exitCode, 0);
    assert.equal(res.body.error.code, "takeover-read-failed");
    assert.equal(e.store.threadRole("thr_demo_old4")?.role, "orchestrator");
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, "thr_demo_old4");
  }
  // Step 8, owner word present, not_found ONLY on step 8 -> takeover-read-failed
  {
    let count = 0;
    const e2 = await makeTakeoverEnv(t, {
      onGet: (threadId) => {
        if (threadId === "thr_demo_old8b") {
          count++;
          if (count >= 3) throw notFoundErr();
        }
      },
    });
    e2.addOrch("thr_demo_old8b", "Old 8b");
    e2.addOrch("thr_demo_new8b", "New 8b");
    const d2 = e2.del("thr_demo_old8b", "DEMO-T8B");
    e2.sayOwner("thr_demo_new8b", "thr_demo_old8b");
    const res = await e2.takeover("thr_demo_new8b", "thr_demo_old8b");
    assert.ok(count >= 3, `expected step 8 read, got ${count}: ${JSON.stringify(res.body)}`);
    assert.notEqual(res.exitCode, 0);
    assert.equal(res.body.error.code, "takeover-read-failed");
    assert.equal(e2.store.threadRole("thr_demo_old8b")?.role, "orchestrator");
    assert.equal(e2.store.get(d2.id)?.coordinator_thread_id, "thr_demo_old8b");
  }
  // Step 8 with thread_not_found -> transfers as deleted
  {
    let count = 0;
    const e3 = await makeTakeoverEnv(t, {
      onGet: (threadId) => {
        if (threadId === "thr_demo_old8t") {
          count++;
          if (count >= 3) throw threadNotFoundErr();
        }
      },
    });
    e3.addOrch("thr_demo_old8t", "Old 8t");
    e3.addOrch("thr_demo_new8t", "New 8t");
    const d3 = e3.del("thr_demo_old8t", "DEMO-T8T");
    e3.sayOwner("thr_demo_new8t", "thr_demo_old8t");
    const res = await e3.takeover("thr_demo_new8t", "thr_demo_old8t");
    assert.ok(count >= 3, `expected step 8 read, got ${count}: ${JSON.stringify(res.body)}`);
    assert.equal(res.exitCode, 0, JSON.stringify(res.body));
    assert.equal(e3.store.isRoleDetached("thr_demo_old8t"), true);
    assert.equal(e3.store.get(d3.id)?.coordinator_thread_id, "thr_demo_new8t");
  }
  // Step 4 with thread_not_found -> transfers as deleted without owner word
  {
    const e = await makeTakeoverEnv(t);
    e.addOrch("thr_demo_old4t", "Old 4t");
    e.addOrch("thr_demo_new4t", "New 4t");
    const d = e.del("thr_demo_old4t", "DEMO-T4T");
    e.getErrors.set("thr_demo_old4t", threadNotFoundErr);
    const res = await e.takeover("thr_demo_new4t", "thr_demo_old4t");
    assert.equal(res.exitCode, 0, JSON.stringify(res.body));
    assert.equal(e.store.isRoleDetached("thr_demo_old4t"), true);
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, "thr_demo_new4t");
  }
});

// ── M10 ─────────────────────────────────────────────────────────────────

test("PLUG-578 M10: candidate read not_found skips candidate without removing its role", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_orp10";
  const A = "thr_demo_cand_a";
  const B = "thr_demo_cand_b";
  e.threads.set(C, dto(C, X, "Orphan"));
  e.addOrch(A, X, "A");
  e.addOrch(B, X, "B");
  e.getErrors.set(A, notFoundErr);
  e.detach(C);
  const d = e.del(C, "DEMO-M10", X, "running");
  await e.pass();
  assert.equal(e.store.get(d.id)?.coordinator_thread_id, B);
  assert.equal(e.events().at(-1)?.candidates, 1);
  assert.equal(e.store.threadRole(A)?.role, "orchestrator");
  assert.equal(e.store.isRoleDetached(A), false);
});

// ── M11–M16 (condition B2) ──────────────────────────────────────────────

function b2Setup(t: TestContext) {
  const e = makeWorld(t);
  const C = "thr_demo_b2_orp";
  const T = "thr_demo_b2_cand";
  e.threads.set(C, dto(C, X, "Orphan"));
  e.addOrch(T, X, "Cand", e.clock.now - 30 * DAY);
  e.detach(C, e.clock.now);
  const orpDel = e.del(C, "DEMO-B2-ORP", Y, "running");
  return { e, C, T, orpDel };
}

test("PLUG-578 M11: B2 rejects quiet failed delegation aged 8 days", async (t) => {
  const { e, C, T, orpDel } = b2Setup(t);
  e.del(T, "DEMO-B2-C", Y, "failed", {
    createdAt: e.clock.now - 30 * DAY,
    updatedAt: e.clock.now - 8 * DAY,
  });
  await e.pass();
  const ev = e.events().at(-1)!;
  assert.equal(ev.outcome, "needs-owner");
  assert.equal(ev.reason, "candidate-unproven");
  assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, C);
});

test("PLUG-578 M12: B2 rejects queued task with entered_at 30d ago even if updated_at is 1m ago", async (t) => {
  const { e, C, T, orpDel } = b2Setup(t);
  e.queueTask(T, "DEMO-B2-Q", Y, e.clock.now - 30 * DAY, e.clock.now - MIN);
  await e.pass();
  const ev = e.events().at(-1)!;
  assert.equal(ev.outcome, "needs-owner");
  assert.equal(ev.reason, "candidate-unproven");
  assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, C);
});

test("PLUG-578 M13: B2 accepts live running delegation even aged 30 days", async (t) => {
  const { e, T, orpDel } = b2Setup(t);
  e.del(T, "DEMO-B2-L", Y, "running", {
    createdAt: e.clock.now - 30 * DAY,
    updatedAt: e.clock.now - 30 * DAY,
  });
  await e.pass();
  assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, T);
  assert.equal(e.events().at(-1)?.via, "home-single");
});

test("PLUG-578 M14: B2 accepts quiet failed delegation updated 6d ago (created 30d ago)", async (t) => {
  const { e, T, orpDel } = b2Setup(t);
  e.del(T, "DEMO-B2-6", Y, "failed", {
    createdAt: e.clock.now - 30 * DAY,
    updatedAt: e.clock.now - 6 * DAY,
  });
  await e.pass();
  assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, T);
});

test("PLUG-578 M15: B2 boundary — exactly 7d transfers; 7d + 1ms rejects", async (t) => {
  {
    const { e, T, orpDel } = b2Setup(t);
    e.del(T, "DEMO-B2-EQ", Y, "failed", {
      createdAt: e.clock.now - 30 * DAY,
      updatedAt: e.clock.now - 7 * DAY,
    });
    await e.pass();
    assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, T);
  }
  {
    const { e, C, T, orpDel } = b2Setup(t);
    e.del(T, "DEMO-B2-GT", Y, "failed", {
      createdAt: e.clock.now - 30 * DAY,
      updatedAt: e.clock.now - 7 * DAY - 1,
    });
    await e.pass();
    assert.equal(e.events().at(-1)?.outcome, "needs-owner");
    assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, C);
  }
});

test("PLUG-578 M16: B2 rejects fresh and live rows in another project Z", async (t) => {
  const { e, C, T, orpDel } = b2Setup(t);
  e.del(T, "DEMO-B2-Z1", Z, "running");
  e.del(T, "DEMO-B2-Z2", Z, "failed");
  await e.pass();
  assert.equal(e.events().at(-1)?.outcome, "needs-owner");
  assert.equal(e.store.get(orpDel.id)?.coordinator_thread_id, C);
});

// ── M17–M20 (coord read retry log limit) ────────────────────────────────

test("PLUG-578 M17: coord read 500 across 30 minute passes logs 3 lines, releases claim, never exhausts", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m17";
  e.addOrch(C, X, "M17");
  const d = e.del(C, "DEMO-M17", X, "done");
  e.store.setThreadInfo(d.id, "thr_demo_exec_m17");
  e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
  let reads = 0;
  const wd = e.makeWd({
    get: async ({ threadId }: { threadId: string }) => {
      if (threadId === C) {
        reads++;
        throw server500Err();
      }
      return dto(threadId, X, "M17");
    },
  });
  for (let i = 0; i < 30; i++) {
    await wd.reconcile();
    assert.equal(e.store.get(d.id)?.result_notified_at ?? null, null);
    assert.equal(e.store.findSetupError(e.store.get(d.id)!, "retry-exhausted"), undefined);
    e.clock.now += MIN;
  }
  assert.equal(reads, 30);
  assert.equal(e.coordReadLogs().length, 3);
});

test("PLUG-578 M18: two delegations failing coord read in same pass log one line each", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m18";
  e.addOrch(C, X, "M18");
  for (const k of ["DEMO-M18-1", "DEMO-M18-2"]) {
    const d = e.del(C, k, X, "done");
    e.store.setThreadInfo(d.id, `thr_demo_exec_${k}`);
    e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
  }
  const wd = e.makeWd({
    get: async () => { throw server500Err(); },
  });
  await wd.reconcile();
  assert.equal(e.coordReadLogs().length, 2);
});

test("PLUG-578 M19: changed error text and intervening ok read do not reset 10-minute log limit", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m19";
  e.addOrch(C, X, "M19");
  const d = e.del(C, "DEMO-M19", X, "done");
  e.store.setThreadInfo(d.id, "thr_demo_exec_m19");
  e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
  let mode: "e1" | "e2" | "ok" = "e1";
  const wd = e.makeWd({
    get: async () => {
      if (mode === "e1") throw server500Err("err one");
      if (mode === "e2") throw server500Err("err two");
      return dto(C, X, "M19");
    },
    send: async () => { throw server500Err("send fail"); },
  });
  await wd.reconcile(); // t=0m, log #1
  e.clock.now += 2 * MIN;
  mode = "e2";
  await wd.reconcile(); // t=2m, suppressed
  e.clock.now += 2 * MIN;
  mode = "ok";
  await wd.reconcile(); // t=4m, read ok, send fails
  e.clock.now += 2 * MIN;
  mode = "e2";
  await wd.reconcile(); // t=6m, still suppressed
  assert.equal(e.coordReadLogs().length, 1);
  e.clock.now += 4 * MIN;
  await wd.reconcile(); // t=10m, log #2
  assert.equal(e.coordReadLogs().length, 2);
});

test("PLUG-578 M20: executor output read errors keep logging on every pass", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m20";
  e.addOrch(C, X, "M20");
  const d = e.del(C, "DEMO-M20", X, "done");
  e.store.setThreadInfo(d.id, "thr_demo_exec_m20");
  e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
  const wd = e.makeWd({
    output: async () => { throw server500Err("output boom"); },
  });
  for (let i = 0; i < 4; i++) {
    await wd.reconcile();
    e.clock.now += MIN;
  }
  assert.equal(
    e.logs.filter((l) => l.msg.includes("orchestrator: output thr_demo_exec_m20")).length,
    4,
  );
});

// ── M21–M27 (push body) ─────────────────────────────────────────────────

async function runPushCase(
  t: TestContext,
  lang: "ru" | "en",
  title: string,
  keys: string[],
  counts: { delegations: number; releases: number; helpers: number; tasks: number },
  orphanId = "thr_demo_12345",
) {
  const e = makeWorld(t, { lang });
  e.threads.set(orphanId, dto(orphanId, X, title));
  e.addOrch("thr_demo_o1", X, "O1");
  e.addOrch("thr_demo_o2", X, "O2");
  e.detach(orphanId);
  e.store.metaSet(
    `orphan_since:${orphanId}`,
    JSON.stringify({
      since: e.clock.now - 11 * MIN,
      outcome: "ambiguous",
      candidates: 2,
      taskKeys: keys,
      counts,
      freshAt: e.clock.now,
      title,
      deleted: false,
      archived: false,
    }),
  );
  await e.rebinder.pushOrphanWork();
  assert.equal(e.pushes.length, 1);
  return { e, body: e.bodyOf(e.pushes[0]!) };
}

test("PLUG-578 M21: 10 keys of 8 chars, long title, RU and EN fit in 180 chars in exact order", async (t) => {
  const title = "A".repeat(60);
  const keys = Array.from({ length: 10 }, (_, i) => `DEMO-${String(i).padStart(3, "0")}`);
  const counts = { delegations: 3, releases: 0, helpers: 0, tasks: 8 };
  for (const lang of ["ru", "en"] as const) {
    const { body } = await runPushCase(t, lang, title, keys, counts, "thr_demo_12345");
    assert.ok(body.length <= 180, `${lang} length ${body.length}: ${body}`);
    assert.ok(body.startsWith(`${"A".repeat(31)}…: `), `${lang} title trim: ${body}`);
    const phrase =
      lang === "ru"
        ? "Скажите нужному координатору: продолжи за thr_demo_12345."
        : "Tell the coordinator you choose: continue for thr_demo_12345.";
    const countsPart = lang === "ru" ? "раздач 3, в очереди 8" : "delegations 3, queued 8";
    const iCounts = body.indexOf(countsPart);
    const iPhrase = body.indexOf(phrase);
    assert.ok(iCounts > 0 && iPhrase > iCounts, `${lang} order: ${body}`);
    assert.ok(!body.includes("выкладок") && !body.includes("releases"), `${lang} zero count`);
    assert.ok(!body.includes("помощников") && !body.includes("helpers"), `${lang} zero count`);
    const shownKeys = keys.filter((k) => body.includes(k));
    if (shownKeys.length > 0) {
      const iKeys = body.indexOf(shownKeys[0]!);
      assert.ok(iKeys > iPhrase, `${lang} keys after phrase: ${body}`);
      const m = body.match(lang === "ru" ? /и ещё (\d+)$/ : /and (\d+) more$/);
      assert.ok(m, `${lang} must have remainder: ${body}`);
      assert.equal(shownKeys.length + Number(m![1]), 10);
    }
  }
});

test("PLUG-578 M22: four counters at 999, 10 keys, long title fit in 180 chars with counts and phrase intact", async (t) => {
  const title = "B".repeat(60);
  const keys = Array.from({ length: 10 }, (_, i) => `DEMO-${String(i).padStart(3, "0")}`);
  const counts = { delegations: 999, releases: 999, helpers: 999, tasks: 999 };
  for (const lang of ["ru", "en"] as const) {
    const { body } = await runPushCase(t, lang, title, keys, counts, "thr_demo_12345");
    assert.ok(body.length <= 180, `${lang} length ${body.length}: ${body}`);
    const countsPart =
      lang === "ru"
        ? "раздач 999, выкладок 999, помощников 999, в очереди 999"
        : "delegations 999, releases 999, helpers 999, queued 999";
    const phrase =
      lang === "ru"
        ? "Скажите нужному координатору: продолжи за thr_demo_12345."
        : "Tell the coordinator you choose: continue for thr_demo_12345.";
    assert.ok(body.includes(countsPart), `${lang} missing counts: ${body}`);
    assert.ok(body.includes(phrase), `${lang} missing phrase: ${body}`);
  }
});

test("PLUG-578 M23: 2 keys, short title shows both keys without remainder", async (t) => {
  const { body } = await runPushCase(
    t,
    "ru",
    "Short",
    ["DM-1", "DM-2"],
    { delegations: 2, releases: 0, helpers: 0, tasks: 0 },
  );
  assert.ok(body.includes("DM-1, DM-2"));
  assert.ok(!body.includes("и ещё"));
});

test("PLUG-578 M24: 7 short keys show 5 keys and remainder 2", async (t) => {
  const keys = ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6", "A-7"];
  const { body } = await runPushCase(
    t,
    "ru",
    "Short",
    keys,
    { delegations: 7, releases: 0, helpers: 0, tasks: 0 },
  );
  assert.ok(body.includes("A-1, A-2, A-3, A-4, A-5 и ещё 2"));
  assert.ok(!body.includes("A-6"));
});

test("PLUG-578 M25: key longer than free space and helper without key omit keys and zero counts", async (t) => {
  // Key too long
  {
    const { body } = await runPushCase(
      t,
      "ru",
      "X".repeat(60),
      ["VERY_LONG_TASK_KEY_".repeat(5)],
      { delegations: 999, releases: 999, helpers: 999, tasks: 999 },
    );
    assert.ok(body.length <= 180);
    assert.ok(!body.includes("Задачи:"));
  }
  // Helper without key
  {
    const { body } = await runPushCase(
      t,
      "ru",
      "Short",
      [],
      { delegations: 0, releases: 0, helpers: 1, tasks: 0 },
    );
    assert.ok(body.includes("помощников 1"));
    assert.ok(!body.includes("Задачи:"));
    assert.ok(!body.includes("раздач"));
    assert.ok(!body.includes("выкладок"));
    assert.ok(!body.includes("в очереди"));
  }
});

test("PLUG-578 M26: push omits takeover command; owner status keeps command, 10 keys, all counts", async (t) => {
  const keys = Array.from({ length: 10 }, (_, i) => `K-${i}`);
  const counts = { delegations: 2, releases: 0, helpers: 1, tasks: 0 };
  const { e, body } = await runPushCase(t, "ru", "Title", keys, counts, "thr_demo_m26");
  assert.ok(!body.includes("bb orchestrator takeover"));
  const [entry] = orphanStatusEntries(e.store, e.clock.now, T_RU, "owner");
  assert.equal(entry!.command, "bb orchestrator takeover thr_demo_m26");
  for (const k of keys) assert.ok(entry!.line.includes(k));
  assert.ok(entry!.line.includes("раздач 2"));
  assert.ok(entry!.line.includes("выкладок 0"));
  assert.ok(entry!.line.includes("помощников 1"));
  assert.ok(entry!.line.includes("задач в очереди 0"));
});

test("PLUG-578 M27: legacy orphan_pushed setKey suppresses duplicate push; changing 10th key sends one", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_m27";
  const keys = Array.from({ length: 10 }, (_, i) => `DM-${String(i).padStart(2, "0")}`);
  e.threads.set(C, dto(C, X, "M27"));
  e.addOrch("thr_demo_o1", X, "O1");
  e.addOrch("thr_demo_o2", X, "O2");
  e.detach(C);
  for (const k of keys) e.del(C, k, X, "running");
  e.store.metaSet(`orphan_pushed:${C}`, JSON.stringify({ setKey: `${C}:${keys.join(",")}`, at: 1 }));
  await e.pass();
  e.clock.now += 11 * MIN;
  await e.pass();
  assert.equal(e.pushes.length, 0);
  e.db.prepare(`UPDATE delegations SET task_key = 'DM-99' WHERE coordinator_thread_id = ? AND task_key = 'DM-09'`).run(C);
  await e.pass();
  assert.equal(e.pushes.length, 1);
});

// ── Coordinator spec_review note #2 ─────────────────────────────────────

test("PLUG-578 note: not_found does not overwrite deleted:true/archived:false on already-detached archived orphan", async (t) => {
  const e = makeWorld(t);
  const C = "thr_demo_arc_orp";
  e.addOrch("thr_demo_arc_1", X, "O1");
  e.addOrch("thr_demo_arc_2", X, "O2");
  e.detach(C);
  e.del(C, "DEMO-ARC", X, "running");
  e.store.metaSet(
    `orphan_since:${C}`,
    JSON.stringify({
      since: e.clock.now - HOUR,
      outcome: "ambiguous",
      candidates: 2,
      taskKeys: ["DEMO-ARC"],
      counts: { delegations: 1, releases: 0, helpers: 0, tasks: 0 },
      freshAt: e.clock.now,
      title: "Archived orphan",
      deleted: false,
      archived: true,
    }),
  );
  e.getErrors.set(C, notFoundErr);
  await e.pass();
  const mark = JSON.parse(e.store.metaGet(`orphan_since:${C}`)!) as {
    title: string | null;
    deleted: boolean;
    archived: boolean | null;
  };
  assert.equal(mark.deleted, false, "not_found must not set deleted:true");
  assert.equal(mark.archived, null, "not_found is treated as unconfirmed/transient");
  assert.equal(mark.title, "Archived orphan");
});

test("PLUG-578 note: takeover nothing() for detached old thread does not mark not_found as deleted", async (t) => {
  const e = await makeTakeoverEnv(t);
  e.addOrch("thr_demo_det_old", "Detached old");
  e.addOrch("thr_demo_det_new", "Detached new");
  e.store.setThreadRole("thr_demo_det_old", "none", "owner");
  e.getErrors.set("thr_demo_det_old", notFoundErr);
  const res = await e.takeover("thr_demo_det_new", "thr_demo_det_old");
  assert.equal(res.exitCode, 0, JSON.stringify(res.body));
  assert.equal(res.body.outcome, "nothing");
  assert.equal(res.body.fromTitle, createT("en")("orphan.untitledThread"));
  // Direct orphanPushBody sanity check
  const sample = orphanPushBody(
    "thr_demo_det_old",
    { title: null, deleted: false, taskKeys: ["A-1"], counts: { delegations: 1, releases: 0, helpers: 0, tasks: 0 } },
    T_RU,
  );
  assert.ok(sample.length <= ORPHAN_PUSH_BODY_MAX);
  assert.ok(sample.includes("A-1"));
});

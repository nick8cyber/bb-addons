// orchestrator §47 (PLUG-558): orphan work of a withdrawn coordinator —
// transfer only to a known successor, waiting work visible to the owner.
// Real entries (rebinder passes, afterRoleWrite, watchdog delivery,
// release notice delivery), fake SDK; BB gone-thread errors come from the
// recorded fixture (§46.3 п.1).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import { CoordinatorWorktreeStore, DelegationStore, MIGRATIONS } from "../src/store.js";
import type { KeepAliveThreadDto } from "../src/keepalive.js";
import { createWatchdog } from "../src/watchdog.js";
import { deliverReleaseNotice } from "../src/release.js";
import type { Policy } from "../src/policy.js";
import type { TrackerLookup, TrackerStatusClient } from "../src/tracker-status.js";
import {
  createCoordinatorRebinder,
  orphanStatusEntries,
  threadRoleRpc,
} from "../server.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCliResult } from "../src/bb-cli.js";

const X = "proj_x";
const Y = "proj_y";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Dto = KeepAliveThreadDto & { title?: string | null };
type TrackerAnswer = "closed" | "open" | "unknown";

const ok = (payload?: unknown): BbCliResult => ({
  exitCode: 0,
  stdout: payload === undefined ? "" : JSON.stringify(payload),
  stderr: "",
});

const goneErr = () => makeBbThreadGoneError("thread_not_found");
const transientErr = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

const dto = (id: string, projectId: string | null, title: string | null, extra: Partial<Dto> = {}): Dto => ({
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

function env(t: TestContext) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  t.after(() => db.close());
  const store = new DelegationStore(db);
  const copies = new CoordinatorWorktreeStore(db);
  const clock = { now: Date.now() };
  const threads = new Map<string, Dto>();
  const getErrors = new Map<string, () => Error>();
  const getCalls: string[] = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const pushes: string[][] = [];
  const trackerCalls: string[][] = [];
  const state = {
    pushFails: false,
    tracker: (_key: string): TrackerAnswer => "open",
  };
  const rebinder = createCoordinatorRebinder({
    store,
    bbCli: {
      run: async (args) => {
        if (args[0] === "push-notifications") {
          pushes.push(args);
          return state.pushFails ? { exitCode: 1, stdout: "", stderr: "push plugin failed" } : ok();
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
        if (!found) throw goneErr();
        return { ...found };
      },
      send: async ({ threadId, input }) => {
        sends.push({ threadId, text: input[0]?.text ?? "" });
        return {};
      },
    },
    trackerTaskStatuses: async (keys) => {
      trackerCalls.push([...keys]);
      return new Map(keys.map((k) => [k, state.tracker(k)]));
    },
    resolveAlertThreadId: async () => "thr_owner_chat",
    now: () => clock.now,
    log: { warn: () => {}, info: () => {} },
  });

  const addOrch = (id: string, projectId: string, title: string, decidedAt?: number) => {
    store.setThreadRole(id, "orchestrator", "owner");
    threads.set(id, dto(id, projectId, title));
    if (decidedAt !== undefined) {
      db.prepare(`UPDATE thread_roles SET decided_at = ? WHERE thread_id = ?`).run(decidedAt, id);
    }
  };
  /** The orphan's role removed the way `afterRoleWrite` leaves it (no pass). */
  const detach = (id: string, removedAt = clock.now) => {
    store.setThreadRole(id, "none", "owner");
    store.metaSet(`role_removed:${id}`, String(removedAt));
  };
  const del = (
    coord: string,
    taskKey: string,
    projectId: string | null,
    status: "running" | "done" | "failed" | "reissued" | "cancelled" = "running",
  ) => {
    const row = store.insert({
      taskKey,
      coordinatorThreadId: coord,
      ...(projectId ? { projectId } : {}),
      level: "simple",
      route: "r1",
      preset: "p1",
      provider: "agy",
      now: clock.now,
    });
    db.prepare(`UPDATE delegations SET status = ?, finished_at = ? WHERE id = ?`).run(
      status,
      status === "running" ? null : clock.now,
      row.id,
    );
    return row;
  };
  const helper = (caller: string, projectId: string | null) => {
    const h = store.insertHelperChecked(
      { callerThreadId: caller, coordinatorThreadId: caller, projectId, preset: "p1" },
      { perCaller: 9 },
    );
    store.setHelperThread(h.id, `thr_helper_${h.id}`);
    store.setHelperStatus(h.id, "running");
    db.prepare(`UPDATE helpers SET updated_at = ? WHERE id = ?`).run(clock.now, h.id);
    return h;
  };
  const events = () =>
    store.listEvents("coordinator.rebind").map((e) => JSON.parse(e.payload) as Record<string, any>);
  const pass = () => rebinder.reconcileCoordinatorRebinds("reconcile");
  const mark = (id: string) => {
    const raw = store.metaGet(`orphan_since:${id}`);
    return raw ? (JSON.parse(raw) as Record<string, any>) : undefined;
  };
  const status = () => orphanStatusEntries(store, clock.now, T_RU);
  const bodyOf = (args: string[]) => args[args.indexOf("--body") + 1];

  return {
    db, store, copies, clock, threads, getErrors, getCalls, sends, pushes, trackerCalls, state,
    rebinder, addOrch, detach, del, helper, events, pass, mark, status, bodyOf,
  };
}

// ── п.1 ─────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.1: six orchestrators in the home project — nothing moves, one status line, one push per set", async (t) => {
  const e = env(t);
  const C = "thr_old_main";
  e.threads.set(C, dto(C, X, "Old main chat"));
  for (let i = 0; i < 6; i++) e.addOrch(`thr_orch_${i}`, X, `Orchestrator ${i}`);
  e.detach(C);
  const d1 = e.del(C, "AAA-1", X);

  await e.pass();
  await e.pass();
  assert.equal(e.store.get(d1.id)?.coordinator_thread_id, C);
  assert.deepEqual(e.sends, [], "no thread is woken");
  assert.equal(e.status().length, 0, "the block is empty in the first 10 minutes");
  assert.equal(e.pushes.length, 0);

  e.clock.now += 11 * MIN;
  const [entry, ...rest] = e.status();
  assert.equal(rest.length, 0);
  assert.ok(entry!.line.includes("Old main chat"));
  assert.ok(entry!.line.includes("AAA-1"));
  assert.ok(entry!.line.includes("раздач 1"));
  assert.ok(!entry!.line.includes(C), "no thread id in the line");
  assert.ok(!/bb orchestrator|takeover|сним|постав/i.test(entry!.line), "no command and no advice");
  assert.ok(!JSON.stringify(entry).includes(C), "no thread id in --json");
  assert.ok(!("threadId" in entry!) && !("command" in entry!));
  assert.equal(entry!.outcome, "ambiguous");
  assert.equal(entry!.fresh, true);

  await e.pass();
  assert.equal(e.pushes.length, 1);
  // §61.4 (PLUG-578): compact push body within 180 chars, no takeover command.
  const pushBody = e.bodyOf(e.pushes[0]!)!;
  assert.ok(pushBody.length <= 180, `push length ${pushBody.length}: ${pushBody}`);
  assert.ok(pushBody.includes("Old main chat"));
  assert.ok(pushBody.includes("раздач 1"));
  assert.ok(pushBody.includes(`продолжи за ${C}`));
  assert.ok(pushBody.includes("AAA-1"));
  assert.ok(!pushBody.includes("bb orchestrator takeover"));
  assert.ok(!pushBody.includes("\n"));
  assert.deepEqual(e.pushes[0]!.slice(-2), ["--thread", "thr_owner_chat"]);
  await e.pass();
  await e.pass();
  assert.equal(e.pushes.length, 1, "the same set is not pushed again");

  // A new task of the orphan — a new set — a second push.
  e.del(C, "AAA-2", X);
  await e.pass();
  assert.equal(e.pushes.length, 2);

  // Push failure — retry no earlier than in 10 minutes.
  e.state.pushFails = true;
  e.del(C, "AAA-3", X);
  await e.pass();
  assert.equal(e.pushes.length, 3);
  await e.pass();
  assert.equal(e.pushes.length, 3, "no retry before 10 minutes");
  e.state.pushFails = false;
  e.clock.now += 10 * MIN;
  await e.pass();
  assert.equal(e.pushes.length, 4);
  assert.match(JSON.parse(e.store.metaGet(`orphan_pushed:${C}`)!).setKey, /AAA-1,AAA-2,AAA-3$/);

  assert.deepEqual(e.sends, [], "0 lines about the orphan in agent threads");
  const evs = e.events();
  assert.equal(evs.length, 1, "repeated ambiguous is deduplicated per orphan");
  assert.equal(evs[0]!.outcome, "ambiguous");
  assert.equal(evs[0]!.candidates, 6);
  assert.equal(evs[0]!.projectId, X);
});

// ── п.2 ─────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.2: dedup per orphan — two orphans of one project keep their own signatures", async (t) => {
  const e = env(t);
  const A = "thr_orphan_a";
  const B = "thr_orphan_b";
  const N = "thr_orphan_nohome";
  e.threads.set(A, dto(A, X, "A"));
  e.threads.set(B, dto(B, Y, "B"));
  e.threads.set(N, dto(N, null, "N"));
  e.addOrch("thr_x1", X, "X1");
  e.addOrch("thr_x2", X, "X2");
  // Y: one candidate without the В2 condition (role long before, no work).
  e.addOrch("thr_y1", Y, "Y1", e.clock.now - 30 * DAY);
  e.detach(A);
  store_set_none(e, B);
  e.detach(N);
  e.del(A, "TWO-1", X);
  e.del(B, "TWO-2", X);
  e.del(N, "TWO-3", X);

  for (let i = 0; i < 10; i++) await e.pass();
  const byOrphan = (id: string) => e.events().filter((ev) => ev.fromThreadIds[0] === id);
  assert.equal(byOrphan(A).length, 1);
  assert.equal(byOrphan(A)[0]!.outcome, "ambiguous");
  assert.equal(byOrphan(A)[0]!.projectId, X);
  assert.equal(byOrphan(B).length, 1);
  assert.equal(byOrphan(B)[0]!.outcome, "needs-owner");
  assert.equal(byOrphan(B)[0]!.reason, "candidate-unproven");
  assert.equal(byOrphan(B)[0]!.projectId, Y, "the home project, not the project of the work");
  assert.equal(byOrphan(N).length, 1);
  assert.equal(byOrphan(N)[0]!.outcome, "no-coordinator");
  assert.equal(byOrphan(N)[0]!.reason, "home-unknown");
  assert.equal(byOrphan(N)[0]!.projectId, null);
});

/** A detached orphan without `role_removed:` (pre-r34.65 removal). */
function store_set_none(e: ReturnType<typeof env>, id: string) {
  e.store.setThreadRole(id, "none", "owner");
}

// ── п.3 / п.12 ──────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.3 + п.12: work in Y, orphan and candidate in X — the В2 condition decides", async (t) => {
  const C = "thr_old";
  const K = "thr_cand";
  const setup = (t: TestContext, decidedOffset: number | null, opts: { removed?: boolean } = {}) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Old"));
    const removedAt = e.clock.now;
    e.addOrch(K, X, "Candidate", decidedOffset === null ? undefined : removedAt + decidedOffset);
    if (opts.removed === false) store_set_none(e, C);
    else e.detach(C, removedAt);
    return e;
  };

  await t.test("role after role_removed — everything moves (Y and no project), worktrees untouched", async (t) => {
    const e = setup(t, +MIN);
    const dy = e.del(C, "Y-1", Y);
    const h = e.helper(C, null);
    e.store.insertTask({ taskKey: "Y-2", projectId: Y, coordinatorThreadId: C, route: "simple", level: "simple" }, e.clock.now);
    const wt = e.copies.register({ coordinatorThreadId: C, projectId: X, envId: "env_old" }, e.clock.now);
    await e.pass();
    assert.equal(e.store.get(dy.id)?.coordinator_thread_id, K);
    assert.equal(e.store.helper(h.id)?.caller_thread_id, K);
    assert.equal(e.store.getTask("Y-2")?.coordinator_thread_id, K);
    assert.equal(e.copies.byId(wt.id)?.coordinator_thread_id, C, "п.12: coordinator_worktrees are not moved");
    const ev = e.events().at(-1)!;
    assert.equal(ev.outcome, "rebound");
    assert.equal(ev.via, "home-single");
    assert.equal(ev.skippedNoProject, 0);
    assert.equal(ev.projectId, X);
    const toK = e.sends.filter((s) => s.threadId === K);
    assert.equal(toK.length, 1, "one summary line to the target");
    assert.match(toK[0]!.text, /без проекта: 1/);
    assert.equal(e.sends.filter((s) => s.threadId === C).length, 0);
    assert.equal(e.mark(C), undefined);
  });

  await t.test("role 1 minute before the removal — the day window", async (t) => {
    const e = setup(t, -MIN);
    const dy = e.del(C, "Y-1", Y);
    await e.pass();
    assert.equal(e.store.get(dy.id)?.coordinator_thread_id, K);
  });

  await t.test("role 25 hours before, no work in Y — needs-owner, status and push after 10 minutes", async (t) => {
    const e = setup(t, -25 * HOUR);
    const dy = e.del(C, "Y-1", Y);
    await e.pass();
    assert.equal(e.store.get(dy.id)?.coordinator_thread_id, C);
    const ev = e.events().at(-1)!;
    assert.equal(ev.outcome, "needs-owner");
    assert.equal(ev.reason, "candidate-unproven");
    assert.equal(ev.candidates, 1);
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.equal(e.status().length, 1);
    assert.equal(e.pushes.length, 1);
  });

  await t.test("no role_removed mark and no work in Y — needs-owner", async (t) => {
    const e = setup(t, -MIN, { removed: false });
    e.del(C, "Y-1", Y);
    await e.pass();
    assert.equal(e.events().at(-1)!.outcome, "needs-owner");
  });

  await t.test("candidate delegated in Y within 7 days, or holds unfinished work in Y — transfer", async (t) => {
    for (const kind of ["recent", "unfinished"] as const) {
      await t.test(kind, async (t) => {
        const e = setup(t, -30 * DAY);
        const dy = e.del(C, "Y-1", Y);
        const own = e.del(K, "Y-9", Y, kind === "recent" ? "done" : "running");
        if (kind === "recent") {
          e.db.prepare(`UPDATE delegations SET result_notified_at = ?, merge_status = 'merged' WHERE id = ?`)
            .run(e.clock.now, own.id);
        }
        await e.pass();
        assert.equal(e.store.get(dy.id)?.coordinator_thread_id, K);
        assert.equal(e.events().at(-1)!.via, "home-single");
      });
    }
  });

  await t.test("candidate works only in X (no orphan work there), or its Y delegation is older than 7 days — needs-owner", async (t) => {
    for (const kind of ["only-x", "old-y"] as const) {
      await t.test(kind, async (t) => {
        const e = setup(t, -30 * DAY);
        e.del(C, "Y-1", Y);
        const own = e.del(K, "Z-1", kind === "only-x" ? X : Y, "done");
        e.db.prepare(`UPDATE delegations SET result_notified_at = ?, merge_status = 'merged', created_at = ? WHERE id = ?`)
          .run(e.clock.now, kind === "old-y" ? e.clock.now - 8 * DAY : e.clock.now, own.id);
        await e.pass();
        assert.equal(e.events().at(-1)!.outcome, "needs-owner");
      });
    }
  });

  await t.test("orphan with rows without a project only, candidate role older than a day — needs-owner", async (t) => {
    const e = setup(t, -2 * DAY);
    e.helper(C, null);
    await e.pass();
    assert.equal(e.events().at(-1)!.outcome, "needs-owner");
  });

  await t.test("one orchestrator in Y, none in X — no-coordinator (the work-project rule is gone)", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Old"));
    e.addOrch("thr_y_only", Y, "Y coord");
    e.detach(C);
    const dy = e.del(C, "Y-1", Y);
    await e.pass();
    assert.equal(e.events().at(-1)!.outcome, "no-coordinator");
    assert.equal(e.store.get(dy.id)?.coordinator_thread_id, C);
  });
});

// ── п.4 ─────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.4: orphan without a project — deleted coordinator with one null-project helper", async (t) => {
  const C = "thr_deleted_coord";

  await t.test("markCoordinatorGone → no-coordinator home-unknown → status after 10 minutes and exactly one push", async (t) => {
    const e = env(t);
    e.store.setThreadRole(C, "orchestrator", "owner");
    e.helper(C, null);
    assert.equal(e.store.threadFacts(C), undefined);
    assert.equal(e.rebinder.markCoordinatorGone(C), true);
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached(C), true);
    const ev = e.events().at(-1)!;
    assert.equal(ev.outcome, "no-coordinator");
    assert.equal(ev.reason, "home-unknown");
    assert.equal(e.mark(C)?.deleted, true);
    const before = e.getCalls.length;
    e.clock.now += 11 * MIN;
    const [entry] = e.status();
    assert.equal(e.getCalls.length, before, "status reads no SDK");
    assert.match(entry!.line, /удалённый тред/);
    await e.pass();
    await e.pass();
    await e.pass();
    assert.equal(e.pushes.length, 1);
  });

  await t.test("role removed before the plugin start — the 60 s pass alone finds it", async (t) => {
    const e = env(t);
    store_set_none(e, C);
    e.helper(C, null);
    await e.rebinder.reconcileCoordinatorRebinds("startup");
    assert.equal(e.events().at(-1)!.reason, "home-unknown");
    e.clock.now += 11 * MIN;
    await e.pass();
    await e.pass();
    assert.equal(e.pushes.length, 1);
    assert.match(e.status()[0]!.line, /удалённый тред/);
  });

  await t.test("a bb handoff pair is checked before «home unknown» — the helper moves, skippedNoProject 0", async (t) => {
    const e = env(t);
    const S = "thr_successor";
    store_set_none(e, C);
    const h = e.helper(C, null);
    e.addOrch(S, Y, "Successor");
    e.store.metaSet(`handoff_role:${S}`, JSON.stringify({ source: C, role: "orchestrator", via: "source-thread-id", at: e.clock.now }));
    await e.pass();
    assert.equal(e.store.helper(h.id)?.caller_thread_id, S);
    const ev = e.events().at(-1)!;
    assert.equal(ev.outcome, "rebound");
    assert.equal(ev.via, "handoff-pair");
    assert.equal(ev.skippedNoProject, 0);
  });
});

// ── п.5 ─────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.5: home project only from the DTO — deferred on the removal is recounted by the pass", async (t) => {
  const C = "thr_dto_home";
  const K = "thr_x_cand";
  const setup = (t: TestContext) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Dto home"));
    e.store.setThreadRole(C, "orchestrator", "owner");
    e.addOrch(K, X, "X cand");
    const h = e.helper(C, null);
    const rpc = threadRoleRpc(e.store, {
      getThread: async () => ({ parentThreadId: null, projectId: X }),
      afterRoleWrite: e.rebinder.afterRoleWrite,
    });
    return { e, h, rpc };
  };

  await t.test("transient candidate read → deferred; the next pass moves it, mark removed, no push", async (t) => {
    const { e, h, rpc } = setup(t);
    e.getErrors.set(K, transientErr);
    await rpc.setThreadRole({ threadId: C, role: "none" });
    await e.rebinder.waitForBackground();
    assert.equal(e.events().at(-1)!.outcome, "deferred");
    assert.ok(e.mark(C));
    e.getErrors.delete(K);
    await e.pass();
    assert.equal(e.store.helper(h.id)?.caller_thread_id, K);
    assert.equal(e.events().at(-1)!.via, "home-single");
    assert.equal(e.mark(C), undefined);
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.equal(e.pushes.length, 0);
  });

  await t.test("reads keep failing — every pass recounts, one event by dedup, status after 10 minutes", async (t) => {
    const { e, rpc } = setup(t);
    e.getErrors.set(K, transientErr);
    await rpc.setThreadRole({ threadId: C, role: "none" });
    await e.rebinder.waitForBackground();
    const reads = e.getCalls.filter((id) => id === K).length;
    for (let i = 0; i < 5; i++) await e.pass();
    assert.ok(e.getCalls.filter((id) => id === K).length >= reads + 5, "each pass recounts");
    assert.equal(e.events().length, 1);
    e.clock.now += 11 * MIN;
    assert.equal(e.status().length, 1);
  });
});

// ── п.6 ─────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.6: freshness and archive", async (t) => {
  const C = "thr_orphan_fresh";
  const twoOrchestrators = (e: ReturnType<typeof env>) => {
    e.addOrch("thr_o1", X, "O1");
    e.addOrch("thr_o2", X, "O2");
  };

  await t.test("newest row 8 days old — status only; a new delegation makes it fresh → one push", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Old work"));
    twoOrchestrators(e);
    e.detach(C);
    const old = e.del(C, "OLD-1", X);
    e.db.prepare(`UPDATE delegations SET updated_at = ? WHERE id = ?`).run(e.clock.now - 8 * DAY, old.id);
    await e.pass();
    e.clock.now += 11 * MIN;
    for (let i = 0; i < 5; i++) await e.pass();
    assert.equal(e.status().length, 1);
    assert.equal(e.status()[0]!.fresh, false);
    assert.equal(e.pushes.length, 0);
    e.del(C, "NEW-1", X);
    await e.pass();
    await e.pass();
    assert.equal(e.pushes.length, 1);
  });

  await t.test("detached archived thread — status with «в архиве», no push; unarchived → one push, role stays none", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Archived chat", { archivedAt: e.clock.now - HOUR }));
    twoOrchestrators(e);
    e.detach(C);
    e.del(C, "ARC-1", X);
    await e.pass();
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.match(e.status()[0]!.line, /в архиве/);
    assert.equal(e.pushes.length, 0);
    e.threads.set(C, dto(C, X, "Archived chat"));
    await e.pass();
    assert.doesNotMatch(e.status()[0]!.line, /в архиве/);
    assert.equal(e.pushes.length, 1);
    assert.equal(e.store.threadRole(C)?.role, "none");
  });

  await t.test("detached archived thread with a single proven candidate — transfer like any orphan", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Archived chat", { archivedAt: e.clock.now - HOUR }));
    e.addOrch("thr_single", X, "Single");
    e.detach(C);
    const d = e.del(C, "ARC-2", X);
    await e.pass();
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, "thr_single");
  });

  await t.test("orphan DTO unreadable — no push until read; title and deleted kept from the last processing", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Known title"));
    twoOrchestrators(e);
    e.detach(C);
    e.del(C, "DTO-1", X);
    await e.pass();
    e.getErrors.set(C, transientErr);
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.equal(e.mark(C)?.archived, null);
    assert.equal(e.mark(C)?.title, "Known title");
    assert.equal(e.mark(C)?.deleted, false);
    assert.equal(e.pushes.length, 0);
    e.getErrors.delete(C);
    await e.pass();
    assert.equal(e.pushes.length, 1);
  });

  await t.test("queue task entered 30 days ago, updated a minute ago by the service sync — old work, no push", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Queue only"));
    twoOrchestrators(e);
    e.detach(C);
    e.store.insertTask({ taskKey: "Q-OLD", projectId: X, coordinatorThreadId: C, route: "simple", level: "simple" }, e.clock.now - 30 * DAY);
    e.db.prepare(`UPDATE task_queue SET updated_at = ? WHERE task_key = 'Q-OLD'`).run(e.clock.now - MIN);
    await e.pass();
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.equal(e.status()[0]!.fresh, false);
    assert.equal(e.pushes.length, 0);
  });

  await t.test("archived coordinator with its role — only a status line (§60.7 п.1): no transfer, event or push", async (t) => {
    const e = env(t);
    e.addOrch(C, X, "Archived coord");
    e.threads.set(C, dto(C, X, "Archived coord", { archivedAt: e.clock.now - HOUR }));
    const d = e.del(C, "KEEP-1", X);
    await e.rebinder.orphanAuditPass();
    await e.pass();
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.equal(e.store.threadRole(C)?.role, "orchestrator");
    assert.equal(e.mark(C), undefined);
    assert.deepEqual(e.status().map((s) => [s.outcome, s.archived]), [["archived", true]]);
    assert.equal(e.pushes.length, 0);
    assert.equal(e.events().length, 0);
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, C);
  });
});

// ── п.9 ─────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.9: the bb handoff pair", async (t) => {
  const C = "thr_handoff_src";
  const pair = (e: ReturnType<typeof env>, S: string, via: string) =>
    e.store.metaSet(`handoff_role:${S}`, JSON.stringify({ source: C, role: "orchestrator", via, at: e.clock.now }));

  await t.test("one live successor — handoff-pair even with several orchestrators at home", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Src"));
    e.addOrch("thr_o1", X, "O1");
    e.addOrch("thr_o2", X, "O2");
    e.addOrch("thr_s", X, "S");
    pair(e, "thr_s", "failover");
    e.detach(C);
    const d = e.del(C, "HP-1", X);
    await e.pass();
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, "thr_s");
    assert.equal(e.events().at(-1)!.via, "handoff-pair");
  });

  await t.test("two live successors — ambiguous", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Src"));
    e.addOrch("thr_s1", X, "S1");
    e.addOrch("thr_s2", Y, "S2");
    pair(e, "thr_s1", "attachment");
    pair(e, "thr_s2", "handoff-list");
    e.detach(C);
    e.del(C, "HP-2", X);
    await e.pass();
    assert.equal(e.events().at(-1)!.outcome, "ambiguous");
    assert.equal(e.events().at(-1)!.candidates, 2);
  });

  await t.test("two successors, one read answers 500 — deferred, nothing moves (review blocker 2)", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Src"));
    e.addOrch("thr_s1", X, "S1");
    e.addOrch("thr_s2", Y, "S2");
    pair(e, "thr_s1", "attachment");
    pair(e, "thr_s2", "handoff-list");
    e.getErrors.set("thr_s2", () => Object.assign(new Error("HTTP 500: Internal Server Error"), { status: 500 }));
    e.detach(C);
    const d = e.del(C, "HP-4", X);
    await e.pass();
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, C, "no transfer to the readable successor");
    assert.equal(e.events().at(-1)!.outcome, "deferred");
    assert.equal(e.mark(C)?.outcome, "deferred");
    assert.deepEqual(e.sends, []);
    e.getErrors.delete("thr_s2");
    await e.pass();
    assert.equal(e.events().at(-1)!.outcome, "ambiguous");
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, C);
  });

  await t.test("via unresolved — no pair, the home rule follows", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Src"));
    e.addOrch("thr_s", Y, "S");
    pair(e, "thr_s", "unresolved");
    e.addOrch("thr_home", X, "Home");
    e.detach(C);
    const d = e.del(C, "HP-3", X);
    await e.pass();
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, "thr_home");
    assert.equal(e.events().at(-1)!.via, "home-single");
  });
});

// ── п.10 ────────────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.10: closed-task tails", async (t) => {
  const C = "thr_tails";
  const T = "thr_tail_target";
  const setup = (t: TestContext) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Tails"));
    e.addOrch(T, X, "Target");
    e.detach(C);
    return e;
  };

  await t.test("closed key with quiet rows only stays, counts in skippedClosed, not in the summary", async (t) => {
    const e = setup(t);
    e.state.tracker = (k) => (k === "TL-1" ? "closed" : "open");
    const quiet = e.del(C, "TL-1", X, "done");
    e.db.prepare(`UPDATE delegations SET result_notified_at = ? WHERE id = ?`).run(e.clock.now, quiet.id);
    e.store.insertTask({ taskKey: "TL-1", projectId: X, coordinatorThreadId: C, route: "simple", level: "simple" }, e.clock.now);
    const live = e.del(C, "TL-2", X);
    await e.pass();
    assert.equal(e.store.get(quiet.id)?.coordinator_thread_id, C);
    assert.equal(e.store.getTask("TL-1")?.coordinator_thread_id, C);
    assert.equal(e.store.get(live.id)?.coordinator_thread_id, T);
    const ev = e.events().at(-1)!;
    assert.equal(ev.skippedClosed, 1);
    const summary = e.sends.find((s) => s.threadId === T)!.text;
    assert.ok(!summary.includes("TL-1"));
    assert.deepEqual(e.trackerCalls, [["TL-1"]], "one batch per pass; the live key is not read");
  });

  for (const variant of ["running", "undelivered", "auditing", "publishing", "notice", "pr-open", "pr-merging"] as const) {
    await t.test(`closed key with a ${variant} row moves whole and is never read`, async (t) => {
      const e = setup(t);
      e.state.tracker = () => "closed";
      // The quiet row of the key — its queue task.
      e.store.insertTask({ taskKey: "TL-3", projectId: X, coordinatorThreadId: C, route: "simple", level: "simple" }, e.clock.now);
      if (variant === "running") e.del(C, "TL-3", X);
      else if (variant === "undelivered") e.del(C, "TL-3", X, "cancelled");
      else {
        const rel = e.store.insertRelease({
          taskKey: "TL-3", coordinatorThreadId: C, projectId: X, repoPath: "/tmp/r",
          branch: "feat/tl", targetAction: "pr", targetBranch: "main",
        });
        const set =
          variant === "auditing" ? `status = 'auditing'`
          : variant === "publishing" ? `status = 'publishing'`
          : variant === "notice" ? `status = 'rejected', notice_text = 'line', notified_at = NULL`
          : `status = 'published', notified_at = ${e.clock.now}, pr_url = 'u', pr_state = '${variant === "pr-open" ? "open" : "merging"}'`;
        e.db.prepare(`UPDATE releases SET ${set} WHERE id = ?`).run(rel.id);
      }
      await e.pass();
      assert.equal(e.store.getTask("TL-3")?.coordinator_thread_id, T, "the whole key moves");
      assert.deepEqual(e.trackerCalls, [], "a key with live rows is not read");
    });
  }

  await t.test("failed top and earlier reissued, both without delivery — a tail", async (t) => {
    const e = setup(t);
    e.state.tracker = () => "closed";
    const early = e.del(C, "TL-4", X, "reissued");
    const top = e.del(C, "TL-4", X, "failed");
    await e.pass();
    assert.equal(e.store.get(top.id)?.coordinator_thread_id, C);
    assert.equal(e.store.get(early.id)?.coordinator_thread_id, C);
    assert.equal(e.events().length, 0, "only tails — no event");
    assert.equal(e.mark(C), undefined);
  });

  await t.test("unknown status — the key stays, the rest moves; only such a key — deferred tracker-unknown without event and without push; done next pass → nothing", async (t) => {
    const e = setup(t);
    e.state.tracker = () => "unknown";
    const q = e.del(C, "TL-5", X, "failed");
    const live = e.del(C, "TL-6", X);
    await e.pass();
    assert.equal(e.store.get(q.id)?.coordinator_thread_id, C);
    assert.equal(e.store.get(live.id)?.coordinator_thread_id, T);
    assert.equal(e.events().at(-1)!.trackerUnknown, 1, JSON.stringify(e.events()));

    const C2 = "thr_tails_only_unknown";
    e.threads.set(C2, dto(C2, X, "Unknown only"));
    e.detach(C2);
    e.del(C2, "TL-7", X, "failed");
    const before = e.events().length;
    const reads = e.getCalls.filter((id) => id === C2).length;
    await e.pass();
    assert.equal(e.getCalls.filter((id) => id === C2).length, reads + 1, `the thread is read (step 2): ${JSON.stringify(e.getCalls)}`);
    const m = e.mark(C2)!;
    assert.equal(m.outcome, "deferred");
    assert.equal(m.reason, "tracker-unknown");
    assert.equal(m.title, "Unknown only");
    assert.equal(m.archived, false);
    assert.equal(e.events().length, before, "no event for tracker-unknown");
    e.clock.now += 11 * MIN;
    await e.pass();
    // Both orphans now wait only on the unknown key: C (its other work moved)
    // and C2 — each shows in status.
    assert.equal(e.status().filter((x) => x.title === "Unknown only").length, 1, "status shows it");
    assert.equal(e.status().length, 2);
    assert.equal(e.pushes.length, 0, "but no push (status only)");
    e.state.tracker = () => "closed";
    await e.pass();
    assert.equal(e.mark(C2), undefined);
    assert.equal(e.status().length, 0);
  });

  await t.test("only tails — nothing over 10 passes, a stale mark is removed", async (t) => {
    const e = setup(t);
    e.state.tracker = () => "closed";
    e.del(C, "TL-8", X, "failed");
    e.store.metaSet(`orphan_since:${C}`, JSON.stringify({ since: e.clock.now - HOUR, outcome: "ambiguous", candidates: 2, taskKeys: ["TL-8"], counts: {}, freshAt: 0, title: "Tails", deleted: false, archived: false }));
    for (let i = 0; i < 10; i++) await e.pass();
    assert.equal(e.events().length, 0);
    assert.equal(e.mark(C), undefined);
  });
});

// ── watchdog trackerTaskStatuses (§47.3 п.2) ────────────────────────────

test("PLUG-558 §47.3 п.2: watchdog.trackerTaskStatuses — one lookupMany batch, missing/invalid-key open, cache 10 minutes", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  let now = Date.now();
  const calls: string[][] = [];
  const answers: Record<string, TrackerLookup> = {
    "DN-1": { kind: "found", status: "done" },
    "OP-1": { kind: "found", status: "in_progress" },
    "MS-1": { kind: "missing" },
    "bad key": { kind: "invalid-key" },
    "ER-1": { kind: "error", reason: "rpc" },
    "DF-1": { kind: "deferred", reason: "pass-keys" },
  };
  const client: TrackerStatusClient = {
    lookupMany: async (keys) => {
      calls.push([...keys]);
      return new Map(keys.map((k) => [k, answers[k]!]));
    },
  };
  const wd = createWatchdog(minimalWatchdogDeps(store, () => now, { trackerStatusClient: client }));
  const keys = Object.keys(answers);
  const res = await wd.trackerTaskStatuses(keys);
  assert.equal(calls.length, 1);
  assert.equal(res.get("DN-1"), "closed");
  assert.equal(res.get("OP-1"), "open");
  assert.equal(res.get("MS-1"), "open");
  assert.equal(res.get("bad key"), "open");
  assert.equal(res.get("ER-1"), "unknown");
  assert.equal(res.get("DF-1"), "unknown");
  await wd.trackerTaskStatuses(["DN-1", "OP-1", "MS-1"]);
  assert.equal(calls.length, 1, "fresh cache — no read within 10 minutes");
  now += 11 * MIN;
  await wd.trackerTaskStatuses(["DN-1"]);
  assert.equal(calls.length, 2);
  db.close();
});

function minimalWatchdogDeps(
  store: DelegationStore,
  now: () => number,
  extra: Record<string, unknown> = {},
  threads: Partial<Record<string, unknown>> = {},
) {
  const policy: Policy = {
    version: 1,
    routes: { r1: { provider: "agy", preset: "p1", trust: "trusted-cloud" } },
    levels: { simple: { chain: ["r1"] } },
  };
  return {
    store,
    now,
    policy: () => policy,
    loadPolicy: async () => ({ policy, errors: [], warnings: [], unavailableRoutes: [] }),
    dispatch: async () => ({ threadId: "thr_x", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: <R>(fn: () => Promise<R>) => fn(),
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle", projectId: X }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      send: async () => ({}),
      stop: async () => ({}),
      output: async () => ({ output: "worker summary" }),
      update: async () => ({}),
      ...threads,
    },
    bbCli: { run: async () => ok() },
    ...extra,
  } as unknown as Parameters<typeof createWatchdog>[0];
}

// ── п.7 / п.8 ───────────────────────────────────────────────────────────

test("PLUG-558 §47.9 п.7: held result and release line reach the successor exactly once; the release that closed the task is not a tail", async (t) => {
  const e = env(t);
  const C = "thr_held";
  const S = "thr_new_coord";
  e.threads.set(C, dto(C, X, "Held"));
  e.detach(C);
  // A finished result waiting past the BB grace window.
  const done = e.del(C, "HD-1", X, "done");
  e.store.setThreadInfo(done.id, "thr_exec_hd");
  e.store.addSetupError(done.id, "result-window", String(e.clock.now - HOUR));
  // The release that closed the task itself: published, line not delivered.
  const rel = e.store.insertRelease({
    taskKey: "HD-2", coordinatorThreadId: C, projectId: X, repoPath: "/tmp/r",
    branch: "feat/hd", targetAction: "push", targetBranch: "main",
  });
  e.db.prepare(`UPDATE releases SET status = 'published', notice_text = 'Выложено HD-2', notice_kind = 'published' WHERE id = ?`).run(rel.id);
  e.state.tracker = () => "closed";

  const sentTo: string[] = [];
  const comments: string[][] = [];
  const noticeDeps = {
    store: e.store,
    threads: { send: async ({ threadId }: { threadId: string }) => { sentTo.push(threadId); return {}; } },
    bbCli: { run: async (args: string[]) => { if (args[0] === "tasks") comments.push(args); return ok(); } },
    markCoordinatorGone: e.rebinder.markCoordinatorGone,
  };
  // Detached: comment once, no send.
  assert.equal(await deliverReleaseNotice(noticeDeps, e.store.getRelease(rel.id)!), false);
  assert.equal(await deliverReleaseNotice(noticeDeps, e.store.getRelease(rel.id)!), false);
  assert.equal(comments.length, 1);
  assert.deepEqual(sentTo, []);

  e.addOrch(S, X, "New");
  e.store.metaSet(`handoff_role:${S}`, JSON.stringify({ source: C, role: "orchestrator", via: "attachment", at: e.clock.now }));
  await e.pass();
  assert.equal(e.store.getRelease(rel.id)?.coordinator_thread_id, S, "a published release with an undelivered line is never a tail");
  assert.equal(e.store.get(done.id)?.coordinator_thread_id, S);

  assert.equal(await deliverReleaseNotice(noticeDeps, e.store.getRelease(rel.id)!), true);
  assert.equal(await deliverReleaseNotice(noticeDeps, e.store.getRelease(rel.id)!), false);
  assert.deepEqual(sentTo, [S]);
  assert.equal(comments.length, 1, "the comment is not repeated");

  const delivered: string[] = [];
  const wd = createWatchdog(minimalWatchdogDeps(e.store, () => e.clock.now, {}, {
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle", projectId: X }),
    send: async ({ threadId }: { threadId: string }) => { delivered.push(threadId); return {}; },
  }));
  await wd.reconcile();
  await wd.reconcile();
  assert.deepEqual(delivered.filter((id) => id === S).length, 1);
  assert.equal(delivered.filter((id) => id === C).length, 0);
});

test("PLUG-558 §47.9 п.8: withdrawn coordinators — release line, deliverResult, callerSend refusal, orphanAuditPass", async (t) => {
  await t.test("release: deleted coordinator → markCoordinatorGone, one comment, claim released, successor gets the line", async (t) => {
    const e = env(t);
    const C = "thr_rel_deleted";
    e.addOrch(C, X, "Rel coord");
    e.threads.delete(C);
    e.store.noteThreadSeen(C, e.clock.now, X, null);
    const rel = e.store.insertRelease({
      taskKey: "RL-1", coordinatorThreadId: C, projectId: X, repoPath: "/tmp/r",
      branch: "feat/rl", targetAction: "push", targetBranch: "main",
    });
    e.db.prepare(`UPDATE releases SET status = 'published', notice_text = 'line one', notice_kind = 'published' WHERE id = ?`).run(rel.id);
    const comments: string[][] = [];
    const sent: string[] = [];
    const deps = {
      store: e.store,
      threads: {
        send: async ({ threadId }: { threadId: string }) => {
          if (threadId === C) throw goneErr();
          sent.push(threadId);
          return {};
        },
      },
      bbCli: { run: async (args: string[]) => { if (args[0] === "tasks") comments.push(args); return ok(); } },
      markCoordinatorGone: e.rebinder.markCoordinatorGone,
    };
    assert.equal(await deliverReleaseNotice(deps, rel), false);
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached(C), true);
    assert.equal(e.store.getRelease(rel.id)?.notified_at, null, "claim released at once, notified_at open");
    await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!);
    assert.equal(comments.length, 1);
    e.addOrch("thr_rel_succ", X, "Succ");
    await e.pass();
    assert.equal(await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!), true);
    assert.deepEqual(sent, ["thr_rel_succ"]);
    assert.ok((e.store.getRelease(rel.id)?.notified_at ?? 0) > 0);
    assert.equal(comments.length, 1);
  });

  await t.test("release: self-reload-pending — no comment; PR mode — one comment per text", async (t) => {
    const e = env(t);
    const C = "thr_rel_detached";
    e.detach(C);
    const rel = e.store.insertRelease({
      taskKey: "RL-2", coordinatorThreadId: C, projectId: X, repoPath: "/tmp/r",
      branch: "feat/rl2", targetAction: "pr", targetBranch: "main",
    });
    const comments: string[] = [];
    const sent: string[] = [];
    const deps = {
      store: e.store,
      threads: { send: async ({ threadId }: { threadId: string }) => { sent.push(threadId); return {}; } },
      bbCli: { run: async (args: string[]) => { if (args[0] === "tasks") comments.push(args[args.indexOf("--body") + 1]!); return ok(); } },
    };
    e.db.prepare(`UPDATE releases SET notice_text = 'reload', notice_kind = 'self-reload-pending' WHERE id = ?`).run(rel.id);
    await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!);
    assert.deepEqual(comments, []);
    e.db.prepare(`UPDATE releases SET notice_text = 'PR открыт', notice_kind = 'pr-opened' WHERE id = ?`).run(rel.id);
    await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!);
    await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!);
    e.db.prepare(`UPDATE releases SET notice_text = 'PR влит', notice_kind = 'pr-merged' WHERE id = ?`).run(rel.id);
    await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!);
    await deliverReleaseNotice(deps, e.store.getRelease(rel.id)!);
    assert.deepEqual(comments, ["PR открыт", "PR влит"]);
    assert.deepEqual(sent, [], "a detached coordinator gets no send attempt");
  });

  await t.test("deliverResult: deleted coordinator → markCoordinatorGone, claim released, successor gets it once; archived keeps the old behaviour", async (t) => {
    const e = env(t);
    const C = "thr_res_deleted";
    const A = "thr_res_archived";
    e.addOrch(C, X, "Deleted");
    e.threads.delete(C);
    e.store.noteThreadSeen(C, e.clock.now, X, null);
    e.addOrch(A, X, "Archived");
    e.threads.set(A, dto(A, X, "Archived", { archivedAt: e.clock.now - HOUR }));
    const mk = (coord: string, key: string) => {
      const d = e.del(coord, key, X, "done");
      e.store.setThreadInfo(d.id, `thr_exec_${key}`);
      e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
      return d;
    };
    const dDel = mk(C, "RS-1");
    const dArc = mk(A, "RS-2");
    const delivered: string[] = [];
    const wd = createWatchdog(minimalWatchdogDeps(e.store, () => e.clock.now, {
      markCoordinatorGone: e.rebinder.markCoordinatorGone,
    }, {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === C) throw goneErr();
        if (threadId === A) return { id: A, status: "idle", projectId: X, archivedAt: e.clock.now - HOUR };
        return { id: threadId, status: "idle", projectId: X };
      },
      send: async ({ threadId }: { threadId: string }) => { delivered.push(threadId); return {}; },
    }));
    await wd.reconcile();
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached(C), true);
    const fresh = e.store.get(dDel.id)!;
    assert.ok(fresh.result_notified_at == null, "result_notified_at stays open");
    assert.equal(e.store.threadRole(A)?.role, "orchestrator", "archive does not remove a coordinator");
    assert.ok((e.store.get(dArc.id)?.result_notified_at ?? 0) > 0, "archived — delivery closed as before");
    e.addOrch("thr_res_succ", X, "Succ");
    await e.pass();
    assert.equal(e.store.get(dDel.id)?.coordinator_thread_id, "thr_res_succ");
    await wd.reconcile();
    await wd.reconcile();
    assert.equal(delivered.filter((id) => id === "thr_res_succ").length, 1);
  });

  await t.test("deliverResult: a text-only «not found» is transient — role kept, claim released, markCoordinatorGone not called (review blocker 1)", async (t) => {
    const texts: Array<[string, () => unknown]> = [
      ["plugin_not_found", () => Object.assign(new Error("Plugin not found"), { code: "plugin_not_found", status: 404 })],
      ["Thread not found without a code", () => new Error("Thread not found")],
    ];
    for (const [name, err] of texts) {
      await t.test(name, async (t) => {
        const e = env(t);
        const C = "thr_res_live";
        e.addOrch(C, X, "Live");
        const d = e.del(C, "RS-9", X, "done");
        e.store.setThreadInfo(d.id, "thr_exec_rs9");
        e.store.addSetupError(d.id, "result-window", String(e.clock.now - HOUR));
        const gone: string[] = [];
        const delivered: string[] = [];
        let failing = true;
        const wd = createWatchdog(minimalWatchdogDeps(e.store, () => e.clock.now, {
          markCoordinatorGone: (id: string) => { gone.push(id); return e.rebinder.markCoordinatorGone(id); },
        }, {
          get: async ({ threadId }: { threadId: string }) => {
            if (threadId === C && failing) throw err();
            return { id: threadId, status: "idle", projectId: X };
          },
          send: async ({ threadId }: { threadId: string }) => { delivered.push(threadId); return {}; },
        }));
        await wd.reconcile();
        await e.rebinder.waitForBackground();
        assert.deepEqual(gone, [], "markCoordinatorGone is not called");
        assert.equal(e.store.threadRole(C)?.role, "orchestrator", "the role is not removed");
        assert.equal(e.store.isRoleDetached(C), false);
        assert.equal(e.store.get(d.id)?.result_notified_at ?? null, null, "the claim is released, not closed");
        assert.deepEqual(delivered, []);
        assert.equal(e.events().length, 0);
        failing = false;
        await wd.reconcile();
        assert.deepEqual(delivered, [C], "the next pass delivers to the same coordinator");
      });
    }
  });

  await t.test("markCoordinatorGone refuses executors and helpers (callerSend of a deleted executor)", async (t) => {
    const e = env(t);
    const parent = e.del("thr_some_coord", "EX-1", X);
    e.store.setThreadInfo(parent.id, "thr_exec_caller");
    e.store.setThreadRole("thr_exec_caller", "executor", "delegate");
    const h = e.helper("thr_exec_caller", X);
    assert.equal(e.rebinder.markCoordinatorGone("thr_exec_caller"), false);
    assert.equal(e.store.threadRole("thr_exec_caller")?.role, "executor");
    assert.equal(e.store.helper(h.id)?.caller_thread_id, "thr_exec_caller");
    assert.equal(e.rebinder.markCoordinatorGone(`thr_helper_${h.id}`), false);
    assert.equal(e.store.threadRole(`thr_helper_${h.id}`), undefined);
  });

  await t.test("orphanAuditPass: deleted undetached coordinator → orphan path; transient → nothing; no coordinators → 0 SDK calls", async (t) => {
    const e = env(t);
    await e.rebinder.orphanAuditPass();
    assert.equal(e.getCalls.length, 0);
    const C = "thr_audit_deleted";
    const L = "thr_audit_transient";
    e.store.setThreadRole(C, "orchestrator", "owner");
    e.store.noteThreadSeen(C, e.clock.now, X, null);
    e.store.setThreadRole(L, "orchestrator", "owner");
    e.store.noteThreadSeen(L, e.clock.now, Y, null);
    e.getErrors.set(L, transientErr);
    const d = e.del(C, "AU-1", X);
    e.del(L, "AU-2", Y);
    e.clock.now += 11 * MIN;
    // Deleted but never detached: role_removed is the time of the first pass
    // after the release, so a candidate that got the role 23 hours before
    // that pass is inside the В2 day window (remark 1 to §47.11 N_move).
    e.addOrch("thr_audit_cand", X, "Cand", e.clock.now - 23 * HOUR);
    await e.rebinder.orphanAuditPass();
    await e.rebinder.waitForBackground();
    assert.equal(e.store.isRoleDetached(C), true);
    assert.equal(e.store.isRoleDetached(L), false);
    assert.equal(Number(e.store.metaGet(`role_removed:${C}`)), e.clock.now, "role_removed = time of the pass");
    const ev = e.events().at(-1)!;
    assert.equal(ev.fromThreadIds[0], C);
    assert.equal(ev.outcome, "rebound");
    assert.equal(ev.via, "home-single");
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, "thr_audit_cand");
    // Within 10 minutes the audit does not read again.
    const calls = e.getCalls.length;
    await e.rebinder.orphanAuditPass();
    assert.equal(e.getCalls.length, calls);
  });
});

// ── §47.6 п.1: a deferred outcome writes the mark (review remark 3) ──────

test("PLUG-558 §47.6 п.1: deferred after the in-transaction re-check or an exception writes orphan_since — the owner sees the orphan", async (t) => {
  const C = "thr_deferred_mark";
  const T = "thr_deferred_target";

  await t.test("an exception on every pass — mark written, status after 10 minutes, nothing moved", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Broken pass"));
    e.addOrch(T, X, "Target");
    e.detach(C);
    const d = e.del(C, "DM-1", X);
    const orig = e.store.rebindCoordinatorDetailed.bind(e.store);
    e.store.rebindCoordinatorDetailed = (() => {
      throw new Error("disk I/O error");
    }) as typeof e.store.rebindCoordinatorDetailed;
    await e.pass();
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, C);
    assert.equal(e.events().at(-1)!.outcome, "deferred");
    const m = e.mark(C)!;
    assert.equal(m.outcome, "deferred");
    assert.deepEqual(m.taskKeys, ["DM-1"]);
    assert.equal(m.title, "Broken pass");
    const since = m.since;
    e.clock.now += 11 * MIN;
    await e.pass();
    assert.equal(e.mark(C)?.since, since, "since never moves");
    assert.equal(e.status().length, 1, "the owner sees the orphan");
    assert.match(e.status()[0]!.line, /DM-1/);
    e.store.rebindCoordinatorDetailed = orig;
    await e.pass();
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, T);
    assert.equal(e.mark(C), undefined, "the mark is cleared on transfer");
  });

  await t.test("the target loses its role between choice and transaction — mark written", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Raced"));
    e.addOrch(T, X, "Target");
    e.detach(C);
    const d = e.del(C, "DM-2", X);
    const orig = e.store.inTransaction.bind(e.store);
    e.store.inTransaction = (<R>(fn: () => R): R => {
      e.store.setThreadRole(T, "none", "owner");
      return orig(fn);
    }) as typeof e.store.inTransaction;
    await e.pass();
    e.store.inTransaction = orig;
    assert.equal(e.store.get(d.id)?.coordinator_thread_id, C);
    assert.equal(e.events().at(-1)!.outcome, "deferred");
    assert.equal(e.mark(C)?.outcome, "deferred");
    assert.deepEqual(e.mark(C)?.taskKeys, ["DM-2"]);
  });

  await t.test("the orphan gets its role back during the pass — no mark", async (t) => {
    const e = env(t);
    e.threads.set(C, dto(C, X, "Back"));
    e.addOrch(T, X, "Target");
    e.detach(C);
    e.del(C, "DM-3", X);
    const orig = e.store.inTransaction.bind(e.store);
    e.store.inTransaction = (<R>(fn: () => R): R => {
      e.store.setThreadRole(C, "orchestrator", "owner");
      return orig(fn);
    }) as typeof e.store.inTransaction;
    await e.rebinder.rebindOrphan({ orphanThreadId: C, trigger: "reconcile", threadId: null });
    e.store.inTransaction = orig;
    assert.equal(e.mark(C), undefined);
  });
});

// ── §53.2 п.5 (PLUG-631) ────────────────────────────────────────────────

test("PLUG-631 §53.2 п.5: unmerged code under a delivered review is orphan work, the review is not", (t) => {
  const e = env(t);
  const C = "thr_demo_gone";
  e.threads.set(C, dto(C, X, "Gone"));
  e.store.metaSet("step_guard_since", String(e.clock.now - 1));
  const code = e.del(C, "DEMO-1", X, "done");
  const review = e.del(C, "DEMO-1", X, "done");
  const step = e.del(C, "DEMO-2", X, "done");
  e.db.prepare("UPDATE delegations SET no_code = 1 WHERE id IN (?, ?)").run(review.id, step.id);
  e.db.prepare("UPDATE delegations SET result_notified_at = 1").run();
  e.detach(C);
  assert.deepEqual(e.store.detachedOrphanIds(), [C]);
  assert.deepEqual(e.store.orphanWorkRows(C).map((w) => w.id), [code.id]);

  // Before the epoch the same pair shows no orphan (N27).
  e.store.metaSet("step_guard_since", String(e.clock.now + 1));
  assert.deepEqual(e.store.detachedOrphanIds(), []);
});

test("PLUG-643 F24: an unconfirmed failover successor is not a second coordinator of the project", async (t) => {
  const S = "thr_demo_source";
  const T = "thr_demo_next";
  const gone = "thr_demo_gone";
  const pending = (e: ReturnType<typeof env>, extra: Record<string, unknown> = {}) =>
    e.store.metaSet(`coord_failover:${S}`, JSON.stringify({
      state: "handing-off", at: e.clock.now, detectedAt: e.clock.now, fromProvider: "codex", targetThreadId: T, ...extra,
    }));
  await t.test("home project rule", async (t) => {
    for (const [state, owner] of [["pending", S], ["confirmed", gone]] as const) {
      const e = env(t);
      e.addOrch(S, X, "Source");
      e.addOrch(T, X, "Next");
      e.threads.set(gone, dto(gone, X, "Gone"));
      e.detach(gone);
      const row = e.del(gone, "DEMO-1", X);
      pending(e, state === "confirmed" ? { confirmedAt: e.clock.now } : {});
      await e.pass();
      assert.equal(e.store.get(row.id)?.coordinator_thread_id, owner, state);
      if (state === "confirmed") assert.equal(e.mark(gone)?.outcome, "ambiguous");
    }
  });
  await t.test("handoff pair", async (t) => {
    const e = env(t);
    e.addOrch(T, X, "Next");
    e.threads.set(S, dto(S, X, "Source"));
    e.detach(S);
    const row = e.del(S, "DEMO-1", X);
    e.store.metaSet(`handoff_role:${T}`, JSON.stringify({ source: S, role: "orchestrator", via: "attachment", at: e.clock.now }));
    pending(e);
    await e.pass();
    assert.equal(e.store.get(row.id)?.coordinator_thread_id, S);
    pending(e, { state: "done" });
    await e.pass();
    assert.equal(e.store.get(row.id)?.coordinator_thread_id, T);
  });
});

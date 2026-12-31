// orchestrator §60 (PLUG-565): `bb orchestrator takeover` — acceptance T1–T46.
// Real entries: the CLI handler of the whole plugin, the watchdog, the 60 s
// passes. The SDK and the `bb` CLI are fakes; BB errors and events have the
// recorded shapes. All ids are synthetic.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, beforeEach, type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import { confirmedShow } from "./helpers/task-project-harness.js";
import { CoordinatorWorktreeStore } from "../src/store.js";
import { createPlugin, orphanStatusEntries, type TakeoverResult } from "../server.js";
import { DeliveryHeldError } from "../src/coordinator-hold.js";
import { deliverReleaseNotice } from "../src/release.js";
import { T_RU } from "../src/i18n/index.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { KeepAliveJournalEvent, KeepAliveThreadDto } from "../src/keepalive.js";

const A = "thr_demo_a";
const B = "thr_demo_b";
const C = "thr_demo_c";
const D = "thr_demo_d";
const X = "proj_demo_x";
const Y = "proj_demo_y";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const QUOTA = "weekly usage quota has been exhausted";

const POLICY_TEXT = JSON.stringify({
  version: 1,
  limits: { maxActive: 5 },
  levels: { simple: { chain: ["simple"] } },
  routes: { simple: { preset: "simple", provider: "acp-opencode" } },
  coordinatorFailover: {
    enabled: true, cooldownMinutes: 30, maxFailoversPerHour: 5,
    chain: [{ provider: "agy", model: "gemini-4-neon", effort: "high" }],
  },
});

const OWNER_TURN = JSON.parse(
  readFileSync(new URL("./fixtures/bb-owner-mention-turn.json", import.meta.url), "utf8"),
) as Record<"mention" | "idInText" | "intoRunningTurn" | "spawn", KeepAliveJournalEvent>;

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  if (ORIGINAL_BB_THREAD_ID !== undefined) process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
});

const ok = (payload?: unknown): BbCliResult => ({
  exitCode: 0, stdout: payload === undefined ? "" : JSON.stringify(payload), stderr: "",
});
const transientErr = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

type Dto = KeepAliveThreadDto & { title?: string | null };
type Tracker = "closed" | "open" | "unknown";
type Taken = TakeoverResult & { ok: true };
type Refused = { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

async function env(_t: TestContext) {
  const clock = { now: Date.now() + MIN };
  const threads = new Map<string, Dto>();
  const queues = new Map<string, Array<{ id: string }>>();
  const journals = new Map<string, KeepAliveJournalEvent[]>();
  const retries = new Set<string>();
  const parents = new Map<string, string | null>();
  const getErrors = new Map<string, () => Error>();
  /** Everything that changes a thread, in call order. */
  const calls: string[] = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const pushes: string[][] = [];
  const comments: string[][] = [];
  const journalReads: string[] = [];
  const hooks: {
    get?: (id: string) => void | Promise<void>;
    queue?: (id: string) => void | Promise<void>;
    send?: (id: string) => void | Promise<void>;
    sleep?: (ms: number) => void | Promise<void>;
    stop?: (id: string) => void | Promise<void>;
    retryStatus?: (id: string) => void | Promise<void>;
    retryCancel?: (id: string) => void;
    git?: (args: string[]) => BbCliResult | undefined;
    events?: () => Error | undefined;
  } = {};
  const state = {
    tracker: (_key: string): Tracker => "open",
    trackerProject: X as string,
    parentUpdateFails: false,
  };
  const bbCli: BbCli = {
    run: async (args) => {
      const [group, command, id] = args;
      if (group === "push-notifications") {
        pushes.push(args);
        return ok();
      }
      if (group === "provider-retry") {
        if (command === "status") {
          await hooks.retryStatus?.(id!);
          return ok({ retries: retries.has(id!) ? [{ id: "retry_demo" }] : [] });
        }
        calls.push(`retry-cancel:${id}`);
        hooks.retryCancel?.(id!);
        retries.delete(id!);
        return ok({});
      }
      if (group === "handoff") {
        if (command === "list") return ok({ handoffs: [] });
        calls.push(`handoff:${command}`);
        return { exitCode: 1, stdout: "", stderr: "not in tests" };
      }
      if (group === "thread" && command === "show") {
        return ok({ thread: { parentThreadId: parents.get(id!) ?? null, parentNotifications: "auto" } });
      }
      if (group === "thread" && command === "update") {
        if (state.parentUpdateFails) return { exitCode: 1, stdout: "", stderr: "transient" };
        const at = args.indexOf("--parent-thread");
        if (at >= 0) parents.set(id!, args[at + 1]!);
        return ok();
      }
      if (group === "tasks" && command === "show") return confirmedShow(id!, state.trackerProject);
      if (group === "tasks" && command === "comment") comments.push(args);
      return ok({});
    },
  };
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-takeover-"),
    settings: { policy: POLICY_TEXT, language: "ru" },
    agentSkillIds: [
      "orchestrator-setup", "orchestrator-coordinator",
      "orchestrator-setup-ru", "orchestrator-coordinator-ru",
    ],
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          await hooks.get?.(threadId);
          const err = getErrors.get(threadId);
          if (err) throw err();
          const dto = threads.get(threadId);
          if (!dto) throw makeBbThreadGoneError("thread_not_found");
          return { ...dto };
        },
        stop: async ({ threadId }: { threadId: string }) => {
          calls.push(`stop:${threadId}`);
          await hooks.stop?.(threadId);
          return {};
        },
        list: async () => [],
        update: async () => ({}),
        output: async () => ({ output: "Готово." }),
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text: string }> }) => {
          await hooks.send?.(threadId);
          sends.push({ threadId, text: input[0]?.text ?? "" });
          return {};
        },
        updatePluginMetadata: async ({ threadId, remove }: { threadId: string; remove?: string[] }) => {
          if (remove) calls.push(`metadata-remove:${threadId}:${remove.join(",")}`);
          return {};
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) => {
            await hooks.queue?.(threadId);
            return [...(queues.get(threadId) ?? [])];
          },
          delete: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
            calls.push(`queue-delete:${threadId}:${queuedMessageId}`);
            queues.set(threadId, (queues.get(threadId) ?? []).filter((m) => m.id !== queuedMessageId));
            return {};
          },
        },
        events: {
          list: async (a: { threadId: string; types?: string[]; limit?: string; beforeSeq?: string }) => {
            const err = hooks.events?.();
            if (err) throw err;
            if (a.types?.length === 1 && a.types[0] === "client/turn/requested") journalReads.push(a.threadId);
            return (journals.get(a.threadId) ?? [])
              .filter((e) => !a.types || a.types.includes(e.type))
              .filter((e) => a.beforeSeq === undefined || e.seq < Number(a.beforeSeq))
              .sort((x, y) => y.seq - x.seq)
              .slice(0, Number(a.limit ?? 100));
          },
        },
      },
    } as never,
  });
  const plugin = await createPlugin(host.bb, {
    bbCli,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
      await hooks.sleep?.(ms);
    },
    cmd: {
      run: async (bin: string, args: string[]) =>
        (bin === "git" ? hooks.git?.(args) : undefined) ?? { exitCode: 1, stdout: "", stderr: "no git" },
    } as never,
  });
  const { store, watchdog, coordinatorRebinder: rebinder, coordinatorHold: hold } = plugin!;
  const db = host.bb.storage.database();
  watchdog.trackerTaskStatuses = async (keys) => new Map(keys.map((k) => [k, state.tracker(k)]));

  const addThread = (id: string, projectId: string | null, extra: Partial<Dto> = {}) => {
    threads.set(id, {
      id, status: "idle", projectId, title: `Chat ${id.slice(-1).toUpperCase()}`, providerId: "codex",
      visibility: "visible", parentThreadId: null, sourceThreadId: null, originPluginId: null, ...extra,
    });
  };
  const addOrch = (id: string, projectId: string = X, extra: Partial<Dto> = {}) => {
    addThread(id, projectId, extra);
    store.setThreadRole(id, "orchestrator", "owner");
  };
  const roleAt = (id: string, at: number) =>
    db.prepare(`UPDATE thread_roles SET decided_at = ? WHERE thread_id = ?`).run(at, id);
  /** The owner's removal without the pass `afterRoleWrite` starts. */
  const detach = (id: string) => {
    store.setRoleManual(id, "none", "ui", "owner");
    store.metaSet(`role_removed:${id}`, String(clock.now));
  };
  const del = (coordinator: string, taskKey: string, projectId: string | null = X, status = "running") => {
    const row = store.insert({
      taskKey, coordinatorThreadId: coordinator, ...(projectId ? { projectId } : {}),
      level: "simple", route: "simple", preset: "simple", provider: "acp-opencode",
    });
    db.prepare(`UPDATE delegations SET status = ?, finished_at = ?, result_notified_at = ?, result_sha = ?,
      result_commits = 1 WHERE id = ?`).run(
      status, status === "running" ? null : clock.now, status === "running" ? null : clock.now,
      status === "done" ? "abc1234" : null, row.id,
    );
    return row.id;
  };
  const release = (coordinator: string, taskKey: string, projectId = X) => {
    const row = store.insertRelease({
      taskKey, coordinatorThreadId: coordinator, projectId, repoPath: `/nonexistent/${taskKey}`,
      branch: "feat/demo", targetAction: "push", targetBranch: `main-${taskKey}`,
    });
    db.prepare(`UPDATE releases SET status = 'published', notice_text = ?, notice_kind = 'published' WHERE id = ?`)
      .run(`Выложено ${taskKey}`, row.id);
    return row.id;
  };
  const helper = (caller: string, projectId: string | null = X) => {
    const h = store.insertHelperChecked(
      { callerThreadId: caller, coordinatorThreadId: caller, projectId, preset: "p1" }, { perCaller: 9 },
    );
    const threadId = `thr_demo_helper_${h.id}`;
    store.setHelperThread(h.id, threadId);
    store.setHelperStatus(h.id, "running");
    parents.set(threadId, caller);
    return { id: h.id, threadId };
  };
  const task = (coordinator: string, taskKey: string, projectId: string = X) =>
    store.insertTask({ taskKey, projectId, coordinatorThreadId: coordinator, route: "simple", level: "simple" }, clock.now);

  let seq = 0;
  /** An owner turn in `reader`, by the recorded shape, about `about`. */
  const say = (
    reader: string,
    about: string,
    opts: { kind?: keyof typeof OWNER_TURN; at?: number; data?: Record<string, unknown>; text?: string } = {},
  ) => {
    const ev = JSON.parse(
      JSON.stringify(OWNER_TURN[opts.kind ?? "idInText"]).replaceAll("thr_demo_old", about),
    ) as KeepAliveJournalEvent & { data: Record<string, unknown> };
    ev.seq = ++seq;
    ev.createdAt = opts.at ?? clock.now;
    Object.assign(ev.data, opts.data);
    if (opts.text !== undefined) (ev.data.input as Array<{ text: string }>)[0]!.text = opts.text;
    for (const [k, v] of Object.entries(ev.data)) if (v === undefined) delete ev.data[k];
    journals.set(reader, [...(journals.get(reader) ?? []), ev]);
    return ev;
  };
  const noise = (reader: string, count: number, at: number) => {
    for (let i = 0; i < count; i++) say(reader, "thr_demo_other", { at });
  };

  const cli = (args: string[], threadId?: string) => host.harness.runCli(args, threadId ? { threadId } : {});
  const takeover = async (caller: string | undefined, old: string, ...flags: string[]) => {
    const res = await cli(["takeover", old, ...flags, "--json"], caller);
    return { exitCode: res.exitCode, ...(JSON.parse(res.stdout) as object) } as unknown as
      { exitCode: number } & (Taken | Refused);
  };
  const take = async (caller: string, old: string, ...flags: string[]): Promise<Taken> => {
    const res = await takeover(caller, old, ...flags);
    assert.equal(res.exitCode, 0, JSON.stringify(res));
    return res as unknown as Taken;
  };
  const refusal = async (caller: string | undefined, old: string, ...flags: string[]) => {
    const res = await takeover(caller, old, ...flags);
    assert.notEqual(res.exitCode, 0, JSON.stringify(res));
    return (res as unknown as Refused).error;
  };
  const eventsOf = (kind: string) =>
    store.listEvents(kind).map((e) => JSON.parse(e.payload) as Record<string, any>);
  const rebinds = (trigger?: string) =>
    eventsOf("coordinator.rebind").filter((e) => !trigger || e.trigger === trigger);
  const refusals = () => eventsOf("coordinator.takeover_refused");
  /** Every table but the event journal. */
  const snapshot = () => {
    const tables = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         AND name NOT IN ('events') ORDER BY name`,
    ).all() as { name: string }[];
    return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  };
  const pass = () => rebinder.reconcileCoordinatorRebinds("reconcile");
  const audit = async () => {
    clock.now += 11 * MIN;
    await rebinder.orphanAuditPass();
  };
  const owner = (kind: "delegation" | "release" | "task", id: number | string) =>
    kind === "delegation" ? store.get(id as number)?.coordinator_thread_id
      : kind === "release" ? store.getRelease(id as number)?.coordinator_thread_id
        : store.getTask(id as string)?.coordinator_thread_id;
  const takeoverPushes = () => pushes.filter((p) => p.includes(T_RU("takeover.pushTitle")));
  const notice = (id: number) =>
    deliverReleaseNotice({
      store, bbCli, deliveriesHeld: hold.deliveriesHeld,
      threads: {
        send: (a) => hold.trackSend(a.threadId, async () => {
          sends.push({ threadId: a.threadId, text: (a.input as Array<{ text: string }>)[0]!.text });
        }),
      },
    }, store.getRelease(id)!);

  return {
    host, plugin: plugin!, store, db, watchdog, rebinder, hold, clock, threads, queues, journals, retries, parents,
    getErrors, calls, sends, pushes, comments, journalReads, hooks, state, addThread, addOrch, roleAt, detach, del,
    release, helper, task, say, noise, cli, takeover, take, refusal, eventsOf, rebinds, refusals, snapshot, pass,
    audit, owner, takeoverPushes, notice,
  };
}
type Env = Awaited<ReturnType<typeof env>>;

/** A working old coordinator A with one delegation, its successor B, and the
 * owner's word. */
async function pair(t: TestContext, opts: { word?: boolean } = {}) {
  const e = await env(t);
  e.addOrch(A);
  e.addOrch(B);
  const d = e.del(A, "DEMO-1");
  if (opts.word !== false) e.say(B, A);
  return { ...e, d };
}

/** Runs `fn` once, when the deliveries to A are already held (steps 6–9). */
function whileHeld(e: Env, fn: () => void | Promise<void>) {
  let ran = false;
  e.hooks.queue = async () => {
    if (ran || !e.hold.deliveriesHeld(A)) return;
    ran = true;
    await fn();
  };
  return () => assert.ok(ran, "the hold was reached");
}

// ── Command ─────────────────────────────────────────────────────────────

test("T1: six orchestrators, a detached coordinator — the passes move nothing, takeover moves everything at once", async (t) => {
  const e = await env(t);
  e.addOrch(A);
  for (const id of [B, C, D, "thr_demo_e", "thr_demo_f"]) e.addOrch(id);
  e.addOrch("thr_demo_g");
  const d = e.del(A, "DEMO-1");
  const r = e.release(A, "DEMO-2");
  const h = e.helper(A);
  e.task(A, "DEMO-3");
  e.detach(A);
  await e.pass();
  e.clock.now += 11 * MIN;
  await e.pass();
  assert.equal(e.rebinds().at(-1)!.outcome, "ambiguous");
  assert.equal(e.owner("delegation", d), A);
  assert.ok(e.store.metaGet(`orphan_pushed:${A}`));
  e.pushes.length = 0;

  const res = await e.take(B, A);
  assert.deepEqual(res.rebound, { delegations: 1, releases: 1, helpers: 1, tasks: 1 });
  assert.deepEqual(
    [e.owner("delegation", d), e.owner("release", r), e.owner("task", "DEMO-3"), e.store.helper(h.id)!.caller_thread_id],
    [B, B, B, B],
  );
  assert.equal(e.parents.get(h.threadId), B, "the helper's thread has the new parent");
  assert.equal(JSON.parse(e.store.metaGet(`takeover:${A}`)!).toThreadId, B);
  assert.deepEqual(
    [JSON.parse(e.store.metaGet(`rebound_to:${A}`)!)].map((m) => [m.toThreadId, m.via]), [[B, "takeover"]]);
  assert.equal(e.store.metaGet(`orphan_since:${A}`), undefined);
  assert.equal(e.store.metaGet(`orphan_pushed:${A}`), undefined);
  const [event, ...more] = e.rebinds("takeover");
  assert.deepEqual(more, []);
  assert.deepEqual(
    [event!.outcome, event!.via, event!.toThreadId, event!.actorThreadId, event!.projectId, event!.stoppedOld],
    ["rebound", "takeover", B, B, X, false]);
  assert.equal(e.takeoverPushes().length, 1);
  assert.equal(e.pushes.length, 1);
  const body = e.pushes[0]![e.pushes[0]!.indexOf("--body") + 1]!;
  assert.ok(body.includes("Chat A") && body.includes("Chat B") && body.includes(`продолжи за ${B}`));
  assert.deepEqual(e.pushes[0]!.slice(-2), ["--thread", B]);
  assert.equal(e.sends.filter((s) => s.threadId === A).length, 0);
});

test("T1: the role of a live old coordinator becomes `none` with source `delegate`", async (t) => {
  const e = await pair(t);
  const res = await e.take(B, A);
  assert.equal(res.roleRemoved, true);
  const row = e.store.threadRole(A)!;
  assert.deepEqual([row.role, row.source], ["none", "delegate"]);
  assert.ok(e.store.metaGet(`role_removed:${A}`));
  assert.equal(e.store.metaGet(`role_before_none:${A}`), "orchestrator");
  assert.deepEqual(e.calls, [`metadata-remove:${A}:role,rolePack`]);
});

test("T2: work in two projects and without a project moves in one call", async (t) => {
  const e = await env(t);
  e.addOrch(A);
  e.addOrch(B);
  const ids = [e.del(A, "DEMO-1", X), e.del(A, "DEMO-2", Y), e.del(A, "DEMO-3", null)];
  const h = e.helper(A, null);
  e.detach(A);
  assert.equal(e.store.threadFacts(A)?.projectId ?? null, null);
  const res = await e.take(B, A);
  assert.deepEqual(ids.map((id) => e.owner("delegation", id)), [B, B, B]);
  assert.equal(e.store.helper(h.id)!.coordinator_thread_id, B);
  assert.equal(e.rebinds("takeover")[0]!.skippedNoProject, 0);
  assert.deepEqual(res.projects.map((p) => [p.projectId, p.counts.delegations, p.counts.helpers, p.taskKeys]),
    [[X, 1, 0, ["DEMO-1"]], [Y, 1, 0, ["DEMO-2"]], [null, 1, 1, ["DEMO-3"]]]);

  e.del(A, "DEMO-4", null);
  const text = (await e.cli(["takeover", A], B)).stdout;
  assert.match(text, /перенесено ещё: 1/);
  assert.match(text, /без проекта: раздач 1.*DEMO-4/);
});

test("T3: closed-task tails stay, an undelivered release line does not, an unknown key follows by the mark", async (t) => {
  const e = await env(t);
  e.addOrch(A);
  e.addOrch(B);
  e.addOrch(C);
  const tail = e.del(A, "DEMO-1", X, "done");
  const published = e.del(A, "DEMO-2", X, "done");
  const line = e.release(A, "DEMO-2");
  const silent = e.del(A, "DEMO-3", X, "done");
  e.state.tracker = (k) => (k === "DEMO-3" ? "unknown" : "closed");
  e.detach(A);
  const res = await e.take(B, A);
  assert.deepEqual([res.skippedClosed, res.trackerUnknown], [1, 1]);
  assert.deepEqual([tail, published, silent].map((id) => e.owner("delegation", id)), [A, B, A]);
  assert.equal(await e.notice(line), true);
  assert.equal(await e.notice(line), false);
  assert.deepEqual(e.sends.filter((s) => s.text.includes("Выложено")).map((s) => s.threadId), [B]);

  e.state.tracker = (k) => (k === "DEMO-3" ? "open" : "closed");
  await e.pass();
  assert.equal(e.owner("delegation", silent), B);
  assert.equal(e.rebinds("reconcile").at(-1)!.via, "takeover-marker");
  assert.equal(e.owner("delegation", tail), A);
});

/** One entry per code of §60.4: the state, then `[caller, old, ...flags]`. */
const REFUSALS: Record<string, (e: Env) => [string | undefined, string, ...string[]]> = {
  "takeover-no-caller": () => [undefined, A],
  "takeover-self": () => [B, B],
  "takeover-caller-executor": (e) => {
    e.store.setThreadInfo(e.del(D, "DEMO-9"), B);
    return [B, A];
  },
  "takeover-caller-helper": (e) => {
    e.store.setHelperThread(e.helper(D).id, B);
    return [B, A];
  },
  "takeover-caller-not-orchestrator": (e) => {
    e.store.setThreadRole(B, "architect", "owner");
    return [B, A];
  },
  "takeover-caller-not-root": (e) => {
    e.threads.get(B)!.parentThreadId = D;
    return [B, A];
  },
  "takeover-caller-hidden": (e) => {
    e.threads.get(B)!.visibility = "hidden";
    return [B, A];
  },
  "takeover-caller-inactive": (e) => {
    e.threads.get(B)!.archivedAt = e.clock.now;
    return [B, A];
  },
  "takeover-old-executor": (e) => {
    e.store.setThreadInfo(e.del(D, "DEMO-9"), "thr_demo_exec");
    return [B, "thr_demo_exec"];
  },
  "takeover-old-helper": (e) => [B, e.helper(D).threadId],
  "takeover-not-coordinator": (e) => {
    e.addThread(C, X);
    return [B, C];
  },
  "takeover-already-taken": (e) => {
    e.addOrch(C);
    e.store.metaSet(`takeover:${A}`, JSON.stringify({ toThreadId: C, at: 1, stoppedOld: false }));
    return [B, A];
  },
  "takeover-owner-word-missing": (e) => {
    e.journals.clear();
    return [B, A];
  },
  "takeover-old-running": (e) => {
    e.threads.get(A)!.status = "active";
    return [B, A];
  },
  "takeover-failover-detected": (e) => {
    e.store.metaSet(`coord_failover:${A}`, JSON.stringify({ state: "detected", at: 1, detectedAt: 1, fromProvider: "codex" }));
    return [B, A];
  },
  "takeover-failover-handing-off": (e) => {
    e.store.metaSet(`coord_failover:${A}`, JSON.stringify({ state: "handing-off", at: 1, detectedAt: 1, fromProvider: "codex" }));
    return [B, A, "--stop-old"];
  },
  "takeover-failover-busy": (e) => {
    assert.equal(e.watchdog.holdFailover(A), true);
    return [B, A];
  },
  "takeover-send-inflight": (e) => {
    void e.hold.trackSend(A, () => new Promise(() => {}));
    return [B, A];
  },
  "takeover-retry-cancel-failed": (e) => {
    e.retries.add(A);
    e.hooks.retryCancel = () => { throw new Error("no answer"); };
    return [B, A];
  },
  "takeover-stop-failed": (e) => {
    e.threads.get(A)!.status = "active";
    return [B, A, "--stop-old"];
  },
  "takeover-read-failed": (e) => {
    e.getErrors.set(A, transientErr);
    return [B, A];
  },
};
/** Refusals that need a hold, a cancel or a stop: a dry run does not get there. */
const AFTER_DRY_RUN = new Set([
  "takeover-failover-busy", "takeover-send-inflight", "takeover-retry-cancel-failed", "takeover-stop-failed",
]);

test("T4 and T6: every refusal of §60.4 — its code, an untouched base, one event; a dry run — no event at all", async (t) => {
  const spec = readFileSync(new URL("../../../docs/specs/orchestrator.md", import.meta.url), "utf8");
  const table = spec.slice(spec.indexOf("### 60.4 "), spec.indexOf("### 60.5 "));
  const codes = [...new Set([...table.matchAll(/`(takeover-[a-z-]+)`/g)].map((m) => m[1]!))].sort();
  assert.deepEqual(Object.keys(REFUSALS).sort(), codes, "the list follows the spec");

  for (const code of codes) {
    await t.test(code, async (t) => {
      const e = await pair(t);
      const [caller, old, ...flags] = REFUSALS[code]!(e);
      e.store.noteThreadSeen(B, e.clock.now, X, null); // step 1 reads no SDK
      const before = e.snapshot();
      if (!AFTER_DRY_RUN.has(code)) {
        assert.equal((await e.refusal(caller, old, ...flags, "--dry-run")).code, code);
        assert.deepEqual(e.refusals(), [], "a dry run writes no event");
        assert.equal(e.snapshot(), before);
        assert.deepEqual(e.calls, []);
      }
      const error = await e.refusal(caller, old, ...flags);
      assert.equal(error.code, code);
      assert.ok(!error.message.includes("takeover.refuse"), "the text is in the catalog");
      assert.equal(e.snapshot(), before);
      const [event, ...more] = e.refusals();
      assert.deepEqual(more, []);
      assert.deepEqual([event!.code, event!.fromThreadId, event!.actorThreadId], [code, old, caller ?? null]);
      assert.equal(event!.projectId, caller ? X : null);
      assert.equal(e.takeoverPushes().length, 0);
      assert.equal(e.sends.length, 0);
      assert.equal(e.hold.deliveriesHeld(A), false, "the hold is dropped");
    });
  }
});

test("T5: nothing to take — success without a write, and who got the work earlier", async (t) => {
  const cases: Array<[string, (e: Env) => void, { threadId: string; via: string } | null, RegExp]> = [
    ["rebound_to", (e) => {
      e.store.metaSet(`rebound_to:${A}`, JSON.stringify({ toThreadId: C, via: "home-single", at: 5 }));
      e.store.metaSet(`coord_failover:${A}`, JSON.stringify({ state: "done", targetThreadId: D, at: 4 }));
    }, { threadId: C, via: "home-single" }, /ушли к «Chat C»\./],
    ["only a finished failover", (e) => {
      e.store.metaSet(`coord_failover:${A}`, JSON.stringify({ state: "done", targetThreadId: D, at: 4 }));
    }, { threadId: D, via: "failover" }, /ушли к «Chat D» автопереводом/],
    ["nothing recorded", () => {}, null, /не записано/],
  ];
  for (const [name, seed, handedTo, text] of cases) {
    await t.test(name, async (t) => {
      const e = await env(t);
      for (const id of [A, B, C, D]) e.addOrch(id);
      e.detach(A);
      seed(e);
      const before = e.snapshot();
      const res = await e.take(B, A);
      assert.equal(res.outcome, "nothing");
      assert.deepEqual(res.handedTo && { threadId: res.handedTo.threadId, via: res.handedTo.via }, handedTo);
      const human = await e.cli(["takeover", A], B);
      assert.equal(human.exitCode, 0);
      assert.match(human.stdout, text);
      assert.equal(e.snapshot(), before);
      assert.deepEqual([e.rebinds("takeover").length, e.refusals().length, e.pushes.length], [0, 0, 0]);
    });
  }
});

test("T6: a dry run counts what the real call moves and changes nothing", async (t) => {
  const e = await pair(t);
  e.del(A, "DEMO-2", Y);
  e.release(A, "DEMO-3");
  e.helper(A);
  e.task(A, "DEMO-4");
  e.retries.add(A);
  e.queues.set(A, [{ id: "q1" }]);
  const before = e.snapshot();
  const dry = await e.take(B, A, "--stop-old", "--dry-run");
  assert.equal(e.snapshot(), before);
  assert.deepEqual([e.calls, e.sends, e.pushes, e.rebinds("takeover"), e.refusals()], [[], [], [], [], []]);
  const real = await e.take(B, A, "--stop-old");
  assert.deepEqual(
    [dry.rebound, dry.projects, dry.skippedClosed, dry.trackerUnknown, dry.roleRemoved],
    [real.rebound, real.projects, real.skippedClosed, real.trackerUnknown, real.roleRemoved]);
});

test("T7: a failure inside the transaction leaves the role, the work, the marks and the events as they were", async (t) => {
  const e = await pair(t);
  const before = e.snapshot();
  const events = e.db.prepare(`SELECT COUNT(*) AS n FROM events`).get();
  const real = e.store.rebindCoordinatorDetailed.bind(e.store);
  e.store.rebindCoordinatorDetailed = ((...args: Parameters<typeof real>) => {
    assert.equal(e.store.threadRole(A)!.role, "none", "the role has already changed");
    real(...args);
    throw new Error("disk full");
  }) as typeof real;
  assert.equal((await e.refusal(B, A)).code, "internal-error");
  assert.equal(e.snapshot(), before);
  assert.deepEqual(e.db.prepare(`SELECT COUNT(*) AS n FROM events`).get(), events);
  assert.equal(e.hold.deliveriesHeld(A), false);
  assert.equal(e.watchdog.holdFailover(A), true, "the failover mutex is free");
  e.watchdog.releaseFailoverHold(A);
  e.store.rebindCoordinatorDetailed = real;
  assert.equal((await e.take(B, A)).rebound.delegations, 1);
});

test("T8: a crash right after the commit — the work, the event and the helper's new parent survive", async (t) => {
  const e = await pair(t);
  const h = e.helper(A);
  // Nothing of step 10 happens: the parent update, the metadata and the push fail.
  e.state.parentUpdateFails = true;
  await e.take(B, A);
  assert.ok(e.store.metaGet(`rebind_helper_pending:${h.id}`), "written with the work");
  assert.equal(e.owner("delegation", e.d), B);
  assert.equal(e.rebinds("takeover").length, 1);
  assert.ok(e.store.roleExplicitlyRemoved(A), "the keepalive skips a removed role");
  e.sends.length = 0;
  await e.plugin.keepAliveService.keepAlivePass();
  assert.deepEqual(e.sends, []);
  e.state.parentUpdateFails = false;
  await e.rebinder.reconcileCoordinatorRebinds("startup");
  assert.equal(e.parents.get(h.threadId), B);
  assert.equal(e.store.metaGet(`rebind_helper_pending:${h.id}`), undefined);
});

// ── The owner's word ────────────────────────────────────────────────────

test("T9: a live coordinator without the owner's word is not touched, `--stop-old` does not replace it", async (t) => {
  const e = await pair(t, { word: false });
  e.retries.add(A);
  for (const flags of [[], ["--stop-old"]]) {
    assert.equal((await e.refusal(B, A, ...flags)).code, "takeover-owner-word-missing");
  }
  assert.deepEqual(e.calls, []);
  assert.ok(e.retries.has(A));
});

test("T10: every recorded form of the owner's message counts", async (t) => {
  for (const kind of ["mention", "idInText", "intoRunningTurn", "spawn"] as const) {
    await t.test(kind, async (t) => {
      const e = await pair(t, { word: false });
      e.say(B, A, { kind });
      await e.take(B, A);
    });
  }
  await t.test("a mention alone, without the id in the text", async (t) => {
    const e = await pair(t, { word: false });
    e.say(B, A, { kind: "mention", text: "продолжи за ним" });
    await e.take(B, A);
  });
  await t.test("top-level mentions", async (t) => {
    const e = await pair(t, { word: false });
    e.say(B, "thr_demo_other", { data: { mentions: [{ resource: { kind: "thread", threadId: A } }] } });
    await e.take(B, A);
  });
});

test("T11: the same event is not the owner's word when any condition fails", async (t) => {
  const wrong: Record<string, (e: Env) => void> = {
    senderThreadId: (e) => e.say(B, A, { data: { senderThreadId: D } }),
    "initiator is not user": (e) => e.say(B, A, { data: { initiator: "agent" } }),
    "no initiator": (e) => e.say(B, A, { data: { initiator: undefined } }),
    "origin orchestrator": (e) => e.say(B, A, { data: { originPluginId: "orchestrator" } }),
    "origin automations": (e) => e.say(B, A, { data: { originPluginId: "automations" } }),
    "system prefix": (e) => e.say(B, A, { text: `[orchestrator] продолжи за ${A}` }),
    "message of an agent": (e) => e.say(B, A, { text: `[bb message from thread:${D}] продолжи за ${A}` }),
    "older than a day": (e) => {
      e.roleAt(A, e.clock.now - 3 * DAY);
      e.say(B, A, { at: e.clock.now - DAY - MIN });
    },
    "another thread": (e) => e.say(C, A),
    "another id with the same beginning": (e) => e.say(B, `${A}bc`),
  };
  for (const [name, seed] of Object.entries(wrong)) {
    await t.test(name, async (t) => {
      const e = await pair(t, { word: false });
      seed(e);
      assert.equal((await e.refusal(B, A)).code, "takeover-owner-word-missing");
    });
  }
});

test("T12: the word is found behind 120 later turns; 100 pages without the day border — a refusal", async (t) => {
  await t.test("found", async (t) => {
    const e = await pair(t, { word: false });
    e.roleAt(A, e.clock.now - 2 * HOUR);
    e.say(B, A, { at: e.clock.now - HOUR });
    e.noise(B, 120, e.clock.now - MIN);
    await e.take(B, A);
    assert.equal(e.journalReads.length, 3);
  });
  await t.test("not found in 100 pages", async (t) => {
    const e = await pair(t, { word: false });
    e.roleAt(A, e.clock.now - 2 * HOUR);
    e.say(B, A, { at: e.clock.now - HOUR });
    const one = e.say(B, "thr_demo_other", { at: e.clock.now - MIN });
    e.journals.get(B)!.push(...Array.from({ length: 5_000 }, (_, i) => ({ ...one, seq: one.seq + 1 + i })));
    assert.equal((await e.refusal(B, A)).code, "takeover-owner-word-missing");
    assert.equal(e.journalReads.length, 100);
  });
});

test("T13: the role given back to the old one voids the earlier word", async (t) => {
  const e = await pair(t);
  await e.take(B, A);
  e.clock.now += MIN;
  e.store.setThreadRole(A, "orchestrator", "owner");
  e.roleAt(A, e.clock.now);
  for (const key of ["takeover", "rebound_to", "role_before_none", "role_removed"]) {
    assert.equal(e.store.metaGet(`${key}:${A}`), undefined, key);
  }
  const back = e.del(A, "DEMO-5");
  assert.equal((await e.refusal(B, A)).code, "takeover-owner-word-missing");
  e.clock.now += MIN;
  e.say(B, A);
  await e.take(B, A);
  assert.equal(e.owner("delegation", back), B);
});

test("T14: any role but none, or no role row, still needs the word", async (t) => {
  for (const role of ["executor", null]) {
    await t.test(String(role), async (t) => {
      const e = await env(t);
      e.addOrch(B);
      e.addThread(A, X);
      if (role) e.store.setThreadRole(A, role, "hook");
      const d = e.del(A, "DEMO-1");
      assert.equal((await e.refusal(B, A)).code, "takeover-owner-word-missing");
      assert.equal(e.store.threadRole(A)?.role ?? null, role);
      e.say(B, A);
      await e.take(B, A);
      assert.equal(e.owner("delegation", d), B);
      assert.equal(e.store.threadRole(A)!.role, "none");
    });
  }
});

test("T15: an archived coordinator needs the word and no stop; a detached or deleted one needs no word", async (t) => {
  await t.test("archived", async (t) => {
    const e = await pair(t, { word: false });
    e.threads.get(A)!.archivedAt = e.clock.now;
    e.threads.get(A)!.status = "active";
    assert.equal((await e.refusal(B, A)).code, "takeover-owner-word-missing");
    e.say(B, A);
    e.queues.set(A, [{ id: "q1" }]);
    assert.equal((await e.refusal(B, A)).code, "takeover-old-running", "the queue of an archived thread counts");
    const res = await e.take(B, A, "--stop-old");
    assert.deepEqual([res.queuedDeleted, res.stoppedOld], [1, false]);
    assert.deepEqual(e.calls, [`queue-delete:${A}:q1`], "neither stop nor metadata");
    assert.equal(e.owner("delegation", e.d), B);
  });
  await t.test("detached", async (t) => {
    const e = await pair(t, { word: false });
    e.detach(A);
    await e.take(B, A);
    assert.deepEqual(e.journalReads, []);
  });
  await t.test("deleted", async (t) => {
    const e = await pair(t, { word: false });
    e.threads.delete(A);
    const res = await e.take(B, A);
    assert.equal(res.fromTitle, "удалённый тред");
    assert.deepEqual(e.journalReads, []);
    assert.deepEqual(e.calls, []);
    assert.equal(e.store.threadRole(A)!.role, "none");
  });
});

// ── A working old thread ────────────────────────────────────────────────

test("T16 and T17: a turn or a queue — a refusal; with the flag: retry, queue, stop, then the transfer", async (t) => {
  for (const busy of ["turn", "queue"]) {
    await t.test(busy, async (t) => {
      const e = await pair(t);
      if (busy === "turn") e.threads.get(A)!.status = "active";
      else e.queues.set(A, [{ id: "q1" }]);
      const before = e.snapshot();
      assert.equal((await e.refusal(B, A)).code, "takeover-old-running");
      assert.equal(e.snapshot(), before);
      assert.deepEqual(e.calls, []);
    });
  }
  const e = await pair(t);
  e.threads.get(A)!.status = "active";
  e.queues.set(A, [{ id: "q1" }, { id: "q2" }]);
  e.retries.add(A);
  e.hooks.stop = () => { e.threads.get(A)!.status = "idle"; };
  const res = await e.take(B, A, "--stop-old");
  assert.deepEqual(e.calls, [
    `retry-cancel:${A}`, `queue-delete:${A}:q1`, `queue-delete:${A}:q2`, `stop:${A}`,
    `metadata-remove:${A}:role,rolePack`,
  ]);
  assert.deepEqual([res.retryCancelled, res.stoppedOld, res.queuedDeleted], [true, true, 2]);
  assert.equal(JSON.parse(e.store.metaGet(`takeover:${A}`)!).stoppedOld, true);
  const event = e.rebinds("takeover")[0]!;
  assert.deepEqual([event.retryCancelled, event.stoppedOld, event.queuedDeleted], [true, true, 2]);
  assert.match(e.takeoverPushes()[0]!.join(" "), /Старый тред остановлен/);
});

test("T18: a stop not confirmed in 30 s — a refusal that names what was done, the work stays", async (t) => {
  const e = await pair(t);
  e.threads.get(A)!.status = "active";
  e.queues.set(A, [{ id: "q1" }]);
  const started = e.clock.now;
  const error = await e.refusal(B, A, "--stop-old");
  assert.equal(error.code, "takeover-stop-failed");
  assert.match(error.message, /уже запрошена.*удалено сообщений: 1/s);
  assert.deepEqual([e.refusals()[0]!.stoppedOld, e.refusals()[0]!.queuedDeleted], [true, 1]);
  assert.equal(e.owner("delegation", e.d), A);
  assert.equal(e.store.threadRole(A)!.role, "orchestrator");
  assert.equal(e.clock.now - started, 30_000);
});

test("T19: a waiting automatic retry is always cancelled; not cancelled — a refusal", async (t) => {
  await t.test("cancelled", async (t) => {
    const e = await pair(t);
    e.threads.get(A)!.status = "error";
    e.retries.add(A);
    const res = await e.take(B, A);
    assert.equal(res.retryCancelled, true);
    assert.equal(res.stoppedOld, false);
    assert.ok(!e.retries.has(A));
    assert.equal(e.sends.filter((s) => s.threadId === A).length, 0);
  });
  await t.test("failed", async (t) => {
    const e = await pair(t);
    e.retries.add(A);
    e.hooks.retryCancel = () => { throw new Error("no answer"); };
    assert.equal((await e.refusal(B, A)).code, "takeover-retry-cancel-failed");
    assert.equal(e.refusals()[0]!.retryCancelled, false);
  });
});

test("T20: a turn or a queued message at the last look — a refusal that says the retry is gone", async (t) => {
  const appear: Record<string, (e: Env) => void> = {
    turn: (e) => { e.threads.get(A)!.status = "active"; },
    queue: (e) => { e.queues.set(A, [{ id: "q1" }]); },
    retry: (e) => { e.retries.add(A); },
  };
  for (const [name, change] of Object.entries(appear)) {
    await t.test(name, async (t) => {
      const e = await pair(t);
      e.retries.add(A);
      e.hooks.retryCancel = () => {
        // After the cancel, during the last look.
        e.hooks.queue = () => { e.hooks.queue = undefined; change(e); };
      };
      const error = await e.refusal(B, A);
      assert.equal(error.code, "takeover-old-running");
      assert.match(error.message, /сам уже не продолжит/);
      assert.equal(e.refusals()[0]!.retryCancelled, true);
      assert.equal(e.owner("delegation", e.d), A);
    });
  }
});

test("T21: a detached thread is the owner's ordinary chat — its turn, queue and retry are left alone", async (t) => {
  const e = await pair(t, { word: false });
  e.detach(A);
  e.threads.get(A)!.status = "active";
  e.queues.set(A, [{ id: "q1" }]);
  e.retries.add(A);
  await e.take(B, A);
  assert.equal(e.owner("delegation", e.d), B);
  assert.deepEqual(e.calls, []);
  assert.deepEqual([e.queues.get(A)!.length, e.retries.has(A)], [1, true]);
});

test("T22: failover of the old one — detected, handing-off, a running pass", async (t) => {
  const lock = (state: string) =>
    JSON.stringify({ state, at: Date.now(), detectedAt: Date.now(), fromProvider: "codex", selfStopped: true, projectId: X, role: "orchestrator" });
  await t.test("detected: a refusal; with the flag the record is gone and no handoff follows", async (t) => {
    const e = await pair(t);
    e.threads.get(A)!.status = "error";
    e.store.metaSet(`coord_failover:${A}`, lock("detected"));
    assert.equal((await e.refusal(B, A)).code, "takeover-failover-detected");
    await e.take(B, A, "--stop-old");
    assert.equal(e.store.metaGet(`coord_failover:${A}`), undefined);
    await e.watchdog.reconcileCoordinatorFailovers();
    assert.deepEqual(e.calls.filter((c) => c.startsWith("handoff")), []);
  });
  await t.test("handing-off: a refusal with the flag too; the same for its unconfirmed successor (§59.3)", async (t) => {
    const e = await pair(t);
    e.store.metaSet(`coord_failover:${A}`, lock("handing-off"));
    for (const flags of [[], ["--stop-old"]]) {
      assert.equal((await e.refusal(B, A, ...flags)).code, "takeover-failover-handing-off");
    }
    e.addOrch(C);
    e.say(B, C);
    e.store.metaSet(`coord_failover:${A}`, JSON.stringify({ ...JSON.parse(lock("handing-off")), targetThreadId: C }));
    assert.equal((await e.refusal(B, C)).code, "takeover-failover-handing-off");
    assert.equal((await e.refusal(C, A)).code, "takeover-caller-not-orchestrator");
  });
  await t.test("a running pass", async (t) => {
    const e = await pair(t);
    assert.equal(e.watchdog.holdFailover(A), true);
    assert.equal((await e.refusal(B, A)).code, "takeover-failover-busy");
    assert.equal(e.watchdog.holdFailover(A), false, "somebody else's mutex is still there");
  });
});

test("T23: a quota signal during the hold starts no pass and is handled afterwards", async (t) => {
  const e = await pair(t);
  const records: string[] = [];
  const checkHeld = whileHeld(e, async () => {
    e.threads.get(A)!.status = "error";
    await e.watchdog.onThreadFailed(e.threads.get(A) as never, QUOTA);
    await e.watchdog.reconcileCoordinatorFailovers();
    records.push(e.store.metaGet(`coord_failover:${A}`) ?? "none");
    e.queues.set(A, [{ id: "q1" }]); // the command refuses
  });
  assert.equal((await e.refusal(B, A)).code, "takeover-old-running");
  checkHeld();
  assert.deepEqual(records, ["none"], "no pass while held");
  for (let i = 0; i < 500 && !e.calls.some((c) => c.startsWith("handoff")); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(e.calls.some((c) => c.startsWith("handoff")), "the kept signal gets its pass");
});

// ── Holds ───────────────────────────────────────────────────────────────

test("T24: results and release lines wait out the hold untouched; the holder gets each once", async (t) => {
  for (const outcome of ["success", "refusal"] as const) {
    await t.test(outcome, async (t) => {
      const e = await pair(t);
      const done = e.del(A, "DEMO-2", X, "done");
      e.db.prepare(`UPDATE delegations SET result_notified_at = NULL, thread_id = 'thr_demo_exec' WHERE id = ?`).run(done);
      e.addThread("thr_demo_exec", X);
      const line = e.release(A, "DEMO-3");
      await e.watchdog.reconcile(); // opens BB's grace window
      e.clock.now += 10 * MIN;
      e.say(B, A);
      const marks = () => {
        const row = e.store.get(done)!;
        return [row.result_notified_at, row.retry_count, e.store.getRelease(line)!.notified_at];
      };
      const before = marks();
      e.sends.length = 0;
      const checkHeld = whileHeld(e, async () => {
        await e.watchdog.reconcile();
        assert.equal(await e.notice(line), false);
        await assert.rejects(e.hold.trackSend(A, async () => {}), DeliveryHeldError);
        assert.deepEqual(marks(), before, "marks and counters are untouched");
        assert.deepEqual(e.comments.filter((c) => c.join(" ").includes("Выложено")), []);
        if (outcome === "refusal") e.threads.get(A)!.status = "active";
      });
      if (outcome === "success") await e.take(B, A);
      else assert.equal((await e.refusal(B, A)).code, "takeover-old-running");
      checkHeld();
      e.threads.get(A)!.status = "idle";
      assert.equal(e.sends.filter((s) => s.threadId === A).length, 0);
      for (let i = 0; i < 2; i++) {
        await e.watchdog.reconcile();
        await e.notice(line);
      }
      const holder = outcome === "success" ? B : A;
      const got = (needle: string) => e.sends.filter((s) => s.text.includes(needle)).map((s) => s.threadId);
      assert.deepEqual(got("Готово."), [holder]);
      assert.deepEqual(got("Выложено DEMO-3"), [holder]);
    });
  }

  await t.test("a hold that starts between the claim and the send costs no retry", async (t) => {
    const e = await pair(t);
    const done = e.del(A, "DEMO-2", X, "done");
    e.db.prepare(`UPDATE delegations SET result_notified_at = NULL, thread_id = 'thr_demo_exec' WHERE id = ?`).run(done);
    e.addThread("thr_demo_exec", X);
    await e.watchdog.reconcile();
    e.clock.now += 10 * MIN;
    // The coordinator is read after the claim.
    e.hooks.get = (id) => {
      if (id === A && (e.store.get(done)!.result_notified_at ?? 0) < 0) e.hold.holdDeliveries(A);
    };
    await e.watchdog.reconcile();
    assert.equal(e.hold.deliveriesHeld(A), true);
    const row = e.store.get(done)!;
    assert.deepEqual([row.result_notified_at, row.retry_count], [null, 0]);
    assert.ok(!row.setup_errors.includes("retry-last-error"));
  });
});

test("T25: a send already on its way is waited for; 30 s — a refusal", async (t) => {
  await t.test("finished in time: its turn is seen", async (t) => {
    const e = await pair(t);
    let finish!: () => void;
    void e.hold.trackSend(A, () => new Promise<void>((resolve) => (finish = resolve)));
    e.hooks.sleep = async () => {
      e.threads.get(A)!.status = "active";
      finish();
      await new Promise((resolve) => setImmediate(resolve));
    };
    assert.equal((await e.refusal(B, A)).code, "takeover-old-running");
  });
  await t.test("not finished", async (t) => {
    const e = await pair(t);
    void e.hold.trackSend(A, () => new Promise(() => {}));
    assert.equal((await e.refusal(B, A)).code, "takeover-send-inflight");
    assert.deepEqual(e.calls, [], "the retry is not cancelled yet");
  });
});

test("T26: a send that throws leaves the counter at zero", async (t) => {
  const e = await pair(t);
  e.hooks.send = () => { throw new Error("boom"); };
  await assert.rejects(e.hold.trackSend(A, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(e.hold.inFlight(A), 0);
  await e.hold.settled(A);
});

test("T27: the only calls that start a turn are in the wrapper", () => {
  const dir = new URL("../", import.meta.url);
  const files = ["server.ts", ...readdirSync(new URL("src/", dir)).filter((f) => f.endsWith(".ts")).map((f) => `src/${f}`)];
  const sources = new Map(files.map((f) => [f, readFileSync(new URL(f, dir), "utf8")]));
  const linesWith = (re: RegExp) =>
    [...sources].flatMap(([file, text]) =>
      text.split("\n").filter((l) => re.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => `${file}: ${l.trim()}`));

  assert.deepEqual(linesWith(/sdk\.threads\s*\.?\s*(send|compact)\b/), [
    "server.ts: coordinatorHold.trackSend(a.threadId, () => bb.sdk.threads.send(a as never));",
    "server.ts: coordinatorHold.trackSend(a.threadId, () => bb.sdk.threads.compact(a as never));",
  ]);
  for (const [file, text] of sources) {
    assert.doesNotMatch(text, /sdk\s*\.threads\s*\n\s*\.(send|compact)\b/, file);
  }
  // The whole area goes only where its type has no `send` at all.
  const whole = [...sources].flatMap(([file, text]) =>
    [...text.matchAll(/sdk\.threads(?!\s*\.|\w|`)[^\n]*/g)].map((m) => `${file}: ${m[0]}`));
  assert.deepEqual([...new Set(whole)], ["server.ts: sdk.threads as unknown as DelegateThreads,"]);
  const delegateThreads = sources.get("src/delegate.ts")!.match(/export interface DelegateThreads \{[\s\S]*?\n\}/)![0];
  assert.doesNotMatch(delegateThreads, /\b(send|compact)\??\(/);

  // `bb` runs through one runner, wrapped once.
  assert.deepEqual(linesWith(/\bcreateBbCli\(/).filter((l) => !l.startsWith("src/bb-cli.ts")), ["server.ts: createBbCli(undefined, () => {"]);
  assert.match(sources.get("server.ts")!, /const bbCli = holdBbCli\(\s*deps\.bbCli \?\?\s*createBbCli\(/);
  assert.deepEqual(linesWith(/\.run\(\s*"bb"/), [], "no `bb` past the runner");
  // The one textual `bb thread tell`: the detached self-reload script, which
  // runs without the plugin and only after it did not come back.
  assert.deepEqual(linesWith(/\bbb thread tell\b.*"\$tid"/).map((l) => l.split(":")[0]), ["src/release.ts"]);
});

test("T27: `bb thread tell` obeys the hold with a non-zero code", async () => {
  const { createCoordinatorHold, holdBbCli } = await import("../src/coordinator-hold.js");
  const hold = createCoordinatorHold();
  const ran: string[][] = [];
  const cli = holdBbCli({ run: async (args) => { ran.push(args); return ok(); } }, hold);
  hold.holdDeliveries(A);
  assert.notEqual((await cli.run(["thread", "tell", A, "text"])).exitCode, 0);
  assert.equal((await cli.run(["thread", "tell", B, "text"])).exitCode, 0);
  assert.equal((await cli.run(["thread", "show", A])).exitCode, 0);
  hold.releaseDeliveries(A);
  assert.equal((await cli.run(["thread", "tell", A, "text"])).exitCode, 0);
  assert.equal(ran.length, 3);
});

test("T28: the role came back while the call waited — a refusal before anything is cancelled", async (t) => {
  const e = await pair(t, { word: false });
  e.detach(A);
  e.retries.add(A);
  void e.hold.trackSend(A, () => new Promise<void>((resolve) => {
    e.hooks.sleep = async () => {
      e.store.setThreadRole(A, "orchestrator", "owner");
      resolve();
      await new Promise((r) => setImmediate(r));
    };
  }));
  assert.equal((await e.refusal(B, A, "--stop-old")).code, "takeover-owner-word-missing");
  assert.equal(e.store.threadRole(A)!.role, "orchestrator");
  assert.equal(e.owner("delegation", e.d), A);
  assert.deepEqual(e.calls, []);
});

// ── The chain ───────────────────────────────────────────────────────────

test("T29: a repeat by the same successor is harmless and takes what appeared since", async (t) => {
  const e = await pair(t);
  await e.take(B, A);
  const mark = e.store.metaGet(`takeover:${A}`);
  e.clock.now += MIN;
  const again = await e.take(B, A);
  assert.equal(again.outcome, "nothing");
  assert.equal(again.handedTo!.threadId, B);
  assert.match((await e.cli(["takeover", A], B)).stdout, /уже у тебя, перенесено ещё: 0/);
  assert.deepEqual([e.rebinds("takeover").length, e.takeoverPushes().length], [1, 1]);
  const late = e.del(A, "DEMO-2");
  const more = await e.take(B, A);
  assert.deepEqual([more.repeat, more.rebound.delegations], [true, 1]);
  assert.equal(e.owner("delegation", late), B);
  assert.deepEqual([e.rebinds("takeover").length, e.takeoverPushes().length], [2, 2]);
  assert.equal(e.store.metaGet(`takeover:${A}`), mark);
});

test("T30: another successor is sent to the live holder", async (t) => {
  const e = await pair(t);
  e.addOrch(C);
  await e.take(B, A);
  const error = await e.refusal(C, A);
  assert.equal(error.code, "takeover-already-taken");
  assert.match(error.message, /Chat B/);
});

test("T31: A → B → C: late work of A goes to C, by itself and by the command", async (t) => {
  const e = await pair(t);
  for (const id of [C, D]) e.addOrch(id);
  await e.take(B, A);
  e.say(C, B);
  await e.take(C, B);
  const late = e.del(A, "DEMO-2");
  await e.pass();
  assert.equal(e.owner("delegation", late), C);
  assert.equal(e.rebinds().at(-1)!.via, "takeover-marker");
  const last = e.del(A, "DEMO-3");
  assert.match((await e.refusal(D, A)).message, /Chat C/);
  const res = await e.take(C, A);
  assert.equal(res.repeat, true);
  assert.equal(e.owner("delegation", last), C);
  assert.equal(JSON.parse(e.store.metaGet(`takeover:${A}`)!).toThreadId, B, "a repeat does not rewrite the mark");
});

test("T32: the holder left without a mark — the next rules, or a new takeover that rewrites the mark", async (t) => {
  const e = await pair(t);
  for (const id of [C, D]) e.addOrch(id);
  await e.take(B, A);
  e.detach(B);
  const late = e.del(A, "DEMO-2");
  await e.pass();
  assert.equal(e.owner("delegation", late), A);
  assert.equal(e.rebinds("reconcile").find((x) => x.fromThreadIds[0] === A)!.outcome, "ambiguous");
  await e.take(D, A);
  assert.equal(e.owner("delegation", late), D);
  assert.equal(JSON.parse(e.store.metaGet(`takeover:${A}`)!).toThreadId, D);
});

test("T33: a cycle and eleven links break the chain once, without a hang", async (t) => {
  await t.test("cycle", async (t) => {
    const e = await env(t);
    for (const id of [A, B]) {
      e.addOrch(id);
      e.detach(id);
    }
    e.store.metaSet(`takeover:${A}`, JSON.stringify({ toThreadId: B, at: 1 }));
    e.store.metaSet(`takeover:${B}`, JSON.stringify({ toThreadId: A, at: 2 }));
    for (let i = 0; i < 3; i++) assert.deepEqual(await e.rebinder.resolveTakeoverChain(A), { kind: "broken" });
    assert.equal(e.host.harness.logEntries.filter((l) => /takeover chain/.test(l.message)).length, 1);
  });
  await t.test("links", async (t) => {
    const e = await env(t);
    const link = (n: number) => `thr_demo_link_${n}`;
    for (let n = 0; n <= 11; n++) {
      e.addOrch(link(n));
      if (n < 11) {
        e.detach(link(n));
        e.store.metaSet(`takeover:${link(n)}`, JSON.stringify({ toThreadId: link(n + 1), at: n }));
      }
    }
    assert.deepEqual(await e.rebinder.resolveTakeoverChain(link(0)), { kind: "broken" });
    assert.deepEqual(await e.rebinder.resolveTakeoverChain(link(1)), { kind: "live", id: link(11) });
  });
});

test("T34: a link that cannot be read is «unknown», not a broken chain", async (t) => {
  const e = await pair(t);
  for (const id of [C, D]) e.addOrch(id);
  await e.take(B, A);
  const late = e.del(A, "DEMO-2");
  e.getErrors.set(B, transientErr);
  assert.equal((await e.refusal(C, A)).code, "takeover-read-failed");
  await e.pass();
  assert.equal(e.owner("delegation", late), A);
  assert.equal(e.rebinds("reconcile").at(-1)!.outcome, "deferred");
  e.getErrors.delete(B);
  await e.pass();
  assert.equal(e.owner("delegation", late), B);
});

// ── A thread that never coordinated ─────────────────────────────────────

/** A single orchestrator B in X that satisfies В2, and A with one helper. */
async function architect(t: TestContext) {
  const e = await env(t);
  e.addOrch(B);
  e.addThread(A, X);
  e.store.noteThreadSeen(A, e.clock.now, X, null);
  e.store.setThreadRole(A, "architect", "owner");
  return { ...e, h: e.helper(A) };
}

test("T35: the helper of a deleted architect stays, the owner sees it", async (t) => {
  const e = await architect(t);
  e.threads.delete(A);
  await e.audit();
  // `orphanAuditPass` reads coordinators with work; the helper row names A.
  await e.rebinder.waitForBackground();
  for (let i = 0; i < 3; i++) await e.pass();
  assert.equal(e.store.helper(e.h.id)!.caller_thread_id, A);
  const events = e.rebinds();
  assert.deepEqual(events.map((x) => [x.outcome, x.reason]), [["needs-owner", "not-coordinator"]]);
  assert.equal(e.pushes.length, 0);
  e.clock.now += 11 * MIN;
  await e.pass();
  await e.pass();
  assert.equal(e.pushes.length, 1);
  assert.match((await e.cli(["status"])).stdout, /удалённый тред.*помощников 1/);
});

test("T36: the same when the owner removed the role, and for an old `none` row without the metakey", async (t) => {
  await t.test("removed by the owner", async (t) => {
    const e = await architect(t);
    e.detach(A);
    assert.equal(e.store.metaGet(`role_before_none:${A}`), "architect");
    await e.pass();
    assert.equal(e.rebinds()[0]!.reason, "not-coordinator");
    assert.equal(e.store.helper(e.h.id)!.caller_thread_id, A);
  });
  await t.test("an earlier version's row", async (t) => {
    const e = await architect(t);
    e.store.setThreadRole(A, "none", "owner");
    e.store.metaSet(`role_removed:${A}`, String(e.clock.now));
    await e.pass();
    assert.equal(e.rebinds()[0]!.reason, "not-coordinator");
    assert.equal(e.store.helper(e.h.id)!.caller_thread_id, A);
  });
});

test("T37: whoever has ever coordinated moves by §47.4 as before", async (t) => {
  await t.test("orchestrator → executor → none, with a delegation", async (t) => {
    const e = await env(t);
    e.addOrch(B);
    e.addOrch(A);
    const d = e.del(A, "DEMO-1");
    e.store.setRoleManual(A, "executor", "ui", "owner");
    e.detach(A);
    assert.equal(e.store.metaGet(`role_before_none:${A}`), "executor");
    await e.pass();
    assert.equal(e.owner("delegation", d), B);
    assert.equal(e.rebinds()[0]!.via, "home-single");
  });
  await t.test("a former orchestrator with only a helper", async (t) => {
    const e = await env(t);
    e.addOrch(B);
    e.addOrch(A);
    const h = e.helper(A);
    e.detach(A);
    e.store.setRoleManual(A, "none", "ui", "owner");
    assert.equal(e.store.metaGet(`role_before_none:${A}`), "orchestrator", "`none` over `none` keeps it");
    await e.pass();
    assert.equal(e.store.helper(h.id)!.caller_thread_id, B);
  });
});

test("T38: the command takes the helper of a deleted architect, never of a live one", async (t) => {
  await t.test("deleted", async (t) => {
    const e = await architect(t);
    e.detach(A);
    e.threads.delete(A);
    await e.pass();
    await e.take(B, A);
    assert.equal(e.store.helper(e.h.id)!.caller_thread_id, B);
  });
  await t.test("live, with the owner's word", async (t) => {
    const e = await architect(t);
    e.say(B, A);
    assert.equal((await e.refusal(B, A)).code, "takeover-not-coordinator");
    assert.equal(e.store.threadRole(A)!.role, "architect");
    assert.equal(e.store.helper(e.h.id)!.caller_thread_id, A);
  });
});

// ── What the owner sees ─────────────────────────────────────────────────

test("T39: the phrase, the id and the command are for the owner, never for an agent", async (t) => {
  const e = await pair(t);
  e.addOrch(C);
  e.detach(A);
  await e.pass();
  e.clock.now += 11 * MIN;
  const command = `bb orchestrator takeover ${A}`;
  const human = (await e.cli(["status"])).stdout;
  assert.ok(human.includes(`продолжи за ${A} („Chat A“)`) && human.includes(command));
  const json = JSON.parse((await e.cli(["status", "--json"])).stdout) as { orphanWork: Array<Record<string, unknown>> };
  assert.deepEqual([json.orphanWork[0]!.threadId, json.orphanWork[0]!.command], [A, command]);

  const blocks = [
    (await e.cli(["status"], C)).stdout.split("\n").filter((l) => /Chat A|передача|takeover/.test(l)).join("\n"),
    JSON.stringify((JSON.parse((await e.cli(["status", "--json"], C)).stdout) as { orphanWork: unknown }).orphanWork),
    JSON.stringify((JSON.parse(
      (await e.host.harness.callAgentTool("orchestrator_status", {}, { threadId: C })) as string,
    ) as { orphanWork: unknown }).orphanWork),
  ];
  for (const block of blocks) {
    assert.match(block, /Chat A/);
    assert.match(block, /только по прямому слову владельца/);
    assert.ok(!block.includes(A) && !block.includes("takeover") && !/"(threadId|command)"/.test(block), block);
  }
  process.env.BB_THREAD_ID = C;
  assert.ok(!(await e.cli(["status"])).stdout.includes(command), "BB_THREAD_ID alone makes an agent");
});

test("T40: a set pushed before the release is not pushed again; a new one carries the phrase", async (t) => {
  const e = await pair(t);
  e.addOrch(C);
  e.detach(A);
  e.store.metaSet(`orphan_pushed:${A}`, JSON.stringify({ setKey: `${A}:DEMO-1`, at: 1 }));
  await e.pass();
  e.clock.now += 11 * MIN;
  await e.pass();
  assert.equal(e.pushes.length, 0);
  e.del(A, "DEMO-2");
  await e.pass();
  assert.equal(e.pushes.length, 1);
  const body = e.pushes[0]!.join(" ");
  assert.ok(body.includes(`продолжи за ${A}`));
  assert.ok(!body.includes(`bb orchestrator takeover ${A}`));
});

test("T41: an archived coordinator is only a status line", async (t) => {
  const archived = async (e: Env) => {
    e.threads.get(A)!.archivedAt = e.clock.now;
    await e.audit();
  };
  const shown = (e: Env) => orphanStatusEntries(e.store, e.clock.now, T_RU).map((x) => x.outcome);

  await t.test("stays through twenty passes, goes when unarchived", async (t) => {
    const e = await pair(t);
    await archived(e);
    const since = JSON.parse(e.store.metaGet(`archived_work:${A}`)!).since;
    for (let i = 0; i < 20; i++) {
      e.clock.now += MIN;
      await e.pass();
      await e.rebinder.orphanAuditPass();
      assert.deepEqual(shown(e), ["archived"]);
    }
    assert.equal(JSON.parse(e.store.metaGet(`archived_work:${A}`)!).since, since);
    assert.match((await e.cli(["status"])).stdout, /Chat A \(в архиве\).*DEMO-1/);
    assert.deepEqual([e.rebinds().length, e.pushes.length, e.owner("delegation", e.d)], [0, 0, A]);
    e.threads.get(A)!.archivedAt = null;
    await e.audit();
    assert.deepEqual(shown(e), []);
  });
  await t.test("a failed read keeps it, detaching hides it at once", async (t) => {
    const e = await pair(t);
    await archived(e);
    e.getErrors.set(A, transientErr);
    await e.audit();
    assert.deepEqual(shown(e), ["archived"]);
    e.detach(A);
    assert.deepEqual(shown(e), []);
    await e.audit();
    assert.equal(e.store.metaGet(`archived_work:${A}`), undefined);
  });
  await t.test("only closed-task tails", async (t) => {
    const e = await env(t);
    e.addOrch(A);
    e.del(A, "DEMO-1", X, "done");
    e.state.tracker = () => "closed";
    await archived(e);
    assert.deepEqual(shown(e), []);
  });
  await t.test("an archived architect with a helper", async (t) => {
    const e = await architect(t);
    await archived(e);
    assert.deepEqual(shown(e), []);
  });
});

test("T42: takeover of an archived coordinator removes its line", async (t) => {
  const e = await pair(t);
  e.threads.get(A)!.archivedAt = e.clock.now;
  await e.audit();
  assert.equal(orphanStatusEntries(e.store, e.clock.now, T_RU).length, 1);
  await e.take(B, A);
  assert.equal(e.owner("delegation", e.d), B);
  assert.equal(orphanStatusEntries(e.store, e.clock.now, T_RU).length, 0);
});

// ── The task's project (§58) and the rest ───────────────────────────────

test("T43: takeover leaves the project of a task alone; the order with a project move does not matter", async (t) => {
  const seed = async () => {
    const e = await env(t);
    e.addOrch(A);
    e.addOrch(B);
    e.store.insertTask({
      taskKey: "DEMO-1", projectId: Y, projectSource: "unknown", coordinatorThreadId: A, route: "simple",
      level: "simple", payload: JSON.stringify({ project_id: Y }),
    } as never, e.clock.now);
    const d = e.del(A, "DEMO-1", Y, "done");
    e.detach(A);
    return { ...e, d };
  };
  const facts = (e: Env & { d: number }) => {
    const row = e.store.getTask("DEMO-1")!;
    return {
      project: row.project_id, source: (row as { project_source?: string }).project_source,
      payload: JSON.parse(row.payload ?? "{}").project_id, delegation: e.store.get(e.d)!.project_id,
      contracts: e.db.prepare(`SELECT * FROM task_spec_contracts`).all(),
    };
  };
  const merge = (e: Env, by: string) => e.cli(["merge", "DEMO-1", "--json"], by);
  const first = await seed();
  const before = facts(first);
  await first.take(B, A);
  assert.deepEqual(facts(first), before);
  await merge(first, B);
  const second = await seed();
  await merge(second, B);
  await second.take(B, A);
  assert.equal(facts(first).project, X, "the tracker's project won");
  assert.deepEqual(facts(first), facts(second));
  for (const e of [first, second]) {
    assert.deepEqual([e.owner("task", "DEMO-1"), e.owner("delegation", e.d)], [B, B]);
  }
});

test("T44: a project move put off by a running delegation is finished by the successor's command", async (t) => {
  const e = await env(t);
  e.addOrch(A);
  e.addOrch(B);
  e.store.insertTask({
    taskKey: "DEMO-1", projectId: Y, projectSource: "unknown", coordinatorThreadId: A, route: "simple", level: "simple",
  } as never, e.clock.now);
  const d = e.del(A, "DEMO-1", Y);
  await e.cli(["merge", "DEMO-1", "--json"], A);
  assert.equal(e.store.getTask("DEMO-1")!.project_id, Y, "the running delegation holds the move");
  e.say(B, A);
  await e.take(B, A);
  e.db.prepare(`UPDATE delegations SET status = 'done', finished_at = ?, result_notified_at = ?, result_sha = 'abc1234', result_commits = 1 WHERE id = ?`)
    .run(e.clock.now, e.clock.now, d);
  e.sends.length = 0;
  await e.cli(["merge", "DEMO-1", "--json"], B);
  assert.equal(e.store.getTask("DEMO-1")!.project_id, X);
  assert.deepEqual(e.sends.map((s) => s.threadId), [B]);
});

test("T45: the answer names branches with unmerged commits and tasks that waited for a human", async (t) => {
  const e = await pair(t);
  const copies = new CoordinatorWorktreeStore(e.db as never);
  copies.register({ coordinatorThreadId: A, projectId: X, envId: "env_demo_1", worktreePath: "/demo/one", branch: "bb/demo-one" }, e.clock.now);
  copies.register({ coordinatorThreadId: A, projectId: Y, envId: "env_demo_2", worktreePath: "/demo/two", branch: "bb/demo-two" }, e.clock.now);
  e.hooks.git = (args) =>
    args[1] !== "/demo/one" ? undefined
      : { exitCode: 0, stdout: args.includes("rev-list") ? "2\n" : " M file.txt\n", stderr: "" };
  const waiting = e.del(A, "DEMO-2", X, "done");
  e.store.setCoordinatorWait("DEMO-2", {
    coordinator_thread_id: A, delegation_id: waiting, reason: "ждём ответа владельца", set_at: e.clock.now,
  } as never);
  const rows = () => e.db.prepare(`SELECT * FROM coordinator_worktrees ORDER BY id`).all();
  const before = rows();
  const text = (await e.cli(["takeover", A], B)).stdout;
  assert.match(text, /bb\/demo-one: коммитов не в origin\/\S+ — 2, незакоммиченные правки — есть/);
  assert.match(text, /bb\/demo-two: .*не проверено.*не проверено/);
  assert.match(text, /DEMO-2 ждала человека: ждём ответа владельца/);
  assert.match(text, /Придержанные итоги придут сами/);
  assert.deepEqual(rows(), before);
});

test("T46: both coordinator skills carry item 17 word for word from §60.13", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const spec = read("../../../docs/specs/orchestrator.md");
  const section = spec.slice(spec.indexOf("### 60.13 "), spec.indexOf("### 60.14 "));
  for (const [lang, dir] of [["RU", "orchestrator-coordinator-ru"], ["EN", "orchestrator-coordinator"]]) {
    const text = section.match(new RegExp(`- \\*\\*${lang}:\\*\\* «(.*)»\\n`))![1]!;
    assert.ok(read(`../skills/${dir}/SKILL.md`).includes(`\n17. ${text}\n`), lang);
  }
});

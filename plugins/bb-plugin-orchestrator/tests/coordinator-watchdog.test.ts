import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import test from "node:test";
import Database from "better-sqlite3";
import { join } from "node:path";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { Policy, PolicyLoad } from "../src/policy.js";
import {
  createWatchdog,
  type WatchdogDeps,
  type WatchdogThreadDto,
  type WatchdogThreadEvent,
} from "../src/watchdog.js";
import { type TrackerLookup } from "../src/tracker-status.js";
import { makeTempDir } from "./helpers/temp.js";
import { INVALID_TASK_KEYS } from "./helpers/tracker-task-keys.js";

/** §5.6 (r33.11): the coordinator watchdog — idle reminders at
 * cumulative N/3N/7N from the idle anchor, the owner escalation at
 * 11N, the productive-action and user-message resets. */

const T0 = 1_700_000_000_000;
const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

const ev = (
  seq: number,
  type: string,
  createdAt: number,
  data: Record<string, unknown> = {},
): WatchdogThreadEvent => ({ seq, type, createdAt, data });

const request = (
  seq: number,
  createdAt: number,
  text: string,
  kind: string | null = "unlabeled",
): WatchdogThreadEvent =>
  ev(seq, "client/turn/requested", createdAt, {
    systemMessageKind: kind,
    input: [{ type: "text", text }],
  });

function makeHarness(
  opts: {
    timing?: Policy["timing"];
    limits?: Policy["limits"];
    workGraphMode?: string | ((projectId?: string | null) => string);
    upstream?: WatchdogDeps["upstream"];
    useCliTracker?: boolean;
    experimentalDataDir?: string;
  } = {},
) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const cliCalls: (string[] & { opts?: { timeoutMs?: number } })[] = [];
  const taskStatuses = new Map<string, string>();
  const cli: BbCli = {
    run: async (args, opts) => {
      cliCalls.push(Object.assign([...args], { opts }));
      const key = args.join(" ");
      if (key.startsWith("tasks project list")) {
        return ok(
          JSON.stringify({
            projects: [
              { prefix: "PLUG", linkedBbProjectId: "proj_bb" },
              { prefix: "OTHER", linkedBbProjectId: "proj_other" },
            ],
          }),
        );
      }
      if (key.startsWith("tasks show")) {
        if (trackerDown.v) {
          return { exitCode: 1, stdout: "", stderr: "tracker down (test)" };
        }
        const status = taskStatuses.get(args[2]!) ?? "in_progress";
        return ok(JSON.stringify({ task: { key: args[2], status } }));
      }
      if (key.startsWith("tasks list")) {
        return ok(
          JSON.stringify({
            tasks: backlogKeys.map((k) => ({ key: k, status: "backlog" })),
          }),
        );
      }
      if (key.startsWith("project list")) {
        return ok(JSON.stringify(bbProjects));
      }
      return ok();
    },
  };
  const backlogKeys: string[] = [];
  /** §5.6 (r34.1): `bb project list --json` rows for
   * `settingsProjectId` inside the upstream-reconcile pass. */
  const bbProjects: unknown[] = [];
  const trackerDown = { v: false };
  const trackerCalls: string[][] = [];
  const trackerOutcomes = new Map<string, TrackerLookup>();
  function readTracker(key: string): TrackerLookup {
    if (trackerDown.v) return { kind: "error", reason: "rpc" };
    return trackerOutcomes.get(key) ??
      { kind: "found", status: taskStatuses.get(key) ?? "in_progress" };
  }
  const sends: { threadId: string; input: { text?: string }[] }[] = [];
  const eventLog = new Map<string, WatchdogThreadEvent[]>();
  const threadDtos = new Map<string, WatchdogThreadDto>();
  const threads = {
    get: async ({ threadId }: { threadId: string }) => {
      const dto = threadDtos.get(threadId);
      if (!dto) throw new Error(`thread not found: ${threadId}`);
      return dto;
    },
    events: {
      list: async (args: {
        threadId: string;
        afterSeq?: string;
        beforeSeq?: string;
        order?: "asc" | "desc";
        limit?: string;
        types?: readonly string[];
      }) => {
        let rows = (eventLog.get(args.threadId) ?? []).slice();
        if (args.types?.length) {
          rows = rows.filter((r) => args.types!.includes(r.type));
        }
        if (args.afterSeq !== undefined) {
          rows = rows.filter((r) => r.seq > Number(args.afterSeq));
        }
        if (args.beforeSeq !== undefined) {
          rows = rows.filter((r) => r.seq <= Number(args.beforeSeq));
        }
        rows.sort((a, b) =>
          args.order === "desc" ? b.seq - a.seq : a.seq - b.seq,
        );
        if (args.limit) rows = rows.slice(0, Number(args.limit));
        return rows;
      },
    },
    queuedMessages: { list: async () => [] },
    send: async (args: {
      threadId: string;
      mode: "queue-if-active";
      input: { type: string; text?: string }[];
    }) => {
      sends.push({
        threadId: args.threadId,
        input: args.input as { text?: string }[],
      });
      // A delivered message opens a turn — the thread leaves `idle`.
      const dto = threadDtos.get(args.threadId);
      if (dto) dto.status = "active";
      return {};
    },
    stop: async () => ({}),
    output: async () => ({ output: null }),
    update: async () => ({}),
  };
  let nowMs = T0;
  const policy: Policy = {
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {},
    routes: {},
    ...(opts.timing ? { timing: opts.timing } : {}),
    ...(opts.limits ? { limits: opts.limits } : {}),
  };
  const deps: WatchdogDeps = {
    store,
    bbCli: cli,
    threads,
    loadPolicy: async (): Promise<PolicyLoad> => ({
      policy,
      errors: [],
      warnings: [],
      unavailableRoutes: [],
    }),
    dispatch: async () => ({ ok: true }) as never,
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: async (fn) => fn(),
    now: () => nowMs,
    trackerStatusClient: opts.useCliTracker ? undefined : {
      async lookupMany(keys, source) {
        assert.equal(source, "watchdog");
        trackerCalls.push([...keys]);
        return new Map(keys.map((key) => [key, readTracker(key)]));
      },
    },
    ...(opts.experimentalDataDir !== undefined
      ? { experimentalDataDir: opts.experimentalDataDir }
      : {}),
    ...(opts.workGraphMode
      ? {
          workGraphMode:
            typeof opts.workGraphMode === "function"
              ? opts.workGraphMode
              : () => opts.workGraphMode as string,
        }
      : {}),
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
  };
  const watchdog = createWatchdog(deps);
  return {
    db,
    store,
    deps,
    watchdog,
    sends,
    cliCalls,
    eventLog,
    threadDtos,
    backlogKeys,
    taskStatuses,
    bbProjects,
    trackerDown,
    trackerCalls,
    trackerOutcomes,
    /** §5.6 (r34.1): nudges wait for the first reconcileUpstream
     * attempt — the tracker-cache warm-up gate. Tests that expect a
     * nudge must call this once after setup. */
    warm: () => watchdog.reconcileUpstream(),
    advance: (ms: number) => {
      nowMs += ms;
    },
    /** A delegation row in a terminal state for `coordinator`. */
    doneDelegation: (
      coordinator: string,
      taskKey = "PLUG-1",
      status: "done" | "failed" | "stalled" | "quota" = "done",
      opts: { projectId?: string; resultSha?: string; commits?: number } = {},
    ) => {
      const row = store.insert({
        taskKey,
        projectId: opts.projectId,
        coordinatorThreadId: coordinator,
        level: "simple",
        route: "r",
        preset: "p",
        provider: "acp",
      });
      store.setStatus(row.id, status);
      if (opts.resultSha) {
        store.setRoundResult(row.id, {
          envId: null,
          branch: "bb/result",
          sha: opts.resultSha,
          commits: opts.commits ?? 1,
          dirty: false,
        });
      }
      return row;
    },
    coordinator: (
      id = "thr_c",
      extra: Partial<WatchdogThreadDto> = {},
    ): WatchdogThreadDto => {
      store.setThreadRole(id, "orchestrator", "hook");
      const dto: WatchdogThreadDto = {
        id,
        status: "idle",
        parentThreadId: null,
        projectId: "proj_bb",
        ...extra,
      };
      threadDtos.set(id, dto);
      return dto;
    },
  };
}

const NUDGE_MIN = 5;

test("§5.6: an idle coordinator with a done-unmerged delegation is nudged at cumulative N, 3N, 7N", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  // Anchor the idle epoch, then let the pass discover it.
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "no nudge before the threshold");
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1, "nudge #1 at N");
  const n1 = h.sends[0]!;
  assert.equal(n1.threadId, "thr_c");
  const t1 = n1.input[0]!.text!;
  assert.match(t1, /^\[orchestrator\] Напоминание \(1\/3\)/);
  assert.match(t1, /PLUG-1/);
  // The nudge-woken turn does not move the anchor — #2 waits for the
  // cumulative 3N of the same quiet spell.
  await h.watchdog.onThreadActive(c);
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1, "no early nudge #2");
  h.advance(NUDGE_MIN * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 2, "nudge #2 at cumulative 3N");
  assert.match(h.sends[1]!.input[0]!.text!, /\(2\/3\)/);
  // #3 at cumulative 7N.
  await h.watchdog.onThreadActive(c);
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  h.advance(3 * NUDGE_MIN * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 2, "no early nudge #3");
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 3, "nudge #3 at cumulative 7N");
  assert.match(h.sends[2]!.input[0]!.text!, /\(3\/3\)/);
});

test("§5.6: at cumulative 11N — escalation to the parent thread", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c", { parentThreadId: "thr_p" });
  threadDtosParent(h, "thr_p");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  // Burn the three nudges quickly.
  for (const wait of [1, 2, 4]) {
    h.advance(wait * NUDGE_MIN * 60_000 + 1);
    await h.watchdog.checkTimers();
    await h.watchdog.onThreadActive(c);
    c.status = "idle";
    await h.watchdog.onThreadIdle(c);
  }
  assert.equal(h.sends.length, 3);
  h.advance(4 * NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 4, "escalation sent");
  const esc = h.sends[3]!;
  assert.equal(esc.threadId, "thr_p", "escalation goes to the parent");
  assert.match(esc.input[0]!.text!, /^\[orchestrator:alert\]/);
  assert.match(esc.input[0]!.text!, /@thread:thr_c/);
  // Afterwards the watchdog waits silently.
  h.advance(60 * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 4, "no spam after escalation");
});

/** The parent's DTO must resolve for the escalation send. */
function threadDtosParent(
  h: ReturnType<typeof makeHarness>,
  id: string,
) {
  h.threadDtos.set(id, { id, status: "idle" });
}

test("§5.6: a root coordinator escalates via push-notifications", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c", { parentThreadId: null });
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  for (const wait of [1, 2, 4]) {
    h.advance(wait * NUDGE_MIN * 60_000 + 1);
    await h.watchdog.checkTimers();
    await h.watchdog.onThreadActive(c);
    c.status = "idle";
    await h.watchdog.onThreadIdle(c);
  }
  h.advance(4 * NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  const push = h.cliCalls.find((a) => a[0] === "push-notifications");
  assert.ok(push, "push CLI called for a root chat");
  assert.ok(push!.includes("--thread"));
  assert.ok(push!.includes("thr_c"));
});

test("§5.6: a productive plugin call resets the nudge schedule", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  await h.watchdog.onThreadActive(c);
  // The coordinator answers with a productive tool call.
  h.watchdog.markCoordinatorAction("thr_c");
  const w = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w.nudge_count, 0, "counter reset");
  assert.equal(w.escalated_at, null);
});

test("§5.6: a user message in the journal resets the schedule", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  const w0 = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w0.nudge_count, 1);
  // The owner's own line — not a system notice — resets the counter.
  h.eventLog.set("thr_c", [
    request(10, now() + 1, "привет, посмотри делегирования"),
    request(11, now() + 2, "[orchestrator] Напоминание (1/3): …"),
    request(12, now() + 3, "[bb system] child completed"),
  ]);
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  h.advance(1000);
  await h.watchdog.checkTimers();
  const w = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w.nudge_count, 0, "user message resets");
});

test("§5.6: running executors make sleeping the contract — no nudge", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  // A NEW active delegation for another task — the coordinator waits.
  h.store.insert({
    taskKey: "PLUG-2",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "acp",
  });
  await h.watchdog.onThreadIdle(c);
  h.advance(60 * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "no nudge while an executor runs");
});

test("§5.6 (r34.1): project backlog alone never nudges — the criterion is gone", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.backlogKeys.push("PLUG-77", "PLUG-78");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "backlog alone does not nudge in r34.1");
});

test("§5.6: no work at all — the coordinator sleeps undisturbed", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  await h.watchdog.onThreadIdle(c);
  h.advance(60 * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
  const w = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w.nudge_count, 0);
});

test("§5.6: a non-orchestrator thread is never watched", async () => {
  const h = makeHarness();
  h.store.setThreadRole("thr_x", "executor", "hook");
  h.threadDtos.set("thr_x", { id: "thr_x", status: "idle" });
  h.doneDelegation("thr_x");
  await h.watchdog.onThreadIdle({ id: "thr_x", status: "idle" });
  h.advance(60 * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
});

test("§5.6: timing.coordinatorWatchdogEnabled=false disables the pass", async () => {
  const h = makeHarness({
    timing: { coordinatorWatchdogEnabled: false },
  });
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(60 * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
});

test("§5.6: work cleared — the schedule resets", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  const row = h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  // The task got merged — nothing pending any more.
  h.store.setMerged(row.id, { into: "main", sha: "abc" });
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  const w = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w.nudge_count, 0, "cleared work resets");
  assert.equal(w.idle_since, null);
});

test("§5.6: active releases (auditing, publishing, published) exclude task from pending", async () => {
  const h = makeHarness();
  h.coordinator("thr_c");
  const row = h.doneDelegation("thr_c");
  const pendingBefore = h.store.coordinatorPendingTasks("thr_c");
  assert.equal(pendingBefore.length, 1);

  for (const st of ["auditing", "publishing", "published"]) {
    h.db.prepare("DELETE FROM releases").run();
    const finishedAt = h.store.get(row.id)!.finished_at!;
    h.db
      .prepare(
        `INSERT INTO releases (
          task_key, project_id, coordinator_thread_id, repo_path, branch,
          target_action, target_branch, status, terminal_at, created_at, updated_at
        ) VALUES (?, 'proj_1', 'thr_c', '/repo', 'main', 'push', 'main', ?, ?, 1, 1)`,
      )
      .run(row.task_key, st, st === "published" ? finishedAt : null);

    const pendingAfter = h.store.coordinatorPendingTasks("thr_c");
    assert.equal(pendingAfter.length, 0, `${st} release excludes from pending`);
  }
});

test("§5.6: settled no-code delegation (done, no_code=1, result_commits=0) is not pending, but failed is pending", async () => {
  const h = makeHarness();
  h.coordinator("thr_c");
  const row = h.store.insert({
    taskKey: "PLUG-NC",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "acp",
    noCode: true,
  });
  h.store.setStatus(row.id, "done");
  const pendingDone = h.store.coordinatorPendingTasks("thr_c");
  assert.equal(pendingDone.length, 0, "settled no-code done excluded from pending");

  // But if it failed, it needs attention (reissue or cancel)
  h.store.setStatus(row.id, "failed");
  const pendingFailed = h.store.coordinatorPendingTasks("thr_c");
  assert.equal(pendingFailed.length, 1, "failed no-code is pending");
});

test("§5.6: agent tell messages do not reset the nudge schedule", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  const w0 = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w0.nudge_count, 1);

  // An incoming message from another agent (tell) must NOT reset the schedule
  h.eventLog.set("thr_c", [
    {
      seq: 20,
      type: "client/turn/requested",
      createdAt: now() + 1,
      data: {
        senderThreadId: "thr_a",
        source: "tell",
        input: [{ type: "text", text: "[bb message from thread:thr_a] ping" }],
      },
    },
  ]);
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  h.advance(1000);
  await h.watchdog.checkTimers();
  const w1 = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(w1.nudge_count, 1, "agent tell does not reset nudge schedule");
});

test("§5.6: escalation occurs after +4N even with coordinatorMaxNudges=1", async () => {
  const h = makeHarness({ timing: { coordinatorMaxNudges: 1 } });
  h.coordinator("thr_p");
  const c = h.coordinator("thr_c", { parentThreadId: "thr_p" });
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);

  // At 1N (5 min) -> nudge 1
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0]!.threadId, "thr_c");

  // At 3N (15 min) -> no escalation yet (must wait +4N after nudge 1)
  c.status = "idle";
  h.advance(2 * NUDGE_MIN * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1, "no premature escalation at 3N when maxNudges=1");

  // At 5N (25 min = 1N + 4N) -> escalation to parent
  h.advance(2 * NUDGE_MIN * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 2);
  assert.equal(h.sends[1]!.threadId, "thr_p", "escalation at 1N + 4N");
});

test("§5.6 (r34.1): reminder lists pending delegations only — backlog keys are not pending work", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c", "PLUG-10");
  await h.warm();
  h.backlogKeys.push("PLUG-99");
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  const text = h.sends[0]!.input[0]!.text!;
  assert.match(text, /PLUG-10/);
  assert.doesNotMatch(text, /PLUG-99/);
  // §5.6 п.2 (r34.1): the reminder text is neutral — check the state,
  // do nothing when the tasks are already closed.
  assert.match(text, /Проверь состояние задач/);
  assert.match(text, /ничего не делай/);
});

function now() {
  return Date.now();
}

// ── §5.6 (r34.1, PLUG-317): epoch guard, tracker/upstream reconcile ───

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** Fake `deps.upstream` for the reconcile passes: `repo` must be a real
 * dir (`settingsProjectId` realpaths it), the git shim answers the
 * upstream probes declaratively. The matching `project list` row goes
 * into the harness `bbProjects`. */
function fakeUpstream(opts: {
  repo: string;
  projectId?: string;
  hostId?: string;
  targetTip?: string;
  /** shas that are ancestors of origin/<target>. */
  ancestors?: readonly string[];
  /** shas whose `merge-tree --write-tree` equals the target tree. */
  treeEqual?: readonly string[];
  /** shas absent from the object store (`cat-file -e` fails). */
  missingObjects?: readonly string[];
  fetchFail?: boolean;
}) {
  const projectId = opts.projectId ?? "proj_bb";
  const hostId = opts.hostId ?? "h1";
  // Аудит выкладки #670: быстрый путь проверки корня копии требует
  // настоящего каталога `.git` (`lstat` + `realpath`); без него проверка
  // fail-closed и уведомления не доходят.
  mkdirSync(join(opts.repo, ".git"), { recursive: true });
  const tip = opts.targetTip ?? "f".repeat(40);
  const tree = "e".repeat(40);
  const ancestors = new Set(opts.ancestors ?? []);
  const treeEqual = new Set(opts.treeEqual ?? []);
  const missing = new Set(opts.missingObjects ?? []);
  const gitCalls: string[][] = [];
  const dep: WatchdogDeps["upstream"] = {
    projects: async () => [
      {
        id: projectId,
        sources: [
          { type: "local_path", path: opts.repo, isDefault: true, hostId },
        ],
      },
    ],
    localHostId: () => hostId,
    releaseConfig: () => ({
      config: { defaults: {}, projects: {} },
      empty: false,
      errors: [],
      warnings: [],
    }),
    git: async (_repo, args) => {
      gitCalls.push(args);
      const [a0, a1] = args;
      if (a0 === "worktree") {
        return { exitCode: 0, stdout: `worktree ${opts.repo}\n`, stderr: "" };
      }
      if (a0 === "fetch") {
        return opts.fetchFail
          ? { exitCode: 1, stdout: "", stderr: "fetch failed (test)" }
          : { exitCode: 0, stdout: "", stderr: "" };
      }
      if (a0 === "cat-file") {
        return {
          exitCode: missing.has(args[2]!) ? 1 : 0,
          stdout: "",
          stderr: "",
        };
      }
      if (a0 === "merge-base" && a1 === "--is-ancestor") {
        return {
          exitCode: ancestors.has(args[2]!) ? 0 : 1,
          stdout: "",
          stderr: "",
        };
      }
      if (a0 === "rev-parse") {
        const ref = args.at(-1)!;
        if (ref === "--git-common-dir") {
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: `${ref.endsWith("^{tree}") ? tree : tip}\n`,
          stderr: "",
        };
      }
      if (a0 === "merge-tree") {
        return {
          exitCode: 0,
          stdout: `${treeEqual.has(args[3]!) ? tree : "d".repeat(40)}\n`,
          stderr: "",
        };
      }
      if (a0 === "remote") {
        return { exitCode: 0, stdout: "git@h:p.git\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const projectItem = {
    id: projectId,
    sources: [
      { type: "local_path", path: opts.repo, isDefault: true, hostId },
    ],
  };
  return { dep, gitCalls, projectItem };
}

test("§5.6 (r34.1) п.1: a row finished before installed_at never nudges; reconcileHistoryOnce still marks the upstream landing once", async () => {
  const repo = makeTempDir("up-");
  const up = fakeUpstream({ repo, ancestors: [SHA_A] });
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  const c = h.coordinator("thr_c");
  const row = h.doneDelegation("thr_c", "PLUG-1", "done", {
    projectId: "proj_bb",
    resultSha: SHA_A,
  });
  // Backdate the finish — before the watchdog's epoch.
  h.db
    .prepare("UPDATE delegations SET finished_at = ? WHERE id = ?")
    .run(T0 - 1_000, row.id);
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers(); // stamps installed_at = T0
  await h.warm();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "historical row — no nudge");
  await h.watchdog.reconcileHistory();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged-upstream");
  assert.equal(fresh.merged_into, "origin/main");
  assert.equal(fresh.merged_sha, SHA_A, "ancestor keeps the result sha");
  const callsAfterFirst = up.gitCalls.length;
  await h.watchdog.reconcileHistory();
  assert.equal(
    up.gitCalls.length,
    callsAfterFirst,
    "coordinator_history_reconciled_at blocks a second sweep",
  );
});

test("§5.6 (r34.1) п.2/2b: tracker-closed tasks leave the pending set — no nudge (done and failed rows)", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c", "PLUG-1", "done");
  h.doneDelegation("thr_c", "PLUG-2", "failed");
  h.taskStatuses.set("PLUG-1", "done");
  h.taskStatuses.set("PLUG-2", "canceled");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
});

test("§5.6 (r34.1) п.3: a result already on origin/<target> — the pass marks merged-upstream and the watchdog sleeps", async () => {
  const repo = makeTempDir("up-");
  const up = fakeUpstream({ repo, ancestors: [SHA_A] });
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  const c = h.coordinator("thr_c");
  const row = h.doneDelegation("thr_c", "PLUG-1", "done", {
    projectId: "proj_bb",
    resultSha: SHA_A,
    commits: 2,
  });
  await h.warm();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged-upstream");
  assert.equal(fresh.merged_into, "origin/main");
  assert.equal(fresh.merged_sha, SHA_A);
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
});

test("§5.6 (r34.1) п.3: a squash-landed result (merge-tree equal) — merged_sha is the target tip", async () => {
  const repo = makeTempDir("up-");
  const up = fakeUpstream({ repo, targetTip: SHA_B, treeEqual: [SHA_A] });
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  h.coordinator("thr_c");
  const row = h.doneDelegation("thr_c", "PLUG-1", "done", {
    projectId: "proj_bb",
    resultSha: SHA_A,
    commits: 3,
  });
  await h.warm();
  const fresh = h.store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged-upstream");
  assert.equal(fresh.merged_sha, SHA_B, "squash records the target tip");
});

test("§5.6 (r34.1) п.14: a landing on a NON-target branch is not merged-upstream — the task stays pending", async () => {
  const repo = makeTempDir("up-");
  const up = fakeUpstream({ repo }); // nothing matches origin/main
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  const c = h.coordinator("thr_c");
  const row = h.doneDelegation("thr_c", "PLUG-1", "done", {
    projectId: "proj_bb",
    resultSha: SHA_A,
  });
  await h.warm();
  assert.equal(h.store.get(row.id)!.merge_status, null);
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1, "still pending — the nudge comes");
});

test("§5.6 (r34.1) п.4/4b: a coordinator quiet over 24h is never woken; tracker comments and automation pings are not activity", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers(); // back-scan → last_activity_at = T0
  assert.equal(
    h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at,
    T0,
  );
  h.eventLog.set("thr_c", [
    request(5, T0 + 3_600_000, "New comment on task PLUG-1: ping"),
    request(6, T0 + 3_700_000, "[bb automation check] heartbeat"),
    request(7, T0 + 3_800_000, "[orchestrator] Напоминание (1/3)"),
  ]);
  h.advance(25 * 3_600_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "the 24 h gate blocks the nudge");
  assert.equal(
    h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at,
    T0,
    "system events do not count as owner activity",
  );
});

test("§5.6 (r34.1) п.10: nudges and reconcile passes do not extend last_activity_at", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  const act0 = h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at;
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  assert.equal(
    h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at,
    act0,
    "the reminder itself is not activity",
  );
  await h.warm();
  assert.equal(
    h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at,
    act0,
    "the reconcile pass is not activity",
  );
});

test("§5.6 (r34.1) п.11: coordinatorWatchdogEnabled off→on restamps installed_at — the disabled window stays history", async () => {
  const timing = { coordinatorWatchdogEnabled: true };
  const h = makeHarness({ timing });
  const c = h.coordinator("thr_c");
  await h.watchdog.checkTimers();
  assert.equal(
    h.store.metaGet("coordinator_watchdog_installed_at"),
    String(T0),
  );
  timing.coordinatorWatchdogEnabled = false;
  h.advance(60_000);
  await h.watchdog.checkTimers();
  assert.equal(
    h.store.metaGet("coordinator_watchdog_enabled_last"),
    "false",
  );
  const row = h.doneDelegation("thr_c"); // finished while disabled
  h.db
    .prepare("UPDATE delegations SET finished_at = ? WHERE id = ?")
    .run(T0 + 30_000, row.id);
  timing.coordinatorWatchdogEnabled = true;
  h.advance(60_000);
  await h.watchdog.checkTimers(); // restamps installed_at = T0+120s
  assert.equal(
    h.store.metaGet("coordinator_watchdog_installed_at"),
    String(T0 + 120_000),
  );
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "the disabled window's row is history");
});

test("§5.6 (r34.1) п.12: no nudge before the tracker warmup; a failed first pass still opens the gate (stale-on-error)", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "unwarmed — no nudge");
  h.trackerDown.v = true;
  await h.warm(); // fails but completes the warmup flag
  h.trackerDown.v = false;
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1, "a failed first pass still opens the gate");
});

test("§5.6 (r34.1) п.12: a tracker error keeps the last known status (stale-on-error)", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  h.taskStatuses.set("PLUG-1", "done");
  await h.warm(); // caches "done"
  h.trackerDown.v = true;
  await h.watchdog.reconcileUpstream(); // fails — the cached status stays
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "cached done still closes the task");
});

test("§5.6 (r34.1) п.15: last_activity_at=0 — the back-scan finds the owner's turn and the schedule runs", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  h.eventLog.set("thr_c", [request(3, T0 - 3_600_000, "привет")]);
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  assert.equal(
    h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at,
    T0 - 3_600_000,
    "the back-scan restored the owner turn",
  );
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
});

test("§5.6 (r34.1) п.5: finished_at lifecycle — terminal stamps it, revive clears, re-terminal stamps again", () => {
  const h = makeHarness();
  const row = h.doneDelegation("thr_c");
  const first = h.store.get(row.id)!.finished_at;
  assert.ok(first != null && first > 0, "done stamps finished_at");
  h.store.revive(row.id);
  assert.equal(
    h.store.get(row.id)!.finished_at,
    null,
    "revive to running clears it",
  );
  h.store.setStatus(row.id, "failed");
  const second = h.store.get(row.id)!.finished_at;
  assert.ok(second != null && second >= first!, "re-terminal stamps again");
});

test("§5.6 (r34.1/r34): work graph on — only intervention queue states wake the coordinator", async () => {
  const h = makeHarness({ workGraphMode: "strict" });
  const c = h.coordinator("thr_c");
  const enqueue = (key: string, status: string) =>
    h.db
      .prepare(
        `INSERT INTO task_queue (
          task_key, project_id, coordinator_thread_id, route, level,
          node, status, entered_at, created_at, updated_at
        ) VALUES (?, 'proj_bb', 'thr_c', 'feature', 'complex', 'code', ?, 1, 1, 1)`,
      )
      .run(key, status);
  // A queued graph row is the run-queue's business — the watchdog sleeps.
  enqueue("PLUG-5", "queued");
  // A blocked graph row is the intervention state — it wakes.
  enqueue("PLUG-6", "blocked");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1);
  const text = h.sends[0]!.input[0]!.text!;
  assert.match(text, /PLUG-6/);
  assert.doesNotMatch(text, /PLUG-5/);
});

test("§5.6 (r34.24, PLUG-447) test 17: workGraphMode=shadow wakes coordinator on completed delegation despite task in task_queue", async () => {
  const h = makeHarness({ workGraphMode: "shadow" });
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c", "PLUG-447");

  // Task is in task_queue (e.g. adopted in shadow mode)
  h.db
    .prepare(
      `INSERT INTO task_queue (
        task_key, project_id, coordinator_thread_id, route, level,
        node, status, entered_at, created_at, updated_at
      ) VALUES ('PLUG-447', 'proj_bb', 'thr_c', 'feature', 'complex', 'code', 'running', 1, 1, 1)`,
    )
    .run();

  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();

  assert.equal(h.sends.length, 1, "coordinator is nudged in shadow mode on completed delegation");
  assert.match(h.sends[0]!.input[0]!.text!, /PLUG-447/);
});

test("§5.6 (r34.24, PLUG-447) test 18: project-level strict vs shadow: only strict tasks are excluded from coordinator watchdog", async () => {
  const h = makeHarness({
    // `null` → strict models the global `workGraph=strict` fallback of
    // `resolveWorkGraphMode(null, …)`: a queue row without project_id must
    // still not be treated as strict (§5.6 п. 1, «Неопределённый проект»).
    workGraphMode: (pid?: string | null) =>
      pid === "project-a" || pid == null ? "strict" : "shadow",
  });
  const c = h.coordinator("thr_c");

  // PLUG-1 is in strict project: done delegation + running in task_queue -> excluded from watchdog
  h.doneDelegation("thr_c", "PLUG-1", "done", { projectId: "project-a" });
  h.db
    .prepare(
      `INSERT INTO task_queue (
        task_key, project_id, coordinator_thread_id, route, level,
        node, status, entered_at, created_at, updated_at
      ) VALUES ('PLUG-1', 'project-a', 'thr_c', 'feature', 'complex', 'code', 'running', 1, 1, 1)`,
    )
    .run();

  // PLUG-2 is in shadow project: done delegation + running in task_queue -> NOT excluded from watchdog
  h.doneDelegation("thr_c", "PLUG-2", "done", { projectId: "project-b" });
  h.db
    .prepare(
      `INSERT INTO task_queue (
        task_key, project_id, coordinator_thread_id, route, level,
        node, status, entered_at, created_at, updated_at
      ) VALUES ('PLUG-2', 'project-b', 'thr_c', 'feature', 'complex', 'code', 'running', 1, 1, 1)`,
    )
    .run();

  // PLUG-3: queue row without a project (empty project_id; the column is
  // NOT NULL — same as IS NULL for §5.6), delegation in the strict
  // project) -> never strict, no project borrowed from the delegation.
  h.doneDelegation("thr_c", "PLUG-3", "done", { projectId: "project-a" });
  h.db
    .prepare(
      `INSERT INTO task_queue (
        task_key, project_id, coordinator_thread_id, route, level,
        node, status, entered_at, created_at, updated_at
      ) VALUES ('PLUG-3', '', 'thr_c', 'feature', 'complex', 'code', 'running', 1, 1, 1)`,
    )
    .run();

  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();

  assert.equal(h.sends.length, 1);
  const text = h.sends[0]!.input[0]!.text!;
  assert.match(text, /PLUG-2/, "shadow task wakes coordinator");
  assert.match(text, /PLUG-3/, "queue row without project_id is not strict");
  assert.doesNotMatch(text, /PLUG-1/, "strict task is driven by run-queue and does not wake coordinator");
});

test("§5.6 (r34.1): an owner message after escalation revives the coordinator", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c", { parentThreadId: null });
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  for (const wait of [1, 2, 4]) {
    h.advance(wait * NUDGE_MIN * 60_000 + 1);
    await h.watchdog.checkTimers();
    await h.watchdog.onThreadActive(c);
    c.status = "idle";
    await h.watchdog.onThreadIdle(c);
  }
  h.advance(4 * NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  const wEsc = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.ok(wEsc.escalated_at != null, "coordinator is escalated");
  assert.equal(wEsc.nudge_count, 3);

  // In quiet idle, subsequent passes send nothing while escalated
  h.advance(10_000);
  await h.watchdog.checkTimers();

  // Now the owner responds to the thread
  const ownerTurnAt = wEsc.escalated_at + 1000;
  h.eventLog.set("thr_c", [
    request(20, ownerTurnAt, "понял, сейчас займусь задачами"),
  ]);
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();

  const wRevived = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(
    wRevived.escalated_at,
    null,
    "escalation cleared by owner message",
  );
  assert.equal(wRevived.nudge_count, 0, "nudge schedule reset");
  assert.ok(
    wRevived.last_activity_at > wEsc.escalated_at,
    "activity refreshed",
  );
});

test("§5.6 (r34.1): an owner message after 24h inactivity un-gates the thread", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");
  h.doneDelegation("thr_c");
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers(); // back-scan initializes last_activity_at = T0
  assert.equal(
    h.store.coordinatorWatchdogGet("thr_c")!.last_activity_at,
    T0,
  );

  // Fast forward past 24 hours
  h.advance(25 * 3_600_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0, "24h inactivity gate blocks nudges");

  // Owner sends a fresh turn
  const ownerTurnAt = T0 + 25 * 3_600_000 + 1000;
  h.eventLog.set("thr_c", [
    request(30, ownerTurnAt, "продолжаем работу над проектом"),
  ]);
  c.status = "idle";
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();

  const wFresh = h.store.coordinatorWatchdogGet("thr_c")!;
  assert.equal(
    wFresh.last_activity_at,
    ownerTurnAt,
    "activity refreshed to fresh owner turn",
  );

  // Advance 5 minutes after fresh turn: nudge should now fire
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 1, "nudge fires after un-gating");
});

test("EXT-TASKS-RPC (R7) watchdog without an injected client uses bounded CLI", async () => {
  const h = makeHarness({ useCliTracker: true });
  h.coordinator("thr_c");
  h.doneDelegation("thr_c", "PLUG-1");
  await h.warm();
  const calls = h.cliCalls.filter(([area, method]) => area === "tasks" && method === "show");
  assert.deepEqual(calls, [
    Object.assign(["tasks", "show", "PLUG-1", "--json"], { opts: { timeoutMs: 10_000 } }),
  ]);
});

test("EXT-TASKS-RPC (R7) watchdog compatibility client skips invalid keys", async () => {
  const h = makeHarness({ useCliTracker: true });
  h.coordinator("thr_c");
  h.store.coordinatorPendingDelegations = () => INVALID_TASK_KEYS.map((task_key, id) => ({
    id, task_key, status: "failed", coordinator_thread_id: "thr_c",
  } as ReturnType<typeof h.store.coordinatorPendingDelegations>[number]));
  assert.equal((await h.warm()).trackerChecked, INVALID_TASK_KEYS.length);
  assert.equal(h.cliCalls.filter(([area, method]) => area === "tasks" && method === "show").length, 0);
});

test("EXT-TASKS-RPC (R7) PLUG-453 test 21: watchdog.reconcile-upstream-storm — дедупликация, TTL терминальных и backoff в reconcileUpstreamPass", async () => {
  const h = makeHarness();
  h.coordinator("thr_c");

  // 1. Дедупликация seenTaskKeys: мокаем coordinatorPendingDelegations, чтобы проход
  // реально видел несколько строк с одинаковым task_key (в БД coordinatorPendingSelect
  // фильтрует d.id = MAX(id), но несколько координаторов или разные строки с одним ключом
  // должны дедуплицироваться по seenTaskKeys в рамках одного такта reconcileUpstreamPass).
  h.doneDelegation("thr_c", "PLUG-901", "failed");
  h.taskStatuses.set("PLUG-901", "in_progress");

  h.store.coordinatorPendingDelegations = (threadId: string, installedAt = 0) => {
    return [
      { id: 101, task_key: "PLUG-901", status: "failed", coordinator_thread_id: threadId } as any,
      { id: 102, task_key: "PLUG-901", status: "failed", coordinator_thread_id: threadId } as any,
      { id: 103, task_key: "PLUG-901", status: "failed", coordinator_thread_id: threadId } as any,
      { id: 104, task_key: "PLUG-909", status: "failed", coordinator_thread_id: threadId } as any,
      { id: 105, task_key: "PLUG-910", status: "failed", coordinator_thread_id: threadId } as any,
    ];
  };

  const passRes = await h.watchdog.reconcileUpstream();
  assert.equal(passRes.trackerChecked, 5);
  assert.deepEqual(h.trackerCalls, [["PLUG-901", "PLUG-909", "PLUG-910"]]);
  const dedupCalls = h.trackerCalls.flat().filter((key) => key === "PLUG-901");
  assert.equal(
    dedupCalls.length,
    1,
    "seenTaskKeys deduplication: exactly 1 tracker query per pass across all matching delegations",
  );

  // 2. TTL только для терминальных статусов (done/canceled) vs перечитывание нетерминальных
  const h2 = makeHarness();
  h2.coordinator("thr_c");
  h2.doneDelegation("thr_c", "PLUG-902", "done");
  h2.doneDelegation("thr_c", "PLUG-903", "failed");
  h2.doneDelegation("thr_c", "PLUG-907", "failed");
  h2.taskStatuses.set("PLUG-902", "done");
  h2.taskStatuses.set("PLUG-903", "in_progress");
  h2.taskStatuses.set("PLUG-907", "canceled");
  h2.doneDelegation("thr_c", "PLUG-908", "failed");
  h2.trackerOutcomes.set("PLUG-908", { kind: "missing" });

  // Первый проход: опрашиваются все три ключа
  await h2.watchdog.reconcileUpstream();
  const termCalls1 = h2.trackerCalls.flat().filter((key) => key === "PLUG-902").length;
  const activeCalls1 = h2.trackerCalls.flat().filter((key) => key === "PLUG-903").length;
  const canceledCalls1 = h2.trackerCalls.flat().filter((key) => key === "PLUG-907").length;
  assert.equal(termCalls1, 1);
  assert.equal(activeCalls1, 1);
  assert.equal(canceledCalls1, 1);

  // Второй проход через 60 с (моложе TTL 10 мин):
  // PLUG-902/PLUG-907 (done/canceled, терминальные) пропускаются;
  // PLUG-903 (in_progress, нетерминальный) перечитывается на каждом проходе!
  h2.advance(60_000);
  await h2.watchdog.reconcileUpstream();
  const termCalls2 = h2.trackerCalls.flat().filter((key) => key === "PLUG-902").length;
  const activeCalls2 = h2.trackerCalls.flat().filter((key) => key === "PLUG-903").length;
  const canceledCalls2 = h2.trackerCalls.flat().filter((key) => key === "PLUG-907").length;
  assert.equal(termCalls2, 1, "terminal done status is skipped via TTL");
  assert.equal(
    activeCalls2,
    2,
    "non-terminal status (in_progress) is re-queried on every pass",
  );
  assert.equal(canceledCalls2, 1, "terminal canceled status is skipped via TTL");
  assert.deepEqual(h2.trackerCalls[1]?.sort(), ["PLUG-903", "PLUG-908"]);

  // 3. Тест backoff при ошибке: ошибка опроса создает { status: null, error: true, at }
  // и свежая error-запись блокирует повторный опрос на следующем 60-секундном такте
  const h3 = makeHarness();
  h3.coordinator("thr_c");
  h3.doneDelegation("thr_c", "PLUG-904", "failed");
  h3.taskStatuses.set("PLUG-904", "in_progress");
  h3.trackerDown.v = true;

  // Такт 1: опрос падает с ошибкой, создаётся запись с error: true
  await h3.watchdog.reconcileUpstream();
  const errCalls1 = h3.trackerCalls.flat().filter((key) => key === "PLUG-904").length;
  assert.equal(errCalls1, 1, "first poll fails with error");

  // Такт 2: через 60 секунд свежая error-запись пропускает опрос (backoff активен)
  h3.advance(60_000);
  await h3.watchdog.reconcileUpstream();
  const errCalls2 = h3.trackerCalls.flat().filter((key) => key === "PLUG-904").length;
  assert.equal(
    errCalls2,
    1,
    "backoff: fresh error record skips poll on next 60s pass",
  );

  // Такт 3: после истечения TTL (10 мин) повторный опрос разрешён
  h3.advance(10 * 60_000 + 1000);
  await h3.watchdog.reconcileUpstream();
  const errCalls3 = h3.trackerCalls.flat().filter((key) => key === "PLUG-904").length;
  assert.equal(
    errCalls3,
    2,
    "backoff expires after TTL: tracker poll is retried",
  );

  // 4. Stale-on-error: предшествующий терминальный статус сохраняется при ошибке
  const h4 = makeHarness();
  const c4 = h4.coordinator("thr_c");
  h4.doneDelegation("thr_c", "PLUG-905", "done");
  h4.taskStatuses.set("PLUG-905", "done");

  // Шаг 1: успешный опрос кэширует терминальный "done"
  await h4.warm();

  // Шаг 2: время уходит за TTL (11 минут), следующий опрос ломается
  h4.advance(11 * 60_000);
  h4.trackerDown.v = true;
  await h4.watchdog.reconcileUpstream(); // падает с ошибкой

  // Проверяем: статус "done" сохранён в кэше (stale-on-error), координатор не получает лишних напоминаний
  await h4.watchdog.onThreadIdle(c4);
  await h4.watchdog.checkTimers();
  h4.advance(NUDGE_MIN * 60_000 + 1);
  await h4.watchdog.checkTimers();
  assert.equal(
    h4.sends.length,
    0,
    "stale-on-error: cached done still closes task despite failed refresh",
  );
});

test("EXT-TASKS-RPC (R7) PLUG-453 test 22: backoff пропускает только опрос трекера, git-проверка merged-upstream продолжается", async () => {
  const repo = makeTempDir("up-");
  // Ни ancestor, ни tree-equal: строка остаётся невлитой и потому должна
  // снова попасть в git-проверку на следующем такте.
  const up = fakeUpstream({ repo });
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  h.coordinator("thr_c");
  h.doneDelegation("thr_c", "PLUG-906", "done", {
    projectId: "proj_bb",
    resultSha: SHA_A,
    commits: 1,
  });
  h.taskStatuses.set("PLUG-906", "in_progress");
  h.trackerDown.v = true;

  await h.watchdog.reconcileUpstream();
  const trackerCallsAfterFirst = h.trackerCalls.flat().filter((key) => key === "PLUG-906").length;
  const gitCallsAfterFirst = up.gitCalls.length;
  assert.equal(trackerCallsAfterFirst, 1, "first pass polls the tracker and fails into backoff");
  assert.ok(gitCallsAfterFirst > 0, "first pass still reaches the git upstream check");

  h.advance(60_000);
  await h.watchdog.reconcileUpstream();
  const trackerCallsAfterSecond = h.trackerCalls.flat().filter((key) => key === "PLUG-906").length;
  assert.equal(
    trackerCallsAfterSecond,
    trackerCallsAfterFirst,
    "backoff skips only the tracker poll inside TTL",
  );
  assert.ok(
    up.gitCalls.length > gitCallsAfterFirst,
    "backoff must not block the merged-upstream git check of the same row",
  );
});

test("EXT-TASKS-RPC (R7) deferred retries without backoff and preserves a stale terminal status", async () => {
  const h = makeHarness();
  const coordinator = h.coordinator("thr_c");
  h.doneDelegation("thr_c", "PLUG-17");
  h.taskStatuses.set("PLUG-17", "done");
  await h.warm();
  h.doneDelegation("thr_c", "PLUG-18", "failed");
  const deferred: TrackerLookup = { kind: "deferred", reason: "outage" };
  h.trackerOutcomes.set("PLUG-17", deferred);
  h.trackerOutcomes.set("PLUG-18", deferred);
  h.advance(600_000);
  await h.warm();
  assert.deepEqual(h.trackerCalls.at(-1)?.sort(), ["PLUG-17", "PLUG-18"]);
  h.advance(60_000);
  await h.warm();
  assert.deepEqual(h.trackerCalls.at(-1), ["PLUG-18"]);
  h.trackerOutcomes.set("PLUG-18", { kind: "found", status: "done" });
  await h.warm();
  await h.watchdog.onThreadIdle(coordinator);
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
});

test("EXT-TASKS-RPC (R7) error or deferral does not prevent merged-upstream", async () => {
  for (const outcome of [
    { kind: "error", reason: "rpc" },
    { kind: "deferred", reason: "outage" },
  ] satisfies TrackerLookup[]) {
    const upstream = fakeUpstream({ repo: makeTempDir("up-"), ancestors: [SHA_A] });
    const h = makeHarness({ upstream: upstream.dep });
    h.bbProjects.push(upstream.projectItem);
    h.coordinator("thr_c");
    const row = h.doneDelegation("thr_c", "PLUG-19", "done", {
      projectId: "proj_bb", resultSha: SHA_A,
    });
    h.trackerOutcomes.set("PLUG-19", outcome);
    assert.deepEqual(await h.warm(), { trackerChecked: 1, upstreamMarked: 1 });
    assert.equal(h.store.get(row.id)?.merge_status, "merged-upstream");
  }
});

test("PLUG-608 (§50.6 п.7): the upstream pass never marks a round refused for a missing base", async () => {
  // The refused tip IS on origin/main — that is how the defect showed up.
  const up = fakeUpstream({ repo: makeTempDir("up-"), ancestors: [SHA_A] });
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  const c = h.coordinator("thr_c");
  const landed = h.doneDelegation("thr_c", "PLUG-1", "done", { projectId: "proj_bb", resultSha: SHA_A });
  const refused = h.doneDelegation("thr_c", "PLUG-2", "failed", { projectId: "proj_bb" });
  h.db.prepare("UPDATE delegations SET result_sha = NULL, result_commits = NULL WHERE id = ?").run(refused.id);
  h.store.addSetupError(refused.id, "result-base-missing", `base ${"b".repeat(40)}, tip ${SHA_A}`);
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  await h.warm();
  assert.equal(h.store.get(landed.id)!.merge_status, "merged-upstream");
  assert.equal(h.store.get(refused.id)!.merge_status, null);
});

// ── §53 (r34.81, PLUG-631): reviews and no-code steps stay supervised ──

const C1 = "thr_demo_c1";
const C2 = "thr_demo_c2";
const DAY_MS = 24 * 3_600_000;
type Harness53 = ReturnType<typeof makeHarness>;

/** One settled (or live) round; `noCode` rows model reviews and
 * `--no-code` steps alike — the dispatcher writes both the same way. */
function round53(
  h: Harness53,
  coordinator: string,
  taskKey: string,
  opts: {
    noCode?: boolean;
    status?: "running" | "done" | "failed" | "stalled" | "quota" | "cancelled";
    merge?: string;
    mergedAt?: number;
    finishedAt?: number;
    sha?: string;
    projectId?: string;
  } = {},
) {
  const row = h.store.insert({
    taskKey,
    projectId: opts.projectId,
    coordinatorThreadId: coordinator,
    level: opts.noCode ? "review" : "simple",
    route: "r",
    preset: "p",
    provider: "acp",
    noCode: opts.noCode,
  });
  h.store.setStatus(row.id, opts.status ?? "done");
  if (opts.sha) {
    h.store.setRoundResult(row.id, {
      envId: null, branch: "bb/result", sha: opts.sha, commits: 1, dirty: false,
    });
  }
  if (opts.merge) {
    h.db
      .prepare("UPDATE delegations SET merge_status = ?, merged_at = ? WHERE id = ?")
      .run(opts.merge, opts.mergedAt ?? null, row.id);
  }
  if (opts.finishedAt !== undefined) {
    h.db.prepare("UPDATE delegations SET finished_at = ? WHERE id = ?").run(opts.finishedAt, row.id);
  }
  return h.store.get(row.id)!;
}

function release53(h: Harness53, taskKey: string, status: string, terminalAt: number | null) {
  h.db
    .prepare(
      `INSERT INTO releases (
        task_key, project_id, coordinator_thread_id, repo_path, branch,
        target_action, target_branch, status, pr_error_count,
        terminal_at, created_at, updated_at
      ) VALUES (?, 'proj_bb', ?, '/r', 'b', 'push', 'main', ?, 0, ?, 1, 1)`,
    )
    .run(taskKey, C1, status, terminalAt);
}

/** Minutes (from now) at which a message left, the 60 s fact check running
 * alongside; the coordinator stays silent — each woken turn just ends. */
async function quietMinutes(
  h: Harness53,
  minutes: number,
  opts: { tracker?: boolean; onMinute?: (minute: number) => void } = {},
) {
  const sent: { minute: number; threadId: string; text: string }[] = [];
  for (let minute = 0; minute <= minutes; minute++) {
    opts.onMinute?.(minute);
    if (opts.tracker !== false) await h.watchdog.reconcileUpstream();
    for (const dto of h.threadDtos.values()) dto.status = "idle";
    const before = h.sends.length;
    await h.watchdog.checkTimers();
    for (const s of h.sends.slice(before)) {
      sent.push({ minute, threadId: s.threadId, text: s.input[0]!.text! });
    }
    h.advance(60_000);
  }
  return sent;
}

const pendingIds = (h: Harness53, coordinator = C1) =>
  h.store.coordinatorPendingDelegations(coordinator, 0).map((r) => r.id);
const openStepKeys = (h: Harness53, coordinator = C1, now = Date.now()) =>
  h.store.coordinatorOpenSteps(coordinator, { installedAt: 0, now }).map((r) => r.task_key);
const mark53 = (h: Harness53, taskKey: string, coordinator = C1, setAt = T0) =>
  h.store.setCoordinatorWait(taskKey, {
    reason: "ждём ответа",
    set_at: setAt,
    delegation_id: h.store.newestDelegation(taskKey)!.id,
    coordinator_thread_id: coordinator,
  });

test("PLUG-631 §53.2 (N1–N3): a settled row without a result never hides the unmerged code", () => {
  for (const merge of [undefined, "conflict", "failed"]) {
    for (const status of ["done", "cancelled"] as const) {
      const h = makeHarness();
      const code = round53(h, C1, "DEMO-1", { merge });
      round53(h, C1, "DEMO-1", { noCode: true, status });
      assert.deepEqual(pendingIds(h), [code.id], `${merge} / ${status}`);
      assert.deepEqual(openStepKeys(h), [], "the code is pending, the step is not a second reason");
    }
  }
  // Two reviews in a row hide it no better.
  const two = makeHarness();
  const code = round53(two, C1, "DEMO-1");
  round53(two, C1, "DEMO-1", { noCode: true, status: "cancelled" });
  round53(two, C1, "DEMO-1", { noCode: true });
  assert.deepEqual(pendingIds(two), [code.id]);

  // A failed review is the pending row itself — one row per task.
  for (const status of ["failed", "stalled", "quota"] as const) {
    const h = makeHarness();
    round53(h, C1, "DEMO-1");
    const review = round53(h, C1, "DEMO-1", { noCode: true, status });
    assert.deepEqual(pendingIds(h), [review.id], status);
  }

  const merged = makeHarness();
  round53(merged, C1, "DEMO-1", { merge: "merged", mergedAt: Date.now() });
  round53(merged, C1, "DEMO-1", { noCode: true });
  assert.deepEqual(pendingIds(merged), []);

  const live = makeHarness();
  round53(live, C1, "DEMO-1");
  round53(live, C1, "DEMO-1", { noCode: true, status: "running" });
  assert.deepEqual(pendingIds(live), [], "the review is still running");

  // A cancelled RESULT row becomes the newest result itself.
  const dropped = makeHarness();
  round53(dropped, C1, "DEMO-1");
  round53(dropped, C1, "DEMO-1", { status: "cancelled" });
  assert.deepEqual(pendingIds(dropped), []);
  round53(dropped, C1, "DEMO-1", { noCode: true });
  assert.deepEqual(pendingIds(dropped), []);

  // `--no-code` WITH commits is a result row.
  const surprise = makeHarness();
  const withCommits = round53(surprise, C1, "DEMO-1", { noCode: true, sha: SHA_A });
  round53(surprise, C1, "DEMO-1", { noCode: true });
  assert.deepEqual(pendingIds(surprise), [withCommits.id]);
});

test("PLUG-631 §53.1 п.3: without a usable epoch, or before it, the old rule stands", () => {
  const h = makeHarness();
  assert.equal(h.store.stepGuardSince(), T0, "the watchdog's own clock");
  round53(h, C1, "DEMO-1");
  round53(h, C1, "DEMO-1", { noCode: true, finishedAt: T0 - 1 });
  round53(h, C1, "DEMO-2", { noCode: true, finishedAt: T0 - 1 });
  assert.deepEqual(pendingIds(h), [], "the review ended before the epoch");
  assert.deepEqual(openStepKeys(h, C1, T0), []);

  const fresh = makeHarness();
  const code = round53(fresh, C1, "DEMO-1");
  round53(fresh, C1, "DEMO-1", { noCode: true });
  round53(fresh, C1, "DEMO-2", { noCode: true });
  const alone = round53(fresh, C1, "DEMO-3");
  assert.deepEqual(pendingIds(fresh).sort(), [code.id, alone.id].sort());
  for (const value of ["1.5", "", "abc", "1e400", "0; DROP TABLE releases"]) {
    fresh.store.metaSet("step_guard_since", value);
    assert.deepEqual(pendingIds(fresh), [alone.id], `epoch ${JSON.stringify(value)}`);
    assert.deepEqual(openStepKeys(fresh), []);
  }
  fresh.db.prepare("DELETE FROM plugin_meta WHERE key = 'step_guard_since'").run();
  assert.deepEqual(pendingIds(fresh), [alone.id]);
  assert.deepEqual(openStepKeys(fresh), []);
});

test("PLUG-631 §53.1 п.3: the epoch is written once, whatever the watchdog setting", () => {
  const h = makeHarness({ timing: { coordinatorWatchdogEnabled: false } });
  assert.equal(h.store.metaGet("step_guard_since"), String(T0));
  createWatchdog({ ...h.deps, now: () => T0 + DAY_MS });
  assert.equal(h.store.metaGet("step_guard_since"), String(T0), "a restart keeps it");
});

test("PLUG-631 §53.2 пп.5–6: one `?`, and both MAX(id) read the task index", () => {
  const h = makeHarness();
  const sql = (h.store as unknown as {
    coordinatorPendingCondition(alias?: string): string;
  }).coordinatorPendingCondition("d");
  assert.equal(sql.split("?").length - 1, 1);
  const plan = (h.db
    .prepare(`EXPLAIN QUERY PLAN SELECT d.id FROM delegations d WHERE d.task_key = 'DEMO-1' AND ${sql}`)
    .all(0) as { detail: string }[]).map((r) => r.detail);
  const reads = plan.filter((d) => /delegations|\br\b|\bd\b|newest/.test(d) && /^(SCAN|SEARCH)/.test(d));
  assert.ok(reads.length >= 4, plan.join("\n"));
  assert.deepEqual(reads.filter((d) => /^SCAN/.test(d)), [], plan.join("\n"));
  assert.ok(reads.filter((d) => /delegations_task_id_idx/.test(d)).length >= 3, plan.join("\n"));
});

test("PLUG-631 §53.2 (N1): a silent coordinator with code under a finished review is reminded at 5, 15, 35", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1");
  round53(h, C1, "DEMO-1", { noCode: true });
  const sent = await quietMinutes(h, 60);
  assert.deepEqual(sent.map((s) => s.minute), [5, 15, 35]);
  assert.equal(sent[0]!.text.match(/DEMO-1/g)!.length, 1, "listed once");
  assert.match(sent[0]!.text, /bb orchestrator wait <KEY> --reason <что ждёшь>/);
  assert.equal(h.cliCalls.filter((a) => a[0] === "push-notifications").length, 1, "then the escalation");
});

test("PLUG-631 §53.2 (N4): code under a review found upstream takes the task out of both lists", async () => {
  const up = fakeUpstream({ repo: makeTempDir("up-"), ancestors: [SHA_A] });
  const h = makeHarness({ upstream: up.dep });
  h.bbProjects.push(up.projectItem);
  h.coordinator(C1);
  const code = round53(h, C1, "DEMO-1", { sha: SHA_A, projectId: "proj_bb" });
  round53(h, C1, "DEMO-1", { noCode: true, projectId: "proj_bb" });
  await h.warm();
  assert.equal(h.store.get(code.id)!.merge_status, "merged-upstream");
  assert.deepEqual(pendingIds(h), []);
  assert.deepEqual(openStepKeys(h), [], "the review does not turn into a finished step");
  assert.deepEqual(await quietMinutes(h, 40), []);
});

test("PLUG-631 §53.3 (N6, N7): a finished step is supervised only while the tracker confirms the task open", async () => {
  for (const status of ["in_progress", "in_review"]) {
    const h = makeHarness();
    h.coordinator(C1);
    round53(h, C1, "DEMO-1", { noCode: true });
    h.taskStatuses.set("DEMO-1", status);
    const sent = await quietMinutes(h, 60);
    assert.deepEqual(sent.map((s) => s.minute), [5, 15, 35], status);
    assert.equal(h.cliCalls.filter((a) => a[0] === "push-notifications").length, 1);
  }
  for (const outcome of [
    { kind: "found", status: "todo" },
    { kind: "found", status: "backlog" },
    { kind: "found", status: "done" },
    { kind: "found", status: "canceled" },
    { kind: "missing" },
  ] satisfies TrackerLookup[]) {
    const h = makeHarness();
    h.coordinator(C1);
    round53(h, C1, "DEMO-1", { noCode: true });
    h.trackerOutcomes.set("DEMO-1", outcome);
    assert.deepEqual(await quietMinutes(h, 40), [], JSON.stringify(outcome));
  }
});

test("PLUG-631 §53.3 п.4 (N8): a tracker outage neither reminds nor restarts the count", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  // Down for minutes 10–14: the error stays cached for 10 minutes, so the
  // first good read is the one at minute 20 — not at the recovery.
  const sent = await quietMinutes(h, 36, {
    onMinute: (m) => { h.trackerDown.v = m >= 10 && m < 15; },
  });
  assert.deepEqual(sent.map((s) => s.minute), [5, 20, 35], "15 is late, 35 is on time");
  assert.match(sent[1]!.text, /\(2\/3\)/, "the count went on");
});

test("PLUG-631 §53.3 п.4: a confirmed parked task does restart the count", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  const sent = await quietMinutes(h, 20, {
    onMinute: (m) => { h.taskStatuses.set("DEMO-1", m >= 8 && m < 10 ? "todo" : "in_progress"); },
  });
  assert.deepEqual(sent.map((s) => s.minute), [5, 15]);
  assert.match(sent[1]!.text, /\(1\/3\)/, "10 + 5: a new first reminder");
});

test("PLUG-631 §53.3 п.1 (N9, N10): what came after the step ends its supervision, what came before does not", () => {
  const at = Date.now();
  const cases: [string, (h: Harness53) => void, boolean][] = [
    ["nothing after", () => {}, true],
    ["released before", (h) => release53(h, "DEMO-1", "published", at - 1), true],
    ["released after", (h) => release53(h, "DEMO-1", "published", at), false],
    ["being audited", (h) => release53(h, "DEMO-1", "auditing", null), false],
    ["being published", (h) => release53(h, "DEMO-1", "publishing", null), false],
    ["failed release", (h) => release53(h, "DEMO-1", "failed", at + 5), true],
  ];
  for (const [name, setup, open] of cases) {
    const h = makeHarness();
    round53(h, C1, "DEMO-1", { noCode: true, finishedAt: at });
    setup(h);
    assert.deepEqual(openStepKeys(h, C1, at), open ? ["DEMO-1"] : [], name);
  }
  for (const merge of ["merged", "merged-upstream"]) {
    for (const [mergedAt, open] of [[at - 1, true], [at, false], [at + 1, false]] as const) {
      const h = makeHarness();
      round53(h, C1, "DEMO-1", { merge, mergedAt });
      round53(h, C1, "DEMO-1", { noCode: true, finishedAt: at });
      assert.deepEqual(openStepKeys(h, C1, at), open ? ["DEMO-1"] : [], `${merge} ${mergedAt - at}`);
    }
  }
  const next = makeHarness();
  round53(next, C1, "DEMO-1", { noCode: true });
  round53(next, C1, "DEMO-1", { status: "running" });
  assert.deepEqual(openStepKeys(next), [], "a newer round");

  const old = makeHarness();
  round53(old, C1, "DEMO-1", { noCode: true, finishedAt: at });
  assert.deepEqual(openStepKeys(old, C1, at + 7 * DAY_MS), ["DEMO-1"]);
  assert.deepEqual(openStepKeys(old, C1, at + 7 * DAY_MS + 1), [], "older than 7 days");
  assert.deepEqual(
    old.store.coordinatorOpenSteps(C1, { installedAt: at + 1, now: at }), [], "before the watchdog's epoch",
  );
});

test("PLUG-631 §53.3 п.1: code and review of different coordinators — only the code's one is reminded", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  h.coordinator(C2);
  round53(h, C1, "DEMO-1");
  round53(h, C2, "DEMO-1", { noCode: true });
  const sent = await quietMinutes(h, 16);
  assert.deepEqual(sent.map((s) => [s.minute, s.threadId]), [[5, C1], [15, C1]]);
});

test("PLUG-631 §53.3 п.3: finished steps are read after ALL unmerged code; the 5 s tick reads nothing", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  h.coordinator(C2);
  round53(h, C1, "DEMO-1", { noCode: true });
  round53(h, C2, "DEMO-2");
  assert.equal((await h.warm()).trackerChecked, 2);
  assert.deepEqual(h.trackerCalls, [["DEMO-2", "DEMO-1"]]);
  const cli = h.cliCalls.length;
  await h.watchdog.checkTimers();
  h.advance(5 * 60_000);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 2);
  assert.equal(h.trackerCalls.length, 1);
  assert.equal(h.cliCalls.length, cli);
});

test("PLUG-631 §53.3 п.6 (N27): old rows and finished steps wake nobody and are nobody's orphan work", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  for (let i = 0; i < 150; i++) {
    round53(h, C1, `DEMO-${i}`, { finishedAt: T0 - 1000 });
    round53(h, C1, `DEMO-${i}`, { noCode: true, finishedAt: T0 - 500 });
  }
  h.db.prepare("UPDATE delegations SET result_notified_at = 1").run();
  assert.deepEqual(await quietMinutes(h, 40), []);
  assert.equal(h.cliCalls.filter((a) => a[0] === "push-notifications").length, 0);
  assert.deepEqual(h.store.undetachedCoordinatorIdsWithWork(), []);

  const step = round53(h, C1, "DEMO-999", { noCode: true });
  h.store.setResultNotified(step.id, "plugin");
  assert.deepEqual(openStepKeys(h), ["DEMO-999"]);
  assert.deepEqual(h.store.undetachedCoordinatorIdsWithWork(), [], "a finished step is not work");
  assert.deepEqual(h.store.orphanWorkRows(C1), []);
  assert.deepEqual(h.store.coordinatorPendingTasks(C1, 0), [], "the keepalive reads this list");
});

test("PLUG-631 §53.3 п.4: a graph-driven task's step is the graph's business", async () => {
  const h = makeHarness({ workGraphMode: "strict" });
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  h.db
    .prepare(
      `INSERT INTO task_queue (
        task_key, project_id, coordinator_thread_id, route, level,
        node, status, entered_at, created_at, updated_at
      ) VALUES ('DEMO-1', 'proj_bb', ?, 'feature', 'complex', 'code', 'running', 1, 1, 1)`,
    )
    .run(C1);
  assert.deepEqual(await quietMinutes(h, 20), []);
});

test("PLUG-631 §53.4 (N11): a mark silences the whole task and only it; a restart keeps it", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  round53(h, C1, "DEMO-2");
  round53(h, C1, "DEMO-2", { noCode: true });
  round53(h, C1, "DEMO-3", { noCode: true });
  mark53(h, "DEMO-1");
  mark53(h, "DEMO-2");
  const [first] = await quietMinutes(h, 6);
  assert.match(first!.text, /DEMO-3/);
  assert.doesNotMatch(first!.text, /DEMO-[12]/);
  mark53(h, "DEMO-3");
  h.watchdog = createWatchdog(h.deps);
  assert.deepEqual(await quietMinutes(h, 60), []);
  assert.equal(h.cliCalls.filter((a) => a[0] === "push-notifications").length, 0);

  // Lifted — the count starts anew.
  assert.equal(h.store.clearCoordinatorWait("demo-3"), true);
  assert.equal(h.store.clearCoordinatorWait("DEMO-3"), false);
  const again = await quietMinutes(h, 5);
  assert.deepEqual(again.map((s) => s.minute), [5]);
  assert.match(again[0]!.text, /\(1\/3\).*DEMO-3/);
});

test("PLUG-631 §53.4 п.2: `taskQueueWatchKeys` are not silenced by a mark", async () => {
  const h = makeHarness({ workGraphMode: "strict" });
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  mark53(h, "DEMO-1");
  h.db
    .prepare(
      `INSERT INTO task_queue (
        task_key, project_id, coordinator_thread_id, route, level,
        node, status, entered_at, created_at, updated_at
      ) VALUES ('DEMO-1', 'proj_bb', ?, 'feature', 'complex', 'code', 'blocked', 1, 1, 1)`,
    )
    .run(C1);
  assert.deepEqual((await quietMinutes(h, 6)).map((s) => s.minute), [5]);
});

test("PLUG-631 §53.4 п.3 (N12, N5): a new round and a handover void the mark; the successor sets its own", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  h.coordinator(C2);
  round53(h, C1, "DEMO-1");
  const review = round53(h, C1, "DEMO-1", { noCode: true });
  h.store.setResultNotified(review.id, "plugin");
  mark53(h, "DEMO-1");
  assert.equal(h.store.coordinatorWait("DEMO-1", 0)?.reason, "ждём ответа");
  assert.equal(h.store.taskWaitCoordinator("DEMO-1", 0), C1);

  h.store.rebindCoordinator(C1, C2);
  assert.equal(h.store.get(review.id)!.coordinator_thread_id, C1, "a delivered review stays");
  assert.equal(h.store.taskWaitCoordinator("DEMO-1", 0), C2, "the code moved");
  assert.equal(h.store.coordinatorWait("DEMO-1", 0), null);
  assert.deepEqual((await quietMinutes(h, 6)).map((s) => s.threadId), [C2]);
  mark53(h, "DEMO-1", C2);
  assert.ok(h.store.coordinatorWait("DEMO-1", 0));
  assert.deepEqual(await quietMinutes(h, 30), []);

  round53(h, C2, "DEMO-1", { noCode: true });
  assert.equal(h.store.coordinatorWait("DEMO-1", 0), null, "a newer round");
  assert.equal(h.store.taskWaitCoordinator("DEMO-9", 0), null, "no rounds at all");
});

test("PLUG-631 §53.4 п.5 (N12): an owner turn after the mark lifts every mark of the coordinator", async () => {
  // No state row, nothing else waiting: the turn is found by the back-scan
  // when it is already there, by the forward read when it comes later.
  for (const late of [false, true]) {
    const h = makeHarness();
    h.coordinator(C1);
    h.coordinator(C2);
    round53(h, C1, "DEMO-1", { noCode: true });
    round53(h, C1, "DEMO-2");
    round53(h, C2, "DEMO-3", { noCode: true });
    for (const [key, thread] of [["DEMO-1", C1], ["DEMO-2", C1], ["DEMO-3", C2]] as const) {
      mark53(h, key, thread);
    }
    const answer = request(7, T0 + 1000, "делай дальше");
    h.eventLog.set(C1, [request(3, T0 - 5000, "старая реплика"), ...(late ? [] : [answer])]);
    assert.equal(h.store.coordinatorWatchdogGet(C1), undefined);
    await quietMinutes(h, 0);
    if (late) {
      assert.ok(h.store.coordinatorWait("DEMO-1", 0), "a turn before the mark does not lift it");
      h.eventLog.get(C1)!.push(answer);
      await quietMinutes(h, 1);
    }
    assert.equal(h.store.coordinatorWait("DEMO-1", 0), null, `late=${late}`);
    assert.equal(h.store.coordinatorWait("DEMO-2", 0), null);
    assert.ok(h.store.coordinatorWait("DEMO-3", 0), "another coordinator's mark stays");
    const sent = await quietMinutes(h, 6);
    assert.deepEqual([...new Set(sent.map((s) => s.threadId))], [C1]);
    assert.match(sent[0]!.text, /DEMO-/);
  }
});

test("PLUG-631 §53.4 п.5 (N13): system lines, tells and tracker comments do not lift a mark", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  mark53(h, "DEMO-1");
  await quietMinutes(h, 0);
  h.eventLog.set(C1, [
    request(10, T0 + 10, "New comment on task DEMO-1: готово"),
    request(11, T0 + 11, "[bb message from thread:thr_demo_x] привет"),
    request(12, T0 + 12, "[orchestrator:keepalive] ping"),
    request(13, T0 + 13, "[bb system] child completed", "child-completed"),
    ev(14, "client/turn/requested", T0 + 14, {
      systemMessageKind: "unlabeled", source: "tell", input: [{ type: "text", text: "сделай" }],
    }),
  ]);
  await quietMinutes(h, 3);
  assert.ok(h.store.coordinatorWait("DEMO-1", 0));
  assert.equal(h.store.metaGet(`coordwd:jseq:${C1}`), "14", "they were read");
});

test("PLUG-631 §53.4 п.5: the journal is read once a minute, the cursor set once at the tip", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  mark53(h, "DEMO-1");
  h.eventLog.set(C1, [request(41, T0 - 9, "[bb system] a"), request(42, T0 - 8, "[bb system] b")]);
  const forward: string[] = [];
  let backward = 0;
  const list = h.deps.threads.events.list;
  h.deps.threads.events.list = async (args) => {
    if (args.order === "desc") backward++;
    else forward.push(args.afterSeq!);
    return list(args);
  };
  await h.warm();
  for (let s = 0; s < 120; s += 5) {
    await h.watchdog.checkTimers();
    h.advance(5000);
  }
  assert.deepEqual(forward, ["42", "42"], "two reads in two minutes, no history replay");
  assert.equal(backward, 2, "one back-scan and one tip read");
});

test("PLUG-631 §53.4 п.5: a mark is served on the next tick, without the 60 s discovery beat", async () => {
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { noCode: true });
  h.taskStatuses.set("DEMO-1", "todo");
  await h.warm();
  await h.watchdog.checkTimers();
  assert.equal(h.store.coordinatorWatchdogGet(C1), undefined, "nothing to watch");
  mark53(h, "DEMO-1");
  h.eventLog.set(C1, [request(5, T0 + 1000, "готово, продолжай")]);
  h.advance(5000);
  await h.watchdog.checkTimers();
  assert.equal(h.store.coordinatorWait("DEMO-1", 0), null);
});

// ── PLUG-636 (r34.86, §5.6 п.1 «г»): published release closes only earlier rounds ──

function release636(
  h: Harness53,
  taskKey: string,
  status: string,
  times: { terminalAt: number | null; createdAt?: number; updatedAt?: number },
) {
  h.db
    .prepare(
      `INSERT INTO releases (
        task_key, project_id, coordinator_thread_id, repo_path, branch,
        target_action, target_branch, status, pr_error_count,
        terminal_at, created_at, updated_at
      ) VALUES (?, 'proj_bb', ?, '/r', 'b', 'push', 'main', ?, 0, ?, ?, ?)`,
    )
    .run(
      taskKey,
      C1,
      status,
      times.terminalAt,
      times.createdAt ?? 1,
      times.updatedAt ?? 1,
    );
}

test("PLUG-636 R1: published release before code round keeps code pending", () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  release53(h, "DEMO-1", "published", T - 1);
  const code = round53(h, C1, "DEMO-1", { finishedAt: T });
  assert.deepEqual(pendingIds(h), [code.id]);
});

test("PLUG-636 R2: published release at or after code round closes it", () => {
  const T = T0 + 10_000;
  for (const terminalAt of [T, T + 1]) {
    const h = makeHarness();
    h.coordinator(C1);
    release53(h, "DEMO-1", "published", terminalAt);
    round53(h, C1, "DEMO-1", { finishedAt: T });
    assert.deepEqual(pendingIds(h), [], `terminal_at=${terminalAt}`);
  }
});

test("PLUG-636 R3: one newer published release suffices among multiple", () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  release53(h, "DEMO-1", "published", T - 1);
  release53(h, "DEMO-1", "published", T + 1);
  round53(h, C1, "DEMO-1", { finishedAt: T });
  assert.deepEqual(pendingIds(h), []);
});

test("PLUG-636 R4: published without terminal_at falls back to updated_at", () => {
  const T = T0 + 10_000;
  const earlier = makeHarness();
  earlier.coordinator(C1);
  release636(earlier, "DEMO-1", "published", {
    terminalAt: null,
    createdAt: T - 10,
    updatedAt: T - 1,
  });
  const codeA = round53(earlier, C1, "DEMO-1", { finishedAt: T });
  assert.deepEqual(pendingIds(earlier), [codeA.id], "(a) updated_at < T");

  const later = makeHarness();
  later.coordinator(C1);
  release636(later, "DEMO-1", "published", {
    terminalAt: null,
    createdAt: T - 10,
    updatedAt: T + 1,
  });
  round53(later, C1, "DEMO-1", { finishedAt: T });
  assert.deepEqual(pendingIds(later), [], "(b) updated_at = T + 1");
});

test("PLUG-636 R5: terminal_at takes precedence over newer updated_at", () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  release636(h, "DEMO-1", "published", {
    terminalAt: T - 1,
    createdAt: T - 10,
    updatedAt: T + 1,
  });
  const code = round53(h, C1, "DEMO-1", { finishedAt: T });
  assert.deepEqual(pendingIds(h), [code.id]);
});

test("PLUG-636 R6: auditing/publishing hide task; failed after T does not", () => {
  const T = T0 + 10_000;
  for (const [label, status, terminalAt, expectedPending] of [
    ["(a) auditing", "auditing", null, false],
    ["(b) publishing", "publishing", null, false],
    ["(c) failed", "failed", T + 1, true],
  ] as const) {
    const h = makeHarness();
    h.coordinator(C1);
    release53(h, "DEMO-1", "published", T - 1);
    release53(h, "DEMO-1", status, terminalAt);
    const code = round53(h, C1, "DEMO-1", { finishedAt: T });
    assert.deepEqual(pendingIds(h), expectedPending ? [code.id] : [], label);
  }
});

test("PLUG-636 R7: published after code keeps task closed even after newer review", () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  round53(h, C1, "DEMO-1", { finishedAt: T });
  release53(h, "DEMO-1", "published", T + 1);
  round53(h, C1, "DEMO-1", { noCode: true, finishedAt: T + 2 });
  assert.deepEqual(pendingIds(h), []);
});

test("PLUG-636 R8: published before code keeps code row pending behind newer review", () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  release53(h, "DEMO-1", "published", T - 1);
  const code = round53(h, C1, "DEMO-1", { finishedAt: T });
  round53(h, C1, "DEMO-1", { noCode: true, finishedAt: T + 2 });
  assert.deepEqual(pendingIds(h), [code.id]);
});

test("PLUG-636 R9: failed newest round is compared against published time", () => {
  const T = T0 + 10_000;
  const before = makeHarness();
  before.coordinator(C1);
  release53(before, "DEMO-1", "published", T - 1);
  const failedA = round53(before, C1, "DEMO-1", { status: "failed", finishedAt: T });
  assert.deepEqual(pendingIds(before), [failedA.id], "(a) published at T - 1");

  const after = makeHarness();
  after.coordinator(C1);
  release53(after, "DEMO-1", "published", T + 1);
  round53(after, C1, "DEMO-1", { status: "failed", finishedAt: T });
  assert.deepEqual(pendingIds(after), [], "(b) published at T + 1");
});

test("PLUG-636 R10: published release for another task does not hide DEMO-1", () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  release53(h, "DEMO-2", "published", T + 1);
  const code = round53(h, C1, "DEMO-1", { finishedAt: T });
  assert.deepEqual(pendingIds(h), [code.id]);
});

test("PLUG-636 R11: silent coordinator with new code after old release is reminded at 5, 15, 35", async () => {
  const T = T0 + 10_000;
  const h = makeHarness();
  h.coordinator(C1);
  release53(h, "DEMO-1", "published", T - 1);
  round53(h, C1, "DEMO-1", { finishedAt: T });
  const sent = await quietMinutes(h, 60);
  assert.deepEqual(sent.map((s) => s.minute), [5, 15, 35]);
});

test("PLUG-636 R12: single `?` and releases lookup uses releases_task_idx", () => {
  const h = makeHarness();
  const sql = (h.store as unknown as {
    coordinatorPendingCondition(alias?: string): string;
  }).coordinatorPendingCondition("d");
  assert.equal(sql.split("?").length - 1, 1);
  const plan = (h.db
    .prepare(`EXPLAIN QUERY PLAN SELECT d.id FROM delegations d WHERE d.task_key = 'DEMO-1' AND ${sql}`)
    .all(0) as { detail: string }[]).map((r) => r.detail);
  const relReads = plan.filter((d) => /\brel\b|\breleases\b/.test(d) && /^(SCAN|SEARCH)/.test(d));
  assert.ok(relReads.length >= 1, plan.join("\n"));
  assert.deepEqual(relReads.filter((d) => /^SCAN/.test(d)), [], plan.join("\n"));
  assert.ok(relReads.some((d) => /releases_task_idx/.test(d)), plan.join("\n"));
});

test("PLUG-643 F23: no nudge while the coordinator's failover is in progress, and no mark is touched", async () => {
  const h = makeHarness();
  const id = "thr_demo_source";
  const c = h.coordinator(id);
  h.doneDelegation(id);
  await h.warm();
  await h.watchdog.onThreadIdle(c);
  await h.watchdog.checkTimers();
  const before = JSON.stringify(h.store.coordinatorWatchdogGet(id));
  h.store.metaSet("coord_failover:" + id, JSON.stringify({
    state: "handing-off", at: T0, detectedAt: T0, fromProvider: "codex", targetThreadId: "thr_demo_next",
  }));
  h.advance(NUDGE_MIN * 60_000 + 1);
  await h.watchdog.checkTimers();
  assert.equal(h.sends.length, 0);
  assert.equal(JSON.stringify(h.store.coordinatorWatchdogGet(id)), before);
  h.store.metaDelete("coord_failover:" + id);
  await h.watchdog.checkTimers();
  assert.deepEqual(h.sends.map((s) => s.threadId), [id], "the due nudge goes out once the transfer is over");
});

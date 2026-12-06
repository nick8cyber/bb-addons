import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import test from "node:test";
import Database from "better-sqlite3";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { Policy, PolicyLoad } from "../src/policy.js";
import {
  createWatchdog,
  type WatchdogDeps,
  type WatchdogThreadDto,
  type WatchdogThreadEvent,
} from "../src/watchdog.js";
import {
  readLocalTrackerTaskStatus,
  resolveTasksDbPath,
  trackerStatusViaCli,
} from "../src/shadow-reconcile.js";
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
    tasksDbPath?: string;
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
  /** §5.6 (r34.1): `tasks show` failure switch for stale-on-error
   * and warmup-on-failure tests. */
  const trackerDown = { v: false };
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
    tasksDbPath:
      opts.tasksDbPath !== undefined
        ? opts.tasksDbPath
        : join(tmpdir(), "nonexistent-tasks-watchdog-mock.db"),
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
    watchdog,
    sends,
    cliCalls,
    eventLog,
    threadDtos,
    backlogKeys,
    taskStatuses,
    bbProjects,
    trackerDown,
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
    h.db
      .prepare(
        `INSERT INTO releases (
          task_key, project_id, coordinator_thread_id, repo_path, branch,
          target_action, target_branch, status, created_at, updated_at
        ) VALUES (?, 'proj_1', 'thr_c', '/repo', 'main', 'push', 'main', ?, 1, 1)`,
      )
      .run(row.task_key, st);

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

test("§5.6 (r34.32, PLUG-453) test 19: прямое чтение статуса трекера из SQLite и цепочка путей", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bb-test19-tasks-"));
  const dbPath = join(dir, "tasks.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, prefix TEXT NOT NULL UNIQUE COLLATE NOCASE);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL, status TEXT NOT NULL);
    CREATE TABLE task_key_aliases (prefix TEXT NOT NULL COLLATE NOCASE, number INTEGER NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (prefix, number));
    INSERT INTO projects VALUES ('p1', 'PLUG');
    INSERT INTO tasks VALUES ('t1', 'p1', 1, 'done');
    INSERT INTO tasks VALUES ('t2', 'p1', 2, 'in_progress');
    INSERT INTO tasks VALUES ('t3', 'p1', 3, 'canceled');
    INSERT INTO task_key_aliases VALUES ('ALIASPLUG', 1, 't1');
  `);
  db.close();

  try {
    // 1. Статусы по основному префиксу и псевдонимам
    assert.equal(readLocalTrackerTaskStatus("PLUG-1", dbPath), "done");
    assert.equal(readLocalTrackerTaskStatus("  PLUG-1\t", dbPath), "done");
    assert.equal(readLocalTrackerTaskStatus("PLUG-2", dbPath), "in_progress");
    assert.equal(readLocalTrackerTaskStatus("PLUG-3", dbPath), "canceled");
    assert.equal(readLocalTrackerTaskStatus("ALIASPLUG-1", dbPath), "done");
    assert.equal(readLocalTrackerTaskStatus("PLUG-999", dbPath), null);
    assert.equal(readLocalTrackerTaskStatus("UNKNOWN-1", dbPath), null);

    // 1.1. Канонический anchored-формат: невалидные ключи отсекаются на парсинге.
    for (const bogus of INVALID_TASK_KEYS) {
      assert.equal(
        readLocalTrackerTaskStatus(bogus, dbPath),
        null,
        `невалидный ключ ${JSON.stringify(bogus)} должен давать null`,
      );
    }

    // 2. Дескриптор базы закрывается в finally (повторные чтения не блокируют файл)
    for (let i = 0; i < 10; i++) {
      assert.equal(readLocalTrackerTaskStatus("PLUG-1", dbPath), "done");
    }

    // 3. Каноническая цепочка разрешения
    const origTasksDb = process.env.BB_TASKS_DB_PATH;
    const origDataDir = process.env.BB_DATA_DIR;
    try {
      delete process.env.BB_TASKS_DB_PATH;
      delete process.env.BB_DATA_DIR;
      // явный параметр
      assert.equal(resolveTasksDbPath("/explicit/tasks.db"), "/explicit/tasks.db");
      // BB_TASKS_DB_PATH
      process.env.BB_TASKS_DB_PATH = "/env/tasks.db";
      assert.equal(resolveTasksDbPath(), "/env/tasks.db");
      assert.equal(
        resolveTasksDbPath(undefined, "/exp/data"),
        "/env/tasks.db",
        "BB_TASKS_DB_PATH приоритетнее experimental_dataDir",
      );
      delete process.env.BB_TASKS_DB_PATH;
      // experimental_dataDir
      assert.equal(
        resolveTasksDbPath(undefined, "/exp/data"),
        join("/exp/data", "plugins", "tasks", "data.db"),
      );
      // BB_DATA_DIR
      process.env.BB_DATA_DIR = "/env/data-dir";
      assert.equal(
        resolveTasksDbPath(undefined, "/exp/data"),
        join("/exp/data", "plugins", "tasks", "data.db"),
        "experimental_dataDir приоритетнее BB_DATA_DIR",
      );
      assert.equal(
        resolveTasksDbPath(),
        join("/env/data-dir", "plugins", "tasks", "data.db"),
      );
      delete process.env.BB_DATA_DIR;
      // дефолтный путь
      assert.equal(
        resolveTasksDbPath(),
        join(homedir(), ".bb", "plugins", "tasks", "data.db"),
      );
    } finally {
      if (origTasksDb !== undefined) process.env.BB_TASKS_DB_PATH = origTasksDb;
      else delete process.env.BB_TASKS_DB_PATH;
      if (origDataDir !== undefined) process.env.BB_DATA_DIR = origDataDir;
      else delete process.env.BB_DATA_DIR;
    }

    // 4. Негативная проверка: 0 вызовов bb tasks show при существующей читаемой SQLite базе
    const h = makeHarness({ tasksDbPath: dbPath });
    h.coordinator("thr_c");
    h.doneDelegation("thr_c", "PLUG-1");
    h.doneDelegation("thr_c", "PLUG-999");
    await h.warm();
    // предусловие: координатор и его строка реально участвуют в проходе,
    // иначе проверка «0 вызовов» ниже была бы пустой
    assert.equal(
      h.store.orchestratorThreadIds().length,
      1,
      "в проходе должен быть ровно один координатор thr_c",
    );
    const tasksShowCalls = h.cliCalls.filter(
      (c) => c[0] === "tasks" && c[1] === "show",
    );
    assert.equal(
      tasksShowCalls.length,
      0,
      "assertion: строго 0 вызовов cli.run (bb tasks show) при читаемой SQLite БД",
    );
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

test("§5.6 (r34.32, PLUG-453) test 20: фоллбэк на CLI при отсутствии или ошибке БД трекера", async () => {
  // 1. Отсутствие файла БД -> прозрачный фоллбэк на CLI с сохранением таймаута 15 с в watchdog
  const hMissing = makeHarness({
    tasksDbPath: join(tmpdir(), "nonexistent-tasks-db-" + Date.now() + ".db"),
  });
  hMissing.coordinator("thr_c");
  hMissing.taskStatuses.set("PLUG-1", "done");
  hMissing.doneDelegation("thr_c", "PLUG-1");
  await hMissing.warm();
  const showMissing = hMissing.cliCalls.find(
    (c) => c[0] === "tasks" && c[1] === "show" && c[2] === "PLUG-1",
  );
  assert.ok(showMissing, "CLI called on missing SQLite db");
  assert.equal(
    showMissing.opts?.timeoutMs,
    15_000,
    "Timeout in watchdog CLI fallback must be 15 000 ms",
  );

  // 2. Сбой/ошибка чтения БД -> прозрачный фоллбэк на CLI без прерывания сторожа
  const dir = mkdtempSync(join(tmpdir(), "bb-corrupt-watchdog-"));
  const corruptDb = join(dir, "corrupt.db");
  writeFileSync(corruptDb, "corrupted content not sqlite");
  try {
    const hCorrupt = makeHarness({ tasksDbPath: corruptDb });
    hCorrupt.coordinator("thr_c");
    hCorrupt.taskStatuses.set("PLUG-1", "done");
    hCorrupt.doneDelegation("thr_c", "PLUG-1");
    await hCorrupt.warm();
    const showCorrupt = hCorrupt.cliCalls.find(
      (c) => c[0] === "tasks" && c[1] === "show" && c[2] === "PLUG-1",
    );
    assert.ok(showCorrupt, "CLI called on corrupted SQLite db");
    assert.equal(
      showCorrupt.opts?.timeoutMs,
      15_000,
      "Timeout in watchdog CLI fallback must be 15 000 ms",
    );
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  // 3. Таймаут 10 с в shadow-reconcile
  const srCalls: { args: string[]; opts?: { timeoutMs?: number } }[] = [];
  const srCli = {
    run: async (args: string[], opts?: { timeoutMs?: number }) => {
      srCalls.push({ args, opts });
      return { exitCode: 0, stdout: JSON.stringify({ task: { status: "sr_ok" } }) };
    },
  };
  const srFn = trackerStatusViaCli(srCli as any, {
    tasksDbPath: join(tmpdir(), "nonexistent-sr-" + Date.now() + ".db"),
  });
  const srStatus = await srFn("PLUG-1");
  assert.equal(srStatus, "sr_ok");
  assert.equal(
    srCalls[0]?.opts?.timeoutMs,
    10_000,
    "Timeout in shadow-reconcile CLI fallback must be 10 000 ms",
  );
});

test("§5.6 (r34.32, PLUG-453) test 20b: watchdog не вызывает CLI для невалидных ключей при missing/corrupt SQLite", async () => {
  const rows = INVALID_TASK_KEYS.map((taskKey, index) => ({
    id: 500 + index,
    task_key: taskKey,
    status: "failed",
    coordinator_thread_id: "thr_c",
    project_id: null,
    result_sha: null,
    result_commits: 0,
  }) as any);

  const missingDir = makeTempDir("trk-missing-");
  const hMissing = makeHarness({
    tasksDbPath: join(missingDir, "missing.db"),
  });
  hMissing.coordinator("thr_c");
  hMissing.store.coordinatorPendingDelegations = () => rows;
  await hMissing.watchdog.reconcileUpstream();
  assert.equal(
    hMissing.cliCalls.filter((c) => c[0] === "tasks" && c[1] === "show").length,
    0,
    "missing SQLite: invalid keys must stop at parsing before CLI fallback",
  );

  const corruptDir = makeTempDir("trk-corrupt-");
  const corruptDb = join(corruptDir, "corrupt.db");
  writeFileSync(corruptDb, "not sqlite");
  const hCorrupt = makeHarness({ tasksDbPath: corruptDb });
  hCorrupt.coordinator("thr_c");
  hCorrupt.store.coordinatorPendingDelegations = () => rows;
  await hCorrupt.watchdog.reconcileUpstream();
  assert.equal(
    hCorrupt.cliCalls.filter((c) => c[0] === "tasks" && c[1] === "show").length,
    0,
    "corrupt SQLite: invalid keys must stop at parsing before CLI fallback",
  );
});

test("§5.6 (r34.32, PLUG-453) test 21: watchdog.reconcile-upstream-storm — дедупликация, TTL терминальных и backoff в reconcileUpstreamPass", async () => {
  const h = makeHarness();
  const c = h.coordinator("thr_c");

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
    ];
  };

  const passRes = await h.watchdog.reconcileUpstream();
  assert.equal(passRes.trackerChecked, 3, "All 3 pending rows were seen in the pass");
  const dedupCalls = h.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-901",
  );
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

  // Первый проход: опрашиваются все три ключа
  await h2.watchdog.reconcileUpstream();
  const termCalls1 = h2.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-902",
  ).length;
  const activeCalls1 = h2.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-903",
  ).length;
  const canceledCalls1 = h2.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-907",
  ).length;
  assert.equal(termCalls1, 1);
  assert.equal(activeCalls1, 1);
  assert.equal(canceledCalls1, 1);

  // Второй проход через 60 с (моложе TTL 10 мин):
  // PLUG-902/PLUG-907 (done/canceled, терминальные) пропускаются;
  // PLUG-903 (in_progress, нетерминальный) перечитывается на каждом проходе!
  h2.advance(60_000);
  await h2.watchdog.reconcileUpstream();
  const termCalls2 = h2.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-902",
  ).length;
  const activeCalls2 = h2.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-903",
  ).length;
  const canceledCalls2 = h2.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-907",
  ).length;
  assert.equal(termCalls2, 1, "terminal done status is skipped via TTL");
  assert.equal(
    activeCalls2,
    2,
    "non-terminal status (in_progress) is re-queried on every pass",
  );
  assert.equal(canceledCalls2, 1, "terminal canceled status is skipped via TTL");

  // 3. Тест backoff при ошибке: ошибка опроса создает { status: null, error: true, at }
  // и свежая error-запись блокирует повторный опрос на следующем 60-секундном такте
  const h3 = makeHarness();
  h3.coordinator("thr_c");
  h3.doneDelegation("thr_c", "PLUG-904", "failed");
  h3.taskStatuses.set("PLUG-904", "in_progress");
  h3.trackerDown.v = true;

  // Такт 1: опрос падает с ошибкой, создаётся запись с error: true
  await h3.watchdog.reconcileUpstream();
  const errCalls1 = h3.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-904",
  ).length;
  assert.equal(errCalls1, 1, "first poll fails with error");

  // Такт 2: через 60 секунд свежая error-запись пропускает опрос (backoff активен)
  h3.advance(60_000);
  await h3.watchdog.reconcileUpstream();
  const errCalls2 = h3.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-904",
  ).length;
  assert.equal(
    errCalls2,
    1,
    "backoff: fresh error record skips poll on next 60s pass",
  );

  // Такт 3: после истечения TTL (10 мин) повторный опрос разрешён
  h3.advance(10 * 60_000 + 1000);
  await h3.watchdog.reconcileUpstream();
  const errCalls3 = h3.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-904",
  ).length;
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

test("§5.6 (r34.32, PLUG-453) test 22: backoff пропускает только опрос трекера, git-проверка merged-upstream продолжается", async () => {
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
  const trackerCallsAfterFirst = h.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-906",
  ).length;
  const gitCallsAfterFirst = up.gitCalls.length;
  assert.equal(trackerCallsAfterFirst, 1, "first pass polls the tracker and fails into backoff");
  assert.ok(gitCallsAfterFirst > 0, "first pass still reaches the git upstream check");

  h.advance(60_000);
  await h.watchdog.reconcileUpstream();
  const trackerCallsAfterSecond = h.cliCalls.filter(
    (a) => a[0] === "tasks" && a[1] === "show" && a[2] === "PLUG-906",
  ).length;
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

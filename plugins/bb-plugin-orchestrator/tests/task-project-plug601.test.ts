/**
 * PLUG-601 (orchestrator.md §58, orchestrator-release.md §2 «Проект задачи»,
 * acceptance/PLUG-601.md R1–R40): the source of a task's project, the move of
 * every record to the tracker's project, one rule for merge, release and the
 * spec gate, and the watchdog waiting for a silent tracker.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { ThreadFacts } from "../src/agent-config.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { delegateBase } from "../src/delegate-base.js";
import { dispatchToRoute, runDelegate, type DelegateDeps } from "../src/delegate.js";
import { OrchestratorError } from "../src/errors.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { runRelease, type ReleaseDeps } from "../src/release.js";
import {
  findAcceptedSpecReview,
  materializeSpecReviewContractOnVerdict,
  resolveRepoIdentity,
} from "../src/spec-gate.js";
import {
  DelegationStore,
  MIGRATIONS,
  type DelegationRow,
  type TaskQueueRow,
} from "../src/store.js";
import {
  settleTaskProject,
  type SettledTaskProject,
  type TaskProjectCaller,
} from "../src/task-project.js";
import { createWatchdog } from "../src/watchdog.js";
import { runRunQueue } from "../src/workgraph.js";
import { setSandboxImplementedOverrideForTests } from "../src/zero-leak-gate.js";
import { registerSandboxProber } from "../src/zero-leak-sandbox.js";
import {
  basePolicy,
  confirmedShow,
  createPluginHarness,
  holdMove,
  installTestPack,
  makeGitRepo,
  makeMemStore,
  makeWatchdogHarness,
  notFoundResult,
  ok,
  timeoutResult,
  TRUSTED_PRESET,
  unlinkedShow,
} from "./helpers/task-project-harness.js";
import { makeTempDir } from "./helpers/temp.js";

/** A — the tracker's project; B — the foreign one in the records. */
const A = "proj_a";
const B = "proj_b";
const C = "proj_c";
const KEY = "DEMO-1";
const SHA = (c: string) => c.repeat(40);

const ORIGINAL_BB_THREAD_ID = process.env.BB_THREAD_ID;
beforeEach(() => {
  delete process.env.BB_THREAD_ID;
});
after(() => {
  setSandboxImplementedOverrideForTests(undefined);
  registerSandboxProber(null);
  if (ORIGINAL_BB_THREAD_ID !== undefined) process.env.BB_THREAD_ID = ORIGINAL_BB_THREAD_ID;
});

type Harness = Awaited<ReturnType<typeof createPluginHarness>>;

const answersA = (key: string) => confirmedShow(key, A);
/** `tasks show` that never answers, on the harness clock. */
const silent =
  (clock: () => { advance(ms: number): void }) =>
  (_key: string, _i: number, timeoutMs?: number): BbCliResult => {
    clock().advance(timeoutMs ?? 10_000);
    return timeoutResult();
  };

const cli = async (h: Harness, args: string[], ctx: Record<string, unknown> = {}) => {
  const res = await h.host.harness.runCli([...args, "--json"], {
    threadId: h.coordId,
    projectId: h.coordProj,
    ...ctx,
  });
  return JSON.parse(res.stdout) as any;
};
const showCalls = (h: Harness) =>
  h.calls.filter((c) => c.args[0] === "tasks" && c.args[1] === "show").length;
const gitCalls = (h: Harness) => h.cmdCalls.filter((c) => c.file === "git");
const events = (store: DelegationStore, kind: string) =>
  store.listEvents(kind).map((e) => {
    const { at: _at, event: _event, version: _version, ...fields } = JSON.parse(e.payload ?? "{}");
    return fields;
  });

function insertRow(
  store: DelegationStore,
  over: Partial<Parameters<DelegationStore["insertTask"]>[0]> = {},
): TaskQueueRow {
  return store.insertTask({
    taskKey: KEY,
    projectId: B,
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "simple",
    confirmationMode: "auto",
    ...over,
  });
}

function closeRow(store: DelegationStore, taskKey = KEY): void {
  store.transitionTask({
    taskKey,
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: "release",
    toStatus: "done",
    actor: "test",
    reason: "done",
  });
}

function insertDone(
  store: DelegationStore,
  over: Partial<Parameters<DelegationStore["insert"]>[0]> = {},
): DelegationRow {
  const row = store.insert({
    taskKey: KEY,
    projectId: B,
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "trusted",
    preset: "p_trusted",
    provider: "claude-code",
    round: 1,
    ...over,
  });
  store.setStatus(row.id, "done");
  return store.get(row.id)!;
}

function publishedRelease(store: DelegationStore, projectId = B, taskKey = KEY): number {
  const release = store.insertRelease({
    taskKey,
    projectId,
    settingsProjectId: C,
    coordinatorThreadId: "thr_coord",
    repoPath: `/nonexistent/${taskKey}`,
    branch: "work",
    targetAction: "push",
    targetBranch: `main-${taskKey}`,
  });
  store.updateRelease(release.id, { status: "published" });
  return release.id;
}

const settle = (
  store: DelegationStore,
  show: (key: string) => BbCliResult = answersA,
  opts: {
    caller?: TaskProjectCaller;
    taskKey?: string;
    warnings?: string[];
    notices?: { threadId: string; text: string }[];
    reads?: string[];
  } = {},
): Promise<SettledTaskProject> =>
  settleTaskProject(
    {
      store,
      bbCli: {
        run: async (args) => {
          opts.reads?.push(args[2]!);
          return show(args[2]!);
        },
      },
      sleep: async () => {},
      log: { warn: (m) => void opts.warnings?.push(m) },
      notifyCoordinator: async (threadId, text) => void opts.notices?.push({ threadId, text }),
    },
    { taskKey: opts.taskKey ?? KEY, caller: opts.caller ?? "merge" },
  );

/** A repository whose history holds an accepted spec revision. */
function specRepo(name: string) {
  const repo = makeGitRepo(name);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo.repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  mkdirSync(join(repo.repo, "docs", "specs"), { recursive: true });
  writeFileSync(join(repo.repo, "docs", "specs", "demo.md"), "# Demo\n\nAccepted.\n");
  git("add", ".");
  git("commit", "-m", "docs: demo spec");
  git("push", "origin", "main");
  return { ...repo, git, baseSha: repo.sha, specSha: git("rev-parse", "HEAD") };
}

/** Everything a task under a wrong project leaves behind (R4). */
async function seedSpoiledTask(
  store: DelegationStore,
  spec: { repo: string; baseSha: string; specSha: string },
  opts: { closed?: boolean } = {},
) {
  const approval = `appr:${B}:${KEY}:${spec.specSha}:1700000000000`;
  insertRow(store, {
    payload: JSON.stringify({ project_id: B, approval_id: approval, spec_sha: spec.specSha }),
  });
  if (opts.closed) closeRow(store);
  store.saveSpecContract({
    taskKey: KEY,
    projectId: B,
    kind: "behavior_change",
    specPath: "docs/specs/demo.md",
    specSha: spec.specSha,
    preparedBaseSha: spec.baseSha,
    approvalId: approval,
  });
  const exec = insertDone(store, { noCode: true });
  const review = store.insert({
    taskKey: KEY,
    projectId: B,
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "trusted",
    preset: "p_trusted",
    provider: "claude-code",
    round: 1,
    continueFrom: spec.specSha,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: KEY,
      projectId: B,
      repo: await resolveRepoIdentity(createCmd(), spec.repo),
      baseSha: spec.baseSha,
      headSha: spec.specSha,
      specPaths: ["docs/specs/demo.md"],
    }),
  });
  store.setStatus(review.id, "running");
  store.setStatusIf(review.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });
  const codeReview = insertDone(store, { level: "review", continueFrom: SHA("c") });
  const releaseId = publishedRelease(store);
  return { approval, execId: exec.id, reviewId: review.id, codeReviewId: codeReview.id, releaseId };
}

function assertMovedToA(
  store: DelegationStore,
  seeded: Awaited<ReturnType<typeof seedSpoiledTask>>,
): void {
  const moved = seeded.approval.replace(`:${B}:`, `:${A}:`);
  const row = store.getTask(KEY)!;
  assert.deepEqual([row.project_id, row.project_source], [A, "tracker"]);
  const contract = store.getSpecContract(KEY)!;
  assert.deepEqual([contract.project_id, contract.approval_id], [A, moved]);
  for (const id of [seeded.execId, seeded.reviewId, seeded.codeReviewId]) {
    assert.equal(store.get(id)!.project_id, A);
    assert.deepEqual(
      JSON.parse(store.findSetupError(store.get(id)!, "project-moved")!.message),
      { from: B, to: A },
    );
  }
  assert.equal(JSON.parse(store.get(seeded.reviewId)!.attach!).projectId, A);
  const release = store.getRelease(seeded.releaseId)!;
  assert.deepEqual([release.project_id, release.settings_project_id], [A, C]);
}

const shadowHarness = (
  spec: { repo: string; remote: string },
  extra: Partial<Parameters<typeof createPluginHarness>[0]> = {},
) =>
  createPluginHarness({
    workGraph: "shadow",
    approvalMode: "auto",
    coordinatorProject: C,
    trackerStatus: "in_progress",
    projects: [{ id: A, path: spec.repo, remote: spec.remote }],
    onTasksShow: answersA,
    ...extra,
  });

// ── Source and migration ────────────────────────────────────────────────

test("R1: the migration marks every earlier row `unknown` and changes nothing else", () => {
  const at = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN project_source"));
  assert.ok(at >= 0, "project_source migration must exist in MIGRATIONS");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
  const insert = db.prepare(
    `INSERT INTO task_queue (task_key, project_id, coordinator_thread_id, route, level, node, status,
       payload, entered_at, created_at, updated_at)
     VALUES (?, ?, 'thr_demo_1', 'feature', 'simple', ?, ?, ?, 11, 12, 13)`,
  );
  insert.run("DEMO-1", B, "start", "queued", '{"project_id":"proj_b"}');
  insert.run("DEMO-2", A, "release", "done", null);
  insert.run("DEMO-3", "", "code", "cancelled", null);
  const all = () => db.prepare("SELECT * FROM task_queue ORDER BY task_key").all() as TaskQueueRow[];
  const before = all();

  db.exec(MIGRATIONS[at]!);
  const migrated = all();
  assert.deepEqual(migrated, before.map((row) => ({ ...row, project_source: "unknown" })));

  // A later start reads the same rows and asks nobody.
  const store = new DelegationStore(db);
  assert.equal(store.listAllTasks().length, 3);
  assert.deepEqual(all(), migrated);
  assert.throws(() => db.exec("UPDATE task_queue SET project_source = 'caller'"), /CHECK/);
});

test("R2: enqueue and the mirror write `tracker` only with the project of the answer", async () => {
  const repo = makeGitRepo("plug601-r2");
  for (const linked of [true, false]) {
    const h = await createPluginHarness({
      workGraph: "strict",
      projects: [{ id: A, path: repo.repo }],
      onTasksShow: (k) => (linked ? answersA(k) : unlinkedShow(k)),
    });
    const res = await cli(h, ["enqueue", KEY, "--route", "research"], { cwd: repo.repo });
    assert.equal(res.ok, true, JSON.stringify(res));
    const row = h.store.getTask(KEY)!;
    assert.deepEqual(
      [row.project_id, row.project_source],
      linked ? [A, "tracker"] : ["", "unknown"],
    );
  }
  const h = await shadowHarness(repo);
  const res = await cli(h, ["delegate", KEY, "--level", "simple", "--no-code"]);
  assert.equal(res.ok, true, JSON.stringify(res));
  const mirrored = h.store.getTask(KEY)!;
  assert.deepEqual([mirrored.project_id, mirrored.project_source], [A, "tracker"]);
});

test("R3: an unlinked answer withdraws the source; another project moves a confirmed row", async () => {
  const store = makeMemStore();
  insertRow(store, { projectSource: "tracker" });
  // A confirmed row is not asked about; a command that reads the card anyway compares.
  const reads: string[] = [];
  assert.equal((await settle(store, answersA, { reads })).projectId, B);
  assert.deepEqual(reads, []);

  const outcome = {
    status: "unlinked" as const,
    taskKey: KEY,
    trackerProjectIds: ["trk_1"],
    attempts: 1,
    elapsedMs: 1,
  };
  const deps = { store, bbCli: { run: async () => ok({}) } };
  const unlinked = await settleTaskProject(deps, { taskKey: KEY, caller: "release", outcome });
  assert.equal(unlinked.projectId, B);
  assert.deepEqual(
    [store.getTask(KEY)!.project_id, store.getTask(KEY)!.project_source],
    [B, "unknown"],
  );

  store.setTaskProjectSource(KEY, "tracker");
  const moved = await settleTaskProject(deps, {
    taskKey: KEY,
    caller: "release",
    outcome: { status: "confirmed", taskKey: KEY, projectId: A, attempts: 1, elapsedMs: 1 },
  });
  assert.deepEqual([moved.projectId, moved.moved], [A, true]);
  assert.equal(store.getTask(KEY)!.project_id, A);
});

// ── The move ────────────────────────────────────────────────────────────

test("R4, R6: delegate moves all five places before the gate; the accepted spec survives; one event, one notice", async () => {
  const spec = specRepo("plug601-r4");
  const h = await shadowHarness(spec);
  const seeded = await seedSpoiledTask(h.store, spec);

  const res = await cli(h, ["delegate", KEY, "--level", "simple"]);
  assert.equal(res.ok, true, JSON.stringify(res));
  assertMovedToA(h.store, seeded);
  const row = h.store.get(res.delegationId)!;
  assert.deepEqual([row.project_id, row.status], [A, "running"]);
  assert.equal(h.store.findSetupError(row, "project-moved"), undefined);
  assert.equal(JSON.parse(h.store.getTask(KEY)!.payload!).project_id, A);

  assert.deepEqual(events(h.store, "task-project.moved"), [
    { taskKey: KEY, from: [B], to: A, caller: "delegate", delegations: 3, releases: 1, contract: true },
  ]);
  const notices = () => h.sentMessages.filter((m) => m.text.includes("проект задачи"));
  assert.equal(notices().length, 1);
  assert.equal(notices()[0]!.threadId, "thr_coord");
  assert.match(
    notices()[0]!.text,
    /проект задачи DEMO-1 в записях исправлен: proj_b → proj_a \(по трекеру\); перенесено раздач: 3, принятие спеки: да; если принятой редакции нет/,
  );

  h.store.setStatus(row.id, "done");
  const again = await cli(h, ["delegate", KEY, "--level", "simple", "--no-code"]);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(events(h.store, "task-project.moved").length, 1);
  assert.equal(notices().length, 1);
});

test("R5, R6: a closed row moves the same way — by enqueue, and by a reopening delegate", async () => {
  const spec = specRepo("plug601-r5");
  {
    const h = await shadowHarness(spec);
    const seeded = await seedSpoiledTask(h.store, spec, { closed: true });
    const res = await cli(h, ["enqueue", KEY, "--route", "feature"], { cwd: "/" });
    assert.equal(res.ok, true, JSON.stringify(res));
    assertMovedToA(h.store, seeded);
    assert.deepEqual(events(h.store, "task-project.moved").map((e) => e.caller), ["enqueue"]);
    assert.equal(h.sentMessages.filter((m) => m.text.includes("исправлен")).length, 1);
    const review = await findAcceptedSpecReview({
      taskKey: KEY,
      store: h.store,
      cmd: createCmd(),
      repoRoot: spec.repo,
      projectId: A,
    });
    assert.equal(review?.delegation.id, seeded.reviewId);
  }
  {
    const h = await shadowHarness(spec);
    const seeded = await seedSpoiledTask(h.store, spec, { closed: true });
    const res = await cli(h, ["delegate", KEY, "--level", "simple"]);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.notEqual(h.store.getTask(KEY)!.status, "done");
    assertMovedToA(h.store, seeded);
    assert.equal(h.store.get(res.delegationId)!.project_id, A);
  }
});

test("R7: an equal project only gets its source; the next merge does not ask the tracker", async () => {
  const h = await createPluginHarness({ onTasksShow: answersA });
  insertRow(h.store, { projectId: A });
  const first = await cli(h, ["merge", KEY]);
  assert.equal(first.error.code, "not-found");
  assert.equal(h.store.getTask(KEY)!.project_source, "tracker");
  assert.equal(showCalls(h), 1);
  await cli(h, ["merge", KEY]);
  assert.equal(showCalls(h), 1);
  assert.equal(events(h.store, "task-project.moved").length, 0);
  assert.equal(h.sentMessages.length, 0);
});

test("R8: a project kept only in the payload, and a tracker-side id, both move", async () => {
  for (const row of [
    { projectId: "", payload: JSON.stringify({ project_id: B }), from: [B] },
    { projectId: "trk_proj_1", payload: null, from: ["trk_proj_1"] },
  ]) {
    const store = makeMemStore();
    insertRow(store, { projectId: row.projectId, payload: row.payload });
    const settled = await settle(store);
    assert.deepEqual([settled.projectId, settled.moved], [A, true]);
    const fresh = store.getTask(KEY)!;
    assert.deepEqual([fresh.project_id, fresh.project_source], [A, "tracker"]);
    if (row.payload) assert.equal(JSON.parse(fresh.payload!).project_id, A);
    assert.deepEqual(events(store, "task-project.moved")[0].from, row.from);
  }
});

test("R9: only the project segment of an approval id changes; a revoked approval stays revoked", async () => {
  for (const [approval, expected] of [
    [`appr:transition:${B}:${KEY}:mech:1`, `appr:transition:${A}:${KEY}:mech:1`],
    [`appr:proj:${KEY}:${SHA("a")}:1`, `appr:proj:${KEY}:${SHA("a")}:1`],
    [`appr:transition:proj:${KEY}:mech:1`, `appr:transition:proj:${KEY}:mech:1`],
    [null, null],
  ] as const) {
    const store = makeMemStore();
    insertRow(store);
    store.saveSpecContract({
      taskKey: KEY,
      projectId: B,
      kind: "behavior_change",
      specPath: "docs/specs/demo.md",
      specSha: SHA("a"),
      ...(approval ? { approvalId: approval } : {}),
    });
    const before = store.getSpecContract(KEY)!;
    await settle(store);
    assert.deepEqual(store.getSpecContract(KEY), {
      ...before,
      project_id: A,
      approval_id: expected,
    });
    assert.equal(events(store, "task-project.moved")[0].contract, approval !== null);
  }

  // The review that preceded the revocation does not bring it back after the move.
  const spec = specRepo("plug601-r9");
  const h = await shadowHarness(spec);
  await seedSpoiledTask(h.store, spec);
  h.store.revokeSpecContractApproval(KEY, Date.now() + 1_000);
  const res = await cli(h, ["delegate", KEY, "--level", "simple"]);
  assert.equal(res.error?.code, "spec-gate-violation", JSON.stringify(res));
  const contract = h.store.getSpecContract(KEY)!;
  assert.deepEqual([contract.project_id, contract.approval_id], [A, null]);
});

test("R10: a repository project recorded by merge autofix and release-audit rows stay", async () => {
  const store = makeMemStore();
  insertRow(store);
  const own = insertDone(store);
  const autofix = insertDone(store, { projectId: C });
  const audit = insertDone(store, { level: "release-audit" });
  await settle(store);
  assert.equal(store.get(own.id)!.project_id, A);
  assert.deepEqual(store.get(autofix.id), autofix);
  assert.deepEqual(store.get(audit.id), audit);
});

test("R11: without a queue row the history moves; an acceptance left behind moves with it", async () => {
  for (const args of [
    ["delegate", KEY, "--level", "simple", "--no-code"],
    ["merge", KEY],
    ["release", KEY],
  ]) {
    const h = await createPluginHarness({ onTasksShow: answersA });
    const old = insertDone(h.store, { noCode: true });
    const foreign = insertDone(h.store, { projectId: C, noCode: true });
    const releaseId = publishedRelease(h.store);
    h.store.saveSpecContract({
      taskKey: KEY,
      projectId: B,
      kind: "behavior_change",
      specPath: "docs/specs/demo.md",
      specSha: SHA("a"),
      approvalId: `appr:${B}:${KEY}:${SHA("a")}:1`,
    });
    await cli(h, args);
    assert.equal(h.store.get(old.id)!.project_id, A, args[0]);
    assert.equal(h.store.get(foreign.id)!.project_id, A, args[0]);
    assert.equal(h.store.getRelease(releaseId)!.project_id, A, args[0]);
    const contract = h.store.getSpecContract(KEY)!;
    assert.deepEqual(
      [contract.project_id, contract.approval_id],
      [A, `appr:${A}:${KEY}:${SHA("a")}:1`],
    );
    const [event] = events(h.store, "task-project.moved");
    assert.equal(event.caller, args[0]);
    assert.deepEqual([...event.from].sort(), [B, C]);
  }

  // The same for a row whose project is empty.
  const store = makeMemStore();
  insertRow(store, { projectId: "" });
  const old = insertDone(store);
  await settle(store);
  assert.deepEqual([store.getTask(KEY)!.project_id, store.get(old.id)!.project_id], [A, A]);
});

test("R12: live work postpones the move; the next command after it moves", async () => {
  for (const hold of ["running", "release-audit", "auditing"] as const) {
    const store = makeMemStore();
    insertRow(store);
    const old = insertDone(store);
    let finish: () => void;
    if (hold === "auditing") {
      holdMove(store, KEY);
      finish = () =>
        void store.updateRelease(store.latestReleaseByTask(KEY)!.id, { status: "failed" });
    } else {
      const live = store.insert({
        taskKey: KEY,
        projectId: B,
        coordinatorThreadId: "thr_coord",
        level: hold === "running" ? "simple" : "release-audit",
        route: "trusted",
        preset: "p_trusted",
        provider: "claude-code",
        round: 2,
      });
      store.setStatus(live.id, "running");
      finish = () => store.setStatus(live.id, "done");
    }
    const before = [store.getTask(KEY), store.get(old.id)];
    const warnings: string[] = [];
    const settled = await settle(store, answersA, { warnings });
    assert.deepEqual([settled.projectId, settled.moved, settled.postponed], [B, false, true], hold);
    assert.deepEqual([store.getTask(KEY), store.get(old.id)], before);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /public routes closed/);
    assert.equal(events(store, "task-project.moved").length, 0);

    finish();
    assert.equal((await settle(store)).moved, true, hold);
    assert.equal(store.getTask(KEY)!.project_id, A);
  }
});

test("R13: a failure inside the transaction changes nothing; two commands at once move once", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  insertRow(store);
  insertDone(store);
  publishedRelease(store);
  const dump = () =>
    ["task_queue", "delegations", "releases", "events"].map((t) => db.prepare(`SELECT * FROM ${t}`).all());
  const before = dump();
  db.exec(
    `CREATE TRIGGER boom BEFORE UPDATE OF project_id ON releases BEGIN SELECT RAISE(ABORT, 'boom'); END`,
  );
  await assert.rejects(settle(store), /boom/);
  assert.deepEqual(dump(), before);
  db.exec("DROP TRIGGER boom");

  const notices: { threadId: string; text: string }[] = [];
  const both = await Promise.all([
    settle(store, answersA, { notices, caller: "merge" }),
    settle(store, answersA, { notices, caller: "release" }),
  ]);
  assert.deepEqual(both.map((s) => s.projectId), [A, A]);
  assert.equal(both.filter((s) => s.moved).length, 1);
  assert.equal(events(store, "task-project.moved").length, 1);
  assert.equal(notices.length, 1);
});

test("R13: a move during preparation refuses the delegation with task-project-changed", async () => {
  const store = makeMemStore();
  insertRow(store);
  const live = store.insert({
    taskKey: KEY, projectId: B, coordinatorThreadId: "thr_demo_1", level: "release-audit",
    route: "trusted", preset: "p_trusted", provider: "claude-code",
  });
  store.setStatus(live.id, "running");
  const load = parsePolicy(basePolicy(), new Set(["p_trusted", "p_public"]));
  store.setThreadRole("thr_demo_1", "orchestrator", "owner");
  const spawned: unknown[] = [];
  const deps: DelegateDeps = {
    store,
    bbCli: {
      run: async (args) => {
        if (args[1] === "show") return answersA(args[2]!);
        if (args[1] === "preset") {
          // The last await before the insert: the round ends, another command moves the task.
          store.setStatus(live.id, "done");
          store.moveTaskProject({ taskKey: KEY, projectId: A, caller: "merge" });
          return ok({ preset: TRUSTED_PRESET });
        }
        return ok({});
      },
    },
    threads: {
      spawn: async (a) => (spawned.push(a), { id: "thr_demo_2" }),
      list: async () => [],
      getPluginMetadata: async () => null,
      update: async () => ({}),
      stop: async () => ({}),
    },
    loadPolicy: async () => load,
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: () => "orchestrator",
    },
    primaryHostId: async () => "host_1",
  };
  const caller: ThreadFacts = {
    threadId: "thr_demo_1", parentThreadId: null, title: null, originPluginId: null, projectId: C,
  };
  await assert.rejects(
    runDelegate({ taskKey: KEY, level: "simple", noCode: true, caller }, deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "task-project-changed");
      assert.match(err.message, /proj_b → proj_a/);
      assert.match(err.hint ?? "", /повтори/);
      return true;
    },
  );
  assert.equal(store.delegationsByTask(KEY).length, 1);
  assert.equal(spawned.length, 0);
});

test("R14: a refusal after the move does not undo it", async () => {
  const repo = makeGitRepo("plug601-r14");
  const h = await createPluginHarness({
    workGraph: "strict",
    projects: [{ id: B, path: repo.repo }],
    onTasksShow: answersA,
  });
  insertRow(h.store);
  closeRow(h.store);
  const res = await cli(h, ["enqueue", KEY], { cwd: repo.repo });
  assert.equal(res.error.code, "no-repo");
  assert.equal(h.store.getTask(KEY)!.project_id, A);
  assert.equal(gitCalls(h).length, 0);
});

test("R15: another repository has no accepted revision — records move, the gate refuses, the notice says so", async () => {
  const specB = specRepo("plug601-r15b");
  const repoA = makeGitRepo("plug601-r15a");
  const h = await shadowHarness(repoA);
  const seeded = await seedSpoiledTask(h.store, specB);
  const res = await cli(h, ["delegate", KEY, "--level", "simple"]);
  assert.equal(res.error?.code, "spec-gate-violation", JSON.stringify(res));
  assertMovedToA(h.store, seeded);
  const notice = h.sentMessages.find((m) => m.text.includes("исправлен"))!;
  assert.match(notice.text, /нужен новый `spec_review`/);
});

test("R16: timestamps, node, status, counters and the journals keep their values", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  await seedSpoiledTask(store, { repo: makeGitRepo("plug601-r16").repo, baseSha: SHA("a"), specSha: SHA("b") });
  store.addSpecAcceptedRange({ taskKey: KEY, baseSha: SHA("a"), specSha: SHA("b"), windowOutcome: null });
  db.exec("UPDATE task_queue SET updated_at = 7, spec_attempts = 3, code_attempts = 2, spec_review_rounds = 1");
  db.exec("UPDATE delegations SET updated_at = id, finished_at = id + 1, retry_count = 4");
  db.exec("UPDATE task_spec_contracts SET updated_at = 9");
  db.exec("UPDATE releases SET updated_at = 5");
  const dump = (table: string, drop: string[] = []) =>
    (db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([k]) => !drop.includes(k))),
    );
  const snapshot = () => [
    dump("task_queue", ["project_id", "project_source", "payload"]),
    dump("delegations", ["project_id", "attach", "setup_errors"]),
    dump("task_spec_contracts", ["project_id", "approval_id"]),
    dump("releases", ["project_id"]),
    dump("task_transitions"),
    dump("task_spec_accepted_ranges"),
    dump("events").filter((e) => e.kind !== "task-project.moved"),
  ];
  const before = snapshot();
  assert.equal((await settle(store)).moved, true);
  assert.deepEqual(snapshot(), before);
});

// ── merge ───────────────────────────────────────────────────────────────

/** A coordinator copy on `work` and an executor commit that merges cleanly. */
function mergeFixture(name: string) {
  const { repo, remote, sha } = makeGitRepo(name);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(repo, "checkout", "-q", "-b", "work");
  const copy = join(makeTempDir(`${name}-wt-`), "exec");
  git(repo, "worktree", "add", "-q", "-b", "bb/demo-1", copy, sha);
  writeFileSync(join(copy, "feature.txt"), "feature\n");
  git(copy, "add", ".");
  git(copy, "commit", "-q", "-m", "feat: demo");
  return { repo, remote, copy, git, resultSha: git(copy, "rev-parse", "HEAD") };
}

async function mergeHarness(
  fx: ReturnType<typeof mergeFixture>,
  extra: Partial<Parameters<typeof createPluginHarness>[0]>,
  projectId: string | null = B,
) {
  const h = await createPluginHarness({
    workGraph: "shadow",
    coordinatorProject: C,
    projects: [{ id: A, path: fx.repo, remote: fx.remote }],
    threads: {
      thr_coord: { id: "thr_coord", projectId: C, environmentId: "env_1" },
      thr_demo_1: { id: "thr_demo_1", projectId: A, environmentId: "env_2" },
    },
    envs: {
      env_1: { id: "env_1", path: fx.repo, mergeBaseBranch: "main" },
      env_2: { id: "env_2", path: fx.copy, mergeBaseBranch: "main" },
    },
    onTasksShow: answersA,
    ...extra,
  });
  const row = insertDone(h.store, projectId === null ? { projectId: undefined } : { projectId });
  h.store.setThreadInfo(row.id, "thr_demo_1");
  h.store.setRoundResult(row.id, {
    envId: "env_2",
    branch: "bb/demo-1",
    sha: fx.resultSha,
    commits: 1,
    dirty: false,
  });
  return { h, id: row.id };
}

test("R17: merge refuses on a silent tracker before any Git call — CLI and tool", async () => {
  const fx = mergeFixture("plug601-r17");
  for (const surface of ["cli", "tool"] as const) {
    let h!: Harness;
    const made = await mergeHarness(fx, { onTasksShow: silent(() => h.clock) });
    h = made.h;
    insertRow(h.store);
    const before = [h.store.get(made.id), h.store.getTask(KEY), h.store.listTransitions(KEY)];
    const res =
      surface === "cli"
        ? await cli(h, ["merge", KEY])
        : JSON.parse(String(await h.host.harness.callAgentTool("orchestrator_merge", { ref: KEY }, { threadId: h.coordId })));
    assert.equal(res.error.code, "task-project-unavailable", surface);
    assert.match(res.error.hint, /через минуту/);
    assert.equal(gitCalls(h).length, 0);
    assert.deepEqual([h.store.get(made.id), h.store.getTask(KEY), h.store.listTransitions(KEY)], before);
    const journal = events(h.store, "task-project.unavailable");
    assert.deepEqual(journal.map((e) => e.caller), ["merge"]);
  }
});

test("R18: merge moves the task first and works by the repository's project, else by A", async () => {
  for (const known of [true, false]) {
    const fx = mergeFixture(`plug601-r18-${known}`);
    const { h, id } = await mergeHarness(fx, {
      projectConfigs: JSON.stringify({ version: 1, projects: { [A]: { public: false } } }),
      ...(known ? {} : { projects: [] }),
    });
    insertRow(h.store);
    const res = await cli(h, ["merge", KEY]);
    assert.equal(res.mergeStatus, "merged", JSON.stringify(res));
    assert.equal(h.store.get(id)!.project_id, A);
    assert.equal(h.store.getTask(KEY)!.project_id, A);
    assert.equal(events(h.store, "task-project.moved")[0].caller, "merge");
    assert.equal(showCalls(h), 1);
    const fallback = h.warnings.filter((w) => w.includes("using delegation project"));
    assert.equal(fallback.length, known ? 0 : 1);
    if (!known) assert.match(fallback[0]!, /using delegation project proj_a/);
    assert.ok(!h.warnings.some((w) => w.includes("orchestrator merge") && w.includes(C)));
  }
});

test("R19: --mark-merged uses the repository and the target branch of A; no project — no-repo", async () => {
  const fx = mergeFixture("plug601-r19");
  fx.git(fx.repo, "push", "-q", "origin", `${fx.resultSha}:refs/heads/trunk`);
  const release = JSON.stringify({
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: { [A]: { target: { action: "push", branch: "trunk" } } },
  });
  const { h, id } = await mergeHarness(fx, {});
  await h.host.harness.behavior.setSettings({ release });
  insertRow(h.store);
  const res = await cli(h, ["merge", KEY, "--mark-merged"]);
  assert.equal(res.mergeStatus, "merged-upstream", JSON.stringify(res));
  assert.equal(h.store.get(id)!.merged_into, "origin/trunk");

  const none = await mergeHarness(fx, { onTasksShow: (k) => unlinkedShow(k) }, null);
  await none.h.host.harness.behavior.setSettings({ release });
  const refused = await cli(none.h, ["merge", KEY, "--mark-merged"]);
  assert.equal(refused.error.code, "no-repo");
});

test("R20: --dry-run works by the record without the tracker and changes nothing", async () => {
  const fx = mergeFixture("plug601-r20");
  let h!: Harness;
  const made = await mergeHarness(fx, { onTasksShow: silent(() => h.clock) });
  h = made.h;
  insertRow(h.store);
  const before = [h.store.get(made.id), h.store.getTask(KEY)];
  const res = await cli(h, ["merge", KEY, "--dry-run"]);
  assert.deepEqual([res.dryRun, res.wouldConflict], [true, false], JSON.stringify(res));
  assert.equal(showCalls(h), 0);
  assert.deepEqual([h.store.get(made.id), h.store.getTask(KEY)], before);
});

test("R21: a task deleted from the tracker still merges by its record", async () => {
  const fx = mergeFixture("plug601-r21");
  const { h, id } = await mergeHarness(fx, { workGraph: "off", onTasksShow: () => notFoundResult() });
  insertRow(h.store);
  const res = await cli(h, ["merge", KEY]);
  assert.equal(res.mergeStatus, "merged", JSON.stringify(res));
  assert.equal(h.store.get(id)!.project_id, B);
});

// ── release ─────────────────────────────────────────────────────────────

const AT_AUDIT = "stopped-at-audit";
const RELEASE_POLICY = JSON.stringify({
  version: 1,
  levels: {
    simple: { chain: ["ra"] },
    review: { role: "auditor", chain: ["ra"] },
    "release-audit": { chain: ["ra"], autoFallback: true },
  },
  routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
});

/** `runRelease` over a real repository, stopped right before the audit spawn. */
function releaseFixture(
  repo: string,
  opts: { show?: (key: string) => BbCliResult; copyBranch?: string; repoProject?: string } = {},
) {
  const store = makeMemStore();
  const reads: string[] = [];
  const modes: unknown[] = [];
  const bbCli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        reads.push(args[2]!);
        const card = JSON.parse((opts.show ?? answersA)(args[2]!).stdout);
        return ok({
          ...card,
          comments: [
            { kind: "agent", threadId: "thr_demo_9", body: '{"verdict":"OK","blockers":0}', createdAt: "2026-01-01" },
          ],
        });
      }
      if (key.startsWith("tasks preset show")) return ok({ preset: { ...TRUSTED_PRESET, name: "ra", providerId: "p" } });
      if (key.startsWith("project list")) {
        return ok([
          { id: opts.repoProject ?? C, sources: [{ type: "local_path", path: repo, isDefault: true }] },
        ]);
      }
      return ok({});
    },
  };
  const real = createCmd();
  const deps = {
    store,
    bbCli,
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        environmentPath: repo,
        environmentBranchName: opts.copyBranch ?? "work",
      }),
      send: async () => ({}),
      output: async () => ({ output: null }),
      events: { list: async () => [] },
    },
    cmd: {
      run: async (file, args, o) =>
        file === "gitleaks" ? { exitCode: 0, stdout: "", stderr: "" } : real.run(file, args, o),
    } as CmdRunner,
    stepsDeps: { store, bbCli, policy: () => parsePolicy(RELEASE_POLICY).policy },
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
      version: "0.50.0",
    }),
    loadPolicy: async () => parsePolicy(RELEASE_POLICY),
    loadReleaseConfig: () =>
      parseReleaseConfig(
        JSON.stringify({
          commitIdentity: "Test User <test@example.invalid>",
          defaults: { target: { action: "push", branch: "main" }, checks: [] },
          projects: { [A]: {}, [B]: {}, [C]: {} },
        }),
      ),
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: () => "orchestrator",
    },
    hooksDir: () => makeTempDir("plug601-hooks-"),
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => makeTempDir("plug601-pkt-"),
    localHostId: async () => "host_1",
    sleep: async () => {},
    workGraphMode: (pid?: string) => (modes.push(pid ?? null), "off" as const),
    enqueue: async () => {
      throw new OrchestratorError(AT_AUDIT, AT_AUDIT);
    },
    log: {},
  } as unknown as ReleaseDeps;
  const caller: ThreadFacts = {
    threadId: "thr_demo_1", parentThreadId: null, title: null, originPluginId: null, projectId: B,
  };
  const run = async (taskKey = KEY): Promise<OrchestratorError> => {
    try {
      await runRelease({ taskKey, caller }, deps);
    } catch (e) {
      if (e instanceof OrchestratorError) return e;
      throw e;
    }
    assert.fail("the fixture stops before the audit");
  };
  return { store, deps, run, reads, modes };
}

/** `work` = main + one commit per name; returns their SHAs. */
function workBranch(name: string, commits: string[]) {
  const { repo } = makeGitRepo(name);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("checkout", "-q", "-b", "work");
  const shas = commits.map((c) => {
    writeFileSync(join(repo, `${c}.txt`), `${c}\n`);
    git("add", ".");
    git("commit", "-q", "-m", `feat: ${c}`);
    return git("rev-parse", "HEAD");
  });
  return { repo, git, shas };
}

function okReview(
  store: DelegationStore,
  taskKey: string,
  sha: string,
  projectId: string | null = B,
): void {
  const review = store.insert({
    taskKey,
    projectId: projectId ?? undefined,
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "ra",
    preset: "ra",
    provider: "p",
    continueFrom: sha,
  });
  store.setThreadInfo(review.id, "thr_demo_9");
  store.setStatus(review.id, "running");
  store.setStatusIf(review.id, "running", "done", { reviewVerdict: { verdict: "OK", blockers: 0 } });
}

test("R22: release on a silent tracker refuses with no row and no Git; a missing task is task-not-found", async () => {
  let h!: Harness;
  h = await createPluginHarness({ onTasksShow: silent(() => h.clock) });
  insertDone(h.store);
  const res = await cli(h, ["release", KEY]);
  assert.equal(res.error.code, "task-project-unavailable");
  assert.equal(h.store.latestReleaseByTask(KEY), undefined);
  assert.equal(gitCalls(h).length, 0);
  assert.deepEqual(events(h.store, "task-project.unavailable").map((e) => e.caller), ["release"]);

  const missing = await createPluginHarness({ onTasksShow: () => notFoundResult() });
  assert.equal((await cli(missing, ["release", KEY])).error.code, "task-not-found");
});

test("R23: release moves before acceptance, reads the card once, records A and the repository's settings", async () => {
  const { repo, shas } = workBranch("plug601-r23", ["demo"]);
  const fx = releaseFixture(repo);
  insertRow(fx.store);
  const exec = insertDone(fx.store);
  fx.store.setThreadInfo(exec.id, "thr_demo_2");
  fx.store.setRoundResult(exec.id, { branch: "work", sha: shas[0]!, commits: 1, dirty: false });
  okReview(fx.store, KEY, shas[0]!);

  assert.equal((await fx.run()).code, AT_AUDIT);
  assert.deepEqual(fx.reads, [KEY]);
  const release = fx.store.latestReleaseByTask(KEY)!;
  assert.deepEqual([release.project_id, release.settings_project_id], [A, C]);
  assert.ok(fx.store.delegationsByTask(KEY).every((d) => d.project_id === A));
  assert.deepEqual([...new Set(fx.modes)], [A]);
});

test("R24: a task without a project anywhere is recorded under the repository's, never the caller's", async () => {
  const { repo, shas } = workBranch("plug601-r24", ["demo"]);
  const fx = releaseFixture(repo, { show: (k) => unlinkedShow(k) });
  const exec = insertDone(fx.store, { projectId: undefined });
  fx.store.setThreadInfo(exec.id, "thr_demo_2");
  fx.store.setRoundResult(exec.id, { branch: "work", sha: shas[0]!, commits: 1, dirty: false });
  okReview(fx.store, KEY, shas[0]!, null);
  assert.equal((await fx.run()).code, AT_AUDIT);
  assert.equal(fx.store.latestReleaseByTask(KEY)!.project_id, C);
  assert.deepEqual([...new Set(fx.modes)], [null]);
});

/** DEMO-2 (project B) and DEMO-1 (moved B → A) merged into one branch. */
function sharedBranch(name: string, extraCommits: string[] = []) {
  const { repo, shas } = workBranch(name, ["two", "one", ...extraCommits]);
  const fx = releaseFixture(repo, { show: (k) => confirmedShow(k, k === "DEMO-2" ? B : A) });
  const merged = (taskKey: string, sha: string, projectId = B) => {
    const row = insertDone(fx.store, { taskKey, projectId });
    fx.store.setMerged(row.id, { into: "work", sha });
    return row.id;
  };
  merged("DEMO-2", shas[0]!);
  okReview(fx.store, "DEMO-2", shas[0]!);
  merged(KEY, shas[1]!);
  const move = (taskKey = KEY) =>
    fx.store.moveTaskProject({ taskKey, projectId: A, caller: "merge" });
  return { ...fx, shas, merged, move };
}

test("R25: a merge moved to another project still needs its own review in the neighbour's release", async () => {
  for (const reviewed of [true, false]) {
    const fx = sharedBranch(`plug601-r25-${reviewed}`);
    if (reviewed) okReview(fx.store, KEY, fx.shas[1]!);
    assert.equal(fx.move().status, "moved");
    const err = await fx.run("DEMO-2");
    if (reviewed) {
      assert.equal(err.code, AT_AUDIT, err.message);
    } else {
      assert.equal(err.code, "unreviewed-commits");
      assert.match(err.message, /DEMO-1 → /);
    }
  }
});

test("R26: a merge of another repository with the same branch name is skipped; the project's own missing one refuses", async () => {
  const foreign = sharedBranch("plug601-r26a");
  okReview(foreign.store, KEY, foreign.shas[1]!);
  foreign.move();
  foreign.merged("DEMO-3", SHA("d"));
  foreign.move("DEMO-3");
  foreign.merged("DEMO-4", SHA("e"), C);
  assert.equal((await foreign.run("DEMO-2")).code, AT_AUDIT);

  const own = sharedBranch("plug601-r26b");
  own.move();
  own.merged("DEMO-3", SHA("d"));
  const err = await own.run("DEMO-2");
  assert.equal(err.code, "release-refused");
  assert.match(err.message, /DEMO-3/);
});

test("R27: a commit no record explains is still unreviewed-commits", async () => {
  const fx = sharedBranch("plug601-r27", ["stray"]);
  okReview(fx.store, KEY, fx.shas[1]!);
  fx.move();
  const err = await fx.run("DEMO-2");
  assert.equal(err.code, "unreviewed-commits");
  assert.ok(err.message.includes(fx.shas[2]!.slice(0, 7)));
});

// ── Spec gate and graph commands ────────────────────────────────────────

test("R28: an acceptance is recorded under the queue row's project, then the delegation's, then `proj`", async () => {
  const spec = specRepo("plug601-r28");
  const cmd = createCmd();
  for (const [row, own, expected] of [
    [A, B, A],
    [null, B, B],
    [null, null, "proj"],
  ] as const) {
    const store = makeMemStore();
    if (row) insertRow(store, { projectId: row });
    const review = store.insert({
      taskKey: KEY,
      projectId: own ?? undefined,
      coordinatorThreadId: "thr_coord",
      level: "review",
      route: "trusted",
      preset: "p_trusted",
      provider: "claude-code",
      continueFrom: spec.specSha,
      attach: JSON.stringify({
        kind: "spec_review",
        taskKey: KEY,
        repo: await resolveRepoIdentity(cmd, spec.repo),
        baseSha: spec.baseSha,
        headSha: spec.specSha,
        specPaths: ["docs/specs/demo.md"],
      }),
    });
    store.setStatus(review.id, "running");
    store.setStatusIf(review.id, "running", "done", { reviewVerdict: { verdict: "OK", blockers: 0 } });
    const found = await findAcceptedSpecReview({ taskKey: KEY, store, cmd, repoRoot: spec.repo });
    assert.ok(found?.approvalId.startsWith(`appr:${expected}:${KEY}:`), found?.approvalId);
    const saved = await materializeSpecReviewContractOnVerdict({
      store,
      delegation: store.get(review.id)!,
      reviewVerdict: { verdict: "OK", blockers: 0 },
      cmd: { run: (f, a, o) => cmd.run(f, a, { cwd: spec.repo, ...o }) },
      approvalMode: "auto",
      workGraphMode: "shadow",
    });
    assert.equal(saved, true);
    const contract = store.getSpecContract(KEY)!;
    assert.ok(contract.approval_id!.startsWith(`appr:${expected}:${KEY}:`), contract.approval_id!);
    assert.equal(contract.project_id, expected);
  }
});

const GRAPH_COMMANDS = [
  { name: "approve", args: [], rpc: "ownerApprove", input: {} },
  { name: "reject", args: ["--reason", "нет"], rpc: "ownerReject", input: { reason: "нет" } },
  { name: "resume", args: [], rpc: "ownerResume", input: {} },
  { name: "recover-spec-amend", args: [], rpc: "recover-spec-amend", input: {} },
] as const;

test("R29: approve, reject, resume, recover-spec-amend refuse on silence and otherwise work in A", async () => {
  const repoA = makeGitRepo("plug601-r29a");
  const repoB = makeGitRepo("plug601-r29b");
  for (const command of GRAPH_COMMANDS) {
    for (const surface of ["cli", "rpc"] as const) {
      const label = `${command.name}/${surface}`;
      const start = async (answers: boolean) => {
        let h!: Harness;
        h = await createPluginHarness({
          workGraph: "strict",
          coordinatorProject: C,
          projects: [
            { id: A, path: repoA.repo },
            { id: B, path: repoB.repo },
          ],
          onTasksShow: answers ? answersA : silent(() => h.clock),
        });
        insertRow(h.store, { confirmationMode: "manual" });
        h.store.updateTask(KEY, {
          node: "owner_gate",
          status: command.name === "resume" ? "deferred" : "waiting_approval",
          payload: JSON.stringify({ gate_stage: "pre_code", project_id: B, previous_status: "waiting_approval" }),
        });
        const run = async (): Promise<string | null> => {
          if (surface === "rpc") {
            return h.host.harness
              .callRpc(command.rpc, { taskKey: KEY, ...command.input })
              .then(() => null, (e: unknown) => (e as Error).message);
          }
          const res = await cli(h, [command.name, KEY, ...command.args], {
            threadId: undefined, projectId: B, cwd: repoB.repo,
          });
          return res.error ? `${res.error.code}: ${res.error.message}` : null;
        };
        return { h, run };
      };

      const quiet = await start(false);
      const before = [quiet.h.store.getTask(KEY), quiet.h.store.getSpecContract(KEY)];
      assert.match((await quiet.run()) ?? "", /task-project-unavailable|трекер не ответил/, label);
      assert.deepEqual([quiet.h.store.getTask(KEY), quiet.h.store.getSpecContract(KEY)], before, label);
      assert.deepEqual(
        events(quiet.h.store, "task-project.unavailable").map((e) => e.caller),
        [command.name],
      );
      assert.equal(gitCalls(quiet.h).length, 0, label);

      const live = await start(true);
      await live.run();
      const row = live.h.store.getTask(KEY)!;
      assert.deepEqual([row.project_id, row.project_source], [A, "tracker"], label);
      assert.deepEqual(events(live.h.store, "task-project.moved").map((e) => e.caller), [command.name]);
      assert.equal(showCalls(live.h), 1, label);
      for (const call of gitCalls(live.h)) {
        assert.ok(![call.cwd, ...call.args].includes(repoB.repo), `${label}: git in the copy of B`);
      }
    }
  }

  // Without a queue row the refusal is the command's own; nobody is asked.
  const h = await createPluginHarness({ workGraph: "strict", onTasksShow: answersA });
  for (const command of GRAPH_COMMANDS) {
    const res = await cli(h, [command.name, KEY, ...command.args], { threadId: undefined });
    assert.equal(res.error.code, "task-not-found", command.name);
  }
  assert.equal(showCalls(h), 0);
});

test("R29: approve without a copy of project A and cwd in repoB never reads git in repoB or writes its HEAD", async () => {
  const repoB = makeGitRepo("plug601-r29-nocopy-b");
  const gitB = (...args: string[]) =>
    execFileSync("git", ["-C", repoB.repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  mkdirSync(join(repoB.repo, "docs/specs"), { recursive: true });
  writeFileSync(join(repoB.repo, "docs/specs/foreign.md"), "# Foreign spec\n");
  gitB("add", "docs/specs/foreign.md");
  gitB("commit", "-m", "docs: foreign spec");
  const foreignSha = gitB("rev-parse", "HEAD");

  // 1) spec_sha points to a commit in repoB and contract has no spec_path:
  //    resolveApproveContractForTask must not run diff-tree in repoB.
  {
    let h!: Harness;
    h = await createPluginHarness({
      workGraph: "strict",
      coordinatorProject: C,
      projects: [{ id: B, path: repoB.repo }],
      onTasksShow: answersA,
    });
    insertRow(h.store, { confirmationMode: "manual" });
    h.store.updateTask(KEY, {
      node: "owner_gate",
      status: "waiting_approval",
      spec_sha: foreignSha,
      payload: JSON.stringify({ gate_stage: "pre_code", project_id: B }),
    });
    await cli(h, ["approve", KEY], { threadId: undefined, projectId: B, cwd: repoB.repo });
    const row = h.store.getTask(KEY)!;
    assert.deepEqual([row.project_id, row.project_source], [A, "tracker"]);
    for (const call of gitCalls(h)) {
      assert.ok(![call.cwd, ...call.args].includes(repoB.repo), `unexpected git call in repoB: ${JSON.stringify(call)}`);
    }
    assert.notEqual(h.store.getSpecContract(KEY)?.spec_path, "docs/specs/foreign.md");
  }

  // 2) strict mode with behavior_change contract and no spec_sha:
  //    must refuse with spec-gate-violation instead of reading HEAD from repoB.
  {
    let h!: Harness;
    h = await createPluginHarness({
      workGraph: "strict",
      coordinatorProject: C,
      projects: [{ id: B, path: repoB.repo }],
      onTasksShow: answersA,
    });
    insertRow(h.store, { confirmationMode: "manual" });
    h.store.updateTask(KEY, {
      node: "owner_gate",
      status: "waiting_approval",
      spec_sha: null,
      payload: JSON.stringify({ gate_stage: "pre_code", project_id: B }),
    });
    h.store.saveSpecContract({
      taskKey: KEY,
      projectId: B,
      kind: "behavior_change",
      specPath: "docs/specs/demo.md",
      specSha: "",
    });
    const res = await cli(h, ["approve", KEY], { threadId: undefined, projectId: B, cwd: repoB.repo });
    assert.equal(res.error?.code, "spec-gate-violation", JSON.stringify(res));
    assert.equal(h.store.getTask(KEY)!.status, "waiting_approval");
    assert.notEqual(h.store.getSpecContract(KEY)?.spec_sha, foreignSha);
    for (const call of gitCalls(h)) {
      assert.ok(![call.cwd, ...call.args].includes(repoB.repo), `unexpected git call in repoB: ${JSON.stringify(call)}`);
    }
  }

  // 3) shadow mode with behavior_change contract and spec_sha="base":
  //    post-transition branch must not fall back to cwd repoB to resolve HEAD.
  {
    let h!: Harness;
    h = await createPluginHarness({
      workGraph: "shadow",
      coordinatorProject: C,
      projects: [{ id: B, path: repoB.repo }],
      onTasksShow: answersA,
    });
    insertRow(h.store, { confirmationMode: "manual" });
    h.store.updateTask(KEY, {
      node: "code",
      status: "running",
      spec_sha: "base",
      payload: JSON.stringify({ project_id: B }),
    });
    h.store.saveSpecContract({
      taskKey: KEY,
      projectId: B,
      kind: "behavior_change",
      specPath: "docs/specs/demo.md",
      specSha: "base",
    });
    const res = await cli(h, ["approve", KEY], { threadId: undefined, projectId: B, cwd: repoB.repo });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.notEqual(h.store.getSpecContract(KEY)?.spec_sha, foreignSha);
    assert.match(h.store.getSpecContract(KEY)?.spec_sha ?? "", /^sha-/);
    for (const call of gitCalls(h)) {
      assert.ok(![call.cwd, ...call.args].includes(repoB.repo), `unexpected git call in repoB: ${JSON.stringify(call)}`);
    }
  }
});

test("R30: dequeue never waits for the tracker and runs Git only in a copy of the recorded project", async () => {
  for (const surface of ["cli", "rpc"] as const) {
    for (const hasCopy of [true, false]) {
      const own = makeGitRepo("plug601-r30b");
      const foreign = makeGitRepo("plug601-r30x");
      for (const r of [own, foreign]) execFileSync("git", ["-C", r.repo, "branch", "bb/demo-1"]);
      let h!: Harness;
      h = await createPluginHarness({
        workGraph: "strict",
        projects: [
          { id: C, path: foreign.repo },
          ...(hasCopy ? [{ id: B, path: own.repo }] : []),
        ],
        onTasksShow: silent(() => h.clock),
      });
      insertRow(h.store, { branch: "bb/demo-1" });
      const res =
        surface === "cli"
          ? await cli(h, ["dequeue", KEY, "--reason", "не нужно"], {
              threadId: undefined, projectId: C, cwd: foreign.repo,
            })
          : ((await h.host.harness.callRpc("ownerDequeue", { taskKey: KEY, reason: "не нужно" })) as any);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(h.store.getTask(KEY)!.status, "cancelled");
      assert.equal(showCalls(h), 0);
      const calls = gitCalls(h);
      if (hasCopy) {
        assert.ok(calls.length > 0);
        assert.ok(calls.every((c) => c.cwd === own.repo), JSON.stringify(calls));
      } else {
        assert.equal(calls.length, 0);
        assert.ok(h.warnings.some((w) => w.includes(`dequeue ${KEY}`)));
      }
    }
  }
});

// ── Delegation base and public routes ───────────────────────────────────

test("R31: the base accepts merges recorded under any project and refuses an unexplained commit", async () => {
  const { repo } = makeGitRepo("plug601-r31");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (name: string) => {
    writeFileSync(join(repo, name), `${name}\n`);
    git("add", ".");
    git("commit", "-q", "-m", name);
    return git("rev-parse", "HEAD");
  };
  const store = makeMemStore();
  for (const [taskKey, projectId] of [["DEMO-2", A], ["DEMO-3", B]] as const) {
    const row = insertDone(store, { taskKey, projectId });
    store.setMerged(row.id, { into: "main", sha: commit(taskKey) });
  }
  const base = () =>
    delegateBase(
      {
        store,
        cmd: createCmd(),
        bbCli: {
          run: async () =>
            ok([{ id: A, sources: [{ type: "local_path", path: repo, isDefault: true, hostId: "host_1" }] }]),
        },
        localHostId: () => "host_1",
      },
      { projectId: A, hostId: "host_1", baseBranchName: null, from: "main", taskKey: KEY },
    );
  assert.ok(!("refuse" in (await base())), JSON.stringify(await base()));
  commit("stray");
  const refused = await base();
  assert.ok("refuse" in refused && /from-unpublished/.test(refused.refuse), JSON.stringify(refused));
});

const withSandbox = async (on: boolean, fn: () => Promise<void>) => {
  setSandboxImplementedOverrideForTests(on);
  try {
    await fn();
  } finally {
    setSandboxImplementedOverrideForTests(undefined);
    registerSandboxProber(null);
  }
};

test("R32: `public` opens only for a task the tracker confirmed and the records agree with", async () => {
  const repo = makeGitRepo("plug601-r32");
  for (const on of [false, true]) {
    await withSandbox(on, async () => {
      const probe = () =>
        registerSandboxProber(on ? async () => ({ available: true }) : null, { localHostId: "host_1" });
      const run = async (state: "moved" | "postponed" | "silent") => {
        let h!: Harness;
        h = await createPluginHarness({
          policy: basePolicy({ publicProjects: [A] }),
          coordinatorProject: A,
          threads: {
            thr_coord: {
              id: "thr_coord", projectId: A, environmentId: "env_1", parentThreadId: null,
              environment: { projectId: A, hostId: "host_1", path: repo.repo, isGitRepo: true, status: "ready" },
            },
          },
          envs: { env_1: { id: "env_1", path: repo.repo } },
          projects: [{ id: A, path: repo.repo, remote: repo.remote }],
          onTasksShow: state === "silent" ? silent(() => h.clock) : answersA,
        });
        probe();
        insertRow(h.store);
        if (state === "postponed") holdMove(h.store, KEY);
        const res = await cli(h, ["delegate", KEY, "--level", "pubonly", "--no-code"]);
        return { res, h };
      };
      const moved = await run("moved");
      if (on) {
        assert.equal(moved.res.route, "pub", JSON.stringify(moved.res));
      } else {
        assert.ok(
          !(moved.res.error?.details?.reasons ?? []).includes("private-project"),
          JSON.stringify(moved.res),
        );
      }
      const postponed = await run("postponed");
      assert.ok(postponed.res.error.details.reasons.includes("private-project"), JSON.stringify(postponed.res));
      const quiet = await run("silent");
      assert.equal(quiet.res.error.code, "task-project-unavailable");
      for (const { h } of [postponed, quiet]) assert.equal(h.spawnCalls.length, 0);
    });
  }
  // run-queue: the row's project disagrees with the answer.
  await withSandbox(true, async () => {
    for (const projectId of [A, B]) {
      registerSandboxProber(async () => ({ available: true }), { localHostId: "host_1" });
      const store = makeMemStore();
      insertRow(store, { projectId, route: "simple" });
      const load = parsePolicy(
        JSON.stringify({
          version: 1,
          publicProjects: [A],
          levels: { simple: { chain: ["pub"] } },
          routes: { pub: { preset: "p_public", provider: "acp-opencode" } },
        }),
        new Set(["p_public"]),
      );
      const dispatched: unknown[] = [];
      await runRunQueue({
        store,
        policy: load.policy,
        routePolicy: () => load,
        bbCli: {
          run: async (args: string[]) =>
            args[1] === "preset"
              ? ok({ preset: { ...TRUSTED_PRESET, name: "p_public", providerId: "acp-opencode", modelId: "m" } })
              : answersA(args[2]!),
        },
        workGraphMode: "strict",
        repoRoot: repo.repo,
        cmd: createCmd(),
        dispatchNode: async (...a: unknown[]) => void dispatched.push(a),
      } as never);
      const last = store.listTransitions(KEY).at(-1);
      if (projectId === B) {
        assert.equal(store.getTask(KEY)!.status, "blocked", JSON.stringify(last));
        assert.equal(dispatched.length, 0);
      } else {
        assert.notEqual(store.getTask(KEY)!.status, "blocked", JSON.stringify(last));
      }
    }
  });
});

// ── Watchdog ────────────────────────────────────────────────────────────

const ROUTES = {
  r0: { preset: "p_trusted", provider: "claude-code", trust: "trusted-cloud" },
  pub: { preset: "p_public", provider: "acp-opencode" },
  safe: { preset: "p_trusted", provider: "claude-code", trust: "trusted-cloud" },
  last: { preset: "p_trusted", provider: "claude-code", trust: "trusted-cloud" },
};
const chainPolicy = (chain: string[], routes: Record<string, unknown> = {}) =>
  basePolicy({
    publicProjects: [A],
    levels: { simple: { chain, autoFallback: true } },
    routes: { ...ROUTES, ...routes },
  });

type WdHarness = ReturnType<typeof makeWatchdogHarness>;

/** A watchdog whose tracker is switched by hand; every read costs time. */
function watchdog(
  policyText: string,
  extra: Partial<Parameters<typeof makeWatchdogHarness>[0]> = {},
) {
  const tracker = {
    answer: null as ((key: string) => BbCliResult) | null,
    asked: [] as { key: string; timeoutMs?: number }[],
  };
  const h: WdHarness = makeWatchdogHarness({
    policyText,
    onTasksShow: (key, _i, timeoutMs) => {
      tracker.asked.push({ key, timeoutMs });
      if (tracker.answer) return tracker.answer(key);
      h.clock.advance(timeoutMs ?? 10_000);
      return timeoutResult();
    },
    ...extra,
  });
  return { h, tracker };
}

function running(
  store: DelegationStore,
  over: Partial<Parameters<DelegationStore["insert"]>[0]> = {},
  threadId = "thr_demo_1",
): number {
  const row = store.insert({
    taskKey: KEY,
    projectId: B,
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r0",
    preset: "p_trusted",
    provider: "claude-code",
    round: 1,
    noCode: true,
    ...over,
  });
  store.setThreadInfo(row.id, threadId);
  store.setStatus(row.id, "running");
  return row.id;
}

const fail = (h: WdHarness, threadId = "thr_demo_1") =>
  h.wd.onThreadFailed({ id: threadId, status: "error" }, "boom");
const successor = (store: DelegationStore, id: number, taskKey = KEY) =>
  store.delegationsByTask(taskKey).find((d) => d.reissue_of === id);
const unavailable = (store: DelegationStore) => events(store, "task-project.unavailable");

function assertWaiting(h: WdHarness, id: number): void {
  const row = h.store.get(id)!;
  assert.equal(row.status, "dispatching");
  assert.equal(row.thread_id, null);
  assert.equal(row.retry_count, 0);
  assert.ok(row.queued_at != null && h.store.hasQueueClaim(row));
  assert.ok(h.store.taskProjectWait(row));
  assert.equal(h.store.heldGroups(h.clock.now()).size, 0);
}

test("R33: a moved reissue takes A's policy and chain and never goes public; a new delegation may", async () => {
  const repo = makeGitRepo("plug601-r33");
  await withSandbox(true, async () => {
    for (const withRow of [false, true]) {
      const policyA = chainPolicy(["r0", "pub", "safe", "last"]);
      const { h, tracker } = watchdog(chainPolicy(["r0"]), {
        policyByProject: { [A]: policyA, [B]: chainPolicy(["r0"]) },
        coordinatorProject: A,
        projects: [{ id: A, path: repo.repo }],
      });
      registerSandboxProber(async () => ({ available: true }), { localHostId: "host_1" });
      tracker.answer = answersA;
      if (withRow) insertRow(h.store);
      const first = running(h.store);
      await fail(h);
      const second = successor(h.store, first)!;
      assert.deepEqual([second?.project_id, second?.route], [A, "safe"], `withRow=${withRow}`);
      assert.equal(h.store.get(first)!.project_id, A);
      assert.equal(events(h.store, "task-project.moved")[0].caller, "watchdog");

      // The chain remembers: `pub` is still closed for the next reissue.
      await fail(h, h.store.get(second.id)!.thread_id!);
      const third = successor(h.store, second.id)!;
      assert.equal(third.route, "last");
      assert.ok(h.spawnCalls.every((c) => c.projectId === A));

      h.store.setStatus(third.id, "done");
      const load = parsePolicy(policyA, new Set(["p_trusted", "p_public"]));
      h.store.setThreadRole("thr_coord", "orchestrator", "owner");
      const fresh = await runDelegate(
        {
          taskKey: KEY, level: "simple", route: "pub", noCode: true,
          caller: { threadId: "thr_coord", parentThreadId: null, title: null, originPluginId: null, projectId: A },
        },
        {
          ...h.stepsDeps,
          loadPolicy: async () => load,
          probes: {
            delegationByThreadId: () => undefined,
            hasFreshDispatching: () => false,
            roleByThreadId: () => "orchestrator",
          },
        } as unknown as DelegateDeps,
      );
      assert.deepEqual([fresh.route, fresh.status], ["pub", "running"]);
    }
  });
});

test("R34: silence at selection with only `public` left keeps the outcome undecided; the answer decides it", async () => {
  const { h, tracker } = watchdog(chainPolicy(["r0", "pub"]));
  const id = running(h.store);
  await fail(h);
  for (let tick = 0; tick < 12; tick++) {
    const row = h.store.get(id)!;
    assert.equal(row.status, "failed");
    assert.equal(row.retry_count, 0);
    assert.ok(h.store.findSetupError(row, "reissue-decision-pending"));
    assert.equal(h.store.findSetupError(row, "chain-exhausted"), undefined);
    assert.equal(h.store.findSetupError(row, "retry-exhausted"), undefined);
    assert.equal(h.store.delegationsByTask(KEY).length, 1);
    await h.wd.reconcile();
  }
  assert.equal(h.sent.length, 0);
  assert.equal(unavailable(h.store).length, 1);

  // A private task: the ordinary decision is «no admissible route».
  tracker.answer = (k) => confirmedShow(k, B);
  await h.wd.reconcile();
  const closed = h.store.get(id)!;
  assert.match(h.store.findSetupError(closed, "chain-exhausted")!.message, /^not-reissuable@/);
  assert.equal(h.store.taskProjectWait(closed), null);
  assert.equal(h.sent.length, 1);

  // A trusted route that comes back during the wait is taken without the tracker.
  const second = watchdog(chainPolicy(["r0", "pub", "safe"]));
  second.h.store.hold("safe", second.h.clock.now() + 60_000, "quota");
  const waiting = running(second.h.store);
  await fail(second.h);
  assert.equal(successor(second.h.store, waiting), undefined);
  second.h.clock.advance(120_000);
  await second.h.wd.reconcile();
  assert.equal(successor(second.h.store, waiting)!.route, "safe");
});

test("R35: silence at launch parks the row on every path; the answer gives exactly one thread", async () => {
  const busy = { r0: { ...ROUTES.r0, maxActive: 1, routeBusyWaitSeconds: 60 } };
  const paths: Record<string, (h: WdHarness) => Promise<number>> = {
    reissue: async (h) => {
      const id = running(h.store);
      await fail(h);
      return successor(h.store, id)!.id;
    },
    "queue retry": async (h) => {
      const id = running(h.store);
      h.store.setStatus(id, "done");
      const row = h.store.insert({
        taskKey: KEY, projectId: B, coordinatorThreadId: "thr_coord", level: "simple",
        route: "safe", preset: "p_trusted", provider: "claude-code", noCode: true,
      });
      h.store.setQueuedAt(row.id, h.clock.now());
      await h.wd.reconcile();
      return row.id;
    },
    threadless: async (h) => {
      const id = running(h.store);
      h.store.setStatus(id, "failed");
      const row = h.store.reissue(id, {
        route: "safe", preset: "p_trusted", provider: "claude-code", projectId: B,
      })!;
      h.clock.advance(10 * 60_000);
      await h.wd.reconcile();
      return row.id;
    },
    "chain advance": async (h) => {
      running(h.store, { taskKey: "DEMO-9" }, "thr_demo_9");
      const row = h.store.insert({
        taskKey: KEY, projectId: B, coordinatorThreadId: "thr_coord", level: "simple",
        route: "r0", preset: "p_trusted", provider: "claude-code", noCode: true,
      });
      h.store.setQueuedAt(row.id, h.clock.now() - 600_000);
      // The launch read answers, the read of the advance does not.
      let n = 0;
      const live = h.taskShowCalls.length;
      const original = h.stepsDeps.bbCli.run;
      h.stepsDeps.bbCli.run = async (args, o) => {
        if (args[1] !== "show" || args[0] !== "tasks") return original(args, o);
        return n++ < 2 ? confirmedShow(args[2]!, B) : original(args, o);
      };
      await h.wd.reconcile();
      h.stepsDeps.bbCli.run = original;
      assert.ok(h.taskShowCalls.length >= live);
      return row.id;
    },
  };
  for (const [name, start] of Object.entries(paths)) {
    for (const pack of name === "chain advance" ? [false] : [false, true]) {
      const { h, tracker } = watchdog(
        chainPolicy(["r0", "safe"], name === "chain advance" ? busy : {}),
        { threadStatus: (id) => (id === "thr_demo_1" ? "error" : "active") },
      );
      if (pack) {
        const { revId } = installTestPack(h.store, "pack-r35", "*", { extends: "auditor", git: "none" });
        const insert = h.store.insert.bind(h.store);
        h.store.insert = (input) =>
          insert({
            ...input,
            rolePack: { packId: "pack-r35", rev: revId, baseSha: SHA("a"), targetUrl: null, targetBranch: null },
          });
      }
      const id = await start(h);
      const label = `${name}, pack=${pack}`;
      assertWaiting(h, id);
      assert.equal(h.spawnCalls.length, 0, label);
      assert.deepEqual(unavailable(h.store).map((e) => e.caller), ["watchdog"], label);
      assert.equal(h.sent.length, 0, label);
      await h.wd.reconcile();
      assertWaiting(h, id);

      if (name === "chain advance") h.store.setStatus(h.store.delegationsByTask("DEMO-9")[0]!.id, "done");
      tracker.answer = (k) => confirmedShow(k, B);
      await h.wd.reconcile();
      const row = h.store.get(id)!;
      assert.equal(row.status, "running", `${label}: ${row.setup_errors}`);
      assert.equal(h.store.taskProjectWait(row), null, label);
      assert.equal(h.spawnCalls.length, 1, label);
      await h.wd.reconcile();
      assert.equal(h.spawnCalls.length, 1, label);
    }
  }
});

test("R36: the silence is not charged to the busy-route wait, and a waiting row holds no route", async () => {
  const { h, tracker } = watchdog(
    chainPolicy(["safe", "last"], { safe: { ...ROUTES.safe, maxActive: 1, routeBusyWaitSeconds: 60 } }),
    { threadStatus: () => "active" },
  );
  const old = running(h.store);
  h.store.setStatus(old, "failed");
  const row = h.store.reissue(old, {
    route: "safe", preset: "p_trusted", provider: "claude-code", projectId: B,
  })!;
  h.clock.advance(10 * 60_000);
  await h.wd.reconcile();
  assertWaiting(h, row.id);
  const parkedAt = h.store.get(row.id)!.queued_at!;

  // Another task takes the free slot past the waiting row.
  const other = h.store.insert({
    taskKey: "DEMO-9", projectId: B, coordinatorThreadId: "thr_coord", level: "simple",
    route: "safe", preset: "p_trusted", provider: "claude-code", noCode: true,
  });
  tracker.answer = (k) => (k === "DEMO-9" ? confirmedShow(k, B) : timeoutResult());
  assert.equal((await dispatchToRoute(other, {}, h.stepsDeps)).status, "running");

  h.clock.advance(5 * 60_000);
  tracker.answer = (k) => confirmedShow(k, B);
  await h.wd.reconcile();
  const queued = h.store.get(row.id)!;
  assert.deepEqual([queued.status, queued.route], ["dispatching", "safe"]);
  assert.ok(queued.queued_at! > parkedAt + 60_000);
  assert.equal(h.store.taskProjectWait(queued), null);

  h.store.setStatus(other.id, "done");
  await h.wd.reconcile();
  assert.deepEqual(
    [h.store.get(row.id)!.status, h.store.get(row.id)!.route],
    ["running", "safe"],
  );
});

test("R37: nine minutes of silence say nothing, eleven say it once", async () => {
  for (const chain of [["r0", "safe"], ["r0", "pub"]]) {
    const { h } = watchdog(chainPolicy(chain));
    const id = running(h.store);
    await fail(h);
    const waiting = successor(h.store, id)?.id ?? id;
    const since = h.store.taskProjectWait(h.store.get(waiting)!)!.since;
    const tickAt = async (minutes: number) => {
      h.clock.advance(since + minutes * 60_000 - h.clock.now());
      await h.wd.reconcile();
    };
    await tickAt(5);
    await tickAt(9);
    assert.equal(h.sent.length, 0);
    await tickAt(11);
    await tickAt(12);
    await tickAt(30);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]!.text, new RegExp(`11 мин.*DEMO-1.*bb orchestrator cancel ${waiting}`));
    assert.equal(h.comments.length, 0);
    assert.equal(unavailable(h.store).length, 1);
  }
});

test("R38: one tick spends at most 20 s on five waiting rows, three ticks ask about all", async () => {
  const { h, tracker } = watchdog(chainPolicy(["r0", "safe"]));
  const keys = [1, 2, 3, 4, 5].map((n) => `DEMO-${n}`);
  for (const [i, taskKey] of keys.entries()) {
    running(h.store, { taskKey }, `thr_demo_${i + 1}`);
    await fail(h, `thr_demo_${i + 1}`);
  }
  tracker.asked.length = 0;
  const seen = new Set<string>();
  for (let tick = 0; tick < 3; tick++) {
    const from = tracker.asked.length;
    const start = h.clock.now();
    await h.wd.reconcile();
    assert.ok(h.clock.now() - start <= 20_000);
    const asked = tracker.asked.slice(from);
    assert.equal(asked.length, 2);
    assert.ok(asked.every((a) => a.timeoutMs === 10_000));
    for (const { key } of asked) seen.add(key);
  }
  assert.deepEqual([...seen].sort(), keys);
});

test("R39: cancel, a newer delegation, not-found and a restart", async () => {
  // cancel: the queue mark proves there is no thread
  {
    const { h } = watchdog(chainPolicy(["r0", "safe"]));
    const id = running(h.store);
    await fail(h);
    const waiting = successor(h.store, id)!;
    assert.equal(h.store.cancelQueuedPreSpawn(waiting.id, "cli", { selfCancel: true }), true);
    const row = h.store.get(waiting.id)!;
    assert.equal(row.status, "cancelled");
    assert.equal(h.store.taskProjectWait(row), null);
  }
  // a newer delegation closes the old undecided chain without a word
  {
    const { h, tracker } = watchdog(chainPolicy(["r0", "pub"]), {
      threadStatus: (id) => (id === "thr_demo_1" ? "error" : "active"),
    });
    const id = running(h.store);
    await fail(h);
    running(h.store, { round: 2 }, "thr_demo_2");
    tracker.asked.length = 0;
    await h.wd.reconcile();
    const row = h.store.get(id)!;
    assert.match(h.store.findSetupError(row, "chain-exhausted")!.message, /^manual-active@/);
    assert.equal(h.store.taskProjectWait(row), null);
    assert.equal(tracker.asked.length, 0);
    assert.equal(h.sent.length, 0);
  }
  // not-found ends both kinds of wait with one line
  for (const chain of [["r0", "safe"], ["r0", "pub"]]) {
    const { h, tracker } = watchdog(chainPolicy(chain));
    const id = running(h.store);
    await fail(h);
    const waiting = successor(h.store, id)?.id ?? id;
    tracker.answer = () => notFoundResult();
    await h.wd.reconcile();
    await h.wd.reconcile();
    const row = h.store.get(waiting)!;
    assert.equal(row.status, "failed");
    assert.match(h.store.findSetupError(row, "chain-exhausted")!.message, /^not-reissuable@/);
    assert.equal(h.store.taskProjectWait(row), null);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]!.text, /task-not-found/);
    assert.equal(h.comments.length, 0);
    assert.equal(h.spawnCalls.length, 0);
  }
  // restart: the wait lives in the row, a second watchdog continues it
  {
    const { h, tracker } = watchdog(chainPolicy(["r0", "safe"]), {
      threadStatus: (id) => (id === "thr_demo_1" ? "error" : "active"),
    });
    const id = running(h.store);
    await fail(h);
    const waiting = successor(h.store, id)!.id;
    const load = parsePolicy(chainPolicy(["r0", "safe"]), new Set(["p_trusted", "p_public"]));
    const restarted = createWatchdog({
      store: h.store,
      bbCli: h.stepsDeps.bbCli,
      threads: h.stepsDeps.threads as never,
      loadPolicy: async () => load,
      dispatch: (row, o) => dispatchToRoute(row, o ?? {}, h.stepsDeps),
      finalize: async () => ({ status: "running", setupErrors: [] }),
      retrySetup: async () => [],
      enqueue: async (fn) => fn(),
      now: h.clock.now,
      sleep: h.clock.sleep,
    });
    await restarted.reconcile();
    assertWaiting(h, waiting);
    assert.equal(unavailable(h.store).length, 1);
    tracker.answer = (k) => confirmedShow(k, B);
    await restarted.reconcile();
    await restarted.reconcile();
    assert.equal(h.store.get(waiting)!.status, "running");
    assert.equal(h.spawnCalls.length, 1);
  }
});

test("R40: a coordinator's delegate still refuses on silence; release-audit never asks for the project", async () => {
  let h!: Harness;
  h = await createPluginHarness({ onTasksShow: silent(() => h.clock) });
  insertRow(h.store);
  const res = await cli(h, ["delegate", KEY, "--level", "simple", "--no-code"]);
  assert.equal(res.error.code, "task-project-unavailable");
  assert.equal(h.store.delegationsByTask(KEY).length, 0);
  assert.equal(h.store.getTask(KEY)!.project_id, B);

  const { h: wd, tracker } = watchdog(
    basePolicy({
      levels: { "release-audit": { chain: ["r0", "safe"], autoFallback: true } },
      routes: ROUTES,
    }),
  );
  const id = running(wd.store, { level: "release-audit" });
  await fail(wd);
  assert.equal(tracker.asked.length, 0);
  assert.equal(wd.store.taskProjectWait(wd.store.get(id)!), null);
  assert.equal(unavailable(wd.store).length, 0);
});

// ── Removed names ───────────────────────────────────────────────────────

test("the old resolvers are gone and no command falls back to the caller's project", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = [
    join(root, "server.ts"),
    ...(readdirSync(join(root, "src"), { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts"))
      .map((f) => join(root, "src", f)),
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /resolveTaskProjectId|healTaskProject|canHealTaskProjectHistory/, file);
    assert.doesNotMatch(text, /\?\?\s*(?:ctx|input\.caller|params\.caller)\.projectId/, file);
  }
});

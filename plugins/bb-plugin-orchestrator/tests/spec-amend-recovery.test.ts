// Regression tests for PLUG-480 §31.9: recovery of a post-code spec amendment
// when task_queue.result_sha was lost.

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import type { CmdRunner } from "../src/cmd.js";
import { DelegationStore, MIGRATIONS, type TaskQueueRow } from "../src/store.js";
import { parsePolicy, type Policy } from "../src/policy.js";
import {
  findVerifiedCodeTip,
  inspectSpecReviewRange,
  isAdmissibleAmendBase,
  materializeSpecReviewContractOnVerdict,
  resolveRepoIdentity,
  resolveSpecAmendBaselineSha,
} from "../src/spec-gate.js";
import { recoverSpecAmendState, specAmendNextStep } from "../src/spec-amend-recovery.js";
import { runReject, runResume, runRunQueue } from "../src/workgraph.js";

const POLICY: Policy = parsePolicy(JSON.stringify({
  version: 1,
  levels: {
    complex: { chain: ["complex"] },
    spec: { role: "spec", chain: ["spec"] },
    review: { role: "auditor", chain: ["review"] },
  },
  routes: {
    complex: { preset: "complex", provider: "p" },
    spec: { preset: "spec", provider: "p" },
    review: { preset: "review", provider: "p" },
  },
})).policy!;

function gitRepo(prefix = "plug480-"): {
  dir: string;
  run: (args: string[]) => string;
  cmd: CmdRunner;
} {
  const dir = makeTempDir(prefix);
  const run = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  run(["init", "-q", "-b", "main"]);
  run(["config", "user.name", "Tester"]);
  run(["config", "user.email", "test@test.local"]);
  const cmd: CmdRunner = {
    run: async (file, args, opts) => {
      try {
        const stdout = execFileSync(file, args, {
          cwd: opts?.cwd ?? dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { exitCode: 0, stdout, stderr: "" };
      } catch (e: any) {
        return {
          exitCode: e.status ?? 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? "",
        };
      }
    },
  };
  return { dir, run, cmd };
}

function commitFile(run: (args: string[]) => string, dir: string, file: string, text: string, message: string): string {
  mkdirSync(join(dir, file.split("/").slice(0, -1).join("/") || "."), { recursive: true });
  writeFileSync(join(dir, file), text);
  run(["add", file]);
  run(["commit", "-qm", message]);
  return run(["rev-parse", "HEAD"]).trim();
}

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.exec(migration);
  return new DelegationStore(db);
}

function addTask(
  store: DelegationStore,
  key: string,
  payload: Record<string, unknown> = {},
  opts: { node?: string; status?: string; resultSha?: string | null } = {},
): TaskQueueRow {
  store.insertTask({
    taskKey: key,
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
    confirmationMode: "auto",
    payload: JSON.stringify(payload),
  });
  store.updateTask(key, {
    node: (opts.node ?? "spec") as any,
    status: (opts.status ?? "running") as any,
    result_sha: opts.resultSha ?? null,
  } as any);
  return store.getTask(key)!;
}

function addDoneDelegation(
  store: DelegationStore,
  key: string,
  level: string,
  resultSha: string,
  at: number,
): number {
  const row = store.insert({
    taskKey: key,
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    level,
    route: level,
    preset: level,
    provider: "p",
    now: at,
  });
  store.setStatus(row.id, "running");
  store.setStatusIf(row.id, "running", "done");
  (store as any).db.prepare(
    "UPDATE delegations SET result_sha = ?, created_at = ?, updated_at = ?, finished_at = ? WHERE id = ?",
  ).run(resultSha, at, at, at, row.id);
  return row.id;
}

function fixtureWithCode(key = "PLUG-480T") {
  const { dir, run, cmd } = gitRepo();
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: accepted spec");
  run(["checkout", "-qb", "task-code", s1]);
  const c = commitFile(run, dir, "src/code.ts", "export const c = 1;\n", "feat: code tip");
  run(["checkout", "-q", "main"]);
  const m = commitFile(run, dir, "docs/specs/MAIN.md", "main without code\n", "docs: main after S1");
  const store = makeStore();
  store.saveSpecContract({
    taskKey: key,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    specSha: s1,
    approvalId: "appr:test",
  });
  return { dir, run, cmd, store, key, s1, c, m };
}

test("PLUG-480 acceptance 1: lost result_sha is recovered from a done code delegation", async () => {
  const fx = fixtureWithCode("PLUG-480-1");
  addTask(fx.store, fx.key, { previous_spec_sha: fx.s1 }, { resultSha: null });
  const delegationId = addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  const task = fx.store.getTask(fx.key)!;
  const tip = await findVerifiedCodeTip(fx.store, fx.cmd, fx.dir, task, POLICY);
  assert.deepEqual(tip, {
    ok: true,
    sha: fx.c,
    source: "delegation",
    delegationId,
    candidates: [fx.c],
  });
});

test("PLUG-480 acceptance 2: the ancestry maximum wins over spec_amended_sha in both directions", async () => {
  const { dir, run, cmd } = gitRepo("plug480-max-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: accepted spec");
  run(["checkout", "-qb", "a", s1]);
  const a = commitFile(run, dir, "src/a.ts", "export const a = 1;\n", "feat: a");
  const c2 = commitFile(run, dir, "src/c2.ts", "export const c2 = 1;\n", "feat: c2");
  const store = makeStore();
  const key = "PLUG-480-2";
  store.saveSpecContract({ taskKey: key, projectId: "proj_test", kind: "behavior_change", specSha: s1, approvalId: "appr:test" });
  addTask(store, key, { spec_amended_sha: a }, { resultSha: null });
  addDoneDelegation(store, key, "complex", c2, 1000);
  let tip = await findVerifiedCodeTip(store, cmd, dir, store.getTask(key)!, POLICY);
  assert.equal(tip.ok, true);
  if (tip.ok) assert.equal(tip.sha, c2);

  // Reverse order: the amendment commit itself is the newer descendant and wins.
  const key2 = "PLUG-480-2R";
  store.saveSpecContract({ taskKey: key2, projectId: "proj_test", kind: "behavior_change", specSha: s1, approvalId: "appr:test" });
  addTask(store, key2, { spec_amended_sha: c2 }, { resultSha: null });
  addDoneDelegation(store, key2, "complex", a, 2000);
  tip = await findVerifiedCodeTip(store, cmd, dir, store.getTask(key2)!, POLICY);
  assert.equal(tip.ok, true);
  if (tip.ok) assert.equal(tip.sha, c2);
});

test("PLUG-480 acceptance 3: divergent tips are ambiguous; --code-tip selects and a non-candidate is invalid", async () => {
  const { dir, run, cmd } = gitRepo("plug480-diverge-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: accepted spec");
  run(["checkout", "-qb", "a", s1]);
  const a = commitFile(run, dir, "src/a.ts", "export const a = 1;\n", "feat: a");
  run(["checkout", "-qb", "c2", s1]);
  const c2 = commitFile(run, dir, "src/c2.ts", "export const c2 = 1;\n", "feat: c2");
  const store = makeStore();
  const key = "PLUG-480-3";
  store.saveSpecContract({ taskKey: key, projectId: "proj_test", kind: "behavior_change", specSha: s1, approvalId: "appr:test" });
  addTask(store, key, { pre_spec_amend_sha: s1, previous_spec_sha: s1 }, { resultSha: null });
  addDoneDelegation(store, key, "complex", a, 1000);
  addDoneDelegation(store, key, "complex", c2, 2000);
  const stuck = store.getTask(key)!;
  const tip = await findVerifiedCodeTip(store, cmd, dir, stuck, POLICY);
  assert.equal(tip.ok, false);
  if (!tip.ok) {
    assert.equal(tip.reason, "ambiguous");
    assert.deepEqual(new Set(tip.candidates), new Set([a, c2]));
  }

  const invalid = await recoverSpecAmendState(
    { store, cmd, repoRoot: dir, policy: POLICY, mode: "shadow", now: () => 5000 },
    stuck,
    { actor: "test", codeTip: s1 },
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.reason, "code-tip-invalid");

  const recovered = await recoverSpecAmendState(
    { store, cmd, repoRoot: dir, policy: POLICY, mode: "shadow", now: () => 5000 },
    stuck,
    { actor: "test", codeTip: c2 },
  );
  assert.equal(recovered.ok, true);
  if (recovered.ok) {
    assert.equal(recovered.outcome, "recovered");
    assert.equal(recovered.task.result_sha, c2);
    const payload = JSON.parse(recovered.task.payload ?? "{}");
    assert.equal(payload.pre_spec_amend_sha, c2);
    assert.equal(payload.spec_amend_code_tip.sha, c2);
    assert.deepEqual(payload.spec_amend_code_tip.rejected, [a]);
  }
  const selectionTransition = store.listTransitions(key).find((row) => row.reason === "spec-amend-code-tip-selected");
  assert.ok(selectionTransition, "human code-tip selection must keep its safety-critical audit reason");
  assert.ok(!store.listTransitions(key).some((row) => row.reason === "spec-amend-base-recovered"));
  const selectionAudit = JSON.parse(selectionTransition!.payload ?? "{}");
  assert.equal(selectionAudit.event, "spec_amend_code_tip_selected");
  assert.equal(selectionAudit.validation_outcome, "recovered");
  assert.equal(selectionAudit.recovery_event, "spec_amend_recovered");
  assert.equal(selectionAudit.invalid_pre_spec_amend_sha, s1);
  assert.equal(selectionAudit.recovered_pre_spec_amend_sha, c2);
});

test("PLUG-480 review regression: --code-tip keeps its audit reason when the selected cycle is already valid", async () => {
  const { dir, run, cmd } = gitRepo("plug480-diverge-valid-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: accepted spec");
  run(["checkout", "-qb", "a", s1]);
  const a = commitFile(run, dir, "src/a.ts", "export const a = 1;\n", "feat: a");
  run(["checkout", "-qb", "c2", s1]);
  const c2 = commitFile(run, dir, "src/c2.ts", "export const c2 = 1;\n", "feat: c2");
  const store = makeStore();
  const taskRef = "PLUG-480-VALID-TIP";
  addTask(store, taskRef, { pre_spec_amend_sha: c2, previous_spec_sha: s1 }, { resultSha: null });
  store.saveSpecContract({ taskKey: taskRef, projectId: store.getTask(taskRef)!.project_id, kind: "behavior_change", specSha: s1, approvalId: "appr:test" });
  addDoneDelegation(store, taskRef, "complex", a, 1000);
  addDoneDelegation(store, taskRef, "complex", c2, 2000);

  const res = await recoverSpecAmendState(
    { store, cmd, repoRoot: dir, policy: POLICY, mode: "shadow", now: () => 5000 },
    store.getTask(taskRef)!,
    { actor: "test", codeTip: c2 },
  );

  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.outcome, "already-valid");
  const row = store.listTransitions(taskRef).find((transition) => transition.reason === "spec-amend-code-tip-selected");
  assert.ok(row, "explicit human selection must be audited even when validation is already-valid");
  assert.ok(!store.listTransitions(taskRef).some((transition) => transition.reason === "spec-amend-base-recovered"));
  const audit = JSON.parse(row!.payload ?? "{}");
  assert.equal(audit.event, "spec_amend_code_tip_selected");
  assert.equal(audit.validation_outcome, "already-valid");
  assert.equal(audit.recovery_event, undefined);
});

test("PLUG-480 review regression: production opening picks newer done delegation C2 over stale task.result_sha A", async () => {
  const { dir, run, cmd } = gitRepo("plug480-open-c2-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: accepted spec");
  const a = commitFile(run, dir, "src/a.ts", "export const a = 1;\n", "feat: old code tip");
  const c2 = commitFile(run, dir, "src/c2.ts", "export const c2 = 1;\n", "feat: newer code tip");
  const store = makeStore();
  const key = "PLUG-480-OPEN-C2";
  addTask(store, key, { previous_spec_sha: s1 }, {
    node: "review",
    status: "running",
    resultSha: a,
  });
  store.saveSpecContract({ taskKey: key, projectId: store.getTask(key)!.project_id, kind: "behavior_change", specSha: s1, approvalId: "appr:test" });
  addDoneDelegation(store, key, "complex", c2, 2000);

  const res = await runReject(key, "spec", "spec amendment", {
    store,
    ctx: { threadId: store.getTask(key)!.coordinator_thread_id } as any,
    workGraphMode: "strict",
    policy: POLICY,
    cmd,
    repoRoot: dir,
    now: () => 7000,
  });
  const payload = JSON.parse(res.task.payload ?? "{}");
  assert.equal(res.task.node, "spec");
  assert.equal(payload.pre_spec_amend_sha, c2);
});

test("PLUG-480 review regression: production resume without repoRoot refuses before CAS and changes nothing", async () => {
  const fx = fixtureWithCode("PLUG-480-NO-REPO");
  addTask(fx.store, fx.key, { previous_spec_sha: fx.s1 }, {
    node: "review",
    status: "blocked",
    resultSha: fx.c,
  });
  const before = fx.store.getTask(fx.key)!;
  const beforeTransitions = fx.store.listTransitions(fx.key).length;
  const hadThreadId = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const err = await runResume(fx.key, "spec", {
      store: fx.store,
      ctx: {} as any,
      workGraphMode: "strict",
      policy: POLICY,
    }).then(() => null, (e) => e as any);
    assert.equal(err?.code, "git-error");
  } finally {
    if (hadThreadId === undefined) delete process.env.BB_THREAD_ID;
    else process.env.BB_THREAD_ID = hadThreadId;
  }
  assert.deepEqual(fx.store.getTask(fx.key), before);
  assert.equal(fx.store.listTransitions(fx.key).length, beforeTransitions);
});

test("PLUG-480 acceptance 4: pre-S1 candidates are dropped and git timeout is fail-closed", async () => {
  const fx = fixtureWithCode("PLUG-480-4");
  // A commit before S1: branch the root commit, then make the task's only candidate there.
  fx.run(["checkout", "-qb", "before-s1", `${fx.s1}^`]);
  const before = commitFile(fx.run, fx.dir, "src/old.ts", "old\n", "old code");
  addTask(fx.store, fx.key, { previous_spec_sha: fx.s1 }, { resultSha: null });
  addDoneDelegation(fx.store, fx.key, "complex", before, 1000);
  let tip = await findVerifiedCodeTip(fx.store, fx.cmd, fx.dir, fx.store.getTask(fx.key)!, POLICY);
  assert.deepEqual(tip, { ok: true, sha: null, candidates: [] });

  const timingOut: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "merge-base") return { exitCode: 1, stdout: "", stderr: "timeout", timedOut: true };
      return fx.cmd.run(file, args, opts);
    },
  };
  tip = await findVerifiedCodeTip(fx.store, timingOut, fx.dir, fx.store.getTask(fx.key)!, POLICY);
  assert.equal(tip.ok, false);
  if (!tip.ok) assert.equal(tip.reason, "git-error");
});

test("PLUG-480 acceptance 5: S1 ancestor of M is insufficient when C is missing from M", async () => {
  const fx = fixtureWithCode("PLUG-480-5");
  addTask(fx.store, fx.key, { previous_spec_sha: fx.s1 }, { resultSha: null });
  addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  const admissible = await isAdmissibleAmendBase(
    fx.store,
    fx.cmd,
    fx.dir,
    fx.store.getTask(fx.key)!,
    POLICY,
    fx.m,
  );
  assert.equal(admissible.ok, true);
  if (admissible.ok) {
    assert.equal(admissible.admissible, false);
    assert.equal(admissible.reason, "not-descendant");
    assert.equal(admissible.codeTip, fx.c);
  }
});

test("PLUG-480 acceptance 8: strict reject uses the proven delegation tip and ambiguity refuses before transition", async () => {
  const fx = fixtureWithCode("PLUG-480-8");
  addTask(fx.store, fx.key, { previous_spec_sha: fx.s1 }, {
    node: "review",
    status: "running",
    resultSha: null,
  });
  addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  const res = await runReject(fx.key, "spec", "spec amendment", {
    store: fx.store,
    ctx: { threadId: "thr_coord" } as any,
    workGraphMode: "strict",
    policy: POLICY,
    cmd: fx.cmd,
    repoRoot: fx.dir,
    now: () => 7000,
  });
  assert.equal(res.task.node, "spec");
  const payload = JSON.parse(res.task.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, fx.c);
  assert.equal(payload.previous_spec_sha, fx.s1);

  const ambKey = "PLUG-480-8A";
  fx.run(["checkout", "-qb", "amended", fx.c]);
  const amended = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# amended\n", "docs: amended");
  fx.run(["checkout", "-qb", "new-code", fx.c]);
  const newerCode = commitFile(fx.run, fx.dir, "src/newer.ts", "export const n = 1;\n", "feat: divergent newer code");
  fx.store.saveSpecContract({ taskKey: ambKey, projectId: "proj_test", kind: "behavior_change", specSha: fx.s1, approvalId: "appr:test" });
  addTask(fx.store, ambKey, { previous_spec_sha: fx.s1, spec_amended_sha: amended }, {
    node: "review",
    status: "running",
    resultSha: null,
  });
  addDoneDelegation(fx.store, ambKey, "complex", newerCode, 2000);
  const before = fx.store.getTask(ambKey)!;
  const err = await runReject(ambKey, "spec", "spec amendment", {
    store: fx.store,
    ctx: { threadId: "thr_coord" } as any,
    workGraphMode: "strict",
    policy: POLICY,
    cmd: fx.cmd,
    repoRoot: fx.dir,
  }).then(() => null, (e) => e as any);
  assert.equal(err?.code, "spec-amend-code-tip-ambiguous");
  assert.deepEqual(fx.store.getTask(ambKey), before);
});

test("PLUG-480 acceptance 9/10: stuck spec/running recovers pre and result_sha without touching entered_at or dequeue", async () => {
  const fx = fixtureWithCode("PLUG-480-9");
  addTask(fx.store, fx.key, {
    pre_spec_amend_sha: fx.m,
    previous_spec_sha: fx.s1,
    spec_gate_error: "stale",
    spec_review_verdict: "CHANGES",
  }, { node: "spec", status: "running", resultSha: null });
  addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  const before = fx.store.getTask(fx.key)!;
  const enteredAt = before.entered_at;
  const recovered = await recoverSpecAmendState(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow", now: () => 5000 },
    before,
    { actor: "test" },
  );
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  assert.equal(recovered.outcome, "recovered");
  assert.equal(recovered.preSpecAmendSha, fx.c);
  assert.equal(recovered.task.result_sha, fx.c);
  assert.equal(recovered.task.entered_at, enteredAt);
  assert.equal(recovered.task.node, "spec");
  assert.equal(recovered.nextCommand, `bb orchestrator delegate ${fx.key} --level spec --from ${fx.c}`);
  const payload = JSON.parse(recovered.task.payload ?? "{}");
  assert.equal(payload.pre_spec_amend_sha, fx.c);
  assert.equal(payload.spec_gate_error, undefined);
  assert.equal(payload.spec_review_verdict, undefined);
  assert.equal(payload.spec_amend_history.at(-1).outcome, "recovered");
  assert.ok(fx.store.listTransitions(fx.key).some((row) => row.reason === "spec-amend-base-recovered"));
});

test("PLUG-480 acceptance 9 e2e: strict run-queue recovers stuck spec and spec_review before delivery logic", async () => {
  for (const [node, key] of [["spec", "PLUG-480-RQ-S"], ["spec_review", "PLUG-480-RQ-R"]] as const) {
    const fx = fixtureWithCode(key);
    addTask(fx.store, fx.key, {
      pre_spec_amend_sha: fx.m,
      previous_spec_sha: fx.s1,
      spec_amend_started_at: 100,
      node_entered_at: 5000,
    }, { node, status: "running", resultSha: null });
    addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
    const before = fx.store.getTask(fx.key)!;
    const enteredAt = before.entered_at;
    const transitionsBefore = fx.store.listTransitions(fx.key).length;

    await runRunQueue({
      store: fx.store,
      workGraphMode: "strict",
      cmd: fx.cmd,
      repoRoot: fx.dir,
      mergeBaseBranch: "main",
      policy: POLICY,
      now: () => 6000,
    });

    const after = fx.store.getTask(fx.key)!;
    const payload = JSON.parse(after.payload ?? "{}");
    assert.equal(after.node, node, `${node}: recovery must not move the task`);
    assert.equal(after.status, "running", `${node}: recovery must not dequeue or block the task`);
    assert.equal(after.entered_at, enteredAt, `${node}: CAS self-transition must preserve entered_at`);
    assert.equal(after.result_sha, fx.c, `${node}: lost result_sha must be restored`);
    assert.equal(payload.pre_spec_amend_sha, fx.c, `${node}: invalid base M must be replaced by C`);
    const transitions = fx.store.listTransitions(fx.key);
    assert.ok(transitions.length > transitionsBefore, `${node}: recovery audit transition must be written`);
    assert.ok(transitions.some((row) => row.reason === "spec-amend-base-recovered"), `${node}: missing spec-amend-base-recovered audit`);
    assert.ok(!transitions.some((row) => row.reason === "dequeue" || row.actor === "dequeue"), `${node}: destructive dequeue must not run`);
  }
});

test("PLUG-480 acceptance 11: an invalid S2 is never offered again; a valid S2 is offered for spec_review", async () => {
  const fx = fixtureWithCode("PLUG-480-11");
  // Bad writer commit: docs on top of the wrong M base.
  fx.run(["checkout", "-qb", "bad-writer", fx.m]);
  const badS2 = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# bad rewrite\n", "docs: bad rewrite");
  addTask(fx.store, fx.key, {
    pre_spec_amend_sha: fx.m,
    previous_spec_sha: fx.s1,
    spec_amend_started_at: 100,
  }, { node: "spec", status: "running", resultSha: null });
  addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  addDoneDelegation(fx.store, fx.key, "spec", badS2, 2000);
  let task = fx.store.getTask(fx.key)!;
  let step = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow" },
    task,
    "recovered",
    fx.c,
  );
  assert.equal(step.nextCommand, `bb orchestrator delegate ${fx.key} --level spec --from ${fx.c}`);

  // Good writer commit: clean docs-only descendant of C.
  fx.run(["checkout", "-qb", "good-writer", fx.c]);
  const goodS2 = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# good rewrite\n", "docs: good rewrite");
  addDoneDelegation(fx.store, fx.key, "spec", goodS2, 3000);
  task = fx.store.getTask(fx.key)!;
  step = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow" },
    task,
    "recovered",
    fx.c,
  );
  assert.equal(step.nextCommand, `bb orchestrator delegate ${fx.key} --level review --kind spec_review --base-sha ${fx.c} --from ${goodS2}`);
});

test("PLUG-480 acceptance 12: strict next steps follow the spec/spec_review table", async () => {
  const fx = fixtureWithCode("PLUG-480-12");
  addTask(fx.store, fx.key, {
    pre_spec_amend_sha: fx.c,
    previous_spec_sha: fx.s1,
    spec_amend_started_at: 100,
  }, { node: "spec", status: "running", resultSha: null });
  let task = fx.store.getTask(fx.key)!;
  let step = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
    task,
    "recovered",
    fx.c,
  );
  assert.equal(step.nextCommand, `bb orchestrator delegate ${fx.key} --level spec --from ${fx.c}`);

  fx.run(["checkout", "-qb", "strict-good-writer", fx.c]);
  const goodS2 = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# strict good rewrite\n", "docs: strict good rewrite");
  addDoneDelegation(fx.store, fx.key, "spec", goodS2, 2000);
  step = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
    fx.store.getTask(fx.key)!,
    "recovered",
    fx.c,
  );
  assert.equal(step.nextCommand, "bb orchestrator run-queue");

  fx.store.updateTask(fx.key, { node: "spec_review" } as any);
  step = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
    fx.store.getTask(fx.key)!,
    "recovered",
    fx.c,
  );
  assert.equal(step.nextCommand, "bb orchestrator run-queue");

  const badKey = "PLUG-480-12B";
  fx.store.saveSpecContract({ taskKey: badKey, projectId: "proj_test", kind: "behavior_change", specSha: fx.s1, approvalId: "appr:test" });
  addTask(fx.store, badKey, {
    pre_spec_amend_sha: fx.c,
    previous_spec_sha: fx.s1,
    spec_amend_started_at: 100,
  }, { node: "spec_review", status: "running", resultSha: null });
  fx.run(["checkout", "-qb", "strict-bad-writer", fx.m]);
  const badS2 = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# strict bad rewrite\n", "docs: strict bad rewrite");
  addDoneDelegation(fx.store, badKey, "spec", badS2, 2000);
  step = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
    fx.store.getTask(badKey)!,
    "recovered",
    fx.c,
  );
  assert.equal(step.nextCommand, `bb orchestrator reject ${badKey} --target spec --reason spec-amend-base-recovered`);
  assert.match(step.nextStep, new RegExp(`delegate ${badKey} --level spec --from ${fx.c}`));
});

test("PLUG-480 acceptance 13: reset, already-valid, and not-active are distinct non-destructive outcomes", async () => {
  const fx = fixtureWithCode("PLUG-480-13");
  const unrelatedBase = fx.run(["rev-parse", `${fx.s1}^`]).trim();
  addTask(fx.store, fx.key, { pre_spec_amend_sha: unrelatedBase, previous_spec_sha: fx.s1 }, { resultSha: null });
  const stuck = fx.store.getTask(fx.key)!;
  const reset = await recoverSpecAmendState(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow", now: () => 6000 },
    stuck,
    { actor: "test" },
  );
  assert.equal(reset.ok, true);
  if (reset.ok) {
    assert.equal(reset.outcome, "reset");
    assert.equal(reset.nextCommand, `bb orchestrator delegate ${fx.key} --level spec`);
    const payload = JSON.parse(reset.task.payload ?? "{}");
    assert.equal(payload.pre_spec_amend_sha, undefined);
    assert.equal(payload.spec_amend_history.at(-1).outcome, "reset");
  }
  assert.equal(fx.store.getSpecContract(fx.key)!.spec_sha, fx.s1);
  assert.ok(fx.store.listTransitions(fx.key).some((row) => row.reason === "spec-amend-cycle-reset"));

  const validKey = "PLUG-480-13V";
  fx.store.saveSpecContract({ taskKey: validKey, projectId: "proj_test", kind: "behavior_change", specSha: fx.s1, approvalId: "appr:test" });
  addTask(fx.store, validKey, { pre_spec_amend_sha: fx.c, previous_spec_sha: fx.s1 }, { resultSha: null });
  addDoneDelegation(fx.store, validKey, "complex", fx.c, 1000);
  const beforeTransitions = fx.store.listTransitions(validKey).length;
  const valid = await recoverSpecAmendState(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow" },
    fx.store.getTask(validKey)!,
    { actor: "test" },
  );
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.outcome, "already-valid");
  assert.equal(fx.store.listTransitions(validKey).length, beforeTransitions);

  const inactiveKey = "PLUG-480-13N";
  addTask(fx.store, inactiveKey, {}, { resultSha: null });
  const inactive = await recoverSpecAmendState(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow" },
    fx.store.getTask(inactiveKey)!,
    { actor: "test" },
  );
  assert.equal(inactive.ok, true);
  if (inactive.ok) {
    assert.equal(inactive.outcome, "not-active");
    assert.equal(inactive.nextCommand, undefined);
  }
});

test("PLUG-480 acceptance 15: --no-renames exposes both paths of an ADR rename in the net diff", async () => {
  const { dir, run, cmd } = gitRepo("plug480-rename-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  mkdirSync(join(dir, "docs/adr"), { recursive: true });
  writeFileSync(join(dir, "docs/adr/0001-old.md"), "# ADR\n\naccept the old decision\n");
  run(["add", "docs/adr/0001-old.md"]);
  run(["commit", "-qm", "docs: old adr"]);
  const c = run(["rev-parse", "HEAD"]).trim();
  run(["mv", "docs/adr/0001-old.md", "docs/adr/0002-new.md"]);
  writeFileSync(join(dir, "docs/adr/0002-new.md"), "# ADR\n\naccept the old decision, renamed\n");
  run(["add", "docs/adr"]);
  run(["commit", "-qm", "docs: rename adr"]);
  const s2 = run(["rev-parse", "HEAD"]).trim();
  const range = await inspectSpecReviewRange(cmd, dir, c, s2);
  assert.equal(range.ok, true);
  assert.ok(range.specPaths.includes("docs/adr/0001-old.md"));
  assert.ok(range.specPaths.includes("docs/adr/0002-new.md"));
});

test("PLUG-480 acceptance 15: materializeSpecReviewContractOnVerdict syncs payload.adr_path on ADR rename and clean deletion", async () => {
  const { dir, run, cmd } = gitRepo("plug480-adr-sync-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  mkdirSync(join(dir, "docs/adr"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/T.md"), "# Accepted spec\n");
  writeFileSync(join(dir, "docs/adr/0001-old.md"), "# ADR\n\naccept the old decision\n");
  run(["add", "docs"]);
  run(["commit", "-qm", "docs: accepted spec and adr"]);
  const s1 = run(["rev-parse", "HEAD"]).trim();

  const codeBase = commitFile(run, dir, "src/app.ts", "export const v = 1;\n", "feat: implementation");
  const repoId = (await resolveRepoIdentity(cmd, dir))!;

  // 1) ADR rename (git mv with high similarity): contract and payload.adr_path update to new ADR
  run(["checkout", "-qb", "adr-rename", codeBase]);
  run(["mv", "docs/adr/0001-old.md", "docs/adr/0002-new.md"]);
  writeFileSync(join(dir, "docs/adr/0002-new.md"), "# ADR\n\naccept the old decision, renamed\n");
  run(["add", "docs/adr"]);
  run(["commit", "-qm", "docs: rename adr"]);
  const renameSha = run(["rev-parse", "HEAD"]).trim();

  const renameRange = await inspectSpecReviewRange(cmd, dir, codeBase, renameSha);
  assert.equal(renameRange.ok, true);
  assert.ok(renameRange.specPaths.includes("docs/adr/0001-old.md"));
  assert.ok(renameRange.specPaths.includes("docs/adr/0002-new.md"));

  const store = makeStore();
  const renameTaskRef = "PLUG-480-15R";
  store.saveSpecContract({
    taskKey: renameTaskRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    adrPath: "docs/adr/0001-old.md",
    isArchitectural: true,
    specSha: s1,
    approvalId: "appr:proj_test:PLUG-480-15R:1",
  });
  addTask(
    store,
    renameTaskRef,
    {
      spec_path: "docs/specs/T.md",
      adr_path: "docs/adr/0001-old.md",
      pre_spec_amend_sha: codeBase,
      previous_spec_sha: s1,
    },
    { node: "spec_review", status: "running", resultSha: codeBase },
  );
  const renameReview = store.insert({
    taskKey: renameTaskRef,
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review",
    preset: "review",
    provider: "p",
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: renameTaskRef,
      projectId: "proj_test",
      repo: repoId,
      baseSha: codeBase,
      headSha: renameSha,
      specPaths: renameRange.specPaths,
    }),
  });
  store.setStatus(renameReview.id, "running");
  store.setStatusIf(renameReview.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  const renameOk = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(renameReview.id)!,
    cmd,
    approvalMode: "auto",
    policy: POLICY,
    project: { id: "proj_test" },
    workGraphMode: "shadow",
  });
  assert.equal(renameOk, true);
  assert.equal(store.getSpecContract(renameTaskRef)!.adr_path, "docs/adr/0002-new.md");
  assert.equal(store.getSpecContract(renameTaskRef)!.spec_path, "docs/specs/T.md");
  const renamePayload = JSON.parse(store.getTask(renameTaskRef)!.payload ?? "{}");
  assert.equal(renamePayload.adr_path, "docs/adr/0002-new.md");
  assert.equal(renamePayload.spec_path, "docs/specs/T.md");

  // 2) Clean ADR deletion: contract gets adr_path = "" and payload.adr_path is removed
  run(["checkout", "-qb", "adr-delete", codeBase]);
  run(["rm", "-q", "docs/adr/0001-old.md"]);
  writeFileSync(join(dir, "docs/specs/T.md"), "# Accepted spec without ADR\n");
  run(["add", "docs"]);
  run(["commit", "-qm", "docs: remove obsolete adr"]);
  const deleteSha = run(["rev-parse", "HEAD"]).trim();

  const deleteRange = await inspectSpecReviewRange(cmd, dir, codeBase, deleteSha);
  assert.equal(deleteRange.ok, true);
  assert.ok(deleteRange.specPaths.includes("docs/adr/0001-old.md"));

  const deleteTaskRef = "PLUG-480-15D";
  store.saveSpecContract({
    taskKey: deleteTaskRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    adrPath: "docs/adr/0001-old.md",
    isArchitectural: true,
    specSha: s1,
    approvalId: "appr:proj_test:PLUG-480-15D:1",
  });
  addTask(
    store,
    deleteTaskRef,
    {
      spec_path: "docs/specs/T.md",
      adr_path: "docs/adr/0001-old.md",
      pre_spec_amend_sha: codeBase,
      previous_spec_sha: s1,
    },
    { node: "spec_review", status: "running", resultSha: codeBase },
  );
  const deleteReview = store.insert({
    taskKey: deleteTaskRef,
    projectId: "proj_test",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "review",
    preset: "review",
    provider: "p",
    noCode: true,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: deleteTaskRef,
      projectId: "proj_test",
      repo: repoId,
      baseSha: codeBase,
      headSha: deleteSha,
      specPaths: deleteRange.specPaths,
    }),
  });
  store.setStatus(deleteReview.id, "running");
  store.setStatusIf(deleteReview.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  const deleteOk = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: store.get(deleteReview.id)!,
    cmd,
    approvalMode: "auto",
    policy: POLICY,
    project: { id: "proj_test" },
    workGraphMode: "shadow",
  });
  assert.equal(deleteOk, true);
  assert.equal(store.getSpecContract(deleteTaskRef)!.adr_path, "");
  assert.equal(store.getSpecContract(deleteTaskRef)!.spec_path, "docs/specs/T.md");
  const deletePayload = JSON.parse(store.getTask(deleteTaskRef)!.payload ?? "{}");
  assert.equal("adr_path" in deletePayload, false, "payload.adr_path must be deleted when ADR is removed");
  assert.equal(deletePayload.adr_path, undefined);
  assert.equal(deletePayload.spec_path, "docs/specs/T.md");
});

test("PLUG-480 acceptance 15: spec node filters deleted ADR and spec paths from payload during post-code amendment", async () => {
  const { dir, run, cmd } = gitRepo("plug480-spec-node-adr-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  mkdirSync(join(dir, "docs/specs"), { recursive: true });
  mkdirSync(join(dir, "docs/adr"), { recursive: true });
  writeFileSync(join(dir, "docs/specs/T.md"), "# Main spec\n");
  writeFileSync(join(dir, "docs/specs/old-spec.md"), "# Old spec\n");
  writeFileSync(join(dir, "docs/adr/0001-old.md"), "# Old ADR\n\naccept the old decision\n");
  run(["add", "docs"]);
  run(["commit", "-qm", "docs: accepted spec and adr"]);
  const s1 = run(["rev-parse", "HEAD"]).trim();

  const codeBase = commitFile(run, dir, "src/app.ts", "export const v = 1;\n", "feat: implementation");

  // 1) ADR rename (detected with --no-renames): deleted old ADR must not remain in payload.adr_path
  run(["checkout", "-qb", "node-adr-rename", codeBase]);
  run(["mv", "docs/adr/0001-old.md", "docs/adr/0002-new.md"]);
  writeFileSync(join(dir, "docs/adr/0002-new.md"), "# Old ADR\n\naccept the old decision, renamed\n");
  run(["add", "docs/adr"]);
  run(["commit", "-qm", "docs: rename adr"]);
  const renameSha = run(["rev-parse", "HEAD"]).trim();

  const store = makeStore();
  const nodeRenameRef = "PLUG-480-15NR";
  store.saveSpecContract({
    taskKey: nodeRenameRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    adrPath: "docs/adr/0001-old.md",
    specSha: s1,
    approvalId: "appr:proj_test:PLUG-480-15NR:1",
  });
  addTask(
    store,
    nodeRenameRef,
    {
      pre_spec_amend_sha: codeBase,
      previous_spec_sha: s1,
      spec_path: "docs/specs/T.md",
      adr_path: "docs/adr/0001-old.md",
    },
    { node: "spec", status: "running", resultSha: codeBase },
  );
  const nowMs = Date.now();
  addDoneDelegation(store, nodeRenameRef, "complex", codeBase, nowMs - 5000);
  const renameWriterId = addDoneDelegation(store, nodeRenameRef, "spec", renameSha, nowMs + 1000);
  (store as any).db.prepare("UPDATE delegations SET result_commits = 1 WHERE id = ?").run(renameWriterId);

  await runRunQueue({
    store,
    workGraphMode: "strict",
    cmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    policy: POLICY,
    dispatchNode: async () => ({ ok: true }),
    verifySpecReferences: async () => ({ valid: true }),
  } as any);

  const renamedTask = store.getTask(nodeRenameRef)!;
  assert.equal(renamedTask.node, "spec_review");
  const renamedPayload = JSON.parse(renamedTask.payload ?? "{}");
  assert.equal(renamedPayload.adr_path, "docs/adr/0002-new.md");
  assert.equal(renamedPayload.spec_path, "docs/specs/T.md");
  assert.equal(renamedPayload.is_architectural, true);

  // 2) Clean ADR deletion + old spec deletion: adr_path is removed from payload, old spec is filtered out
  run(["checkout", "-qb", "node-adr-delete", codeBase]);
  run(["rm", "-q", "docs/adr/0001-old.md"]);
  run(["rm", "-q", "docs/specs/old-spec.md"]);
  writeFileSync(join(dir, "docs/specs/T.md"), "# Main spec updated\n");
  run(["add", "docs"]);
  run(["commit", "-qm", "docs: delete old adr and old spec"]);
  const deleteSha = run(["rev-parse", "HEAD"]).trim();

  const nodeDeleteRef = "PLUG-480-15ND";
  store.saveSpecContract({
    taskKey: nodeDeleteRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md,docs/specs/old-spec.md",
    adrPath: "docs/adr/0001-old.md",
    specSha: s1,
    approvalId: "appr:proj_test:PLUG-480-15ND:1",
  });
  addTask(
    store,
    nodeDeleteRef,
    {
      pre_spec_amend_sha: codeBase,
      previous_spec_sha: s1,
      spec_path: "docs/specs/T.md, docs/specs/old-spec.md",
      adr_path: "docs/adr/0001-old.md",
    },
    { node: "spec", status: "running", resultSha: codeBase },
  );
  const deleteEnteredAt = store.getTask(nodeDeleteRef)!.entered_at;
  addDoneDelegation(store, nodeDeleteRef, "complex", codeBase, deleteEnteredAt - 5000);
  const deleteWriterId = addDoneDelegation(store, nodeDeleteRef, "spec", deleteSha, deleteEnteredAt + 1000);
  (store as any).db.prepare("UPDATE delegations SET result_commits = 1 WHERE id = ?").run(deleteWriterId);

  await runRunQueue({
    store,
    workGraphMode: "strict",
    cmd,
    repoRoot: dir,
    mergeBaseBranch: "main",
    policy: POLICY,
    dispatchNode: async () => ({ ok: true }),
    verifySpecReferences: async () => ({ valid: true }),
  } as any);

  const deletedTask = store.getTask(nodeDeleteRef)!;
  assert.equal(deletedTask.node, "spec_review");
  const deletedPayload = JSON.parse(deletedTask.payload ?? "{}");
  assert.equal("adr_path" in deletedPayload, false, "deleted ADR must not remain in payload");
  assert.equal(deletedPayload.adr_path, undefined);
  assert.equal(deletedPayload.is_architectural, false);
  assert.equal(deletedPayload.spec_path, "docs/specs/T.md");
});

test("PLUG-480 §31.9 п.1: resolveSpecAmendBaselineSha follows contract → previous_spec_sha → task.spec_sha → payload.spec_sha even during an open cycle", async () => {
  const { dir, run, cmd } = gitRepo("plug480-baseline-order-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: spec v1");
  const codeV1 = commitFile(run, dir, "src/v1.ts", "export const v = 1;\n", "feat: code v1");
  const s2 = commitFile(run, dir, "docs/specs/T.md", "# S2\n", "docs: amended spec v2");
  const codeV2 = commitFile(run, dir, "src/v2.ts", "export const v = 2;\n", "feat: code v2");
  const fallbackTaskSpec = "a".repeat(40);
  const fallbackPayloadSpec = "b".repeat(40);

  const store = makeStore();
  // 1) Open cycle after new revision S2 is materialized into task_spec_contracts:
  //    task_spec_contracts.spec_sha (S2) must take precedence over payload.previous_spec_sha (S1).
  const openMatRef = "PLUG-480-BASE-OPEN";
  store.saveSpecContract({
    taskKey: openMatRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    specSha: s2,
    approvalId: "appr:open-mat",
  });
  addTask(
    store,
    openMatRef,
    {
      pre_spec_amend_sha: codeV1,
      previous_spec_sha: s1,
      spec_sha: fallbackPayloadSpec,
    },
    { node: "spec_review", status: "running", resultSha: null },
  );
  store.updateTask(openMatRef, { spec_sha: fallbackTaskSpec } as any);
  const openMatTask = store.getTask(openMatRef)!;
  assert.equal(
    resolveSpecAmendBaselineSha(store, openMatTask),
    s2,
    "open cycle must prefer materialized task_spec_contracts.spec_sha over payload.previous_spec_sha",
  );

  // Ancestry filtering in findVerifiedCodeTip without explicit baselineSha uses the
  // materialized S2 baseline from resolveSpecAmendBaselineSha: codeV1 (ancestor of S2)
  // is discarded, while codeV2 (descendant of S2) wins.
  addDoneDelegation(store, openMatRef, "complex", codeV1, 1000);
  const tipBeforeV2 = await findVerifiedCodeTip(store, cmd, dir, openMatTask, POLICY);
  assert.equal(tipBeforeV2.ok, true);
  if (tipBeforeV2.ok) assert.equal(tipBeforeV2.sha, null, "pre-S2 code tip is filtered out once S2 is materialized");
  // Meanwhile, recoverSpecAmendState recognizes that materialized S2 sits on top of pre (codeV1)
  // and keeps the valid open cycle intact via previous_spec_sha S1 instead of resetting it.
  const openRecovery = await recoverSpecAmendState(
    { store, cmd, repoRoot: dir, policy: POLICY, mode: "strict", now: () => 1500 },
    openMatTask,
    { actor: "run-queue" },
  );
  assert.equal(openRecovery.ok, true);
  if (openRecovery.ok) assert.equal(openRecovery.outcome, "already-valid");
  addDoneDelegation(store, openMatRef, "complex", codeV2, 2000);
  const tipAfterV2 = await findVerifiedCodeTip(store, cmd, dir, openMatTask, POLICY);
  assert.equal(tipAfterV2.ok, true);
  if (tipAfterV2.ok) assert.equal(tipAfterV2.sha, codeV2, "post-S2 code tip is accepted against S2 baseline");

  // 2) Full fallback chain during an open cycle, skipping synthetic sha-* values.
  const chainRef = "PLUG-480-BASE-CHAIN";
  store.saveSpecContract({
    taskKey: chainRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    specSha: "sha-synthetic-contract",
    approvalId: "appr:chain",
  });
  addTask(
    store,
    chainRef,
    {
      pre_spec_amend_sha: codeV1,
      previous_spec_sha: s1,
      spec_sha: fallbackPayloadSpec,
    },
    { node: "spec", status: "running", resultSha: null },
  );
  store.updateTask(chainRef, { spec_sha: fallbackTaskSpec } as any);
  assert.equal(resolveSpecAmendBaselineSha(store, store.getTask(chainRef)!), s1, "falls back to payload.previous_spec_sha");

  store.updateTask(chainRef, {
    payload: JSON.stringify({
      pre_spec_amend_sha: codeV1,
      previous_spec_sha: "sha-synthetic-prev",
      spec_sha: fallbackPayloadSpec,
    }),
  } as any);
  assert.equal(resolveSpecAmendBaselineSha(store, store.getTask(chainRef)!), fallbackTaskSpec, "falls back to task.spec_sha");

  store.updateTask(chainRef, { spec_sha: "sha-synthetic-task" } as any);
  assert.equal(resolveSpecAmendBaselineSha(store, store.getTask(chainRef)!), fallbackPayloadSpec, "falls back to payload.spec_sha");

  store.updateTask(chainRef, {
    payload: JSON.stringify({
      pre_spec_amend_sha: codeV1,
      previous_spec_sha: "sha-synthetic-prev",
      spec_sha: "sha-synthetic-payload",
    }),
  } as any);
  assert.equal(resolveSpecAmendBaselineSha(store, store.getTask(chainRef)!), null, "returns null when only synthetic values exist");
});

test("PLUG-480 regression: missing 40-hex and non-SHA pre in draftWithoutContract and materializedOnTop recover with code C or reset without code", async () => {
  const { dir, run, cmd } = gitRepo("plug480-bad-pre-");
  commitFile(run, dir, "README.md", "root\n", "initial");
  const s1 = commitFile(run, dir, "docs/specs/T.md", "# S1\n", "docs: spec v1");
  const codeV1 = commitFile(run, dir, "src/v1.ts", "export const v = 1;\n", "feat: code v1");
  const s2 = commitFile(run, dir, "docs/specs/T.md", "# S2\n", "docs: spec v2");
  const codeV2 = commitFile(run, dir, "src/v2.ts", "export const v = 2;\n", "feat: code v2");

  const invalidPreCases = [
    { label: "missing-40hex", preValue: "d".repeat(40) },
    { label: "non-sha", preValue: "not-a-sha" },
  ];

  // 1) draftWithoutContract (no contract, no previous_spec_sha, task.spec_sha = s1)
  for (const item of invalidPreCases) {
    // 1a) with valid code C (descendant of s1) -> recovered (pre = C)
    const storeRec = makeStore();
    const recRef = `PLUG-480-DR-${item.label === "non-sha" ? "NS" : "MH"}`;
    addTask(
      storeRec,
      recRef,
      { pre_spec_amend_sha: item.preValue },
      { node: "spec", status: "running", resultSha: null },
    );
    storeRec.updateTask(recRef, { spec_sha: s1 } as any);
    addDoneDelegation(storeRec, recRef, "complex", codeV1, 1000);

    const recRes = await recoverSpecAmendState(
      { store: storeRec, cmd, repoRoot: dir, policy: POLICY, mode: "strict", now: () => 2000 },
      storeRec.getTask(recRef)!,
      { actor: "coordinator" },
    );
    assert.equal(recRes.ok, true, `draftWithoutContract (${item.label}) with code must not git-error`);
    if (recRes.ok) {
      assert.equal(recRes.outcome, "recovered");
      assert.equal(recRes.preSpecAmendSha, codeV1);
      const updated = storeRec.getTask(recRef)!;
      assert.equal(updated.result_sha, codeV1);
      const savedPayload = JSON.parse(updated.payload ?? "{}");
      assert.equal(savedPayload.pre_spec_amend_sha, codeV1);
    }

    // 1b) without code -> reset
    const storeReset = makeStore();
    const resetRef = `PLUG-480-DZ-${item.label === "non-sha" ? "NS" : "MH"}`;
    addTask(
      storeReset,
      resetRef,
      { pre_spec_amend_sha: item.preValue },
      { node: "spec", status: "running", resultSha: null },
    );
    storeReset.updateTask(resetRef, { spec_sha: s1 } as any);

    const resetRes = await recoverSpecAmendState(
      { store: storeReset, cmd, repoRoot: dir, policy: POLICY, mode: "strict", now: () => 2000 },
      storeReset.getTask(resetRef)!,
      { actor: "coordinator" },
    );
    assert.equal(resetRes.ok, true, `draftWithoutContract (${item.label}) without code must not git-error`);
    if (resetRes.ok) {
      assert.equal(resetRes.outcome, "reset");
      const savedPayload = JSON.parse(storeReset.getTask(resetRef)!.payload ?? "{}");
      assert.equal(savedPayload.pre_spec_amend_sha, undefined);
    }
  }

  // 2) materializedOnTop (contract = s2, previous_spec_sha = s1)
  for (const item of invalidPreCases) {
    // 2a) with valid code C (descendant of materialized s2) -> recovered (pre = C)
    const storeRec = makeStore();
    const recRef = `PLUG-480-MR-${item.label === "non-sha" ? "NS" : "MH"}`;
    storeRec.saveSpecContract({
      taskKey: recRef,
      projectId: "proj_test",
      kind: "behavior_change",
      specPath: "docs/specs/T.md",
      specSha: s2,
      approvalId: `appr:mr:${item.label}`,
    });
    addTask(
      storeRec,
      recRef,
      { pre_spec_amend_sha: item.preValue, previous_spec_sha: s1 },
      { node: "spec_review", status: "running", resultSha: null },
    );
    addDoneDelegation(storeRec, recRef, "complex", codeV2, 1000);

    const recRes = await recoverSpecAmendState(
      { store: storeRec, cmd, repoRoot: dir, policy: POLICY, mode: "strict", now: () => 2000 },
      storeRec.getTask(recRef)!,
      { actor: "coordinator" },
    );
    assert.equal(recRes.ok, true, `materializedOnTop (${item.label}) with code must not git-error`);
    if (recRes.ok) {
      assert.equal(recRes.outcome, "recovered");
      assert.equal(recRes.preSpecAmendSha, codeV2);
      const updated = storeRec.getTask(recRef)!;
      assert.equal(updated.result_sha, codeV2);
      const savedPayload = JSON.parse(updated.payload ?? "{}");
      assert.equal(savedPayload.pre_spec_amend_sha, codeV2);
    }

    // 2b) without code -> reset
    const storeReset = makeStore();
    const resetRef = `PLUG-480-MZ-${item.label === "non-sha" ? "NS" : "MH"}`;
    storeReset.saveSpecContract({
      taskKey: resetRef,
      projectId: "proj_test",
      kind: "behavior_change",
      specPath: "docs/specs/T.md",
      specSha: s2,
      approvalId: `appr:mz:${item.label}`,
    });
    addTask(
      storeReset,
      resetRef,
      { pre_spec_amend_sha: item.preValue, previous_spec_sha: s1 },
      { node: "spec_review", status: "running", resultSha: null },
    );

    const resetRes = await recoverSpecAmendState(
      { store: storeReset, cmd, repoRoot: dir, policy: POLICY, mode: "strict", now: () => 2000 },
      storeReset.getTask(resetRef)!,
      { actor: "coordinator" },
    );
    assert.equal(resetRes.ok, true, `materializedOnTop (${item.label}) without code must not git-error`);
    if (resetRes.ok) {
      assert.equal(resetRes.outcome, "reset");
      const savedPayload = JSON.parse(storeReset.getTask(resetRef)!.payload ?? "{}");
      assert.equal(savedPayload.pre_spec_amend_sha, undefined);
      assert.equal(storeReset.getSpecContract(resetRef)?.spec_sha, s2);
    }
  }

  // 3) fail-closed: gitCommitExists error during baseline check returns git-error without modifying state
  const storeErr = makeStore();
  const errRef = "PLUG-480-PRE-ERR";
  const realMissingSha = "e".repeat(40);
  storeErr.saveSpecContract({
    taskKey: errRef,
    projectId: "proj_test",
    kind: "behavior_change",
    specPath: "docs/specs/T.md",
    specSha: s2,
    approvalId: "appr:pre-err",
  });
  addTask(
    storeErr,
    errRef,
    { pre_spec_amend_sha: realMissingSha, previous_spec_sha: s1 },
    { node: "spec_review", status: "running", resultSha: null },
  );
  const failingCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "rev-parse" && args.includes(`${realMissingSha}^{commit}`)) {
        return { exitCode: 128, stdout: "", stderr: "fatal: transient git error", timedOut: true };
      }
      return cmd.run(file, args, opts);
    },
  };
  const beforeErrTr = storeErr.listTransitions(errRef).length;
  const errRes = await recoverSpecAmendState(
    { store: storeErr, cmd: failingCmd, repoRoot: dir, policy: POLICY, mode: "strict", now: () => 2000 },
    storeErr.getTask(errRef)!,
    { actor: "coordinator" },
  );
  assert.equal(errRes.ok, false);
  if (!errRes.ok) {
    assert.equal(errRes.reason, "git-error");
    assert.equal(errRes.nextCommand, `bb orchestrator recover-spec-amend ${errRef}`);
  }
  assert.equal(JSON.parse(storeErr.getTask(errRef)!.payload ?? "{}").pre_spec_amend_sha, realMissingSha);
  assert.equal(storeErr.listTransitions(errRef).length, beforeErrTr);
});

test("PLUG-480 §31.9 п.4.4: --code-tip returns code-tip-invalid when findVerifiedCodeTip is not ambiguous", async () => {
  const fx = fixtureWithCode("PLUG-480-CT-UNAMBIG");
  // Case A: no open cycle (!pre), single verified tip C -> code-tip-invalid, no write
  addTask(fx.store, fx.key, {}, { node: "review", status: "running", resultSha: null });
  addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  const beforeNoPre = fx.store.listTransitions(fx.key).length;
  const resNoPre = await recoverSpecAmendState(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow", now: () => 3000 },
    fx.store.getTask(fx.key)!,
    { actor: "coordinator", codeTip: fx.c },
  );
  assert.equal(resNoPre.ok, false);
  if (!resNoPre.ok) assert.equal(resNoPre.reason, "code-tip-invalid");
  assert.equal(fx.store.listTransitions(fx.key).length, beforeNoPre, "no write when not ambiguous");
  assert.equal(JSON.parse(fx.store.getTask(fx.key)!.payload ?? "{}").spec_amend_code_tip, undefined);

  // Case B: open cycle (pre set), single verified tip C -> code-tip-invalid, no write
  const openRef = "PLUG-480-CT-OPEN";
  fx.store.saveSpecContract({ taskKey: openRef, projectId: "proj_t", kind: "behavior_change", specSha: fx.s1, approvalId: "appr:open" });
  addTask(fx.store, openRef, { pre_spec_amend_sha: fx.m, previous_spec_sha: fx.s1 }, { node: "spec", status: "running", resultSha: null });
  addDoneDelegation(fx.store, openRef, "complex", fx.c, 1000);
  const beforeOpen = fx.store.getTask(openRef)!.payload;
  const beforeOpenTr = fx.store.listTransitions(openRef).length;
  const resOpen = await recoverSpecAmendState(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow", now: () => 3000 },
    fx.store.getTask(openRef)!,
    { actor: "coordinator", codeTip: "f".repeat(40) },
  );
  assert.equal(resOpen.ok, false);
  if (!resOpen.ok) assert.equal(resOpen.reason, "code-tip-invalid");
  assert.equal(fx.store.getTask(openRef)!.payload, beforeOpen, "open cycle must not be modified on code-tip-invalid");
  assert.equal(fx.store.listTransitions(openRef).length, beforeOpenTr);
});

test("PLUG-480 §31.9 п.5.2–5.3: specAmendNextStep enforces strict status guards and shadow/strict reset rules", async () => {
  const fx = fixtureWithCode("PLUG-480-STEP-GUARD");
  fx.run(["checkout", "-qb", "guard-good-s2", fx.c]);
  const goodS2 = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# good\n", "docs: good");
  fx.run(["checkout", "-qb", "guard-bad-s2", fx.m]);
  const badS2 = commitFile(fx.run, fx.dir, "docs/specs/T.md", "# bad\n", "docs: bad");

  const makeRow = (ref: string, node: string, status: string, writerSha?: string) => {
    addTask(fx.store, ref, {
      pre_spec_amend_sha: fx.c,
      previous_spec_sha: fx.s1,
      spec_amend_started_at: 100,
    }, { node, status, resultSha: null });
    if (writerSha) addDoneDelegation(fx.store, ref, "spec", writerSha, 2000);
    return fx.store.getTask(ref)!;
  };

  // strict spec on blocked/stalled/deferred -> no nextCommand
  for (const status of ["blocked", "stalled", "deferred"]) {
    const row = makeRow(`PLUG-480-SP-${status.toUpperCase()}`, "spec", status, goodS2);
    const step = await specAmendNextStep(
      { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
      row,
      "recovered",
      fx.c,
    );
    assert.equal(step.nextCommand, undefined, `strict spec/${status} must not suggest executable command`);
    if (status === "blocked") assert.match(step.nextStep, /blocked — resume владельца/);
  }

  // strict spec_review with usable S2: running -> run-queue, stalled/blocked/deferred -> no nextCommand
  for (const status of ["stalled", "blocked", "deferred"]) {
    const row = makeRow(`PLUG-480-SRG-${status.toUpperCase()}`, "spec_review", status, goodS2);
    const step = await specAmendNextStep(
      { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
      row,
      "recovered",
      fx.c,
    );
    assert.equal(step.nextCommand, undefined, `strict spec_review/${status} with usable S2 must have no nextCommand`);
  }

  // strict spec_review with unusable S2: stalled -> reject, blocked/deferred -> no nextCommand
  const stalledBad = makeRow("PLUG-480-SRB-STALLED", "spec_review", "stalled", badS2);
  const stalledStep = await specAmendNextStep(
    { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
    stalledBad,
    "recovered",
    fx.c,
  );
  assert.equal(stalledStep.nextCommand, `bb orchestrator reject PLUG-480-SRB-STALLED --target spec --reason spec-amend-base-recovered`);

  for (const status of ["blocked", "deferred"]) {
    const row = makeRow(`PLUG-480-SRB-${status.toUpperCase()}`, "spec_review", status, badS2);
    const step = await specAmendNextStep(
      { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
      row,
      "recovered",
      fx.c,
    );
    assert.equal(step.nextCommand, undefined, `strict spec_review/${status} with unusable S2 must have no nextCommand`);
  }

  // reset: shadow on any node (spec_review, review) -> delegate --level spec
  for (const node of ["spec_review", "review"]) {
    const row = makeRow(`PLUG-480-RST-SH-${node.toUpperCase()}`, node, "running");
    const step = await specAmendNextStep(
      { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "shadow" },
      row,
      "reset",
      null,
    );
    assert.equal(step.nextCommand, `bb orchestrator delegate ${row.task_key} --level spec`);
  }

  // reset: strict spec/running -> delegate --level spec; spec_review/running -> run-queue;
  // strict spec/blocked and spec_review/blocked -> no nextCommand + reset message (not "база цикла восстановлена")
  const strictSpecRun = makeRow("PLUG-480-RST-ST-SPR", "spec", "running");
  assert.equal(
    (await specAmendNextStep({ store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" }, strictSpecRun, "reset", null)).nextCommand,
    `bb orchestrator delegate PLUG-480-RST-ST-SPR --level spec`,
  );
  const strictSrRun = makeRow("PLUG-480-RST-ST-SRR", "spec_review", "running");
  assert.equal(
    (await specAmendNextStep({ store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" }, strictSrRun, "reset", null)).nextCommand,
    "bb orchestrator run-queue",
  );
  for (const [node, status] of [["spec", "blocked"], ["spec_review", "blocked"], ["code", "running"]] as const) {
    const row = makeRow(`PLUG-480-RST-FB-${node}-${status}`, node, status);
    const step = await specAmendNextStep(
      { store: fx.store, cmd: fx.cmd, repoRoot: fx.dir, policy: POLICY, mode: "strict" },
      row,
      "reset",
      null,
    );
    assert.equal(step.nextCommand, undefined);
    assert.match(step.nextStep, /ошибочный цикл правки сброшен/);
    assert.ok(!step.nextStep.includes("база цикла восстановлена"), step.nextStep);
  }
});

test("PLUG-608 (§50.6 п.7): a round refused for a missing base is not a verified code tip", async () => {
  const fx = fixtureWithCode("PLUG-608-7");
  addTask(fx.store, fx.key, { previous_spec_sha: fx.s1 }, { resultSha: null });
  const accepted = addDoneDelegation(fx.store, fx.key, "complex", fx.c, 1000);
  const refused = addDoneDelegation(fx.store, fx.key, "complex", fx.m, 2000);
  fx.store.setStatus(refused, "failed");
  (fx.store as any).db.prepare("UPDATE delegations SET result_sha = NULL WHERE id = ?").run(refused);
  const tip = await findVerifiedCodeTip(fx.store, fx.cmd, fx.dir, fx.store.getTask(fx.key)!, POLICY);
  assert.ok(tip.ok);
  assert.equal(tip.sha, fx.c);
  assert.equal(tip.delegationId, accepted);
});

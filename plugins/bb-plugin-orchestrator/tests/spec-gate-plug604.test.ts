/**
 * PLUG-604 (orchestrator r34.74 §44.1 п.8.8 (2), (3), (4), (6), §44.6 п.9 (а)–(з), §44.7;
 * дополнение ADR-0065):
 * Окно принятых строк сравнивает только принятые редакции, содержащиеся в базе ревью R;
 * обрезанный блок не предлагает команду `git diff` и отсылает к координатору.
 * Synthetic fixtures only (DEMO-1/DEMO-2, docs/specs/sample-feature.md).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import { parsePolicy } from "../src/policy.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { runDelegate } from "../src/delegate.js";
import {
  ACCEPTED_WINDOW_ITEMS_MAX,
  ACCEPTED_WINDOW_LINES_MAX,
  computeAcceptedWindow,
  formatAcceptedWindowPrompt,
  materializeSpecReviewContractOnVerdict,
} from "../src/spec-gate.js";

const DOC_PATH = "docs/specs/sample-feature.md";

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: ["proj-demo"],
  levels: {
    simple: { chain: ["exec"], role: "executor" },
    medium: { chain: ["exec"], role: "executor" },
    spec: { chain: ["exec"], role: "executor" },
    review: { chain: ["rev"], role: "auditor" },
  },
  routes: {
    exec: { preset: "exec-preset", provider: "demo", trust: "trusted-cloud" },
    rev: { preset: "rev-preset", provider: "demo", trust: "trusted-cloud" },
  },
});

const hdr = (rev: string, upd: string) =>
  `---\ntitle: Sample Feature\nstatus: approved\nupdated: ${upd}\nrevision: ${rev}\n---\n\n# Sample Feature\n\n`;

const S1 = "## 1. Intro\n\nLine 1a.\nLine 1b.\n\n";
const S2 = "## 2. Base\n\nRule 2a.\nRule 2b.\n";
const S4_R1 = "\n## 4. Feature Part A (DEMO-1)\n\nFirst rule 4a.\nFirst rule 4b.\nFirst rule 4c.\n";
const S4_R2_ADD = "\n## 4a. Feature Part B (DEMO-1)\n\nSecond rule 4x.\nSecond rule 4y.\n";
const S4_R3_ADD = "\n## 4b. Feature Part C (DEMO-1)\n\nThird rule 4m.\nThird rule 4n.\n";
const S5_OTHER = "\n## 5. Other Feature (DEMO-2)\n\nForeign rule 5a.\n";

const BASE_TEXT = hdr("1.3 (r1.3 / DEMO-0)", "2026-12-01") + S1 + S2;
const H_R1 = hdr("1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-02");
const H_R2 = hdr("1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-03");
const H_R3 = hdr("1.6 (r1.6 / DEMO-1; предыдущая — r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-04");
const H_OTHER = hdr("1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)", "2026-12-05");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Demo Dev",
      GIT_AUTHOR_EMAIL: "dev@example.test",
      GIT_COMMITTER_NAME: "Demo Dev",
      GIT_COMMITTER_EMAIL: "dev@example.test",
    },
  }).trim();
}

function writeRel(repo: string, relPath: string, content: string): void {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function initRepo(prefix = "plug604-"): string {
  const dir = makeTempDir(prefix);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Demo Dev"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  return dir;
}

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

function seedTask(store: DelegationStore, taskKey = "DEMO-1"): string {
  store.insertTask({
    taskKey,
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    route: "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  return taskKey;
}

function spyCmd(inner: CmdRunner): { cmd: CmdRunner; calls: string[][] } {
  const calls: string[][] = [];
  const cmd: CmdRunner = {
    run: async (file, args, opts) => {
      calls.push([file, ...args]);
      return inner.run(file, args, opts);
    },
  };
  return { cmd, calls };
}

async function materializeSpecAcceptance(
  store: DelegationStore,
  cmd: CmdRunner,
  opts: {
    taskKey?: string;
    repo: string;
    baseSha: string;
    headSha: string;
    specPaths: string[];
    round?: number;
  },
): Promise<boolean> {
  const taskKey = opts.taskKey ?? "DEMO-1";
  const row = store.insert({
    taskKey,
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    level: "review",
    route: "rev",
    preset: "rev-preset",
    provider: "demo",
    round: opts.round ?? 1,
    continueFrom: opts.headSha,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey,
      projectId: "proj-demo",
      repo: opts.repo,
      baseSha: opts.baseSha,
      headSha: opts.headSha,
      specPaths: opts.specPaths,
      paths: [],
      from: opts.headSha,
    }),
  });
  store.setStatus(row.id, "done");
  return await materializeSpecReviewContractOnVerdict({
    store,
    delegation: {
      id: row.id,
      task_key: taskKey,
      project_id: "proj-demo",
      attach: row.attach,
      finished_at: Date.now(),
    },
    reviewVerdict: { verdict: "OK", blockers: 0 },
    cmd,
    approvalMode: "auto",
    workGraphMode: "strict",
  });
}

function makeDelegateDeps(
  store: DelegationStore,
  cmd: CmdRunner,
  dir: string,
  spawned: Array<Record<string, any>>,
  logLines: string[],
): any {
  const pol = parsePolicy(POLICY_TEXT);
  return {
    store,
    policy: () => pol.policy,
    loadPolicy: async () => pol,
    bbCli: {
      run: async (args: string[]) => {
        const key = args.join(" ");
        if (key.startsWith("tasks preset list")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              presets: [
                { name: "exec-preset", id: "p1" },
                { name: "rev-preset", id: "p2" },
              ],
            }),
            stderr: "",
          };
        }
        if (key.startsWith("tasks preset show")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              preset: {
                providerId: "demo",
                modelId: "m1",
                reasoningLevel: "medium",
                permissionMode: "auto",
                environmentKind: "project-default",
              },
            }),
            stderr: "",
          };
        }
        if (key.startsWith("tasks show")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              task: { id: "t1", key: args[2], title: "Demo task", status: "in_progress" },
              project: { name: "p", linkedBbProjectId: "proj-demo" },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    threads: {
      spawn: async (args: Record<string, any>) => {
        spawned.push(args);
        return { id: `thread-demo-${spawned.length}` };
      },
      update: async () => ({}),
      stop: async () => ({}),
      updatePluginMetadata: async () => ({}),
    } as any,
    probes: { roleByThreadId: () => "orchestrator" },
    primaryHostId: async () => "host_demo",
    cmd,
    repoRoot: dir,
    workGraphMode: "shadow",
    approvalMode: "auto",
    log: { info: (m: string) => logLines.push(m), warn: (m: string) => logLines.push(m) },
  };
}

function demoCaller() {
  return {
    threadId: "coord-demo",
    parentThreadId: null,
    title: "coordinator",
    originPluginId: null,
    projectId: "proj-demo",
  };
}

async function captureErr(
  p: Promise<unknown>,
  expectedCode: string,
): Promise<OrchestratorError> {
  let caught: unknown;
  try {
    await p;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof OrchestratorError, `expected OrchestratorError, got ${String(caught)}`);
  assert.equal(caught.code, expectedCode, `expected code ${expectedCode}, got ${caught.code}: ${caught.message}`);
  return caught;
}

test("PLUG-604 §44.6 п.9 (а): accepted but unshipped spec + main advanced -> clean without diff/ls-tree/cat-file", async () => {
  const repo = initRepo("plug604-a-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // Task branch with accepted spec (b1, s1), NOT landed in main
  git(repo, ["checkout", "-b", "task-branch", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1 (DEMO-1)"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // Main advances with unrelated commit -> R
  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "other feature on main (DEMO-2)"]);
  const R = git(repo, ["rev-parse", "HEAD"]);

  // Task branch merges main (R) and puts revised spec on top (re-review base = R)
  git(repo, ["checkout", "task-branch"]);
  spawnSync("git", ["merge", "--no-ff", "--no-commit", "main"], { cwd: repo, encoding: "utf8" });
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "merge main and revise spec"]);

  // 1) With acceptedRangeRecords
  const spied1 = spyCmd(cmd);
  const resWithRecords = await computeAcceptedWindow({
    cmd: spied1.cmd,
    cwd: repo,
    contractSpecSha: s1,
    baseSha: R,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: b1,
    acceptedRangeRecords: [{ seq: 1, baseSha: b1, specSha: s1 }],
  });
  assert.equal(resWithRecords.ok, true);
  if (resWithRecords.ok) {
    assert.equal(resWithRecords.window.outcome, "clean");
    assert.equal(resWithRecords.window.items, undefined);
    assert.equal(resWithRecords.window.comparedSpecSha, undefined);
    assert.equal(resWithRecords.window.contractSpecSha, s1);
    assert.equal(resWithRecords.window.baseSha, R);
  }
  const forbidden1 = spied1.calls.filter(
    (c) => c[0] === "git" && (c[1] === "diff" || c[1] === "ls-tree" || c[1] === "cat-file"),
  );
  assert.deepEqual(forbidden1, [], `expected no diff/ls-tree/cat-file calls, got ${JSON.stringify(forbidden1)}`);

  // 2) Contract without records (only fallback acceptedBaseSha = prepared_base_sha)
  const spied2 = spyCmd(cmd);
  const resNoRecords = await computeAcceptedWindow({
    cmd: spied2.cmd,
    cwd: repo,
    contractSpecSha: s1,
    baseSha: R,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: b1,
    acceptedRangeRecords: [],
  });
  assert.equal(resNoRecords.ok, true);
  if (resNoRecords.ok) {
    assert.equal(resNoRecords.window.outcome, "clean");
    assert.equal(resNoRecords.window.items, undefined);
    assert.equal(resNoRecords.window.comparedSpecSha, undefined);
  }
  const forbidden2 = spied2.calls.filter(
    (c) => c[0] === "git" && (c[1] === "diff" || c[1] === "ls-tree" || c[1] === "cat-file"),
  );
  assert.deepEqual(forbidden2, [], `expected no diff/ls-tree/cat-file calls, got ${JSON.stringify(forbidden2)}`);
});

test("PLUG-604 §44.6 п.9 (б): only earlier accepted revision s1 is in R -> compares s1, sets comparedSpecSha, ignores s2", async () => {
  const repo = initRepo("plug604-b-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // s1 accepted and lands on main
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1 (DEMO-1)"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // Task branch adds s2 (accepted later, NOT landed on main)
  git(repo, ["checkout", "-b", "task-s2", s1]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2 (DEMO-1)"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);

  // Main changes one line of s1 -> R_changed
  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4b.", "TARGET EDITED 4b."));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target edits line from s1"]);
  const RChanged = git(repo, ["rev-parse", "HEAD"]);

  // Also a clean branch from s1 where target edits only another section -> R_clean
  git(repo, ["checkout", "-b", "main-clean", s1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1 + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target adds unrelated section"]);
  const RClean = git(repo, ["rev-parse", "HEAD"]);

  const records = [
    { seq: 1, baseSha: b1, specSha: s1 },
    { seq: 2, baseSha: s1, specSha: s2 },
  ];

  // 1) Target edited one line of s1 -> shown 1, comparedSpecSha = s1, contractSpecSha = s2, header uses s1, no s2 lines
  const resChanged = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: s2,
    baseSha: RChanged,
    contractPaths: [DOC_PATH],
    // Deliberately pass s2's base (s1) as params.acceptedBaseSha to verify C ≠ contractSpecSha ignores it
    acceptedBaseSha: s1,
    acceptedRangeRecords: records,
  });
  assert.equal(resChanged.ok, true);
  if (resChanged.ok) {
    assert.equal(resChanged.window.outcome, "shown 1");
    assert.equal(resChanged.window.contractSpecSha, s2);
    assert.equal(resChanged.window.comparedSpecSha, s1);
    assert.equal(resChanged.window.baseSha, RChanged);
    assert.equal(resChanged.window.items?.length, 1);
    const it = resChanged.window.items![0]!;
    assert.equal(it.kind, "changed");
    if (it.kind === "changed") {
      assert.deepEqual(it.beforeLines, ["First rule 4b."]);
      assert.deepEqual(it.afterLines, ["TARGET EDITED 4b."]);
    }
    const prompt = formatAcceptedWindowPrompt(resChanged.window)!;
    assert.match(prompt, new RegExp(`после принятой редакции ${s1}, до базы ревью ${RChanged}`));
    assert.doesNotMatch(prompt, new RegExp(s2));
    assert.doesNotMatch(prompt, /Second rule 4x\./);
  }

  // 2) Target did NOT touch s1 lines -> clean, no comparedSpecSha
  const resClean = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: s2,
    baseSha: RClean,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: s1,
    acceptedRangeRecords: records,
  });
  assert.equal(resClean.ok, true);
  if (resClean.ok) {
    assert.equal(resClean.window.outcome, "clean");
    assert.equal(resClean.window.contractSpecSha, s2);
    assert.equal(resClean.window.comparedSpecSha, undefined);
    assert.equal(resClean.window.items, undefined);
  }
});

test("PLUG-604 §44.6 п.9 (в), (г): R ancestor of contractSpecSha -> clean; contractSpecSha ancestor of R -> shown without comparedSpecSha and without per-record checks", async () => {
  const repo = initRepo("plug604-vg-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4b.", "EDITED 4b.") + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "edit after s2"]);
  const RAfter = git(repo, ["rev-parse", "HEAD"]);

  // (в) R is ancestor of contractSpecSha (and equal to contractSpecSha)
  for (const baseSha of [b1, s1, s2]) {
    const spied = spyCmd(cmd);
    const res = await computeAcceptedWindow({
      cmd: spied.cmd,
      cwd: repo,
      contractSpecSha: s2,
      baseSha,
      contractPaths: [DOC_PATH],
      acceptedBaseSha: s1,
      acceptedRangeRecords: [
        { seq: 1, baseSha: b1, specSha: s1 },
        { seq: 2, baseSha: s1, specSha: s2 },
      ],
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.window.outcome, "clean");
      assert.equal(res.window.comparedSpecSha, undefined);
    }
    assert.equal(
      spied.calls.filter((c) => c[0] === "git" && (c[1] === "diff" || c[1] === "ls-tree" || c[1] === "cat-file")).length,
      0,
    );
  }

  // (г) contractSpecSha is ancestor of R -> shown 1, NO comparedSpecSha, and per-record merge-base --is-ancestor s1 R is NOT called
  const spiedG = spyCmd(cmd);
  const resG = await computeAcceptedWindow({
    cmd: spiedG.cmd,
    cwd: repo,
    contractSpecSha: s2,
    baseSha: RAfter,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: s1,
    acceptedRangeRecords: [
      { seq: 1, baseSha: b1, specSha: s1 },
      { seq: 2, baseSha: s1, specSha: s2 },
    ],
  });
  assert.equal(resG.ok, true);
  if (resG.ok) {
    assert.equal(resG.window.outcome, "shown 1");
    assert.equal(resG.window.contractSpecSha, s2);
    assert.equal(resG.window.comparedSpecSha, undefined);
    assert.equal("comparedSpecSha" in resG.window, false);
  }
  const perRecordAncCalls = spiedG.calls.filter(
    (c) => c[0] === "git" && c[1] === "merge-base" && c[2] === "--is-ancestor" && c[3] === s1 && c[4] === RAfter,
  );
  assert.deepEqual(perRecordAncCalls, [], "when contractSpecSha is ancestor of R, individual records must not be checked against R");
});

test("PLUG-604 §44.6 п.9 (д): explicit spec_review and inferred (§35.8) paths omit block and record window_outcome = clean", async () => {
  const repo = initRepo("plug604-d-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // Accepted unshipped spec on task branch
  git(repo, ["checkout", "-b", "task-d", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // Main advances -> R
  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main advanced"]);
  const R = git(repo, ["rev-parse", "HEAD"]);

  // Task branch merges main (R) and puts revised spec on top (so s1 is ancestor of revHead and R..revHead is doc-only)
  git(repo, ["checkout", "task-d"]);
  spawnSync("git", ["merge", "--no-ff", "--no-commit", "main"], { cwd: repo, encoding: "utf8" });
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "merge main and revise spec"]);
  const revHead = git(repo, ["rev-parse", "HEAD"]);

  // 1) Explicit spec_review
  const storeExp = makeStore();
  seedTask(storeExp, "DEMO-1");
  assert.equal(
    await materializeSpecAcceptance(storeExp, cmd, {
      taskKey: "DEMO-1",
      repo,
      baseSha: b1,
      headSha: s1,
      specPaths: [DOC_PATH],
      round: 1,
    }),
    true,
  );
  const spawnedExp: Array<Record<string, any>> = [];
  const logsExp: string[] = [];
  const resExp = await runDelegate(
    {
      taskKey: "DEMO-1",
      level: "review",
      kind: "spec_review",
      baseSha: R,
      from: revHead,
      caller: demoCaller(),
    },
    makeDelegateDeps(storeExp, cmd, repo, spawnedExp, logsExp),
  );
  assert.equal(resExp.ok, true);
  assert.equal(logsExp.filter((l) => l === "orchestrator: spec-accepted-window DEMO-1: clean").length, 1);
  const rowExp = storeExp.get(resExp.delegationId)!;
  const attExp = JSON.parse(rowExp.attach!);
  assert.equal(attExp.acceptedWindow?.outcome, "clean");
  assert.equal(attExp.acceptedWindow?.comparedSpecSha, undefined);
  assert.doesNotMatch(String(spawnedExp[0]?.instructions ?? ""), /Изменённые принятые строки/);

  storeExp.setStatus(rowExp.id, "done");
  assert.equal(
    await materializeSpecReviewContractOnVerdict({
      store: storeExp,
      delegation: {
        id: rowExp.id,
        task_key: "DEMO-1",
        project_id: "proj-demo",
        attach: rowExp.attach,
        finished_at: Date.now(),
      },
      reviewVerdict: { verdict: "OK", blockers: 0 },
      cmd,
      approvalMode: "auto",
      workGraphMode: "strict",
    }),
    true,
  );
  const rangesExp = storeExp.listSpecAcceptedRanges("DEMO-1");
  assert.equal(rangesExp.length, 2);
  assert.equal(rangesExp[1]!.window_outcome, "clean");

  // 2) Inferred path (§35.8: NO kind: "spec_review", task node is not spec_review)
  const storeInf = makeStore();
  seedTask(storeInf, "DEMO-2");
  assert.equal(
    await materializeSpecAcceptance(storeInf, cmd, {
      taskKey: "DEMO-2",
      repo,
      baseSha: b1,
      headSha: s1,
      specPaths: [DOC_PATH],
      round: 1,
    }),
    true,
  );
  const spawnedInf: Array<Record<string, any>> = [];
  const logsInf: string[] = [];
  const resInf = await runDelegate(
    {
      taskKey: "DEMO-2",
      level: "review",
      baseSha: R,
      from: revHead,
      caller: demoCaller(),
    },
    makeDelegateDeps(storeInf, cmd, repo, spawnedInf, logsInf),
  );
  assert.equal(resInf.ok, true);
  assert.equal(logsInf.filter((l) => l === "orchestrator: spec-accepted-window DEMO-2: clean").length, 1);
  const rowInf = storeInf.get(resInf.delegationId)!;
  const attInf = JSON.parse(rowInf.attach!);
  assert.equal(attInf.acceptedWindow?.outcome, "clean");
  assert.equal(attInf.acceptedWindow?.comparedSpecSha, undefined);
  assert.doesNotMatch(String(spawnedInf[0]?.instructions ?? ""), /Изменённые принятые строки/);

  storeInf.setStatus(rowInf.id, "done");
  assert.equal(
    await materializeSpecReviewContractOnVerdict({
      store: storeInf,
      delegation: {
        id: rowInf.id,
        task_key: "DEMO-2",
        project_id: "proj-demo",
        attach: rowInf.attach,
        finished_at: Date.now(),
      },
      reviewVerdict: { verdict: "OK", blockers: 0 },
      cmd,
      approvalMode: "auto",
      workGraphMode: "strict",
    }),
    true,
  );
  const rangesInf = storeInf.listSpecAcceptedRanges("DEMO-2");
  assert.equal(rangesInf.length, 2);
  assert.equal(rangesInf[1]!.window_outcome, "clean");
});

test("PLUG-604 §44.6 п.9 (е): 3 records (s1, s2 in R; s3 not in R) -> C = s2 regardless of seq order, window shows edits to both s1 and s2", async () => {
  const repo = initRepo("plug604-e-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b0 = git(repo, ["rev-parse", "HEAD"]);

  // Another base b1_alt between b0 and s1 to test reverse-seq record with a different base
  writeRel(repo, "docs/specs/unrelated.md", "# Unrelated\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "unrelated commit before s1"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // s1 adds S4_R1
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec s1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // s2 adds S4_R2_ADD (s1 is ancestor of s2)
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec s2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);

  // s3 on task branch (NOT in R)
  git(repo, ["checkout", "-b", "task-s3", s2]);
  writeRel(repo, DOC_PATH, H_R3 + S1 + S2 + S4_R1 + S4_R2_ADD + S4_R3_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec s3"]);
  const s3 = git(repo, ["rev-parse", "HEAD"]);

  // Main advances from s2 -> R, editing one line of s1 and one line of s2
  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    DOC_PATH,
    H_OTHER +
      S1 +
      S2 +
      S4_R1.replace("First rule 4b.", "R EDITED S1 4b.") +
      S4_R2_ADD.replace("Second rule 4y.", "R EDITED S2 4y."),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target edits s1 and s2 lines"]);
  const R = git(repo, ["rev-parse", "HEAD"]);

  // 1) Normal seq order: seq 1 = s1, seq 2 = s2, seq 3 = s3
  const resNormal = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: s3,
    baseSha: R,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: s2,
    acceptedRangeRecords: [
      { seq: 1, baseSha: b1, specSha: s1 },
      { seq: 2, baseSha: s1, specSha: s2 },
      { seq: 3, baseSha: s2, specSha: s3 },
    ],
  });
  assert.equal(resNormal.ok, true);
  if (resNormal.ok) {
    assert.equal(resNormal.window.outcome, "shown 2");
    assert.equal(resNormal.window.contractSpecSha, s3);
    assert.equal(resNormal.window.comparedSpecSha, s2);
    assert.equal(resNormal.window.baseSha, R);
    const beforeAll = resNormal.window.items!.flatMap((it) => (it.kind === "changed" ? it.beforeLines : []));
    assert.deepEqual(beforeAll, ["First rule 4b.", "Second rule 4y."]);
  }

  // 2) Reverse seq order (s1 added AFTER s2 with another base b0) -> C is still s2
  const resReverse = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: s3,
    baseSha: R,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: s2,
    acceptedRangeRecords: [
      { seq: 1, baseSha: s1, specSha: s2 },
      { seq: 2, baseSha: b0, specSha: s1 },
      { seq: 3, baseSha: s2, specSha: s3 },
    ],
  });
  assert.equal(resReverse.ok, true);
  if (resReverse.ok) {
    assert.equal(resReverse.window.outcome, "shown 2");
    assert.equal(resReverse.window.contractSpecSha, s3);
    assert.equal(resReverse.window.comparedSpecSha, s2);
    assert.equal(resReverse.window.baseSha, R);
    const beforeAll = resReverse.window.items!.flatMap((it) => (it.kind === "changed" ? it.beforeLines : []));
    assert.deepEqual(beforeAll, ["First rule 4b.", "Second rule 4y."]);
  }
});

test("PLUG-604 §44.6 п.9 (ж): git timeout on merge-base --is-ancestor <contractSpecSha> <R> and on individual record -> spec-review-invalid-range (git-error)", async () => {
  const repo = initRepo("plug604-zh-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec s1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // s2 on task branch (not in R)
  git(repo, ["checkout", "-b", "task-zh", s1]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec s2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);

  // Main advances -> R, then clean doc revision on top -> revHead
  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1 + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main advanced"]);
  const R = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "rev-zh", R]);
  writeRel(repo, DOC_PATH, H_R3 + S1 + S2 + S4_R1 + S4_R2_ADD + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "rev head"]);
  const revHead = git(repo, ["rev-parse", "HEAD"]);

  const store = makeStore();
  seedTask(store, "DEMO-1");
  assert.equal(
    await materializeSpecAcceptance(store, cmd, {
      taskKey: "DEMO-1",
      repo,
      baseSha: b1,
      headSha: s1,
      specPaths: [DOC_PATH],
      round: 1,
    }),
    true,
  );
  assert.equal(
    await materializeSpecAcceptance(store, cmd, {
      taskKey: "DEMO-1",
      repo,
      baseSha: s1,
      headSha: s2,
      specPaths: [DOC_PATH],
      round: 2,
    }),
    true,
  );

  // 1) Timeout on merge-base --is-ancestor <contract.specSha> <R>
  const failContractAnc: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "merge-base" && args[1] === "--is-ancestor" && args[2] === s2 && args[3] === R) {
        return { exitCode: 128, stdout: "", stderr: "timed out", timedOut: true };
      }
      return cmd.run(file, args, opts);
    },
  };
  const err1 = await captureErr(
    runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: R,
        from: revHead,
        caller: demoCaller(),
      },
      makeDelegateDeps(store, failContractAnc, repo, [], []),
    ),
    "spec-review-invalid-range",
  );
  assert.match(err1.message, /не удалось вычислить окно принятых строк/);

  // 2) Timeout on checking individual record s1 against R
  const failRecordAnc: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "merge-base" && args[1] === "--is-ancestor" && args[2] === s1 && args[3] === R) {
        return { exitCode: 128, stdout: "", stderr: "timed out", timedOut: true };
      }
      return cmd.run(file, args, opts);
    },
  };
  const err2 = await captureErr(
    runDelegate(
      {
        taskKey: "DEMO-1",
        level: "review",
        kind: "spec_review",
        baseSha: R,
        from: revHead,
        caller: demoCaller(),
      },
      makeDelegateDeps(store, failRecordAnc, repo, [], []),
    ),
    "spec-review-invalid-range",
  );
  assert.match(err2.message, /не удалось вычислить окно принятых строк/);
});

test("PLUG-604 §44.6 п.9 (з): all 3 truncation variants omit git diff and require coordinator comment", async () => {
  const repo = initRepo("plug604-z-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // Variant 1: 21 items (>20), no item exceeds 40 lines
  git(repo, ["checkout", "-b", "trunc-21", b1]);
  const manyLines = Array.from({ length: 21 }, (_, i) => `Section ${i + 1}\n\nAccepted line ${i + 1}.\n`).join("\n");
  writeRel(repo, DOC_PATH, H_R1 + manyLines);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "21 sections accepted"]);
  const s21 = git(repo, ["rev-parse", "HEAD"]);

  const manyEdited = Array.from({ length: 21 }, (_, i) => `Section ${i + 1}\n\nCHANGED line ${i + 1}.\n`).join("\n");
  writeRel(repo, DOC_PATH, H_OTHER + manyEdited);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "21 sections changed"]);
  const r21 = git(repo, ["rev-parse", "HEAD"]);

  const win21 = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: s21,
    baseSha: r21,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: b1,
  });
  assert.equal(win21.ok, true);
  if (win21.ok) {
    assert.equal(win21.window.outcome, "shown 21");
    assert.equal(win21.window.items?.length, ACCEPTED_WINDOW_ITEMS_MAX);
    const block21 = formatAcceptedWindowPrompt(win21.window)!;
    assert.match(
      block21,
      new RegExp(`показано 20 из 21 пунктов; остальное запроси у координатора \\(редакции ${s21} → ${r21}, пути: ${DOC_PATH}\\)`),
    );
    assert.doesNotMatch(block21, /git diff/);
    assert.match(block21, new RegExp(`Скрытые пункты окна ${s21} → ${r21}`));
    assert.match(block21, new RegExp(`нужны скрытые пункты окна ${s21} → ${r21}`));
    assert.match(block21, /вердикт CHANGES/);
    assert.match(block21, /согласованы все 21 пунктов, в том числе скрытые/);
  }

  // Variant 2: 1 item >40 lines (only lines truncated)
  git(repo, ["checkout", "-b", "trunc-lines", b1]);
  const big50 = Array.from({ length: 50 }, (_, i) => `Accepted big line ${i + 1}.`).join("\n") + "\n";
  writeRel(repo, DOC_PATH, H_R1 + big50);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "50 lines accepted"]);
  const s50 = git(repo, ["rev-parse", "HEAD"]);

  const big50Edited = Array.from({ length: 50 }, (_, i) => `Changed big line ${i + 1}.`).join("\n") + "\n";
  writeRel(repo, DOC_PATH, H_OTHER + big50Edited);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "50 lines changed"]);
  const r50 = git(repo, ["rev-parse", "HEAD"]);

  const win50 = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: s50,
    baseSha: r50,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: b1,
  });
  assert.equal(win50.ok, true);
  if (win50.ok) {
    assert.equal(win50.window.outcome, "shown 1");
    const it = win50.window.items![0]!;
    assert.equal(it.kind, "changed");
    if (it.kind === "changed") {
      assert.equal(it.beforeLines.length + it.afterLines.length, ACCEPTED_WINDOW_LINES_MAX);
    }
    const block50 = formatAcceptedWindowPrompt(win50.window)!;
    assert.match(
      block50,
      new RegExp(`показаны все 1 пунктов, строки обрезаны; остальное запроси у координатора \\(редакции ${s50} → ${r50}, пути: ${DOC_PATH}\\)`),
    );
    assert.doesNotMatch(block50, /git diff/);
    assert.match(block50, new RegExp(`Скрытые пункты окна ${s50} → ${r50}`));
    assert.match(block50, /вердикт CHANGES/);
    assert.match(block50, /согласованы все 1 пунктов, в том числе скрытые/);
  }

  // Variant 3 (review remark #2): BOTH 21 items (>20) AND line length truncation (>40 lines in a shown item)
  git(repo, ["checkout", "-b", "trunc-both", b1]);
  const bothAccepted =
    "Section 1\n\n" +
    Array.from({ length: 50 }, (_, i) => `Accepted big item1 line ${i + 1}.`).join("\n") +
    "\n\n" +
    Array.from({ length: 20 }, (_, i) => `Section ${i + 2}\n\nAccepted line ${i + 2}.\n`).join("\n");
  writeRel(repo, DOC_PATH, H_R1 + bothAccepted);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "21 sections with first 50 lines accepted"]);
  const sBoth = git(repo, ["rev-parse", "HEAD"]);

  const bothEdited =
    "Section 1\n\n" +
    Array.from({ length: 50 }, (_, i) => `Changed big item1 line ${i + 1}.`).join("\n") +
    "\n\n" +
    Array.from({ length: 20 }, (_, i) => `Section ${i + 2}\n\nCHANGED line ${i + 2}.\n`).join("\n");
  writeRel(repo, DOC_PATH, H_OTHER + bothEdited);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "21 sections with first 50 lines changed"]);
  const rBoth = git(repo, ["rev-parse", "HEAD"]);

  const winBoth = await computeAcceptedWindow({
    cmd,
    cwd: repo,
    contractSpecSha: sBoth,
    baseSha: rBoth,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: b1,
  });
  assert.equal(winBoth.ok, true);
  if (winBoth.ok) {
    assert.equal(winBoth.window.outcome, "shown 21");
    assert.equal(winBoth.window.items?.length, ACCEPTED_WINDOW_ITEMS_MAX);
    const blockBoth = formatAcceptedWindowPrompt(winBoth.window)!;
    assert.match(
      blockBoth,
      new RegExp(`показано 20 из 21 пунктов, строки обрезаны; остальное запроси у координатора \\(редакции ${sBoth} → ${rBoth}, пути: ${DOC_PATH}\\)`),
    );
    assert.doesNotMatch(blockBoth, /git diff/);
    assert.match(blockBoth, new RegExp(`Скрытые пункты окна ${sBoth} → ${rBoth}`));
    assert.match(blockBoth, new RegExp(`нужны скрытые пункты окна ${sBoth} → ${rBoth}`));
    assert.match(blockBoth, /вердикт CHANGES/);
    assert.match(blockBoth, /согласованы все 21 пунктов, в том числе скрытые/);
  }

  // Also check that comparedSpecSha is used everywhere (header, truncation line, requirement) when C ≠ contractSpecSha
  if (win21.ok) {
    const withCompared = {
      ...win21.window,
      contractSpecSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      comparedSpecSha: s21,
    };
    const blockCmp = formatAcceptedWindowPrompt(withCompared)!;
    assert.match(blockCmp, new RegExp(`после принятой редакции ${s21}, до базы ревью ${r21}`));
    assert.match(blockCmp, new RegExp(`редакции ${s21} → ${r21}, пути: ${DOC_PATH}`));
    assert.match(blockCmp, new RegExp(`Скрытые пункты окна ${s21} → ${r21}`));
    assert.match(blockCmp, new RegExp(`нужны скрытые пункты окна ${s21} → ${r21}`));
    assert.doesNotMatch(blockCmp, /aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
    assert.doesNotMatch(blockCmp, /git diff/);
  }
});

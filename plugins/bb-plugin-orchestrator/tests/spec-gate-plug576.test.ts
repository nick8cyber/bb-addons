/**
 * PLUG-576 (orchestrator r34.71 §44.1 п.7.4, пп. 8–9, §44.6 п.8 (а)–(р);
 * release r11.35 §2 пп. 1, 3a, 3b, тест-план п.21; дополнение ADR-0065):
 * Защита принятой спеки по всем принятым редакциям, частичное попадание,
 * окно между принятиями в задании ревьюеру, ручной режим А1–А3,
 * сокращённый specSha, части без текста, узкое исключение release §2 п.1 и миграция.
 * Synthetic fixtures only (DEMO-1/DEMO-2, docs/specs/sample-feature.md, docs/specs/other-feature.md, docs/adr/0001-sample.md, src/app.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import { parsePolicy } from "../src/policy.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { runDelegate, dispatchToRoute } from "../src/delegate.js";
import { runApprove, runDequeue } from "../src/workgraph.js";
import {
  ACCEPTED_CHAIN_MAX,
  ACCEPTED_WINDOW_ITEMS_MAX,
  ACCEPTED_WINDOW_LINES_MAX,
  computeAcceptedWindow,
  formatAcceptedWindowPrompt,
  isTextlessSpecLine,
  materializeSpecReviewContractOnVerdict,
  verifyReleaseDocumentsGate,
  verifySpecBeforeCodeGate,
} from "../src/spec-gate.js";

const DOC_PATH = "docs/specs/sample-feature.md";
const OTHER_DOC_PATH = "docs/specs/other-feature.md";
const ADR_PATH = "docs/adr/0001-sample.md";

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

const hdr = (rev: string, upd: string, extra = "") =>
  `---\ntitle: Sample Feature\nstatus: approved\n${extra}updated: ${upd}\nrevision: ${rev}\n---\n\n# Sample Feature\n\n`;

const S1 = "## 1. Intro\n\nLine 1a.\nLine 1b.\n\n";
const S2 = "## 2. Base\n\nRule 2a.\nRule 2b.\n";
const S4_R1 = "\n## 4. Feature Part A (DEMO-1)\n\nFirst rule 4a.\nFirst rule 4b.\nFirst rule 4c.\n";
const S4_R2_ADD = "\n## 4a. Feature Part B (DEMO-1)\n\nSecond rule 4x.\nSecond rule 4y.\n";
const S5_OTHER = "\n## 5. Other Feature (DEMO-2)\n\nForeign rule 5a.\n";

const BASE_TEXT = hdr("1.3 (r1.3 / DEMO-0)", "2026-12-01") + S1 + S2;
const H_R1 = hdr("1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-02");
const H_R2 = hdr("1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-03");
const H_OTHER = hdr("1.6 (r1.6 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-04");
const H_OTHER_AFTER_R2 = hdr("1.6 (r1.6 / DEMO-2; предыдущая — r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-04");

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

function removeRel(repo: string, relPath: string): void {
  unlinkSync(join(repo, relPath));
}

function initRepo(prefix = "plug576-"): string {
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

function seedTask(
  store: DelegationStore,
  opts?: {
    taskKey?: string;
    route?: "feature" | "fix" | "docs" | "simple" | "research";
    confirmationMode?: "auto" | "manual";
  },
): string {
  const taskKey = opts?.taskKey ?? "DEMO-1";
  store.insertTask({
    taskKey,
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    route: opts?.route ?? "feature",
    level: "medium",
    confirmationMode: opts?.confirmationMode ?? "auto",
  });
  return taskKey;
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
    acceptedWindow?: unknown;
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
      ...(opts.acceptedWindow ? { acceptedWindow: opts.acceptedWindow } : {}),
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
  overrides?: Record<string, any>,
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
    ...(overrides ?? {}),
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

async function captureErr(p: Promise<unknown>, expectedCode = "spec-gate-violation"): Promise<OrchestratorError> {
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

async function runBothGates(opts: {
  store: DelegationStore;
  cmd: CmdRunner;
  repo: string;
  taskKey?: string;
  currentBaseSha: string;
  publishedSha: string;
  remoteBaseSha: string;
  logLines?: string[];
  readOnly?: boolean;
  expectOk: boolean;
  expectedReason?: string;
}): Promise<{ gateErr?: OrchestratorError; docsErr?: OrchestratorError }> {
  const taskKey = opts.taskKey ?? "DEMO-1";
  const log = opts.logLines
    ? { info: (m: string) => opts.logLines!.push(m) }
    : undefined;
  const runGate = () =>
    verifySpecBeforeCodeGate({
      taskKey,
      role: "executor",
      noCode: false,
      level: "medium",
      store: opts.store,
      cmd: opts.cmd,
      repoRoot: opts.repo,
      baseSha: opts.currentBaseSha,
      workGraphMode: "strict",
      readOnly: opts.readOnly,
      project: { target: { branch: "main" } } as any,
      log,
    });
  const runDocs = () =>
    verifyReleaseDocumentsGate({
      taskKey,
      store: opts.store,
      cmd: opts.cmd,
      repoRoot: opts.repo,
      publishedSha: opts.publishedSha,
      remoteBaseSha: opts.remoteBaseSha,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
      log,
    });

  if (opts.expectOk) {
    await runGate();
    await runDocs();
    return {};
  }
  const gateErr = await captureErr(runGate());
  const docsErr = await captureErr(runDocs());
  if (opts.expectedReason) {
    assert.match(gateErr.message, new RegExp(opts.expectedReason), `gate: ${gateErr.message}`);
    assert.match(docsErr.message, new RegExp(opts.expectedReason), `docs-gate: ${docsErr.message}`);
  }
  return { gateErr, docsErr };
}

function spyCmd(inner: CmdRunner): { cmd: CmdRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    cmd: {
      run: async (file, args, opts) => {
        calls.push([file, ...args]);
        return inner.run(file, args, opts);
      },
    },
  };
}

async function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    return await fn();
  } finally {
    if (prev !== undefined) process.env.BB_THREAD_ID = prev;
  }
}

// ---------------------------------------------------------------------------
// (а), (л): Д2 — первая в цели, вторая в ветке задачи
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (а, л): Д2 — первая редакция в цели, вторая в ветке задачи; чужой переписал → отказ, чужой дописал раздел → проходит с accepted-ranges-intact", async () => {
  const repo = initRepo("plug576-a-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, "src/app.ts", "export const v = 0;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1 (DEMO-1)"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  git(repo, ["checkout", "-b", "task/demo-1", s1]);
  writeRel(repo, "src/app.ts", "export const v = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code 1"]);
  const b2 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2 amend (DEMO-1)"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b2, headSha: s2, specPaths: [DOC_PATH], round: 2 }), true);

  // Sub-case 1: foreign rewrites a line from s1 -> accepted-block-missing on both gates
  git(repo, ["checkout", "-b", "main-bad", "main"]);
  const brokenS4R1 = S4_R1.replace("First rule 4b.", "FOREIGN REWRITE 4b.");
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + brokenS4R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign rewrite of DEMO-1 r1 line (DEMO-2)"]);
  const mainBadTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainBadTip]);

  git(repo, ["checkout", "-b", "task/bad", s2]);
  git(repo, ["merge", "--no-ff", "main-bad", "-m", "merge main-bad"]);
  const mergedBad = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const v = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code 2"]);
  const pubBad = git(repo, ["rev-parse", "HEAD"]);

  const badLogs: string[] = [];
  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mergedBad,
    publishedSha: pubBad,
    remoteBaseSha: mainBadTip,
    logLines: badLogs,
    expectOk: false,
    expectedReason: "accepted-block-missing",
  });
  assert.ok(badLogs.some((l) => l === `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: refused accepted-block-missing`));
  assert.ok(badLogs.some((l) => l === `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: refused accepted-block-missing`));

  // Sub-case 2: foreign adds its own section before S4_R1 and bumps revision -> passes, logs accepted-ranges-intact
  git(repo, ["checkout", "-b", "main-good", s1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S5_OTHER + "\n" + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign adds section and bumps revision (DEMO-2)"]);
  const mainGoodTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainGoodTip]);

  git(repo, ["checkout", "-b", "task/good", s2]);
  git(repo, ["merge", "--no-ff", "main-good", "-m", "merge main-good"]);
  const mergedGood = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const v = 3;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code 3"]);
  const pubGood = git(repo, ["rev-parse", "HEAD"]);

  const goodLogs: string[] = [];
  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mergedGood,
    publishedSha: pubGood,
    remoteBaseSha: mainGoodTip,
    logLines: goodLogs,
    expectOk: true,
  });
  assert.ok(goodLogs.includes(`orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: accepted-ranges-intact`));
  assert.ok(goodLogs.includes(`orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: accepted-ranges-intact`));
});

// ---------------------------------------------------------------------------
// (б): Д1 — обе редакции в цели
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (б): Д1 — обе в цели; своя правка первой во второй проходит; чужая правка первой/второй или вставка внутрь → accepted-block-missing в координатах B", async () => {
  const repo = initRepo("plug576-b-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, "src/app.ts", "export const v = 0;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  writeRel(repo, "src/app.ts", "export const v = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code 1"]);
  const b2 = git(repo, ["rev-parse", "HEAD"]);

  // Task itself rewrites 4c in s2 and adds S4_R2_ADD; 4a/4b remain untouched from s1
  const S4_R1_EDITED_BY_TASK = S4_R1.replace("First rule 4c.", "First rule 4c updated by DEMO-1.");
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1_EDITED_BY_TASK + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b2, headSha: s2, specPaths: [DOC_PATH], round: 2 }), true);

  const checkMainVariant = async (branch: string, text: string, expectOk: boolean) => {
    git(repo, ["checkout", "-b", branch, s2]);
    writeRel(repo, DOC_PATH, text);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", branch]);
    const mainTip = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);
    writeRel(repo, "src/app.ts", `export const v = "${branch}";\n`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", `code ${branch}`]);
    const pub = git(repo, ["rev-parse", "HEAD"]);
    return await runBothGates({
      store,
      cmd,
      repo,
      currentBaseSha: mainTip,
      publishedSha: pub,
      remoteBaseSha: mainTip,
      expectOk,
      expectedReason: expectOk ? undefined : "accepted-block-missing",
    });
  };

  // 1) Task rewrote its own line in s2, foreign edits another section -> PASS
  await checkMainVariant(
    "case-ok",
    H_OTHER_AFTER_R2 + S1.replace("Line 1a.", "Line 1a foreign.") + S2 + S4_R1_EDITED_BY_TASK + S4_R2_ADD + S5_OTHER,
    true,
  );

  // 2) Foreign rewrites untouched line from s1 -> REJECT accepted-block-missing (lines in B coords)
  const r2 = await checkMainVariant(
    "case-r1-rewrite",
    H_OTHER_AFTER_R2 + S1 + S2 + S4_R1_EDITED_BY_TASK.replace("First rule 4b.", "FOREIGN 4b.") + S4_R2_ADD,
    false,
  );
  assert.match(r2.docsErr!.message, new RegExp(`общая база ${s2}`));

  // 3) Foreign rewrites line from s2 -> REJECT accepted-block-missing
  await checkMainVariant(
    "case-r2-rewrite",
    H_OTHER_AFTER_R2 + S1 + S2 + S4_R1_EDITED_BY_TASK + S4_R2_ADD.replace("Second rule 4x.", "FOREIGN 4x."),
    false,
  );

  // 4) Foreign inserts line inside block from s1 -> REJECT accepted-block-missing
  await checkMainVariant(
    "case-r1-insert",
    H_OTHER_AFTER_R2 + S1 + S2 + S4_R1_EDITED_BY_TASK.replace("First rule 4a.\n", "First rule 4a.\nFOREIGN INSERT.\n") + S4_R2_ADD,
    false,
  );
});

// ---------------------------------------------------------------------------
// (в): ветка задачи вливала цель с чужими строками между первой и второй
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (в): между первой и второй влита цель с чужими строками, позже чужой правит их → проходит", async () => {
  const repo = initRepo("plug576-v-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // r1 adds S4_R1 on task branch
  git(repo, ["checkout", "-b", "task", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  // Foreign adds S5_OTHER on main (in another spot, after S1)
  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, hdr("1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)", "2026-12-02") + S1 + S5_OTHER + "\n" + S2);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign s5 on main"]);

  // Task merges main BEFORE r2 -> b2 already contains foreign S5_OTHER
  git(repo, ["checkout", "task"]);
  try {
    git(repo, ["merge", "--no-ff", "main", "-m", "merge main before r2"]);
  } catch {
    writeRel(repo, DOC_PATH, H_R1 + S1 + S5_OTHER + "\n" + S2 + S4_R1);
    git(repo, ["add", DOC_PATH]);
    git(repo, ["commit", "-m", "merge main before r2"]);
  }
  const b2 = git(repo, ["rev-parse", "HEAD"]);

  // r2 adds S4_R2_ADD on top of b2
  writeRel(repo, DOC_PATH, H_R2 + S1 + S5_OTHER + "\n" + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b2, headSha: s2, specPaths: [DOC_PATH], round: 2 }), true);

  // Both land on main, then foreign edits ITS OWN S5_OTHER!
  git(repo, ["checkout", "main"]);
  git(repo, ["merge", "--ff-only", "task"]);
  const editedS5 = S5_OTHER.replace("Foreign rule 5a.", "Foreign rule 5a updated by DEMO-2.");
  writeRel(repo, DOC_PATH, H_OTHER_AFTER_R2 + S1 + editedS5 + "\n" + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign edits own s5"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);

  writeRel(repo, "src/app.ts", "export const ok = true;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pub = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mainTip,
    publishedSha: pub,
    remoteBaseSha: mainTip,
    expectOk: true,
  });
});

// ---------------------------------------------------------------------------
// (г): удаления — первая удалила, вторая вернула (PASS) vs чужой вернул (REJECT)
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (г): первая удалила, вторая вернула → проходит; чужой вернул удалённое первой → accepted-deletion-restored", async () => {
  const repo = initRepo("plug576-g-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  const removable = "Removable unique line Z9.\n";
  writeRel(repo, DOC_PATH, BASE_TEXT + removable);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // r1 deletes removable line and adds S4_R1
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r1 delete"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  // Branch A: r2 restores removable line -> both in main -> foreign touches other section -> PASS
  git(repo, ["checkout", "-b", "branch-restore", s1]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + removable + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r2 restores removable"]);
  const s2Restore = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: s1, headSha: s2Restore, specPaths: [DOC_PATH], round: 2 }), true);

  writeRel(repo, DOC_PATH, H_OTHER_AFTER_R2 + S1 + S2 + removable + S4_R1 + S4_R2_ADD + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign adds s5"]);
  const mainRestore = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainRestore]);
  writeRel(repo, "src/app.ts", "export const a = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubRestore = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mainRestore,
    publishedSha: pubRestore,
    remoteBaseSha: mainRestore,
    expectOk: true,
  });

  // Branch B: r2 does NOT restore removable, foreign restores it -> accepted-deletion-restored
  const store2 = makeStore();
  seedTask(store2);
  assert.equal(await materializeSpecAcceptance(store2, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  git(repo, ["checkout", "-b", "branch-keep-deleted", s1]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r2 keeps deleted"]);
  const s2Del = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store2, cmd, { repo, baseSha: s1, headSha: s2Del, specPaths: [DOC_PATH], round: 2 }), true);

  writeRel(repo, DOC_PATH, H_OTHER_AFTER_R2 + S1 + S2 + S4_R1 + S4_R2_ADD + "\n" + removable);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign restores deleted line"]);
  const mainDel = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainDel]);
  writeRel(repo, "src/app.ts", "export const b = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubDel = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store: store2,
    cmd,
    repo,
    currentBaseSha: mainDel,
    publishedSha: pubDel,
    remoteBaseSha: mainDel,
    expectOk: false,
    expectedReason: "accepted-deletion-restored",
  });
});

// ---------------------------------------------------------------------------
// (д): договор без записей, запись прерванной правки, непригодный диапазон
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (д): запись после прерванной правки и запись с непригодной базой не участвуют; непригодный последний → строгий путь", async () => {
  const repo = initRepo("plug576-d-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // Aborted amend commit s_aborted (descendant of s1)
  git(repo, ["checkout", "-b", "aborted", s1]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "aborted amend"]);
  const sAborted = git(repo, ["rev-parse", "HEAD"]);

  // Main moves forward from s1 with foreign section (does NOT have S4_R2_ADD)
  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1 + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign s5"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pub = git(repo, ["rev-parse", "HEAD"]);

  // Contract restored to s1 (preparedBaseSha = b1), plus:
  // - a bad-base record (deadbeef, s1)
  // - an aborted-amend record (s1, sAborted) whose s_i is a descendant of s1
  // - valid record (b1, s1)
  store.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    approvalId: `appr:proj-demo:DEMO-1:${s1}:1`,
    preparedBaseSha: b1,
  });
  store.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: "0000000000000000000000000000000000000000", specSha: s1 });
  store.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: s1, specSha: sAborted });
  store.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: b1, specSha: s1 });

  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mainTip,
    publishedSha: pub,
    remoteBaseSha: mainTip,
    expectOk: true,
  });

  // Now make the LAST range unusable (empty prepared_base_sha and no record matching s1) -> strict / accepted-base-unknown
  const storeBadLast = makeStore();
  seedTask(storeBadLast);
  storeBadLast.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    approvalId: `appr:proj-demo:DEMO-1:${s1}:1`,
    preparedBaseSha: null,
  });
  // Add an unrelated earlier record that does NOT match s1
  storeBadLast.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: b1, specSha: b1 });
  const gateErr = await captureErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      noCode: false,
      level: "medium",
      store: storeBadLast,
      cmd,
      repoRoot: repo,
      baseSha: mainTip,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.doesNotMatch(gateErr.message, /accepted-base-unknown/, "gate must fall back to strict path");
  const docsErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store: storeBadLast,
      cmd,
      repoRoot: repo,
      publishedSha: pub,
      remoteBaseSha: mainTip,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.match(docsErr.message, /accepted-base-unknown/);
});

// ---------------------------------------------------------------------------
// (е): запись диапазонов — кто добавляет, кто нет, дубликаты
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (е): materialize и runApprove (правка) добавляют seq 1, 2; повтор пары не дублирует; saveSpecContract / restoreSpecContractAfterAbort / синтез не добавляют", async () => {
  const repo = initRepo("plug576-e-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // Direct saveSpecContract (e.g. acceptance file) adds NO range
  store.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    preparedBaseSha: b1,
  });
  assert.equal(store.listSpecAcceptedRanges("DEMO-1").length, 0);

  // Materialize adds seq=1
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);
  assert.equal(store.listSpecAcceptedRanges("DEMO-1").length, 1);
  assert.equal(store.listSpecAcceptedRanges("DEMO-1")[0]!.seq, 1);

  // Duplicate pair does NOT add a second row
  assert.equal(store.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: b1, specSha: s1 }), false);
  assert.equal(store.listSpecAcceptedRanges("DEMO-1").length, 1);

  // restoreSpecContractAfterAbort (via runDequeue during amend cycle) does NOT add a range
  const storeAbort = makeStore();
  seedTask(storeAbort, { taskKey: "DEMO-ABORT", route: "feature", confirmationMode: "manual" });
  storeAbort.saveSpecContract({
    taskKey: "DEMO-ABORT",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    approvalId: `appr:proj-demo:DEMO-ABORT:${s1}:1`,
    preparedBaseSha: b1,
  });
  storeAbort.addSpecAcceptedRange({ taskKey: "DEMO-ABORT", baseSha: b1, specSha: s1 });
  storeAbort.revokeSpecContractApproval("DEMO-ABORT");
  storeAbort.updateTask("DEMO-ABORT", {
    node: "spec",
    status: "running",
    payload: JSON.stringify({
      pre_spec_amend_sha: s1,
      previous_spec_sha: s1,
      spec_path: DOC_PATH,
    }),
  });
  await asOwner(() =>
    runDequeue("DEMO-ABORT", "abort amend", {
      store: storeAbort,
      cmd,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      repoRoot: repo,
    }),
  );
  assert.equal(storeAbort.getSpecContract("DEMO-ABORT")!.spec_sha, s1, "contract restored");
  assert.equal(storeAbort.listSpecAcceptedRanges("DEMO-ABORT").length, 1, "restoreSpecContractAfterAbort must NOT add range");

  // Second acceptance via materialize adds seq=2
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const b2 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b2, headSha: s2, specPaths: [DOC_PATH], round: 2 }), true);
  const ranges = store.listSpecAcceptedRanges("DEMO-1");
  assert.equal(ranges.length, 2);
  assert.equal(ranges[0]!.seq, 1);
  assert.equal(ranges[1]!.seq, 2);
  assert.equal(ranges[1]!.base_sha, b2);
  assert.equal(ranges[1]!.spec_sha, s2);

  // seq 1 через materialize, seq 2 — принятие правки спеки после кода через runApprove
  const storeApprove = makeStore();
  seedTask(storeApprove, { taskKey: "DEMO-E2", route: "feature", confirmationMode: "auto" });
  assert.equal(
    await materializeSpecAcceptance(storeApprove, cmd, { taskKey: "DEMO-E2", repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }),
    true,
  );
  insertDoneSpecReview(storeApprove, "DEMO-E2", b2, s2, "shown 1");
  await approveManualAmend(storeApprove, cmd, repo, "DEMO-E2", b2, s1, s2);
  assert.deepEqual(
    storeApprove.listSpecAcceptedRanges("DEMO-E2").map((r) => [r.seq, r.base_sha, r.spec_sha, r.window_outcome]),
    [
      [1, b1, s1, null],
      [2, b2, s2, "shown 1"],
    ],
  );
  assert.equal(storeApprove.getSpecContract("DEMO-E2")!.spec_sha, s2);
  // Повторное принятие той же пары через runApprove запись не добавляет
  await approveManualAmend(storeApprove, cmd, repo, "DEMO-E2", b2, s1, s2);
  assert.equal(storeApprove.listSpecAcceptedRanges("DEMO-E2").length, 2);

  // Gate contract synthesis (pendingContractToSave) adds NO range
  const storeSyn = makeStore();
  seedTask(storeSyn, { taskKey: "DEMO-2" });
  const revRow = storeSyn.insert({
    taskKey: "DEMO-2",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    level: "review",
    route: "rev",
    preset: "rev-preset",
    provider: "demo",
    round: 1,
    continueFrom: s1,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "DEMO-2",
      projectId: "proj-demo",
      repo,
      baseSha: b1,
      headSha: s1,
      specPaths: [DOC_PATH],
      paths: [],
      from: s1,
    }),
  });
  storeSyn.setStatus(revRow.id, "running");
  assert.equal(
    storeSyn.setStatusIf(revRow.id, "running", "done", {
      reviewVerdict: { verdict: "OK", blockers: 0 },
    }),
    true,
  );
  await verifySpecBeforeCodeGate({
    taskKey: "DEMO-2",
    role: "executor",
    noCode: false,
    level: "medium",
    store: storeSyn,
    cmd,
    repoRoot: repo,
    baseSha: s1,
    approvalMode: "auto",
    workGraphMode: "strict",
  });
  assert.ok(storeSyn.getSpecContract("DEMO-2")?.approval_id, "gate synthesized contract");
  assert.equal(storeSyn.listSpecAcceptedRanges("DEMO-2").length, 0, "gate synthesis must NOT add accepted range");
});

// ---------------------------------------------------------------------------
// (ж): B != contract.specSha, цель удалила файл, который менял участвующий диапазон
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (ж): B != specSha, цель удалила файл, который менял участвующий диапазон → modify-delete-conflict на обеих точках входа", async () => {
  const repo = initRepo("plug576-zh-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, OTHER_DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // r1 edits BOTH DOC_PATH and OTHER_DOC_PATH -> lands on main
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  writeRel(repo, OTHER_DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH, OTHER_DOC_PATH], round: 1 }), true);

  // Task branch does r2 touching only DOC_PATH (so OTHER_DOC_PATH has baseOid === specOid relative to B = s1)
  git(repo, ["checkout", "-b", "task", s1]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: s1, headSha: s2, specPaths: [DOC_PATH, OTHER_DOC_PATH], round: 2 }), true);

  // Target deletes OTHER_DOC_PATH
  git(repo, ["checkout", "main"]);
  removeRel(repo, OTHER_DOC_PATH);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target deletes OTHER_DOC_PATH"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);

  // Task branch merges main (even if OTHER_DOC_PATH was kept modified or deleted -> modify-delete-conflict)
  git(repo, ["checkout", "task"]);
  git(repo, ["merge", "--no-ff", "main", "-m", "merge main"]);
  const merged = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pub = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: merged,
    publishedSha: pub,
    remoteBaseSha: mainTip,
    expectOk: false,
    expectedReason: "modify-delete-conflict",
  });
});

// ---------------------------------------------------------------------------
// (з): сокращённый specSha + сбой git rev-parse → docs-gate git-error, гейт строгий
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (з): сокращённый specSha и сбой git rev-parse → docs-gate: git-error, гейт до кода: строгий путь", async () => {
  const repo = initRepo("plug576-z-");
  const realCmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  const shortS1 = s1.slice(0, 10);

  // Target advances after s1 with foreign rewrite of S4_R1
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4b.", "FOREIGN 4b."));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign rewrite"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pub = git(repo, ["rev-parse", "HEAD"]);

  store.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: shortS1,
    approvalId: `appr:proj-demo:DEMO-1:${shortS1}:1`,
    preparedBaseSha: b1,
  });

  // Fake CmdRunner: fail git rev-parse specifically for shortS1^{commit}
  const failingCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (
        file === "git" &&
        args[0] === "rev-parse" &&
        args.includes(`${shortS1}^{commit}`)
      ) {
        return { exitCode: 128, stdout: "", stderr: "fatal: simulated rev-parse failure" };
      }
      return realCmd.run(file, args, opts);
    },
  };

  // docs-gate -> git-error
  const docsErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store,
      cmd: failingCmd,
      repoRoot: repo,
      publishedSha: pub,
      remoteBaseSha: mainTip,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.match(docsErr.message, /git-error/, docsErr.message);

  // pre-code gate -> strict path (old strict error without three-way diagnostic)
  const gateErr = await captureErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      noCode: false,
      level: "medium",
      store,
      cmd: failingCmd,
      repoRoot: repo,
      baseSha: mainTip,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.doesNotMatch(gateErr.message, /target-only/, gateErr.message);
  assert.doesNotMatch(gateErr.message, /git-error/, "gate must fall back to strict path");
});

// ---------------------------------------------------------------------------
// (и): части без текста (п.7.4)
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (и): части без текста — </details>, ---, ```ts пропускаются; | да | нет | даёт accepted-deletion-restored", async () => {
  // Unit assertions for isTextlessSpecLine
  for (const line of ["", "   \t", "---", "***", "```", "~~~", "|---|:---:|", ">", "<details>", "</details>", "  </summary>  ", "<br/>", "<br />", "```ts", "~~~yaml", "````diff"]) {
    assert.equal(isTextlessSpecLine(line), true, `expected textless: ${JSON.stringify(line)}`);
  }
  for (const line of ["| да | нет |", "Rule 1", "<details open>", "<summary>Title</summary>", "```ts title=foo"]) {
    assert.equal(isTextlessSpecLine(line), false, `expected textful: ${JSON.stringify(line)}`);
  }

  const repo = initRepo("plug576-i-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  const baseDoc = BASE_TEXT + "\n<details>\nOld details text.\n</details>\n\n```ts\nconst old = 1;\n```\n\n| да | нет |\n";
  writeRel(repo, DOC_PATH, baseDoc);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // Spec deletes </details>, ```ts, and adds a standalone `---` block (between S1 and S2) + S4_R1
  const specDoc =
    H_R1 +
    S1 +
    "---\n\n" +
    S2 +
    S4_R1 +
    "\n<details>\nOld details text.\n\nconst old = 1;\n```\n\n| да | нет |\n";
  writeRel(repo, DOC_PATH, specDoc);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  // Foreign removes standalone `---` AND adds </details> and ```ts in another section -> PASS
  const mainDocOk =
    H_OTHER +
    S1 +
    S2 +
    S4_R1 +
    "\n<details>\nOld details text.\n\nconst old = 1;\n```\n\n| да | нет |\n" +
    S5_OTHER +
    "\n</details>\n```ts\nconst foreign = 2;\n```\n";
  writeRel(repo, DOC_PATH, mainDocOk);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign textless additions and removal"]);
  const mainOk = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainOk]);
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubOk = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mainOk,
    publishedSha: pubOk,
    remoteBaseSha: mainOk,
    expectOk: true,
  });

  // Now task deletes ONLY `| да | нет |`, foreign adds another `| да | нет |` -> accepted-deletion-restored
  const store2 = makeStore();
  seedTask(store2);
  git(repo, ["checkout", "-b", "textful-del", b1]);
  writeRel(repo, DOC_PATH, baseDoc.replace("| да | нет |\n", "") + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "delete table row"]);
  const sDel = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store2, cmd, { repo, baseSha: b1, headSha: sDel, specPaths: [DOC_PATH], round: 1 }), true);

  writeRel(repo, DOC_PATH, baseDoc.replace("| да | нет |\n", "") + S4_R1 + S5_OTHER + "| да | нет |\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign adds same table row"]);
  const mainBad = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainBad]);
  writeRel(repo, "src/app.ts", "export const y = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubBad = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store: store2,
    cmd,
    repo,
    currentBaseSha: mainBad,
    publishedSha: pubBad,
    remoteBaseSha: mainBad,
    expectOk: false,
    expectedReason: "accepted-deletion-restored",
  });
});

// ---------------------------------------------------------------------------
// (к): отбор диапазонов один раз на вызов; теневой проход не пишет журнал
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (к): отбор диапазонов выполняется один раз на вызов при двух файлах; readOnly (теневой проход) не пишет журнал", async () => {
  const repo = initRepo("plug576-k-");
  const realCmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, OTHER_DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  writeRel(repo, OTHER_DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, realCmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH, OTHER_DOC_PATH], round: 1 }), true);

  git(repo, ["checkout", "-b", "task", s1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, realCmd, { repo, baseSha: s1, headSha: s2, specPaths: [DOC_PATH, OTHER_DOC_PATH], round: 2 }), true);

  git(repo, ["checkout", "main"]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S5_OTHER + "\n" + S2 + S4_R1);
  writeRel(repo, OTHER_DOC_PATH, H_OTHER + S1 + S5_OTHER + "\n" + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign edits both"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);

  git(repo, ["checkout", "task"]);
  git(repo, ["merge", "--no-ff", "main", "-m", "merge main"]);
  const merged = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const ok = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pub = git(repo, ["rev-parse", "HEAD"]);

  // Spy on git calls for docs-gate (2 files in contract)
  const spiedDocs = spyCmd(realCmd);
  const docsLogs: string[] = [];
  await verifyReleaseDocumentsGate({
    taskKey: "DEMO-1",
    store,
    cmd: spiedDocs.cmd,
    repoRoot: repo,
    publishedSha: pub,
    remoteBaseSha: mainTip,
    workGraphMode: "strict",
    project: { target: { branch: "main" } } as any,
    log: { info: (m) => docsLogs.push(m) },
  });
  const rangeSelectDiffs = spiedDocs.calls.filter(
    (c) => c[0] === "git" && c[1] === "diff" && c.includes("--quiet") && c.includes(b1) && c.includes(s1) && c.includes(`:(literal)${OTHER_DOC_PATH}`),
  );
  assert.equal(rangeSelectDiffs.length, 1, `expected selectAcceptedRanges to run once across both docs, got ${rangeSelectDiffs.length}`);
  assert.equal(docsLogs.filter((l) => l.includes("accepted-ranges-intact")).length, 2);

  // Shadow pass (readOnly: true) writes NO log lines
  const shadowLogs: string[] = [];
  await verifySpecBeforeCodeGate({
    taskKey: "DEMO-1",
    role: "executor",
    noCode: false,
    level: "medium",
    store,
    cmd: realCmd,
    repoRoot: repo,
    baseSha: merged,
    workGraphMode: "strict",
    readOnly: true,
    project: { target: { branch: "main" } } as any,
    log: { info: (m) => shadowLogs.push(m) },
  });
  assert.equal(shadowLogs.length, 0, `readOnly pass must emit no log lines, got: ${shadowLogs.join("; ")}`);
});

// ---------------------------------------------------------------------------
// (м): частичное попадание диапазона в цель (пп. 8.2–8.4, 8.7)
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (м): частичное попадание по --first-parent, правка/удаление во втором коммите, влитая цель и лимит ACCEPTED_CHAIN_MAX", async () => {
  const repo = initRepo("plug576-m-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // Two-commit spec range: c1 adds S4_R1, s1 keeps 4a/4b, rewrites 4c, adds S4_R2_ADD
  git(repo, ["checkout", "-b", "spec-work", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec part 1 (c1)"]);
  const c1 = git(repo, ["rev-parse", "HEAD"]);

  const s4Updated = S4_R1.replace("First rule 4c.", "First rule 4c rewritten in c2.");
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + s4Updated + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec part 2 (s1)"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  const store = makeStore();
  seedTask(store);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  // Only c1 landed on main (e_1 = c1 != s1)!
  // Case m1: foreign rewrites surviving line 4a from c1 -> accepted-block-missing
  git(repo, ["checkout", "-b", "main-m1", c1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4a.", "FOREIGN 4a."));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign rewrites surviving c1 line"]);
  const mainM1 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainM1]);

  git(repo, ["checkout", "-b", "task-m1", s1]);
  try {
    git(repo, ["merge", "--no-ff", "main-m1", "-m", "merge m1"]);
  } catch {
    writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + s4Updated.replace("First rule 4a.", "FOREIGN 4a.") + S4_R2_ADD);
    git(repo, ["add", DOC_PATH]);
    git(repo, ["commit", "-m", "merge m1"]);
  }
  const mergedM1 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const m = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code m1"]);
  const pubM1 = git(repo, ["rev-parse", "HEAD"]);
  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mergedM1,
    publishedSha: pubM1,
    remoteBaseSha: mainM1,
    expectOk: false,
    expectedReason: "accepted-block-missing",
  });

  // Case m2: foreign adds section before S2 and bumps revision -> PASS
  git(repo, ["checkout", "-b", "main-m2", c1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S5_OTHER + "\n" + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign adds s5"]);
  const mainM2 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainM2]);

  git(repo, ["checkout", "-b", "task-m2", s1]);
  git(repo, ["merge", "--no-ff", "main-m2", "-m", "merge m2"]);
  const mergedM2 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const m = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code m2"]);
  const pubM2 = git(repo, ["rev-parse", "HEAD"]);
  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mergedM2,
    publishedSha: pubM2,
    remoteBaseSha: mainM2,
    expectOk: true,
  });

  // Case m3: foreign rewrites 4c (which s1 ITSELF rewrote in c2!) -> п.8 skips 4c, normal three-way decides (semantic conflict -> unexplained-conflict-hunk, NOT accepted-block-missing)
  git(repo, ["checkout", "-b", "main-m3", c1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4c.", "FOREIGN 4c."));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign rewrites 4c"]);
  const mainM3 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainM3]);

  git(repo, ["checkout", "-b", "task-m3", s1]);
  try {
    git(repo, ["merge", "--no-ff", "main-m3", "-m", "merge m3"]);
  } catch {
    writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + s4Updated + S4_R2_ADD);
    git(repo, ["add", DOC_PATH]);
    git(repo, ["commit", "-m", "merge m3"]);
  }
  const mergedM3 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const m = 3;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code m3"]);
  const pubM3 = git(repo, ["rev-parse", "HEAD"]);
  await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: mergedM3,
    publishedSha: pubM3,
    remoteBaseSha: mainM3,
    expectOk: false,
    expectedReason: "unexplained-conflict-hunk",
  });

  // Case m4: second commit deleted c1's section -> п.8 skips it -> PASS
  git(repo, ["checkout", "-b", "spec-del-c1", c1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "c2 deletes c1 section"]);
  const sDelC1 = git(repo, ["rev-parse", "HEAD"]);
  const storeM4 = makeStore();
  seedTask(storeM4);
  assert.equal(await materializeSpecAcceptance(storeM4, cmd, { repo, baseSha: b1, headSha: sDelC1, specPaths: [DOC_PATH], round: 1 }), true);

  git(repo, ["checkout", "-b", "main-m4", c1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S5_OTHER + "\n" + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign s5"]);
  const mainM4 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainM4]);

  git(repo, ["checkout", "-b", "task-m4", sDelC1]);
  git(repo, ["merge", "--no-ff", "main-m4", "-m", "merge m4"]);
  const mergedM4 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const m = 4;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code m4"]);
  const pubM4 = git(repo, ["rev-parse", "HEAD"]);
  await runBothGates({
    store: storeM4,
    cmd,
    repo,
    currentBaseSha: mergedM4,
    publishedSha: pubM4,
    remoteBaseSha: mainM4,
    expectOk: true,
  });

  // Case m5: range NOT in main, but main was merged INTO the range (second parent of merge); foreign later edits its own lines -> PASS (first-parent chain has no ancestor of B)
  const H_BASE = hdr("1.3 (r1.3 / DEMO-0)", "2026-12-01");
  git(repo, ["checkout", "-b", "main-m5", b1]);
  writeRel(repo, DOC_PATH, H_BASE + S1 + S5_OTHER + "\n" + S2);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign c_main"]);
  const mainMergeParent = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "spec-m5", b1]);
  writeRel(repo, DOC_PATH, H_BASE + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec local"]);
  git(repo, ["merge", "--no-ff", mainMergeParent, "-m", "merge main into spec range"]);
  const sM5 = git(repo, ["rev-parse", "HEAD"]);
  const storeM5 = makeStore();
  seedTask(storeM5);
  assert.equal(await materializeSpecAcceptance(storeM5, cmd, { repo, baseSha: b1, headSha: sM5, specPaths: [DOC_PATH], round: 1 }), true);

  // Foreign now rewrites its own S5_OTHER on main-m5
  git(repo, ["checkout", "main-m5"]);
  writeRel(
    repo,
    DOC_PATH,
    H_BASE +
      S1 +
      S5_OTHER.replace("Foreign rule 5a.", "Foreign rule 5a v2.") +
      "\n" +
      S2,
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign edits own s5"]);
  const mainM5Tip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainM5Tip]);

  git(repo, ["checkout", "spec-m5"]);
  git(repo, ["merge", "--no-ff", "main-m5", "-m", "merge main-m5"]);
  const mergedM5 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const m = 5;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code m5"]);
  const pubM5 = git(repo, ["rev-parse", "HEAD"]);
  await runBothGates({
    store: storeM5,
    cmd,
    repo,
    currentBaseSha: mergedM5,
    publishedSha: pubM5,
    remoteBaseSha: mainM5Tip,
    expectOk: true,
  });

  // Case m6: chain longer than ACCEPTED_CHAIN_MAX -> last range includes hint, older range does NOT
  git(repo, ["update-ref", "refs/remotes/origin/main", mainM2]);
  const fakeLongOut = Array.from({ length: ACCEPTED_CHAIN_MAX + 1 }, (_, i) =>
    `${i.toString(16).padStart(40, "a")}`,
  ).join("\n");
  const longChainCmd = (targetRange: string): CmdRunner => ({
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "rev-list" && args.includes("--first-parent") && args.includes(targetRange)) {
        return { exitCode: 0, stdout: fakeLongOut, stderr: "" };
      }
      return cmd.run(file, args, opts);
    },
  });

  // Last range exceeds limit -> hint present
  const lastLongDocsErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store,
      cmd: longChainCmd(`${b1}..${s1}`),
      repoRoot: repo,
      publishedSha: pubM2,
      remoteBaseSha: mainM2,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.match(lastLongDocsErr.message, /длиннее 500 коммитов; выход — новое принятие спеки задачи/);
  const lastLongLogs: string[] = [];
  await captureErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      noCode: false,
      level: "medium",
      store,
      cmd: longChainCmd(`${b1}..${s1}`),
      repoRoot: repo,
      baseSha: mergedM2,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
      log: { info: (m) => lastLongLogs.push(m) },
    }),
  );
  assert.ok(lastLongLogs.includes("orchestrator: spec-in-target gate DEMO-1: strict (git-error)"));

  // Older (non-last) range exceeds limit -> NO hint
  git(repo, ["checkout", "-b", "spec-m6-r2", s1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + s4Updated + S4_R2_ADD + "\nExtra line r2.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r2"]);
  const sM6R2 = git(repo, ["rev-parse", "HEAD"]);
  const storeOldLong = makeStore();
  seedTask(storeOldLong);
  assert.equal(await materializeSpecAcceptance(storeOldLong, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);
  assert.equal(await materializeSpecAcceptance(storeOldLong, cmd, { repo, baseSha: s1, headSha: sM6R2, specPaths: [DOC_PATH], round: 2 }), true);
  git(repo, ["merge", "--no-ff", "main-m2", "-m", "merge m2"]);
  const mergedM6 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const m = 6;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code m6"]);
  const pubM6 = git(repo, ["rev-parse", "HEAD"]);

  const oldLongDocsErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store: storeOldLong,
      cmd: longChainCmd(`${b1}..${s1}`),
      repoRoot: repo,
      publishedSha: pubM6,
      remoteBaseSha: mainM2,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.match(oldLongDocsErr.message, /длиннее 500 коммитов/);
  assert.doesNotMatch(oldLongDocsErr.message, /выход — новое принятие спеки задачи/);
});

// ---------------------------------------------------------------------------
// (н): окно в задании ревьюеру (п.8.8)
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (н): окно в задании ревьюеру — shown/clean, перевыпуск, предок без переноса, сбой git (явный и выведенный), обрезка >20 пунктов и >40 строк, bugfix/без договора, цикл правки и runApprove", async () => {
  const repo = initRepo("plug576-n-");
  const cmd = createCmd();
  const store = makeStore();
  seedTask(store);

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, "src/app.ts", "export const v = 0;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(await materializeSpecAcceptance(store, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  // Foreign edit to accepted line merged before amendment base pre_spec_amend_sha
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4b.", "FOREIGN WINDOW EDIT 4b."));
  writeRel(repo, "src/app.ts", "export const v = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code + merged foreign edit"]);
  const amendBase = git(repo, ["rev-parse", "HEAD"]);

  // Spec amendment on top of amendBase
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1.replace("First rule 4b.", "FOREIGN WINDOW EDIT 4b.") + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec amend"]);
  const amendHead = git(repo, ["rev-parse", "HEAD"]);

  // Revoke contract as in post-code amend cycle (so baseline comes from amend-payload!)
  store.revokeSpecContractApproval("DEMO-1");
  store.updateTask("DEMO-1", {
    node: "spec_review",
    status: "running",
    spec_sha: amendHead,
    payload: JSON.stringify({
      pre_spec_amend_sha: amendBase,
      previous_spec_sha: s1,
      spec_path: DOC_PATH,
    }),
  });

  // 1) Explicit spec_review -> computes window from baseline.specSha (s1), shows block, logs once
  const spawned: Array<Record<string, any>> = [];
  const logs: string[] = [];
  const delDeps = makeDelegateDeps(store, cmd, repo, spawned, logs);
  const res1 = await runDelegate(
    {
      taskKey: "DEMO-1",
      level: "review",
      kind: "spec_review",
      baseSha: amendBase,
      from: amendHead,
      caller: demoCaller(),
    },
    delDeps,
  );
  assert.equal(res1.ok, true);
  assert.equal(logs.filter((l) => l === "orchestrator: spec-accepted-window DEMO-1: shown 1").length, 1);
  const delRow = store.get(res1.delegationId)!;
  const att = JSON.parse(delRow.attach!);
  assert.equal(att.acceptedWindow?.outcome, "shown 1");
  assert.equal(att.acceptedWindow?.contractSpecSha, s1);
  assert.equal(att.acceptedWindow?.baseSha, amendBase);
  const prompt1 = String(spawned[0]?.instructions ?? spawned[0]?.prompt ?? "");
  assert.match(prompt1, /Изменённые принятые строки задачи/);
  assert.match(prompt1, /First rule 4b\./);
  assert.match(prompt1, /FOREIGN WINDOW EDIT 4b\./);
  assert.match(prompt1, /все пункты согласованы/);

  // 2) Watchdog reissue via dispatchDelegationRow -> same block, log NOT repeated
  const spawnedBefore = spawned.length;
  const logsBefore = logs.length;
  const reissuedRow = store.insert({
    taskKey: "DEMO-1-REISSUE",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    level: "review",
    route: "rev",
    preset: "rev-preset",
    provider: "demo",
    round: 2,
    continueFrom: amendHead,
    attach: delRow.attach,
  });
  await dispatchToRoute(reissuedRow, {}, delDeps);
  assert.equal(spawned.length, spawnedBefore + 1);
  const promptReissue = String(spawned[spawnedBefore]?.instructions ?? spawned[spawnedBefore]?.prompt ?? "");
  assert.match(promptReissue, /Изменённые принятые строки задачи/);
  assert.equal(
    logs.slice(logsBefore).filter((l) => l.includes("spec-accepted-window")).length,
    0,
    "reissue must NOT repeat spec-accepted-window log",
  );

  // 3) Verdict OK -> materialize records window_outcome = 'shown 1'
  store.setStatus(delRow.id, "done");
  const matOk = await materializeSpecReviewContractOnVerdict({
    store,
    delegation: {
      id: delRow.id,
      task_key: "DEMO-1",
      project_id: "proj-demo",
      attach: delRow.attach,
      finished_at: Date.now(),
    },
    reviewVerdict: { verdict: "OK", blockers: 0 },
    cmd,
    approvalMode: "auto",
    workGraphMode: "strict",
  });
  assert.equal(matOk, true);
  const rangesAfter = store.listSpecAcceptedRanges("DEMO-1");
  assert.equal(rangesAfter.length, 2);
  assert.equal(rangesAfter[1]!.window_outcome, "shown 1");

  // 4) Clean window when baseSha is ancestor of contract.specSha -> no diff calls
  const spied = spyCmd(cmd);
  const cleanAnc = await computeAcceptedWindow({
    cmd: spied.cmd,
    cwd: repo,
    contractSpecSha: s1,
    baseSha: b1,
    contractPaths: [DOC_PATH],
    acceptedBaseSha: b1,
  });
  assert.equal(cleanAnc.ok, true);
  if (cleanAnc.ok) assert.equal(cleanAnc.window.outcome, "clean");
  assert.equal(
    spied.calls.filter((c) => c[0] === "git" && c[1] === "diff").length,
    0,
    "ancestor base must not call git diff",
  );
  assert.equal(formatAcceptedWindowPrompt(cleanAnc.ok ? cleanAnc.window : null), undefined);

  // 5) Clean window (no edits to accepted lines between s1 and R) -> clean, no block
  git(repo, ["checkout", "-b", "clean-win", s1]);
  writeRel(repo, "src/app.ts", "export const clean = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code only"]);
  const cleanBase = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "clean amend"]);
  const cleanHead = git(repo, ["rev-parse", "HEAD"]);

  const storeClean = makeStore();
  seedTask(storeClean, { taskKey: "DEMO-2" });
  assert.equal(await materializeSpecAcceptance(storeClean, cmd, { taskKey: "DEMO-2", repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);
  const cleanSpawned: Array<Record<string, any>> = [];
  const cleanLogs: string[] = [];
  const cleanDel = await runDelegate(
    {
      taskKey: "DEMO-2",
      level: "review",
      kind: "spec_review",
      baseSha: cleanBase,
      from: cleanHead,
      caller: demoCaller(),
    },
    makeDelegateDeps(storeClean, cmd, repo, cleanSpawned, cleanLogs),
  );
  assert.equal(cleanLogs.filter((l) => l === "orchestrator: spec-accepted-window DEMO-2: clean").length, 1);
  const cleanAtt = JSON.parse(storeClean.get(cleanDel.delegationId)!.attach!);
  assert.equal(cleanAtt.acceptedWindow?.outcome, "clean");
  assert.doesNotMatch(String(cleanSpawned[0]?.instructions ?? ""), /Изменённые принятые строки задачи/);
  storeClean.setStatus(cleanDel.delegationId, "done");
  await materializeSpecReviewContractOnVerdict({
    store: storeClean,
    delegation: {
      id: cleanDel.delegationId,
      task_key: "DEMO-2",
      project_id: "proj-demo",
      attach: storeClean.get(cleanDel.delegationId)!.attach,
      finished_at: Date.now(),
    },
    reviewVerdict: { verdict: "OK", blockers: 0 },
    cmd,
    approvalMode: "auto",
    workGraphMode: "strict",
  });
  assert.equal(storeClean.listSpecAcceptedRanges("DEMO-2")[1]!.window_outcome, "clean");

  // 6) Git error in computeAcceptedWindow -> spec-review-invalid-range (git-error) in BOTH explicit AND inferred (§35.8) paths
  const failWinCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "merge-base" && args[1] === "--is-ancestor" && args[2] === amendBase && args[3] === s1) {
        return { exitCode: 128, stdout: "", stderr: "simulated git error", timedOut: true };
      }
      return cmd.run(file, args, opts);
    },
  };
  const storeErr = makeStore();
  seedTask(storeErr, { taskKey: "DEMO-3" });
  assert.equal(await materializeSpecAcceptance(storeErr, cmd, { taskKey: "DEMO-3", repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH], round: 1 }), true);

  const expErr = await captureErr(
    runDelegate(
      {
        taskKey: "DEMO-3",
        level: "review",
        kind: "spec_review",
        baseSha: amendBase,
        from: amendHead,
        caller: demoCaller(),
      },
      makeDelegateDeps(storeErr, failWinCmd, repo, [], []),
    ),
    "spec-review-invalid-range",
  );
  assert.match(expErr.message, /не удалось вычислить окно принятых строк/);

  // Inferred path (§35.8: NO kind: "spec_review", task node not spec_review)
  const infErr = await captureErr(
    runDelegate(
      {
        taskKey: "DEMO-3",
        level: "review",
        baseSha: amendBase,
        from: amendHead,
        caller: demoCaller(),
      },
      makeDelegateDeps(storeErr, failWinCmd, repo, [], []),
    ),
    "spec-review-invalid-range",
  );
  assert.match(infErr.message, /не удалось вычислить окно принятых строк/);

  // 7) Truncation: 21 items (>20) and >40 lines in an item
  git(repo, ["checkout", "-b", "trunc-test", b1]);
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
    assert.match(block21, /показано 20 из 21 пунктов/);
    assert.match(block21, new RegExp(`редакции ${s21} → ${r21}, пути: ${DOC_PATH}`));
    assert.match(block21, /согласованы все 21 пунктов, в том числе скрытые/);
  }

  // >40 lines in a single hunk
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
    const it = win50.window.items![0]!;
    assert.equal(it.kind, "changed");
    if (it.kind === "changed") {
      assert.equal(it.beforeLines.length + it.afterLines.length, ACCEPTED_WINDOW_LINES_MAX);
    }
    const block50 = formatAcceptedWindowPrompt(win50.window)!;
    assert.match(block50, /строки обрезаны/);
  }

  // 8) Task without contract and bugfix contract -> no acceptedWindow, no block, no log
  for (const kind of ["none", "bugfix"] as const) {
    const st = makeStore();
    const key = kind === "none" ? "DEMO-NO" : "DEMO-BF";
    seedTask(st, { taskKey: key, route: kind === "bugfix" ? "fix" : "feature" });
    if (kind === "bugfix") {
      st.saveSpecContract({
        taskKey: key,
        projectId: "proj-demo",
        kind: "bugfix",
        specPath: DOC_PATH,
        specSection: "§2",
        specSha: s1,
        approvalId: `appr:proj-demo:${key}:${s1}:1`,
      });
    }
    const sp: Array<Record<string, any>> = [];
    const lg: string[] = [];
    const d = await runDelegate(
      {
        taskKey: key,
        level: "review",
        kind: "spec_review",
        baseSha: amendBase,
        from: amendHead,
        caller: demoCaller(),
      },
      makeDelegateDeps(st, cmd, repo, sp, lg),
    );
    const a = JSON.parse(st.get(d.delegationId)!.attach!);
    assert.equal(a.acceptedWindow, undefined);
    assert.doesNotMatch(String(sp[0]?.instructions ?? ""), /Изменённые принятые строки задачи/);
    assert.equal(lg.filter((l) => l.includes("spec-accepted-window")).length, 0);
  }

  // 9) runApprove on post-code amendment picks window_outcome from matching spec_review (or NULL if absent)
  const storeAppr = makeStore();
  seedTask(storeAppr, { taskKey: "DEMO-APPR", confirmationMode: "manual" });
  storeAppr.saveSpecContract({
    taskKey: "DEMO-APPR",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: null,
    approvalId: null,
    preparedBaseSha: b1,
  });
  storeAppr.updateTask("DEMO-APPR", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: amendHead,
    payload: JSON.stringify({
      gate_stage: "pre_code",
      pre_spec_amend_sha: amendBase,
      previous_spec_sha: s1,
      spec_path: DOC_PATH,
    }),
  });
  const revForAppr = storeAppr.insert({
    taskKey: "DEMO-APPR",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    level: "review",
    route: "rev",
    preset: "rev-preset",
    provider: "demo",
    round: 1,
    continueFrom: amendHead,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "DEMO-APPR",
      baseSha: amendBase,
      headSha: amendHead,
      acceptedWindow: { contractSpecSha: s1, baseSha: amendBase, outcome: "shown 2" },
    }),
  });
  storeAppr.setStatus(revForAppr.id, "done");

  await asOwner(() =>
    runApprove("DEMO-APPR", "ok", {
      store: storeAppr,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
    }),
  );
  const apprRanges = storeAppr.listSpecAcceptedRanges("DEMO-APPR");
  assert.equal(apprRanges.length, 1);
  assert.equal(apprRanges[0]!.base_sha, amendBase);
  assert.equal(apprRanges[0]!.spec_sha, amendHead);
  assert.equal(apprRanges[0]!.window_outcome, "shown 2");

  // Without matching spec_review -> window_outcome = NULL
  const storeApprNull = makeStore();
  seedTask(storeApprNull, { taskKey: "DEMO-APPR2", confirmationMode: "manual" });
  storeApprNull.saveSpecContract({
    taskKey: "DEMO-APPR2",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: null,
    approvalId: null,
    preparedBaseSha: b1,
  });
  storeApprNull.updateTask("DEMO-APPR2", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: amendHead,
    payload: JSON.stringify({
      gate_stage: "pre_code",
      pre_spec_amend_sha: amendBase,
      previous_spec_sha: s1,
      spec_path: DOC_PATH,
    }),
  });
  await asOwner(() =>
    runApprove("DEMO-APPR2", "ok", {
      store: storeApprNull,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
    }),
  );
  const apprRangesNull = storeApprNull.listSpecAcceptedRanges("DEMO-APPR2");
  assert.equal(apprRangesNull.length, 1);
  assert.equal(apprRangesNull[0]!.window_outcome, null);
});

// ---------------------------------------------------------------------------
// (о): миграция (п.8.1) — разовая, идемпотентная, без дублей
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (о): миграция task_spec_accepted_ranges заполняет только behavior_change с обоими SHA, повторный запуск не дублирует", () => {
  const migIdx = MIGRATIONS.findIndex((m) => m.includes("task_spec_accepted_ranges"));
  assert.ok(migIdx > 0, "migration for task_spec_accepted_ranges must exist");

  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, migIdx)) db.exec(m);

  const insertContract = db.prepare(`
    INSERT INTO task_spec_contracts (
      task_key, project_id, kind, spec_path, spec_sha, approval_id, prepared_base_sha, created_at, updated_at
    ) VALUES (?, 'proj-demo', ?, ?, ?, ?, ?, 100, 100)
  `);
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const shaC = "c".repeat(40);
  const shaD = "d".repeat(40);

  insertContract.run("DEMO-1", "behavior_change", DOC_PATH, shaB, "appr:1", shaA);
  insertContract.run("DEMO-2", "behavior_change", DOC_PATH, shaC, "appr:2", null);
  insertContract.run("DEMO-3", "behavior_change", DOC_PATH, shaC, "appr:3", "   ");
  insertContract.run("DEMO-4", "bugfix", DOC_PATH, shaD, "appr:4", shaA);

  db.exec(MIGRATIONS[migIdx]!);
  const store = new DelegationStore(db);
  assert.equal(store.listSpecAcceptedRanges("DEMO-1").length, 1);
  assert.deepEqual(
    {
      seq: store.listSpecAcceptedRanges("DEMO-1")[0]!.seq,
      base_sha: store.listSpecAcceptedRanges("DEMO-1")[0]!.base_sha,
      spec_sha: store.listSpecAcceptedRanges("DEMO-1")[0]!.spec_sha,
      window_outcome: store.listSpecAcceptedRanges("DEMO-1")[0]!.window_outcome,
    },
    { seq: 1, base_sha: shaA, spec_sha: shaB, window_outcome: null },
  );
  assert.equal(store.listSpecAcceptedRanges("DEMO-2").length, 0);
  assert.equal(store.listSpecAcceptedRanges("DEMO-3").length, 0);
  assert.equal(store.listSpecAcceptedRanges("DEMO-4").length, 0);

  // Re-running migration SQL is idempotent (no duplicates, no error)
  db.exec(MIGRATIONS[migIdx]!);
  assert.equal(store.listSpecAcceptedRanges("DEMO-1").length, 1);
  db.close();
});

test("PLUG-576 §44.6 п.8 (о): случаи п.7 (а)–(м) с записью из миграции (договор до миграции, git) дают прежние исходы", () => {
  // Тесты п.7 (tests/spec-gate-plug563.test.ts) в режиме PLUG576_RANGES_VIA_MIGRATION=1:
  // договор пишется в базу до миграции task_spec_accepted_ranges, запись диапазона создаёт
  // сама миграция (проверяется в seedContract), исходы гейта до кода и docs-gate — прежние.
  const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
  // NODE_TEST_CONTEXT запрещает вложенный запуск раннера — дочернему процессу он не передаётся.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PLUG576_RANGES_VIA_MIGRATION: "1" };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--import",
      "./tests/register-hooks.ts",
      "--test",
      "--test-reporter=tap",
      "tests/spec-gate-plug563.test.ts",
    ],
    {
      cwd: pluginRoot,
      encoding: "utf8",
      env: childEnv,
      timeout: 900_000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  const count = (name: string) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(out)?.[1] ?? NaN);
  assert.equal(res.status, 0, out.slice(-4000));
  assert.equal(count("fail"), 0, out.slice(-4000));
  assert.ok(count("pass") >= 14, `ожидалось не меньше 14 тестов, ${out.slice(-2000)}`);
  assert.match(out, /^ok \d+ - PLUG-576 §44\.6 п\.8 \(о\): прогон п\.7 шёл с записями диапазона из миграции$/m);
  for (const c of ["(а, м)", "(б)", "(в)", "(г)", "(д)", "(е)", "(ж)", "(з)", "(и)", "(л)"]) {
    assert.ok(out.includes(`ok `) && out.includes(`§44.6 п.7 ${c}`), `нет случая п.7 ${c} в прогоне`);
  }
});

// ---------------------------------------------------------------------------
// (п): ручной режим (А1–А3)
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (п): ручной режим А1–А3 — approve с ревью, пустой prepared_base_sha, А2, А3 derived/unknown/git-error до перехода, без cmd/shadow/sha-…", async () => {
  const repo = initRepo("plug576-p-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", b1]);

  git(repo, ["checkout", "-b", "feat", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // 1) A1: manual approve after finished spec_review -> records (b1, s1, window_outcome) without changing prepared_base_sha
  const storeA1 = makeStore();
  seedTask(storeA1, { taskKey: "DEMO-1", route: "feature", confirmationMode: "manual" });
  storeA1.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    preparedBaseSha: null,
  });
  storeA1.updateTask("DEMO-1", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: s1,
    payload: JSON.stringify({ gate_stage: "pre_code", spec_path: DOC_PATH }),
  });
  const rev1 = storeA1.insert({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    level: "review",
    route: "rev",
    preset: "rev-preset",
    provider: "demo",
    round: 1,
    continueFrom: s1,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey: "DEMO-1",
      baseSha: b1,
      headSha: s1,
      acceptedWindow: { contractSpecSha: b1, baseSha: b1, outcome: "clean" },
    }),
  });
  storeA1.setStatus(rev1.id, "done");

  await asOwner(() =>
    runApprove("DEMO-1", "ok", {
      store: storeA1,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
    }),
  );
  const a1Ranges = storeA1.listSpecAcceptedRanges("DEMO-1");
  assert.equal(a1Ranges.length, 1);
  assert.equal(a1Ranges[0]!.base_sha, b1);
  assert.equal(a1Ranges[0]!.spec_sha, s1);
  assert.equal(a1Ranges[0]!.window_outcome, "clean");
  assert.equal(storeA1.getSpecContract("DEMO-1")!.prepared_base_sha, null, "prepared_base_sha untouched");

  // B = s1, contract has empty prepared_base_sha, but A2 uses record (b1, s1) -> mode p.7 works (not strict!)
  git(repo, ["checkout", "-b", "main-after-s1", s1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1 + S5_OTHER);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign s5"]);
  const mainAfterS1 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainAfterS1]);
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubAfterS1 = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store: storeA1,
    cmd,
    repo,
    currentBaseSha: mainAfterS1,
    publishedSha: pubAfterS1,
    remoteBaseSha: mainAfterS1,
    expectOk: true,
  });

  // 2) A2 priority: newest record with spec_sha = contract.specSha wins over contract.prepared_base_sha
  const storeA2 = makeStore();
  seedTask(storeA2, { taskKey: "DEMO-A2" });
  storeA2.saveSpecContract({
    taskKey: "DEMO-A2",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    approvalId: `appr:proj-demo:DEMO-A2:${s1}:1`,
    preparedBaseSha: s1, // unusable (empty diff) in contract!
  });
  storeA2.addSpecAcceptedRange({ taskKey: "DEMO-A2", baseSha: b1, specSha: s1 }); // valid record!
  await runBothGates({
    store: storeA2,
    cmd,
    repo,
    taskKey: "DEMO-A2",
    currentBaseSha: mainAfterS1,
    publishedSha: pubAfterS1,
    remoteBaseSha: mainAfterS1,
    expectOk: true,
  });

  // 3) A3: manual approve WITHOUT review (simple route, behavior_change contract without preparedBaseSha)
  // Reset origin/main to b1 so s1 is NOT yet in target
  git(repo, ["update-ref", "refs/remotes/origin/main", b1]);

  // 3a) Git failure during derived-base calculation -> rejected BEFORE transition!
  const storeA3Err = makeStore();
  seedTask(storeA3Err, { taskKey: "DEMO-A3", route: "simple", confirmationMode: "manual" });
  storeA3Err.updateTask("DEMO-A3", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: s1,
    payload: JSON.stringify({ gate_stage: "pre_code", kind: "behavior_change", spec_path: DOC_PATH }),
  });
  const failMbCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "merge-base" && args[1] === "--all") {
        return { exitCode: 128, stdout: "", stderr: "timeout", timedOut: true };
      }
      return cmd.run(file, args, opts);
    },
  };
  const errLogs: string[] = [];
  const a3Err = await captureErr(
    asOwner(() =>
      runApprove("DEMO-A3", "ok", {
        store: storeA3Err,
        ctx: { cwd: repo },
        workGraphMode: "strict",
        cmd: failMbCmd,
        repoRoot: repo,
        log: { info: (m) => errLogs.push(m) },
      }),
    ),
  );
  assert.match(a3Err.message, /повтори approve/);
  const taskAfterErr = storeA3Err.getTask("DEMO-A3")!;
  assert.equal(taskAfterErr.node, "owner_gate");
  assert.equal(taskAfterErr.status, "waiting_approval");
  assert.equal(storeA3Err.getSpecContract("DEMO-A3"), null);
  assert.equal(storeA3Err.listSpecAcceptedRanges("DEMO-A3").length, 0);
  assert.equal(errLogs.length, 0);

  // 3b) Retry approve without git error -> transitions, saves contract, derives (b1, s1), logs derived
  const okLogs: string[] = [];
  await asOwner(() =>
    runApprove("DEMO-A3", "ok", {
      store: storeA3Err,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
      log: { info: (m) => okLogs.push(m) },
    }),
  );
  assert.equal(storeA3Err.getTask("DEMO-A3")!.node, "code");
  const a3Ranges = storeA3Err.listSpecAcceptedRanges("DEMO-A3");
  assert.equal(a3Ranges.length, 1);
  assert.equal(a3Ranges[0]!.base_sha, b1);
  assert.equal(a3Ranges[0]!.spec_sha, s1);
  assert.equal(a3Ranges[0]!.window_outcome, null);
  assert.ok(okLogs.includes(`orchestrator: spec-accepted-range DEMO-A3: derived ${b1}`));

  // 3c) Spec ALREADY in target at approval time -> no range, logs unknown (no review), B = s1 -> strict/accepted-base-unknown
  git(repo, ["update-ref", "refs/remotes/origin/main", mainAfterS1]);
  const storeInTarget = makeStore();
  seedTask(storeInTarget, { taskKey: "DEMO-IN", route: "simple", confirmationMode: "manual" });
  storeInTarget.updateTask("DEMO-IN", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: s1,
    payload: JSON.stringify({ gate_stage: "pre_code", kind: "behavior_change", spec_path: DOC_PATH }),
  });
  const inLogs: string[] = [];
  await asOwner(() =>
    runApprove("DEMO-IN", "ok", {
      store: storeInTarget,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
      log: { info: (m) => inLogs.push(m) },
    }),
  );
  assert.equal(storeInTarget.listSpecAcceptedRanges("DEMO-IN").length, 0);
  assert.ok(inLogs.includes("orchestrator: spec-accepted-range DEMO-IN: unknown (no review)"));
  const docsInErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-IN",
      store: storeInTarget,
      cmd,
      repoRoot: repo,
      publishedSha: pubAfterS1,
      remoteBaseSha: mainAfterS1,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.match(docsInErr.message, /accepted-base-unknown/);

  // 3d) Without cmd, in shadow mode, and with synthetic sha-... -> zero git calls, no range, logs unknown (no review), approve succeeds
  // Case without cmd:
  const storeNoCmd = makeStore();
  seedTask(storeNoCmd, { taskKey: "DEMO-NOCMD", route: "simple", confirmationMode: "manual" });
  storeNoCmd.updateTask("DEMO-NOCMD", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: s1,
    payload: JSON.stringify({ gate_stage: "pre_code", kind: "behavior_change", spec_path: DOC_PATH }),
  });
  const noCmdLogs: string[] = [];
  await asOwner(() =>
    runApprove("DEMO-NOCMD", "ok", {
      store: storeNoCmd,
      ctx: {},
      workGraphMode: "strict",
      log: { info: (m) => noCmdLogs.push(m) },
    }),
  );
  assert.equal(storeNoCmd.listSpecAcceptedRanges("DEMO-NOCMD").length, 0);
  assert.ok(noCmdLogs.includes("orchestrator: spec-accepted-range DEMO-NOCMD: unknown (no review)"));

  // Case shadow mode with spy cmd -> zero git calls
  const storeShadow = makeStore();
  seedTask(storeShadow, { taskKey: "DEMO-SH", route: "simple", confirmationMode: "manual" });
  storeShadow.updateTask("DEMO-SH", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: s1,
    payload: JSON.stringify({ gate_stage: "pre_code", kind: "behavior_change", spec_path: DOC_PATH }),
  });
  const spiedShadow = spyCmd(cmd);
  const shLogs: string[] = [];
  await asOwner(() =>
    runApprove("DEMO-SH", "ok", {
      store: storeShadow,
      ctx: { cwd: repo },
      workGraphMode: "shadow",
      cmd: spiedShadow.cmd,
      repoRoot: repo,
      log: { info: (m) => shLogs.push(m) },
    }),
  );
  assert.equal(spiedShadow.calls.length, 0, "shadow mode must not call git for derived base");
  assert.equal(storeShadow.listSpecAcceptedRanges("DEMO-SH").length, 0);
  assert.ok(shLogs.includes("orchestrator: spec-accepted-range DEMO-SH: unknown (no review)"));

  // Case synthetic sha-... in strict mode with spy cmd -> zero git calls
  const storeSynth = makeStore();
  seedTask(storeSynth, { taskKey: "DEMO-SYN", route: "simple", confirmationMode: "manual" });
  storeSynth.updateTask("DEMO-SYN", {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: "sha-demo-syn-1",
    payload: JSON.stringify({ gate_stage: "pre_code", kind: "behavior_change", spec_path: DOC_PATH }),
  });
  const spiedSynth = spyCmd(cmd);
  const synLogs: string[] = [];
  await asOwner(() =>
    runApprove("DEMO-SYN", "ok", {
      store: storeSynth,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd: spiedSynth.cmd,
      repoRoot: repo,
      log: { info: (m) => synLogs.push(m) },
    }),
  );
  assert.equal(spiedSynth.calls.length, 0, "synthetic sha-... must not call git");
  assert.equal(storeSynth.listSpecAcceptedRanges("DEMO-SYN").length, 0);
  assert.ok(synLogs.includes("orchestrator: spec-accepted-range DEMO-SYN: unknown (no review)"));
});

// ---------------------------------------------------------------------------
// (р): узкое исключение release §2 п.1 (пп. 7.6, 8.5)
// ---------------------------------------------------------------------------
test("PLUG-576 §44.6 п.8 (р): узкое исключение release §2 п.1 — обе ветки B, чужой файл проходит, файл из первого диапазона → modify-delete-conflict, сбой git при отборе", async () => {
  const repo = initRepo("plug576-r-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, OTHER_DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // Case 1: neither range touched OTHER_DOC_PATH -> target deletes OTHER_DOC_PATH -> target-deleted-foreign PASS
  git(repo, ["checkout", "-b", "foreign-del", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1 (DOC_PATH only)"]);
  const s1Foreign = git(repo, ["rev-parse", "HEAD"]);

  const storeForeign = makeStore();
  seedTask(storeForeign);
  storeForeign.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: `${DOC_PATH}, ${OTHER_DOC_PATH}`,
    specSha: s1Foreign,
    approvalId: `appr:proj-demo:DEMO-1:${s1Foreign}:1`,
    preparedBaseSha: b1,
  });
  storeForeign.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: b1, specSha: s1Foreign });

  // Target deletes OTHER_DOC_PATH (B = s1Foreign)
  removeRel(repo, OTHER_DOC_PATH);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target deletes untouched OTHER_DOC_PATH"]);
  const mainForeign = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainForeign]);
  writeRel(repo, "src/app.ts", "export const r = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubForeign = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store: storeForeign,
    cmd,
    repo,
    currentBaseSha: mainForeign,
    publishedSha: pubForeign,
    remoteBaseSha: mainForeign,
    expectOk: true,
  });

  // Case 2: r1 modified OTHER_DOC_PATH, r2 only modified DOC_PATH; target deletes OTHER_DOC_PATH
  // Check BOTH B != specSha AND B = specSha -> modify-delete-conflict on both gates!
  git(repo, ["checkout", "-b", "r1-touched", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  writeRel(repo, OTHER_DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r1 edits both"]);
  const s1Both = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "task-r2", s1Both]);
  writeRel(repo, DOC_PATH, H_R2 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r2 edits DOC_PATH only"]);
  const s2OnlyDoc = git(repo, ["rev-parse", "HEAD"]);

  const storeBoth = makeStore();
  seedTask(storeBoth);
  assert.equal(await materializeSpecAcceptance(storeBoth, cmd, { repo, baseSha: b1, headSha: s1Both, specPaths: [DOC_PATH, OTHER_DOC_PATH], round: 1 }), true);
  assert.equal(await materializeSpecAcceptance(storeBoth, cmd, { repo, baseSha: s1Both, headSha: s2OnlyDoc, specPaths: [DOC_PATH, OTHER_DOC_PATH], round: 2 }), true);

  // 2a: B = s1Both != s2OnlyDoc
  git(repo, ["checkout", "-b", "main-del-b-ne", s1Both]);
  removeRel(repo, OTHER_DOC_PATH);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target deletes OTHER_DOC_PATH"]);
  const mainDelNe = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainDelNe]);

  git(repo, ["checkout", "-b", "merge-del-ne", s2OnlyDoc]);
  git(repo, ["merge", "--no-ff", "main-del-b-ne", "-m", "merge del"]);
  const mergedDelNe = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const r = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubDelNe = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store: storeBoth,
    cmd,
    repo,
    currentBaseSha: mergedDelNe,
    publishedSha: pubDelNe,
    remoteBaseSha: mainDelNe,
    expectOk: false,
    expectedReason: "modify-delete-conflict",
  });

  // 2b: B = s2OnlyDoc === contract.specSha
  git(repo, ["checkout", "-b", "main-del-b-eq", s2OnlyDoc]);
  removeRel(repo, OTHER_DOC_PATH);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target deletes OTHER_DOC_PATH after s2"]);
  const mainDelEq = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainDelEq]);
  writeRel(repo, "src/app.ts", "export const r = 3;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubDelEq = git(repo, ["rev-parse", "HEAD"]);

  await runBothGates({
    store: storeBoth,
    cmd,
    repo,
    currentBaseSha: mainDelEq,
    publishedSha: pubDelEq,
    remoteBaseSha: mainDelEq,
    expectOk: false,
    expectedReason: "modify-delete-conflict",
  });

  // 2c: git error during range selection in step 1 -> docs-gate git-error, pre-code gate strict path
  git(repo, ["update-ref", "refs/remotes/origin/main", mainDelNe]);
  const failSelCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args[0] === "rev-parse" && args.includes(`${b1}^{commit}`)) {
        return { exitCode: 128, stdout: "", stderr: "simulated git failure", timedOut: true };
      }
      return cmd.run(file, args, opts);
    },
  };
  const docsSelErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store: storeBoth,
      cmd: failSelCmd,
      repoRoot: repo,
      publishedSha: pubDelNe,
      remoteBaseSha: mainDelNe,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
    }),
  );
  assert.match(docsSelErr.message, /git-error/);

  const gateSelLogs: string[] = [];
  const gateSelErr = await captureErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      noCode: false,
      level: "medium",
      store: storeBoth,
      cmd: failSelCmd,
      repoRoot: repo,
      baseSha: mergedDelNe,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
      log: { info: (m) => gateSelLogs.push(m) },
    }),
  );
  assert.ok(gateSelLogs.includes("orchestrator: spec-in-target gate DEMO-1: strict (git-error)"));
  assert.doesNotMatch(gateSelErr.message, /git-error/, "gate falls back to strict path");

  // 3) Журнал узкого исключения при B ≠ specSha (п.8.5): участвующий диапазон путь не менял →
  //    строка accepted-ranges-intact; сбой git diff по диапазону → строка refused git-error.
  git(repo, ["checkout", "-b", "r1-doc-only", b1]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r1 edits DOC_PATH only"]);
  const s1Doc = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-b", "r2-doc-only", s1Doc]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "r2 edits DOC_PATH only"]);
  const s2Doc = git(repo, ["rev-parse", "HEAD"]);

  const storeLog = makeStore();
  seedTask(storeLog);
  storeLog.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: `${DOC_PATH}, ${OTHER_DOC_PATH}`,
    specSha: s2Doc,
    approvalId: `appr:proj-demo:DEMO-1:${s2Doc}:2`,
    preparedBaseSha: s1Doc,
  });
  storeLog.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: b1, specSha: s1Doc });
  storeLog.addSpecAcceptedRange({ taskKey: "DEMO-1", baseSha: s1Doc, specSha: s2Doc });

  git(repo, ["checkout", "-b", "main-log", s1Doc]);
  removeRel(repo, OTHER_DOC_PATH);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "target deletes OTHER_DOC_PATH untouched by task"]);
  const mainLog = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainLog]);
  git(repo, ["checkout", "-b", "merge-log", s2Doc]);
  git(repo, ["merge", "--no-ff", "main-log", "-m", "merge main-log"]);
  const mergedLog = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const r = 4;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code"]);
  const pubLog = git(repo, ["rev-parse", "HEAD"]);

  const intactLogs: string[] = [];
  await runBothGates({
    store: storeLog,
    cmd,
    repo,
    currentBaseSha: mergedLog,
    publishedSha: pubLog,
    remoteBaseSha: mainLog,
    logLines: intactLogs,
    expectOk: true,
  });
  for (const kind of ["gate", "docs-gate"]) {
    assert.equal(
      intactLogs.filter((l) => l === `orchestrator: spec-in-target ${kind} DEMO-1 ${OTHER_DOC_PATH}: accepted-ranges-intact`).length,
      1,
      intactLogs.join("\n"),
    );
  }

  const failDiffCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (
        file === "git" &&
        args[0] === "diff" &&
        args[1] === "--quiet" &&
        args.includes(b1) &&
        args[args.length - 2] === "--" &&
        args[args.length - 1] === `:(literal)${OTHER_DOC_PATH}`
      ) {
        return { exitCode: 128, stdout: "", stderr: "simulated git diff failure", timedOut: false };
      }
      return cmd.run(file, args, opts);
    },
  };
  const diffErrLogs: string[] = [];
  const docsDiffErr = await captureErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store: storeLog,
      cmd: failDiffCmd,
      repoRoot: repo,
      publishedSha: pubLog,
      remoteBaseSha: mainLog,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
      log: { info: (m) => diffErrLogs.push(m) },
    }),
  );
  assert.match(docsDiffErr.message, /git-error/);
  const gateDiffErr = await captureErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      noCode: false,
      level: "medium",
      store: storeLog,
      cmd: failDiffCmd,
      repoRoot: repo,
      baseSha: mergedLog,
      workGraphMode: "strict",
      project: { target: { branch: "main" } } as any,
      log: { info: (m) => diffErrLogs.push(m) },
    }),
  );
  assert.match(gateDiffErr.message, new RegExp(OTHER_DOC_PATH));
  for (const kind of ["gate", "docs-gate"]) {
    assert.ok(
      diffErrLogs.includes(`orchestrator: spec-in-target ${kind} DEMO-1 ${OTHER_DOC_PATH}: refused git-error`),
      diffErrLogs.join("\n"),
    );
    assert.ok(
      !diffErrLogs.includes(`orchestrator: spec-in-target ${kind} DEMO-1 ${OTHER_DOC_PATH}: accepted-ranges-intact`),
      diffErrLogs.join("\n"),
    );
  }
});

// ---------------------------------------------------------------------------
// (п) дополнение: Д1 и Д2 в ручном режиме, А3 derived как первая редакция,
// спека в цели с пригодным preparedBaseSha договора приёмки, auto + ручной approve одной пары
// ---------------------------------------------------------------------------
function insertDoneSpecReview(
  store: DelegationStore,
  taskKey: string,
  baseSha: string,
  headSha: string,
  outcome = "clean",
): void {
  const row = store.insert({
    taskKey,
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    level: "review",
    route: "rev",
    preset: "rev-preset",
    provider: "demo",
    round: 1,
    continueFrom: headSha,
    attach: JSON.stringify({
      kind: "spec_review",
      taskKey,
      projectId: "proj-demo",
      baseSha,
      headSha,
      specPaths: [DOC_PATH],
      acceptedWindow: { contractSpecSha: baseSha, baseSha, outcome },
      paths: [],
      from: headSha,
    }),
  });
  store.setStatus(row.id, "done");
}

async function approveManualPreCode(
  store: DelegationStore,
  cmd: CmdRunner,
  repo: string,
  taskKey: string,
  specSha: string,
  logLines?: string[],
): Promise<void> {
  store.updateTask(taskKey, {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: specSha,
    payload: JSON.stringify({ gate_stage: "pre_code", kind: "behavior_change", spec_path: DOC_PATH }),
  });
  await asOwner(() =>
    runApprove(taskKey, "ok", {
      store,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
      log: logLines ? { info: (m: string) => logLines.push(m) } : undefined,
    }),
  );
}

async function approveManualAmend(
  store: DelegationStore,
  cmd: CmdRunner,
  repo: string,
  taskKey: string,
  preSha: string,
  previousSpecSha: string,
  newSpecSha: string,
): Promise<void> {
  store.revokeSpecContractApproval(taskKey);
  store.updateTask(taskKey, {
    node: "owner_gate",
    status: "waiting_approval",
    spec_sha: newSpecSha,
    payload: JSON.stringify({
      gate_stage: "pre_code",
      pre_spec_amend_sha: preSha,
      previous_spec_sha: previousSpecSha,
      spec_path: DOC_PATH,
    }),
  });
  await asOwner(() =>
    runApprove(taskKey, "ok", {
      store,
      ctx: { cwd: repo },
      workGraphMode: "strict",
      cmd,
      repoRoot: repo,
    }),
  );
}

/**
 * Две принятые редакции в ручном режиме: первая — А1 (approve после ревью) или
 * А3 (approve без ревью, база выведена из git), вторая — правка спеки после кода
 * через runApprove. Первая лежит на локальной main (s1), вторая — только в ветке задачи.
 */
async function buildManualTwoAcceptances(first: "review" | "derived") {
  const repo = initRepo(`plug576-pm-${first}-`);
  const cmd = createCmd();
  const store = makeStore();
  const taskKey = "DEMO-1";
  seedTask(store, { taskKey, route: first === "review" ? "feature" : "simple", confirmationMode: "manual" });

  writeRel(repo, DOC_PATH, BASE_TEXT);
  writeRel(repo, "src/app.ts", "export const v = 0;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", b1]);

  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1 (DEMO-1)"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  const firstLogs: string[] = [];
  if (first === "review") {
    store.saveSpecContract({
      taskKey,
      projectId: "proj-demo",
      kind: "behavior_change",
      specPath: DOC_PATH,
      specSha: s1,
      preparedBaseSha: null,
    });
    insertDoneSpecReview(store, taskKey, b1, s1);
  }
  await approveManualPreCode(store, cmd, repo, taskKey, s1, firstLogs);
  assert.equal(store.getTask(taskKey)!.node, "code");
  if (first === "derived") {
    assert.ok(firstLogs.includes(`orchestrator: spec-accepted-range ${taskKey}: derived ${b1}`), firstLogs.join("\n"));
  }
  const afterFirst = store.listSpecAcceptedRanges(taskKey);
  assert.equal(afterFirst.length, 1);
  assert.equal(afterFirst[0]!.base_sha, b1);
  assert.equal(afterFirst[0]!.spec_sha, s1);
  assert.equal(afterFirst[0]!.window_outcome, first === "review" ? "clean" : null);

  git(repo, ["checkout", "-b", "task/demo-1", s1]);
  writeRel(repo, "src/app.ts", "export const v = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code 1"]);
  const b2 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r2 amend (DEMO-1)"]);
  const s2 = git(repo, ["rev-parse", "HEAD"]);

  insertDoneSpecReview(store, taskKey, b2, s2, "shown 1");
  await approveManualAmend(store, cmd, repo, taskKey, b2, s1, s2);
  const ranges = store.listSpecAcceptedRanges(taskKey);
  assert.deepEqual(
    ranges.map((r) => [r.seq, r.base_sha, r.spec_sha, r.window_outcome]),
    [
      [1, b1, s1, first === "review" ? "clean" : null],
      [2, b2, s2, "shown 1"],
    ],
  );
  assert.equal(store.getSpecContract(taskKey)!.spec_sha, s2);
  return { repo, cmd, store, taskKey, b1, s1, b2, s2 };
}

async function checkManualD2D1(fx: Awaited<ReturnType<typeof buildManualTwoAcceptances>>): Promise<void> {
  const { repo, cmd, store, s1, s2 } = fx;

  // Д2 (п.8 (а)): первая в цели, вторая только в ветке задачи; чужой переписал строку первой.
  git(repo, ["checkout", "-b", "d2-main", s1]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S2 + S4_R1.replace("First rule 4b.", "FOREIGN REWRITE 4b."));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign rewrite of DEMO-1 r1 line (DEMO-2)"]);
  const d2Main = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", d2Main]);
  git(repo, ["checkout", "-b", "d2-task", s2]);
  git(repo, ["merge", "--no-ff", "d2-main", "-m", "merge d2-main"]);
  const d2Merged = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const v = 2;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code 2"]);
  const d2Pub = git(repo, ["rev-parse", "HEAD"]);
  const d2Logs: string[] = [];
  const d2 = await runBothGates({
    store,
    cmd,
    repo,
    currentBaseSha: d2Merged,
    publishedSha: d2Pub,
    remoteBaseSha: d2Main,
    logLines: d2Logs,
    expectOk: false,
    expectedReason: "accepted-block-missing",
  });
  assert.match(d2.gateErr!.message, /FOREIGN REWRITE 4b|First rule 4b/);
  assert.ok(d2Logs.includes(`orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: refused accepted-block-missing`), d2Logs.join("\n"));
  assert.ok(d2Logs.includes(`orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: refused accepted-block-missing`), d2Logs.join("\n"));

  // Д1 (п.8 (б)): обе в цели; чужой переписал строку первой, затем строку второй.
  const d1Variant = async (branch: string, text: string) => {
    git(repo, ["checkout", "-b", branch, s2]);
    writeRel(repo, DOC_PATH, text);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", branch]);
    const tip = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", tip]);
    writeRel(repo, "src/app.ts", `export const v = "${branch}";\n`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", `code ${branch}`]);
    const pub = git(repo, ["rev-parse", "HEAD"]);
    const r = await runBothGates({
      store,
      cmd,
      repo,
      currentBaseSha: tip,
      publishedSha: pub,
      remoteBaseSha: tip,
      expectOk: false,
      expectedReason: "accepted-block-missing",
    });
    assert.match(r.docsErr!.message, new RegExp(`общая база ${s2}`));
  };
  await d1Variant("d1-r1-rewrite", H_OTHER + S1 + S2 + S4_R1.replace("First rule 4a.", "FOREIGN 4a.") + S4_R2_ADD);
  await d1Variant("d1-r2-rewrite", H_OTHER + S1 + S2 + S4_R1 + S4_R2_ADD.replace("Second rule 4y.", "FOREIGN 4y."));

  // Д1, чужой правит только свой раздел → проходит (запись не даёт ложного отказа).
  git(repo, ["checkout", "-b", "d1-ok", s2]);
  writeRel(repo, DOC_PATH, H_OTHER + S1 + S5_OTHER + "\n" + S2 + S4_R1 + S4_R2_ADD);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "foreign adds own section"]);
  const okTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", okTip]);
  writeRel(repo, "src/app.ts", "export const v = 9;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code ok"]);
  const okPub = git(repo, ["rev-parse", "HEAD"]);
  await runBothGates({ store, cmd, repo, currentBaseSha: okTip, publishedSha: okPub, remoteBaseSha: okTip, expectOk: true });
}

test("PLUG-576 §44.6 п.8 (п): Д1 и Д2 в ручном режиме (первая — А1 с ревью) → accepted-block-missing на обеих точках входа", async () => {
  const fx = await buildManualTwoAcceptances("review");
  await checkManualD2D1(fx);
});

test("PLUG-576 §44.6 п.8 (п): принятие без ревью (А3) даёт запись (merge-base, specSha); затем Д2 и Д1 → accepted-block-missing", async () => {
  const fx = await buildManualTwoAcceptances("derived");
  await checkManualD2D1(fx);
});

test("PLUG-576 §44.6 п.8 (п): спека уже в цели на момент принятия, в договоре приёмки пригодный preparedBaseSha → режим п.7 по этой базе", async () => {
  const repo = initRepo("plug576-p-pb-");
  const cmd = createCmd();

  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1 (DEMO-1)"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);
  // Спека уже в цели на момент принятия.
  git(repo, ["update-ref", "refs/remotes/origin/main", s1]);

  const runCase = async (preparedBaseSha: string | null) => {
    const store = makeStore();
    seedTask(store, { taskKey: "DEMO-1", route: "simple", confirmationMode: "manual" });
    // Договор приёмки (без одобрения) с preparedBaseSha или без него.
    store.saveSpecContract({
      taskKey: "DEMO-1",
      projectId: "proj-demo",
      kind: "behavior_change",
      specPath: DOC_PATH,
      specSha: s1,
      preparedBaseSha,
    });
    const logs: string[] = [];
    await approveManualPreCode(store, cmd, repo, "DEMO-1", s1, logs);
    assert.equal(store.getTask("DEMO-1")!.node, "code");
    assert.equal(store.listSpecAcceptedRanges("DEMO-1").length, 0, "spec in target at approval → no record");
    assert.ok(logs.includes("orchestrator: spec-accepted-range DEMO-1: unknown (no review)"), logs.join("\n"));
    assert.equal(store.getSpecContract("DEMO-1")!.prepared_base_sha, preparedBaseSha);
    return store;
  };

  const storePb = await runCase(b1);

  // Чужой переписал строку нашего блока → accepted-block-missing (режим п.7 по базе b1).
  const branchCase = (name: string, text: string) => {
    git(repo, ["checkout", "-b", name, s1]);
    writeRel(repo, DOC_PATH, text);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", name]);
    const tip = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", tip]);
    writeRel(repo, "src/app.ts", `export const v = "${name}";\n`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", `code ${name}`]);
    return { tip, pub: git(repo, ["rev-parse", "HEAD"]) };
  };
  const bad = branchCase("pb-bad", H_OTHER + S1 + S2 + S4_R1.replace("First rule 4b.", "FOREIGN 4b."));
  const badLogs: string[] = [];
  await runBothGates({
    store: storePb,
    cmd,
    repo,
    currentBaseSha: bad.tip,
    publishedSha: bad.pub,
    remoteBaseSha: bad.tip,
    logLines: badLogs,
    expectOk: false,
    expectedReason: "accepted-block-missing",
  });
  assert.ok(badLogs.includes(`orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: refused accepted-block-missing`), badLogs.join("\n"));

  // Чужой дописал свой раздел и сдвинул revision: → проходит.
  const good = branchCase("pb-good", H_OTHER + S1 + S2 + S4_R1 + S5_OTHER);
  await runBothGates({
    store: storePb,
    cmd,
    repo,
    currentBaseSha: good.tip,
    publishedSha: good.pub,
    remoteBaseSha: good.tip,
    expectOk: true,
  });

  // Контроль: тот же случай без preparedBaseSha → docs-gate accepted-base-unknown, гейт до кода — строгий путь.
  git(repo, ["update-ref", "refs/remotes/origin/main", s1]);
  const storeNoPb = await runCase(null);
  git(repo, ["update-ref", "refs/remotes/origin/main", good.tip]);
  const noPbLogs: string[] = [];
  const noPb = await runBothGates({
    store: storeNoPb,
    cmd,
    repo,
    currentBaseSha: good.tip,
    publishedSha: good.pub,
    remoteBaseSha: good.tip,
    logLines: noPbLogs,
    expectOk: false,
  });
  assert.match(noPb.docsErr!.message, /accepted-base-unknown/);
  assert.doesNotMatch(noPb.gateErr!.message, /accepted-/);
  assert.ok(noPbLogs.some((l) => l.startsWith("orchestrator: spec-in-target gate DEMO-1: strict (")), noPbLogs.join("\n"));
});

test("PLUG-576 §44.6 п.8 (п): auto (materialize) и ручной approve одной пары → ровно одна запись (оба порядка)", async () => {
  const repo = initRepo("plug576-p-am-");
  const cmd = createCmd();
  writeRel(repo, DOC_PATH, BASE_TEXT);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, DOC_PATH, H_R1 + S1 + S2 + S4_R1);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec r1"]);
  const s1 = git(repo, ["rev-parse", "HEAD"]);

  // 1) Сначала auto (вердикт ревью), потом ручной approve той же пары.
  const storeAutoFirst = makeStore();
  seedTask(storeAutoFirst, { taskKey: "DEMO-1", route: "feature", confirmationMode: "auto" });
  assert.equal(
    await materializeSpecAcceptance(storeAutoFirst, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH] }),
    true,
  );
  assert.equal(storeAutoFirst.listSpecAcceptedRanges("DEMO-1").length, 1);
  await approveManualPreCode(storeAutoFirst, cmd, repo, "DEMO-1", s1);
  assert.equal(storeAutoFirst.getTask("DEMO-1")!.node, "code");
  const r1 = storeAutoFirst.listSpecAcceptedRanges("DEMO-1");
  assert.deepEqual(r1.map((r) => [r.seq, r.base_sha, r.spec_sha]), [[1, b1, s1]]);

  // 2) Сначала ручной approve (А1), потом auto той же пары.
  const storeManualFirst = makeStore();
  seedTask(storeManualFirst, { taskKey: "DEMO-1", route: "feature", confirmationMode: "auto" });
  storeManualFirst.saveSpecContract({
    taskKey: "DEMO-1",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: DOC_PATH,
    specSha: s1,
    preparedBaseSha: null,
  });
  insertDoneSpecReview(storeManualFirst, "DEMO-1", b1, s1);
  await approveManualPreCode(storeManualFirst, cmd, repo, "DEMO-1", s1);
  assert.equal(storeManualFirst.listSpecAcceptedRanges("DEMO-1").length, 1);
  // Повторное принятие той же пары: materialize не добавляет запись (исход true/false не важен).
  await materializeSpecAcceptance(storeManualFirst, cmd, { repo, baseSha: b1, headSha: s1, specPaths: [DOC_PATH] });
  const r2 = storeManualFirst.listSpecAcceptedRanges("DEMO-1");
  assert.deepEqual(r2.map((r) => [r.seq, r.base_sha, r.spec_sha]), [[1, b1, s1]]);
});

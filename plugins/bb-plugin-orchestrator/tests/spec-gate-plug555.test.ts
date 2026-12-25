/**
 * PLUG-555 (orchestrator §44.1, §44.2 п.3, §44.5; release тест-план п.19):
 * - §44.1: трёхсторонняя сверка в `verifySpecBeforeCodeGate` (кейсы а–ж)
 * - §44.2 п.3: `--no-renames` во всех git-вызовах `inspectSpecReviewRange` и запрет маскировки кода переименованием
 * - §44.5: таблица уровней и ролей `isSpecGateExempt`
 * Synthetic fixtures only (DEMO-1/DEMO-2, docs/specs/sample-feature.md, src/x.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { parsePolicy } from "../src/policy.js";
import {
  inspectSpecReviewRange,
  isSpecGateExempt,
  verifyReleaseDocumentsGate,
  verifySpecBeforeCodeGate,
  verifySpecReviewRange,
} from "../src/spec-gate.js";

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

function initRepo(prefix = "plug555-gate-"): string {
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

function seedContract(
  store: DelegationStore,
  opts: {
    taskKey: string;
    specPath: string;
    specSha: string;
    kind?: "behavior_change" | "bugfix";
    specSection?: string | null;
    preparedBaseSha?: string | null;
  },
): void {
  store.insertTask({
    taskKey: opts.taskKey,
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    route: opts.kind === "bugfix" ? "fix" : "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  store.saveSpecContract({
    taskKey: opts.taskKey,
    projectId: "proj-demo",
    kind: opts.kind ?? "behavior_change",
    specPath: opts.specPath,
    specSha: opts.specSha,
    specSection: opts.specSection ?? null,
    approvalId: `appr:proj-demo:${opts.taskKey}:${opts.specSha}:1`,
    preparedBaseSha: opts.preparedBaseSha ?? null,
  });
}

async function captureSpecGateErr(p: Promise<unknown>): Promise<OrchestratorError> {
  try {
    await p;
    assert.fail("Expected verifySpecBeforeCodeGate/verifyReleaseDocumentsGate to throw");
  } catch (err) {
    assert.ok(err instanceof OrchestratorError, `Expected OrchestratorError, got ${String(err)}`);
    assert.equal(err.code, "spec-gate-violation");
    return err;
  }
}

test("PLUG-555 §44.1 (а, б, д): продвинувшаяся origin/main влита в ветку задачи → чистое сведение проходит, дописка в тело даёт spec-drift-after-acceptance", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";
  const repo = initRepo("plug555-44-1-abd-");

  writeRel(
    repo,
    docPath,
    [
      "---",
      "title: Sample",
      "revision: 1.0",
      "---",
      "",
      "## 1. Section One",
      "",
      "Base section one.",
      "",
      "## 2. Section Two",
      "",
      "Base section two.",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);

  // Task branch adds spec section 3
  git(repo, ["checkout", "-b", "task"]);
  writeRel(
    repo,
    docPath,
    [
      "---",
      "title: Sample",
      "revision: 1.0",
      "---",
      "",
      "## 1. Section One",
      "",
      "Base section one.",
      "",
      "## 2. Section Two",
      "",
      "Base section two.",
      "",
      "## 3. Task Section",
      "",
      "Accepted requirement for DEMO-1.",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec for DEMO-1"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // origin/main advances by editing Section One
  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    docPath,
    [
      "---",
      "title: Sample",
      "revision: 1.0",
      "---",
      "",
      "## 1. Section One",
      "",
      "Updated on main by another task DEMO-2.",
      "",
      "## 2. Section Two",
      "",
      "Base section two.",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main edit section 1"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);

  // Merge main into task cleanly
  git(repo, ["checkout", "task"]);
  git(repo, ["merge", "--no-ff", "main", "-m", "merge main"]);
  const mergedSha = git(repo, ["rev-parse", "HEAD"]);

  // (а) Clean merge passes verifySpecBeforeCodeGate
  const store = makeStore();
  seedContract(store, { taskKey: "DEMO-1", specPath: docPath, specSha });
  await verifySpecBeforeCodeGate({
    taskKey: "DEMO-1",
    role: "executor",
    level: "medium",
    store,
    cmd,
    repoRoot: repo,
    baseSha: mergedSha,
    workGraphMode: "strict",
    approvalMode: "auto",
  });

  // (д) Step 2b with prepSha !== currentBaseSha and clean merge passes
  const store2b = makeStore();
  seedContract(store2b, {
    taskKey: "DEMO-1",
    specPath: docPath,
    specSha,
    preparedBaseSha: specSha,
  });
  await verifySpecBeforeCodeGate({
    taskKey: "DEMO-1",
    role: "executor",
    level: "medium",
    store: store2b,
    cmd,
    repoRoot: repo,
    baseSha: mergedSha,
    preparedBaseSha: specSha,
    workGraphMode: "strict",
    approvalMode: "auto",
  });

  // (б) Unauthorized extra paragraph added after merge -> spec-drift-after-acceptance with unexplained-clean-region
  writeRel(
    repo,
    docPath,
    [
      "---",
      "title: Sample",
      "revision: 1.0",
      "---",
      "",
      "## 1. Section One",
      "",
      "Updated on main by another task DEMO-2.",
      "",
      "## 2. Section Two",
      "",
      "Base section two.",
      "Unapproved extra paragraph.",
      "",
      "## 3. Task Section",
      "",
      "Accepted requirement for DEMO-1.",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "sneak extra paragraph"]);
  const driftedSha = git(repo, ["rev-parse", "HEAD"]);

  const err = await captureSpecGateErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      level: "medium",
      store,
      cmd,
      repoRoot: repo,
      baseSha: driftedSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    }),
  );
  assert.match(err.message, /была изменена/);
  assert.match(err.message, /причина: unexplained-clean-region/);
  assert.match(err.message, /строки \d+–\d+/);
  assert.match(err.message, /Unapproved extra paragraph/);
});

test("PLUG-555 §44.1 (в, г): цель не продвинулась или нет refs/remotes/origin/<target> → прежний строгий отказ", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";
  const repo = initRepo("plug555-44-1-vg-");

  writeRel(repo, docPath, "# Sample\n\nBase.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const baseTip = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "task"]);
  writeRel(repo, docPath, "# Sample\n\nAccepted spec.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  writeRel(repo, docPath, "# Sample\n\nDrifted spec.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "drift"]);
  const driftedSha = git(repo, ["rev-parse", "HEAD"]);

  const store = makeStore();
  seedContract(store, { taskKey: "DEMO-1", specPath: docPath, specSha });

  // (г) No refs/remotes/origin/main at all -> strict path (no three-way diagnostic)
  const errNoRef = await captureSpecGateErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      level: "medium",
      store,
      cmd,
      repoRoot: repo,
      baseSha: driftedSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    }),
  );
  assert.match(errNoRef.message, /была изменена по сравнению с принятой версией/);
  assert.ok(!errNoRef.message.includes("причина:"), "strict path must not append three-way diagnostic");

  // (в) origin/main exists at baseTip (ancestor of specSha, target not advanced) -> strict path
  git(repo, ["update-ref", "refs/remotes/origin/main", baseTip]);
  const errNotAdv = await captureSpecGateErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      level: "medium",
      store,
      cmd,
      repoRoot: repo,
      baseSha: driftedSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    }),
  );
  assert.match(errNotAdv.message, /была изменена по сравнению с принятой версией/);
  assert.ok(!errNotAdv.message.includes("причина:"), "non-advanced target must use strict path");
});

test("PLUG-555 §44.1 (е): bugfix с specSection — правка другого раздела проходит, удаление раздела отказывает", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";
  const repo = initRepo("plug555-44-1-e-");

  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Keep\n\nKeep body.\n\n## 2. TargetSection\n\nTarget body.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "fix-ok"]);
  // main updates section 1 only
  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Keep\n\nUpdated keep body.\n\n## 2. TargetSection\n\nTarget body.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main edit section 1"]);
  const mainKeepTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainKeepTip]);

  git(repo, ["checkout", "fix-ok"]);
  git(repo, ["merge", "--no-ff", "main", "-m", "merge main"]);
  const mergedOkSha = git(repo, ["rev-parse", "HEAD"]);

  const store = makeStore();
  seedContract(store, {
    taskKey: "DEMO-1",
    specPath: docPath,
    specSha,
    kind: "bugfix",
    specSection: "2. TargetSection",
  });
  await verifySpecBeforeCodeGate({
    taskKey: "DEMO-1",
    role: "executor",
    level: "medium",
    store,
    cmd,
    repoRoot: repo,
    baseSha: mergedOkSha,
    workGraphMode: "strict",
    approvalMode: "auto",
  });

  // Now main deletes TargetSection
  git(repo, ["checkout", "main"]);
  writeRel(repo, docPath, "# Sample\n\n## 1. Keep\n\nUpdated keep body.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main delete TargetSection"]);
  const mainDelTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainDelTip]);

  git(repo, ["checkout", "fix-ok"]);
  git(repo, ["merge", "--no-ff", "main", "-m", "merge main delete"]);
  const mergedDelSha = git(repo, ["rev-parse", "HEAD"]);

  const err = await captureSpecGateErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      level: "medium",
      store,
      cmd,
      repoRoot: repo,
      baseSha: mergedDelSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    }),
  );
  // PLUG-563 (§44.1 п.7.5): спека в цели (`B === specSha`), удаление `specSection` ловится режимом как `spec-section-changed`.
  assert.match(err.message, /причина: spec-section-changed/);
  assert.match(err.message, /раздел 2\. TargetSection не найден/);
});

test("PLUG-555 §44.1 (ж): сдвинутая локальная refs/remotes/origin/main пропускается до кода, но отклоняется release docs-gate по свежему remoteBaseSha", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";
  const repo = initRepo("plug555-44-1-zh-");

  writeRel(repo, docPath, "# Sample\n\n## 1. Base\n\nBase.\n\n## 2. Feature\n\nInit.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const realOriginMainSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "task"]);
  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Base\n\nBase.\n\n## 2. Feature\n\nInit.\n\n## 3. Accepted\n\nAccepted.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "accepted spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Local forged commit pretending to be origin/main editing section 1
  git(repo, ["checkout", "-b", "forged-origin", realOriginMainSha]);
  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Base\n\nForged body change.\n\n## 2. Feature\n\nInit.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "forged local commit"]);
  const forgedTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", forgedTip]);

  git(repo, ["checkout", "task"]);
  git(repo, ["merge", "--no-ff", "forged-origin", "-m", "merge forged"]);
  const mergedForgedSha = git(repo, ["rev-parse", "HEAD"]);

  const store = makeStore();
  seedContract(store, { taskKey: "DEMO-1", specPath: docPath, specSha });

  // Gate before code trusts local refs/remotes/origin/main as optimisation -> PASS
  await verifySpecBeforeCodeGate({
    taskKey: "DEMO-1",
    role: "executor",
    level: "medium",
    store,
    cmd,
    repoRoot: repo,
    baseSha: mergedForgedSha,
    workGraphMode: "strict",
    approvalMode: "auto",
  });

  // Release docs-gate checks against fresh realOriginMainSha (without forged commit) -> REJECT
  const err = await captureSpecGateErr(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: mergedForgedSha,
      remoteBaseSha: realOriginMainSha,
      workGraphMode: "strict",
    }),
  );
  assert.match(err.message, /была изменена при сведении ветки релиза/);
  assert.match(err.message, /причина: target-not-advanced/);
});

test("PLUG-555 §44.2 п.3: inspectSpecReviewRange передаёт --no-renames во всех diff/log/diff-tree и ловит rename docs/specs/x.md -> src/x.ts", async () => {
  const realCmd = createCmd();
  const repo = initRepo("plug555-norenames-");

  const body = Array.from({ length: 40 }, (_, i) => `line ${i}: sample content for rename detection`).join("\n") + "\n";
  writeRel(repo, "docs/specs/x.md", body);
  writeRel(repo, "docs/specs/keep.md", "# Keep\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);

  // Side branch with safe .gitattributes so merge + .gitattributes inspection also execute
  git(repo, ["checkout", "-b", "side"]);
  writeRel(repo, "docs/specs/side.md", "# Side\n");
  writeRel(repo, ".gitattributes", "* linguist-documentation\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "side doc + attr"]);

  // Main renames docs/specs/x.md -> src/x.ts (100% identical content)
  git(repo, ["checkout", "main"]);
  mkdirSync(join(repo, "src"), { recursive: true });
  renameSync(join(repo, "docs/specs/x.md"), join(repo, "src/x.ts"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "rename doc to code"]);
  git(repo, ["merge", "--no-ff", "side", "-m", "merge side"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);

  const gitCalls: string[][] = [];
  const spyCmd: CmdRunner = {
    async run(file, args, opts) {
      if (file === "git") gitCalls.push([...args]);
      return realCmd.run(file, args, opts);
    },
  };

  const inspected = await inspectSpecReviewRange(spyCmd, repo, baseSha, headSha);
  assert.equal(inspected.ok, false);
  assert.equal(inspected.reason, "blocking-paths");
  assert.ok(inspected.blockingPaths.includes("src/x.ts"), `expected src/x.ts in ${inspected.blockingPaths}`);
  assert.ok(inspected.codePaths.includes("src/x.ts"));

  const verified = await verifySpecReviewRange(realCmd, repo, baseSha, headSha);
  assert.equal(verified.ok, false);

  const rangeCmds = gitCalls.filter(
    (args) => args[0] === "diff" || args[0] === "log" || args[0] === "diff-tree",
  );
  assert.ok(rangeCmds.length >= 5, `expected >= 5 diff/log/diff-tree calls, got ${rangeCmds.length}`);
  for (const args of rangeCmds) {
    assert.ok(
      args.includes("--no-renames"),
      `git ${args[0]} call missing --no-renames: git ${args.join(" ")}`,
    );
  }
});

test("PLUG-555 §44.5 п.1: isSpecGateExempt таблица уровней, ролей и noCode", () => {
  const { policy } = parsePolicy(
    JSON.stringify({
      version: 1,
      levels: {
        simple: { chain: ["r1"] },
        medium: { chain: ["r1"] },
        spec: { chain: ["r1"] },
        "spec-custom": { chain: ["r1"], role: "spec" },
        review: { chain: ["r1"] },
        audit: { chain: ["r1"], role: "auditor" },
      },
      routes: {
        r1: { preset: "p1", provider: "codex" },
      },
    }),
  );
  assert.ok(policy);

  const cases: Array<{
    name: string;
    input: Parameters<typeof isSpecGateExempt>[0];
    expected: boolean;
  }> = [
    { name: "noCode=true always exempt", input: { noCode: true, role: "executor", level: "medium", policy }, expected: true },
    { name: "role=auditor exempt", input: { noCode: false, role: "auditor", level: "medium", policy }, expected: true },
    { name: "role=architect exempt", input: { noCode: false, role: "architect", level: "medium", policy }, expected: true },
    { name: "role=researcher exempt", input: { noCode: false, role: "researcher", level: "medium", policy }, expected: true },
    { name: "role=spec exempt", input: { noCode: false, role: "spec", level: "spec-custom", policy }, expected: true },
    { name: "role=undefined NOT exempt for code level", input: { noCode: false, role: undefined, level: "medium", policy }, expected: false },
    { name: "role=executor NOT exempt for simple", input: { noCode: false, role: "executor", level: "simple", policy }, expected: false },
    { name: "role=executor NOT exempt for medium", input: { noCode: false, role: "executor", level: "medium", policy }, expected: false },
    { name: "level=spec exempt even with role=executor", input: { noCode: false, role: "executor", level: "spec", policy }, expected: true },
    { name: "custom spec role level exempt even with role=executor", input: { noCode: false, role: "executor", level: "spec-custom", policy }, expected: true },
    { name: "level=review exempt", input: { noCode: false, role: "executor", level: "review", policy }, expected: true },
    { name: "level=research exempt", input: { noCode: false, role: "executor", level: "research", policy }, expected: true },
    { name: "level=architect exempt", input: { noCode: false, role: "executor", level: "architect", policy }, expected: true },
    { name: "level=design exempt", input: { noCode: false, role: "executor", level: "design", policy }, expected: true },
  ];

  for (const tc of cases) {
    assert.equal(isSpecGateExempt(tc.input), tc.expected, tc.name);
  }
});

test("PLUG-555 регрессия ревью: task-changes-dropped в code/running strict/auto классифицируется как spec-drift-after-acceptance (spec и ADR)", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";
  const adrPath = "docs/adr/0001-sample.md";
  const repo = initRepo("plug555-dropped-hint-");

  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Base\n\nBase text.\n\n## 2. Middle\n\nKeep middle.\n\n## 3. Tail\n\nTail.\n",
  );
  writeRel(
    repo,
    adrPath,
    "# ADR-0001\n\n## 1. Context\n\nBase ADR.\n\n## 2. Middle\n\nKeep middle.\n\n## 3. Decision\n\nTail.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);

  // Task branch updates tail section of both spec and ADR
  git(repo, ["checkout", "-b", "task"]);
  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Base\n\nBase text.\n\n## 2. Middle\n\nKeep middle.\n\n## 3. Tail\n\nTail.\n\n## 4. Accepted\n\nAccepted spec.\n",
  );
  writeRel(
    repo,
    adrPath,
    "# ADR-0001\n\n## 1. Context\n\nBase ADR.\n\n## 2. Middle\n\nKeep middle.\n\n## 3. Decision\n\nTail.\n\nAccepted ADR decision.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "accepted spec + adr"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // origin/main advances on section 1 of both files (non-overlapping with task's tail section)
  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    docPath,
    "# Sample\n\n## 1. Base\n\nMain updated base.\n\n## 2. Middle\n\nKeep middle.\n\n## 3. Tail\n\nTail.\n",
  );
  writeRel(
    repo,
    adrPath,
    "# ADR-0001\n\n## 1. Context\n\nMain updated ADR.\n\n## 2. Middle\n\nKeep middle.\n\n## 3. Decision\n\nTail.\n",
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main advance"]);
  const mainTip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", mainTip]);

  // Case 1: task merges main and drops its own spec changes (checkout --theirs on spec) -> task-changes-dropped
  git(repo, ["checkout", "-b", "task-drop-spec", specSha]);
  git(repo, ["merge", "--no-ff", "--no-commit", "main"]);
  git(repo, ["checkout", mainTip, "--", docPath]);
  git(repo, ["commit", "-m", "merge main dropping spec changes"]);
  const dropSpecSha = git(repo, ["rev-parse", "HEAD"]);

  const storeSpec = makeStore();
  seedContract(storeSpec, { taskKey: "DEMO-1", specPath: docPath, specSha });
  storeSpec.updateTask("DEMO-1", { node: "code", status: "running" });

  const errSpec = await captureSpecGateErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      level: "medium",
      store: storeSpec,
      cmd,
      repoRoot: repo,
      baseSha: dropSpecSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    }),
  );
  assert.match(errSpec.message, /причина: task-changes-dropped/);
  assert.equal(
    errSpec.hint,
    "bb orchestrator reject DEMO-1 --target spec --reason spec-drift-after-acceptance",
  );

  // Case 2: task merges main cleanly on spec, but drops its own ADR changes -> task-changes-dropped on ADR ('был изменен')
  git(repo, ["checkout", "-b", "task-drop-adr", specSha]);
  git(repo, ["merge", "--no-ff", "--no-commit", "main"]);
  git(repo, ["checkout", mainTip, "--", adrPath]);
  git(repo, ["commit", "-m", "merge main dropping adr changes"]);
  const dropAdrSha = git(repo, ["rev-parse", "HEAD"]);

  const storeAdr = makeStore();
  storeAdr.insertTask({
    taskKey: "DEMO-2",
    projectId: "proj-demo",
    coordinatorThreadId: "coord-demo",
    route: "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  storeAdr.saveSpecContract({
    taskKey: "DEMO-2",
    projectId: "proj-demo",
    kind: "behavior_change",
    specPath: docPath,
    specSha,
    isArchitectural: true,
    adrPath,
    approvalId: `appr:proj-demo:DEMO-2:${specSha}:1`,
  });
  storeAdr.updateTask("DEMO-2", { node: "code", status: "running" });

  const errAdr = await captureSpecGateErr(
    verifySpecBeforeCodeGate({
      taskKey: "DEMO-2",
      role: "executor",
      level: "medium",
      store: storeAdr,
      cmd,
      repoRoot: repo,
      baseSha: dropAdrSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    }),
  );
  assert.match(errAdr.message, /файл ADR .* был изменен/);
  assert.match(errAdr.message, /причина: task-changes-dropped/);
  assert.equal(
    errAdr.hint,
    "bb orchestrator reject DEMO-2 --target spec --reason spec-drift-after-acceptance",
  );
});

test("PLUG-555 §44.1 / §32.5.9 п.3 регрессия: без отличий документов гейт до кода не запрашивает origin/<target> (behavior_change и bugfix)", async () => {
  const realCmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";
  const repo = initRepo("plug555-no-origin-lookup-");

  writeRel(repo, docPath, "# Sample\n\n## 1. Scope\n\nBase body.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);

  git(repo, ["checkout", "-b", "task"]);
  writeRel(repo, docPath, "# Sample\n\n## 1. Scope\n\nAccepted body.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "accepted spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Code commit on top of specSha without touching spec file
  writeRel(repo, "src/feature.ts", "export const ok = true;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "code commit"]);
  const codeSha = git(repo, ["rev-parse", "HEAD"]);

  const store = makeStore();
  seedContract(store, { taskKey: "DEMO-1", specPath: docPath, specSha });
  seedContract(store, {
    taskKey: "DEMO-2",
    specPath: docPath,
    specSha,
    kind: "bugfix",
    specSection: "1. Scope",
  });

  const runWithSpy = async (
    taskKey: string,
    baseSha: string,
  ): Promise<string[][]> => {
    const calls: string[][] = [];
    const spyCmd: CmdRunner = {
      async run(file, args, opts) {
        if (file === "git") calls.push([...args]);
        return realCmd.run(file, args, opts);
      },
    };
    await verifySpecBeforeCodeGate({
      taskKey,
      role: "executor",
      level: "medium",
      store,
      cmd: spyCmd,
      repoRoot: repo,
      baseSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    });
    return calls;
  };

  for (const [taskKey, sha, label] of [
    ["DEMO-1", specSha, "behavior_change specSha===baseSha"],
    ["DEMO-1", codeSha, "behavior_change unchanged spec over code commit"],
    ["DEMO-2", specSha, "bugfix specSha===baseSha"],
    ["DEMO-2", codeSha, "bugfix unchanged spec over code commit"],
  ] as const) {
    const calls = await runWithSpy(taskKey, sha);
    const originCalls = calls.filter((args) =>
      args.some((a) => a.includes("origin/")),
    );
    assert.equal(
      originCalls.length,
      0,
      `${label}: unexpected origin/* git calls: ${JSON.stringify(originCalls)}`,
    );
  }
});

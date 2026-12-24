/**
 * PLUG-494 / ADR-0065 / orchestrator-release §2 (r11.22):
 * Three-way docs-gate verification against target branch remoteBaseSha.
 * Synthetic fixtures only (DEMO-1/DEMO-2/DEMO-3, docs/specs/sample-feature.md, docs/adr/0001-sample.md).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  MAX_THREE_WAY_BLOB_BYTES,
  MAX_THREE_WAY_CONFLICT_HUNKS,
  parseDiff3MergeOutput,
  tokenizeHeaderLine,
  verifyAdditiveHeaderLineMerge,
  verifyConflictResolution,
  verifyReleaseDocumentAtPublishedSha,
  verifyReleaseDocumentsGate,
  verifySpecBeforeCodeGate,
  type SpecContract,
} from "../src/spec-gate.js";
import { runRelease, type ReleaseDeps } from "../src/release.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig } from "../src/release-config.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { ThreadFacts } from "../src/agent-config.js";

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

function writeRel(repo: string, relPath: string, content: string | Buffer): void {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function initGitRepo(prefix = "plug494-"): string {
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

async function captureSpecGateError(p: Promise<unknown>): Promise<OrchestratorError> {
  try {
    await p;
    assert.fail("Expected verifyReleaseDocumentsGate to throw OrchestratorError");
  } catch (err) {
    assert.ok(err instanceof OrchestratorError, `Expected OrchestratorError, got: ${String(err)}`);
    assert.equal(err.code, "spec-gate-violation");
    return err;
  }
}

function setupTaskContract(
  store: DelegationStore,
  opts: {
    taskKey: string;
    specPath: string;
    specSha: string;
    adrPath?: string | null;
    kind?: "behavior_change" | "bugfix";
    specSection?: string | null;
    approvalId?: string | null;
  },
): SpecContract {
  const taskKey = opts.taskKey;
  store.insertTask({
    taskKey,
    projectId: "project-demo",
    coordinatorThreadId: "coord-demo",
    route: opts.kind === "bugfix" ? "fix" : "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  const approvalId =
    opts.approvalId === undefined
      ? `appr:project-demo:${taskKey}:${opts.specSha}:1`
      : opts.approvalId;
  const contract: SpecContract = {
    projectId: "project-demo",
    kind: opts.kind ?? "behavior_change",
    specPath: opts.specPath,
    specSha: opts.specSha,
    specSection: opts.specSection ?? undefined,
    adrPath: opts.adrPath ?? undefined,
    approvalId: approvalId ?? undefined,
  };
  store.saveSpecContract({
    taskKey,
    projectId: "project-demo",
    kind: contract.kind,
    specPath: contract.specPath,
    specSha: contract.specSha,
    specSection: contract.specSection ?? null,
    adrPath: contract.adrPath ?? null,
    approvalId: approvalId,
  });
  return contract;
}

// ── Unit tests for parseDiff3MergeOutput & verifyAdditiveHeaderLineMerge ──

test("PLUG-494 unit: parseDiff3MergeOutput parses clean segments and conflict hunks and rejects malformed markers", () => {
  const m = 16;
  const out = [
    "line0",
    `${"<".repeat(m)} __ORCH_SPEC__`,
    "specA",
    `${"|".repeat(m)} __ORCH_BASE__`,
    "baseA",
    "=".repeat(m),
    "targetA",
    `${">".repeat(m)} __ORCH_TARGET__`,
    "lineTail",
    "",
  ].join("\n");
  const parsed = parseDiff3MergeOutput(out, m);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.cleanSegments, [["line0"], ["lineTail"]]);
    assert.equal(parsed.hunks.length, 1);
    assert.deepEqual(parsed.hunks[0], {
      specLines: ["specA"],
      baseLines: ["baseA"],
      targetLines: ["targetA"],
    });
    assert.equal(parsed.endsWithNewline, true);
  }

  const bad = `${"<".repeat(m)} __ORCH_SPEC__\nspecOnly\n`;
  const badParsed = parseDiff3MergeOutput(bad, m);
  assert.equal(badParsed.ok, false);
});

test("PLUG-494 unit (plan #2 & reviewer note): verifyAdditiveHeaderLineMerge handles renumbering, common prefix, strict boundaries, and single-token deletion guard", () => {
  // 2a. Frontmatter revision without renumbering (r1.1 + r1.1) and with renumbering (r1.2 + r1.1) in both orders
  const baseRev = "revision: 1.0 (r1.0 / DEMO-1 — base)";
  const specRev = "revision: 1.1 (r1.1 / DEMO-2 — spec; r1.0 / DEMO-1 — base)";
  const targetRev = "revision: 1.1 (r1.1 / DEMO-3 — target; r1.0 / DEMO-1 — base)";

  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: baseRev,
      specLine: specRev,
      targetLine: targetRev,
      resolvedLine: "revision: 1.1 (r1.1 / DEMO-2 — spec; r1.1 / DEMO-3 — target; r1.0 / DEMO-1 — base)",
      zone: "frontmatter-revision",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: baseRev,
      specLine: specRev,
      targetLine: targetRev,
      resolvedLine: "revision: 1.2 (r1.2 / DEMO-2 — spec; r1.1 / DEMO-3 — target; r1.0 / DEMO-1 — base)",
      zone: "frontmatter-revision",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: baseRev,
      specLine: specRev,
      targetLine: targetRev,
      resolvedLine: "revision: 1.2 (r1.1 / DEMO-3 — target; r1.2 / DEMO-2 — spec; r1.0 / DEMO-1 — base)",
      zone: "frontmatter-revision",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: baseRev,
      specLine: specRev,
      targetLine: targetRev,
      resolvedLine: "revision: 1.2 (r1.2 / DEMO-3 — target; r1.1 / DEMO-2 — spec; r1.0 / DEMO-1 — base)",
      zone: "frontmatter-revision",
    }),
    true,
  );

  // Transition from form without parentheses to form with parentheses
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 1.0",
      specLine: "revision: 1.1 (r1.1 / DEMO-2)",
      targetLine: "revision: 1.1 (r1.1 / DEMO-3)",
      resolvedLine: "revision: 1.2 (r1.2 / DEMO-2; r1.1 / DEMO-3)",
      zone: "frontmatter-revision",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 1.0",
      specLine: "revision: 1.1 (r1.1 / DEMO-2)",
      targetLine: "revision: 1.1 (r1.1 / DEMO-3)",
      resolvedLine: "revision: 1.2 (r1.1 / DEMO-3; r1.2 / DEMO-2)",
      zone: "frontmatter-revision",
    }),
    true,
  );

  // 2b. Real common char prefix in revision header: r34.9 / ... vs r34.10 / ... and r35.0 / ... (both orders)
  const bPrefix = "revision: 34.9 (r34.9 / DEMO-1 — base)";
  const tPrefix = "revision: 34.10 (r34.10 / DEMO-2 — target; r34.9 / DEMO-1 — base)";
  const sPrefix = "revision: 35.0 (r35.0 / DEMO-3 — spec; r34.9 / DEMO-1 — base)";
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: bPrefix,
      specLine: sPrefix,
      targetLine: tPrefix,
      resolvedLine: "revision: 35.0 (r35.0 / DEMO-3 — spec; r34.10 / DEMO-2 — target; r34.9 / DEMO-1 — base)",
      zone: "frontmatter-revision",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: bPrefix,
      specLine: sPrefix,
      targetLine: tPrefix,
      resolvedLine: "revision: 35.0 (r34.10 / DEMO-2 — target; r35.0 / DEMO-3 — spec; r34.9 / DEMO-1 — base)",
      zone: "frontmatter-revision",
    }),
    true,
  );
  // Also without outer parentheses: `revision: r34.9 / ...`
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: r34.9 / DEMO-1",
      specLine: "revision: r35.0 / DEMO-3; r34.9 / DEMO-1",
      targetLine: "revision: r34.10 / DEMO-2; r34.9 / DEMO-1",
      resolvedLine: "revision: r35.0 / DEMO-3; r34.10 / DEMO-2; r34.9 / DEMO-1",
      zone: "frontmatter-revision",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: r34.9 / DEMO-1",
      specLine: "revision: r35.0 / DEMO-3; r34.9 / DEMO-1",
      targetLine: "revision: r34.10 / DEMO-2; r34.9 / DEMO-1",
      resolvedLine: "revision: r34.10 / DEMO-2; r35.0 / DEMO-3; r34.9 / DEMO-1",
      zone: "frontmatter-revision",
    }),
    true,
  );

  // 2c. Negative tests on strict boundaries & renumbering scope:
  // revX inside unchanged baseLine segment MUST NEVER be renumbered
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 34.9 (r34.10 / legacy note; r34.9 / base)",
      specLine: "revision: 34.10 (r34.10 / DEMO-2; r34.10 / legacy note; r34.9 / base)",
      targetLine: "revision: 34.10 (r34.10 / DEMO-3; r34.10 / legacy note; r34.9 / base)",
      resolvedLine: "revision: 34.11 (r34.11 / DEMO-2; r34.10 / DEMO-3; r34.11 / legacy note; r34.9 / base)",
      zone: "frontmatter-revision",
    }),
    false,
  );
  // `ver34.10` must NOT be substituted (preceded by letter)
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 34.9 (r34.9 / base)",
      specLine: "revision: 34.10 (r34.10 / ver34.10; r34.9 / base)",
      targetLine: "revision: 34.10 (r34.10 / DEMO-3; r34.9 / base)",
      resolvedLine: "revision: 34.11 (r34.11 / ver34.11; r34.10 / DEMO-3; r34.9 / base)",
      zone: "frontmatter-revision",
    }),
    false,
  );
  // `r34.10.1` must NOT be substituted (followed by dot+digit)
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 34.9 (r34.9 / base)",
      specLine: "revision: 34.10 (r34.10 / ref r34.10.1; r34.9 / base)",
      targetLine: "revision: 34.10 (r34.10 / DEMO-3; r34.9 / base)",
      resolvedLine: "revision: 34.11 (r34.11 / ref r34.11.1; r34.10 / DEMO-3; r34.9 / base)",
      zone: "frontmatter-revision",
    }),
    false,
  );
  // Valid preservation of `ver34.10` and `r34.10.1` while renumbering only `r34.10` passes
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 34.9 (r34.9 / base)",
      specLine: "revision: 34.10 (r34.10 / ver34.10 ref r34.10.1; r34.9 / base)",
      targetLine: "revision: 34.10 (r34.10 / DEMO-3; r34.9 / base)",
      resolvedLine: "revision: 34.11 (r34.11 / ver34.10 ref r34.10.1; r34.10 / DEMO-3; r34.9 / base)",
      zone: "frontmatter-revision",
    }),
    true,
  );

  // Reviewer note: single-token character-level branch must reject deletion of repeated char ('aa' -> 'a')
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Текущее состояние: aa",
      specLine: "Текущее состояние: a",
      targetLine: "Текущее состояние: aab",
      resolvedLine: "Текущее состояние: ab",
      zone: "preamble-status",
    }),
    false,
  );
  // Whereas true single-token pure insertions ('aa' -> 'xaa' and 'aa' -> 'aay') pass
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Текущее состояние: aa",
      specLine: "Текущее состояние: xaa",
      targetLine: "Текущее состояние: aay",
      resolvedLine: "Текущее состояние: xaay",
      zone: "preamble-status",
    }),
    true,
  );
});

test("PLUG-494 unit (plan #3): preamble status lines with common task-key prefix and case-insensitive revision without colon", () => {
  // Real common prefix case: (DEMO-442 + DEMO-440) vs (DEMO-433 + ...) and (DEMO-501 + ...)
  const baseStatus = "Текущее состояние: активны задачи (DEMO-442 + DEMO-440).";
  const targetStatus = "Текущее состояние: активны задачи (DEMO-433 + DEMO-442 + DEMO-440).";
  const specStatus = "Текущее состояние: активны задачи (DEMO-501 + DEMO-442 + DEMO-440).";

  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: baseStatus,
      specLine: specStatus,
      targetLine: targetStatus,
      resolvedLine: "Текущее состояние: активны задачи (DEMO-501 + DEMO-433 + DEMO-442 + DEMO-440).",
      zone: "preamble-status",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: baseStatus,
      specLine: specStatus,
      targetLine: targetStatus,
      resolvedLine: "Текущее состояние: активны задачи (DEMO-433 + DEMO-501 + DEMO-442 + DEMO-440).",
      zone: "preamble-status",
    }),
    true,
  );

  // Case-insensitive `> revision <rev>` without colon + renumbering in inserted delta
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "> revision 2.0 — DEMO-1",
      specLine: "> revision 2.1 — DEMO-2 (revision 2.1); DEMO-1",
      targetLine: "> revision 2.1 — DEMO-3 (revision 2.1); DEMO-1",
      resolvedLine: "> revision 2.2 — DEMO-2 (revision 2.2); DEMO-3 (revision 2.1); DEMO-1",
      zone: "preamble-status",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Current State: (DEMO-442 + DEMO-440) — section §1.",
      specLine: "Current State: (DEMO-501 + DEMO-442 + DEMO-440) — section §1. Added §2.",
      targetLine: "Current State: (DEMO-433 + DEMO-442 + DEMO-440) — section §1. Added §3.",
      resolvedLine:
        "Current State: (DEMO-501 + DEMO-433 + DEMO-442 + DEMO-440) — section §1. Added §2. Added §3.",
      zone: "preamble-status",
    }),
    true,
  );
});

// ── End-to-end Git repository tests (plan #1–#15) ─────────────────────────

test("PLUG-494 (plan #1): clean parallel edits to different sections of same spec PASS with mode clean-merge", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  const baseSpec = [
    "---",
    "title: Sample Feature",
    "updated: 2026-12-01",
    "revision: 1.0",
    "---",
    "",
    "# Sample Feature",
    "",
    "## 1. Alpha",
    "Original alpha rule.",
    "",
    "## 2. Beta",
    "Original beta rule.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init spec"]);

  // Task branch edits §2
  git(repo, ["checkout", "-b", "feat/demo-1"]);
  const specTask = baseSpec.replace("Original beta rule.", "Original beta rule.\nNew beta requirement for DEMO-1.");
  writeRel(repo, "docs/specs/sample-feature.md", specTask);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "docs: DEMO-1 beta rule"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Parallel target branch (main) edits §1
  git(repo, ["checkout", "main"]);
  const specMain = baseSpec.replace("Original alpha rule.", "Original alpha rule.\nNew alpha requirement from main.");
  writeRel(repo, "docs/specs/sample-feature.md", specMain);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "docs: main alpha rule"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  // Merge main into feat/demo-1
  git(repo, ["checkout", "feat/demo-1"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const publishedSha = git(repo, ["rev-parse", "HEAD"]);

  const res = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.deepEqual(res, { ok: true, mode: "clean-merge" });

  setupTaskContract(store, {
    taskKey: "DEMO-1",
    specPath: "docs/specs/sample-feature.md",
    specSha,
  });
  await verifyReleaseDocumentsGate({
    taskKey: "DEMO-1",
    store,
    cmd,
    repoRoot: repo,
    publishedSha,
    remoteBaseSha,
    workGraphMode: "strict",
  });
});

test("PLUG-494 (plan #2 & #3 git): adjacent updated+revision frontmatter & preamble status conflict resolve cleanly, title/status conflict rejected", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  const baseSpec = [
    "---",
    "title: Sample Feature",
    "status: approved",
    "updated: 2026-12-01",
    "revision: 34.9 (r34.9 / DEMO-1 — init)",
    "---",
    "",
    "# Sample Feature",
    "",
    "Текущее состояние: активны задачи (DEMO-442 + DEMO-440).",
    "",
    "## 1. Rules",
    "Base rule.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  // Task branch
  git(repo, ["checkout", "-b", "feat/demo-2"]);
  const specBranch = [
    "---",
    "title: Sample Feature",
    "status: approved",
    "updated: 2026-12-05",
    "revision: 35.0 (r35.0 / DEMO-501 — task; r34.9 / DEMO-1 — init)",
    "---",
    "",
    "# Sample Feature",
    "",
    "Текущее состояние: активны задачи (DEMO-501 + DEMO-442 + DEMO-440).",
    "",
    "## 1. Rules",
    "Base rule.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", specBranch);
  git(repo, ["commit", "-am", "docs: DEMO-501"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Main branch
  git(repo, ["checkout", "main"]);
  const mainBranch = [
    "---",
    "title: Sample Feature",
    "status: approved",
    "updated: 2026-12-04",
    "revision: 34.10 (r34.10 / DEMO-433 — parallel; r34.9 / DEMO-1 — init)",
    "---",
    "",
    "# Sample Feature",
    "",
    "Текущее состояние: активны задачи (DEMO-433 + DEMO-442 + DEMO-440).",
    "",
    "## 1. Rules",
    "Base rule.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", mainBranch);
  git(repo, ["commit", "-am", "docs: DEMO-433"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  // Merge main into feat/demo-2 with valid conflict resolution
  git(repo, ["checkout", "feat/demo-2"]);
  try {
    git(repo, ["merge", "main"]);
  } catch {
    // Expected merge conflict
  }
  const resolved = [
    "---",
    "title: Sample Feature",
    "status: approved",
    "updated: 2026-12-05",
    "revision: 35.0 (r35.0 / DEMO-501 — task; r34.10 / DEMO-433 — parallel; r34.9 / DEMO-1 — init)",
    "---",
    "",
    "# Sample Feature",
    "",
    "Текущее состояние: активны задачи (DEMO-501 + DEMO-433 + DEMO-442 + DEMO-440).",
    "",
    "## 1. Rules",
    "Base rule.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", resolved);
  git(repo, ["add", "docs/specs/sample-feature.md"]);
  git(repo, ["commit", "-m", "merge main into feat/demo-2"]);
  const publishedSha = git(repo, ["rev-parse", "HEAD"]);

  const res = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.deepEqual(res, { ok: true, mode: "resolved-conflicts" });

  // Tampering with `status:` in frontmatter must be rejected
  const tampered = resolved.replace("status: approved", "status: draft");
  writeRel(repo, "docs/specs/sample-feature.md", tampered);
  git(repo, ["commit", "-am", "tamper status"]);
  const tamperedSha = git(repo, ["rev-parse", "HEAD"]);
  setupTaskContract(store, {
    taskKey: "DEMO-2",
    specPath: "docs/specs/sample-feature.md",
    specSha,
  });
  const err = await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-2",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: tamperedSha,
      remoteBaseSha,
      workGraphMode: "strict",
    }),
  );
  assert.match(err.message, /unexplained-clean-region|unexplained-conflict-hunk/);
});

test("PLUG-494 (plan #4): additive multiline conflict at EOF passes with 0 or 1 blank line, rejects 2 blank lines or extra text", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();

  const baseSpec = "# Sample\n\n## 1. Base\n- item 1\n\n";
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  git(repo, ["checkout", "-b", "feat/demo-4"]);
  writeRel(repo, "docs/specs/sample-feature.md", `${baseSpec}## 2. Spec Section\nSpec body.\n`);
  git(repo, ["commit", "-am", "spec adds section"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "main"]);
  writeRel(repo, "docs/specs/sample-feature.md", `${baseSpec}## 2. Target Section\nTarget body.\n`);
  git(repo, ["commit", "-am", "main adds section"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/demo-4"]);
  try {
    git(repo, ["merge", "main"]);
  } catch {
    // Expected EOF conflict
  }

  // With single blank line separator
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    `${baseSpec}## 2. Spec Section\nSpec body.\n\n## 2. Target Section\nTarget body.\n`,
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "resolve with 1 blank line"]);
  const pubWithBlank = git(repo, ["rev-parse", "HEAD"]);
  const r1 = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubWithBlank,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.deepEqual(r1, { ok: true, mode: "resolved-conflicts" });

  // Without blank line separator
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    `${baseSpec}## 2. Target Section\nTarget body.\n## 2. Spec Section\nSpec body.\n`,
  );
  git(repo, ["commit", "-am", "resolve without blank line"]);
  const pubNoBlank = git(repo, ["rev-parse", "HEAD"]);
  const r2 = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubNoBlank,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.deepEqual(r2, { ok: true, mode: "resolved-conflicts" });

  // With 2 blank lines separator -> REJECT
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    `${baseSpec}## 2. Spec Section\nSpec body.\n\n\n## 2. Target Section\nTarget body.\n`,
  );
  git(repo, ["commit", "-am", "resolve with 2 blank lines"]);
  const pubTwoBlank = git(repo, ["rev-parse", "HEAD"]);
  const r2b = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubTwoBlank,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(r2b.ok, false);
  if (!r2b.ok) assert.equal(r2b.reason, "unexplained-conflict-hunk");

  // With extra unauthorized line between blocks -> REJECT
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    `${baseSpec}## 2. Spec Section\nSpec body.\nSneaky extra line.\n## 2. Target Section\nTarget body.\n`,
  );
  git(repo, ["commit", "-am", "sneaky extra line"]);
  const pubSneaky = git(repo, ["rev-parse", "HEAD"]);
  const r3 = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubSneaky,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.reason, "unexplained-conflict-hunk");
});

test("PLUG-494 (plan #5): foreign document pollution — target-only update PASS, foreign deletion PASS with remaining spec, sole spec or bugfix deletion REJECT", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  writeRel(repo, "docs/specs/sample-feature.md", "# Own\n## 1. Own\n");
  writeRel(repo, "docs/specs/other-module.md", "# Other\nOriginal other.\n");
  writeRel(repo, "docs/adr/0002-other.md", "# ADR Other\nOriginal.\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  // Task branch only touches its own spec; other-module.md & 0002-other.md are untouched (polluted into contract)
  git(repo, ["checkout", "-b", "feat/demo-5"]);
  writeRel(repo, "docs/specs/sample-feature.md", "# Own\n## 1. Own\nTask change.\n");
  git(repo, ["commit", "-am", "task own spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Main updates other-module.md and deletes 0002-other.md
  git(repo, ["checkout", "main"]);
  writeRel(repo, "docs/specs/other-module.md", "# Other\nUpdated on main.\n");
  unlinkSync(join(repo, "docs/adr/0002-other.md"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "main updates foreign spec & deletes foreign adr"]);
  const remoteBaseSha1 = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/demo-5"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const pub1 = git(repo, ["rev-parse", "HEAD"]);

  // (a) foreign spec updated on main -> target-only PASS; foreign ADR deleted -> target-deleted-foreign PASS
  const rOther = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/other-module.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pub1,
    remoteBaseSha: remoteBaseSha1,
    allPeerPaths: ["docs/specs/sample-feature.md", "docs/specs/other-module.md"],
  });
  assert.deepEqual(rOther, { ok: true, mode: "target-only" });

  const rAdrDel = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/adr/0002-other.md",
    docKind: "adr",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pub1,
    remoteBaseSha: remoteBaseSha1,
    allPeerPaths: ["docs/adr/0002-other.md"],
  });
  assert.deepEqual(rAdrDel, { ok: true, mode: "target-deleted-foreign" });

  // (b) Now main also deletes other-module.md; own spec still exists -> PASS for behavior_change
  git(repo, ["checkout", "main"]);
  unlinkSync(join(repo, "docs/specs/other-module.md"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "main deletes foreign spec"]);
  const remoteBaseSha2 = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/demo-5"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const pub2 = git(repo, ["rev-parse", "HEAD"]);

  const rSpecDel = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/other-module.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pub2,
    remoteBaseSha: remoteBaseSha2,
    allPeerPaths: ["docs/specs/sample-feature.md", "docs/specs/other-module.md"],
  });
  assert.deepEqual(rSpecDel, { ok: true, mode: "target-deleted-foreign" });

  // (c) Deleting the SOLE spec file -> REJECT
  setupTaskContract(store, {
    taskKey: "DEMO-5A",
    specPath: "docs/specs/other-module.md",
    specSha,
    kind: "behavior_change",
  });
  await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-5A",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: pub2,
      remoteBaseSha: remoteBaseSha2,
      workGraphMode: "strict",
    }),
  );

  // (c) Deleting foreign file in bugfix -> REJECT
  setupTaskContract(store, {
    taskKey: "DEMO-5B",
    specPath: "docs/specs/sample-feature.md,docs/specs/other-module.md",
    specSha,
    kind: "bugfix",
    specSection: "1. Own",
  });
  await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-5B",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: pub2,
      remoteBaseSha: remoteBaseSha2,
      workGraphMode: "strict",
    }),
  );
});

test("PLUG-494 (plan #6): symmetry for adrFiles — clean merge & header conflict PASS, unauthorized ADR edit REJECT with ADR path", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  const baseAdr = [
    "---",
    "title: ADR-0001 Sample",
    "updated: 2026-12-01",
    "revision: 1.0 (r1.0 / DEMO-1)",
    "---",
    "",
    "# ADR-0001",
    "",
    "## Context",
    "Base context.",
    "",
    "## Decision",
    "Base decision.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", "# Spec\nStable.\n");
  writeRel(repo, "docs/adr/0001-sample.md", baseAdr);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  git(repo, ["checkout", "-b", "feat/demo-6"]);
  writeRel(
    repo,
    "docs/adr/0001-sample.md",
    baseAdr
      .replace("updated: 2026-12-01", "updated: 2026-12-05")
      .replace("revision: 1.0 (r1.0 / DEMO-1)", "revision: 1.1 (r1.1 / DEMO-2; r1.0 / DEMO-1)")
      .replace("Base decision.", "Base decision.\nTask decision."),
  );
  git(repo, ["commit", "-am", "adr task"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    "docs/adr/0001-sample.md",
    baseAdr
      .replace("updated: 2026-12-01", "updated: 2026-12-04")
      .replace("revision: 1.0 (r1.0 / DEMO-1)", "revision: 1.1 (r1.1 / DEMO-3; r1.0 / DEMO-1)")
      .replace("Base context.", "Base context.\nMain context."),
  );
  git(repo, ["commit", "-am", "adr main"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/demo-6"]);
  try {
    git(repo, ["merge", "main"]);
  } catch {
    // Expected frontmatter conflict
  }
  const mergedAdr = [
    "---",
    "title: ADR-0001 Sample",
    "updated: 2026-12-05",
    "revision: 1.2 (r1.2 / DEMO-2; r1.1 / DEMO-3; r1.0 / DEMO-1)",
    "---",
    "",
    "# ADR-0001",
    "",
    "## Context",
    "Base context.",
    "Main context.",
    "",
    "## Decision",
    "Base decision.",
    "Task decision.",
    "",
  ].join("\n");
  writeRel(repo, "docs/adr/0001-sample.md", mergedAdr);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "merge adr"]);
  const pubOk = git(repo, ["rev-parse", "HEAD"]);

  setupTaskContract(store, {
    taskKey: "DEMO-6",
    specPath: "docs/specs/sample-feature.md",
    adrPath: "docs/adr/0001-sample.md",
    specSha,
  });
  await verifyReleaseDocumentsGate({
    taskKey: "DEMO-6",
    store,
    cmd,
    repoRoot: repo,
    publishedSha: pubOk,
    remoteBaseSha,
    workGraphMode: "strict",
  });

  // Unauthorized ADR edit must REJECT and name ADR path
  writeRel(repo, "docs/adr/0001-sample.md", `${mergedAdr}Unauthorized ADR note.\n`);
  git(repo, ["commit", "-am", "sneak adr edit"]);
  const pubBad = git(repo, ["rev-parse", "HEAD"]);
  const err = await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-6",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: pubBad,
      remoteBaseSha,
      workGraphMode: "strict",
    }),
  );
  assert.ok(err.message.includes("docs/adr/0001-sample.md"));
  assert.ok(err.message.includes("unexplained-clean-region"));
});

test("PLUG-494 (plan #7, #8, #9): smuggled edits with diagnostics+hint, --theirs drop, target-unchanged, non-ancestor, and no-remote-base", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  const baseSpec = [
    "---",
    "title: Sample",
    "revision: 1.0 (r1.0 / DEMO-1)",
    "---",
    "",
    "## 1. Alpha",
    "Alpha base.",
    "",
    "## 2. Beta",
    "Beta base.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  git(repo, ["checkout", "-b", "feat/demo-7"]);
  const taskSpec = baseSpec.replace("Beta base.", "Beta base.\nTask requirement MUST hold.");
  writeRel(repo, "docs/specs/sample-feature.md", taskSpec);
  git(repo, ["commit", "-am", "task spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Main commits unrelated file first (target-unchanged test)
  git(repo, ["checkout", "main"]);
  writeRel(repo, "README.md", "unrelated\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main unrelated"]);
  const mainUnrelatedSha = git(repo, ["rev-parse", "HEAD"]);

  // Main now edits Alpha
  const mainSpec = baseSpec.replace("Alpha base.", "Alpha base.\nMain alpha line.");
  writeRel(repo, "docs/specs/sample-feature.md", mainSpec);
  git(repo, ["commit", "-am", "main alpha"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  // Branch A: merge main, then smuggle extra paragraph in clean region
  git(repo, ["checkout", "feat/demo-7"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const cleanMergedSha = git(repo, ["rev-parse", "HEAD"]);

  // #9d: no remoteBaseSha -> REJECT (no-remote-base)
  setupTaskContract(store, {
    taskKey: "DEMO-7",
    specPath: "docs/specs/sample-feature.md",
    specSha,
  });
  const errNoRemote = await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-7",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: cleanMergedSha,
      workGraphMode: "shadow",
      approvalMode: "auto",
    }),
  );
  assert.ok(errNoRemote.message.includes("no-remote-base"));
  assert.ok(Boolean(errNoRemote.hint));

  // #7: smuggle paragraph with control char + long text -> REJECT with reason, строки L1–L2, sanitized sampleLines, hint
  const smuggledText = git(repo, ["show", `${cleanMergedSha}:docs/specs/sample-feature.md`]) +
    "\nSmuggled\tcontrol\x07paragraph " + "x".repeat(200) + "\n";
  writeRel(repo, "docs/specs/sample-feature.md", smuggledText);
  git(repo, ["commit", "-am", "smuggle paragraph"]);
  const smuggledSha = git(repo, ["rev-parse", "HEAD"]);
  const errSmuggle = await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-7",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: smuggledSha,
      remoteBaseSha,
      workGraphMode: "shadow",
      approvalMode: "auto",
    }),
  );
  assert.ok(errSmuggle.message.includes("unexplained-clean-region"));
  assert.match(errSmuggle.message, /строки \d+–\d+/);
  assert.ok(!errSmuggle.message.includes("\x07"), "control chars must be sanitized");
  assert.ok(errSmuggle.message.includes("…"), "long sample line must be truncated to 160 chars");
  assert.ok(Boolean(errSmuggle.hint));

  // #7b: delete approved requirement -> REJECT
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    git(repo, ["show", `${cleanMergedSha}:docs/specs/sample-feature.md`]).replace(
      "Task requirement MUST hold.\n",
      "",
    ),
  );
  git(repo, ["commit", "-am", "drop approved requirement"]);
  const droppedReqSha = git(repo, ["rev-parse", "HEAD"]);
  const errDrop = await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-7",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: droppedReqSha,
      remoteBaseSha,
      workGraphMode: "strict",
    }),
  );
  assert.match(errDrop.message, /task-changes-dropped|unexplained-clean-region/);

  // #8: git checkout --theirs (publishedOid === targetOid while baseOid !== specOid) -> task-changes-dropped
  writeRel(repo, "docs/specs/sample-feature.md", mainSpec);
  git(repo, ["commit", "-am", "checkout theirs"]);
  const theirsSha = git(repo, ["rev-parse", "HEAD"]);
  const rTheirs = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: theirsSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rTheirs.ok, false);
  if (!rTheirs.ok) assert.equal(rTheirs.reason, "task-changes-dropped");

  // #9a: target-unchanged (merge only mainUnrelatedSha, then alter spec)
  git(repo, ["checkout", "-b", "feat/demo-7-unchanged", specSha]);
  git(repo, ["merge", "--no-edit", mainUnrelatedSha]);
  writeRel(repo, "docs/specs/sample-feature.md", `${taskSpec}Extra local edit.\n`);
  git(repo, ["commit", "-am", "local spec edit"]);
  const localEditSha = git(repo, ["rev-parse", "HEAD"]);
  const rUnchanged = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: localEditSha,
    remoteBaseSha: mainUnrelatedSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rUnchanged.ok, false);
  if (!rUnchanged.ok) assert.equal(rUnchanged.reason, "target-unchanged");

  // #9b: remoteBaseSha not ancestor of publishedSha -> remote-base-not-ancestor
  const rNotAnc = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: localEditSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rNotAnc.ok, false);
  if (!rNotAnc.ok) assert.equal(rNotAnc.reason, "remote-base-not-ancestor");
});

test("PLUG-494 (plan #10): semantic body conflict & spoofing revision/status line after ## heading REJECT", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();

  const baseSpec = [
    "---",
    "title: Sample",
    "revision: 1.0",
    "---",
    "",
    "## 1. Thresholds",
    "Timeout is 10s.",
    "revision: 1.0 (r1.0 / body spoof)",
    "Текущее состояние: (DEMO-442 + DEMO-440)",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  git(repo, ["checkout", "-b", "feat/demo-10"]);
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec
      .replace("Timeout is 10s.", "Timeout is 20s.")
      .replace("revision: 1.0 (r1.0 / body spoof)", "revision: 1.1 (r1.1 / DEMO-2; r1.0 / body spoof)")
      .replace("Текущее состояние: (DEMO-442 + DEMO-440)", "Текущее состояние: (DEMO-501 + DEMO-442 + DEMO-440)"),
  );
  git(repo, ["commit", "-am", "task body edits"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec
      .replace("Timeout is 10s.", "Timeout is 30s.")
      .replace("revision: 1.0 (r1.0 / body spoof)", "revision: 1.1 (r1.1 / DEMO-3; r1.0 / body spoof)")
      .replace("Текущее состояние: (DEMO-442 + DEMO-440)", "Текущее состояние: (DEMO-433 + DEMO-442 + DEMO-440)"),
  );
  git(repo, ["commit", "-am", "main body edits"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/demo-10"]);
  try {
    git(repo, ["merge", "main"]);
  } catch {
    // Expected
  }
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec
      .replace("Timeout is 10s.", "Timeout is 25s.")
      .replace("revision: 1.0 (r1.0 / body spoof)", "revision: 1.2 (r1.2 / DEMO-2; r1.1 / DEMO-3; r1.0 / body spoof)")
      .replace(
        "Текущее состояние: (DEMO-442 + DEMO-440)",
        "Текущее состояние: (DEMO-501 + DEMO-433 + DEMO-442 + DEMO-440)",
      ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "resolve semantic conflict"]);
  const pubSha = git(repo, ["rev-parse", "HEAD"]);

  const res = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reason, "unexplained-conflict-hunk");

  // Even if ONLY the spoofed `Текущее состояние:` line after `## ` conflicted, it MUST be rejected!
  const repo2 = initGitRepo("plug494-spoof-");
  const baseSpoof = "# Doc\n\n## 1. Body\nТекущее состояние: (DEMO-442 + DEMO-440)\n";
  writeRel(repo2, "docs/specs/sample-feature.md", baseSpoof);
  git(repo2, ["add", "."]);
  git(repo2, ["commit", "-m", "init"]);
  git(repo2, ["checkout", "-b", "feat/spoof"]);
  writeRel(repo2, "docs/specs/sample-feature.md", "# Doc\n\n## 1. Body\nТекущее состояние: (DEMO-501 + DEMO-442 + DEMO-440)\n");
  git(repo2, ["commit", "-am", "spec"]);
  const s2 = git(repo2, ["rev-parse", "HEAD"]);
  git(repo2, ["checkout", "main"]);
  writeRel(repo2, "docs/specs/sample-feature.md", "# Doc\n\n## 1. Body\nТекущее состояние: (DEMO-433 + DEMO-442 + DEMO-440)\n");
  git(repo2, ["commit", "-am", "main"]);
  const t2 = git(repo2, ["rev-parse", "HEAD"]);
  git(repo2, ["checkout", "feat/spoof"]);
  try {
    git(repo2, ["merge", "main"]);
  } catch {
    // Expected
  }
  writeRel(repo2, "docs/specs/sample-feature.md", "# Doc\n\n## 1. Body\nТекущее состояние: (DEMO-501 + DEMO-433 + DEMO-442 + DEMO-440)\n");
  git(repo2, ["add", "."]);
  git(repo2, ["commit", "-m", "merge"]);
  const p2 = git(repo2, ["rev-parse", "HEAD"]);

  const res2 = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo2,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha: s2,
    publishedSha: p2,
    remoteBaseSha: t2,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(res2.ok, false);
  if (!res2.ok) assert.equal(res2.reason, "unexplained-conflict-hunk");
});

test("PLUG-494 (plan #11): literal conflict markers in Markdown code example PASS via dynamic --marker-size, leftover real markers REJECT", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();

  const baseSpec = [
    "---",
    "revision: 1.0 (r1.0 / DEMO-1)",
    "---",
    "",
    "# Marker Example",
    "```text",
    "<<<<<<< HEAD",
    "foo",
    "=======",
    "bar",
    ">>>>>>> branch",
    "```",
    "",
    "## 1. End",
    "End line.",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  git(repo, ["checkout", "-b", "feat/demo-11"]);
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec.replace("revision: 1.0 (r1.0 / DEMO-1)", "revision: 1.1 (r1.1 / DEMO-2; r1.0 / DEMO-1)"),
  );
  git(repo, ["commit", "-am", "spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "main"]);
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec.replace("revision: 1.0 (r1.0 / DEMO-1)", "revision: 1.1 (r1.1 / DEMO-3; r1.0 / DEMO-1)"),
  );
  git(repo, ["commit", "-am", "main"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/demo-11"]);
  try {
    git(repo, ["merge", "main"]);
  } catch {
    // Expected
  }
  // Valid resolution keeps literal markers in code example
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec.replace(
      "revision: 1.0 (r1.0 / DEMO-1)",
      "revision: 1.2 (r1.2 / DEMO-2; r1.1 / DEMO-3; r1.0 / DEMO-1)",
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "clean resolve"]);
  const pubOk = git(repo, ["rev-parse", "HEAD"]);

  const rOk = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubOk,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.deepEqual(rOk, { ok: true, mode: "resolved-conflicts" });

  // Leftover conflict markers in frontmatter -> REJECT
  writeRel(
    repo,
    "docs/specs/sample-feature.md",
    baseSpec.replace(
      "revision: 1.0 (r1.0 / DEMO-1)",
      "<<<<<<< HEAD\nrevision: 1.1 (r1.1 / DEMO-2; r1.0 / DEMO-1)\n=======\nrevision: 1.1 (r1.1 / DEMO-3; r1.0 / DEMO-1)\n>>>>>>> main",
    ),
  );
  git(repo, ["commit", "-am", "leftover markers"]);
  const pubBad = git(repo, ["rev-parse", "HEAD"]);
  const rBad = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubBad,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rBad.ok, false);
  if (!rBad.ok) assert.equal(rBad.reason, "unexplained-conflict-hunk");
});

test("PLUG-494 (plan #12): PLUG-432 post-code spec amend passes despite code conflict on src/app.ts, revoked approvalId rejects", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  writeRel(repo, "src/app.ts", "export const v = 1;\n");
  writeRel(repo, "docs/specs/sample-feature.md", "# Spec\n\n## 1. A\nA0\n\n## 2. B\nB0\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  // Task branch: code commit first, then post-code spec amendment commit (specSha sits above code!)
  git(repo, ["checkout", "-b", "feat/demo-12"]);
  writeRel(repo, "src/app.ts", "export const v = 2;\n");
  git(repo, ["commit", "-am", "feat: code change"]);
  writeRel(repo, "docs/specs/sample-feature.md", "# Spec\n\n## 1. A\nA0\n\n## 2. B\nB0\nB1\n");
  git(repo, ["commit", "-am", "docs: post-code spec amend"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Main branch: conflicts on src/app.ts AND edits §1 of spec
  git(repo, ["checkout", "main"]);
  writeRel(repo, "src/app.ts", "export const v = 3;\n");
  writeRel(repo, "docs/specs/sample-feature.md", "# Spec\n\n## 1. A\nA0\nA1\n\n## 2. B\nB0\n");
  git(repo, ["commit", "-am", "main code + spec"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  // Merge main into feat/demo-12, resolve src/app.ts conflict (spec merged cleanly!)
  git(repo, ["checkout", "feat/demo-12"]);
  try {
    git(repo, ["merge", "main"]);
  } catch {
    // Expected conflict on src/app.ts only
  }
  writeRel(repo, "src/app.ts", "export const v = 4;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "merge main resolving code conflict"]);
  const publishedSha = git(repo, ["rev-parse", "HEAD"]);

  setupTaskContract(store, {
    taskKey: "DEMO-12",
    specPath: "docs/specs/sample-feature.md",
    specSha,
  });
  await verifyReleaseDocumentsGate({
    taskKey: "DEMO-12",
    store,
    cmd,
    repoRoot: repo,
    publishedSha,
    remoteBaseSha,
    workGraphMode: "strict",
  });

  // Revoked approvalId (unfinished spec_amend) still blocks immediately
  setupTaskContract(store, {
    taskKey: "DEMO-12-REVOKED",
    specPath: "docs/specs/sample-feature.md",
    specSha,
    approvalId: null,
  });
  await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-12-REVOKED",
      store,
      cmd,
      repoRoot: repo,
      publishedSha,
      remoteBaseSha,
      workGraphMode: "strict",
    }),
  );
});

test("PLUG-494 (plan #13): bugfix with contract.specSection — target updates another section PASS, target deletes specSection REJECT", async () => {
  const repo = initGitRepo();
  const cmd = createCmd();
  const store = makeStore();

  const baseSpec = "# Spec\n\n## 1. Target Section\nRule 1.\n\n## 2. Other Section\nRule 2.\n";
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  writeRel(repo, "src/app.ts", "export const x = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "fix/demo-13"]);
  writeRel(repo, "src/app.ts", "export const x = 2;\n");
  git(repo, ["commit", "-am", "fix: bug"]);

  // Main updates §2 only
  git(repo, ["checkout", "main"]);
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec.replace("Rule 2.", "Rule 2 updated."));
  git(repo, ["commit", "-am", "main updates other section"]);
  const mainOtherSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "fix/demo-13"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const pubOk = git(repo, ["rev-parse", "HEAD"]);

  setupTaskContract(store, {
    taskKey: "DEMO-13",
    kind: "bugfix",
    specPath: "docs/specs/sample-feature.md",
    specSha,
    specSection: "1. Target Section",
  });
  await verifyReleaseDocumentsGate({
    taskKey: "DEMO-13",
    store,
    cmd,
    repoRoot: repo,
    publishedSha: pubOk,
    remoteBaseSha: mainOtherSha,
    workGraphMode: "strict",
  });

  // Main now deletes §1
  git(repo, ["checkout", "main"]);
  writeRel(repo, "docs/specs/sample-feature.md", "# Spec\n\n## 2. Other Section\nRule 2 updated.\n");
  git(repo, ["commit", "-am", "main deletes section 1"]);
  const mainDelSecSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "fix/demo-13"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const pubBad = git(repo, ["rev-parse", "HEAD"]);

  const err = await captureSpecGateError(
    verifyReleaseDocumentsGate({
      taskKey: "DEMO-13",
      store,
      cmd,
      repoRoot: repo,
      publishedSha: pubBad,
      remoteBaseSha: mainDelSecSha,
      workGraphMode: "strict",
    }),
  );
  assert.ok(err.message.includes("1. Target Section"));
});

test("PLUG-494 (plan #14a): fail-closed on binary file, >4MiB blob, >32 conflicts, add/add, modify/delete, and symlinks (published, base, spec, target)", async () => {
  const cmd = createCmd();

  // 1. Add/Add conflict
  {
    const repo = initGitRepo("plug494-addadd-");
    writeRel(repo, "README.md", "init\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    git(repo, ["checkout", "-b", "feat/add"]);
    writeRel(repo, "docs/specs/sample-feature.md", "# Spec A\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "task adds spec"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(repo, "docs/specs/sample-feature.md", "# Spec B\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "main adds spec"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "feat/add"]);
    try {
      git(repo, ["merge", "main"]);
    } catch {
      // Expected
    }
    writeRel(repo, "docs/specs/sample-feature.md", "# Spec A\n# Spec B\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "merge add/add"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "add-add-conflict");
  }

  // 2. Modify/Delete conflict
  {
    const repo = initGitRepo("plug494-moddel-");
    writeRel(repo, "docs/specs/sample-feature.md", "# Base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    git(repo, ["checkout", "-b", "feat/mod"]);
    writeRel(repo, "docs/specs/sample-feature.md", "# Task\n");
    git(repo, ["commit", "-am", "task edit"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    unlinkSync(join(repo, "docs/specs/sample-feature.md"));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "main delete"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "feat/mod"]);
    try {
      git(repo, ["merge", "main"]);
    } catch {
      // Expected
    }
    writeRel(repo, "docs/specs/sample-feature.md", "# Task plus extra\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "keep modified"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "modify-delete-conflict");
  }

  // 3. Symlink (120000) on publishedSha -> invalid-file-mode
  {
    const repo = initGitRepo("plug494-sym-pub-");
    writeRel(repo, "docs/specs/real.md", "# Real\n");
    writeRel(repo, "docs/specs/sample-feature.md", "# Base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    unlinkSync(join(repo, "docs/specs/sample-feature.md"));
    symlinkSync("real.md", join(repo, "docs/specs/sample-feature.md"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "replace with symlink"]);
    const pubSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha: pubSha,
      remoteBaseSha: specSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "invalid-file-mode");
  }

  // 4. Symlink (120000) on TARGET side -> invalid-file-mode
  {
    const repo = initGitRepo("plug494-sym-target-");
    writeRel(repo, "docs/specs/real.md", "# Real\n");
    writeRel(repo, "docs/specs/sample-feature.md", "# Base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    git(repo, ["checkout", "-b", "feat/sym"]);
    writeRel(repo, "docs/specs/sample-feature.md", "# Task\n");
    git(repo, ["commit", "-am", "task"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    unlinkSync(join(repo, "docs/specs/sample-feature.md"));
    symlinkSync("real.md", join(repo, "docs/specs/sample-feature.md"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "target turns spec into symlink"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "feat/sym"]);
    try {
      git(repo, ["merge", "main"]);
    } catch {
      // Expected
    }
    writeRel(repo, "docs/specs/sample-feature.md", "# Task merged\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "keep regular file"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "invalid-file-mode");
  }

  // 4b. Symlink (120000) on BASE and SPEC sides -> invalid-file-mode
  {
    const repo = initGitRepo("plug494-sym-basespec-");
    writeRel(repo, "docs/specs/real.md", "# Real\n");
    symlinkSync("real.md", join(repo, "docs/specs/sample-feature.md"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init symlink base"]);

    git(repo, ["checkout", "-b", "feat/sym-b"]);
    git(repo, ["commit", "--allow-empty", "-m", "spec inherits symlink"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    unlinkSync(join(repo, "docs/specs/sample-feature.md"));
    writeRel(repo, "docs/specs/sample-feature.md", "# Regular on main\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "main replaces symlink with regular"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "feat/sym-b"]);
    git(repo, ["merge", "--no-edit", "main"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "invalid-file-mode");
  }

  // 5. Binary blob (\0) -> binary-or-too-large
  {
    const repo = initGitRepo("plug494-bin-");
    writeRel(repo, "docs/specs/sample-feature.md", "# Base\nline1\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    git(repo, ["checkout", "-b", "feat/bin"]);
    writeRel(repo, "docs/specs/sample-feature.md", "# Base\nline1\ntask\n");
    git(repo, ["commit", "-am", "task"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(repo, "docs/specs/sample-feature.md", Buffer.from("# Base\n\0binary\n"));
    git(repo, ["commit", "-am", "main binary"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "feat/bin"]);
    try {
      git(repo, ["merge", "main"]);
    } catch {
      // Expected
    }
    writeRel(repo, "docs/specs/sample-feature.md", "# Base\nline1\ntask\nmerged\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "merge bin"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "binary-or-too-large");
  }

  // 6. > 32 conflicts -> too-many-conflicts
  {
    const repo = initGitRepo("plug494-many-");
    const makeDoc = (tag: string): string => {
      const out: string[] = [];
      for (let i = 0; i < MAX_THREE_WAY_CONFLICT_HUNKS + 4; i++) {
        out.push(`section ${i}`, `ctx-a-${i}`, `val-${tag}-${i}`, `ctx-b-${i}`);
      }
      return out.join("\n") + "\n";
    };
    writeRel(repo, "docs/specs/sample-feature.md", makeDoc("base"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    git(repo, ["checkout", "-b", "feat/many"]);
    writeRel(repo, "docs/specs/sample-feature.md", makeDoc("spec"));
    git(repo, ["commit", "-am", "spec"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(repo, "docs/specs/sample-feature.md", makeDoc("target"));
    git(repo, ["commit", "-am", "target"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "feat/many"]);
    try {
      git(repo, ["merge", "main"]);
    } catch {
      // Expected
    }
    writeRel(repo, "docs/specs/sample-feature.md", makeDoc("resolved"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "merge many"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const r = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "too-many-conflicts");
  }
});

test("PLUG-494 (plan #14b): fake CmdRunner fail-closed on timeout, exitCode 128, exitCode 127 empty stdout (ENOENT), invalid remoteBaseSha, and >4MiB blob size", async () => {
  const realCmd = createCmd();
  const repo = initGitRepo("plug494-fake-");
  writeRel(repo, "docs/specs/sample-feature.md", "# Base\nA\n\nB\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);

  git(repo, ["checkout", "-b", "feat/fake"]);
  writeRel(repo, "docs/specs/sample-feature.md", "# Base\nA\n\nB\nspec\n");
  git(repo, ["commit", "-am", "spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "main"]);
  writeRel(repo, "docs/specs/sample-feature.md", "# Base\nA\nmain\n\nB\n");
  git(repo, ["commit", "-am", "main"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "feat/fake"]);
  git(repo, ["merge", "--no-edit", "main"]);
  const publishedSha = git(repo, ["rev-parse", "HEAD"]);

  // Invalid remoteBaseSha -> invalid-remote-base
  const rInvalid = await verifyReleaseDocumentAtPublishedSha({
    cmd: realCmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rInvalid.ok, false);
  if (!rInvalid.ok) assert.equal(rInvalid.reason, "invalid-remote-base");

  // git timeout -> git-error
  const timeoutCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "diff") return { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true };
      return realCmd.run(file, args, opts);
    },
  };
  const rTimeout = await verifyReleaseDocumentAtPublishedSha({
    cmd: timeoutCmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rTimeout.ok, false);
  if (!rTimeout.ok) assert.equal(rTimeout.reason, "git-error");

  // git exitCode 128 -> git-error
  const exit128Cmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "merge-file") return { exitCode: 128, stdout: "", stderr: "fatal" };
      return realCmd.run(file, args, opts);
    },
  };
  const r128 = await verifyReleaseDocumentAtPublishedSha({
    cmd: exit128Cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(r128.ok, false);
  if (!r128.ok) assert.equal(r128.reason, "git-error");

  // git merge-file exitCode 127 with empty stdout (ENOENT from src/cmd.ts) -> git-error
  const enoentCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "merge-file") {
        return { exitCode: 127, stdout: "", stderr: "command not found: git" };
      }
      return realCmd.run(file, args, opts);
    },
  };
  const r127 = await verifyReleaseDocumentAtPublishedSha({
    cmd: enoentCmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(r127.ok, false);
  if (!r127.ok) assert.equal(r127.reason, "git-error");

  // Blob size > MAX_THREE_WAY_BLOB_BYTES (4 MiB) -> binary-or-too-large
  const hugeBlobCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (args[0] === "cat-file" && args[1] === "-s") {
        return { exitCode: 0, stdout: `${MAX_THREE_WAY_BLOB_BYTES + 1}\n`, stderr: "" };
      }
      return realCmd.run(file, args, opts);
    },
  };
  const rHuge = await verifyReleaseDocumentAtPublishedSha({
    cmd: hugeBlobCmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rHuge.ok, false);
  if (!rHuge.ok) assert.equal(rHuge.reason, "binary-or-too-large");
});

test("PLUG-494 (plan #15): criss-cross merge (mergeBases.length > 1) — clean PASS, conflict/mismatch REJECT, symlink in mergedTree REJECT", async () => {
  const repo = initGitRepo("plug494-cc-");
  const cmd = createCmd();

  const initDoc = [
    "# Doc",
    "",
    "## 1. A",
    "A0",
    "pad-a1",
    "pad-a2",
    "pad-a3",
    "",
    "## 2. B",
    "B0",
    "pad-b1",
    "pad-b2",
    "pad-b3",
    "",
    "## 3. C",
    "C0",
    "pad-c1",
    "pad-c2",
    "pad-c3",
    "",
    "## 4. D",
    "D0",
    "pad-d1",
    "pad-d2",
    "pad-d3",
    "",
  ].join("\n");
  writeRel(repo, "docs/specs/sample-feature.md", initDoc);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "root"]);

  // B1 on branch b1 edits §1
  git(repo, ["checkout", "-b", "b1"]);
  writeRel(repo, "docs/specs/sample-feature.md", initDoc.replace("A0", "A1"));
  git(repo, ["commit", "-am", "B1"]);
  const b1 = git(repo, ["rev-parse", "HEAD"]);

  // B2 on branch b2 edits §2
  git(repo, ["checkout", "main"]);
  git(repo, ["checkout", "-b", "b2"]);
  writeRel(repo, "docs/specs/sample-feature.md", initDoc.replace("B0", "B1"));
  git(repo, ["commit", "-am", "B2"]);
  const b2 = git(repo, ["rev-parse", "HEAD"]);

  // Criss-cross: specBranch merges B2 into B1 then edits §3; targetBranch merges B1 into B2 then edits §4
  git(repo, ["checkout", "-b", "spec-cc", b1]);
  git(repo, ["merge", "--no-edit", b2]);
  const merged12 = git(repo, ["show", "HEAD:docs/specs/sample-feature.md"]);
  writeRel(repo, "docs/specs/sample-feature.md", merged12.replace("C0", "C1"));
  git(repo, ["commit", "-am", "spec after criss-cross"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-b", "target-cc", b2]);
  git(repo, ["merge", "--no-edit", b1]);
  const merged21 = git(repo, ["show", "HEAD:docs/specs/sample-feature.md"]);
  writeRel(repo, "docs/specs/sample-feature.md", merged21.replace("D0", "D1"));
  git(repo, ["commit", "-am", "target after criss-cross"]);
  const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

  // Confirm we truly have 2 merge bases!
  const bases = git(repo, ["merge-base", "--all", specSha, remoteBaseSha])
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(bases.length >= 2, `Expected >=2 merge-bases, got ${bases.length}`);

  // (a) Clean merge -> criss-cross-clean PASS
  git(repo, ["checkout", "spec-cc"]);
  git(repo, ["merge", "--no-edit", "target-cc"]);
  const pubClean = git(repo, ["rev-parse", "HEAD"]);

  const rClean = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubClean,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.deepEqual(rClean, { ok: true, mode: "criss-cross-clean" });

  // (b) OID mismatch on criss-cross -> criss-cross-conflict REJECT
  writeRel(repo, "docs/specs/sample-feature.md", `${git(repo, ["show", `${pubClean}:docs/specs/sample-feature.md`])}Extra\n`);
  git(repo, ["commit", "-am", "extra on criss-cross"]);
  const pubMismatch = git(repo, ["rev-parse", "HEAD"]);
  const rMismatch = await verifyReleaseDocumentAtPublishedSha({
    cmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubMismatch,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rMismatch.ok, false);
  if (!rMismatch.ok) assert.equal(rMismatch.reason, "criss-cross-conflict");

  // (b2) Real criss-cross conflict (merge-tree exitCode === 1) -> criss-cross-conflict REJECT
  {
    const repoC = initGitRepo("plug494-cc-conf-");
    const doc0 = "# Doc\n\n## 1. A\nA0\n\n## 2. B\nB0\n\n## 3. Shared\nS0\n";
    writeRel(repoC, "docs/specs/sample-feature.md", doc0);
    git(repoC, ["add", "."]);
    git(repoC, ["commit", "-m", "root"]);

    git(repoC, ["checkout", "-b", "b1"]);
    writeRel(repoC, "docs/specs/sample-feature.md", doc0.replace("A0", "A1"));
    git(repoC, ["commit", "-am", "B1"]);
    const cB1 = git(repoC, ["rev-parse", "HEAD"]);

    git(repoC, ["checkout", "main"]);
    git(repoC, ["checkout", "-b", "b2"]);
    writeRel(repoC, "docs/specs/sample-feature.md", doc0.replace("B0", "B1"));
    git(repoC, ["commit", "-am", "B2"]);
    const cB2 = git(repoC, ["rev-parse", "HEAD"]);

    git(repoC, ["checkout", "-b", "spec-c", cB1]);
    git(repoC, ["merge", "--no-edit", cB2]);
    writeRel(
      repoC,
      "docs/specs/sample-feature.md",
      git(repoC, ["show", "HEAD:docs/specs/sample-feature.md"]).replace("S0", "S-spec"),
    );
    git(repoC, ["commit", "-am", "spec conflict"]);
    const cSpecSha = git(repoC, ["rev-parse", "HEAD"]);

    git(repoC, ["checkout", "-b", "target-c", cB2]);
    git(repoC, ["merge", "--no-edit", cB1]);
    writeRel(
      repoC,
      "docs/specs/sample-feature.md",
      git(repoC, ["show", "HEAD:docs/specs/sample-feature.md"]).replace("S0", "S-target"),
    );
    git(repoC, ["commit", "-am", "target conflict"]);
    const cRemoteSha = git(repoC, ["rev-parse", "HEAD"]);

    git(repoC, ["checkout", "spec-c"]);
    try {
      git(repoC, ["merge", "target-c"]);
    } catch {
      // Expected conflict
    }
    writeRel(
      repoC,
      "docs/specs/sample-feature.md",
      git(repoC, ["show", `${cSpecSha}:docs/specs/sample-feature.md`]).replace("S-spec", "S-both"),
    );
    git(repoC, ["add", "."]);
    git(repoC, ["commit", "-m", "manual merge criss-cross"]);
    const cPubSha = git(repoC, ["rev-parse", "HEAD"]);

    const rRealConf = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repoC,
      docPath: "docs/specs/sample-feature.md",
      docKind: "spec",
      contractKind: "behavior_change",
      specSha: cSpecSha,
      publishedSha: cPubSha,
      remoteBaseSha: cRemoteSha,
      allPeerPaths: ["docs/specs/sample-feature.md"],
    });
    assert.equal(rRealConf.ok, false);
    if (!rRealConf.ok) assert.equal(rRealConf.reason, "criss-cross-conflict");
  }

  // (c) Symlink 120000 in mergedTreeOid -> invalid-file-mode REJECT
  const symlinkMergedCmd: CmdRunner = {
    run: async (file, args, opts) => {
      const res = await cmd.run(file, args, opts);
      if (args[0] === "ls-tree" && args[1] === "-z" && args[2] !== pubClean) {
        // Return a symlink mode 120000 entry for the mergedTreeOid probe
        return {
          exitCode: 0,
          stdout: `120000 blob ${"a".repeat(40)}\tdocs/specs/sample-feature.md\0`,
          stderr: "",
        };
      }
      return res;
    },
  };
  const rSymTree = await verifyReleaseDocumentAtPublishedSha({
    cmd: symlinkMergedCmd,
    cwd: repo,
    docPath: "docs/specs/sample-feature.md",
    docKind: "spec",
    contractKind: "behavior_change",
    specSha,
    publishedSha: pubClean,
    remoteBaseSha,
    allPeerPaths: ["docs/specs/sample-feature.md"],
  });
  assert.equal(rSymTree.ok, false);
  if (!rSymTree.ok) assert.equal(rSymTree.reason, "invalid-file-mode");
});

test("PLUG-494 (plan #16): src/release.ts wires remoteBaseSha from syncBranch into verifyReleaseDocumentsGate on parallel origin/main commit", async () => {
  const bare = makeTempDir("plug494-bare-");
  git(bare, ["init", "--bare", "-b", "main"]);
  const repo = initGitRepo("plug494-rel-");
  git(repo, ["remote", "add", "origin", bare]);

  const baseSpec = "# Sample Feature\n\n## 1. Alpha\nA0\n\n## 2. Beta\nB0\n";
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec);
  writeRel(repo, "src/app.ts", "export const ok = true;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  git(repo, ["push", "-u", "origin", "main"]);

  // Create task branch with spec commit + code commit
  git(repo, ["checkout", "-b", "feat/demo-16"]);
  writeRel(repo, "docs/specs/sample-feature.md", baseSpec.replace("B0", "B0\nB1 task"));
  git(repo, ["commit", "-am", "docs: DEMO-16 spec"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);
  writeRel(repo, "src/app.ts", "export const ok = true;\nexport const demo16 = 1;\n");
  git(repo, ["commit", "-am", "feat: DEMO-16 code"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);

  // Push parallel commit on origin/main modifying §1 of the same spec!
  const otherParent = makeTempDir("plug494-other-");
  const otherClone = join(otherParent, "clone");
  git(otherParent, ["clone", bare, otherClone]);
  git(otherClone, ["config", "user.name", "Demo Dev"]);
  git(otherClone, ["config", "user.email", "dev@example.test"]);
  writeRel(otherClone, "docs/specs/sample-feature.md", baseSpec.replace("A0", "A0\nA1 parallel"));
  git(otherClone, ["commit", "-am", "docs: parallel main spec update"]);
  git(otherClone, ["push", "origin", "main"]);

  // Wire ReleaseDeps against this real repo
  const store = makeStore();
  const COORD: ThreadFacts = {
    threadId: "coord-thread-16",
    parentThreadId: null,
    title: "coord",
    originPluginId: null,
    projectId: "project-demo",
  };
  store.insertTask({
    taskKey: "DEMO-16",
    projectId: "project-demo",
    coordinatorThreadId: COORD.threadId,
    route: "feature",
    level: "medium",
    confirmationMode: "auto",
  });
  store.saveSpecContract({
    taskKey: "DEMO-16",
    projectId: "project-demo",
    kind: "behavior_change",
    specPath: "docs/specs/sample-feature.md",
    specSha,
    approvalId: `appr:project-demo:DEMO-16:${specSha}:1`,
  });

  const exec = store.insert({
    taskKey: "DEMO-16",
    projectId: "project-demo",
    coordinatorThreadId: COORD.threadId,
    level: "medium",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setThreadInfo(exec.id, "exec-thread-16");
  store.setStatus(exec.id, "done");
  store.setRoundResult(exec.id, {
    branch: "feat/demo-16",
    sha: headSha,
    commits: 2,
    dirty: false,
  });

  const rev = store.insert({
    taskKey: "DEMO-16",
    projectId: "project-demo",
    coordinatorThreadId: COORD.threadId,
    level: "review",
    route: "ra",
    preset: "ra",
    provider: "p",
    continueFrom: headSha,
  });
  store.setThreadInfo(rev.id, "rev-thread-16");
  store.setStatus(rev.id, "running");
  store.setStatusIf(rev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  const releaseCfg = JSON.stringify({
    commitIdentity: "Demo Dev <dev@example.test>",
    defaults: { target: { action: "push", branch: "main" }, checks: [], specBeforeCode: true },
    projects: { "project-demo": { public: false } },
  });
  const policyText = JSON.stringify({
    version: 1,
    publicProjects: ["project-demo"],
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
  });

  const okCli = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
  const bbCli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("project list")) {
        return okCli(
          JSON.stringify([
            {
              id: "project-demo",
              sources: [{ type: "local_path", path: repo, isDefault: true }],
            },
          ]),
        );
      }
      if (key.startsWith("tasks show")) {
        return okCli(
          JSON.stringify({
            task: { id: "task-16", key: "DEMO-16", title: "demo 16", status: "in_review" },
            project: { name: "demo", linkedBbProjectId: "project-demo" },
            subtasks: [],
            attachments: [],
            comments: [
              {
                kind: "agent",
                threadId: "rev-thread-16",
                body: 'OK\n{"verdict":"OK","blockers":0}',
                createdAt: "2026-12-06T00:00:00Z",
              },
            ],
          }),
        );
      }
      if (key.startsWith("tasks preset show")) {
        return okCli(
          JSON.stringify({
            preset: {
              providerId: "p",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      }
      if (key.startsWith("thread options")) {
        return okCli(JSON.stringify({ options: [] }));
      }
      if (key.startsWith("provider list")) {
        return okCli(JSON.stringify([]));
      }
      if (key.startsWith("provider-retry status")) {
        return okCli(JSON.stringify({ retries: [] }));
      }
      return okCli();
    },
  };

  const realCmd = createCmd();
  const cmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
      return realCmd.run(file, args, opts);
    },
  };

  const spawnCalls: unknown[] = [];
  const threads = {
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      status: "idle",
      environmentPath: repo,
      environmentBranchName: "feat/demo-16",
      parentThreadId: null,
      projectId: "project-demo",
      environment: {
        id: "env-coord-demo",
        projectId: "project-demo",
        hostId: "host-test",
        path: repo,
        isGitRepo: true,
        status: "ready",
        branchName: "feat/demo-16",
      },
    }),
    send: async () => ({}),
    events: { list: async () => [] },
    output: async () => ({ output: null }),
  };

  const deps: ReleaseDeps = {
    store,
    bbCli,
    threads: threads as never,
    cmd,
    workGraphMode: "shadow",
    stepsDeps: {
      store,
      bbCli,
      cmd,
      localHostId: async () => "host-test",
      workGraphMode: "shadow",
      policy: () => parsePolicy(policyText).policy,
      serverCapabilities: async () => ({
        atomicThreadSpawnMetadata: true,
        immutablePluginMetadata: true,
        version: "0.50.0",
      }),
      threads: {
        get: threads.get,
        spawn: async (a: unknown) => {
          spawnCalls.push(a);
          return { id: "audit-thread-16" };
        },
        list: async () => [],
        update: async () => ({}),
        stop: async () => ({}),
        queuedMessages: { list: async () => [], delete: async () => ({}) },
        updatePluginMetadata: async () => ({}),
      },
      primaryHostId: async () => "host-test",
    } as never,
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
      version: "0.50.0",
    }),
    loadPolicy: async () => parsePolicy(policyText),
    loadReleaseConfig: () => parseReleaseConfig(releaseCfg),
    probes: {
      delegationByThreadId: (id) => store.byThreadId(id),
      hasFreshDispatching: () => false,
      roleByThreadId: (id) => (id === COORD.threadId ? "orchestrator" : undefined),
    },
    hooksDir: () => makeTempDir("plug494-hooks-"),
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => makeTempDir("plug494-pkt-"),
    localHostId: async () => "host-test",
    enqueue: <T>(f: () => Promise<T>) => f(),
    log: {},
  };

  const res = await runRelease({ taskKey: "DEMO-16", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

// ── PLUG-555 (orchestrator §44.2, §44.4; release r11.30 тест-план пп. 17–18) ──

test("17. PLUG-555 §44.2: frontmatter date: как updated: и одинаковая правка ключа status: обеими ветками", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";

  const runHeaderCase = async (opts: {
    baseFm: string;
    targetFm: string;
    specFm: string;
    resolvedFm: string;
  }) => {
    const repo = initGitRepo("plug555-fm-");
    const body = "\n# Sample Feature\n\n## 1. Base\n\nRequirement A.\n";
    writeRel(repo, docPath, `---\n${opts.baseFm}\n---\n${body}`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "task"]);
    writeRel(repo, docPath, `---\n${opts.specFm}\n---\n${body}\n## 2. Spec\n\nDetail.\n`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "spec"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(repo, docPath, `---\n${opts.targetFm}\n---\n${body}`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "target"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "task"]);
    try {
      git(repo, ["merge", "--no-ff", "main", "-m", "merge main"]);
    } catch {
      // expected conflict
    }
    writeRel(repo, docPath, `---\n${opts.resolvedFm}\n---\n${body}\n## 2. Spec\n\nDetail.\n`);
    git(repo, ["add", docPath]);
    git(repo, ["commit", "-m", "resolve"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    return verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath,
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: [docPath],
    });
  };

  // (a) date: + revision: resolved by target date -> PASS
  const okDateTarget = await runHeaderCase({
    baseFm: "title: Sample\nstatus: draft\ndate: 2026-12-01\nrevision: 1.3 (r1.3 / DEMO-0)",
    targetFm: "title: Sample\nstatus: draft\ndate: 2026-12-10\nrevision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
    specFm: "title: Sample\nstatus: draft\ndate: 2026-12-05\nrevision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
    resolvedFm: "title: Sample\nstatus: draft\ndate: 2026-12-10\nrevision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
  });
  assert.equal(okDateTarget.ok, true);

  // (b) date: resolved to third-party date -> REJECT
  const badDate = await runHeaderCase({
    baseFm: "title: Sample\nstatus: draft\ndate: 2026-12-01\nrevision: 1.3 (r1.3 / DEMO-0)",
    targetFm: "title: Sample\nstatus: draft\ndate: 2026-12-10\nrevision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
    specFm: "title: Sample\nstatus: draft\ndate: 2026-12-05\nrevision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
    resolvedFm: "title: Sample\nstatus: draft\ndate: 2026-12-24\nrevision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
  });
  assert.equal(badDate.ok, false);
  if (!badDate.ok) assert.equal(badDate.reason, "unexplained-conflict-hunk");

  // (c) Both branches changed status: identically adjacent to revision: -> PASS
  const okSameStatus = await runHeaderCase({
    baseFm: "title: Sample\nstatus: draft\nrevision: 1.3 (r1.3 / DEMO-0)",
    targetFm: "title: Sample\nstatus: approved\nrevision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
    specFm: "title: Sample\nstatus: approved\nrevision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
    resolvedFm: "title: Sample\nstatus: approved\nrevision: 1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
  });
  assert.equal(okSameStatus.ok, true);

  // (d) Branches changed status: differently -> REJECT
  const badDiffStatus = await runHeaderCase({
    baseFm: "title: Sample\nstatus: draft\nrevision: 1.3 (r1.3 / DEMO-0)",
    targetFm: "title: Sample\nstatus: approved\nrevision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
    specFm: "title: Sample\nstatus: review\nrevision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
    resolvedFm: "title: Sample\nstatus: approved\nrevision: 1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
  });
  assert.equal(badDiffStatus.ok, false);
  if (!badDiffStatus.ok) assert.equal(badDiffStatus.reason, "unexplained-conflict-hunk");
});

test("18a. PLUG-555 §44.4 п.1: tokenizeHeaderLine выделяет маркер «предыдущая — » / «previous — » только на границе токена", () => {
  const sample = "1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)";
  const tokens = tokenizeHeaderLine(sample);
  assert.deepEqual(tokens, [
    "1.4 ",
    "(",
    "r1.4 / DEMO-1",
    "; ",
    "предыдущая — ",
    "r1.3 / DEMO-0",
    ")",
  ]);
  assert.equal(tokens.join(""), sample);

  // English marker at start, after '(' and after '; '
  assert.deepEqual(tokenizeHeaderLine("previous — r1.3"), ["previous — ", "r1.3"]);
  assert.deepEqual(tokenizeHeaderLine("(previous — r1.3)"), ["(", "previous — ", "r1.3", ")"]);
  assert.deepEqual(tokenizeHeaderLine("r1.4; previous — r1.3"), [
    "r1.4",
    "; ",
    "previous — ",
    "r1.3",
  ]);

  // Negative cases: en-dash, hyphen, uppercase, non-boundary
  assert.deepEqual(tokenizeHeaderLine("предыдущая – r1.3"), ["предыдущая – r1.3"]);
  assert.deepEqual(tokenizeHeaderLine("предыдущая - r1.3"), ["предыдущая - r1.3"]);
  assert.deepEqual(tokenizeHeaderLine("Предыдущая — r1.3"), ["Предыдущая — r1.3"]);
  assert.deepEqual(tokenizeHeaderLine("x предыдущая — r1.3"), ["x предыдущая — r1.3"]);

  // Lines without marker remain unchanged
  const plain = "1.4 (DEMO-1 + DEMO-2). Next sentence.";
  const plainTokens = tokenizeHeaderLine(plain);
  assert.equal(plainTokens.join(""), plain);
  assert.deepEqual(plainTokens, [
    "1.4 ",
    "(",
    "DEMO-1",
    " + ",
    "DEMO-2",
    ")",
    ".",
    " ",
    "Next sentence",
    ".",
  ]);
});

test("18b-18d. PLUG-555 §44.4: две ревизии одной строки revision:, пометки сведения, перенумерация в чистых сегментах и аддитивных ханках, отказы", async () => {
  const cmd = createCmd();
  const docPath = "docs/specs/sample-feature.md";

  const runThreeWayDoc = async (opts: {
    base: string;
    target: string;
    spec: string;
    resolved: string;
  }) => {
    const repo = initGitRepo("plug555-rev-");
    writeRel(repo, docPath, opts.base);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "task"]);
    writeRel(repo, docPath, opts.spec);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "spec"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(repo, docPath, opts.target);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "target"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", remoteBaseSha]);

    git(repo, ["checkout", "task"]);
    try {
      git(repo, ["merge", "--no-ff", "main", "-m", "merge main"]);
    } catch {
      // expected conflict
    }
    writeRel(repo, docPath, opts.resolved);
    git(repo, ["add", docPath]);
    git(repo, ["commit", "-m", "resolve"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const docRes = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath,
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: [docPath],
    });
    return { repo, specSha, remoteBaseSha, publishedSha, docRes };
  };

  // (б) Two colliding 1.4 revisions merged into 1.5 with allowed merge notes -> PASS in docs-gate AND spec-before-code gate
  {
    const base = [
      "---",
      "title: Sample",
      "revision: 1.3 (r1.3 / DEMO-0)",
      "---",
      "",
      "# Sample",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
    ].join("\n");
    const target = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "# Sample",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
      "## 2. Branch A (r1.4)",
      "",
      "Added by DEMO-1.",
      "",
    ].join("\n");
    const spec = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "# Sample",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
    ].join("\n");
    const resolved = [
      "---",
      "title: Sample",
      "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; проверено после сведения; сведено с опубликованным r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "# Sample",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
      "## 2. Branch A (r1.4)",
      "",
      "Added by DEMO-1.",
      "",
    ].join("\n");

    const { repo, specSha, remoteBaseSha, publishedSha, docRes } = await runThreeWayDoc({
      base,
      target,
      spec,
      resolved,
    });
    assert.equal(docRes.ok, true);

    const store = makeStore();
    setupTaskContract(store, { taskKey: "DEMO-2", specPath: docPath, specSha });
    await verifyReleaseDocumentsGate({
      taskKey: "DEMO-2",
      store,
      cmd,
      repoRoot: repo,
      publishedSha,
      remoteBaseSha,
      workGraphMode: "strict",
    });
    await verifySpecBeforeCodeGate({
      taskKey: "DEMO-2",
      role: "executor",
      level: "medium",
      store,
      cmd,
      repoRoot: repo,
      baseSha: publishedSha,
      workGraphMode: "strict",
      approvalMode: "auto",
    });
  }

  // (б-en) English notes & previous — marker -> PASS
  {
    const okEn = verifyAdditiveHeaderLineMerge({
      baseLine: "revision: 1.3 (r1.3 / DEMO-0)",
      targetLine: "revision: 1.4 (r1.4 / DEMO-1; previous — r1.3 / DEMO-0)",
      specLine: "revision: 1.4 (r1.4 / DEMO-2; previous — r1.3 / DEMO-0)",
      resolvedLine:
        "revision: 1.5 (r1.5 / DEMO-2; merged with r1.4; verified after merge; merged with published r1.4; previous — r1.4 / DEMO-1; previous — r1.3 / DEMO-0)",
      zone: "frontmatter-revision",
    });
    assert.equal(okEn, true);
  }

  // (в) Renumbered preamble + clean-segment section added only by side B -> PASS
  {
    const base = [
      "---",
      "title: Sample",
      "revision: 1.3 (r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.3 — базовое состояние",
      "",
      "## 1. Base",
      "",
      "Base text r1.3.",
      "",
      "## 3. Tail",
      "",
      "Tail text.",
      "",
    ].join("\n");
    const target = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.3 — базовое состояние",
      "",
      "## 1. Base",
      "",
      "Base text r1.3.",
      "",
      "## 1.5. Branch A (r1.4)",
      "",
      "Only in A: r1.4.",
      "",
      "## 3. Tail",
      "",
      "Tail text.",
      "",
    ].join("\n");
    const spec = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.4 — состояние ветки Б (r1.4)",
      "",
      "## 1. Base",
      "",
      "Base text r1.3.",
      "",
      "## 3. Tail",
      "",
      "Tail text.",
      "",
      "## 4. Ревизия 1.4 (r1.4)",
      "",
      "Добавлено в r1.4 (revision 1.4).",
      "",
    ].join("\n");
    const resolved = [
      "---",
      "title: Sample",
      "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.5 — состояние ветки Б (r1.5); сведено с r1.4",
      "",
      "## 1. Base",
      "",
      "Base text r1.3.",
      "",
      "## 1.5. Branch A (r1.4)",
      "",
      "Only in A: r1.4.",
      "",
      "## 3. Tail",
      "",
      "Tail text.",
      "",
      "## 4. Ревизия 1.5 (r1.5)",
      "",
      "Добавлено в r1.5 (revision 1.5).",
      "",
    ].join("\n");
    const { docRes } = await runThreeWayDoc({ base, target, spec, resolved });
    assert.equal(docRes.ok, true);
  }

  // (г) Both sides appended sections to end of file (purely additive Rule 1 hunk)
  {
    const base = [
      "---",
      "title: Sample",
      "revision: 1.3 (r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
    ].join("\n");
    const target = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
      "## 2. Ревизия 1.4 (r1.4 / DEMO-1)",
      "",
      "Branch A requirement (r1.4).",
      "",
    ].join("\n");
    const spec = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
      "## 2. Ревизия 1.4 (r1.4 / DEMO-2)",
      "",
      "Branch B requirement (r1.4).",
      "",
    ].join("\n");

    // Valid: B renumbered to 1.5, A untouched at 1.4
    const resolvedOk = [
      "---",
      "title: Sample",
      "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base text.",
      "",
      "## 2. Ревизия 1.4 (r1.4 / DEMO-1)",
      "",
      "Branch A requirement (r1.4).",
      "",
      "## 2. Ревизия 1.5 (r1.5 / DEMO-2)",
      "",
      "Branch B requirement (r1.5).",
      "",
    ].join("\n");
    const okRes = await runThreeWayDoc({ base, target, spec, resolved: resolvedOk });
    assert.equal(okRes.docRes.ok, true);

    // Invalid: substitution inside A's section -> unexplained-conflict-hunk
    const badSideA = resolvedOk.replace("Branch A requirement (r1.4).", "Branch A requirement (r1.5).");
    const badSideARes = await runThreeWayDoc({ base, target, spec, resolved: badSideA });
    assert.equal(badSideARes.docRes.ok, false);
    if (!badSideARes.docRes.ok) assert.equal(badSideARes.docRes.reason, "unexplained-conflict-hunk");

    // Invalid: merge note inside Rule 1 hunk -> unexplained-conflict-hunk
    const badNoteInHunk = resolvedOk.replace(
      "Branch B requirement (r1.5).",
      "Branch B requirement (r1.5); сведено с r1.4.",
    );
    const badNoteRes = await runThreeWayDoc({ base, target, spec, resolved: badNoteInHunk });
    assert.equal(badNoteRes.docRes.ok, false);
    if (!badNoteRes.docRes.ok) assert.equal(badNoteRes.docRes.reason, "unexplained-conflict-hunk");

    // Invalid: substitution inside common prefix P or suffix S of Rule 1 hunk
    const parsedPrefSuf = parseDiff3MergeOutput(
      [
        "---",
        "title: Sample",
        "<<<<<<< __ORCH_SPEC__",
        "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
        "||||||| __ORCH_BASE__",
        "revision: 1.3 (r1.3 / DEMO-0)",
        "=======",
        "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        ">>>>>>> __ORCH_TARGET__",
        "---",
        "## 1. Base",
        "<<<<<<< __ORCH_SPEC__",
        "Shared prefix r1.4",
        "Spec body r1.4",
        "Shared suffix r1.4",
        "||||||| __ORCH_BASE__",
        "Shared prefix r1.4",
        "Shared suffix r1.4",
        "=======",
        "Shared prefix r1.4",
        "Target body r1.4",
        "Shared suffix r1.4",
        ">>>>>>> __ORCH_TARGET__",
      ].join("\n") + "\n",
      7,
    );
    assert.equal(parsedPrefSuf.ok, true);
    if (parsedPrefSuf.ok) {
      const pubPrefixSub = [
        "---",
        "title: Sample",
        "revision: 1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        "---",
        "## 1. Base",
        "Shared prefix r1.5",
        "Target body r1.4",
        "Spec body r1.5",
        "Shared suffix r1.4",
      ].join("\n") + "\n";
      const rPref = verifyConflictResolution({ parsed: parsedPrefSuf, publishedText: pubPrefixSub });
      assert.equal(rPref.ok, false);
      if (!rPref.ok) assert.equal(rPref.reason, "unexplained-conflict-hunk");

      const pubSuffixSub = [
        "---",
        "title: Sample",
        "revision: 1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        "---",
        "## 1. Base",
        "Shared prefix r1.4",
        "Target body r1.4",
        "Spec body r1.5",
        "Shared suffix r1.5",
      ].join("\n") + "\n";
      const rSuf = verifyConflictResolution({ parsed: parsedPrefSuf, publishedText: pubSuffixSub });
      assert.equal(rSuf.ok, false);
      if (!rSuf.ok) assert.equal(rSuf.reason, "unexplained-conflict-hunk");
    }
  }

  // (д) All negative cases
  {
    const baseLine = "revision: 1.3 (r1.3 / DEMO-0)";
    const targetLine = "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)";
    const specLine = "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)";

    // Foreign rev number in note (r1.2 not in {1.3, 1.4, 1.5})
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine,
        targetLine,
        specLine,
        resolvedLine:
          "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Note not in closed list
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine,
        targetLine,
        specLine,
        resolvedLine:
          "revision: 1.5 (r1.5 / DEMO-2; сведено вручную; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Duplicate merge note
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine,
        targetLine,
        specLine,
        resolvedLine:
          "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Any extra word in header
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine,
        targetLine,
        specLine,
        resolvedLine:
          "revision: 1.5 (r1.5 / DEMO-2 extra; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Clean-segment negative cases: merge note in body, r1.4->r1.5 in base line, r1.4->r1.5 in side A line
    const base = [
      "---",
      "title: Sample",
      "revision: 1.3 (r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base mentions (r1.4).",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
    ].join("\n");
    const target = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base mentions (r1.4).",
      "",
      "## 2. Side A",
      "",
      "Side A line (r1.4).",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
    ].join("\n");
    const spec = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base mentions (r1.4).",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
      "## 4. Side B",
      "",
      "Side B line (r1.4).",
      "",
    ].join("\n");
    const validResolved = [
      "---",
      "title: Sample",
      "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base mentions (r1.4).",
      "",
      "## 2. Side A",
      "",
      "Side A line (r1.4).",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
      "## 4. Side B",
      "",
      "Side B line (r1.5).",
      "",
    ].join("\n");

    const validCheck = await runThreeWayDoc({
      base,
      target,
      spec,
      resolved: validResolved,
    });
    assert.equal(validCheck.docRes.ok, true);

    const baseSubRes = await runThreeWayDoc({
      base,
      target,
      spec,
      resolved: validResolved.replace("Base mentions (r1.4).", "Base mentions (r1.5)."),
    });
    assert.equal(baseSubRes.docRes.ok, false);
    if (!baseSubRes.docRes.ok) assert.equal(baseSubRes.docRes.reason, "unexplained-clean-region");

    const sideASubRes = await runThreeWayDoc({
      base,
      target,
      spec,
      resolved: validResolved.replace("Side A line (r1.4).", "Side A line (r1.5)."),
    });
    assert.equal(sideASubRes.docRes.ok, false);
    if (!sideASubRes.docRes.ok) assert.equal(sideASubRes.docRes.reason, "unexplained-clean-region");

    const noteInBodyRes = await runThreeWayDoc({
      base,
      target,
      spec,
      resolved: validResolved.replace("Side B line (r1.5).", "Side B line (r1.5); сведено с r1.4."),
    });
    assert.equal(noteInBodyRes.docRes.ok, false);
    if (!noteInBodyRes.docRes.ok) assert.equal(noteInBodyRes.docRes.reason, "unexplained-clean-region");

    // Ambiguous revision: hunk (accepted by both Candidate B and Candidate C) -> renumbering NOT established -> r1.5 in section rejected
    const ambBase = [
      "---",
      "title: Sample",
      "revision: 1.3",
      "---",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
    ].join("\n");
    const ambTarget = [
      "---",
      "title: Sample",
      "revision: 1.4 (DEMO-1)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 2. Side A",
      "",
      "Side A.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
    ].join("\n");
    const ambSpec = [
      "---",
      "title: Sample",
      "revision: 1.4 (DEMO-2)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
      "## 4. Side B (r1.4)",
      "",
      "Side B (r1.4).",
      "",
    ].join("\n");
    const ambResolved = [
      "---",
      "title: Sample",
      "revision: 1.5 (DEMO-2; DEMO-1)",
      "---",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 2. Side A",
      "",
      "Side A.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
      "## 4. Side B (r1.5)",
      "",
      "Side B (r1.5).",
      "",
    ].join("\n");
    const ambRes = await runThreeWayDoc({
      base: ambBase,
      target: ambTarget,
      spec: ambSpec,
      resolved: ambResolved,
    });
    assert.equal(ambRes.docRes.ok, false);
    if (!ambRes.docRes.ok) assert.equal(ambRes.docRes.reason, "unexplained-clean-region");

    // Conflicting renumberings in zone (a) (spec -> 1.5) and zone (b) (target -> 1.5) -> renumbering NOT established -> r1.5 in body rejected
    const confBase = [
      "---",
      "title: Sample",
      "revision: 1.3 (r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.3 (r1.3 / DEMO-0)",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
    ].join("\n");
    const confTarget = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 2. Side A",
      "",
      "Side A.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
    ].join("\n");
    const confSpec = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "> Ревизия 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
      "## 4. Side B",
      "",
      "Side B (r1.4).",
      "",
    ].join("\n");
    const confResolved = [
      "---",
      "title: Sample",
      // zone (a) renumbers spec (DEMO-2 -> 1.5)
      "revision: 1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      // zone (b) renumbers target (DEMO-1 -> 1.5)
      "> Ревизия 1.5 (r1.5 / DEMO-1; предыдущая — r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "",
      "## 1. Base",
      "",
      "Base.",
      "",
      "## 2. Side A",
      "",
      "Side A.",
      "",
      "## 3. Tail",
      "",
      "Tail.",
      "",
      "## 4. Side B",
      "",
      "Side B (r1.5).",
      "",
    ].join("\n");
    const confRes = await runThreeWayDoc({
      base: confBase,
      target: confTarget,
      spec: confSpec,
      resolved: confResolved,
    });
    assert.equal(confRes.docRes.ok, false);
    if (!confRes.docRes.ok) assert.equal(confRes.docRes.reason, "unexplained-clean-region");

    // Overlapping edit to requirement line in body (baseCore.length > 0) -> unexplained-conflict-hunk
    const overlapBase = [
      "---",
      "title: Sample",
      "revision: 1.3 (r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Requirement: timeout is 10s.",
      "",
    ].join("\n");
    const overlapTarget = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Requirement: timeout is 20s.",
      "",
    ].join("\n");
    const overlapSpec = [
      "---",
      "title: Sample",
      "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Requirement: timeout is 30s.",
      "",
    ].join("\n");
    const overlapResolved = [
      "---",
      "title: Sample",
      "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
      "---",
      "",
      "## 1. Base",
      "",
      "Requirement: timeout is 25s.",
      "",
    ].join("\n");
    const overlapRes = await runThreeWayDoc({
      base: overlapBase,
      target: overlapTarget,
      spec: overlapSpec,
      resolved: overlapResolved,
    });
    assert.equal(overlapRes.docRes.ok, false);
    if (!overlapRes.docRes.ok) assert.equal(overlapRes.docRes.reason, "unexplained-conflict-hunk");
  }
});

test("PLUG-555 регрессия ревью: зона (б) не саморазрешает чужую пометку 'сведено с r99.9' (без номеров и с номерами) и допускает валидную пометку в чистом сегменте без ведущего номера", async () => {
  // Blocker 1a: preamble-status without revision numbers must reject foreign note 'сведено с r99.9'
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Текущее состояние: черновик (база)",
      specLine: "Текущее состояние: черновик (база; правка A)",
      targetLine: "Текущее состояние: черновик (база; правка B)",
      resolvedLine: "Текущее состояние: черновик (база; правка A; правка B; сведено с r99.9)",
      zone: "preamble-status",
    }),
    false,
  );
  // Static note without rev number is still allowed in zone (b) without numbers
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Текущее состояние: черновик (база)",
      specLine: "Текущее состояние: черновик (база; правка A)",
      targetLine: "Текущее состояние: черновик (база; правка B)",
      resolvedLine:
        "Текущее состояние: черновик (база; правка A; правка B; проверено после сведения)",
      zone: "preamble-status",
    }),
    true,
  );

  // Blocker 1b: preamble-status with revision numbers must reject foreign note 'сведено с r99.9'
  // both when placed before the existing leading revision (where extractLeadingRevision picks r99.9 first)
  // and when placed after it
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Текущее состояние: действует (r1.3)",
      specLine: "Текущее состояние: действует (r1.3; правка A)",
      targetLine: "Текущее состояние: действует (r1.3; правка B)",
      resolvedLine: "Текущее состояние: действует (сведено с r99.9; r1.3; правка A; правка B)",
      zone: "preamble-status",
    }),
    false,
  );
  // Valid note referencing existing r1.3 in the same position is accepted
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "Текущее состояние: действует (r1.3)",
      specLine: "Текущее состояние: действует (r1.3; правка A)",
      targetLine: "Текущее состояние: действует (r1.3; правка B)",
      resolvedLine: "Текущее состояние: действует (сведено с r1.3; r1.3; правка A; правка B)",
      zone: "preamble-status",
    }),
    true,
  );
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: "> Ревизия 1.3 (база)",
      specLine: "> Ревизия 1.4 (база; правка A)",
      targetLine: "> Ревизия 1.4 (база; правка B)",
      resolvedLine: "> Ревизия 1.5 (база; правка A; правка B; сведено с r99.9)",
      zone: "preamble-status",
    }),
    false,
  );

  // Remark 3: clean-segment zone (b) preamble line without leading revision number accepts
  // allowed merge note from renumbering.revSet (even though extractLeadingRevision matches r1.4 inside the note),
  // and still rejects foreign rev number r99.9.
  const base = [
    "---",
    "title: Sample",
    "revision: 1.3 (r1.3 / DEMO-0)",
    "---",
    "",
    "Текущее состояние: действует",
    "",
    "## 1. Base",
    "",
    "Base text.",
    "",
    "## 3. Tail",
    "",
    "Tail.",
    "",
  ].join("\n");
  const target = [
    "---",
    "title: Sample",
    "revision: 1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
    "---",
    "",
    "Текущее состояние: действует",
    "",
    "## 1. Base",
    "",
    "Base text.",
    "",
    "## 2. Side A",
    "",
    "Side A.",
    "",
    "## 3. Tail",
    "",
    "Tail.",
    "",
  ].join("\n");
  const spec = [
    "---",
    "title: Sample",
    "revision: 1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)",
    "---",
    "",
    "Текущее состояние: действует",
    "",
    "## 1. Base",
    "",
    "Base text.",
    "",
    "## 3. Tail",
    "",
    "Tail.",
    "",
    "## 4. Side B",
    "",
    "Side B (r1.4).",
    "",
  ].join("\n");

  const resolvedWithValidNote = [
    "---",
    "title: Sample",
    "revision: 1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
    "---",
    "",
    "Текущее состояние: действует; сведено с r1.4",
    "",
    "## 1. Base",
    "",
    "Base text.",
    "",
    "## 2. Side A",
    "",
    "Side A.",
    "",
    "## 3. Tail",
    "",
    "Tail.",
    "",
    "## 4. Side B",
    "",
    "Side B (r1.5).",
    "",
  ].join("\n");

  const runDocCheck = async (resolved: string) => {
    const cmd = createCmd();
    const docPath = "docs/specs/sample-feature.md";
    const repo = initGitRepo("plug555-rev-clean-b-");
    writeRel(repo, docPath, base);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "task"]);
    writeRel(repo, docPath, spec);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "spec"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(repo, docPath, target);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "target"]);
    const remoteBaseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "task"]);
    try {
      git(repo, ["merge", "--no-ff", "main", "-m", "merge"]);
    } catch {
      // Expected conflict in revision: header
    }
    writeRel(repo, docPath, resolved);
    git(repo, ["add", docPath]);
    git(repo, ["commit", "-m", "resolved"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    return verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath,
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha,
      allPeerPaths: [docPath],
    });
  };

  const okRes = await runDocCheck(resolvedWithValidNote);
  assert.equal(okRes.ok, true);

  const badRes = await runDocCheck(
    resolvedWithValidNote.replace(
      "Текущее состояние: действует; сведено с r1.4",
      "Текущее состояние: действует; сведено с r99.9",
    ),
  );
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.reason, "unexplained-clean-region");
});

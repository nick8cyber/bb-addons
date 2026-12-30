/**
 * PLUG-563 (orchestrator r34.70 §44.1 п.7, §44.6 п.7; release r11.34 §2 п.3a, тест-план п.20; дополнение ADR-0065):
 * Режим «спека уже в цели» (`B === contract.specSha`) на обеих точках входа:
 * - гейт до кода (`verifySpecBeforeCodeGate`)
 * - docs-gate выкладки (`verifyReleaseDocumentsGate`)
 * Synthetic fixtures only (DEMO-1/DEMO-2, docs/specs/sample-feature.md, docs/specs/other-feature.md, docs/adr/0001-sample.md, src/app.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  markdownSectionBody,
  verifyReleaseDocumentAtPublishedSha,
  verifyReleaseDocumentsGate,
  verifySpecBeforeCodeGate,
  type ThreeWayRemoteCache,
} from "../src/spec-gate.js";

const DOC_PATH = "docs/specs/sample-feature.md";
const OTHER_DOC_PATH = "docs/specs/other-feature.md";
const ADR_PATH = "docs/adr/0001-sample.md";

const hdr = (rev: string, upd: string, extra = "") =>
  `---\ntitle: Sample Feature\nstatus: approved\n${extra}updated: ${upd}\nrevision: ${rev}\n---\n\n# Sample Feature\n\n`;

const S1 = "## 1. Intro\n\nLine 1a.\nLine 1b.\n\n";
const S2 = "## 2 Ревизия 1.2 (r1.2 / DEMO-0)\n\nRule 2a.\nRule 2b.\n\n";
const S3 = "## 3. Ревизия 1.3 (r1.3 / DEMO-0)\n\nRule 3a.\nRule 3b.\n";
const S4 = "\n## 4. Ревизия 1.4 (r1.4 / DEMO-1)\n\nTask rule 4a.\nTask rule 4b.\nTask rule 4c.\n";
const S5 = "\n## 5. Ревизия 1.5 (r1.5 / DEMO-2)\n\nOther rule 5a.\n";
const S35 = "\n## 3a. Ревизия 1.5 (r1.5 / DEMO-2)\n\nOther rule 3a.\n";

const R0_TEXT = hdr("1.3 (r1.3 / DEMO-0)", "2026-12-01") + S1 + S2 + S3;
const H4 = hdr("1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)", "2026-12-02");
const H5 = hdr(
  "1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
  "2026-12-03",
);
const SPEC_TEXT = H4 + S1 + S2 + S3 + S4;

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

function initRepo(prefix = "plug563-"): string {
  const dir = makeTempDir(prefix);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Demo Dev"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  return dir;
}

// PLUG-576 §44.6 п.8 (о): режим «запись из миграции». Договор пишется до миграции
// task_spec_accepted_ranges, запись диапазона создаёт сама миграция; случаи п.7 (а)–(м)
// должны дать прежние исходы. Включается из tests/spec-gate-plug576.test.ts.
const RANGES_VIA_MIGRATION = process.env.PLUG576_RANGES_VIA_MIGRATION === "1";
const RANGES_MIG_IDX = MIGRATIONS.findIndex((m) =>
  m.includes("CREATE TABLE IF NOT EXISTS task_spec_accepted_ranges"),
);
const pendingRangesMigration = new WeakMap<DelegationStore, { db: InstanceType<typeof Database>; run: () => void }>();
let migratedRangeRecords = 0;

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  if (!RANGES_VIA_MIGRATION) {
    for (const m of MIGRATIONS) db.exec(m);
    return new DelegationStore(db);
  }
  assert.ok(RANGES_MIG_IDX > 0, "migration for task_spec_accepted_ranges must exist");
  for (const m of MIGRATIONS.slice(0, RANGES_MIG_IDX)) db.exec(m);
  const store = new DelegationStore(db);
  pendingRangesMigration.set(store, {
    db,
    run: () => {
      for (const m of MIGRATIONS.slice(RANGES_MIG_IDX)) db.exec(m);
    },
  });
  return store;
}

function seedContract(
  store: DelegationStore,
  opts: {
    taskKey?: string;
    specPath?: string;
    adrPath?: string | null;
    specSha: string;
    kind?: "behavior_change" | "bugfix";
    specSection?: string | null;
    preparedBaseSha?: string | null;
  },
): void {
  const taskKey = opts.taskKey ?? "DEMO-1";
  const pendingMig = pendingRangesMigration.get(store);
  if (pendingMig) {
    // Pre-project_source schema (before PLUG-601 migration): insert the row without project_source.
    const ts = Date.now();
    pendingMig.db
      .prepare(
        `INSERT INTO task_queue (
          task_key, project_id, coordinator_thread_id, route, level,
          node, status, confirmation_mode, entered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'start', 'queued', 'auto', ?, ?, ?)`,
      )
      .run(
        taskKey,
        "proj-demo",
        "coord-demo",
        opts.kind === "bugfix" ? "fix" : "feature",
        "medium",
        ts,
        ts,
        ts,
      );
  } else {
    store.insertTask({
      taskKey,
      projectId: "proj-demo",
      coordinatorThreadId: "coord-demo",
      route: opts.kind === "bugfix" ? "fix" : "feature",
      level: "medium",
      confirmationMode: "auto",
    });
  }
  store.saveSpecContract({
    taskKey,
    projectId: "proj-demo",
    kind: opts.kind ?? "behavior_change",
    specPath: opts.specPath ?? DOC_PATH,
    adrPath: opts.adrPath ?? null,
    specSha: opts.specSha,
    specSection: opts.specSection ?? null,
    approvalId: `appr:proj-demo:${taskKey}:${opts.specSha}:1`,
    preparedBaseSha: opts.preparedBaseSha ?? null,
  });
  if (pendingMig) {
    pendingRangesMigration.delete(store);
    pendingMig.run();
    const ranges = store.listSpecAcceptedRanges(taskKey);
    const prepared = (opts.preparedBaseSha ?? "").trim();
    if ((opts.kind ?? "behavior_change") === "behavior_change" && prepared && opts.specSha.trim()) {
      assert.equal(ranges.length, 1, "migration must create exactly one accepted range");
      assert.equal(ranges[0]!.seq, 1);
      assert.equal(ranges[0]!.base_sha, opts.preparedBaseSha);
      assert.equal(ranges[0]!.spec_sha, opts.specSha);
      assert.equal(ranges[0]!.window_outcome, null);
      migratedRangeRecords += 1;
    } else {
      assert.equal(ranges.length, 0, "migration must not create a range");
    }
  }
}

async function captureSpecGateErr(p: Promise<unknown>): Promise<OrchestratorError> {
  try {
    await p;
    assert.fail("Expected spec gate to reject with OrchestratorError");
  } catch (err) {
    assert.ok(err instanceof OrchestratorError, `Expected OrchestratorError, got ${String(err)}`);
    assert.equal(err.code, "spec-gate-violation");
    return err;
  }
}

function recordingCmd(base: CmdRunner): { cmd: CmdRunner; calls: string[][] } {
  const calls: string[][] = [];
  const cmd: CmdRunner = {
    async run(bin, args, opts) {
      calls.push([bin, ...args]);
      return base.run(bin, args, opts);
    },
  };
  return { cmd, calls };
}

interface SpecInTargetFixture {
  repo: string;
  r0Sha: string;
  specSha: string;
  targetSha: string;
  gateSha: string;
  releaseSha: string;
}

/**
 * Builds a temp git repo where:
 * - r0Sha: baseline on main
 * - specSha: accepted spec of DEMO-1, merged (ff) into main
 * - targetSha: foreign commit DEMO-2 on main (also refs/remotes/origin/main)
 * - gateSha: task branch with target merged (+ optional pubOverride doc edit)
 * - releaseSha: gateSha + code commit src/app.ts
 */
function buildSpecInTargetRepo(opts: {
  prefix?: string;
  r0Files: Record<string, string>;
  specFiles: Record<string, string | null>;
  targetFiles: Record<string, string | null>;
  pubOverrideFiles?: Record<string, string | null>;
}): SpecInTargetFixture {
  const repo = initRepo(opts.prefix ?? "plug563-");
  writeRel(repo, "README.txt", "demo\n");
  for (const [p, content] of Object.entries(opts.r0Files)) {
    writeRel(repo, p, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "r0 baseline"]);
  const r0Sha = git(repo, ["rev-parse", "HEAD"]);

  for (const [p, content] of Object.entries(opts.specFiles)) {
    if (content === null) removeRel(repo, p);
    else writeRel(repo, p, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--allow-empty", "-m", "spec DEMO-1"]);
  const specSha = git(repo, ["rev-parse", "HEAD"]);

  // Spec already in main; foreign commit lands on main
  for (const [p, content] of Object.entries(opts.targetFiles)) {
    if (content === null) removeRel(repo, p);
    else writeRel(repo, p, content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--allow-empty", "-m", "foreign DEMO-2"]);
  const targetSha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/remotes/origin/main", targetSha]);

  // Entry 1: gate before code — task branch at targetSha (+ optional override)
  git(repo, ["checkout", "-b", "task", targetSha]);
  if (opts.pubOverrideFiles) {
    for (const [p, content] of Object.entries(opts.pubOverrideFiles)) {
      if (content === null) removeRel(repo, p);
      else writeRel(repo, p, content);
    }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "--allow-empty", "-m", "task doc override"]);
  }
  const gateSha = git(repo, ["rev-parse", "HEAD"]);

  // Entry 2: docs-gate — gateSha + code commit
  writeRel(repo, "src/app.ts", "export const ok = true;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "feat: implement DEMO-1"]);
  const releaseSha = git(repo, ["rev-parse", "HEAD"]);

  return { repo, r0Sha, specSha, targetSha, gateSha, releaseSha };
}

async function runBothEntryPoints(opts: {
  fx: SpecInTargetFixture;
  cmd: CmdRunner;
  kind?: "behavior_change" | "bugfix";
  specPath?: string;
  adrPath?: string | null;
  specSection?: string | null;
  preparedBaseSha?: string | null;
  inputPreparedBaseSha?: string;
  readOnly?: boolean;
  gateLog?: string[];
  docsLog?: string[];
}): Promise<{ gateErr: OrchestratorError | null; docsErr: OrchestratorError | null }> {
  const store = makeStore();
  seedContract(store, {
    taskKey: "DEMO-1",
    kind: opts.kind ?? "behavior_change",
    specPath: opts.specPath ?? DOC_PATH,
    adrPath: opts.adrPath ?? null,
    specSha: opts.fx.specSha,
    specSection: opts.specSection ?? null,
    preparedBaseSha:
      opts.preparedBaseSha === undefined ? opts.fx.r0Sha : opts.preparedBaseSha,
  });

  let gateErr: OrchestratorError | null = null;
  try {
    await verifySpecBeforeCodeGate({
      taskKey: "DEMO-1",
      role: "executor",
      level: "medium",
      store,
      cmd: opts.cmd,
      repoRoot: opts.fx.repo,
      baseSha: opts.fx.gateSha,
      preparedBaseSha: opts.inputPreparedBaseSha,
      workGraphMode: "strict",
      approvalMode: "auto",
      readOnly: opts.readOnly,
      log: opts.gateLog ? { info: (m) => opts.gateLog!.push(m) } : undefined,
    });
  } catch (err) {
    assert.ok(err instanceof OrchestratorError, `Unexpected gate error: ${String(err)}`);
    assert.equal(err.code, "spec-gate-violation");
    gateErr = err;
  }

  let docsErr: OrchestratorError | null = null;
  try {
    await verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store,
      cmd: opts.cmd,
      repoRoot: opts.fx.repo,
      publishedSha: opts.fx.releaseSha,
      remoteBaseSha: opts.fx.targetSha,
      workGraphMode: "strict",
      approvalMode: "auto",
      log: opts.docsLog ? { info: (m) => opts.docsLog!.push(m) } : undefined,
    });
  } catch (err) {
    assert.ok(err instanceof OrchestratorError, `Unexpected docs-gate error: ${String(err)}`);
    assert.equal(err.code, "spec-gate-violation");
    docsErr = err;
  }

  return { gateErr, docsErr };
}

test("PLUG-563 §44.1 п.7.5: markdownSectionBody извлекает тело раздела, игнорирует подзаголовки 2.1 и код-блоки", () => {
  const md = [
    "# Title",
    "",
    "```markdown",
    "## 2. Fake inside fence",
    "Fake body.",
    "```",
    "",
    "~~~md",
    "## 2. Fake inside tilde",
    "~~~",
    "",
    "### 2.1 Subsection before",
    "Sub before.",
    "",
    "## 2. Real Section",
    "",
    "Line A.",
    "```",
    "## 3. Heading inside fence does not end section 2",
    "```",
    "### 2.2 Child heading stays inside section 2",
    "Child line.",
    "",
    "## 3. Next Top Section",
    "Line B.",
    "",
  ].join("\n");

  const body2 = markdownSectionBody(md, "§2");
  assert.equal(
    body2,
    [
      "## 2. Real Section",
      "",
      "Line A.",
      "```",
      "## 3. Heading inside fence does not end section 2",
      "```",
      "### 2.2 Child heading stays inside section 2",
      "Child line.",
      "",
    ].join("\n"),
  );
  assert.equal(markdownSectionBody(md, "2"), body2);
  assert.equal(markdownSectionBody(md, "§2.1"), "### 2.1 Subsection before\nSub before.\n");
  assert.equal(markdownSectionBody(md, "§99"), null);
  assert.equal(markdownSectionBody(md, ""), null);
});

test("PLUG-563 §44.6 п.7 (а, м): чужая правка, вставка внутрь и удаление строки нашего блока → accepted-block-missing в координатах specSha на обеих точках входа", async () => {
  const baseCmd = createCmd();
  const variants: Array<{ label: string; target: string }> = [
    {
      label: "rewrote line of our block",
      target: H5 + S1 + S2 + S3 + S4.replace("Task rule 4b.", "Task rule 4b CHANGED."),
    },
    {
      label: "inserted line inside our block",
      target: H5 + S1 + S2 + S3 + S4.replace("Task rule 4b.\n", "Task rule 4b.\nInjected foreign line.\n"),
    },
    {
      label: "deleted line of our block",
      target: H5 + S1 + S2 + S3 + S4.replace("Task rule 4b.\n", ""),
    },
  ];

  // Expected 1-based line coordinates of S4 in SPEC_TEXT:
  const specLines = SPEC_TEXT.slice(0, -1).split("\n");
  const expectedStart = specLines.indexOf("## 4. Ревизия 1.4 (r1.4 / DEMO-1)") + 1 - 1; // includes leading blank line of S4
  const expectedEnd = specLines.length;

  for (const v of variants) {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-a-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: v.target },
    });
    const rec = recordingCmd(baseCmd);
    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd: rec.cmd });

    for (const [label, err] of [
      ["gate", gateErr],
      ["docs-gate", docsErr],
    ] as const) {
      assert.ok(err, `${v.label} (${label}): expected rejection`);
      assert.match(err.message, /причина: accepted-block-missing/);
      assert.ok(
        err.message.includes(`строки ${expectedStart}–${expectedEnd}`),
        `${v.label} (${label}): expected строки ${expectedStart}–${expectedEnd}, got: ${err.message}`,
      );
      assert.ok(err.message.includes("Ревизия 1.4 (r1.4 / DEMO-1)"), `${v.label} (${label}): missing sample line`);
      assert.ok(err.message.includes("Task rule 4a."), `${v.label} (${label}): missing second non-empty sample line`);
      assert.ok(err.message.includes("Task rule 4b."), `${v.label} (${label}): missing third non-empty sample line`);
      assert.ok(!err.message.includes("Task rule 4c."), `${v.label} (${label}): should cap at 3 non-empty lines`);
    }

    // §44.6 п.7 (к): git merge-file must never be invoked in spec-in-target mode
    assert.equal(
      rec.calls.some((c) => c[0] === "git" && c[1] === "merge-file"),
      false,
      `${v.label}: git merge-file must not be called`,
    );
  }
});

test("PLUG-563 §44.6 п.7 (б): чужой раздел сразу после (со сдвигом шапки и без) и сразу перед нашим → проходит accepted-diff-intact на обеих точках входа без merge-file", async () => {
  const baseCmd = createCmd();
  const variants: Array<{ label: string; target: string }> = [
    { label: "appended right after + rev/updated bump", target: H5 + S1 + S2 + S3 + S4 + S5 },
    { label: "appended right after without header bump", target: SPEC_TEXT + S5 },
    { label: "inserted right before ours", target: H5 + S1 + S2 + S3 + S35 + S4 },
  ];

  for (const v of variants) {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-b-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: v.target },
    });
    const rec = recordingCmd(baseCmd);
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd: rec.cmd,
      gateLog,
      docsLog,
    });
    assert.equal(gateErr, null, `${v.label} gate should pass: ${gateErr?.message}`);
    assert.equal(docsErr, null, `${v.label} docs-gate should pass: ${docsErr?.message}`);
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.equal(
      rec.calls.some((c) => c[0] === "git" && c[1] === "merge-file"),
      false,
      `${v.label}: git merge-file must not be called`,
    );
  }
});

test("PLUG-563 §44.6 п.7 (в): чужой правит другой раздел, сдвигает revision:/updated: и добавляет date: → проходит на обеих точках входа", async () => {
  const baseCmd = createCmd();
  const variants = [
    {
      label: "other section + revision/updated bump",
      target: H5 + S1 + S2.replace("Rule 2b.", "Rule 2b edited.") + S3 + S4,
    },
    {
      label: "other section + revision/updated + date added",
      target:
        H5.replace("updated:", "date: 2026-12-03\nupdated:") +
        S1 +
        S2.replace("Rule 2b.", "Rule 2b edited.") +
        S3 +
        S4,
    },
  ];

  for (const v of variants) {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-v-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: v.target },
    });
    const rec = recordingCmd(baseCmd);
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd: rec.cmd,
      gateLog,
      docsLog,
    });
    assert.equal(gateErr, null, `${v.label} gate should pass: ${gateErr?.message}`);
    assert.equal(docsErr, null, `${v.label} docs-gate should pass: ${docsErr?.message}`);
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.equal(rec.calls.some((c) => c[0] === "git" && c[1] === "merge-file"), false);
  }
});

test("PLUG-563 §44.6 п.7 (г): удалённая строка возвращена рядом → accepted-deletion-restored; замена обратно → accepted-block-missing; дубликат остался → проходит", async () => {
  const cmd = createCmd();
  const specReplaced = H4 + S1.replace("Line 1b.", "Line 1b NEW.") + S2 + S3 + S4;

  // 1. Foreign restored deleted line nearby
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-g1-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: specReplaced },
      targetFiles: {
        [DOC_PATH]: H5 + S1.replace("Line 1b.", "Line 1b NEW.\nLine 1b.") + S2 + S3 + S4,
      },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: accepted-deletion-restored/);
    assert.match(docsErr.message, /причина: accepted-deletion-restored/);
    assert.ok(gateErr.message.includes("Line 1b."));
    assert.ok(docsErr.message.includes("Line 1b."));
  }

  // 2. Foreign replaced our new line back to the old line -> accepted-block-missing (added checked first)
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-g2-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: specReplaced },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: accepted-block-missing/);
    assert.match(docsErr.message, /причина: accepted-block-missing/);
  }

  // 3. Deleted piece existed twice in r0, one copy remains -> passes
  {
    const r0Dup = hdr("1.3 (r1.3 / DEMO-0)", "2026-12-01") + S1 + S2 + S3 + "\nLine 1b.\n";
    const specDup = H4 + S1.replace("Line 1b.\n", "") + S2 + S3 + "\nLine 1b.\n" + S4;
    const targetDup = H5 + S1.replace("Line 1b.\n", "") + S2 + S3 + "\nLine 1b.\n" + S4 + S5;
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-g3-",
      r0Files: { [DOC_PATH]: r0Dup },
      specFiles: { [DOC_PATH]: specDup },
      targetFiles: { [DOC_PATH]: targetDup },
    });
    const rec = recordingCmd(cmd);
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd: rec.cmd,
      gateLog,
      docsLog,
    });
    assert.equal(gateErr, null, gateErr?.message);
    assert.equal(docsErr, null, docsErr?.message);
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.equal(rec.calls.some((c) => c[0] === "git" && c[1] === "merge-file"), false);
  }
});

test("PLUG-563 §44.6 п.7 (д): файл создан задачей — чужой дописал раздел в конец → проходит; чужой сменил title: → accepted-block-missing", async () => {
  const baseCmd = createCmd();

  // 1. Created by task, foreign appended at end -> PASS
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-d1-",
      r0Files: {},
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 },
    });
    const rec = recordingCmd(baseCmd);
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd: rec.cmd,
      gateLog,
      docsLog,
    });
    assert.equal(gateErr, null, gateErr?.message);
    assert.equal(docsErr, null, docsErr?.message);
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
    ]);
    assert.equal(rec.calls.some((c) => c[0] === "git" && c[1] === "merge-file"), false);
  }

  // 2. Created by task, foreign rewrote title: -> REJECT accepted-block-missing
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-d2-",
      r0Files: {},
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: {
        [DOC_PATH]: H5.replace("title: Sample Feature", "title: Changed Title") + S1 + S2 + S3 + S4 + S5,
      },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd: baseCmd });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: accepted-block-missing/);
    assert.match(docsErr.message, /причина: accepted-block-missing/);
  }
});

test("PLUG-563 §44.6 п.7 (е): наши блоки переставлены целью местами → accepted-block-missing на обеих точках входа", async () => {
  const cmd = createCmd();
  const topBlock = "## 0. Task Top\n\nTop rule.\n\n";
  const fx = buildSpecInTargetRepo({
    prefix: "plug563-e-",
    r0Files: { [DOC_PATH]: R0_TEXT },
    specFiles: { [DOC_PATH]: H4 + topBlock + S1 + S2 + S3 + S4 },
    targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + "\n" + topBlock },
  });
  const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd });
  assert.ok(gateErr && docsErr);
  assert.match(gateErr.message, /причина: accepted-block-missing/);
  assert.match(docsErr.message, /причина: accepted-block-missing/);
});

test("PLUG-563 §44.6 п.7 (ж): target-mismatch, удаление нашего файла (одного и при двух путях) → modify-delete-conflict; удаление чужого файла → target-deleted-foreign", async () => {
  const cmd = createCmd();

  // 1. Checked commit differs from target -> target-mismatch
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-zh1-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 },
      pubOverrideFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 + "\nTask extra tail.\n" },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: target-mismatch/);
    assert.match(docsErr.message, /причина: target-mismatch/);
  }

  // 2. Target deleted single spec file -> modify-delete-conflict
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-zh2-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: null },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: modify-delete-conflict/);
    assert.match(docsErr.message, /причина: modify-delete-conflict/);
  }

  // 3. Two specPath files: target deleted OUR file (modified in r0..specSha) -> modify-delete-conflict
  {
    const otherText = "# Other Feature\n\nUnrelated.\n";
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-zh3-",
      r0Files: { [DOC_PATH]: R0_TEXT, [OTHER_DOC_PATH]: otherText },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: null },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      specPath: `${DOC_PATH}, ${OTHER_DOC_PATH}`,
    });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: modify-delete-conflict/);
    assert.match(docsErr.message, /причина: modify-delete-conflict/);
  }

  // 4. Two specPath files: target deleted FOREIGN file (untouched in r0..specSha) -> target-deleted-foreign PASS
  {
    const otherText = "# Other Feature\n\nUnrelated.\n";
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-zh4-",
      r0Files: { [DOC_PATH]: R0_TEXT, [OTHER_DOC_PATH]: otherText },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [OTHER_DOC_PATH]: null },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      specPath: `${DOC_PATH}, ${OTHER_DOC_PATH}`,
    });
    assert.equal(gateErr, null, gateErr?.message);
    assert.equal(docsErr, null, docsErr?.message);
    const directRes = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: fx.repo,
      docPath: OTHER_DOC_PATH,
      docKind: "spec",
      contractKind: "behavior_change",
      specSha: fx.specSha,
      publishedSha: fx.releaseSha,
      remoteBaseSha: fx.targetSha,
      allPeerPaths: [DOC_PATH, OTHER_DOC_PATH],
      acceptedBaseSha: fx.r0Sha,
    });
    assert.deepEqual(directRes, { ok: true, mode: "target-deleted-foreign" });
  }

  // 5. §44.1 п.7.2 step order: target-mismatch and modify-delete-conflict come BEFORE r0 check in docs-gate
  {
    const fxMismatch = buildSpecInTargetRepo({
      prefix: "plug563-zh5-mismatch-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 },
      pubOverrideFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 + "\nTask extra.\n" },
    });
    const { docsErr: docsMismatchErr } = await runBothEntryPoints({
      fx: fxMismatch,
      cmd,
      preparedBaseSha: null,
    });
    assert.ok(docsMismatchErr);
    assert.match(docsMismatchErr.message, /причина: target-mismatch/);

    const fxDeleted = buildSpecInTargetRepo({
      prefix: "plug563-zh5-del-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: null },
      pubOverrideFiles: { [DOC_PATH]: SPEC_TEXT + "\nTask kept file.\n" },
    });
    const { docsErr: docsDelErr } = await runBothEntryPoints({
      fx: fxDeleted,
      cmd,
      preparedBaseSha: null,
    });
    assert.ok(docsDelErr);
    assert.match(docsDelErr.message, /причина: modify-delete-conflict/);
  }
});

test("PLUG-563 §44.6 п.7 (з): непригодная r0 → гейт строгий (прежний текст без диагностики), docs-gate → accepted-base-unknown; без правки файла → fast-path", async () => {
  const cmd = createCmd();
  const fx = buildSpecInTargetRepo({
    prefix: "plug563-z-",
    r0Files: { [DOC_PATH]: R0_TEXT },
    specFiles: { [DOC_PATH]: SPEC_TEXT },
    targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 },
  });

  const badR0Cases: Array<{ label: string; r0: string | null; code: string }> = [
    { label: "empty/null", r0: null, code: "no-base" },
    { label: "bad commit", r0: "0000000000000000000000000000000000000000", code: "bad-commit" },
    { label: "not ancestor", r0: fx.targetSha, code: "not-ancestor" },
    { label: "empty diff (r0 === specSha)", r0: fx.specSha, code: "empty-diff" },
  ];

  for (const c of badR0Cases) {
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      preparedBaseSha: c.r0,
      gateLog,
      docsLog,
    });
    assert.ok(gateErr, `${c.label}: gate must reject`);
    assert.ok(docsErr, `${c.label}: docs-gate must reject`);

    // Gate before code: old strict text WITHOUT three-way diagnostic
    assert.ok(
      !gateErr.message.includes("причина:"),
      `${c.label}: gate strict path must not include three-way diagnostic, got: ${gateErr.message}`,
    );
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1: strict (${c.code})`,
    ]);

    // Docs-gate: old releaseSpecDriftError prefix + reason accepted-base-unknown; NO strict(...) log line
    assert.match(
      docsErr.message,
      /спецификация docs\/specs\/sample-feature\.md была изменена при сведении ветки релиза DEMO-1 без нового согласования/,
    );
    assert.match(docsErr.message, /причина: accepted-base-unknown/);
    assert.ok(docsErr.message.includes(`(${c.code})`));
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: refused accepted-base-unknown`,
    ]);
  }

  // Same unsuitable r0 WITHOUT foreign change to our file -> fast-path PASS, zero log lines
  const fxUnchanged = buildSpecInTargetRepo({
    prefix: "plug563-z-fast-",
    r0Files: { [DOC_PATH]: R0_TEXT },
    specFiles: { [DOC_PATH]: SPEC_TEXT },
    targetFiles: { "README.txt": "other foreign change\n" },
  });
  const gateLogFast: string[] = [];
  const docsLogFast: string[] = [];
  const fastRes = await runBothEntryPoints({
    fx: fxUnchanged,
    cmd,
    preparedBaseSha: null,
    gateLog: gateLogFast,
    docsLog: docsLogFast,
  });
  assert.equal(fastRes.gateErr, null, fastRes.gateErr?.message);
  assert.equal(fastRes.docsErr, null, fastRes.docsErr?.message);
  assert.deepEqual(gateLogFast, []);
  assert.deepEqual(docsLogFast, []);
});

test("PLUG-563 §44.6 п.7 (и): bugfix с specSection — правка §2 → spec-section-changed, сосед §3 → section-intact, отсутствие раздела, два файла / ADR, без specSection", async () => {
  const cmd = createCmd();

  // 1. Body of §2 changed -> spec-section-changed
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i1-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2.replace("Rule 2b.", "Rule 2b CHANGED.") + S3 + S4 },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      kind: "bugfix",
      specSection: "§2",
      preparedBaseSha: null,
    });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: spec-section-changed/);
    assert.match(docsErr.message, /причина: spec-section-changed/);
  }

  // 2. Neighbor §3 changed -> section-intact PASS (and verify log)
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i2-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3.replace("Rule 3b.", "Rule 3b edited.") + S4 },
    });
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      kind: "bugfix",
      specSection: "§2",
      preparedBaseSha: null,
      gateLog,
      docsLog,
    });
    assert.equal(gateErr, null, gateErr?.message);
    assert.equal(docsErr, null, docsErr?.message);
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: section-intact`,
    ]);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: section-intact`,
    ]);
  }

  // 3. Section deleted on checked commit -> spec-section-changed on BOTH entry points
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i3-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S3 + S4 },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      kind: "bugfix",
      specSection: "§2",
      preparedBaseSha: null,
    });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: spec-section-changed/);
    assert.match(docsErr.message, /причина: spec-section-changed/);
  }

  // 4. Section absent on contract.specSha in ALL specPath files -> spec-section-changed on every path reaching mode
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i4-",
      r0Files: { [DOC_PATH]: R0_TEXT, [ADR_PATH]: "# ADR\n\nBody.\n" },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: {
        [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5,
        [ADR_PATH]: "# ADR\n\nUpdated body.\n",
      },
    });
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      kind: "bugfix",
      specPath: DOC_PATH,
      adrPath: ADR_PATH,
      specSection: "§99",
      preparedBaseSha: null,
    });
    assert.ok(gateErr && docsErr);
    assert.match(gateErr.message, /причина: spec-section-changed/);
    assert.match(gateErr.message, /не найден в принятой редакции/);
    assert.match(docsErr.message, /причина: spec-section-changed/);
    assert.match(docsErr.message, /не найден в принятой редакции/);

    // Verify ADR path also rejects with spec-section-changed when sectionFile is []
    const cache: ThreeWayRemoteCache = { sectionFile: [] };
    const adrRes = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: fx.repo,
      docPath: ADR_PATH,
      docKind: "adr",
      contractKind: "bugfix",
      specSha: fx.specSha,
      publishedSha: fx.releaseSha,
      remoteBaseSha: fx.targetSha,
      allPeerPaths: [ADR_PATH],
      specSection: "§99",
      remoteCache: cache,
    });
    assert.equal(adrRes.ok, false);
    if (!adrRes.ok) assert.equal(adrRes.reason, "spec-section-changed");
  }

  // 5. Two spec files (§2 in first) + ADR: foreign edits neighbor §3 in first, edits second spec & ADR ->
  // section file section-intact, second spec & ADR target-only
  {
    const otherSpec = "# Other\n\n## 1. Something\n\nText.\n";
    const adrText = "# ADR-0001\n\nDecision.\n";
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i5-",
      r0Files: { [DOC_PATH]: R0_TEXT, [OTHER_DOC_PATH]: otherSpec, [ADR_PATH]: adrText },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: {
        [DOC_PATH]: H5 + S1 + S2 + S3.replace("Rule 3b.", "Rule 3b edited.") + S4,
        [OTHER_DOC_PATH]: otherSpec + "\nForeign edit.\n",
        [ADR_PATH]: adrText + "\nForeign ADR edit.\n",
      },
    });
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd,
      kind: "bugfix",
      specPath: `${DOC_PATH}, ${OTHER_DOC_PATH}`,
      adrPath: ADR_PATH,
      specSection: "§2",
      preparedBaseSha: null,
      gateLog,
      docsLog,
    });
    assert.equal(gateErr, null, gateErr?.message);
    assert.equal(docsErr, null, docsErr?.message);
    assert.deepEqual(gateLog, [
      `orchestrator: spec-in-target gate DEMO-1 ${DOC_PATH}: section-intact`,
      `orchestrator: spec-in-target gate DEMO-1 ${OTHER_DOC_PATH}: target-only`,
    ]);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: section-intact`,
      `orchestrator: spec-in-target docs-gate DEMO-1 ${OTHER_DOC_PATH}: target-only`,
      `orchestrator: spec-in-target docs-gate DEMO-1 ${ADR_PATH}: target-only`,
    ]);
  }

  // 6. Same two spec files: foreign edits §2 in first -> spec-section-changed ONLY on first; second is target-only
  {
    const otherSpec = "# Other\n\n## 1. Something\n\nText.\n";
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i6-",
      r0Files: { [DOC_PATH]: R0_TEXT, [OTHER_DOC_PATH]: otherSpec },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: {
        [DOC_PATH]: H5 + S1 + S2.replace("Rule 2b.", "Rule 2b CHANGED.") + S3 + S4,
        [OTHER_DOC_PATH]: otherSpec + "\nForeign edit.\n",
      },
    });
    const cache: ThreeWayRemoteCache = { sectionFile: [DOC_PATH] };
    const rFirst = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: fx.repo,
      docPath: DOC_PATH,
      docKind: "spec",
      contractKind: "bugfix",
      specSha: fx.specSha,
      publishedSha: fx.releaseSha,
      remoteBaseSha: fx.targetSha,
      allPeerPaths: [DOC_PATH, OTHER_DOC_PATH],
      specSection: "§2",
      remoteCache: cache,
    });
    const rSecond = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: fx.repo,
      docPath: OTHER_DOC_PATH,
      docKind: "spec",
      contractKind: "bugfix",
      specSha: fx.specSha,
      publishedSha: fx.releaseSha,
      remoteBaseSha: fx.targetSha,
      allPeerPaths: [DOC_PATH, OTHER_DOC_PATH],
      specSection: "§2",
      remoteCache: cache,
    });
    assert.equal(rFirst.ok, false);
    if (!rFirst.ok) assert.equal(rFirst.reason, "spec-section-changed");
    assert.deepEqual(rSecond, { ok: true, mode: "target-only" });
  }

  // 7. bugfix without specSection -> target-only (docs-gate and direct)
  {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-i7-",
      r0Files: { [DOC_PATH]: R0_TEXT },
      specFiles: { [DOC_PATH]: SPEC_TEXT },
      targetFiles: { [DOC_PATH]: H5 + S1 + S2.replace("Rule 2b.", "Rule 2b CHANGED.") + S3 + S4 },
    });
    const store = makeStore();
    seedContract(store, {
      taskKey: "DEMO-1",
      kind: "bugfix",
      specPath: DOC_PATH,
      specSha: fx.specSha,
      specSection: null,
    });
    const docsLog: string[] = [];
    await verifyReleaseDocumentsGate({
      taskKey: "DEMO-1",
      store,
      cmd,
      repoRoot: fx.repo,
      publishedSha: fx.releaseSha,
      remoteBaseSha: fx.targetSha,
      workGraphMode: "strict",
      log: { info: (m) => docsLog.push(m) },
    });
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: target-only`,
    ]);
  }
});

test("PLUG-563 §44.6 п.7 (л): r0 проверяется один раз на вызов гейта; input.preparedBaseSha не подменяет пустой contract.preparedBaseSha; теневой проход не пишет журнал", async () => {
  const baseCmd = createCmd();
  const adrR0 = "# ADR-0001\n\nBase ADR.\n";
  const adrSpec = "# ADR-0001\n\nBase ADR.\n\n## Addendum DEMO-1\n\nADR rule.\n";
  const adrTarget = adrSpec + "\n## Addendum DEMO-2\n\nForeign ADR rule.\n";

  const fx = buildSpecInTargetRepo({
    prefix: "plug563-l-",
    r0Files: { [DOC_PATH]: R0_TEXT, [ADR_PATH]: adrR0 },
    specFiles: { [DOC_PATH]: SPEC_TEXT, [ADR_PATH]: adrSpec },
    targetFiles: {
      [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5,
      [ADR_PATH]: adrTarget,
    },
  });

  // 1. Two modified files in contract -> r0 suitability checked ONCE per call (both gate and docs-gate)
  for (const entry of ["gate", "docs-gate"] as const) {
    const rec = recordingCmd(baseCmd);
    const logs: string[] = [];
    const store = makeStore();
    seedContract(store, {
      taskKey: "DEMO-1",
      specPath: DOC_PATH,
      adrPath: ADR_PATH,
      specSha: fx.specSha,
      preparedBaseSha: fx.r0Sha,
    });
    if (entry === "gate") {
      await verifySpecBeforeCodeGate({
        taskKey: "DEMO-1",
        role: "executor",
        level: "medium",
        store,
        cmd: rec.cmd,
        repoRoot: fx.repo,
        baseSha: fx.gateSha,
        workGraphMode: "strict",
        approvalMode: "auto",
        log: { info: (m) => logs.push(m) },
      });
    } else {
      await verifyReleaseDocumentsGate({
        taskKey: "DEMO-1",
        store,
        cmd: rec.cmd,
        repoRoot: fx.repo,
        publishedSha: fx.releaseSha,
        remoteBaseSha: fx.targetSha,
        workGraphMode: "strict",
        approvalMode: "auto",
        log: { info: (m) => logs.push(m) },
      });
    }
    const r0RevParseCalls = rec.calls.filter(
      (c) => c[0] === "git" && c[1] === "rev-parse" && c.includes(`${fx.r0Sha}^{commit}`),
    );
    const r0AncCalls = rec.calls.filter(
      (c) =>
        c[0] === "git" &&
        c[1] === "merge-base" &&
        c[2] === "--is-ancestor" &&
        c[3] === fx.r0Sha &&
        c[4] === fx.specSha,
    );
    const r0DiffQuietCalls = rec.calls.filter(
      (c) =>
        c[0] === "git" &&
        c[1] === "diff" &&
        c[2] === "--quiet" &&
        c.includes(fx.r0Sha) &&
        c.includes(fx.specSha),
    );
    assert.equal(r0RevParseCalls.length, 1, `${entry}: rev-parse for r0 must run once`);
    assert.equal(r0AncCalls.length, 1, `${entry}: merge-base --is-ancestor for r0 must run once`);
    assert.equal(r0DiffQuietCalls.length, 1, `${entry}: diff --quiet for r0 must run once`);
    assert.equal(rec.calls.some((c) => c[0] === "git" && c[1] === "merge-file"), false);
    assert.deepEqual(
      logs.slice().sort(),
      [
        `orchestrator: spec-in-target ${entry} DEMO-1 ${DOC_PATH}: accepted-diff-intact`,
        `orchestrator: spec-in-target ${entry} DEMO-1 ${ADR_PATH}: accepted-diff-intact`,
      ].sort(),
    );
  }

  // 2. input.preparedBaseSha has suitable r0 while contract.preparedBaseSha is null -> strict path!
  {
    const gateLog: string[] = [];
    const { gateErr } = await runBothEntryPoints({
      fx,
      cmd: baseCmd,
      preparedBaseSha: null,
      inputPreparedBaseSha: fx.r0Sha,
      gateLog,
    });
    assert.ok(gateErr, "gate must take strict path when contract.preparedBaseSha is null");
    assert.ok(!gateErr.message.includes("причина:"), `expected strict error, got: ${gateErr.message}`);
    assert.deepEqual(gateLog, [
      "orchestrator: spec-in-target gate DEMO-1: strict (no-base)",
    ]);
  }

  // 3. Shadow pass (readOnly: true) writes ZERO log lines (both pass and strict refusal)
  {
    const shadowPassLog: string[] = [];
    const resPass = await runBothEntryPoints({
      fx,
      cmd: baseCmd,
      preparedBaseSha: fx.r0Sha,
      readOnly: true,
      gateLog: shadowPassLog,
    });
    assert.equal(resPass.gateErr, null);
    assert.deepEqual(shadowPassLog, []);

    const shadowStrictLog: string[] = [];
    const resStrict = await runBothEntryPoints({
      fx,
      cmd: baseCmd,
      preparedBaseSha: null,
      readOnly: true,
      gateLog: shadowStrictLog,
    });
    assert.ok(resStrict.gateErr);
    assert.deepEqual(shadowStrictLog, []);
  }
});

test("PLUG-563 §44.1 п.7.3/7.5/7.7: сбой git при проверке r0, sectionFile='git-error' и отсутствие строки журнала у fast-path пути", async () => {
  const baseCmd = createCmd();
  const otherText = "# Other\n\nStatic.\n";
  const fx = buildSpecInTargetRepo({
    prefix: "plug563-edge-",
    r0Files: { [DOC_PATH]: R0_TEXT, [OTHER_DOC_PATH]: otherText },
    specFiles: { [DOC_PATH]: SPEC_TEXT },
    targetFiles: { [DOC_PATH]: H5 + S1 + S2 + S3 + S4 + S5 },
  });

  // 1. Two spec files: OTHER_DOC_PATH unchanged (fast-path), DOC_PATH changed + unsuitable r0 ->
  // docs-gate logs ONLY DOC_PATH (refused accepted-base-unknown), NOT OTHER_DOC_PATH and NOT strict(...)
  {
    const docsLog: string[] = [];
    const { docsErr } = await runBothEntryPoints({
      fx,
      cmd: baseCmd,
      specPath: `${OTHER_DOC_PATH}, ${DOC_PATH}`,
      preparedBaseSha: null,
      docsLog,
    });
    assert.ok(docsErr);
    assert.match(docsErr.message, /причина: accepted-base-unknown/);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: refused accepted-base-unknown`,
    ]);
  }

  // 2. git-error during r0 suitability check: gate -> strict (git-error), docs-gate -> refused git-error
  {
    const failingR0Cmd: CmdRunner = {
      async run(bin, args, opts) {
        if (bin === "git" && args[0] === "rev-parse" && args.includes(`${fx.r0Sha}^{commit}`)) {
          return { exitCode: 128, stdout: "", stderr: "fatal: simulated git failure" };
        }
        return baseCmd.run(bin, args, opts);
      },
    };
    const gateLog: string[] = [];
    const docsLog: string[] = [];
    const { gateErr, docsErr } = await runBothEntryPoints({
      fx,
      cmd: failingR0Cmd,
      preparedBaseSha: fx.r0Sha,
      gateLog,
      docsLog,
    });
    assert.ok(gateErr && docsErr);
    assert.ok(!gateErr.message.includes("причина:"));
    assert.deepEqual(gateLog, [
      "orchestrator: spec-in-target gate DEMO-1: strict (git-error)",
    ]);
    assert.match(docsErr.message, /причина: git-error/);
    assert.deepEqual(docsLog, [
      `orchestrator: spec-in-target docs-gate DEMO-1 ${DOC_PATH}: refused git-error`,
    ]);
  }

  // 3. bugfix with sectionFile === "git-error" -> git-error
  {
    const cache: ThreeWayRemoteCache = { sectionFile: "git-error" };
    const res = await verifyReleaseDocumentAtPublishedSha({
      cmd: baseCmd,
      cwd: fx.repo,
      docPath: DOC_PATH,
      docKind: "spec",
      contractKind: "bugfix",
      specSha: fx.specSha,
      publishedSha: fx.releaseSha,
      remoteBaseSha: fx.targetSha,
      allPeerPaths: [DOC_PATH],
      specSection: "§2",
      remoteCache: cache,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "git-error");
  }
});

test("PLUG-563 §44.1 п.7.4: настройки git (diff.interHunkContext=3 и др.) не склеивают ханки и не скрывают accepted-deletion-restored", async () => {
  const cmd = createCmd();
  const s1Base = "## 1. Intro\n\nLine 1a.\nLine 1 keep.\nLine 1b.\n\n";
  const s1Spec = "## 1. Intro\n\nLine 1 keep.\nLine 1b NEW.\n\n";
  const s1TargetRestored = "## 1. Intro\n\nLine 1 keep.\nLine 1b NEW.\n\n";
  const r0Content = hdr("1.3 (r1.3 / DEMO-0)", "2026-12-01") + s1Base + S2 + S3;
  const specContent = H4 + s1Spec + S2 + S3 + S4;
  // Foreign commit restores deleted "Line 1a." in another section
  const targetContent = H5 + s1TargetRestored + S2 + S3 + S4 + S5 + "Line 1a.\n";

  const configVariants: Array<{ label: string; configs: Array<[string, string]> }> = [
    {
      label: "diff.interHunkContext=3",
      configs: [["diff.interHunkContext", "3"]],
    },
    {
      label: "combined diff.* configs",
      configs: [
        ["diff.interHunkContext", "3"],
        ["diff.context", "5"],
        ["diff.algorithm", "histogram"],
        ["diff.indentHeuristic", "false"],
        ["color.diff", "always"],
        ["diff.colorMoved", "zebra"],
        ["diff.relative", "true"],
      ],
    },
  ];

  for (const variant of configVariants) {
    const fx = buildSpecInTargetRepo({
      prefix: "plug563-interhunk-",
      r0Files: { [DOC_PATH]: r0Content },
      specFiles: { [DOC_PATH]: specContent },
      targetFiles: { [DOC_PATH]: targetContent },
    });
    for (const [k, v] of variant.configs) {
      git(fx.repo, ["config", k, v]);
    }

    // Sanity check: without --inter-hunk-context=0, raw `git diff -U0` really fuses the two hunks into 1
    // (confirming this fixture would silently pass without the fix).
    const rawFusedDiff = git(fx.repo, [
      "diff",
      "-U0",
      "--no-color",
      fx.r0Sha,
      fx.specSha,
      "--",
      `:(literal)${DOC_PATH}`,
    ]);
    const rawS1Hunks = [...rawFusedDiff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
      .filter((m) => Number.parseInt(m[1], 10) >= 10 && Number.parseInt(m[1], 10) <= 16);
    assert.equal(
      rawS1Hunks.length,
      1,
      `${variant.label}: fixture must fuse S1 hunks under diff.interHunkContext=3 without --inter-hunk-context=0`,
    );

    const { gateErr, docsErr } = await runBothEntryPoints({ fx, cmd });
    for (const [entry, err] of [
      ["gate", gateErr],
      ["docs-gate", docsErr],
    ] as const) {
      assert.ok(err, `${variant.label} (${entry}): expected accepted-deletion-restored`);
      assert.match(err.message, /причина: accepted-deletion-restored/);
      assert.ok(err.message.includes("Line 1a."), `${variant.label} (${entry}): expected sample line`);
    }
  }
});

if (RANGES_VIA_MIGRATION) {
  // Идёт последним: проверяет, что прогон шёл с записями, созданными миграцией.
  test("PLUG-576 §44.6 п.8 (о): прогон п.7 шёл с записями диапазона из миграции", () => {
    assert.ok(migratedRangeRecords >= 10, `записей из миграции: ${migratedRangeRecords}`);
  });
}

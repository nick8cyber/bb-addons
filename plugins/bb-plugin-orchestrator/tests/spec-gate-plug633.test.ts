/**
 * PLUG-633 (договор docs/specs/acceptance/PLUG-633.md; orchestrator §44.4):
 * Поддержка парных YAML-кавычек (`"` и `'`) вокруг значения `revision:` в frontmatter
 * в `extractLeadingRevision`, `evaluateAdditiveHeaderLineMerge` и чистых сегментах зоны (а).
 * Synthetic fixtures only (DEMO-0/DEMO-1/DEMO-2, docs/specs/sample-feature.md).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd } from "../src/cmd.js";
import {
  verifyAdditiveHeaderLineMerge,
  verifyReleaseDocumentAtPublishedSha,
} from "../src/spec-gate.js";

const DOC_PATH = "docs/specs/sample-feature.md";

type Quote = '"' | "'" | "";

const QUOTE_CASES: ReadonlyArray<{ label: string; q: '"' | "'" }> = [
  { label: 'double quotes (")', q: '"' },
  { label: "single quotes (')", q: "'" },
];

const revLine = (val: string, q: Quote): string => `revision: ${q}${val}${q}`;

const specDoc = (params: {
  rev: string;
  q: '"' | "'";
  updated: string;
  preamble: string;
  body: string;
}): string =>
  [
    "---",
    "title: Sample Feature",
    "status: approved",
    `updated: ${params.updated}`,
    revLine(params.rev, params.q),
    "---",
    "",
    params.preamble,
    "",
    "# Sample Feature",
    "",
    params.body,
    "",
  ].join("\n");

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

function initRepo(prefix = "plug633-"): string {
  const dir = makeTempDir(prefix);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Demo Dev"]);
  git(dir, ["config", "user.email", "dev@example.test"]);
  return dir;
}

function mergeExpectingConflict(repo: string, ref: string): void {
  const res = spawnSync("git", ["merge", "--no-ff", "--no-commit", ref], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Demo Dev",
      GIT_AUTHOR_EMAIL: "dev@example.test",
      GIT_COMMITTER_NAME: "Demo Dev",
      GIT_COMMITTER_EMAIL: "dev@example.test",
    },
  });
  assert.equal(res.status, 1, `Expected merge conflict (exit 1), got ${res.status}: ${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /CONFLICT/);
}

const BASE_REV = "1.3 (r1.3 / DEMO-0)";
const SPEC_REV_14 = "1.4 (r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)";
const TARGET_REV_14 = "1.4 (r1.4 / DEMO-2; предыдущая — r1.3 / DEMO-0)";
const RESOLVED_REV_15 =
  "1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)";

// (а) Перенумерация для `"` и `'`
for (const { label, q } of QUOTE_CASES) {
  test(`PLUG-633 (а) renumbering accepted with ${label}`, () => {
    const ok = verifyAdditiveHeaderLineMerge({
      baseLine: revLine(BASE_REV, q),
      specLine: revLine(SPEC_REV_14, q),
      targetLine: revLine(TARGET_REV_14, q),
      resolvedLine: revLine(RESOLVED_REV_15, q),
      zone: "frontmatter-revision",
    });
    assert.equal(ok, true);
  });
}

// (б) Разные номера сторон без перенумерации и база из одного номера
for (const { label, q } of QUOTE_CASES) {
  test(`PLUG-633 (б) different side revisions and bare-number base accepted with ${label}`, () => {
    const diffRevs = verifyAdditiveHeaderLineMerge({
      baseLine: revLine(BASE_REV, q),
      specLine: revLine(SPEC_REV_14, q),
      targetLine: revLine("1.5 (r1.5 / DEMO-2; предыдущая — r1.3 / DEMO-0)", q),
      resolvedLine: revLine(
        "1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        q,
      ),
      zone: "frontmatter-revision",
    });
    assert.equal(diffRevs, true);

    const bareBase = verifyAdditiveHeaderLineMerge({
      baseLine: revLine("1.3", q),
      specLine: revLine("1.4 (r1.4 / DEMO-1)", q),
      targetLine: revLine("1.4 (r1.4 / DEMO-2)", q),
      resolvedLine: revLine("1.4 (r1.4 / DEMO-1; r1.4 / DEMO-2)", q),
      zone: "frontmatter-revision",
    });
    assert.equal(bareBase, true);
  });
}

// (в) Весь путь docs-gate на временном git-репозитории (два варианта)
for (const { label, q } of QUOTE_CASES) {
  test(`PLUG-633 (в.1) full docs-gate path with frontmatter conflict and renumbered clean segment (${label})`, async () => {
    const cmd = createCmd();
    const repo = initRepo("plug633-v1-");

    const baseBody = "## 1. Intro\n\nBase intro.\n\n## 2. Core\n\nBase core.";
    const specBody = `${baseBody}\n\n## 3. Feature One (r1.4 / DEMO-1)\n\nSpec rule.`;
    const targetBody = `${baseBody}\n\n## 4. Feature Two (r1.4 / DEMO-2)\n\nTarget rule.`;
    const mergedBody = `${baseBody}\n\n## 3. Feature One (r1.4 / DEMO-1)\n\nSpec rule.\n\n## 4. Feature Two (r1.5 / DEMO-2)\n\nTarget rule.`;

    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: BASE_REV,
        q,
        updated: "2026-12-01",
        preamble: "Краткое описание.",
        body: baseBody,
      }),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "base spec DEMO-0"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "-b", "task", baseSha]);
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: SPEC_REV_14,
        q,
        updated: "2026-12-02",
        preamble: "Краткое описание.",
        body: specBody,
      }),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "spec DEMO-1"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: TARGET_REV_14,
        q,
        updated: "2026-12-03",
        preamble: "Краткое описание.",
        body: targetBody,
      }),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "target DEMO-2"]);
    const targetSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", targetSha]);

    git(repo, ["checkout", "task"]);
    mergeExpectingConflict(repo, "main");
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: RESOLVED_REV_15,
        q,
        updated: "2026-12-03",
        preamble: "Краткое описание.",
        body: mergedBody,
      }),
    );
    git(repo, ["add", DOC_PATH]);
    git(repo, ["commit", "-m", "merge main into task"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const res = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: DOC_PATH,
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha: targetSha,
      allPeerPaths: [DOC_PATH],
    });
    assert.equal(res.ok, true, res.ok ? "" : `${res.reason}: ${res.detail}`);
  });

  test(`PLUG-633 (в.2) full docs-gate path with preamble renumbering and quoted revision in clean segment (${label})`, async () => {
    const cmd = createCmd();
    const repo = initRepo("plug633-v2-");

    const baseBody = "## 1. Intro\n\nBase intro.\n\n## 2. Core\n\nBase core.";
    const specBody = `${baseBody}\n\n## 3. Feature One (r1.4 / DEMO-1)\n\nSpec rule.`;
    const targetBody = `${baseBody}\n\n## 4. Feature Two (r1.4 / DEMO-2)\n\nTarget rule.`;
    const mergedBody = `${baseBody}\n\n## 3. Feature One (r1.4 / DEMO-1)\n\nSpec rule.\n\n## 4. Feature Two (r1.5 / DEMO-2)\n\nTarget rule.`;

    const preamblePrefix = "Краткое описание.\n\n";
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: BASE_REV,
        q,
        updated: "2026-12-01",
        preamble: `${preamblePrefix}Текущее состояние: ревизия ${BASE_REV}`,
        body: baseBody,
      }),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "base spec DEMO-0"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    // DEMO-1 leaves frontmatter `updated:` and `revision:` untouched, so target's edit lands in a clean segment.
    git(repo, ["checkout", "-b", "task", baseSha]);
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: BASE_REV,
        q,
        updated: "2026-12-01",
        preamble: `${preamblePrefix}Текущее состояние: ревизия ${SPEC_REV_14}`,
        body: specBody,
      }),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "spec DEMO-1"]);
    const specSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "main"]);
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: TARGET_REV_14,
        q,
        updated: "2026-12-03",
        preamble: `${preamblePrefix}Текущее состояние: ревизия ${TARGET_REV_14}`,
        body: targetBody,
      }),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "target DEMO-2"]);
    const targetSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", targetSha]);

    git(repo, ["checkout", "task"]);
    mergeExpectingConflict(repo, "main");
    // In the clean segment, `revision:` is updated from target's 1.4 to 1.5 with allowed merge note.
    const cleanSegmentRev15 =
      "1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.3 / DEMO-0)";
    writeRel(
      repo,
      DOC_PATH,
      specDoc({
        rev: cleanSegmentRev15,
        q,
        updated: "2026-12-03",
        preamble: `${preamblePrefix}Текущее состояние: ревизия ${RESOLVED_REV_15}`,
        body: mergedBody,
      }),
    );
    git(repo, ["add", DOC_PATH]);
    git(repo, ["commit", "-m", "merge main into task"]);
    const publishedSha = git(repo, ["rev-parse", "HEAD"]);

    const res = await verifyReleaseDocumentAtPublishedSha({
      cmd,
      cwd: repo,
      docPath: DOC_PATH,
      docKind: "spec",
      contractKind: "behavior_change",
      specSha,
      publishedSha,
      remoteBaseSha: targetSha,
      allPeerPaths: [DOC_PATH],
    });
    assert.equal(res.ok, true, res.ok ? "" : `${res.reason}: ${res.detail}`);
  });
}

// (г) Текст с экранированием: `\"` внутри `"…"` и `''` внутри `'…'`
test("PLUG-633 (г) escaped quotes inside quoted revision values accepted", () => {
  const doubleEscaped = verifyAdditiveHeaderLineMerge({
    baseLine: 'revision: "1.3 (r1.3 / DEMO-0: \\"base\\")"',
    specLine: 'revision: "1.4 (r1.4 / DEMO-1: \\"one\\"; предыдущая — r1.3 / DEMO-0: \\"base\\")"',
    targetLine: 'revision: "1.4 (r1.4 / DEMO-2: \\"two\\"; предыдущая — r1.3 / DEMO-0: \\"base\\")"',
    resolvedLine:
      'revision: "1.5 (r1.5 / DEMO-2: \\"two\\"; сведено с r1.4; предыдущая — r1.4 / DEMO-1: \\"one\\"; предыдущая — r1.3 / DEMO-0: \\"base\\")"',
    zone: "frontmatter-revision",
  });
  assert.equal(doubleEscaped, true);

  const singleEscaped = verifyAdditiveHeaderLineMerge({
    baseLine: "revision: '1.3 (r1.3 / DEMO-0: it''s base)'",
    specLine: "revision: '1.4 (r1.4 / DEMO-1: it''s one; предыдущая — r1.3 / DEMO-0: it''s base)'",
    targetLine: "revision: '1.4 (r1.4 / DEMO-2: it''s two; предыдущая — r1.3 / DEMO-0: it''s base)'",
    resolvedLine:
      "revision: '1.5 (r1.5 / DEMO-2: it''s two; сведено с r1.4; предыдущая — r1.4 / DEMO-1: it''s one; предыдущая — r1.3 / DEMO-0: it''s base)'",
    zone: "frontmatter-revision",
  });
  assert.equal(singleEscaped, true);
});

// (д) Непарная кавычка → отказ
for (const { label, q } of QUOTE_CASES) {
  const otherQ: '"' | "'" = q === '"' ? "'" : '"';

  test(`PLUG-633 (д) unpaired quotes rejected with ${label}`, () => {
    // Нет закрывающей в итоге
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: `revision: ${q}${RESOLVED_REV_15}`,
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Закрывающая другого вида
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: `revision: ${q}${RESOLVED_REV_15}${otherQ}`,
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Нет закрывающей во всех четырёх строках при неизменном номере
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: `revision: ${q}1.3 (r1.3 / DEMO-0)`,
        specLine: `revision: ${q}1.3 (r1.3 / DEMO-0; note A)`,
        targetLine: `revision: ${q}1.3 (r1.3 / DEMO-0; note B)`,
        resolvedLine: `revision: ${q}1.3 (r1.3 / DEMO-0; note A; note B)`,
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Лишняя неэкранированная кавычка внутри значения
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: revLine(`1.5 (r1.5 / DEMO-2${q}; сведено с r1.4; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)`, q),
        zone: "frontmatter-revision",
      }),
      false,
    );
  });
}

// (е) Обрамление изменено при сведении → отказ
for (const { label, q } of QUOTE_CASES) {
  const otherQ: '"' | "'" = q === '"' ? "'" : '"';

  test(`PLUG-633 (е) changed quote style during merge rejected (${label})`, () => {
    // Кавычки сняты
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: revLine(RESOLVED_REV_15, ""),
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Кавычки добавлены
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, ""),
        specLine: revLine(SPEC_REV_14, ""),
        targetLine: revLine(TARGET_REV_14, ""),
        resolvedLine: revLine(RESOLVED_REV_15, q),
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Кавычки заменены на другой вид
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: revLine(RESOLVED_REV_15, otherQ),
        zone: "frontmatter-revision",
      }),
      false,
    );
  });
}

// (ж) Посторонняя правка → отказ
for (const { label, q } of QUOTE_CASES) {
  test(`PLUG-633 (ж) extraneous edits rejected with ${label}`, () => {
    // Изменён текст базы (DEMO-0 -> DEMO-9)
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: revLine(RESOLVED_REV_15.replace("DEMO-0", "DEMO-9"), q),
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Удалена запись одной стороны
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: revLine("1.5 (r1.5 / DEMO-2; сведено с r1.4; предыдущая — r1.3 / DEMO-0)", q),
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Дописано слово не из перечня пометок
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: revLine(
          "1.5 (r1.5 / DEMO-2; сведено с r1.4; ручная правка; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
          q,
        ),
        zone: "frontmatter-revision",
      }),
      false,
    );

    // Текст стоит после закрывающей кавычки
    assert.equal(
      verifyAdditiveHeaderLineMerge({
        baseLine: revLine(BASE_REV, q),
        specLine: revLine(SPEC_REV_14, q),
        targetLine: revLine(TARGET_REV_14, q),
        resolvedLine: `${revLine(RESOLVED_REV_15, q)} # trailing`,
        zone: "frontmatter-revision",
      }),
      false,
    );
  });
}

// (з) Без кавычек — случаи (а) и (б) принимаются, как раньше
test("PLUG-633 (з) unquoted cases (а) and (б) stay accepted", () => {
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: revLine(BASE_REV, ""),
      specLine: revLine(SPEC_REV_14, ""),
      targetLine: revLine(TARGET_REV_14, ""),
      resolvedLine: revLine(RESOLVED_REV_15, ""),
      zone: "frontmatter-revision",
    }),
    true,
  );

  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: revLine(BASE_REV, ""),
      specLine: revLine(SPEC_REV_14, ""),
      targetLine: revLine("1.5 (r1.5 / DEMO-2; предыдущая — r1.3 / DEMO-0)", ""),
      resolvedLine: revLine(
        "1.5 (r1.5 / DEMO-2; предыдущая — r1.4 / DEMO-1; предыдущая — r1.3 / DEMO-0)",
        "",
      ),
      zone: "frontmatter-revision",
    }),
    true,
  );

  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: revLine("1.3", ""),
      specLine: revLine("1.4 (r1.4 / DEMO-1)", ""),
      targetLine: revLine("1.4 (r1.4 / DEMO-2)", ""),
      resolvedLine: revLine("1.4 (r1.4 / DEMO-1; r1.4 / DEMO-2)", ""),
      zone: "frontmatter-revision",
    }),
    true,
  );
});

// Проверка п. 5 контракта: одна сторона добавила кавычки, итог побайтово совпадает с ней
test("PLUG-633 contract #5 single-side quote addition still accepted by exact match", () => {
  assert.equal(
    verifyAdditiveHeaderLineMerge({
      baseLine: revLine(BASE_REV, ""),
      specLine: revLine(BASE_REV, ""),
      targetLine: revLine(BASE_REV, '"'),
      resolvedLine: revLine(BASE_REV, '"'),
      zone: "frontmatter-revision",
    }),
    true,
  );
});

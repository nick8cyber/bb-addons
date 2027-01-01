/**
 * PLUG-648, §64.7 п.3 «Результат целиком виден ревью» and the second barrier
 * of п.6 (r34.96): acceptance T58 c, d, e, g, h on a range of commits.
 */
import assert from "node:assert/strict";
import { chmodSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  hasInvisibleReviewChars,
  maskStaticReviewText,
  reviewTaskKeysPreserved,
  STATIC_REVIEW_HIDDEN_PATHS,
  STATIC_REVIEW_MAX_DIFF_BYTES,
} from "../src/public-egress.js";
import { publicReviewRangeProblem } from "../src/public-review-range.js";
import { REVIEW_MASKED_CALL, REVIEW_MASKED_NAME } from "./fixtures/leak-samples.js";
import { makeRepo, writeFiles, type Files, type Repo } from "./helpers/public-round.js";
import { makeTempDir } from "./helpers/temp.js";

const SCOPE = "public-scope-violation";

function commit(repo: Repo, files: Files, act?: () => void): string {
  writeFiles(repo.dir, files);
  for (const [file, content] of Object.entries(files)) if (content === null) repo.git("rm", "-q", "-f", "--", file);
  act?.();
  repo.git("add", "-A", "-f");
  repo.git("commit", "-q", "-m", "change");
  return repo.git("rev-parse", "HEAD");
}

const problem = (repo: Repo, base: string, head: string, projectId: string | null = null) =>
  publicReviewRangeProblem({ repoRoot: repo.dir, base, head, projectId });

/** `before` and `after` of one file: what does the review range say? */
async function change(before: string | Buffer | null, after: string | Buffer | null, file = "src/a.ts", projectId: string | null = null) {
  const repo = makeRepo({ "keep.txt": "keep\n", ...(before === null ? {} : { [file]: before }) });
  return problem(repo, repo.base, commit(repo, { [file]: after }), projectId);
}

const HIDDEN: Record<string, string> = {
  "*.lock": "sub/Cargo.LOCK",
  "*-lock.json": "package-lock.json",
  "*-lock.yaml": "sub/pnpm-lock.yaml",
  "bun.lockb": "sub/bun.lockb",
  "npm-shrinkwrap.json": "npm-shrinkwrap.json",
  "go.sum": "mod/go.sum",
  "dist/**": "packages/a/Dist/index.js",
  "node_modules/**": "sub/node_modules/x/index.js",
  ".env*": "conf/.env.example",
  "*.pem": "certs/a.pem",
  "*.key": "certs/a.KEY",
  secrets: "Secrets/readme.md",
  "id_*": "id_cards/list.ts",
  isSensitivePath: "tools/a.pem*",
};

test("T58 c: each hidden path rule refuses an addition, an edit and a removal", async () => {
  assert.deepEqual(STATIC_REVIEW_HIDDEN_PATHS.map((rule) => rule.name).sort(), Object.keys(HIDDEN).sort());
  for (const rule of STATIC_REVIEW_HIDDEN_PATHS) {
    const file = HIDDEN[rule.name]!;
    assert.ok(rule.hides(file), rule.name);
    if (rule.name === "isSensitivePath") {
      assert.deepEqual(STATIC_REVIEW_HIDDEN_PATHS.filter((other) => other.hides(file)).map((other) => other.name), [rule.name]);
    }
    for (const [before, after] of [[null, "a\n"], ["a\n", "b\n"], ["a\n", null]] as const) {
      assert.equal(await change(before, after, file), SCOPE, `${rule.name}: ${before} -> ${after}`);
    }
  }
  for (const file of ["src/locksmith.ts", "distance/a.ts", "docs/environment.md", "src/keys.ts", "src/grid_card.ts", "go.summary"]) {
    assert.equal(await change("a\n", "b\n", file), null, file);
  }
});

test("T58 c: a link, a submodule, binary and non-UTF-8 contents on either side", async () => {
  const link = (repo: Repo) => () => symlinkSync("keep.txt", path.join(repo.dir, "link"));
  const repo = makeRepo({ "keep.txt": "keep\n" });
  const linked = commit(repo, {}, link(repo));
  assert.equal(await problem(repo, repo.base, linked), SCOPE);
  assert.equal(await problem(repo, linked, commit(repo, { link: null })), SCOPE);

  const module = makeRepo({ "keep.txt": "keep\n" });
  module.git("update-index", "--add", "--cacheinfo", `160000,${module.base},sub`);
  module.git("commit", "-q", "-m", "submodule");
  assert.equal(await problem(module, module.base, module.git("rev-parse", "HEAD")), SCOPE);

  for (const bytes of [Buffer.from("a\0b\n"), Buffer.from([0x61, 0xff, 0x0a]), Buffer.concat([Buffer.alloc(9000, "a"), Buffer.from("\0\n")])]) {
    assert.equal(await change(null, bytes), SCOPE);
    assert.equal(await change(bytes, "text\n"), SCOPE);
    assert.equal(await change(bytes, null), SCOPE);
  }
  const executable = makeRepo({ "run.sh": "true\n" });
  const head = commit(executable, {}, () => chmodSync(path.join(executable.dir, "run.sh"), 0o755));
  assert.equal(await problem(executable, executable.base, head), null);
});

test("T58 c: a text hidden by an attribute does not pass the second barrier", async () => {
  const repo = makeRepo({ "src/a.ts": "a\n" });
  const head = commit(repo, { "src/a.ts": "b\n" });
  assert.equal(await problem(repo, repo.base, head), null);
  writeFileSync(path.join(repo.dir, ".git", "info", "attributes"), "*.ts -diff\n");
  assert.equal(await problem(repo, repo.base, head), "dlp-violation");
  writeFileSync(path.join(repo.dir, ".git", "info", "attributes"), "*.ts text\n");
  assert.equal(await problem(repo, repo.base, head), null, "a harmless attribute of the project is no obstacle");
});

test("T58 c: a removed text that an attribute reduces to statistics is a refusal", async () => {
  const repo = makeRepo({ "src/a.ts": "a\n", "src/b.ts": "b\n" });
  writeFileSync(path.join(repo.dir, ".git", "info", "attributes"), "src/a.ts -diff\n");
  assert.equal(await problem(repo, repo.base, commit(repo, { "src/a.ts": null })), SCOPE);
  assert.equal(await change("a\n", null), null, "an ordinary removal passes");
  repo.git("checkout", "-q", "--detach", repo.base);
  assert.equal(await problem(repo, repo.base, commit(repo, { "src/b.ts": null })), null, "another file is not concerned");
  const inTree = makeRepo({ ".gitattributes": "*.ts -diff\n", "src/a.ts": "a\n" });
  assert.equal(await problem(inTree, inTree.base, commit(inTree, { "src/a.ts": null })), SCOPE);
});

test("T58 d: exactly the limit passes, one byte more does not", async () => {
  const repo = makeRepo({ "a.txt": "a\n" });
  // `repo.git` trims the last LF of both parts and the first space of `--stat`.
  const size = (head: string) =>
    [["--stat", "--stat-width=4096"], ["-U10"]].reduce((sum, args) =>
      sum + Buffer.byteLength(repo.git("diff", "--no-renames", repo.base, head, ...args)) + 1, 1);
  const lines = `${"x".repeat(999)}\n`.repeat(900);
  const probe = size(commit(repo, { "a.txt": `${lines}y\n` }));
  const pad = STATIC_REVIEW_MAX_DIFF_BYTES - probe;
  assert.ok(pad > 0);
  const exact = commit(repo, { "a.txt": `${lines}${"y".repeat(1 + pad)}\n` });
  assert.equal(size(exact), STATIC_REVIEW_MAX_DIFF_BYTES);
  assert.equal(await problem(repo, repo.base, exact), null);
  assert.equal(await problem(repo, repo.base, commit(repo, { "a.txt": `${lines}${"y".repeat(2 + pad)}\n` })), SCOPE);
});

test("T58 e: masking that touches the change or a path is a refusal", async () => {
  const other = "const other = 1;\n";
  assert.equal(await change(other, `${other}${REVIEW_MASKED_CALL}\n`), SCOPE, "added");
  assert.equal(await change(`${other}${REVIEW_MASKED_CALL}\n`, other), SCOPE, "removed");
  assert.equal(await change(`${REVIEW_MASKED_CALL}\n${other}`, `${REVIEW_MASKED_CALL}\nconst other = 2;\n`), null, "context");
  // The match starts in the context and ends in the added call.
  assert.equal(await change(`${REVIEW_MASKED_NAME} =\n${other}`, `${REVIEW_MASKED_NAME} =\nrunAnything();\n${other}`), SCOPE, "across");
  assert.equal(await change("a\n", "b\n", "docs/DEMO-5.md"), SCOPE, "path");
  // The `@@` caption belongs to the context, too.
  const body = "  a;\n".repeat(20);
  assert.equal(await change(`function f() { ${REVIEW_MASKED_CALL} }\n${body}`, `function f() { ${REVIEW_MASKED_CALL} }\n${body}b;\n`), null, "caption");
});

test("T58 e: the project's own mask patterns count, a damaged file refuses", async () => {
  const dir = makeTempDir("pub-round-rules-");
  const previous = process.env.WEB_GEMINI_STATE_DIR;
  process.env.WEB_GEMINI_STATE_DIR = dir;
  const patterns = (value: unknown) =>
    writeFileSync(path.join(dir, "inner-agent.json"), typeof value === "string" ? value : JSON.stringify({ context: { maskPatterns: value } }));
  try {
    patterns({ demo: [{ type: "word", pattern: "hiddenWord" }] });
    assert.equal(await change("a\n", "hiddenWord();\n", "src/a.ts", "demo"), SCOPE);
    assert.equal(await change("a\n", "hiddenWord();\n", "src/a.ts", "other"), null);
    assert.equal(await change("hiddenWord();\na\n", "hiddenWord();\nb\n", "src/a.ts", "demo"), null);
    assert.equal(await change("a\n", "b\n", "src/hiddenWord.ts", "demo"), SCOPE);
    // A project rule that borrows the built-in name gets no exception.
    patterns({ demo: [{ type: "task-key", pattern: "KEEP-\\d+" }] });
    assert.equal(await change("KEEP-1 a\n", "KEEP-1 b\n", "src/a.ts", "demo"), SCOPE);
    assert.equal(await change("KEEP-1 a\n", "KEEP-1 b\n", "src/a.ts", "other"), null);
    patterns({ demo: [{ type: "word", pattern: "hiddenWord" }] });
    assert.equal(await change("KEEP-1 a hiddenWord\n", "KEEP-1 b hiddenWord\n", "src/a.ts", "demo"), SCOPE);
    for (const damaged of ["{", "[]", JSON.stringify({ context: 1 })]) {
      patterns(damaged);
      assert.notEqual(await change("a\n", "b\n", "src/a.ts", "other"), null, damaged);
    }
    for (const damaged of [[], { demo: {} }, { demo: [{ type: "x" }] }, { demo: [{ type: "x", pattern: "(" }] }, { demo: [{ type: "a b", pattern: "x" }] }]) {
      patterns(damaged);
      assert.notEqual(await change("a\n", "b\n", "src/a.ts", "demo"), null, JSON.stringify(damaged));
    }
  } finally {
    process.env.WEB_GEMINI_STATE_DIR = previous;
  }
});

test("T58 g: invisible characters in an added line or a path", async () => {
  const refused: [string, string][] = [
    ["U+202E", "a\u202Eb\n"], ["U+200D", "a\u200Db\n"], ["U+E0041", "a\u{E0041}b\n"], ["ESC", "a\u001Bb\n"],
    ["CR in the middle", "a\rb\n"], ["CR at the end of a file without LF", "a\r"], ["U+FE00 after an emoji", "\u26A0\uFE00\n"],
    ["U+E0100", "a\u{E0100}\n"], ["U+2028", "a\u2028b\n"], ["U+2029", "a\u2029b\n"], ["U+3164", "a\u3164\n"], ["U+034F", "a\u034Fb\n"],
    ["U+FE0F after a letter", "a\uFE0F\n"], ["U+FE0F after a digit alone", "1\uFE0F\n"], ["two U+FE0F", "\u26A0\uFE0F\uFE0F\n"],
    ["two CR before LF", "a\r\r\n"], ["BOM", "\uFEFFa\n"], ["U+200B", "a\u200Bb\n"], ["DEL", "a\u007F\n"],
  ];
  for (const [name, text] of refused) assert.equal(await change("x\n", text), SCOPE, name);
  assert.equal(await change("x\n", "y\n", "src/a\u202Eb.ts"), SCOPE, "path");
  assert.equal(await change("x\n", null, "src/a\u202Eb.ts"), SCOPE, "path of a removed file");
  for (const [before, after] of [["x\n", "y\n"], [null, "y\n"], ["x\n", null]] as const) {
    assert.equal(await change(before, after, "\uFEFFa.ts"), SCOPE, "a path that starts with U+FEFF");
  }
  const passed: [string, string, string][] = [
    ["CRLF", "x\r\n", "x\r\ny\r\n"], ["tab", "x\n", "\ty\tz\n"], ["emoji", "x\n", "\u26A0\uFE0F ok\n"],
    ["keycap", "x\n", "1\uFE0F\u20E3\n"], ["removed", "a\u200Bb\nx\n", "x\n"], ["context", "a\u200Bb\nx\n", "a\u200Bb\ny\n"],
    ["removed whole", "a\u200B\n", "b\n"],
  ];
  for (const [name, before, after] of passed) assert.equal(await change(before, after), null, name);
  assert.equal(hasInvisibleReviewChars("\u{1F469}\uFE0F"), false);
});

test("T58 h: only keys kept in the same hunk in the same order pass", async () => {
  const gap = "line\n".repeat(30);
  const cases: [string, string, string, string | null][] = [
    ["kept", "f(1); // PLUG-1\n", "f(2); // PLUG-1\n", null],
    ["two kept", "PLUG-1 PLUG-2 a\n", "PLUG-1 PLUG-2 b\n", null],
    ["changed", "if (x < LIMIT-1) {}\n", "if (x < LIMIT-9999) {}\n", SCOPE],
    ["swapped", "PLUG-1 PLUG-2 a\n", "PLUG-2 PLUG-1 a\n", SCOPE],
    ["added", "a\n", "a\nGPT-5\n", SCOPE],
    ["removed", "a\nPLUG-1\n", "a\n", SCOPE],
    ["moved to another hunk", `PLUG-1\na\n${gap}b\n`, `a\n${gap}PLUG-1\nb\n`, SCOPE],
    ["not a key", "UTF-8 a\n", "UTF-16 b\n", null],
    ["another class beside a kept key", `PLUG-1 a ${REVIEW_MASKED_CALL}\n`, `PLUG-1 b ${REVIEW_MASKED_CALL}\n`, SCOPE],
  ];
  for (const [name, before, after, expected] of cases) assert.equal(await change(before, after), expected, name);
  assert.equal(reviewTaskKeysPreserved(["A-1", "B-2"], ["A-1", "B-2"]), true);
  assert.equal(reviewTaskKeysPreserved(["A-1"], ["A-1", "A-1"]), false);
});

test("T58: a replacement is traced to the source through earlier marks", () => {
  const source = `x ${REVIEW_MASKED_CALL} y PLUG-1 z`;
  const { text, replacements } = maskStaticReviewText(source, [{ type: "late", re: /z/g }]);
  assert.equal(text, "x [скрыто: vpn-private-key] y [скрыто: task-key] [скрыто: late]");
  assert.deepEqual(replacements.map(({ type, value, start, end }) => [type, value, source.slice(start, end)]), [
    ["late", "z", "z"], ["vpn-private-key", REVIEW_MASKED_CALL, REVIEW_MASKED_CALL], ["task-key", "PLUG-1", "PLUG-1"],
  ]);
});

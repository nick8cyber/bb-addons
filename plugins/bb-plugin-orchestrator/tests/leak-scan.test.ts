import assert from "node:assert/strict";
import test from "node:test";
import {
  parseDiffPlusPlusPath,
  parsePatchWithCompleteness,
  parseRawDiffZ,
  unsafeGitattributes,
} from "../hooks/leak-scan.js";
import {
  LEAK_GHP_SECRET,
} from "./fixtures/leak-samples.js";

test("§37.11 п.1 unsafeGitattributes: rejects unsafe directives, macros, NUL, invalid UTF-8 and unclosed quotes", () => {
  const badCases = [
    "* -diff",
    "*.md binary",
    "* diff=x",
    "* !diff",
    "* filter=lfs",
    "* -filter",
    "* text=auto",
    "* eol=lf",
    "* crlf",
    "* working-tree-encoding=UTF-16",
    "* ident",
    "* merge=x",
    "* export-subst",
    "* custom",
    "[attr]hide -diff\n* hide",
    "[attr]hide -diff",
    '"unclosed.md linguist-generated',
  ];
  for (const text of badCases) {
    const hits = unsafeGitattributes(Buffer.from(text + "\n", "utf8"));
    assert.ok(hits.length > 0, `expected finding for: ${text}`);
  }

  // NUL byte
  assert.ok(unsafeGitattributes(Buffer.from("* linguist-vendored\0\n")).length > 0);
  // Invalid UTF-8
  assert.ok(unsafeGitattributes(Buffer.from([0x2a, 0x20, 0xff, 0xfe, 0x0a])).length > 0);
});

test("§37.11 п.1 unsafeGitattributes: allows comments, blanks, linguist-*, export-ignore, whitespace", () => {
  const good = [
    "# comment",
    "",
    "   ",
    "* linguist-vendored",
    '"a b.md" linguist-generated',
    "docs/** export-ignore",
    "*.md whitespace=trailing-space",
    "*.md -whitespace",
    "*.md !whitespace",
    "*.md linguist-documentation=true",
  ].join("\n");
  assert.deepEqual(unsafeGitattributes(Buffer.from(good + "\n", "utf8")), []);
});

test("§37.12 п.2 path matching: decodes C-quoted and non-ASCII +++ paths and rejects malformed quotes", () => {
  assert.equal(parseDiffPlusPlusPath('+++ "b/q\\"x\\ty.md"'), 'q"x\ty.md');
  assert.equal(parseDiffPlusPlusPath("+++ b/доки/файл.md"), "доки/файл.md");
  assert.equal(parseDiffPlusPlusPath("+++ b/a b.md\t"), "a b.md");
  assert.equal(parseDiffPlusPlusPath("+++ /dev/null"), null);
  assert.throws(() => parseDiffPlusPlusPath('+++ "b/unclosed.md'));
  assert.throws(() => parseDiffPlusPlusPath('+++ "b/bad\\q.md"'));

  // Raw -z path with quote, backslash, tab and UTF-8 bytes
  const rawName = 'q"x\\y\tz-файл.md';
  const rawBuf = Buffer.concat([
    Buffer.from(`:000000 100644 ${"0".repeat(40)} ${"a".repeat(40)} A\0`, "utf8"),
    Buffer.from(rawName, "utf8"),
    Buffer.from([0]),
  ]);
  const parsedRaw = parseRawDiffZ(rawBuf);
  assert.equal(parsedRaw.length, 1);
  assert.equal(parsedRaw[0]!.path, rawName);

  // Patch completeness with C-quoted +++ and secret line
  const diff = [
    `diff --git "a/q\\"x\\\\y\\tz-файл.md" "b/q\\"x\\\\y\\tz-файл.md"`,
    '+++ "b/q\\"x\\\\y\\tz-файл.md"',
    "@@ -0,0 +1 @@",
    `+${LEAK_GHP_SECRET}`,
  ].join("\n");
  const patch = parsePatchWithCompleteness(diff);
  assert.ok(patch.filesWithValidHunk.has(rawName));
  assert.equal(patch.addedLines[0]!.file, rawName);

  // Binary section without +++ does not satisfy completeness
  const binOnly = [
    "diff --git a/docs/a.md b/docs/a.md",
    "index 1111111..2222222 100644",
    "Binary files a/docs/a.md and b/docs/a.md differ",
  ].join("\n");
  assert.equal(parsePatchWithCompleteness(binOnly).filesWithValidHunk.has("docs/a.md"), false);
});

test("§37.12 п.1 parseRawDiffZ: rejects R/C statuses", () => {
  const rBuf = Buffer.from(
    `:100644 100644 ${"a".repeat(40)} ${"a".repeat(40)} R100\0a.md\0b.md\0`,
    "utf8",
  );
  assert.throws(() => parseRawDiffZ(rBuf), /R100/);
  const cBuf = Buffer.from(
    `:100644 100644 ${"a".repeat(40)} ${"a".repeat(40)} C100\0a.md\0b.md\0`,
    "utf8",
  );
  assert.throws(() => parseRawDiffZ(cBuf), /C100/);
});

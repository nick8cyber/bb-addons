import "./fixtures/test-watchdog.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectTask, packTask, prepareTask } from "../src/inner-context.mjs";
import { executePinned } from "../src/review-git.mjs";

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const delegatePath = join(pluginRoot, "..", "bb-plugin-orchestrator", "src", "delegate.ts");
const projectId = "p" + "roj_review_range";

function orchestratorTemplate() {
  const source = readFileSync(delegatePath, "utf8");
  const match = source.match(/Диапазон проверки спецификации: \$\{att\.baseSha\}\.\.\$\{att\.headSha\}, документы: \$\{docsList\}\./);
  assert.ok(match, "orchestrator review-range template not found in delegate.ts");
  return match[0];
}

function orchestratorRangeLine(from, to, docs = "docs/result.md") {
  return orchestratorTemplate()
    .replace("${att.baseSha}", from)
    .replace("${att.headSha}", to)
    .replace("${docsList}", docs);
}

function setup(t) {
  const tmp = mkdtempSync(join(tmpdir(), "wg-review-range-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const write = (file, text) => {
    const dest = join(repo, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  };
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.com");
  write("docs/base.txt", "base\n");
  git("add", ".");
  git("commit", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/base", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/base");

  git("switch", "-c", "review");
  for (const name of ["first.js", "second.js"]) {
    write(name, "module.exports = 1;\n");
    git("add", name);
    git("commit", "-m", "PR code");
  }
  const pr = git("rev-parse", "HEAD");
  write("docs/result.md", "Reviewed contract\n");
  git("add", "docs/result.md");
  git("commit", "-m", "Document writer result");
  const writer = git("rev-parse", "HEAD");

  git("switch", "main");
  write("docs/main-only.txt", "main\n");
  git("add", ".");
  git("commit", "-m", "Independent main commit");
  const head = git("rev-parse", "HEAD");
  return { tmp, repo, git, write, base, pr, writer, head };
}

function reviewTask(writer, instructions = "") {
  return [
    "# PLUG-463 · Audit fixture",
    "## Description",
    "Review documentation",
    "## Attachments",
    "None.",
    "## Additional instructions",
    `Result under review: commit ${writer} (review, round 2)`,
    instructions,
  ].filter(Boolean).join("\n");
}

async function prepare(fx, from, to, reasons = []) {
  return prepareTask({
    text: reviewTask(fx.writer, orchestratorRangeLine(from, to)),
    session: { cwd: fx.repo },
    thread: { thread: { projectId }, environment: { path: fx.repo } },
    stateDir: fx.tmp,
    onRangeFallback: (reason) => reasons.push(reason),
  });
}

async function collectAndPack(context, fx) {
  const options = { limit: 500_000, spillDir: fx.tmp, ownedFiles: [], signal: new AbortController().signal };
  const collected = await collectTask(context, [], [], options);
  return { collected, packed: packTask(context, collected, options), options };
}

test("package and stat use the validated task range", async (t) => {
  const fx = setup(t);
  const validReasons = [];
  const valid = await prepare(fx, fx.pr.slice(0, 10), fx.writer.slice(0, 12), validReasons);
  assert.equal(valid.pin.base, fx.pr);
  assert.equal(valid.pin.sha, fx.writer);
  assert.equal(valid.pin.explicitRange, true);
  assert.deepEqual(validReasons, []);

  const { collected, packed, options } = await collectAndPack(valid, fx);
  assert.match(collected.reviewDiff.stat, /docs\/result\.md/);
  assert.doesNotMatch(collected.reviewDiff.stat, /first\.js/);
  assert.doesNotMatch(collected.reviewDiff.patch, /first\.js/);
  assert.ok(packed.message.includes(`Review range: ${fx.pr}..${fx.writer}`));
  await assert.rejects(
    executePinned({ name: "git", args: { args: "diff --stat " + fx.base + "..HEAD" } }, fx.repo, valid.pin, null, 500_000, options.signal, true),
    /outside the explicit review range/,
  );

  for (const [from, to, expectedBase, reason] of [
    [fx.head, fx.writer, fx.base, "range base is not an ancestor"],
    ["missing-base", fx.writer, fx.base, "range base cannot be resolved"],
    [fx.pr, fx.base, fx.base, "range head differs from review commit"],
  ]) {
    const reasons = [];
    const context = await prepare(fx, from, to, reasons);
    assert.equal(context.pin.base, expectedBase);
    assert.equal(context.pin.explicitRange, undefined);
    assert.deepEqual(reasons, [reason]);
    const fallback = await collectAndPack(context, fx);
    assert.match(fallback.collected.reviewDiff.stat, /first\.js/);
  }
});

test("empty review range falls back to merge-base", async (t) => {
  const fx = setup(t);
  const reasons = [];
  const context = await prepare(fx, fx.writer, fx.writer, reasons);
  assert.equal(context.pin.base, fx.base);
  assert.equal(context.pin.sha, fx.writer);
  assert.equal(context.pin.explicitRange, undefined);
  assert.deepEqual(reasons, ["empty review range"]);
  const { collected } = await collectAndPack(context, fx);
  assert.match(collected.reviewDiff.stat, /first\.js/);
});

test("malformed review range falls back with a reason", async (t) => {
  const fx = setup(t);
  const reasons = [];
  const context = await prepare(fx, fx.pr, `${fx.writer}..extra`, reasons);
  assert.equal(context.pin.base, fx.base);
  assert.equal(context.pin.sha, fx.writer);
  assert.equal(context.pin.explicitRange, undefined);
  assert.deepEqual(reasons, ["range could not be verified"]);
  const { collected } = await collectAndPack(context, fx);
  assert.match(collected.reviewDiff.stat, /first\.js/);
});

test("review range line matches the orchestrator template", async () => {
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  assert.equal(
    orchestratorRangeLine(from, to, "docs/spec.md"),
    `Диапазон проверки спецификации: ${from}..${to}, документы: docs/spec.md.`,
  );
});

test("package header shows the effective review base", async (t) => {
  const fx = setup(t);
  const explicit = await collectAndPack(await prepare(fx, fx.pr, fx.writer), fx);
  assert.ok(explicit.packed.message.includes(`Review range: ${fx.pr}..${fx.writer}`));

  const fallback = await collectAndPack(await prepare(fx, fx.writer, fx.writer), fx);
  assert.ok(fallback.packed.message.includes(`Review range: ${fx.base}..${fx.writer}`));
});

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
import { provider, workspace } from "./fixtures/task-provider.mjs";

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

// PLUG-648, T66: §4.1 r30 — диапазон проверки кода нетрастового шлюза.
function codeRangeLine(from, to) {
  const source = readFileSync(join(pluginRoot, "..", "bb-plugin-orchestrator", "src", "public-review-range.ts"), "utf8");
  const match = source.match(/`(Диапазон проверки кода: \$\{base\}\.\.\$\{head\})`/);
  assert.ok(match, "orchestrator code range template not found in public-review-range.ts");
  return match[1].replace("${base}", from).replace("${head}", to);
}

function prepareText(fx, text, reasons) {
  return prepareTask({
    text,
    session: { cwd: fx.repo },
    thread: { thread: { projectId }, environment: { path: fx.repo } },
    stateDir: fx.tmp,
    onRangeFallback: (reason) => reasons.push(reason),
  });
}

test("T66 a, b: code range pins the diff, the stat and the git tool", async (t) => {
  const fx = setup(t);
  const line = codeRangeLine(fx.pr, fx.writer);
  assert.equal(line, `Диапазон проверки кода: ${fx.pr}..${fx.writer}`);
  // origin/<цель> стоит раньше <base>: откат к merge-base показал бы first.js.
  assert.equal(fx.git("merge-base", "refs/remotes/origin/base", fx.writer), fx.base);
  for (const instructions of [line, `${line}\n${line}`]) {
    const reasons = [];
    const context = await prepareText(fx, reviewTask(fx.writer, instructions), reasons);
    assert.deepEqual({ ...context.pin }, { sha: fx.writer, base: fx.pr, explicitRange: true });
    assert.deepEqual(reasons, []);
    assert.doesNotMatch(context.attachmentSearchText, /Диапазон|\.\./);
    const { collected, packed, options } = await collectAndPack(context, fx);
    assert.match(collected.reviewDiff.stat, /docs\/result\.md/);
    assert.match(collected.reviewDiff.patch, /\+Reviewed contract/);
    assert.doesNotMatch(collected.reviewDiff.stat + collected.reviewDiff.patch, /first\.js|second\.js/);
    assert.ok(packed.message.includes(`Review range: ${fx.pr}..${fx.writer}`));
    const tool = await executePinned({ name: "git", args: { args: "diff" } }, fx.repo, context.pin, null, 500_000, options.signal, true);
    assert.match(tool.output, /docs\/result\.md/);
    assert.doesNotMatch(tool.output, /first\.js|second\.js/);
  }
});

test("T66 c-e: a bad code range rejects the turn without a fallback", async (t) => {
  const fx = setup(t);
  const good = codeRangeLine(fx.pr, fx.writer);
  const spec = orchestratorRangeLine(fx.pr, fx.writer);
  const cases = [
    ["two different values", `${good}\n${codeRangeLine(fx.base, fx.writer)}`, /conflicting review ranges/],
    ["short base", codeRangeLine(fx.pr.slice(0, 12), fx.writer), /malformed code review range/],
    ["short head", codeRangeLine(fx.pr, fx.writer.slice(0, 12)), /malformed code review range/],
    ["branch name", codeRangeLine(fx.pr, "review"), /malformed code review range/],
    ["trailing text", `${good}, документы: docs/result.md.`, /malformed code review range/],
    ["trailing dot", `${good}.`, /malformed code review range/],
    ["indented", `  ${good}`, /malformed code review range/],
    ["no dots", `Диапазон проверки кода: ${fx.pr} ${fx.writer}`, /malformed code review range/],
    ["empty value", "Диапазон проверки кода:", /malformed code review range/],
    ["good line next to a malformed one", `${good}\nДиапазон проверки кода: ${fx.pr}`, /malformed code review range/],
    ["both kinds", `${good}\n${spec}`, /cannot be combined/],
    ["code range and a malformed spec range", `${good}\nДиапазон проверки спецификации: ${fx.pr}`, /cannot be combined/],
    ["head is not the review commit", codeRangeLine(fx.base, fx.pr), /range head differs from review commit/],
    ["base is not an ancestor", codeRangeLine(fx.head, fx.writer), /range base is not an ancestor/],
    ["base equals head", codeRangeLine(fx.writer, fx.writer), /empty review range/],
    ["unknown base", codeRangeLine("a".repeat(40), fx.writer), /range base cannot be resolved/],
    ["unknown head", codeRangeLine(fx.pr, "b".repeat(40)), /range head differs from review commit/],
  ];
  for (const [name, instructions, reason] of cases) {
    const reasons = [];
    await assert.rejects(prepareText(fx, reviewTask(fx.writer, instructions), reasons), reason, name);
    assert.deepEqual(reasons, [], name);
  }
  const reasons = [];
  const withoutResult = reviewTask(fx.writer, good).replace(/^Result under review.*\n/m, "");
  await assert.rejects(prepareText(fx, withoutResult, reasons), /requires a review commit/);
  assert.deepEqual(reasons, []);
});

test("T66 f: a spec range alone still falls back to merge-base", async (t) => {
  const fx = setup(t);
  const reasons = [];
  const context = await prepareText(fx, reviewTask(fx.writer, orchestratorRangeLine(fx.head, fx.writer)), reasons);
  assert.deepEqual({ ...context.pin }, { sha: fx.writer, base: fx.base });
  assert.deepEqual(reasons, ["range base is not an ancestor"]);
});

test("T66: the server rejects the turn before the web model gets a package", async (t) => {
  const ws = workspace(t);
  const head = ws.head();
  const app = provider(ws, `() => ({ text: 'Report\\n{"verdict":"OK","blockers":0}' })`);
  const body = (range) => ["# DEMO-1 · Review", "## Description", "Review the result", "## Attachments", "None.",
    "## Additional instructions", `Result under review: commit ${head} (review, round 1)`, range].join("\n");
  const rejected = await app.prompt(await app.session(), body(codeRangeLine("a".repeat(40), head)));
  assert.equal(rejected.error?.data?.outcome, "not_started");
  assert.match(rejected.error.message, /code review range rejected: range base cannot be resolved/);
  assert.deepEqual(app.requests(), []);
  assert.doesNotMatch(readFileSync(join(ws.state, "acp-server.log"), "utf8"), /task:review-range-fallback/);
});

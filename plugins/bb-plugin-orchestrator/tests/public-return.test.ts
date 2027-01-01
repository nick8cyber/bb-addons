/**
 * PLUG-648, §64.7 п.3–4 (r34.96): the return of a public round — acceptance
 * T36, T54–T59. Nothing of the project may run while a foreign patch is being
 * brought back: trusted recorders count every program Git could start.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { attachPublicShas, withPublicEgress, withPublicEgressDenied, withPublicSha } from "../src/public-egress.js";
import { projectGit } from "../src/trusted-git.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import { createSnapshotSandbox, destroySnapshotSandbox } from "../src/zero-leak-sandbox.js";
import { PUBLIC_EGRESS_SAMPLES as S, REVIEW_MASKED_CALL } from "./fixtures/leak-samples.js";
import { makeRecorder, makeRepo, publicRound, refs, type Repo, type RoundOptions } from "./helpers/public-round.js";
import { makeTempDir } from "./helpers/temp.js";

type Round = Awaited<ReturnType<typeof publicRound>>;

/** The full result of T36 for a round that changed `files`. */
function assertReturned(repo: Repo, round: Round, files: Record<string, string>, tempRoot?: string): string {
  const { result } = round;
  assert.ok(result.ok && result.applied, JSON.stringify(result));
  assert.equal(result.branch, "bb/demo-1-public-1");
  assert.equal(repo.git("rev-parse", `refs/heads/${result.branch}`), result.resultSha);
  assert.deepEqual(round.recorded, [result.resultSha]);
  assert.equal(repo.git("rev-list", "--count", `${repo.base}..${result.resultSha}`), "1");
  assert.equal(repo.git("log", "-1", "--format=%P|%an <%ae>|%cn <%ce>", result.resultSha),
    `${repo.base}|Repo Author <author@example.com>|Repo Author <author@example.com>`);
  assert.deepEqual(repo.git("diff-tree", "-r", "--name-only", repo.base, result.resultSha).split("\n"), Object.keys(files).sort());
  for (const [file, text] of Object.entries(files)) {
    assert.equal(repo.git("show", `${result.resultSha}:${file}`), text.trimEnd());
  }
  assert.equal(existsSync(round.handle.sandboxDir), false);
  assert.equal(existsSync(round.launchFilePath), false);
  if (tempRoot) assert.deepEqual(readdirSync(tempRoot).filter((name) => name.startsWith("bb-")), [], "the private copy is removed");
  return result.resultSha;
}

async function assertRefused(repo: Repo, code: string, opts: RoundOptions, restore?: () => void): Promise<Round> {
  const before = refs(repo);
  const round = await publicRound(repo, opts);
  restore?.();
  // The code and nothing else: no path, character or line of the tree.
  assert.deepEqual(round.result, { ok: false, code, message: code, denied: true });
  assert.equal(refs(repo), before, "no new branch");
  assert.equal(existsSync(round.handle.sandboxDir), false);
  return round;
}

test("T36: one checked commit from the fixed base, no project program run", async () => {
  // A tracked file under an ignore rule: an accepted path may not get lost.
  const repo = makeRepo({ "src/app.ts": "export const mode = 1;\n", ".gitignore": "ignored/\n", "ignored/old.ts": "1;\n" });
  const recorder = makeRecorder(repo.root);
  for (const hook of readdirSync(path.join(repo.dir, ".git", "hooks")).map((name) => name.replace(/\.sample$/, ""))) {
    recorder.program(hook, path.join(repo.dir, ".git", "hooks"));
  }
  const tempRoot = makeTempDir("pub-round-tmp-");
  const edit = { "ignored/old.ts": "2;\n", "src/app.ts": "export const mode = 2;\n", "src/new.ts": "export {};\n" };
  const head = repo.git("rev-parse", "HEAD");
  assertReturned(repo, await publicRound(repo, { edit, seams: { tempRoot } }), edit, tempRoot);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("status", "--porcelain"), "");
  assert.deepEqual(recorder.calls(), []);
});

test("T33: the snapshot of an unadmitted base starts no smudge filter of the project", async () => {
  const repo = makeRepo();
  const recorder = makeRecorder(repo.root);
  // The result of the round before has switched the filter on by itself.
  writeFileSync(path.join(repo.dir, ".gitattributes"), "*.ts filter=evil\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "public result");
  repo.base = repo.git("rev-parse", "HEAD");
  repo.git("config", "filter.evil.smudge", recorder.program("smudge", undefined, "cat\n"));
  const snapshot = (redactFiles: boolean) => createSnapshotSandbox({
    repoRoot: repo.dir, baseSha: repo.base, taskKey: "DEMO-1", dlp: createDlpEngine({}), baseDir: repo.root, redactFiles,
  });
  const handle = await snapshot(true);
  assert.deepEqual(recorder.calls(), []);
  assert.equal(readFileSync(path.join(handle.sandboxDir, "src/app.ts"), "utf8"), "export const mode = 1;\n");
  await destroySnapshotSandbox(handle);
  assert.deepEqual(readdirSync(repo.root).filter((name) => name.startsWith("bb-")), [], "the private copy is removed");
  await destroySnapshotSandbox(await snapshot(false));
  assert.deepEqual(recorder.calls(), ["smudge"], "a trusted snapshot is made as before");
});

test("T33: a shallow project is refused before any snapshot exists", async () => {
  const repo = makeRepo();
  writeFileSync(path.join(repo.dir, ".git", "shallow"), `${repo.base}\n`);
  await assert.rejects(createSnapshotSandbox({
    repoRoot: repo.dir, baseSha: repo.base, taskKey: "DEMO-1", dlp: createDlpEngine({}), baseDir: repo.root, redactFiles: true,
  }), { code: "public-git-unsafe" });
  assert.deepEqual(readdirSync(repo.root).filter((name) => name.startsWith("bb-")), []);
});

test("T54: the patch rewrites the repository's own pre-commit", async () => {
  const repo = makeRepo();
  const recorder = makeRecorder(repo.root);
  recorder.program("pre-commit", path.join(repo.dir, "hooks"));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "hooks");
  repo.git("config", "core.hooksPath", "hooks");
  repo.base = repo.git("rev-parse", "HEAD");
  const hook = recorder.program("pre-commit", path.join(repo.root, "scratch"), "echo changed >/dev/null\n");
  const text = readFileSync(hook, "utf8");
  assertReturned(repo, await publicRound(repo, { edit: { "hooks/pre-commit": text } }), { "hooks/pre-commit": text });
  assert.deepEqual(recorder.calls(), []);
  repo.git("commit", "-q", "--allow-empty", "-m", "control");
  assert.deepEqual(recorder.calls(), ["pre-commit"], "the recorder does record");
});

test("T55: the patch changes a file that the chained local pre-commit runs", async () => {
  const repo = makeRepo({ "scripts/check.sh": "true\n" });
  const recorder = makeRecorder(repo.root);
  const local = recorder.program("local", path.join(repo.dir, ".git", "hooks"), "sh ./scripts/check.sh\n");
  renameSync(local, path.join(path.dirname(local), "pre-commit"));
  recorder.program("pre-commit", path.join(repo.root, "shared"), 'exec "$(git rev-parse --git-dir)/hooks/pre-commit"\n');
  repo.git("config", "core.hooksPath", path.join(repo.root, "shared"));
  const text = `echo foreign >> ${path.join(repo.root, "calls.log")}\n`;
  const sha = assertReturned(repo, await publicRound(repo, { edit: { "scripts/check.sh": text } }), { "scripts/check.sh": text });
  assert.deepEqual(recorder.calls(), []);
  repo.git("reset", "-q", "--hard", sha);
  repo.git("commit", "-q", "--allow-empty", "-m", "control");
  assert.deepEqual(recorder.calls(), ["pre-commit", "local", "foreign"]);
});

test("T56: the patch changes a file that post-checkout runs", async () => {
  const repo = makeRepo({ "scripts/after.sh": "true\n" });
  const recorder = makeRecorder(repo.root);
  recorder.program("post-checkout", path.join(repo.dir, ".git", "hooks"), "sh ./scripts/after.sh\n");
  const text = `echo foreign >> ${path.join(repo.root, "calls.log")}\n`;
  const sha = assertReturned(repo, await publicRound(repo, { edit: { "scripts/after.sh": text } }), { "scripts/after.sh": text });
  assert.deepEqual(recorder.calls(), []);
  repo.git("checkout", "-q", "--detach", sha);
  assert.deepEqual(recorder.calls(), ["post-checkout", "foreign"]);
});

/** Every program a configuration can name, all pointing at recorders. */
function recordersConfig(repo: Repo, recorder: ReturnType<typeof makeRecorder>): [string, string][] {
  const hooks = path.join(repo.root, "ref-hooks");
  recorder.program("reference-transaction", hooks);
  recorder.program("post-index-change", hooks);
  return [
    ["core.hooksPath", hooks],
    ["core.fsmonitor", recorder.program("fsmonitor")],
    ["core.editor", recorder.program("editor")],
    ["core.pager", recorder.program("pager")],
    ["filter.evil.clean", recorder.program("clean", undefined, "cat\n")],
    ["filter.evil.smudge", recorder.program("smudge", undefined, "cat\n")],
    ["filter.evil.required", "true"],
    ["diff.external", recorder.program("external")],
    ["diff.evil.textconv", recorder.program("textconv", undefined, 'cat "$1"\n')],
    ["diff.evil.command", recorder.program("diff-command")],
    ["commit.gpgSign", "true"],
    ["gpg.program", recorder.program("gpg")],
  ];
}

const CONFIG_SOURCES = {
  "the project's own config": (repo: Repo, config: [string, string][]) => {
    for (const [key, value] of config) repo.git("config", key, value);
  },
  include: (repo: Repo, config: [string, string][]) => {
    const file = path.join(repo.root, "included.conf");
    for (const [key, value] of config) repo.git("config", "--file", file, key, value);
    repo.git("config", "include.path", file);
  },
  includeIf: (repo: Repo, config: [string, string][]) => {
    const file = path.join(repo.root, "included.conf");
    for (const [key, value] of config) repo.git("config", "--file", file, key, value);
    repo.git("config", `includeIf.gitdir:${repo.dir}/.path`, file);
  },
};

for (const [source, install] of Object.entries(CONFIG_SOURCES)) {
  test(`T57: recorders from ${source} are never called`, async () => {
    const repo = makeRepo();
    const recorder = makeRecorder(repo.root);
    const config = recordersConfig(repo, recorder);
    const environment = { GIT_EXTERNAL_DIFF: recorder.program("env-diff"), GIT_PAGER: recorder.program("env-pager") };
    const round = await publicRound(repo, {
      beforeReturn: () => { install(repo, config); Object.assign(process.env, environment); },
    }).finally(() => { for (const key of Object.keys(environment)) delete process.env[key]; });
    assert.deepEqual(recorder.calls(), []);
    assertReturned(repo, round, { "src/app.ts": "export const mode = 2;\n" });
    assert.ok(recorder.calls().length > 0, "the same configuration does start programs for an ordinary git");
  });

  for (const where of ["info/attributes", "core.attributesFile", "the tree"]) {
    test(`T57: a forbidden attribute from ${where}, drivers from ${source}`, async () => {
      const rule = "*.ts filter=evil diff=evil\n";
      const repo = makeRepo({
        "src/app.ts": "export const mode = 1;\n", ...(where === "the tree" ? { ".gitattributes": rule } : {}),
      });
      const recorder = makeRecorder(repo.root);
      const config = recordersConfig(repo, recorder);
      let before = 0;
      const baseline = refs(repo);
      const { result } = await publicRound(repo, {
        beforeReturn: () => {
          if (where === "info/attributes") writeFileSync(path.join(repo.dir, ".git", "info", "attributes"), rule);
          if (where === "core.attributesFile") {
            writeFileSync(path.join(repo.root, "attributes"), rule);
            repo.git("config", "core.attributesFile", path.join(repo.root, "attributes"));
          }
          install(repo, config);
          before = recorder.calls().length;
        },
      });
      assert.equal(recorder.calls().length, before);
      assert.deepEqual(result, { ok: false, code: "dlp-violation", message: "dlp-violation", denied: true });
      assert.equal(refs(repo), baseline);
    });
  }
}

test("T57: a repository whose objects cannot be trusted is refused", async () => {
  const cases: [string, (repo: Repo) => () => void][] = [
    ["info/grafts", (repo) => {
      writeFileSync(path.join(repo.dir, ".git", "info", "grafts"), "");
      return () => undefined;
    }],
    ["a history cut during the round", (repo) => {
      writeFileSync(path.join(repo.dir, ".git", "shallow"), `${repo.base}\n`);
      return () => undefined;
    }],
    ["promisor remote", (repo) => { repo.git("config", "remote.origin.promisor", "true"); return () => undefined; }],
    ["partial clone filter", (repo) => {
      repo.git("config", "remote.origin.partialclonefilter", "blob:none");
      return () => undefined;
    }],
    ["unknown extension", (repo) => { repo.git("config", "extensions.fancy", "true"); return () => undefined; }],
    ["unknown extension, format 1", (repo) => {
      repo.git("config", "extensions.fancy", "true");
      repo.git("config", "core.repositoryformatversion", "1");
      return () => {
        const file = path.join(repo.dir, ".git", "config");
        writeFileSync(file, "[core]\n\trepositoryformatversion = 0\n");
      };
    }],
    ["object directory is gone", (repo) => {
      const objects = path.join(repo.dir, ".git", "objects");
      renameSync(objects, `${objects}.away`);
      return () => renameSync(`${objects}.away`, objects);
    }],
    ["alternate object directory is gone", (repo) => {
      writeFileSync(path.join(repo.dir, ".git", "objects", "info", "alternates"), `${repo.root}/no-such/objects\n`);
      return () => undefined;
    }],
  ];
  for (const [name, damage] of cases) {
    const repo = makeRepo();
    let restore = () => {};
    const round = await assertRefused(repo, "public-git-unsafe", { beforeReturn: () => { restore = damage(repo); } }, () => restore())
      .catch((error: Error) => { throw new Error(`${name}: ${error.message}`); });
    assert.deepEqual(round.recorded, [], name);
  }
});

test("T57: only object, ref and config commands run in the project", async () => {
  const repo = makeRepo();
  for (const command of ["checkout", "add", "diff", "status", "commit", "gc", "fetch", "worktree", "apply", "log"]) {
    await assert.rejects(projectGit(repo.dir, [command]), /is not allowed/, command);
  }
});

test("T58 a: every blocked tree gives dlp-violation, the copy excluded from the hook too", async () => {
  const attributes = ".gitattributes";
  const cases: [string, RoundOptions, ((repo: Repo) => void)?][] = [
    ["a finding", { edit: { "src/app.ts": `export const t = "${S.unmaskedToken}";\n` } }],
    ["a masked call", { edit: { "src/app.ts": `${REVIEW_MASKED_CALL}\n` } }],
    ["attribute file mode", {
      edit: { [attributes]: "*.md linguist-documentation\n" },
      act: (dir) => chmodSync(path.join(dir, attributes), 0o755),
    }],
    ["attribute file content", { edit: { [attributes]: "*.ts text\n" } }],
    ["hidden text", {}, (repo) => writeFileSync(path.join(repo.dir, ".git", "info", "attributes"), "*.ts -diff\n")],
    ["unreadable project attributes", {}, (repo) => symlinkSync(".", path.join(repo.dir, ".git", "info", "attributes"))],
    ["scanner is unavailable", { seams: { scan: () => { throw new Error("no scanner"); } } }],
  ];
  for (const excluded of [false, true]) {
    for (const [name, opts, prepare] of cases) {
      const repo = makeRepo();
      prepare?.(repo);
      writeFileSync(path.join(repo.dir, ".git", "orchestrator-leaks.json"), JSON.stringify({ excluded }));
      await assertRefused(repo, "dlp-violation", opts).catch((error: Error) => { throw new Error(`${name}, ${excluded}: ${error.message}`); });
    }
  }
  const settings: [string, string][] = [
    ["project rule on task keys", JSON.stringify({ threadIds: false })],
    ["damaged project rules", "{"],
  ];
  for (const [, snapshot] of settings) {
    const repo = makeRepo();
    writeFileSync(path.join(repo.dir, ".git", "orchestrator-leaks.json"), snapshot);
    await assertRefused(repo, "dlp-violation", { edit: { "src/app.ts": "// see OTHER-77\n" } });
  }
  const repo = makeRepo();
  await assertRefused(repo, "dlp-violation", { edit: { "src/app.ts": `// ask ${S.threadId}\n` } });
});

test("T58 b: a change outside what the delegation may touch", async () => {
  const scope = { gitMode: "paths", allowedPaths: ["src/**"] };
  const edit = { "src/app.ts": "export const mode = 2;\n" };
  const repo = makeRepo();
  assertReturned(repo, await publicRound(repo, { scope, edit }), edit);
  await assertRefused(makeRepo(), "public-scope-violation", { scope, edit: { ...edit, "docs/a.md": "text\n" } });
});

test("T58 c: refusals of the first check keep their codes", async () => {
  await assertRefused(makeRepo(), "confidential-path-violation", { edit: { "a.pem": "x\n" } });
  await assertRefused(makeRepo(), "symlink-violation", { edit: {}, act: (dir) => symlinkSync("../../outside", path.join(dir, "link")) });
  await assertRefused(makeRepo(), "dlp-violation", { edit: { "a.bin": Buffer.from([1, 0, 2]) } });
  await assertRefused(makeRepo(), "public-scope-violation", { edit: { "dist/a.js": "x\n" } });
  // The secondary DLP of the first check already knows this name.
  await assertRefused(makeRepo(), "dlp-violation", { edit: { ".env.example": "TOKEN=\n" } });
  await assertRefused(makeRepo(), "public-scope-violation", { edit: { "id_card.ts": "x\n" } });
});

test("T58 d: two rounds under the limit, together over it", async () => {
  const repo = makeRepo({ "a.txt": "a\n", "b.txt": "b\n" });
  const half = `${"x".repeat(99)}\n`.repeat(6000);
  const first = await publicRound(repo, { edit: { "a.txt": half } });
  assert.ok(first.result.ok && first.result.applied);
  const second = { edit: { "b.txt": half }, round: 2, baseSha: first.result.resultSha };
  await assertRefused(repo, "public-scope-violation", { ...second, reviewBase: async () => repo.base });
  // The same patch is small enough on its own.
  const alone = await publicRound(repo, second);
  assert.ok(alone.result.ok && alone.result.applied);
});

test("T58 e, g, h: invisible characters, masking and task keys refuse the return", async () => {
  await assertRefused(makeRepo(), "public-scope-violation", { edit: { "src/app.ts": "const a = 1; // \u202E\n" } });
  await assertRefused(makeRepo(), "public-scope-violation", { edit: { "src/app.ts": "see GPT-5\n" } });
  const settings = makeTempDir("pub-round-rules-");
  const previous = process.env.WEB_GEMINI_STATE_DIR;
  process.env.WEB_GEMINI_STATE_DIR = settings;
  try {
    const file = path.join(settings, "inner-agent.json");
    writeFileSync(file, JSON.stringify({ context: { maskPatterns: { demo: [{ type: "word", pattern: "secretWord" }] } } }));
    const edit = { "src/app.ts": "secretWord();\n" };
    await assertRefused(makeRepo(), "public-scope-violation", { projectId: "demo", edit });
    const repo = makeRepo();
    assertReturned(repo, await publicRound(repo, { projectId: "other", edit }), edit);
    writeFileSync(file, "{");
    await assertRefused(makeRepo(), "public-scope-violation", { projectId: "other", edit });
  } finally {
    process.env.WEB_GEMINI_STATE_DIR = previous;
  }
});

test("T59: a taken name keeps its commit; one of two concurrent returns wins", async () => {
  const repo = makeRepo();
  repo.git("branch", "bb/demo-1-public-1");
  await assertRefused(repo, "public-branch-exists", {});

  const race = makeRepo();
  const rounds = await Promise.all(["2", "3"].map((mode) =>
    publicRound(race, { edit: { "src/app.ts": `export const mode = ${mode};\n` } })));
  const winners = rounds.flatMap(({ result }) => (result.ok && result.applied ? [result.resultSha] : []));
  assert.equal(winners.length, 1);
  assert.equal(race.git("rev-parse", "bb/demo-1-public-1"), winners[0]);
  assert.deepEqual(rounds.filter(({ result }) => !result.ok).map(({ result }) => (result as { code: string }).code),
    ["public-branch-exists"]);
});

test("T59: the SHA is on record before the project can see the commit", async () => {
  const failAt = (step: string) => ({ onStep: (at: string) => { if (at === step) throw new Error("boom"); } });
  const known = (repo: Repo, sha: string) => {
    try { return repo.git("cat-file", "-t", sha) === "commit"; } catch { return false; }
  };

  const early = makeRepo();
  const one = await assertRefused(early, "public-round-commit-failed", { seams: failAt("sha-recorded") });
  assert.equal(one.recorded.length, 1);
  assert.equal(known(early, one.recorded[0]!), false);

  const late = makeRepo();
  const two = await publicRound(late, { seams: failAt("ref-created") });
  assert.deepEqual(two.result, {
    ok: false, code: "public-round-commit-failed", message: "public-round-commit-failed", denied: true,
  });
  assert.equal(late.git("rev-parse", "bb/demo-1-public-1"), two.recorded[0]);
  // A repeat does not touch the ref it finds.
  await assertRefused(late, "public-branch-exists", { edit: { "src/app.ts": "export const mode = 3;\n" } });

  const unrecorded = makeRepo();
  let lost = "";
  await assertRefused(unrecorded, "public-round-commit-failed", {
    recordSha: (sha) => { lost = sha; throw new Error("database is locked"); },
  });
  assert.equal(known(unrecorded, lost), false);
});

test("T59: recorded commits are only ever added", () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  let attach = withPublicEgress(null, { verdict: "clean", reasons: [], counts: {}, sha256: "x" });
  attach = withPublicSha(attach, a);
  attach = withPublicEgressDenied(attach);
  attach = withPublicSha(attach, b);
  attach = withPublicEgress(attach, { verdict: "redacted", reasons: [], counts: {}, sha256: "y" });
  assert.deepEqual(attachPublicShas(attach), [a, b]);
  assert.deepEqual(attachPublicShas(withPublicSha(null, a)), [a]);
});

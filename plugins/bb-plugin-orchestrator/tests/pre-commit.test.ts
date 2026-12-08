/**
 * Acceptance tests for §37.8, §37.11, §37.12, and §37.14 staged scan
 * (hooks/pre-commit + hooks/leak-scan.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import {
  LEAK_GHP_SECRET,
} from "./fixtures/leak-samples.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { installHooks } from "../src/hooks.js";

const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(REAL_GIT, ["-C", cwd, ...args], { encoding: "utf8", env });
}

function initDb(dbPath: string): { db: InstanceType<typeof Database>; store: DelegationStore } {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function initBbDb(path: string, threads: Array<[string, string]>, envs: Array<[string, string]>) {
  const db = new Database(path);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, environment_id TEXT, parent_thread_id TEXT)");
  db.exec("CREATE TABLE environments (id TEXT PRIMARY KEY, path TEXT)");
  for (const [id, env] of threads) db.prepare("INSERT INTO threads (id, environment_id) VALUES (?, ?)").run(id, env);
  for (const [id, p] of envs) db.prepare("INSERT INTO environments (id, path) VALUES (?, ?)").run(id, p);
  db.close();
}

function initRepo(repo: string, env: NodeJS.ProcessEnv, branch = "main"): void {
  mkdirSync(repo, { recursive: true });
  execFileSync(REAL_GIT, ["init", "-q", "-b", branch, repo], { env });
  execFileSync(REAL_GIT, ["-C", repo, "config", "user.email", "agent@bb.local"], { env });
  execFileSync(REAL_GIT, ["-C", repo, "config", "user.name", "BB Agent"], { env });
  execFileSync(REAL_GIT, ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"], { env });
}

async function setupHookRepo(
  prefix: string,
  role: "orchestrator" | "executor" = "orchestrator",
) {
  const tmp = makeTempDir(prefix);
  const hooksDir = join(tmp, "git-hooks");
  const gcfg = join(tmp, "gitconfig");
  writeFileSync(gcfg, "");
  const bbCli = join(tmp, "fake-bb");
  writeFileSync(bbCli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const prevGcfg = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  try {
    await installHooks({ hooksDir });
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevGcfg;
  }

  const dbPath = join(tmp, "data.db");
  const { db, store } = initDb(dbPath);
  const threadId = role === "orchestrator" ? "coord-thread-1" : "exec-thread-1";
  store.setThreadRole(threadId, role, "owner");
  db.close();

  const bbDb = join(tmp, "bb.db");
  initBbDb(bbDb, [], []);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gcfg,
    BB_CLI: bbCli,
    ORCHESTRATOR_DB_PATH: dbPath,
    ORCHESTRATOR_BB_DB_PATH: bbDb,
    BB_THREAD_ID: threadId,
  };
  const noRoleEnv: NodeJS.ProcessEnv = { ...env };
  delete noRoleEnv.BB_THREAD_ID;

  const repo = join(tmp, "repo");
  initRepo(repo, noRoleEnv);
  assert.equal(git(repo, ["checkout", "-q", "-b", "work"], noRoleEnv).status, 0);

  return { tmp, hooksDir, gcfg, repo, env, noRoleEnv, bbDb, dbPath, threadId };
}

function stageFiles(repo: string, env: NodeJS.ProcessEnv, files: Record<string, string | Buffer>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    const addRes = git(repo, ["add", "--", rel], env);
    assert.equal(addRes.status, 0, `git add ${rel}: ${addRes.stderr}`);
  }
}

function stageAndCommit(repo: string, env: NodeJS.ProcessEnv, files: Record<string, string | Buffer>, msg = "test commit") {
  stageFiles(repo, env, files);
  return git(repo, ["commit", "-q", "-m", msg], env);
}

/** Invokes the installed pre-commit hook directly so git does not prepend /usr/lib/git-core ahead of fake PATH stubs. */
function runPreCommitHook(hooksDir: string, repo: string, env: NodeJS.ProcessEnv) {
  return spawnSync(join(hooksDir, "pre-commit"), [], { cwd: repo, encoding: "utf8", env });
}

function assertNoForbiddenHints(text: string): void {
  assert.doesNotMatch(text, /--no-verify/);
  assert.doesNotMatch(text, /core\.hooksPath/);
  assert.doesNotMatch(text, /leaks\.excluded/);
  assert.doesNotMatch(text, /exclusions/);
}

/** Creates an executable node-based `git` wrapper in `tmp/fake-bin/git` delegating to REAL_GIT unless overridden. */
function makeGitWrapper(tmp: string, handlerJsBody: string, extraImports = ""): string {
  const binDir = join(tmp, `fake-bin-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "git");
  const src = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
${extraImports}
const REAL_GIT = ${JSON.stringify(REAL_GIT)};
const args = process.argv.slice(2);
function runReal() {
  const r = spawnSync(REAL_GIT, args, { stdio: "inherit", env: process.env });
  if (r.error) process.exit(127);
  if (r.signal) process.kill(process.pid, r.signal);
  process.exit(r.status ?? 1);
}
function main() {
${handlerJsBody}
runReal();
}
main();
`;
  writeFileSync(scriptPath, src, { mode: 0o755 });
  return binDir;
}

// ────────────────────────────────────────────────────────────────────────
// §37.8: root repository config files for coordinator
// ────────────────────────────────────────────────────────────────────────

test("§37.8 / §37.14: coordinator commits .gitignore, .editorconfig, safe .gitattributes + docs/a.md; sub/.gitignore and code refused", async () => {
  const { repo, env } = await setupHookRepo("orch-pc-37-8-", "orchestrator");

  const ok = stageAndCommit(repo, env, {
    ".gitignore": "dist/\nnode_modules/\n",
    ".editorconfig": "root = true\n[*]\nend_of_line = lf\n",
    ".gitattributes": "* linguist-generated\ndocs/** export-ignore\n",
    "docs/a.md": "# Hello\n",
  });
  assert.equal(ok.status, 0, `expected coordinator commit to pass: ${ok.stderr}`);

  const badSub = stageAndCommit(repo, env, { "sub/.gitignore": "*.tmp\n" });
  assert.notEqual(badSub.status, 0);
  assert.match(badSub.stderr, /координатор код не пишет: delegate/);
  assert.equal(git(repo, ["reset", "-q", "HEAD"], env).status, 0);

  const badCode = stageAndCommit(repo, env, { "src/a.ts": "export const x = 1;\n" });
  assert.notEqual(badCode.status, 0);
  assert.match(badCode.stderr, /координатор код не пишет: delegate/);
});

// ────────────────────────────────────────────────────────────────────────
// §37.11: adversarial attributes (staged scan)
// ────────────────────────────────────────────────────────────────────────

test("§37.11 / §37.14 (а)-(б): .gitattributes * -diff + secret refuses with attributesUnsafe (coordinator & executor, root & nested)", async () => {
  // (a) coordinator root .gitattributes * -diff + secret in docs/a.md in ONE commit
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-a1-", "orchestrator");
    const r = stageAndCommit(repo, env, {
      ".gitattributes": "* -diff\n",
      "docs/a.md": `token=${LEAK_GHP_SECRET}\n`,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /недопустимый \.gitattributes:/);
    assertNoForbiddenHints(r.stderr);
  }
  // (a) executor root .gitattributes * -diff + secret in docs/a.md in ONE commit
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-a2-", "executor");
    const r = stageAndCommit(repo, env, {
      ".gitattributes": "* -diff\n",
      "docs/a.md": `token=${LEAK_GHP_SECRET}\n`,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /недопустимый \.gitattributes:/);
  }
  // (б) nested docs/.gitattributes * -diff
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-b-", "executor");
    const r = stageAndCommit(repo, env, {
      "docs/.gitattributes": "* -diff\n",
      "docs/a.md": "clean\n",
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /недопустимый \.gitattributes:/);
    assert.match(r.stderr, /docs\/\.gitattributes/);
  }
});

test("§37.11 / §37.14 (в)-(ж): info/attributes, core.attributesFile, macro, filter=lfs, binary img.png, check-attr failure", async () => {
  // (в) $GIT_DIR/info/attributes *.md -diff without .gitattributes + secret in docs/a.md -> attributesHide
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-v-", "executor");
    const infoAttr = join(repo, ".git", "info", "attributes");
    mkdirSync(dirname(infoAttr), { recursive: true });
    writeFileSync(infoAttr, "*.md -diff\n");
    const r = stageAndCommit(repo, env, { "docs/a.md": `token=${LEAK_GHP_SECRET}\n` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /атрибут git скрывает содержимое от скана:/);
    assertNoForbiddenHints(r.stderr);
  }

  // (г1) core.attributesFile -> attributesHide
  {
    const { tmp, repo, env } = await setupHookRepo("orch-pc-attr-g1-", "executor");
    const customAttr = join(tmp, "custom-attrs");
    writeFileSync(customAttr, "*.md -diff\n");
    assert.equal(git(repo, ["config", "core.attributesFile", customAttr], env).status, 0);
    const r = stageAndCommit(repo, env, { "docs/a.md": `token=${LEAK_GHP_SECRET}\n` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /атрибут git скрывает содержимое от скана:/);
  }

  // (г2) macro [attr]hide -diff + *.md hide in info/attributes -> attributesHide
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-g2-", "executor");
    const infoAttr = join(repo, ".git", "info", "attributes");
    mkdirSync(dirname(infoAttr), { recursive: true });
    writeFileSync(infoAttr, "[attr]hide -diff\n*.md hide\n");
    const r = stageAndCommit(repo, env, { "docs/a.md": `token=${LEAK_GHP_SECRET}\n` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /атрибут git скрывает содержимое от скана:/);
  }

  // (д) filter=lfs in info/attributes -> attributesHide
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-d-", "executor");
    const infoAttr = join(repo, ".git", "info", "attributes");
    mkdirSync(dirname(infoAttr), { recursive: true });
    writeFileSync(infoAttr, "*.md filter=lfs\n");
    const r = stageAndCommit(repo, env, { "docs/a.md": "clean\n" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /атрибут git скрывает содержимое от скана:/);
    assert.match(r.stderr, /filter=lfs/);
  }

  // (е) *.png binary + actual binary docs/img.png -> passes without attributesHide
  {
    const { repo, env } = await setupHookRepo("orch-pc-attr-e-", "executor");
    const infoAttr = join(repo, ".git", "info", "attributes");
    mkdirSync(dirname(infoAttr), { recursive: true });
    writeFileSync(infoAttr, "*.png binary\n");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const r = stageAndCommit(repo, env, { "docs/img.png": pngBytes });
    assert.equal(r.status, 0, `binary png should pass: ${r.stderr}`);
  }

  // (ж) check-attr failure -> refused, not skipped
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-attr-zh-", "executor");
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("check-attr")) { process.stderr.write("boom\\n"); process.exit(2); }`,
    );
    stageFiles(repo, env, { "docs/a.md": "clean\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /атрибут git|не удалось/);
  }

  // (ж2) §37.11 п.2: a path missing from a successful check-attr answer
  // (empty answer, and separately one of two paths dropped) → patchFailed,
  // never a silent skip.
  for (const variant of ["empty", "partial"] as const) {
    const { tmp, hooksDir, repo, env } = await setupHookRepo(`orch-pc-attr-zh2-${variant}-`, "executor");
    const binDir = makeGitWrapper(
      tmp,
      variant === "empty"
        ? `if (args.includes("check-attr")) { process.exit(0); }`
        : `if (args.includes("check-attr")) {
  const input = readFileSync(0);
  const r = spawnSync(REAL_GIT, args, { input, env: process.env });
  if (r.status !== 0) process.exit(r.status ?? 1);
  const tok = r.stdout.toString("utf8").split("\0");
  const out = [];
  for (let i = 0; i + 2 < tok.length; i += 3) {
    if (tok[i] === "docs/b.md") continue;
    out.push(tok[i], tok[i + 1], tok[i + 2]);
  }
  process.stdout.write(out.length ? out.join("\0") + "\0" : "");
  process.exit(0);
}`,
      `import { readFileSync } from "node:fs";`,
    );
    stageFiles(repo, env, { "docs/a.md": "clean\n", "docs/b.md": "clean too\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0, `${variant}: refused`);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч \(check-attr answer is missing a requested path\)/, variant);
    assertNoForbiddenHints(r.stderr);
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.12: git config, completeness, ENOBUFS, and failure handling
// ────────────────────────────────────────────────────────────────────────

test("§37.12 / §37.14 (а)-(д): git config & diff.external cannot hide secret in docs/a.md", async () => {
  const cases: Array<{ name: string; setup: (tmp: string, repo: string, env: NodeJS.ProcessEnv) => { env: NodeJS.ProcessEnv; commitArgs?: string[] } }> = [
    {
      name: "(а) local core.bigFileThreshold=1",
      setup: (_t, repo, env) => {
        assert.equal(git(repo, ["config", "core.bigFileThreshold", "1"], env).status, 0);
        return { env };
      },
    },
    {
      name: "(б) include.path core.bigFileThreshold=1",
      setup: (tmp, repo, env) => {
        const inc = join(tmp, "shared-inc.cfg");
        writeFileSync(inc, "[core]\n\tbigFileThreshold = 1\n");
        assert.equal(git(repo, ["config", "include.path", inc], env).status, 0);
        return { env };
      },
    },
    {
      name: "(в) git -c core.bigFileThreshold=1 commit (GIT_CONFIG_PARAMETERS)",
      setup: (_t, _r, env) => ({ env, commitArgs: ["-c", "core.bigFileThreshold=1"] }),
    },
    {
      name: "(г) GIT_CONFIG_COUNT/KEY/VALUE env",
      setup: (_t, _r, env) => ({
        env: {
          ...env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.bigFileThreshold",
          GIT_CONFIG_VALUE_0: "1",
        },
      }),
    },
    {
      name: "(д) diff.external & GIT_EXTERNAL_DIFF printing nothing",
      setup: (tmp, repo, env) => {
        const ext = join(tmp, "ext-diff.sh");
        writeFileSync(ext, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        assert.equal(git(repo, ["config", "diff.external", ext], env).status, 0);
        return { env: { ...env, GIT_EXTERNAL_DIFF: ext } };
      },
    },
  ];

  for (const c of cases) {
    const { tmp, repo, env } = await setupHookRepo("orch-pc-cfg-", "orchestrator");
    const cfg = c.setup(tmp, repo, env);
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs/a.md"), `token=${LEAK_GHP_SECRET}\n`);
    assert.equal(git(repo, ["add", "docs/a.md"], cfg.env).status, 0);
    const args = [...(cfg.commitArgs ?? []), "commit", "-q", "-m", "secret"];
    const r = git(repo, args, cfg.env);
    assert.notEqual(r.status, 0, `${c.name}: expected commit refusal`);
    assert.match(r.stderr, /секрет/, `${c.name}: expected secret finding, got: ${r.stderr}`);
  }
});

test("§37.12 / §37.14 (е)-(з): Binary files on text blob, binary->text transition, allowed non-text transitions", async () => {
  // (е) stub replaces diff --cached -U0 section for text file with "Binary files ... differ" -> patchHidden
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-e-", "executor");
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("--cached") && args.includes("-U0")) {
         process.stdout.write("diff --git a/docs/only.txt b/docs/only.txt\\nindex 0000000..1111111 100644\\nBinary files /dev/null and b/docs/only.txt differ\\n");
         process.exit(0);
       }`,
    );
    stageFiles(repo, env, { "docs/only.txt": "plain text\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /патч скрывает текстовое содержимое/);
    assert.match(r.stderr, /docs\/only\.txt/);
    assertNoForbiddenHints(r.stderr);
  }

  // (ж) binary blob transitioning to text blob -> git prints Binary files differ -> patchHidden
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-zh-", "executor");
    assert.equal(
      stageAndCommit(repo, noRoleEnv, { "docs/data.bin": Buffer.from([0x00, 0x01, 0x02, 0x03]) }).status,
      0,
    );
    const r = stageAndCommit(repo, env, { "docs/data.bin": "now plain ascii text\n" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /патч скрывает текстовое содержимое/);
    assert.match(r.stderr, /docs\/data\.bin/);
  }

  // (з) binary img.png, empty file, git mv without edits, mode change -> NO patchHidden
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-z-", "executor");
    assert.equal(
      stageAndCommit(repo, noRoleEnv, {
        "docs/orig.md": "hello world\n",
        "scripts/run.sh": "#!/bin/sh\necho hi\n",
      }).status,
      0,
    );
    const rBin = stageAndCommit(repo, env, {
      "docs/img.png": Buffer.from([0x89, 0x50, 0x00, 0x01]),
      "docs/empty.txt": "",
    });
    assert.equal(rBin.status, 0, `binary + empty should pass: ${rBin.stderr}`);

    assert.equal(git(repo, ["mv", "docs/orig.md", "docs/moved.md"], env).status, 0);
    const rMv = git(repo, ["commit", "-q", "-m", "mv"], env);
    assert.equal(rMv.status, 0, `git mv should pass: ${rMv.stderr}`);

    chmodSync(join(repo, "scripts/run.sh"), 0o755);
    assert.equal(git(repo, ["add", "scripts/run.sh"], env).status, 0);
    const rMode = git(repo, ["commit", "-q", "-m", "chmod"], env);
    assert.equal(rMode.status, 0, `mode change only should pass: ${rMode.stderr}`);
  }
});

test("§37.12 / §37.14 (и)-(к): commit -a temporary index + raw/cat-file failure refusal", async () => {
  // (и) commit -a reads git's temporary GIT_INDEX_FILE
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-i-", "orchestrator");
    assert.equal(stageAndCommit(repo, noRoleEnv, { "docs/tracked.md": "safe initial\n" }).status, 0);
    writeFileSync(join(repo, "docs/tracked.md"), `modified secret=${LEAK_GHP_SECRET}\n`);
    const r = git(repo, ["commit", "-a", "-q", "-m", "commit-a secret"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /секрет/);
  }

  // (к1) diff --cached --raw fails -> patchFailed
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-k1-", "executor");
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("--raw")) { process.stderr.write("raw err\\n"); process.exit(2); }`,
    );
    stageFiles(repo, env, { "docs/a.md": "ok\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч/);
  }

  // (к2) cat-file failure -> patchFailed
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-k2-", "executor");
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("cat-file")) { process.stderr.write("cat err\\n"); process.exit(2); }`,
    );
    stageFiles(repo, env, { "docs/a.md": "ok\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч/);
  }
});

test("§37.12 / §37.14 (л)-(н): patch failed/signal/ENOBUFS >128 MiB, 200-file git mv, >128 MiB binary, missing leak-scan.ts", async () => {
  // (л1) diff --cached -U0 non-zero exit -> patchFailed, commit not created
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-l1-", "executor");
    const headBefore = git(repo, ["rev-parse", "HEAD"], env).stdout.trim();
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("-U0")) { process.stderr.write("u0 fail\\n"); process.exit(3); }`,
    );
    stageFiles(repo, env, { "docs/a.md": "clean\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч/);
    assertNoForbiddenHints(r.stderr);
    assert.equal(git(repo, ["rev-parse", "HEAD"], env).stdout.trim(), headBefore);
  }

  // (л2) diff --cached -U0 killed by signal -> patchFailed, commit not created
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-l2-", "executor");
    const headBefore = git(repo, ["rev-parse", "HEAD"], env).stdout.trim();
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("-U0")) { process.kill(process.pid, "SIGTERM"); }`,
    );
    stageFiles(repo, env, { "docs/a.md": "clean\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч/);
    assert.equal(git(repo, ["rev-parse", "HEAD"], env).stdout.trim(), headBefore);
  }

  // (л3) diff --cached -U0 > 128 MiB -> patchTooLarge, partial output NOT scanned, commit not created
  {
    const { tmp, hooksDir, repo, env } = await setupHookRepo("orch-pc-l3-", "executor");
    const headBefore = git(repo, ["rev-parse", "HEAD"], env).stdout.trim();
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("-U0")) {
         process.stdout.write("diff --git a/docs/a.md b/docs/a.md\\nnew file mode 100644\\nindex 0000000..1111111\\n--- /dev/null\\n+++ b/docs/a.md\\n@@ -0,0 +1 @@\\n+${LEAK_GHP_SECRET}\\n+");
         const chunk = Buffer.alloc(1024 * 1024, 0x61);
         let i = 0;
         function pump() {
           while (i < 129) {
             i += 1;
             if (!process.stdout.write(chunk)) {
               process.stdout.once("drain", pump);
               return;
             }
           }
           process.stdout.end();
         }
         pump();
         return;
       }`,
    );
    stageFiles(repo, env, { "docs/a.md": "clean\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /превышает 128 МиБ/);
    assert.doesNotMatch(r.stderr, /секрет/);
    assertNoForbiddenHints(r.stderr);
    assert.equal(git(repo, ["rev-parse", "HEAD"], env).stdout.trim(), headBefore);
  }

  // (м1) real git mv of 200 text files -> passes without patchTooLarge or patchHidden
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-m1-", "executor");
    const initial: Record<string, string> = {};
    for (let i = 0; i < 200; i++) initial[`docs/src/f${i}.md`] = `file ${i} content\n`;
    assert.equal(stageAndCommit(repo, noRoleEnv, initial).status, 0);
    mkdirSync(join(repo, "docs/dst"), { recursive: true });
    for (let i = 0; i < 200; i++) {
      assert.equal(git(repo, ["mv", `docs/src/f${i}.md`, `docs/dst/f${i}.md`], env).status, 0);
    }
    const r = git(repo, ["commit", "-q", "-m", "mv 200"], env);
    assert.equal(r.status, 0, `200-file git mv should pass: ${r.stderr}`);
  }

  // (м2) binary file > 128 MiB -> passes without patchTooLarge
  {
    const { repo, env } = await setupHookRepo("orch-pc-m2-", "executor");
    const bigBin = Buffer.alloc(129 * 1024 * 1024, 0);
    const r = stageAndCommit(repo, env, { "docs/huge.bin": bigBin });
    assert.equal(r.status, 0, `>128 MiB binary file should pass: ${r.stderr}`);
  }

  // (н) deleted leak-scan.ts next to hook -> passes (falls back as missing hook scanner)
  {
    const { hooksDir, repo, env } = await setupHookRepo("orch-pc-n-", "executor");
    rmSync(join(hooksDir, "leak-scan.ts"), { force: true });
    const r = stageAndCommit(repo, env, { "docs/a.md": `token=${LEAK_GHP_SECRET}\n` });
    assert.equal(r.status, 0, `missing leak-scan.ts should fail open: ${r.stderr}`);
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.14: renames in staged scan
// ────────────────────────────────────────────────────────────────────────

test("§37.12 / §37.14 (а)-(е): renames in staged scan (--no-renames, diff.renames=true/copies, secret in moved file, R100/C100 stub, arg logger)", async () => {
  for (const cfgMode of ["default", "true", "copies"] as const) {
    const { tmp, hooksDir, repo, noRoleEnv, env } = await setupHookRepo(`orch-pc-ren-${cfgMode}-`, "executor");
    if (cfgMode !== "default") {
      assert.equal(git(repo, ["config", "diff.renames", cfgMode], env).status, 0);
    }
    assert.equal(stageAndCommit(repo, noRoleEnv, { "docs/a.md": "hello line\n" }).status, 0);

    // Log git args for inventory & patch when pre-commit hook runs
    const argsLog = join(tmp, "git-args.log");
    const binDir = makeGitWrapper(
      tmp,
      `appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");`,
      `import { appendFileSync } from "node:fs";`,
    );
    const wrapEnv = { ...env, PATH: `${binDir}:${env.PATH}` };

    // (а) git mv without edit -> passes both hook stub logger and real git commit
    assert.equal(git(repo, ["mv", "docs/a.md", "docs/b.md"], env).status, 0);
    assert.equal(runPreCommitHook(hooksDir, repo, wrapEnv).status, 0);
    const rMv = git(repo, ["commit", "-q", "-m", "mv clean"], env);
    assert.equal(rMv.status, 0, `${cfgMode}: clean mv failed: ${rMv.stderr}`);

    // (б) git mv with edit -> passes both hook stub logger and real git commit
    assert.equal(git(repo, ["mv", "docs/b.md", "docs/c.md"], env).status, 0);
    writeFileSync(join(repo, "docs/c.md"), "hello line\nextra line\n");
    assert.equal(git(repo, ["add", "docs/c.md"], env).status, 0);
    assert.equal(runPreCommitHook(hooksDir, repo, wrapEnv).status, 0);
    const rMvEdit = git(repo, ["commit", "-q", "-m", "mv edit"], env);
    assert.equal(rMvEdit.status, 0, `${cfgMode}: mv+edit failed: ${rMvEdit.stderr}`);

    // (е) check logged args of scan invocations
    const loggedLines = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    const scanDiffCalls = loggedLines.filter(
      (a) => a.includes("diff") && a.includes("--cached") && (a.includes("--raw") || a.includes("-U0")),
    );
    assert.ok(scanDiffCalls.length >= 2);
    for (const call of scanDiffCalls) {
      assert.ok(call.includes("--no-renames"), `expected --no-renames in ${call.join(" ")}`);
      for (const bad of ["-M", "-C", "-B", "--find-renames", "--find-copies", "--find-copies-harder"]) {
        assert.ok(!call.includes(bad), `unexpected ${bad} in ${call.join(" ")}`);
      }
    }
  }

  // (г) git mv of pre-existing file containing secret -> caught on new path!
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-ren-sec-", "executor");
    const unhookedEnv = { ...noRoleEnv, GIT_CONFIG_GLOBAL: "/dev/null" };
    assert.equal(
      stageAndCommit(repo, unhookedEnv, { "docs/old.md": `secret=${LEAK_GHP_SECRET}\n` }).status,
      0,
    );
    assert.equal(git(repo, ["mv", "docs/old.md", "docs/new.md"], env).status, 0);
    const r = git(repo, ["commit", "-q", "-m", "mv secret"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /docs\/new\.md/);
    assert.match(r.stderr, /секрет/);
  }

  // (д) git stub returning R100 or C100 in --raw -> refused (patchFailed), not skipped
  for (const statusCode of ["R100", "C100"]) {
    const { tmp, hooksDir, repo, env } = await setupHookRepo(`orch-pc-ren-${statusCode}-`, "executor");
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("--raw")) {
         process.stdout.write(":100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} ${statusCode}\\0docs/a.md\\0docs/b.md\\0");
         process.exit(0);
       }`,
    );
    stageFiles(repo, env, { "docs/b.md": "ok\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч/);
  }
});

test("§37.11 / §37.12 / §37.14: pre-commit handles typechange T (symlink→file secret, .gitattributes T & mode 120000) and rejects unknown status", async () => {
  // 1) Staged symlink -> regular file with secret (status T, 120000 -> 100644) -> blocked on secret; clean regular -> passes
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-t-sec-", "executor");
    const unhookedEnv = { ...noRoleEnv, GIT_CONFIG_GLOBAL: "/dev/null" };
    mkdirSync(join(repo, "docs"), { recursive: true });
    symlinkSync("target.md", join(repo, "docs/link.md"));
    assert.equal(git(repo, ["add", "docs/link.md"], unhookedEnv).status, 0);
    assert.equal(git(repo, ["commit", "-q", "-m", "add symlink"], unhookedEnv).status, 0);

    rmSync(join(repo, "docs/link.md"));
    writeFileSync(join(repo, "docs/link.md"), `tok=${LEAK_GHP_SECRET}\n`);
    assert.equal(git(repo, ["add", "docs/link.md"], env).status, 0);
    const bad = git(repo, ["commit", "-q", "-m", "symlink to file with secret"], env);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /docs\/link\.md/);
    assert.match(bad.stderr, /секрет/);

    writeFileSync(join(repo, "docs/link.md"), "clean regular content\n");
    assert.equal(git(repo, ["add", "docs/link.md"], env).status, 0);
    const ok = git(repo, ["commit", "-q", "-m", "symlink to clean regular file"], env);
    assert.equal(ok.status, 0, `clean T should pass: ${ok.stderr}`);
  }

  // 2a) .gitattributes regular -> symlink (status T, mode 120000) -> attributesUnsafe (mode-120000)
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-t-attr-sym-", "executor");
    assert.equal(stageAndCommit(repo, noRoleEnv, { ".gitattributes": "* linguist-generated\n" }).status, 0);

    rmSync(join(repo, ".gitattributes"));
    symlinkSync("other", join(repo, ".gitattributes"));
    assert.equal(git(repo, ["add", ".gitattributes"], env).status, 0);
    const r = git(repo, ["commit", "-q", "-m", "typechange .gitattributes to symlink"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /недопустимый \.gitattributes/);
    assert.match(r.stderr, /mode-120000/);
  }

  // 2b) .gitattributes symlink -> unsafe regular file (status T, 120000 -> 100644) -> attributesUnsafe
  {
    const { repo, noRoleEnv, env } = await setupHookRepo("orch-pc-t-attr-reg-", "executor");
    const unhookedEnv = { ...noRoleEnv, GIT_CONFIG_GLOBAL: "/dev/null" };
    symlinkSync("other", join(repo, ".gitattributes"));
    assert.equal(git(repo, ["add", ".gitattributes"], unhookedEnv).status, 0);
    assert.equal(git(repo, ["commit", "-q", "-m", "add symlink .gitattributes"], unhookedEnv).status, 0);

    rmSync(join(repo, ".gitattributes"));
    writeFileSync(join(repo, ".gitattributes"), "* -diff\n");
    assert.equal(git(repo, ["add", ".gitattributes"], env).status, 0);
    const r = git(repo, ["commit", "-q", "-m", "typechange .gitattributes to unsafe file"], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /недопустимый \.gitattributes/);
  }

  // 3) Unknown status (U, X) in git diff --cached --raw -z -> patchFailed
  for (const badStatus of ["U", "X"]) {
    const { tmp, hooksDir, repo, env } = await setupHookRepo(`orch-pc-unk-${badStatus}-`, "executor");
    const binDir = makeGitWrapper(
      tmp,
      `if (args.includes("diff") && args.includes("--raw")) {
         process.stdout.write(":100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} ${badStatus}\\0docs/b.md\\0");
         process.exit(0);
       }`,
    );
    stageFiles(repo, env, { "docs/b.md": "ok\n" });
    const r = runPreCommitHook(hooksDir, repo, { ...env, PATH: `${binDir}:${env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /не удалось построить или разобрать staged-патч/);
  }
});

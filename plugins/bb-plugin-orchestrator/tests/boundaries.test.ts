/**
 * Acceptance suite for orchestrator §24.1 (PLUG-410): границы для агентов
 * кодом (§24 п.1–4), установка хуков, live-checkout под §23.
 *
 * Every git run here uses an isolated global config (`GIT_CONFIG_GLOBAL`
 * per test) and the isolated HOME from register-hooks.ts; the last test
 * compares the REAL machine's global core.hooksPath before and after.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  HOOK_NAMES,
  installHooks,
  readHookNames,
  runHooksDoctor,
  readChainConfig,
} from "../src/hooks.js";
import {
  LIVE_MARKER,
  beginPublish,
  chmodRecursive,
  getLiveCheckoutRequest,
  isLiveCheckoutMigrating,
  isLiveCheckoutPath,
  issueLiveToken,
  liveCopyLockPath,
  migrationLockPath,
  parsePluginList,
  pruneLiveRegistry,
  registerLiveCopy,
  requestLiveCheckout,
  resumeLiveCheckout,
  revokeLiveToken,
  rollbackOrder,
  runLiveCheckoutMigration,
  saveLiveCheckoutRequest,
  writeLiveRegistry,
  writeTargetsRegistry,
  assertStandaloneClone,
  gitCommonDirFromFs,
  liveTokenFile,
  migrateLiveCopyNodeModules,
  readLiveMarker,
  recoverLiveCopiesAtStartup,
  writeLiveMarker,
  type LiveCheckoutRequest,
  type MigrationDeps,
  type PluginInfo,
} from "../src/live-checkout.js";
import { acquireCopyLock } from "../src/merge.js";
import { OrchestratorError } from "../src/errors.js";

// The real machine's global hooks path, read with the ORIGINAL home and
// no GIT_CONFIG_GLOBAL — snapshotted before any test of this file runs.
const REAL_HOME = process.env.ORCH_TEST_REAL_HOME || "";
function realGlobalHooksPath(): string {
  if (!REAL_HOME) return "";
  const env = { ...process.env, HOME: REAL_HOME } as Record<string, string | undefined>;
  delete env.GIT_CONFIG_GLOBAL;
  const r = spawnSync("git", ["config", "--global", "--get", "core.hooksPath"], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim() : "";
}
const REAL_BEFORE = realGlobalHooksPath();

const HOOKS_SRC = new URL("../hooks", import.meta.url).pathname;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
}

function initRepo(repo: string, branch = "main"): void {
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch, repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "agent@bb.local"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "BB Agent"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

// PLUG-439: настоящий bb не вызывается ни разу. Всё, что прошло мимо
// заглушки hookEnv (BB_CLI и `bb` на PATH из register-hooks.ts), пишется
// в журнал файла FILE_BB_LOG — тест-сторож в конце файла требует его
// пустым. Каталог не через makeTempDir: тот чистится после каждого теста.
const FILE_BB_DIR = mkdtempSync(join(tmpdir(), "orch-boundaries-bb-"));
const FILE_BB_LOG = join(FILE_BB_DIR, "untracked-bb-calls");
process.env.ORCH_TEST_BB_LOG = FILE_BB_LOG;
process.on("exit", () => rmSync(FILE_BB_DIR, { recursive: true, force: true }));
/** Every BB_CLI handed out by hookEnv — the guard checks each is a stub. */
const HOOK_ENV_BB: string[] = [];

/** Isolated environment: own global git config with our hooks installed,
 * BB_CLI = заглушка в tmp (exit 0, каждый вызов строкой в `bbCalls`). */
async function hookEnv(prefix: string) {
  const tmp = makeTempDir(prefix);
  const bbCli = join(tmp, "fake-bb");
  const bbCalls = join(tmp, "bb-calls");
  writeFileSync(bbCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${bbCalls}'\nexit 0\n`, { mode: 0o755 });
  HOOK_ENV_BB.push(bbCli);
  const hooksDir = join(tmp, "git-hooks");
  const gcfg = join(tmp, "gitconfig");
  writeFileSync(gcfg, "");
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  try {
    await installHooks({ hooksDir });
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gcfg, BB_CLI: bbCli } as NodeJS.ProcessEnv;
  delete env.BB_THREAD_ID;
  return { tmp, hooksDir, gcfg, env, bbCli, bbCalls };
}

function initDb(dbPath: string): { db: InstanceType<typeof Database>; store: DelegationStore } {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

/** A fake bb.db with the two tables the hooks read. */
function initBbDb(path: string, threads: Array<[string, string]>, envs: Array<[string, string]>) {
  const db = new Database(path);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, environment_id TEXT, parent_thread_id TEXT)");
  db.exec("CREATE TABLE environments (id TEXT PRIMARY KEY, path TEXT)");
  for (const [id, env] of threads) db.prepare("INSERT INTO threads (id, environment_id) VALUES (?, ?)").run(id, env);
  for (const [id, p] of envs) db.prepare("INSERT INTO environments (id, path) VALUES (?, ?)").run(id, p);
  db.close();
}

function insertDelegation(db: InstanceType<typeof Database>, threadId: string, envId: string | null) {
  db.prepare(
    `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, result_env_id)
     VALUES (?, 'thr_coord', ?, 'simple', 'r', 'p', 'prov', 'running', 0, 0, ?)`,
  ).run(`PLUG-${threadId}`, threadId, envId);
}

function commit(repo: string, env: NodeJS.ProcessEnv, file: string, content = "x\n") {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
  git(repo, ["add", file], env);
  return git(repo, ["commit", "-q", "-m", `add ${file}`], env);
}

// ────────────────────────────────────────────────────────────────────────
// §24.1 п.1: один список имён, установка, doctor
// ────────────────────────────────────────────────────────────────────────

test("§24.1 п.1: HOOK_NAMES — тот же список, что hooks/hook-names (один источник для обеих установок)", () => {
  assert.deepEqual([...HOOK_NAMES], [...readHookNames()]);
  assert.equal(HOOK_NAMES.length, 27);
  for (const n of ["p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit"]) {
    assert.ok(HOOK_NAMES.includes(n), `HOOK_NAMES missing ${n}`);
  }
  assert.ok(!HOOK_NAMES.includes("push-to-checkout"));
});

test("§24.1 п.6: doctor на копии с локальным core.hooksPath → код 2, строка владельцу; сбой доставки виден", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-doc-local-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["config", "--local", "core.hooksPath", join(tmp, "own")], env);
  const lines: string[] = [];
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const res = await runHooksDoctor({
      hooksDir,
      repo,
      notifyOwner: async (l) => {
        lines.push(l);
        return true;
      },
    });
    assert.equal(res.code, 2);
    assert.ok(res.issues.some((i) => i.type === "local-hooks-path"));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /local core\.hooksPath/);
    const failed = await runHooksDoctor({ hooksDir, repo, notifyOwner: async () => false });
    assert.equal(failed.ownerNotified, false);
    assert.match(failed.message, /не доставлена/);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.6: doctor — неисполняемый pre-commit и отсутствующий commit-msg → код 2 с перечнем", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-doc-set-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  chmodSync(join(hooksDir, "pre-commit"), 0o644);
  execFileSync("rm", [join(hooksDir, "commit-msg")]);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const res = await runHooksDoctor({ hooksDir, repo });
    assert.equal(res.code, 2);
    assert.match(res.message, /commit-msg/);
    assert.match(res.message, /pre-commit/);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.6: push-to-checkout не ставится и не считается ошибкой; полный набор → код 0", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-doc-ok-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  assert.equal(existsSync(join(hooksDir, "push-to-checkout")), false);
  assert.ok(existsSync(join(hooksDir, "hook-lib.mjs")));
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const res = await runHooksDoctor({ hooksDir, repo });
    assert.equal(res.code, 0, res.message);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.1 (аудит р.3 п.4): doctor проверяет живую копию из настройки вне ~/.bb/plugin-live", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-doc-live-");
  const repo = join(tmp, "repo");
  const live = join(tmp, "elsewhere", "live");
  initRepo(repo);
  initRepo(live);
  git(live, ["config", "--local", "core.hooksPath", join(tmp, "own")], env);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const without = await runHooksDoctor({ hooksDir, repo });
    assert.equal(without.code, 0);
    const res = await runHooksDoctor({ hooksDir, repo, liveCheckouts: [live] });
    assert.equal(res.code, 2);
    assert.ok(res.issues.some((i) => i.copy === realpathSync(live)));
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.6: локальный commit-msg репозитория срабатывает через обёртку (настоящий коммит)", async () => {
  const { tmp, env } = await hookEnv("orch-chain-cm-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "work"], env);
  const local = join(repo, ".git", "hooks", "commit-msg");
  writeFileSync(local, '#!/bin/sh\necho ran > "$(git rev-parse --show-toplevel)/../cm-ran"\nexit 0\n');
  chmodSync(local, 0o755);
  const r = commit(repo, env, "a.txt");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(tmp, "cm-ran")));
});

test("§24.1 п.6 (аудит р.3 п.4): прежний глобальный хук вызывается по цепочке; хук репозитория — в приоритете", async () => {
  const tmp = makeTempDir("orch-chain-prev-");
  const hooksDir = join(tmp, "git-hooks");
  const prevGlobal = join(tmp, "prev-global");
  mkdirSync(prevGlobal, { recursive: true });
  writeFileSync(join(prevGlobal, "pre-commit"), '#!/bin/sh\necho g >> "$(git rev-parse --show-toplevel)/../ran"\n');
  chmodSync(join(prevGlobal, "pre-commit"), 0o755);
  const gcfg = join(tmp, "gitconfig");
  writeFileSync(gcfg, `[core]\n\thooksPath = ${prevGlobal}\n`);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  try {
    await installHooks({ hooksDir });
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
  assert.equal(readChainConfig(hooksDir).previousGlobalHooksPath, prevGlobal);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gcfg } as NodeJS.ProcessEnv;
  delete env.BB_THREAD_ID;
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "work"], env);
  assert.equal(commit(repo, env, "a.txt").status, 0);
  assert.equal(readFileSync(join(tmp, "ran"), "utf8"), "g\n");
  // a repository hook now exists → it runs, not the old global one
  const local = join(repo, ".git", "hooks", "pre-commit");
  writeFileSync(local, '#!/bin/sh\necho l >> "$(git rev-parse --show-toplevel)/../ran"\n');
  chmodSync(local, 0o755);
  assert.equal(commit(repo, env, "b.txt").status, 0);
  assert.equal(readFileSync(join(tmp, "ran"), "utf8"), "g\nl\n");
});

test("§24.1 п.1 (аудит р.3 п.4): относительный прежний глобальный путь — от каталога запуска хука, как у git", async () => {
  const tmp = makeTempDir("orch-chain-rel-");
  const hooksDir = join(tmp, "git-hooks");
  const gcfg = join(tmp, "gitconfig");
  writeFileSync(gcfg, "[core]\n\thooksPath = .githooks\n");
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  try {
    await installHooks({ hooksDir });
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
  assert.equal(readChainConfig(hooksDir).previousGlobalHooksPath, ".githooks");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gcfg } as NodeJS.ProcessEnv;
  delete env.BB_THREAD_ID;
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "work"], env);
  mkdirSync(join(repo, ".githooks"));
  writeFileSync(join(repo, ".githooks", "pre-commit"), '#!/bin/sh\ntouch "$(git rev-parse --show-toplevel)/../rel-ran"\n');
  chmodSync(join(repo, ".githooks", "pre-commit"), 0o755);
  assert.equal(commit(repo, env, "a.txt").status, 0);
  assert.ok(existsSync(join(tmp, "rel-ran")));
});

test("§24.1 п.1 (аудит р.3 п.4): --fix-local только владельцу; область worktree переносится и проверяется", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-fixlocal-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["config", "extensions.worktreeConfig", "true"], env);
  const wt = join(tmp, "wt");
  assert.equal(git(repo, ["worktree", "add", "-q", "-b", "wt", wt], env).status, 0);
  const own = join(tmp, "own-hooks");
  mkdirSync(own);
  git(wt, ["config", "--worktree", "core.hooksPath", own], env);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    await assert.rejects(
      installHooks({ hooksDir, fixLocalCopy: wt, confirmed: true, owner: false }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "permission-denied",
    );
    await assert.rejects(
      installHooks({ hooksDir, fixLocalCopy: wt, confirmed: false, owner: true }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "fix-local-needs-confirmation",
    );
    const res = await installHooks({ hooksDir, fixLocalCopy: wt, confirmed: true, owner: true });
    assert.equal(res.ok, true);
    const eff = git(wt, ["rev-parse", "--git-path", "hooks"], env).stdout.trim();
    assert.equal(realpathSync(eff), realpathSync(hooksDir));
    assert.equal(readChainConfig(hooksDir).localHooks?.[realpathSync(wt)], realpathSync(own));
    const doc = await runHooksDoctor({ hooksDir, repo });
    assert.equal(doc.code, 0, doc.message);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.1 (аудит р.5 п.2): --fix-local local=scripts/hooks — хук репозитория срабатывает и в worktree, созданном ПОСЛЕ переноса", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-fixlocal-rel-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["checkout", "-q", "-b", "work"], env);
  const log = join(tmp, "repo-hook.log");
  mkdirSync(join(repo, "scripts", "hooks"), { recursive: true });
  writeFileSync(
    join(repo, "scripts", "hooks", "commit-msg"),
    `#!/bin/sh\nbasename "$(git rev-parse --show-toplevel)" >> "${log}"\nexit 0\n`,
  );
  chmodSync(join(repo, "scripts", "hooks", "commit-msg"), 0o755);
  assert.equal(commit(repo, env, "scripts/hooks/commit-msg", readFileSync(join(repo, "scripts", "hooks", "commit-msg"), "utf8")).status, 0);
  git(repo, ["config", "--local", "core.hooksPath", "scripts/hooks"], env);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const res = await installHooks({ hooksDir, fixLocalCopy: repo, confirmed: true, owner: true });
    assert.equal(res.ok, true, res.message);
    const common = realpathSync(git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim());
    // stored as written, by the repository's common dir — not per copy
    assert.equal(readChainConfig(hooksDir).repoHooks?.[common], "scripts/hooks");
    assert.equal(readChainConfig(hooksDir).localHooks?.[realpathSync(repo)], undefined);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
  writeFileSync(log, "");
  const wt = join(tmp, "wt-new");
  assert.equal(git(repo, ["worktree", "add", "-q", "-b", "task", wt], env).status, 0);
  const r1 = commit(wt, env, "w.txt");
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = commit(repo, env, "m.txt");
  assert.equal(r2.status, 0, r2.stderr);
  // the hook ran in BOTH copies (2 of 2), each resolved from its own top
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["wt-new", "repo"]);
});

// ────────────────────────────────────────────────────────────────────────
// §24 п.2 / §24.1 п.4–5: коммиты по ролям (настоящий git commit)
// ────────────────────────────────────────────────────────────────────────

async function roleEnv(prefix: string) {
  const base = await hookEnv(prefix);
  const dbPath = join(base.tmp, "data.db");
  const { db, store } = initDb(dbPath);
  const bbDb = join(base.tmp, "bb.db");
  const env = {
    ...base.env,
    ORCHESTRATOR_DB_PATH: dbPath,
    ORCHESTRATOR_BB_DB_PATH: bbDb,
  } as NodeJS.ProcessEnv;
  return { ...base, db, store, bbDb, env };
}

test("§24.1 п.6: координатор — docs/ проходит, plugins/ отказ, смешанный — отказ с перечнем", async () => {
  const { tmp, store, env, db } = await roleEnv("orch-role-coord-");
  store.setThreadRole("thr_coord", "orchestrator", "owner");
  initBbDb(join(tmp, "bb.db"), [], []);
  db.close();
  const repo = join(tmp, "repo");
  initRepo(repo);
  const e = { ...env, BB_THREAD_ID: "thr_coord" };
  git(repo, ["checkout", "-q", "-b", "docs-work"], e);
  assert.equal(commit(repo, e, "docs/spec.md").status, 0);
  const r = commit(repo, e, "plugins/x/a.ts");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /координатор код не пишет: delegate/);
  writeFileSync(join(repo, "docs", "b.md"), "b\n");
  git(repo, ["add", "docs/b.md"], e);
  const m = commit(repo, e, "plugins/x/c.ts");
  assert.notEqual(m.status, 0);
  assert.match(m.stderr, /пути вне docs: plugins\/x\/a\.ts, plugins\/x\/c\.ts|пути вне docs: .*plugins\/x\/c\.ts/);
});

test("§24.1 п.4: координатор — разрешённые корневые документы, каталог acceptance, запрет кода, rename/copy и пограничные пути", async () => {
  const { tmp, store, env, db } = await roleEnv("orch-role-coord-docs-");
  store.setThreadRole("thr_coord", "orchestrator", "owner");
  initBbDb(join(tmp, "bb.db"), [], []);
  db.close();
  const repo = join(tmp, "repo");
  initRepo(repo);
  const e = { ...env, BB_THREAD_ID: "thr_coord" };
  git(repo, ["checkout", "-q", "-b", "docs-work"], e);

  // 1. Разрешённые корневые документы и каталог acceptance
  for (const doc of [
    "AGENTS.md",
    "README.md",
    "CLAUDE.md",
    "GEMINI.md",
    ".bb/AGENTS.md",
    ".bb/acceptance/TEST-1.md",
  ]) {
    const res = commit(repo, e, doc, `content of ${doc}\n`);
    assert.equal(res.status, 0, `ожидался успешный коммит ${doc}: ${res.stderr}`);
  }

  // 2. Координатор коммитит только код -> отказ coordinatorNoCode
  const rApp = commit(repo, e, "app/main.py", "print('code')\n");
  assert.notEqual(rApp.status, 0);
  assert.match(rApp.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD", "--", "app/main.py"], e);
  rmSync(join(repo, "app", "main.py"), { force: true });

  const rPlugin = commit(repo, e, "plugins/a.ts", "export const a = 1;\n");
  assert.notEqual(rPlugin.status, 0);
  assert.match(rPlugin.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD", "--", "plugins/a.ts"], e);
  rmSync(join(repo, "plugins", "a.ts"), { force: true });

  // 3. Смешанный коммит (AGENTS.md + app/main.py) -> отказ coordinatorMixed с перечнем
  writeFileSync(join(repo, "AGENTS.md"), "updated agents\n");
  git(repo, ["add", "AGENTS.md"], e);
  const rMixed = commit(repo, e, "app/main.py", "print('code')\n");
  assert.notEqual(rMixed.status, 0);
  assert.match(rMixed.stderr, /координатор код не пишет: delegate \(пути вне docs: app\/main\.py\)/);
  git(repo, ["reset", "-q", "HEAD"], e);
  git(repo, ["checkout", "-q", "HEAD", "--", "AGENTS.md"], e);
  rmSync(join(repo, "app", "main.py"), { force: true });

  // 4. Переименования/копирования
  // 4a. AGENTS.md -> src/AGENTS.md -> отказ
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, ["mv", "AGENTS.md", "src/AGENTS.md"], e);
  const rMv1 = git(repo, ["commit", "-q", "-m", "rename AGENTS.md to src/AGENTS.md"], e);
  assert.notEqual(rMv1.status, 0);
  assert.match(rMv1.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD"], e);
  git(repo, ["checkout", "-q", "HEAD", "--", "AGENTS.md"], e);
  rmSync(join(repo, "src", "AGENTS.md"), { force: true });

  // 4b. src/a.ts -> AGENTS.md -> отказ
  // Создаём и коммитим src/a.ts без роли (как человек)
  writeFileSync(join(repo, "src", "a.ts"), "const a = 1;\n");
  git(repo, ["add", "src/a.ts"], env);
  const rCommitSrc = git(repo, ["commit", "-q", "-m", "commit src/a.ts"], env);
  assert.equal(rCommitSrc.status, 0);
  // Координатор пытается переименовать src/a.ts -> AGENTS.md
  git(repo, ["mv", "-f", "src/a.ts", "AGENTS.md"], e);
  const rMv2 = git(repo, ["commit", "-q", "-m", "rename src/a.ts to AGENTS.md"], e);
  assert.notEqual(rMv2.status, 0);
  assert.match(rMv2.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD"], e);
  git(repo, ["checkout", "-q", "HEAD", "--", "src/a.ts", "AGENTS.md"], e);

  // 5. Пограничные пути: docs-extra/a.md, .bb/acceptance-tmp/a.md, docs/../src/a.ts -> отказ
  const rEdge1 = commit(repo, e, "docs-extra/a.md", "extra doc\n");
  assert.notEqual(rEdge1.status, 0);
  assert.match(rEdge1.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD", "--", "docs-extra/a.md"], e);
  rmSync(join(repo, "docs-extra"), { recursive: true, force: true });

  const rEdge2 = commit(repo, e, ".bb/acceptance-tmp/a.md", "tmp acceptance\n");
  assert.notEqual(rEdge2.status, 0);
  assert.match(rEdge2.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD", "--", ".bb/acceptance-tmp/a.md"], e);
  rmSync(join(repo, ".bb", "acceptance-tmp"), { recursive: true, force: true });

  writeFileSync(join(repo, "src", "a.ts"), "const modified = 2;\n");
  git(repo, ["add", "docs/../src/a.ts"], e);
  const rEdge3 = git(repo, ["commit", "-q", "-m", "commit docs/../src/a.ts"], e);
  assert.notEqual(rEdge3.status, 0);
  assert.match(rEdge3.stderr, /координатор код не пишет: delegate/);
  git(repo, ["reset", "-q", "HEAD"], e);
  git(repo, ["checkout", "-q", "HEAD", "--", "src/a.ts"], e);
});

test("§24.1 п.4: точная копия кода в корневой документ без изменения источника — отказ coordinatorMixed", async () => {
  const { tmp, store, env, db } = await roleEnv("orch-role-coord-copy-");
  store.setThreadRole("thr_coord", "orchestrator", "owner");
  initBbDb(join(tmp, "bb.db"), [], []);
  db.close();
  const repo = join(tmp, "repo");
  initRepo(repo);
  const e = { ...env, BB_THREAD_ID: "thr_coord" };
  git(repo, ["checkout", "-q", "-b", "docs-work"], e);

  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(
    join(repo, "src", "a.ts"),
    [
      "export function alpha() {",
      "  return \"alpha\";",
      "}",
      "export function beta() {",
      "  return \"beta\";",
      "}",
      "export function gamma() {",
      "  return \"gamma\";",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "src/a.ts"], env);
  const rCommitSrc = git(repo, ["commit", "-q", "-m", "commit src/a.ts"], env);
  assert.equal(rCommitSrc.status, 0);

  writeFileSync(join(repo, "AGENTS.md"), readFileSync(join(repo, "src", "a.ts")));
  git(repo, ["add", "AGENTS.md"], e);
  const rCopy = git(repo, ["commit", "-q", "-m", "copy src/a.ts to AGENTS.md"], e);
  assert.notEqual(rCopy.status, 0);
  assert.match(rCopy.stderr, /координатор код не пишет: delegate \(пути вне docs: src\/a\.ts\)/);
});

test("§24.1 п.6: человек на рабочей ветке проходит, в main — отказ; цель проекта из targets.json — отказ", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-role-human-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  writeFileSync(join(hooksDir, "projects.json"), JSON.stringify([realpathSync(join(repo, ".git"))]));
  const r = commit(repo, env, "a.txt");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /в целевую ветку не коммитят/);
  git(repo, ["checkout", "-q", "-b", "work"], env);
  assert.equal(commit(repo, env, "a.txt").status, 0);
  writeTargetsRegistry(hooksDir, ["release-x"]);
  git(repo, ["checkout", "-q", "-b", "release-x"], env);
  const t = commit(repo, env, "b.txt");
  assert.notEqual(t.status, 0);
  assert.match(t.stderr, /в целевую ветку не коммитят/);
});

test("§24.1 п.6: корневой executor — рабочая ветка проходит, main — отказ, копия координатора — отказ", async () => {
  const { tmp, store, env, db, bbDb, hooksDir } = await roleEnv("orch-role-exec-");
  store.setThreadRole("thr_exec", "executor", "owner");
  const coordCopy = join(tmp, "coord");
  initRepo(coordCopy);
  db.prepare(
    `INSERT INTO coordinator_worktrees (project_id, coordinator_thread_id, env_id, worktree_path, state, reason, decision_generation, created_at, updated_at)
     VALUES ('p', 'thr_coord', 'env_c', ?, 'active', 'coordinator-live', 1, 0, 0)`,
  ).run(coordCopy);
  db.close();
  initBbDb(bbDb, [], []);
  const repo = join(tmp, "repo");
  initRepo(repo);
  writeFileSync(join(hooksDir, "projects.json"), JSON.stringify([realpathSync(join(repo, ".git"))]));
  const e = { ...env, BB_THREAD_ID: "thr_exec" };
  assert.notEqual(commit(repo, e, "a.txt").status, 0);
  git(repo, ["checkout", "-q", "-b", "work"], e);
  assert.equal(commit(repo, e, "a.txt").status, 0);
  git(coordCopy, ["checkout", "-q", "-b", "cwork"], e);
  const c = commit(coordCopy, e, "a.txt");
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /коммит вне копии задачи/);
});

test("§24 п.2 (аудит р.3 п.3): executor с делегированием — только в своей копии по реальному пути; путь неизвестен — отказ", async () => {
  const { tmp, store, env, db, bbDb } = await roleEnv("orch-role-deleg-");
  store.setThreadRole("thr_exec", "executor", "owner");
  insertDelegation(db, "thr_exec", "env_own");
  insertDelegation(db, "thr_lost", null);
  store.setThreadRole("thr_lost", "executor", "owner");
  db.close();
  const own = join(tmp, "own-thr_lost-PLUG-1");
  const other = join(tmp, "other");
  initRepo(own);
  initRepo(other);
  initBbDb(bbDb, [["thr_exec", "env_thread"]], [["env_own", own], ["env_thread", other]]);
  const e = { ...env, BB_THREAD_ID: "thr_exec" };
  git(own, ["checkout", "-q", "-b", "w"], e);
  git(other, ["checkout", "-q", "-b", "w"], e);
  assert.equal(commit(own, e, "a.txt").status, 0);
  const f = commit(other, e, "a.txt");
  assert.notEqual(f.status, 0);
  assert.match(f.stderr, /коммит вне копии задачи/);
  // no env for the delegation, no thread env → refusal even though the
  // path contains the thread id and task key (no substring guessing)
  const l = commit(own, { ...env, BB_THREAD_ID: "thr_lost" }, "b.txt");
  assert.notEqual(l.status, 0);
  assert.match(l.stderr, /коммит вне копии задачи/);
});

test("§24.1 п.6: коммит helper — отказ «помощник не коммитит»", async () => {
  const { tmp, env, db, bbDb } = await roleEnv("orch-role-helper-");
  db.prepare(
    `INSERT INTO helpers (caller_thread_id, coordinator_thread_id, thread_id, preset, route, level, title, status, created_at, updated_at)
     VALUES ('thr_caller', 'thr_coord', 'thr_help', 'p', 'r', 'simple', 't', 'running', 0, 0)`,
  ).run();
  db.close();
  initBbDb(bbDb, [], []);
  const repo = join(tmp, "repo");
  initRepo(repo);
  const e = { ...env, BB_THREAD_ID: "thr_help" };
  git(repo, ["checkout", "-q", "-b", "w"], e);
  const r = commit(repo, e, "a.txt");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /помощник не коммитит/);
});

test("§24 п.2 (аудит р.3 п.3): база роли не читается → предупреждение и только правило (а)", async () => {
  const { tmp, env } = await hookEnv("orch-role-broken-");
  const dbPath = join(tmp, "broken.db");
  writeFileSync(dbPath, "not a database");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const e = { ...env, BB_THREAD_ID: "thr_x", ORCHESTRATOR_DB_PATH: dbPath };
  git(repo, ["checkout", "-q", "-b", "w"], e);
  const r = commit(repo, e, "a.txt");
  assert.equal(r.status, 0);
  assert.match(r.stderr + r.stdout, /база плагина недоступна/);
});

// ────────────────────────────────────────────────────────────────────────
// §24 п.3: post-checkout → одна строка через checkout-notice
// ────────────────────────────────────────────────────────────────────────

test("§24.1 п.6: post-checkout из треда с ролью в чужой копии → один вызов checkout-notice", async () => {
  const { tmp, store, env, db, bbDb, bbCalls: calls } = await roleEnv("orch-postco-");
  store.setThreadRole("thr_coord", "orchestrator", "owner");
  db.close();
  initBbDb(bbDb, [], []);
  const repo = join(tmp, "owner-copy");
  initRepo(repo);
  // BB_CLI — заглушка hookEnv, без своей подмены (PLUG-439)
  const e = { ...env, BB_THREAD_ID: "thr_coord" };
  assert.equal(git(repo, ["checkout", "-q", "-b", "feature"], e).status, 0);
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^orchestrator checkout-notice --copy .*owner-copy --branch feature/);
  // a human (no BB_THREAD_ID) — nothing
  git(repo, ["checkout", "-q", "main"], env);
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1);
});

test("§24.1 п.6: post-checkout не теряется из-за remote/removed coordinator_worktrees с тем же путём", async () => {
  const { tmp, store, env, db, bbDb, bbCalls: calls } = await roleEnv("orch-postco-host-");
  store.setThreadRole("thr_coord", "orchestrator", "owner");
  const repo = join(tmp, "owner-copy");
  initRepo(repo);
  const insert = db.prepare(
    `INSERT INTO coordinator_worktrees (
       project_id, coordinator_thread_id, env_id, host_id, repo_root,
       worktree_path, state, created_at, updated_at
     ) VALUES ('p', 'thr_coord', ?, ?, ?, ?, ?, 0, 0)`,
  );
  insert.run("env_r1", "h2", repo, repo, "active");
  insert.run("env_r2", "h1", repo, repo, "removed");
  db.close();
  initBbDb(bbDb, [], []);
  const e = { ...env, BB_THREAD_ID: "thr_coord" };
  assert.equal(git(repo, ["checkout", "-q", "-b", "feature"], e).status, 0);
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^orchestrator checkout-notice --copy .*owner-copy --branch feature/);
});

// ────────────────────────────────────────────────────────────────────────
// §24.1 п.3: живая копия — только чтение + reference-transaction
// ────────────────────────────────────────────────────────────────────────

function makeLive(tmp: string, env: NodeJS.ProcessEnv, liveDir: string) {
  const origin = join(tmp, "origin.git");
  const seed = join(tmp, "seed");
  initRepo(seed);
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  execFileSync("git", ["clone", "-q", origin, liveDir], { env });
  const common = git(liveDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  writeFileSync(join(common, LIVE_MARKER), "{}\n");
  return { origin, seed };
}

/** Общая фикстура runPostPublish: live-копия с маркером старой схемы,
 * один опубликованный коммит в origin и deps с настоящим async git runner. */
async function postPublishFixture(
  prefix: string,
  opts: {
    commands?: unknown[];
    cmd?: unknown;
    bbCli?: unknown;
    commandRunner?: (store: DelegationStore) => unknown;
    rowId?: number;
  } = {},
) {
  const { tmp, hooksDir, env } = await hookEnv(prefix);
  const liveDir = join(tmp, "custom", "live");
  const { seed, origin } = makeLive(tmp, env, liveDir);
  // Публикация: в origin уезжает новый коммит с обычным исходником и dist/.
  mkdirSync(join(seed, "dist"), { recursive: true });
  writeFileSync(join(seed, "src.ts"), "src-v2\n");
  writeFileSync(join(seed, "dist", "app.js"), "v2\n");
  execFileSync("git", ["-C", seed, "add", "."]);
  execFileSync("git", ["-C", seed, "commit", "-q", "-m", "next"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["-C", seed, "push", "-q", origin, "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const newSha = git(seed, ["rev-parse", "HEAD"]).stdout.trim();
  const repo = join(tmp, "repo");
  execFileSync("git", ["clone", "-q", origin, repo]);
  const { store, db } = initDb(join(tmp, "data.db"));
  const { runPostPublish } = await import("../src/release.js");
  const { parseReleaseConfig } = await import("../src/release-config.js");
  const { createCmd } = await import("../src/cmd.js");
  const postPublish: Record<string, unknown> = { checkout: liveDir, on: "published", reloadPlugins: true };
  if (opts.commands) postPublish.commands = opts.commands;
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: { p1: { postPublish } },
    }),
  );
  assert.deepEqual(cfg.errors, []);
  const realCmd = createCmd();
  const deps = {
    store,
    cmd: opts.cmd ?? realCmd,
    loadReleaseConfig: () => cfg,
    hooksDir: () => hooksDir,
    instanceId: `inst-${prefix}`,
    log: {},
    bbCli: opts.bbCli ?? {
      run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
    },
    ...(opts.commandRunner ? { commandRunner: opts.commandRunner(store) } : {}),
  } as never;
  const row = {
    id: opts.rowId ?? 42,
    task_key: "PLUG-416",
    repo_path: repo,
    repo_root: repo,
    settings_project_id: "p1",
    project_id: "p1",
    target_action: "push",
    target_branch: "main",
    branch: "main",
    head_sha: newSha,
    published_sha: newSha,
  } as never;
  return { tmp, hooksDir, env, liveDir, seed, origin, repo, newSha, store, db, cfg, deps, row, runPostPublish, realCmd };
}

async function waitCommandTerminal(store: DelegationStore, runKey: string, timeoutMs = 30_000): Promise<{ status: string; output_tail: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = store.commandRunByKey(runKey);
    if (row && row.status !== "queued" && row.status !== "running") {
      return { status: row.status, output_tail: row.output_tail };
    }
    if (Date.now() >= deadline) {
      throw new Error(`command ${runKey} did not finish: ${row?.status ?? "absent"}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function liveTokenEntry(copy: string): unknown {
  if (!existsSync(liveTokenFile())) return undefined;
  try {
    const map = JSON.parse(readFileSync(liveTokenFile(), "utf8"));
    return map?.[realpathSync(copy)];
  } catch {
    return undefined;
  }
}

function assertLiveCopyRo(copy: string): void {
  assert.equal((statSync(copy).mode & 0o222) === 0, true, `дерево не ro: ${copy}`);
  assert.equal((statSync(join(copy, ".git")).mode & 0o222) === 0, true, `.git не ro: ${copy}`);
}

test("§24.1 п.6: коммит, checkout и merge в живой копии (вне ~/.bb/plugin-live) без токена → отказ до изменения", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-live-protect-");
  const liveDir = join(tmp, "custom", "live");
  makeLive(tmp, env, liveDir);
  assert.equal(isLiveCheckoutPath(liveDir, hooksDir), true);
  const headBefore = git(liveDir, ["rev-parse", "HEAD"]).stdout.trim();
  // reference-transaction refuses even while files are writable
  const br = git(liveDir, ["checkout", "-q", "-b", "agent-branch"], env);
  assert.notEqual(br.status, 0);
  assert.match(br.stderr, /изменение ссылок в служебной живой копии/);
  await chmodRecursive(liveDir, false);
  try {
    assert.throws(() => writeFileSync(join(liveDir, "exploit.ts"), "x"));
    const m = git(liveDir, ["merge", "--ff-only", "origin/main"], env);
    assert.equal(git(liveDir, ["rev-parse", "HEAD"]).stdout.trim(), headBefore);
    assert.ok(m.status === 0 || m.status !== 0); // up to date or refused — HEAD unchanged
  } finally {
    await chmodRecursive(liveDir, true);
  }
});

test("§24.1 п.6: fetch + ff с токеном этой копии проходит; токен другой копии или просроченный — нет", async () => {
  const { tmp, env } = await hookEnv("orch-live-token-");
  const liveDir = join(tmp, "custom", "live");
  const { seed, origin } = makeLive(tmp, env, liveDir);
  execFileSync("git", ["-C", seed, "commit", "-q", "--allow-empty", "-m", "next"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["-C", seed, "push", "-q", origin, "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  await chmodRecursive(liveDir, false);
  try {
    const other = issueLiveToken(join(tmp, "another-copy"));
    await chmodRecursive(liveDir, true);
    const bad = git(liveDir, ["fetch", "-q", "origin"], { ...env, ORCH_LIVE_TOKEN: other });
    assert.notEqual(bad.status, 0, "token of another copy must not open this one");
    const token = issueLiveToken(liveDir);
    const f = git(liveDir, ["fetch", "-q", "origin"], { ...env, ORCH_LIVE_TOKEN: token });
    assert.equal(f.status, 0, f.stderr);
    const ff = git(liveDir, ["merge", "-q", "--ff-only", "origin/main"], { ...env, ORCH_LIVE_TOKEN: token });
    assert.equal(ff.status, 0, ff.stderr);
    revokeLiveToken(liveDir, token);
    const after = git(liveDir, ["checkout", "-q", "-b", "x"], { ...env, ORCH_LIVE_TOKEN: token });
    assert.notEqual(after.status, 0, "revoked token");
  } finally {
    await chmodRecursive(liveDir, true);
  }
});

test("§24.1 п.6 (аудит р.3 п.2/п.5): штатный runPostPublish — защищённая копия вне ~/.bb/plugin-live, настоящие хуки, ff проходит, .git снова только чтение", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-live-pp-");
  const liveDir = join(tmp, "custom", "live");
  const { seed, origin } = makeLive(tmp, env, liveDir);
  const repo = join(tmp, "repo");
  execFileSync("git", ["clone", "-q", origin, repo]);
  execFileSync("git", ["-C", seed, "commit", "-q", "--allow-empty", "-m", "next"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["-C", seed, "push", "-q", origin, "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const newSha = git(seed, ["rev-parse", "HEAD"]).stdout.trim();
  await chmodRecursive(liveDir, false);
  const { store, db } = initDb(join(tmp, "data.db"));
  const { runPostPublish } = await import("../src/release.js");
  const { parseReleaseConfig } = await import("../src/release-config.js");
  const { createCmd } = await import("../src/cmd.js");
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: { p1: { postPublish: { checkout: liveDir, on: "published" } } },
    }),
  );
  assert.deepEqual(cfg.errors, []);
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const deps = {
      store,
      cmd: createCmd(),
      loadReleaseConfig: () => cfg,
      hooksDir: () => hooksDir,
      instanceId: "inst-pp",
      log: {},
    } as never;
    const row = {
      id: 42,
      task_key: "PLUG-410",
      repo_path: repo,
      repo_root: repo,
      settings_project_id: "p1",
      project_id: "p1",
      target_action: "push",
      target_branch: "main",
      branch: "main",
      head_sha: newSha,
      published_sha: newSha,
    } as never;
    const res = await runPostPublish(deps, row, "release.published");
    assert.equal(git(liveDir, ["rev-parse", "HEAD"]).stdout.trim(), newSha, JSON.stringify(res));
    assert.throws(() => writeFileSync(join(liveDir, ".git", "x"), "x"), "the copy's .git is read-only again");
    assert.equal(existsSync(join(liveDir, ".git", "orchestrator-merge.lock")), false);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(liveDir, true);
    db.close();
  }
});

test("§24.1 п.1 (аудит р.5 п.1): postPublish.checkout = обычная копия владельца → не живая: реестр её не берёт, права не меняются, ссылки не блокируются", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-owner-copy-");
  const seed = join(tmp, "seed");
  const origin = join(tmp, "origin.git");
  initRepo(seed);
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  const owner = join(tmp, "work", "bb-addons");
  execFileSync("git", ["clone", "-q", origin, owner], { env });
  writeFileSync(join(owner, "secret.env"), "k=v\n", { mode: 0o600 });
  // a registry entry left by an older build (or written by hand) does
  // not make a marker-less copy live, and is pruned
  writeFileSync(join(hooksDir, "live-copies.json"), JSON.stringify([owner]) + "\n");
  assert.equal(isLiveCheckoutPath(owner, hooksDir), false);
  const br0 = git(owner, ["checkout", "-q", "-b", "owner-1"], env);
  assert.equal(br0.status, 0, br0.stderr);
  pruneLiveRegistry(hooksDir);
  assert.deepEqual(JSON.parse(readFileSync(join(hooksDir, "live-copies.json"), "utf8")), []);
  writeLiveRegistry(hooksDir, [owner]);
  registerLiveCopy(hooksDir, owner);
  assert.deepEqual(JSON.parse(readFileSync(join(hooksDir, "live-copies.json"), "utf8")), []);
  git(owner, ["checkout", "-q", "main"], env);

  execFileSync("git", ["-C", seed, "commit", "-q", "--allow-empty", "-m", "next"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["-C", seed, "push", "-q", origin, "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const newSha = git(seed, ["rev-parse", "HEAD"]).stdout.trim();
  const repo = join(tmp, "repo");
  execFileSync("git", ["clone", "-q", origin, repo]);
  const gitMode = statSync(join(owner, ".git")).mode & 0o777;
  const { store, db } = initDb(join(tmp, "data.db"));
  const { runPostPublish } = await import("../src/release.js");
  const { parseReleaseConfig } = await import("../src/release-config.js");
  const { createCmd } = await import("../src/cmd.js");
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: { p1: { postPublish: { checkout: owner, on: "published" } } },
    }),
  );
  assert.deepEqual(cfg.errors, []);
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const deps = {
      store,
      cmd: createCmd(),
      loadReleaseConfig: () => cfg,
      hooksDir: () => hooksDir,
      instanceId: "inst-owner",
      log: {},
    } as never;
    const row = {
      id: 43,
      task_key: "PLUG-410",
      repo_path: repo,
      repo_root: repo,
      settings_project_id: "p1",
      project_id: "p1",
      target_action: "push",
      target_branch: "main",
      branch: "main",
      head_sha: newSha,
      published_sha: newSha,
    } as never;
    const res = await runPostPublish(deps, row, "release.published");
    assert.equal(git(owner, ["rev-parse", "HEAD"]).stdout.trim(), newSha, JSON.stringify(res));
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    db.close();
  }
  // permissions untouched: secret stays 0600, .git and tree writable
  assert.equal(statSync(join(owner, "secret.env")).mode & 0o777, 0o600);
  assert.equal(statSync(join(owner, ".git")).mode & 0o777, gitMode);
  writeFileSync(join(owner, ".git", "probe"), "x");
  writeFileSync(join(owner, "probe.txt"), "x");
  // reference-transaction does not refuse the owner's ref updates
  const br = git(owner, ["checkout", "-q", "-b", "owner-2"], env);
  assert.equal(br.status, 0, br.stderr);
  assert.equal(isLiveCheckoutPath(owner, hooksDir), false);
});

// ────────────────────────────────────────────────────────────────────────
// §24.1 п.2: live-checkout setup под §23
// ────────────────────────────────────────────────────────────────────────

test("§24.1 п.6: setup без одобрения — заявка и live-checkout-needs-approval; повтор — та же заявка", () => {
  const tmp = makeTempDir("orch-live-req-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const { store, db } = initDb(join(tmp, "data.db"));
  const a = requestLiveCheckout({ repoRoot: repo, projectId: "p1", targetBranch: "main", store, threadId: "thr_coord" });
  assert.equal(a.created, true);
  assert.equal(a.request.status, "pending");
  assert.equal(a.request.projectId, "p1");
  const b = requestLiveCheckout({ repoRoot: repo, projectId: "p1", targetBranch: "main", store, threadId: "thr_coord" });
  assert.equal(b.created, false);
  assert.equal(b.request.id, a.request.id);
  assert.throws(
    () => requestLiveCheckout({ repoRoot: repo, projectId: "", targetBranch: "main", store }),
    (e: unknown) => e instanceof OrchestratorError && e.code === "live-checkout-project-unresolved",
  );
  db.close();
});

test("§24.1 п.2: применить можно только одобренную заявку", async () => {
  const tmp = makeTempDir("orch-live-unapproved-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const { store, db } = initDb(join(tmp, "data.db"));
  const { request } = requestLiveCheckout({ repoRoot: repo, projectId: "p1", targetBranch: "main", store });
  await assert.rejects(
    runLiveCheckoutMigration(
      { store, instanceId: "i1", writeCheckout: async () => {}, notifyOwner: async () => true },
      request,
    ),
    (e: unknown) => e instanceof OrchestratorError && e.code === "live-checkout-needs-approval",
  );
  db.close();
});

test("§24.1 п.2 (аудит р.3 п.1): каталог BB — строгая форма; {} и запись без полей → сбой", () => {
  assert.throws(() => parsePluginList("{}"), /нет массива plugins/);
  assert.throws(() => parsePluginList('{"plugins":[{"id":"a"}]}'), /нет поля rootDir/);
  assert.deepEqual(parsePluginList('{"plugins":[]}'), []);
});

/** Repo with two plugin dirs, an origin, and an approved request. */
function migrationFixture(prefix: string) {
  const tmp = makeTempDir(prefix);
  const origin = join(tmp, "origin.git");
  const seed = join(tmp, "seed");
  initRepo(seed);
  for (const p of ["p1", "p2"]) {
    mkdirSync(join(seed, "plugins", p), { recursive: true });
    writeFileSync(join(seed, "plugins", p, "package.json"), `{"name":"${p}"}\n`);
  }
  execFileSync("git", ["-C", seed, "add", "."]);
  execFileSync("git", ["-C", seed, "commit", "-q", "-m", "plugins"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  const repo = join(tmp, "repo");
  execFileSync("git", ["clone", "-q", origin, repo]);
  const liveDir = join(tmp, "live", "repo");
  const { store, db } = initDb(join(tmp, "data.db"));
  const { request } = requestLiveCheckout({ repoRoot: repo, projectId: "p1", targetBranch: "main", liveDir, store });
  const approved: LiveCheckoutRequest = { ...request, status: "approved" };
  saveLiveCheckoutRequest(store, approved);
  const repoReal = realpathSync(repo);
  const state = new Map<string, PluginInfo>([
    ["plug-1", { id: "plug-1", rootDir: join(repoReal, "plugins", "p1"), source: `path:${join(repoReal, "plugins", "p1")}`, status: "running" }],
    ["plug-2", { id: "plug-2", rootDir: join(repoReal, "plugins", "p2"), source: `path:${join(repoReal, "plugins", "p2")}`, status: "running" }],
  ]);
  const switches: string[] = [];
  const writes: string[] = [];
  const owner: string[] = [];
  const deps = (over: Partial<MigrationDeps> = {}): MigrationDeps => ({
    store,
    instanceId: "inst-1",
    settleMs: 50,
    pollMs: 5,
    listPlugins: async () => [...state.values()],
    buildPlugin: async (dir, sha) => {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist", "build-info.json"), JSON.stringify({ gitSha: sha }));
    },
    switchPlugin: async (id, dir) => {
      switches.push(`${id}→${dir.includes("/live/") ? "live" : "prev"}`);
      const cur = state.get(id)!;
      state.set(id, { ...cur, rootDir: dir, source: `path:${dir}` });
    },
    writeCheckout: async (_pid, dir) => {
      writes.push(dir);
    },
    notifyOwner: async (line) => {
      owner.push(line);
      return true;
    },
    ...over,
  });
  return { tmp, repo, liveDir, store, db, approved, state, switches, writes, owner, deps };
}

test("§24.1 п.6: сбой перевода второго плагина → первый возвращён, postPublish.checkout прежний, строка владельцу", async () => {
  const f = migrationFixture("orch-live-mig-fail-");
  const base = f.deps();
  await assert.rejects(
    runLiveCheckoutMigration(
      f.deps({
        switchPlugin: async (id, dir) => {
          if (id === "plug-2" && dir.includes("/live/")) throw new Error("simulated install failure");
          await base.switchPlugin!(id, dir);
        },
      }),
      f.approved,
    ),
    /simulated install failure/,
  );
  assert.deepEqual(f.switches, ["plug-1→live", "plug-2→prev", "plug-1→prev"]);
  assert.deepEqual(f.writes, []);
  assert.equal(getLiveCheckoutRequest(f.store, f.approved.id)?.status, "failed");
  assert.match(f.owner.at(-1)!, /не выполнен.*plug-2/);
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2 (аудит р.3 п.1): плагин не поднялся (disabled) после перевода → откат, запись не делается", async () => {
  const f = migrationFixture("orch-live-mig-disabled-");
  const base = f.deps();
  await assert.rejects(
    runLiveCheckoutMigration(
      f.deps({
        switchPlugin: async (id, dir) => {
          await base.switchPlugin!(id, dir);
          if (id === "plug-2" && dir.includes("/live/")) {
            f.state.set(id, { ...f.state.get(id)!, status: "disabled" });
          }
        },
      }),
      f.approved,
    ),
    /не поднялся/,
  );
  assert.deepEqual(f.writes, []);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2 (аудит р.3 п.1): сбой записи настройки → откат всех переведённых", async () => {
  const f = migrationFixture("orch-live-mig-write-");
  await assert.rejects(
    runLiveCheckoutMigration(
      f.deps({ writeCheckout: async () => { throw new Error("settings write refused"); } }),
      f.approved,
    ),
    /settings write refused/,
  );
  assert.deepEqual(f.switches, ["plug-1→live", "plug-2→live", "plug-2→prev", "plug-1→prev"]);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2: успешная миграция — оба плагина, одна запись, маркер живой копии, копия только для чтения", async () => {
  const f = migrationFixture("orch-live-mig-ok-");
  const res = await runLiveCheckoutMigration(f.deps(), f.approved);
  assert.equal(res.ok, true);
  assert.deepEqual(res.switchedPlugins, ["plug-1", "plug-2"]);
  assert.deepEqual(f.writes, [f.liveDir]);
  assert.equal(getLiveCheckoutRequest(f.store, f.approved.id)?.status, "done");
  assert.equal(isLiveCheckoutPath(f.liveDir), true);
  assert.throws(() => writeFileSync(join(f.liveDir, "x"), "x"));
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

// ────────────────────────────────────────────────────────────────────────
// Замки: миграция ↔ шаг 6 ↔ postPublish (аудит р.3 п.2)
// ────────────────────────────────────────────────────────────────────────

test("§24.1 п.6: release во время миграции → live-checkout-migrating; публикация в полёте → миграция отказывает", async () => {
  const f = migrationFixture("orch-live-mig-lock-");
  saveLiveCheckoutRequest(f.store, { ...f.approved, status: "migrating" });
  assert.throws(
    () => beginPublish(f.store, f.repo, 7),
    (e: unknown) => e instanceof OrchestratorError && e.code === "live-checkout-migrating",
  );
  saveLiveCheckoutRequest(f.store, { ...f.approved, status: "approved" });
  const end = beginPublish(f.store, f.repo, 8);
  try {
    await assert.rejects(
      runLiveCheckoutMigration(f.deps(), f.approved),
      (e: unknown) => e instanceof OrchestratorError && e.code === "live-checkout-busy",
    );
  } finally {
    end();
  }
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  f.db.close();
});

test("§24.1 п.3 (аудит р.3 п.2): замок живой копии того же экземпляра не крадётся; признак миграции = заявка migrating", async () => {
  const f = migrationFixture("orch-live-lock-");
  const git0 = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const rel = await acquireCopyLock(git0, f.liveDir, liveCopyLockPath(f.liveDir), { owner: "inst-A" });
  await assert.rejects(
    acquireCopyLock(git0, f.liveDir, liveCopyLockPath(f.liveDir), { owner: "inst-A" }),
    /already running/,
  );
  rel();
  // Заявка в migrating — единственный признак миграции (§48.2 п.7, §48.5 п.4)
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  saveLiveCheckoutRequest(f.store, { ...f.approved, status: "migrating" });
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), true);
  saveLiveCheckoutRequest(f.store, { ...f.approved, status: "done" });
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  assert.ok(!liveCopyLockPath(f.liveDir).startsWith(f.liveDir), "lock lives outside the protected copy");
  f.db.close();
});

// ────────────────────────────────────────────────────────────────────────
// Тест-страж: настоящий глобальный core.hooksPath машины не тронут
// ────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────
// §24.1 п.2 (аудит р.5 п.5): самоперевод orchestrator, продолжение, откат
// ────────────────────────────────────────────────────────────────────────

/** Миграция, в которой plug-1 — «этот» orchestrator: прежний экземпляр
 * переводит себя последним и отдаёт итог новому (pendingSelf). */
async function selfHandoff(prefix: string) {
  const f = migrationFixture(prefix);
  const oldSelf = join(realpathSync(f.repo), "plugins", "p1");
  const res = await runLiveCheckoutMigration(
    f.deps({ selfPluginId: "plug-1", selfRoot: oldSelf }),
    f.approved,
  );
  assert.equal(res.ok, true);
  assert.equal(res.pendingSelf, true);
  // orchestrator переведён последним; запись настройки и маркер — ещё нет
  assert.deepEqual(f.switches, ["plug-2→live", "plug-1→live"]);
  assert.deepEqual(f.writes, []);
  assert.equal(isLiveCheckoutPath(f.liveDir), false, "marker only after success");
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), true);
  assert.equal(getLiveCheckoutRequest(f.store, f.approved.id)?.status, "migrating");
  const newSelf = realpathSync(join(f.liveDir, "plugins", "p1"));
  return { ...f, oldSelf, newSelf, liveSha: res.headSha };
}

test("§24.1 п.2 (аудит р.5 п.5): самоперевод → новый экземпляр из служебной копии с верным build-info пишет checkout и маркер", async () => {
  const f = await selfHandoff("orch-self-ok-");
  const out = await resumeLiveCheckout(f.deps({ selfPluginId: "plug-1", selfRoot: f.newSelf }));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.ok, true, out[0]!.message);
  assert.deepEqual(f.writes, [f.liveDir]);
  assert.deepEqual(f.switches, ["plug-2→live", "plug-1→live"], "no rollback");
  assert.equal(getLiveCheckoutRequest(f.store, f.approved.id)?.status, "done");
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  assert.equal(existsSync(migrationLockPath(f.repo)), false, "migration lock released");
  // marker `.bb-live-checkout` written into the read-only .git
  assert.equal(LIVE_MARKER, ".bb-live-checkout");
  assert.equal(isLiveCheckoutPath(f.liveDir), true);
  assert.throws(() => writeFileSync(join(f.liveDir, ".git", "x"), "x"), ".git stays read-only");
  assert.match(f.owner.at(-1)!, /plug-2, plug-1/);
  // повтор — заявка закрыта, ничего не делает
  assert.deepEqual(await resumeLiveCheckout(f.deps({ selfPluginId: "plug-1", selfRoot: f.newSelf })), []);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2 (аудит р.5 п.5): build-info ≠ SHA → откат всех, orchestrator ПОСЛЕДНИМ, записи и маркера нет", async () => {
  const f = await selfHandoff("orch-self-badsha-");
  const info = join(f.newSelf, "dist", "build-info.json");
  await chmodRecursive(f.liveDir, true);
  writeFileSync(info, JSON.stringify({ gitSha: "0".repeat(40) }));
  await chmodRecursive(f.liveDir, false);
  const out = await resumeLiveCheckout(f.deps({ selfPluginId: "plug-1", selfRoot: f.newSelf }));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.ok, false);
  assert.match(out[0]!.message, /build-info/);
  assert.deepEqual(f.switches, ["plug-2→live", "plug-1→live", "plug-2→prev", "plug-1→prev"]);
  assert.deepEqual(f.writes, []);
  assert.equal(isLiveCheckoutPath(f.liveDir), false);
  assert.equal(getLiveCheckoutRequest(f.store, f.approved.id)?.status, "failed");
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  assert.equal(existsSync(migrationLockPath(f.repo)), false);
  assert.match(f.owner.at(-1)!, /не выполнен/);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2 (аудит р.5 п.5): новый экземпляр не из служебной копии — до срока ждёт, по истечении откат прочих", async () => {
  const f = await selfHandoff("orch-self-expire-");
  const early = await resumeLiveCheckout(f.deps({ selfPluginId: "plug-1", selfRoot: f.oldSelf }));
  assert.deepEqual(early, [], "within the deadline — still waiting");
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), true);
  const out = await resumeLiveCheckout(f.deps({ selfPluginId: "plug-1", selfRoot: f.oldSelf }), { maxAgeMs: -1 });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.ok, false);
  assert.match(out[0]!.message, /не завершился/);
  // orchestrator остался на прежнем источнике — откатываются только прочие
  assert.deepEqual(f.switches, ["plug-2→live", "plug-1→live", "plug-2→prev"]);
  assert.deepEqual(f.writes, []);
  assert.equal(getLiveCheckoutRequest(f.store, f.approved.id)?.status, "failed");
  assert.equal(isLiveCheckoutMigrating(f.store, f.repo), false);
  assert.equal(existsSync(migrationLockPath(f.repo)), false);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2 (аудит р.5 п.5б): сбой перевода самого orchestrator → откат в обратном порядке, orchestrator последним", async () => {
  const f = migrationFixture("orch-self-fail-");
  const base = f.deps();
  await assert.rejects(
    runLiveCheckoutMigration(
      f.deps({
        selfPluginId: "plug-1",
        switchPlugin: async (id, dir) => {
          if (id === "plug-1" && dir.includes("/live/")) {
            f.switches.push("plug-1→live!");
            throw new Error("simulated self install failure");
          }
          await base.switchPlugin!(id, dir);
        },
      }),
      f.approved,
    ),
    /simulated self install failure/,
  );
  assert.deepEqual(f.switches, ["plug-2→live", "plug-1→live!", "plug-2→prev", "plug-1→prev"]);
  assert.deepEqual(f.writes, []);
  assert.equal(isLiveCheckoutPath(f.liveDir), false);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.2 (аудит р.5 п.5б): rollbackOrder — обратный порядок, self в конце", () => {
  const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);
  assert.deepEqual(ids(rollbackOrder([{ id: "a" }, { id: "orchestrator" }, { id: "b" }], "orchestrator")), ["b", "a", "orchestrator"]);
  assert.deepEqual(ids(rollbackOrder([{ id: "a" }, { id: "b" }, { id: "orchestrator" }], "orchestrator")), ["b", "a", "orchestrator"]);
  assert.deepEqual(ids(rollbackOrder([{ id: "a" }, { id: "b" }], "orchestrator")), ["b", "a"]);
});


// ────────────────────────────────────────────────────────────────────────
// §24.1 п.7 (PLUG-416): O(1) doctor, async chmod, миграция schemaVersion 2,
// контракт надёжности, hook-lib, страж sync-запрета
// ────────────────────────────────────────────────────────────────────────

test("§24.1 п.7.6: тест-гард — в серверном рантайме нет sync-подпроцессов и sync-обходов ФС", async () => {
  const here = dirname(new URL(import.meta.url).pathname);
  const pluginRoot = dirname(here);
  const { readdir } = await import("node:fs/promises");
  const targets = [join(pluginRoot, "server.ts")];
  const collectTs = async (dir: string): Promise<void> => {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) await collectTs(full);
      else if (ent.isFile() && ent.name.endsWith(".ts")) targets.push(full);
    }
  };
  await collectTs(join(pluginRoot, "src"));
  const bad: string[] = [];
  for (const file of targets) {
    const text = readFileSync(file, "utf8");
    for (const api of ["execFileSync", "execSync", "spawnSync"]) {
      if (new RegExp("\\b" + api + "\\s*\\(").test(text)) bad.push(`${file}: ${api}()`);
      if (new RegExp("import[^;]*\\b" + api + "\\b[^;]*(?:node:)?child_process").test(text)) {
        bad.push(`${file}: import ${api}`);
      }
    }
    for (const ns of text.matchAll(/import\s+(?:\*\s+as\s+(\w+)|(\w+))\s+from\s*["'](?:node:)?child_process["']/g)) {
      const id = ns[1] || ns[2];
      if (id && new RegExp("\\b" + id + "\\s*\\.\\s*(?:execFileSync|execSync|spawnSync)\\s*\\(").test(text)) {
        bad.push(`${file}: namespace/default ${id}.*Sync()`);
      }
    }
    for (const req of text.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(["'](?:node:)?child_process["']\)/g)) {
      const id = req[1];
      if (id && new RegExp("\\b" + id + "\\s*\\.\\s*(?:execFileSync|execSync|spawnSync)\\s*\\(").test(text)) {
        bad.push(`${file}: require ${id}.*Sync()`);
      }
    }
    for (const api of ["readdirSync", "lstatSync"]) {
      if (new RegExp("\\b" + api + "\\s*\\(").test(text)) {
        bad.push(`${file}: ${api}() — sync-обходы ФС в рантайме запрещены`);
      }
    }
  }
  assert.deepEqual(bad, [], bad.join("\n"));
});

test("§24.1 п.7.6: runHooksDoctor — O(1) вызовов git при 1000+ worktrees", async () => {
  const { tmp, hooksDir } = await hookEnv("orch-doc-o1-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  // Синтетический вывод worktree list: 1054 записи, большинство missing-dir.
  const lines: string[] = [`worktree ${repo}`, "HEAD " + "0".repeat(40), "branch refs/heads/main", ""];
  for (let i = 0; i < 1054; i++) {
    lines.push(`worktree ${join(tmp, "gone", `wt-${i}`)}`);
    lines.push("HEAD " + "0".repeat(40));
    lines.push("branch refs/heads/x");
    if (i % 2 === 0) lines.push("prunable gitdir file points to non-existent location");
    lines.push("");
  }
  const porcelain = lines.join("\n");
  const calls: string[] = [];
  const runCmd = (cmd: string, args: string[]): string => {
    calls.push(args.join(" "));
    if (args.includes("worktree")) return porcelain;
    if (args.includes("--show-scope")) {
      return `global\tcore.hooksPath=${hooksDir}\nglobal\tuser.name=t`;
    }
    if (args.includes("--git-path")) return `${hooksDir}\n${repo}`;
    return "";
  };
  const res = await runHooksDoctor({ hooksDir, repo, runCmd });
  assert.equal(res.code, 0, res.message);
  assert.ok(
    calls.length <= 3,
    `git вызван ${calls.length} раз при 1054 worktrees (лимит 3): ${calls.join(" | ")}`,
  );
});

test("§24.1 п.7.6: runHooksDoctor не блокирует event loop при 1000+ worktrees", async (ctx) => {
  if (!process.threadCpuUsage) return ctx.skip("threadCpuUsage unavailable");
  const { tmp, hooksDir } = await hookEnv("orch-doc-loop-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const lines: string[] = [`worktree ${repo}`, "HEAD " + "0".repeat(40), "branch refs/heads/main", ""];
  for (let i = 0; i < 1054; i++) {
    lines.push(`worktree ${join(tmp, "gone", `wt-${i}`)}`);
    lines.push("HEAD " + "0".repeat(40));
    lines.push("branch refs/heads/x");
    if (i % 2 === 0) lines.push("prunable gitdir file points to non-existent location");
    lines.push("");
  }
  const porcelain = lines.join("\n");
  const runCmd = (cmd: string, args: string[]): string => {
    if (args.includes("worktree")) return porcelain;
    if (args.includes("--show-scope")) {
      return `global\tcore.hooksPath=${hooksDir}\nglobal\tuser.name=t`;
    }
    if (args.includes("--git-path")) return `${hooksDir}\n${repo}`;
    return "";
  };
  const { monitorEventLoopDelay } = await import("node:perf_hooks");
  // 1. Прогревочный проход: инициализация модулей, V8 JIT и кэшей
  const warm = await runHooksDoctor({ hooksDir, repo, runCmd });
  assert.equal(warm.code, 0, warm.message);

  // The probe can tick during asynchronous filesystem work even if
  // explicit yields disappear. Count the doctor's calls independently.
  const scheduleImmediate = globalThis.setImmediate;
  const yieldSpy = ctx.mock.method(globalThis, "setImmediate", scheduleImmediate);
  const minimumYields = Math.ceil(1054 / 16);
  for (let run = 0; run < 3; run++) {
    const hist = monitorEventLoopDelay({ resolution: 5 });
    hist.enable();
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    const initialYields = yieldSpy.mock.callCount();
    let steps = 0;
    let maxCpuMicros = 0;
    let previous = process.threadCpuUsage();
    const sample = () => {
      const current = process.threadCpuUsage();
      const elapsed = current.user - previous.user + current.system - previous.system;
      maxCpuMicros = Math.max(maxCpuMicros, elapsed);
      previous = current;
    };
    let immediate: NodeJS.Immediate;
    const tick = () => {
      sample();
      steps++;
      immediate = scheduleImmediate(tick);
    };
    immediate = scheduleImmediate(tick);
    try {
      const res = await runHooksDoctor({ hooksDir, repo, runCmd });
      sample();
      assert.equal(res.code, 0, res.message);
    } finally {
      clearImmediate(immediate);
      hist.disable();
    }
    const yields = yieldSpy.mock.callCount() - initialYields;
    const detail = `run ${run + 1}: CPU ${maxCpuMicros / 1000} ms, wall ${hist.max / 1e6} ms, ${steps} ticks, ${yields} explicit yields`;
    assert.ok(maxCpuMicros < 50_000, detail);
    assert.ok(steps >= minimumYields, detail);
    assert.ok(yields >= minimumYields, detail);
  }
});

test("§24.1 п.7.6: doctor — extensions.worktreeConfig=true выявляет переопределение чтением config.worktree", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-doc-wtcfg-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const wt = join(tmp, "wt-a");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", wt], { env });
  git(repo, ["config", "extensions.worktreeConfig", "true"], env);
  const evil = join(tmp, "evil-hooks");
  git(wt, ["config", "--worktree", "core.hooksPath", evil], env);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const res = await runHooksDoctor({ hooksDir, repo });
    assert.equal(res.code, 2, res.message);
    const issue = res.issues.find((i) => i.type === "local-hooks-path");
    assert.ok(issue, JSON.stringify(res.issues));
    assert.equal(issue.copy, realpathSync(wt));
    assert.match(issue.detail, /worktree core\.hooksPath/);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.7.6: doctor — без extensions.worktreeConfig config.worktree не читается и не влияет", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-doc-nowtcfg-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const wt = join(tmp, "wt-a");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", wt], { env });
  // Файл config.worktree записан вручную (расширение выключено — git его
  // игнорирует); doctor обязан его НЕ читать: переопределения нет, код 0.
  const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  const wtId = readFileSync(join(wt, ".git"), "utf8").trim().replace(/^gitdir:\s*/, "").split("/").at(-1)!;
  mkdirSync(join(common, "worktrees", wtId), { recursive: true });
  writeFileSync(join(common, "worktrees", wtId, "config.worktree"), `[core]\n\thooksPath = ${join(tmp, "evil")}\n`);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  try {
    const res = await runHooksDoctor({ hooksDir, repo });
    assert.equal(res.code, 0, res.message);
    assert.equal(res.issues.some((i) => i.type === "local-hooks-path"), false);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prev;
  }
});

test("§24.1 п.7.6: chmodRecursive исключает node_modules целиком, уступая event loop", async () => {
  const tmp = makeTempDir("orch-chmod-nm-");
  const root = join(tmp, "copy");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "x");
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "x");
  chmodSync(join(root, "node_modules", "dep", "index.js"), 0o644);
  const { monitorEventLoopDelay } = await import("node:perf_hooks");
  const hist = monitorEventLoopDelay();
  hist.enable();
  const stats = await chmodRecursive(root, false);
  hist.disable();
  assert.equal((statSync(join(root, "src", "a.ts")).mode & 0o777), 0o444);
  assert.equal((statSync(join(root, "node_modules", "dep", "index.js")).mode & 0o777), 0o644, "node_modules не тронут");
  assert.equal((statSync(join(root, "node_modules")).mode & 0o777) !== 0o555, true, "каталог node_modules не залочен");
  assert.ok(stats.skippedNodeModules >= 1);
  const p99ms = hist.percentile(99) / 1e6;
  assert.ok(p99ms < 50, `event loop delay p99 = ${p99ms.toFixed(2)} мс (лимит 50)`);
  const stats2 = await chmodRecursive(root, true);
  assert.equal((statSync(join(root, "src", "a.ts")).mode & 0o777), 0o644);
  assert.equal((statSync(join(root, "node_modules", "dep", "index.js")).mode & 0o777), 0o644);
  assert.ok(stats2.nodes > 0);
});

/** Копия с маркером нужного содержимого и node_modules заданных прав. */
function markerCopy(prefix: string, marker: string | null, nmMode: number) {
  const tmp = makeTempDir(prefix);
  const repo = join(tmp, "copy");
  initRepo(repo);
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "x");
  chmodSync(join(repo, "node_modules", "dep", "index.js"), nmMode === 0o555 ? 0o444 : 0o644);
  chmodSync(join(repo, "node_modules", "dep"), nmMode);
  chmodSync(join(repo, "node_modules"), nmMode);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "x");
  if (marker !== null) {
    writeFileSync(join(repo, ".git", LIVE_MARKER), marker);
  }
  return { tmp, repo };
}

test("§24.1 п.7.6: миграция node_modules без маркера — строгий no-op", async () => {
  const f = markerCopy("orch-mig-nomark-", null, 0o555);
  const before = statSync(join(f.repo, "node_modules", "dep", "index.js")).mode & 0o777;
  const res = await migrateLiveCopyNodeModules(f.repo);
  assert.equal(res.status, "no-marker");
  assert.equal(existsSync(join(f.repo, ".git", LIVE_MARKER)), false, "маркер не создан");
  assert.equal((statSync(join(f.repo, "node_modules", "dep", "index.js")).mode & 0o777), before, "права не менялись");
  await chmodRecursive(f.repo, true);
});

test("§24.1 п.7.6: миграция залоченных node_modules — u+w, маркер schemaVersion 2, исходники не тронуты", async () => {
  const f = markerCopy("orch-mig-locked-", "{}\n", 0o555);
  chmodSync(join(f.repo, "src", "a.ts"), 0o444);
  const res = await migrateLiveCopyNodeModules(f.repo);
  assert.equal(res.status, "migrated");
  assert.ok(res.migratedDirs >= 1);
  const nmFile = statSync(join(f.repo, "node_modules", "dep", "index.js")).mode & 0o777;
  assert.ok((nmFile & 0o200) !== 0, `node_modules файл u+w (${nmFile.toString(8)})`);
  const nmDir = statSync(join(f.repo, "node_modules", "dep")).mode & 0o777;
  assert.ok((nmDir & 0o200) !== 0, "node_modules каталог u+w");
  assert.equal((statSync(join(f.repo, "src", "a.ts")).mode & 0o777), 0o444, "исходники остаются ro");
  const marker = readLiveMarker(f.repo);
  assert.equal(marker?.schemaVersion, 2);
  assert.equal(marker?.nodeModulesWritable, true);
  assert.equal(typeof marker?.migratedAt, "number");
  await chmodRecursive(f.repo, true);
});

test("§24.1 п.7.6: миграция идемпотентна для записываемых node_modules — обход пропускается, маркер обновляется", async () => {
  const f = markerCopy("orch-mig-writable-", "не json\n", 0o755);
  const res = await migrateLiveCopyNodeModules(f.repo);
  assert.equal(res.status, "migrated");
  assert.equal(res.migratedDirs, 0, "полностью записываемые node_modules не chmod'ились");
  assert.ok(res.alreadyWritableDirs >= 1);
  assert.equal(readLiveMarker(f.repo)?.schemaVersion, 2);
  await chmodRecursive(f.repo, true);
});

test("§24.1 п.7.6: регрессия — частично разблокированное дерево node_modules чинится даже при u+w корне", async () => {
  const f = markerCopy("orch-mig-partial-", "{}\n", 0o555);
  // Состояние после прерванной старой миграции: корень уже u+w,
  // а вложенный каталог и файл ещё залочены. Повтор не вправе принять
  // корень за признак завершения всего дерева.
  chmodSync(join(f.repo, "node_modules"), 0o755);
  const res = await migrateLiveCopyNodeModules(f.repo);
  assert.equal(res.status, "migrated");
  assert.ok(res.migratedDirs >= 1, JSON.stringify(res));
  assert.ok((statSync(join(f.repo, "node_modules", "dep")).mode & 0o200) !== 0, "вложенный каталог u+w");
  assert.ok((statSync(join(f.repo, "node_modules", "dep", "index.js")).mode & 0o200) !== 0, "вложенный файл u+w");
  assert.equal(readLiveMarker(f.repo)?.schemaVersion, 2);
  await chmodRecursive(f.repo, true);
});

test("§24.1 п.7.6: регрессия — schemaVersion 2: ноль stat/chmod по node_modules даже залоченным", async () => {
  const f = markerCopy("orch-mig-v2-", JSON.stringify({ schemaVersion: 2, nodeModulesWritable: true }), 0o555);
  const res = await migrateLiveCopyNodeModules(f.repo);
  assert.equal(res.status, "already-current");
  // Если бы обход был — u+w вернулся бы; права обязаны остаться прежними (0 операций).
  assert.equal((statSync(join(f.repo, "node_modules", "dep", "index.js")).mode & 0o777), 0o444);
  await chmodRecursive(f.repo, true);
});

test("§24.1 п.7.6: маркер на linked worktree отклоняется live-checkout-not-standalone-clone", async () => {
  const tmp = makeTempDir("orch-standalone-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const wt = join(tmp, "linked");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", wt]);
  assert.throws(() => assertStandaloneClone(wt), (e: unknown) => e instanceof OrchestratorError && e.code === "live-checkout-not-standalone-clone");
  // Отдельный clone проходит.
  const clone = join(tmp, "clone");
  execFileSync("git", ["clone", "-q", repo, clone]);
  assertStandaloneClone(clone);
});

test("§24.1 п.7.6: hook-lib — executable требует обычный файл с +x; каталог не хук", async () => {
  // @ts-expect-error — hook-lib.mjs поставляется без деклараций типов
  const lib = (await import("../hooks/hook-lib.mjs")) as {
    chainTarget: (hooksDir: string, hook: string, self: string) => string | null;
    registeredLiveCopies: (hooksDir: string) => Set<string>;
  };
  const tmp = makeTempDir("orch-hooklib-exec-");
  mkdirSync(join(tmp, "dirhook"), { recursive: true });
  chmodSync(join(tmp, "dirhook"), 0o755);
  writeFileSync(join(tmp, "filehook"), "x", { mode: 0o755 });
  writeFileSync(join(tmp, "plain"), "x", { mode: 0o644 });
  // chainTarget: каталог с +x не должен признаваться хуком.
  const hooksDir = join(tmp, "git-hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, "chain.json"), JSON.stringify({
    repoHooks: { [join(tmp, "repo", ".git")]: "dirhook" },
  }));
  const repo = join(tmp, "repo");
  initRepo(repo);
  mkdirSync(join(repo, "dirhook"), { recursive: true });
  chmodSync(join(repo, "dirhook"), 0o755);
  const cwd = process.cwd();
  process.chdir(repo);
  try {
    const target = lib.chainTarget(hooksDir, "pre-commit", join(hooksDir, "pre-commit"));
    assert.equal(target, null, "каталог dirhook не исполняемый хук");
    // Относительный путь repoHooks разрешается от корня копии.
    writeFileSync(join(hooksDir, "chain.json"), JSON.stringify({
      repoHooks: { [gitCommonDirFromFs(repo)]: "rel-hooks" },
    }));
    mkdirSync(join(repo, "rel-hooks"), { recursive: true });
    writeFileSync(join(repo, "rel-hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
    const t2 = lib.chainTarget(hooksDir, "pre-commit", join(hooksDir, "pre-commit"));
    assert.equal(t2, join(join(repo, "rel-hooks"), "pre-commit"));
    // Цикл: значение указывает на наш же каталог — null.
    writeFileSync(join(hooksDir, "chain.json"), JSON.stringify({
      repoHooks: { [gitCommonDirFromFs(repo)]: hooksDir },
    }));
    writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(lib.chainTarget(hooksDir, "pre-commit", join(hooksDir, "pre-commit")), null);
  } finally {
    process.chdir(cwd);
  }
});

test("§24.1 п.7.6: hook-lib — registeredLiveCopies устойчив к повреждённому JSON и нормализует пути", async () => {
  // @ts-expect-error — hook-lib.mjs поставляется без деклараций типов
  const lib = (await import("../hooks/hook-lib.mjs")) as {
    chainTarget: (hooksDir: string, hook: string, self: string) => string | null;
    registeredLiveCopies: (hooksDir: string) => Set<string>;
  };
  const tmp = makeTempDir("orch-hooklib-reg-");
  assert.equal(lib.registeredLiveCopies(join(tmp, "none")).size, 0);
  writeFileSync(join(tmp, "live-copies.json"), "{повреждён");
  assert.equal(lib.registeredLiveCopies(tmp).size, 0);
  const real1 = join(tmp, "copy");
  mkdirSync(real1, { recursive: true });
  writeFileSync(join(tmp, "live-copies.json"), JSON.stringify([real1 + "/", 42, null]));
  const got = lib.registeredLiveCopies(tmp);
  assert.equal(got.size, 1);
  assert.ok(got.has(realpathSync(real1)));
});

test("§24.1 п.7.6: сбой writeCheckout — созданный маркер гарантированно удаляется в откате", async () => {
  const f = migrationFixture("orch-live-mig-marker-");
  await assert.rejects(
    runLiveCheckoutMigration(
      f.deps({ writeCheckout: async () => { throw new Error("settings write refused"); } }),
      f.approved,
    ),
    /сбой записи postPublish.checkout/,
  );
  const common = gitCommonDirFromFs(f.liveDir);
  assert.equal(existsSync(join(common, LIVE_MARKER)), false, "маркер удалён откатом");
  assert.equal(isLiveCheckoutPath(f.liveDir), false);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.7.6: успешная миграция пишет маркер schemaVersion 2 ДО записи настройки", async () => {
  const f = migrationFixture("orch-live-mig-v2mark-");
  let markerAtWrite: unknown = null;
  await runLiveCheckoutMigration(
    f.deps({
      writeCheckout: async (pid, dir) => {
        // На момент записи postPublish.checkout маркер уже должен существовать.
        const common = gitCommonDirFromFs(dir);
        const file = join(common, LIVE_MARKER);
        markerAtWrite = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
        f.writes.push(dir);
      },
    }),
    f.approved,
  );
  assert.ok(markerAtWrite && typeof markerAtWrite === "object", "маркер создан до writeCheckout");
  assert.equal((markerAtWrite as { schemaVersion?: number }).schemaVersion, 2);
  await chmodRecursive(f.liveDir, true);
  f.db.close();
});

test("§24.1 п.7.6: автовосстановление при старте — ro живой копии, безусловное удаление токена, no-op без маркера", async () => {
  const tmp = makeTempDir("orch-startup-rec-");
  const live = join(tmp, "live");
  initRepo(live);
  writeFileSync(join(live, ".git", LIVE_MARKER), JSON.stringify({ schemaVersion: 2, nodeModulesWritable: true }));
  const hooksDir = join(tmp, "git-hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, "live-copies.json"), JSON.stringify([live]));
  // Копия осталась в режиме записи (рестарт посреди окна).
  await chmodRecursive(live, true);
  writeFileSync(join(live, "file.ts"), "x");
  // Осиротевший токен.
  mkdirSync(dirname(liveTokenFile()), { recursive: true });
  writeFileSync(liveTokenFile(), JSON.stringify({ [realpathSync(live)]: { token: "abc", expiresAt: Date.now() + 60000 } }));
  // Копия владельца без маркера — записываемая, трогать нельзя.
  const owner = join(tmp, "owner-copy");
  initRepo(owner);
  const ownerFileModeBefore = statSync(join(owner, ".git")).mode & 0o777;
  const lines: string[] = [];
  const res = await recoverLiveCopiesAtStartup({
    hooksDir,
    configuredCheckouts: [owner],
    instanceId: "inst-startup",
    notifyOwner: async (l) => { lines.push(l); return true; },
  });
  assert.equal(res.tokenRemoved, true);
  assert.equal(existsSync(liveTokenFile()), false, "токен удалён безусловно");
  assert.ok(res.copies.includes(live));
  assert.ok(res.recoveredRo.includes(live), JSON.stringify(res));
  assert.equal((statSync(join(live, "file.ts")).mode & 0o777), 0o444, "живая копия снова ro");
  // Копия без маркера: ни прав, ни маркера, ни ro.
  assert.equal((statSync(join(owner, ".git")).mode & 0o777), ownerFileModeBefore, "копия владельца не тронута");
  assert.equal(existsSync(join(owner, ".git", LIVE_MARKER)), false);
  assert.ok(res.copies.includes(owner) === false);
  assert.equal(lines.length, 1);
  await chmodRecursive(live, true);
});


test("§24.1 п.7.6: сбой команды сборки — дерево и .git немедленно ro, токен удалён", async () => {
  const { createCommandRunner } = await import("../src/commands.js");
  const f = await postPublishFixture("orch-pp-buildfail-", {
    commands: [{ name: "build", run: ["sh", "-c", "exit 1"], stopOnFail: true }],
    commandRunner: (store) => createCommandRunner({ store, maxConcurrent: () => 1 }),
  });
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = f.env.GIT_CONFIG_GLOBAL;
  try {
    const first = await f.runPostPublish(f.deps, f.row, "release.published");
    assert.equal(first.done, false, JSON.stringify(first));
    const key = `pp:${(f.row as { id: number }).id}:build`;
    const fin = await waitCommandTerminal(f.store, key);
    assert.equal(fin.status, "failed", fin.output_tail ?? "");
    const second = await f.runPostPublish(f.deps, f.row, "release.published");
    assert.equal(second.done, true, JSON.stringify(second));
    assertLiveCopyRo(f.liveDir);
    assert.equal(liveTokenEntry(f.liveDir), undefined, "one-shot token removed");
    assert.match(second.summary ?? "", /build/);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(f.liveDir, true);
    f.db.close();
  }
});

test("§24.1 п.7.6: copyDiverged — дерево и .git немедленно ro, токен удалён", async () => {
  const f = await postPublishFixture("orch-pp-diverged-");
  const common = git(f.liveDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  const markerFile = join(common, LIVE_MARKER);
  const marker = readFileSync(markerFile, "utf8");
  // Plumbing без рабочего дерева: локальный empty commit строго для
  // fixture-расхождения. Маркер временно снят, чтобы reference-transaction
  // не отклонил создание исходного состояния; затем возвращён тем же текстом.
  rmSync(markerFile, { force: true });
  let localSha = "";
  try {
    const tree = git(f.liveDir, ["write-tree"]).stdout.trim();
    const parent = git(f.liveDir, ["rev-parse", "HEAD"]).stdout.trim();
    localSha = git(f.liveDir, ["commit-tree", tree, "-p", parent, "-m", "local divergent"]).stdout.trim();
    const up = git(f.liveDir, ["update-ref", "refs/heads/main", localSha]);
    assert.equal(up.status, 0, up.stderr);
  } finally {
    writeFileSync(markerFile, marker);
  }
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = f.env.GIT_CONFIG_GLOBAL;
  try {
    const res = await f.runPostPublish(f.deps, f.row, "release.published");
    assert.equal(res.done, true, JSON.stringify(res));
    assert.match(res.summary ?? "", /локальных коммитов не в main/);
    assert.equal(git(f.liveDir, ["rev-parse", "HEAD"]).stdout.trim(), localSha, "ff не выполнялся");
    assertLiveCopyRo(f.liveDir);
    assert.equal(liveTokenEntry(f.liveDir), undefined, "one-shot token removed");
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(f.liveDir, true);
    f.db.close();
  }
});

test("§24.1 п.7.6: ошибка ff — дерево и .git немедленно ro, токен удалён", async () => {
  const { createCmd } = await import("../src/cmd.js");
  const real = createCmd();
  const cmd = {
    run: async (file: string, args: string[], opts?: Parameters<typeof real.run>[2]) => {
      if (file === "git" && args.includes("merge") && args.includes("--ff-only")) {
        return { exitCode: 1, stdout: "", stderr: "injected ff failure" };
      }
      return await real.run(file, args, opts);
    },
  };
  const f = await postPublishFixture("orch-pp-fffail-", { cmd });
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = f.env.GIT_CONFIG_GLOBAL;
  try {
    const res = await f.runPostPublish(f.deps, f.row, "release.published");
    assert.equal(res.done, true, JSON.stringify(res));
    assert.match(res.summary ?? "", /копию обновить не удалось/);
    assert.notEqual(git(f.liveDir, ["rev-parse", "HEAD"]).stdout.trim(), f.newSha, "ff не выполнен");
    assertLiveCopyRo(f.liveDir);
    assert.equal(liveTokenEntry(f.liveDir), undefined, "one-shot token removed");
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(f.liveDir, true);
    f.db.close();
  }
});

test("§24.1 п.7.6: регрессия старого залоченного node_modules — сборка и cache без EACCES, окно закрыто до reload", async () => {
  const observations: boolean[] = [];
  let observedLive = "";
  const bbCli = {
    run: async (args: string[]) => {
      if (observedLive && args[0] === "plugin" && args[1] === "list") {
        observations.push((statSync(join(observedLive, "src.ts")).mode & 0o222) !== 0);
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    },
  };
  const { createCommandRunner } = await import("../src/commands.js");
  const f = await postPublishFixture("orch-pp-oldnm-", {
    commands: [{
      name: "build",
      run: ["sh", "-c", `set -e
printf '%s\n' '{"name":"live-regression","version":"1.0.0"}' > package.json
printf '%s\n' '{"name":"live-regression","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"live-regression","version":"1.0.0"}}}' > package-lock.json
npm ci --cache node_modules/.npm-cache --no-audit --no-fund
mkdir -p package
printf '%s\n' '{"name":"cache-probe-pkg","version":"1.0.0"}' > package/package.json
tar -czf probe.tgz package/package.json
npm cache add ./probe.tgz --cache node_modules/.npm-cache --no-audit --no-fund
test -f node_modules/.package-lock.json
test -d node_modules/.npm-cache/_cacache
`],
      stopOnFail: true,
      installsDeps: true,
    }],
    commandRunner: (store) => createCommandRunner({ store, maxConcurrent: () => 1 }),
    bbCli,
  });
  observedLive = f.liveDir;
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = f.env.GIT_CONFIG_GLOBAL;
  try {
    // Старое состояние стенда: node_modules залочен 0555/0444, маркер старой схемы.
    mkdirSync(join(f.liveDir, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(f.liveDir, "node_modules", "dep", "index.js"), "x");
    chmodSync(join(f.liveDir, "node_modules", "dep", "index.js"), 0o444);
    chmodSync(join(f.liveDir, "node_modules", "dep"), 0o555);
    chmodSync(join(f.liveDir, "node_modules"), 0o555);
    await chmodRecursive(f.liveDir, false); // сама функция node_modules пропускает — старое состояние сохранено

    const first = await f.runPostPublish(f.deps, f.row, "release.published");
    assert.equal(first.done, false, JSON.stringify(first));
    const key = `pp:${(f.row as { id: number }).id}:build`;
    const fin = await waitCommandTerminal(f.store, key);
    assert.equal(fin.status, "ok", fin.output_tail ?? "");
    const second = await f.runPostPublish(f.deps, f.row, "release.published");
    assert.equal(second.done, true, JSON.stringify(second));

    assert.equal(existsSync(join(f.liveDir, "node_modules", ".package-lock.json")), true, "npm ci записал node_modules");
    assert.equal(existsSync(join(f.liveDir, "node_modules", ".npm-cache", "_cacache")), true, "npm cache add записал cache");
    assert.equal(readLiveMarker(f.liveDir)?.schemaVersion, 2);
    // npm ci удалил бы залоченный dep только после успешной миграции:
    // без u+w на dep/ родительский каталог удаление оборвалось бы EACCES.
    assert.ok((statSync(join(f.liveDir, "node_modules")).mode & 0o200) !== 0, "node_modules u+w после npm ci");
    assert.equal((statSync(join(f.liveDir, "src.ts")).mode & 0o222) === 0, true, "src ro после окна");
    assert.equal((statSync(join(f.liveDir, "dist", "app.js")).mode & 0o222) === 0, true, "dist ro после окна");
    assertLiveCopyRo(f.liveDir);
    assert.equal(liveTokenEntry(f.liveDir), undefined, "one-shot token removed");
    assert.ok(observations.length > 0, "plugin list reload seam was reached");
    assert.deepEqual(observations, observations.map(() => false), "дерево уже ro на первом фоновом шаге reload");
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(f.liveDir, true);
    f.db.close();
  }
});

test("§24.1 п.7.6: точечный сброс артефактов сборки перед ff — dist/ сброшен, copyDirty по src сохранён", async () => {
  const { tmp, hooksDir, env } = await hookEnv("orch-live-artifacts-");
  const liveDir = join(tmp, "custom", "live");
  const origin = join(tmp, "origin.git");
  const seed = join(tmp, "seed");
  initRepo(seed);
  // Отслеживаемые артефакты сборки в коммите (как у advisor и др.).
  mkdirSync(join(seed, "dist"), { recursive: true });
  writeFileSync(join(seed, "dist", "app.js"), "v1\n");
  writeFileSync(join(seed, "src.ts"), "src-v1\n");
  execFileSync("git", ["-C", seed, "add", "."]);
  execFileSync("git", ["-C", seed, "commit", "-q", "-m", "dist v1"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  execFileSync("git", ["clone", "-q", origin, liveDir], { env });
  const common = git(liveDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  writeFileSync(join(common, LIVE_MARKER), "{}\n");
  // Новая версия в origin.
  writeFileSync(join(seed, "dist", "app.js"), "v2\n");
  execFileSync("git", ["-C", seed, "commit", "-qam", "dist v2"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["-C", seed, "push", "-q", origin, "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const newSha = git(seed, ["rev-parse", "HEAD"]).stdout.trim();
  // Локальная сборка в живой копии испачкала ТОЛЬКО артефакты.
  writeFileSync(join(liveDir, "dist", "app.js"), "local-build\n");
  writeFileSync(join(liveDir, "dist", "build-info.json"), "{}\n");
  const repo = join(tmp, "repo");
  execFileSync("git", ["clone", "-q", origin, repo]);
  const { store, db } = initDb(join(tmp, "data.db"));
  const { runPostPublish } = await import("../src/release.js");
  const { parseReleaseConfig } = await import("../src/release-config.js");
  const { createCmd } = await import("../src/cmd.js");
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: { p1: { postPublish: { checkout: liveDir, on: "published" } } },
    }),
  );
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
  const infos: string[] = [];
  const mkRow = () => ({
    id: 42,
    task_key: "PLUG-416",
    repo_path: repo,
    repo_root: repo,
    settings_project_id: "p1",
    project_id: "p1",
    target_action: "push",
    target_branch: "main",
    branch: "main",
    head_sha: newSha,
    published_sha: newSha,
  }) as never;
  try {
    const deps = {
      store,
      cmd: createCmd(),
      loadReleaseConfig: () => cfg,
      hooksDir: () => hooksDir,
      instanceId: "inst-art",
      log: { info: (m: string) => infos.push(m), warn: (m: string) => infos.push(m) },
    } as never;
    const res = await runPostPublish(deps, mkRow(), "release.published");
    // ff прошёл: артефакты сброшены точечно, copyDirty ложно не сработал.
    assert.equal(
      git(liveDir, ["rev-parse", "HEAD"]).stdout.trim(),
      newSha,
      JSON.stringify(res),
    );
    assert.ok(
      infos.some((m) => m.includes("сброс артефактов сборки") && m.includes("dist/app.js")),
      `журнал сброса артефактов: ${infos.join(" | ")}`,
    );
    // Дерево и .git снова только чтение; токен удалён.
    assert.throws(() => writeFileSync(join(liveDir, ".git", "x"), "x"));
    assert.equal((statSync(join(liveDir, "src.ts")).mode & 0o222) === 0, true, "дерево ro");
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(liveDir, true);
  }
  // В origin — следующий коммит (v3); грязный src.ts — copyDirty сохраняется:
  // ff к v3 отклонён, дерево и .git в ro.
  writeFileSync(join(seed, "dist", "app.js"), "v3\n");
  execFileSync("git", ["-C", seed, "commit", "-qam", "dist v3"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  execFileSync("git", ["-C", seed, "push", "-q", origin, "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const v3Sha = git(seed, ["rev-parse", "HEAD"]).stdout.trim();
  writeFileSync(join(liveDir, "src.ts"), "dirty-src\n");
  await chmodRecursive(liveDir, false);
  db.close();
  const { store: store2, db: db2 } = initDb(join(tmp, "data2.db"));
  try {
    process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
    const deps2 = {
      store: store2,
      cmd: createCmd(),
      loadReleaseConfig: () => cfg,
      hooksDir: () => hooksDir,
      instanceId: "inst-art2",
      log: {},
    } as never;
    const res2 = await runPostPublish(deps2, mkRow(), "release.published");
    assert.match(res2.summary ?? "", /незакоммиченные правки|не обновлена/);
    assert.equal(git(liveDir, ["rev-parse", "HEAD"]).stdout.trim(), newSha, "ff к v3 отклонён — HEAD остался на v2");
    assert.notEqual(git(liveDir, ["rev-parse", "HEAD"]).stdout.trim(), v3Sha);
    // Немедленный возврат в ro при copyDirty: ни .git, ни дерево не записываемы.
    assert.equal((statSync(join(liveDir, "src.ts")).mode & 0o222) === 0, true, "дерево ro после copyDirty");
    assert.equal((statSync(join(liveDir, ".git")).mode & 0o222) === 0, true, ".git ro после copyDirty");
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
    await chmodRecursive(liveDir, true);
    db2.close();
  }
});

test("тест-страж: глобальный core.hooksPath реальной машины до и после прогона совпадает", () => {
  assert.notEqual(process.env.HOME, REAL_HOME, "HOME тестов изолирован");
  assert.notEqual(homedir(), REAL_HOME);
  assert.equal(realGlobalHooksPath(), REAL_BEFORE);
});

test("§24.1 (Zero-Leak §3.2): src/zero-leak-sandbox.ts — только асинхронные ФС/Git-вызовы", () => {
  const src = readFileSync(new URL("../src/zero-leak-sandbox.ts", import.meta.url), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const syncCalls = code.match(/\b\w+Sync\b/g) ?? [];
  assert.deepEqual(syncCalls, [], `синхронные вызовы: ${syncCalls.join(", ")}`);
  // node:fs — только константы; вся работа с ФС через node:fs/promises.
  for (const m of code.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"node:fs"/g)) {
    assert.deepEqual(m[1]!.split(",").map((s) => s.trim()).filter(Boolean), ["constants"]);
  }
  assert.ok(!/from\s+"fs"/.test(code));
  assert.match(code, /from\s+"node:fs\/promises"/);
});

test("тест-страж (PLUG-439): за прогон файла настоящий bb не вызван ни разу", () => {
  const realBb = process.env.ORCH_TEST_REAL_BB_CLI ?? "";
  const stub = process.env.ORCH_TEST_BB_STUB ?? "";
  assert.ok(stub, "register-hooks.ts поставил заглушку bb");
  assert.equal(process.env.BB_CLI, stub, "BB_CLI процесса тестов — заглушка");
  if (realBb) assert.notEqual(process.env.BB_CLI, realBb);
  // `bb` по PATH (хук без BB_CLI) — тоже заглушка, не настоящий bb
  const which = spawnSync("sh", ["-c", "command -v bb"], { encoding: "utf8", env: process.env });
  assert.equal(which.stdout.trim(), stub);
  // каждая среда hookEnv отдала хукам свою заглушку
  assert.ok(HOOK_ENV_BB.length > 0);
  for (const b of HOOK_ENV_BB) {
    assert.notEqual(b, realBb);
    assert.match(b, /\/fake-bb$/);
  }
  // ни один вызов не прошёл мимо заглушки hookEnv
  const untracked = existsSync(FILE_BB_LOG) ? readFileSync(FILE_BB_LOG, "utf8").trim() : "";
  assert.equal(untracked, "", `вызовы bb мимо заглушки hookEnv:\n${untracked}`);
});

test("§35.8 pre-commit: spec executors cannot commit code paths, docs-only commits pass", async () => {
  for (const mode of ["canonical", "attach"] as const) {
    const { tmp, store, env, db, bbDb } = await roleEnv(`orch-spec-hook-${mode}-`);
    store.setThreadRole("thr_spec", "executor", "owner");
    insertDelegation(db, "thr_spec", "env_own");
    if (mode === "canonical") {
      db.prepare(`UPDATE delegations SET level = 'spec' WHERE thread_id = 'thr_spec'`).run();
    } else {
      db.prepare(`UPDATE delegations SET level = 'spec-writing', attach = ? WHERE thread_id = 'thr_spec'`)
        .run(JSON.stringify({ specOnly: true }));
    }
    db.close();
    const repo = join(tmp, "own");
    initRepo(repo);
    initBbDb(bbDb, [["thr_spec", "env_thread"]], [["env_own", repo], ["env_thread", repo]]);
    const e = { ...env, BB_THREAD_ID: "thr_spec" };
    git(repo, ["checkout", "-q", "-b", "spec-work"], e);

    const bad = commit(repo, e, "src/spec-code.ts", "export const x = 1;\n");
    assert.notEqual(bad.status, 0, mode);
    assert.match(bad.stderr, /исполнитель спеки не коммитит код/);
    assert.match(bad.stderr, /src\/spec-code\.ts/);
    git(repo, ["reset", "-q", "HEAD", "--", "src/spec-code.ts"], e);
    rmSync(join(repo, "src"), { recursive: true, force: true });

    const good = commit(repo, e, "docs/specs/new.md", "# spec\n");
    assert.equal(good.status, 0, `${mode}: ${good.stderr}`);
  }
});

test("§56.4 (PLUG-579, R18–R20): pre-commit allows merge with doc-only conflict in repo and worktree, blocks extra/conflicted code and multi-parent MERGE_HEAD", async () => {
  for (const kind of ["repo", "worktree"] as const) {
    const { tmp, store, env, db, bbDb } = await roleEnv(`orch-579-hook-${kind}-`);
    store.setThreadRole("thr_spec", "executor", "owner");
    insertDelegation(db, "thr_spec", "env_own");
    db.prepare(`UPDATE delegations SET level = 'spec' WHERE thread_id = 'thr_spec'`).run();
    db.close();

    const mainRepo = join(tmp, "main-repo");
    initRepo(mainRepo);
    mkdirSync(join(mainRepo, "docs/specs"), { recursive: true });
    mkdirSync(join(mainRepo, "src"), { recursive: true });
    writeFileSync(join(mainRepo, "docs/specs/demo.md"), "line 1\n");
    writeFileSync(join(mainRepo, "src/app.ts"), "export const v = 1;\n");
    git(mainRepo, ["add", "."], env);
    git(mainRepo, ["commit", "-q", "--no-verify", "-m", "base"], env);

    // Prepare target branch commit on main with BOTH a doc change (will conflict) and a code change
    git(mainRepo, ["checkout", "-q", "-b", "spec-branch"], env);
    writeFileSync(join(mainRepo, "docs/specs/demo.md"), "writer spec line\n");
    git(mainRepo, ["add", "docs/specs/demo.md"], env);
    git(mainRepo, ["commit", "-q", "--no-verify", "-m", "writer doc"], env);
    const writerTip = git(mainRepo, ["rev-parse", "HEAD"], env).stdout.trim();

    git(mainRepo, ["checkout", "-q", "main"], env);
    writeFileSync(join(mainRepo, "docs/specs/demo.md"), "main spec line\n");
    writeFileSync(join(mainRepo, "src/main-code.ts"), "export const m = 2;\n");
    git(mainRepo, ["add", "."], env);
    git(mainRepo, ["commit", "-q", "--no-verify", "-m", "main doc+code"], env);
    const mainTip = git(mainRepo, ["rev-parse", "HEAD"], env).stdout.trim();

    let workCopy = mainRepo;
    if (kind === "worktree") {
      workCopy = join(tmp, "wt-spec");
      git(mainRepo, ["worktree", "add", "-q", workCopy, "spec-branch"], env);
    } else {
      git(mainRepo, ["checkout", "-q", "spec-branch"], env);
    }

    initBbDb(bbDb, [["thr_spec", "env_thread"]], [["env_own", workCopy], ["env_thread", workCopy]]);
    const e = { ...env, BB_THREAD_ID: "thr_spec" };

    // R18: merge main with conflict ONLY in docs/specs/demo.md -> commit passes
    const m1 = git(workCopy, ["merge", "main"], e);
    assert.notEqual(m1.status, 0, `${kind}: merge must conflict on doc`);
    writeFileSync(join(workCopy, "docs/specs/demo.md"), "resolved doc\n");
    git(workCopy, ["add", "docs/specs/demo.md"], e);
    const c1 = git(workCopy, ["commit", "-q", "-m", "merge main resolve doc"], e);
    assert.equal(c1.status, 0, `${kind} R18 should pass: ${c1.stderr}`);

    // R19a: reset back, same doc-conflict merge + extra code edit -> specNoCode listing ONLY extra code file
    git(workCopy, ["reset", "-q", "--hard", writerTip], e);
    git(workCopy, ["merge", "main"], e);
    writeFileSync(join(workCopy, "docs/specs/demo.md"), "resolved doc\n");
    writeFileSync(join(workCopy, "src/extra.ts"), "export const bad = 1;\n");
    git(workCopy, ["add", "docs/specs/demo.md", "src/extra.ts"], e);
    const c2 = git(workCopy, ["commit", "-q", "-m", "merge with extra code"], e);
    assert.notEqual(c2.status, 0, `${kind} R19a must fail`);
    assert.match(c2.stderr, /исполнитель спеки не коммитит код/);
    assert.match(c2.stderr, /src\/extra\.ts/);
    assert.doesNotMatch(c2.stderr, /src\/main-code\.ts/);
    git(workCopy, ["merge", "--abort"], e);

    // R19b: conflict in code file resolved by writer -> specNoCode with that code file
    if (kind === "repo") {
      git(workCopy, ["checkout", "-q", "-b", "code-conflict", writerTip], e);
      writeFileSync(join(workCopy, "src/app.ts"), "export const v = 10;\n");
      git(workCopy, ["add", "src/app.ts"], e);
      git(workCopy, ["commit", "-q", "--no-verify", "-m", "branch edits app"], e);
      git(workCopy, ["checkout", "-q", "main"], e);
      writeFileSync(join(workCopy, "src/app.ts"), "export const v = 20;\n");
      git(workCopy, ["add", "src/app.ts"], e);
      git(workCopy, ["commit", "-q", "--no-verify", "-m", "main edits app"], e);
      git(workCopy, ["checkout", "-q", "code-conflict"], e);
      const mc = git(workCopy, ["merge", "main"], e);
      assert.notEqual(mc.status, 0);
      writeFileSync(join(workCopy, "docs/specs/demo.md"), "resolved doc\n");
      git(workCopy, ["checkout", "--theirs", "--", "src/app.ts"], e);
      git(workCopy, ["add", "docs/specs/demo.md", "src/app.ts"], e);
      const cc = git(workCopy, ["commit", "-q", "-m", "resolve code conflict"], e);
      assert.notEqual(cc.status, 0, "R19b must refuse resolved code conflict");
      assert.match(cc.stderr, /исполнитель спеки не коммитит код/);
      assert.match(cc.stderr, /src\/app\.ts/);
      git(workCopy, ["merge", "--abort"], e);

      // R20: multi-commit MERGE_HEAD falls back to full staged list -> refused
      git(workCopy, ["checkout", "-q", "spec-branch"], e);
      git(workCopy, ["reset", "-q", "--hard", writerTip], e);
      git(workCopy, ["merge", mainTip], e);
      writeFileSync(join(workCopy, "docs/specs/demo.md"), "resolved\n");
      git(workCopy, ["add", "docs/specs/demo.md"], e);
      const mhPath = git(workCopy, ["rev-parse", "--git-path", "MERGE_HEAD"], e).stdout.trim();
      writeFileSync(join(workCopy, mhPath), `${mainTip}\n${writerTip}\n`);
      const cm = git(workCopy, ["commit", "-q", "-m", "octopus merge"], e);
      assert.notEqual(cm.status, 0, "R20 multi-commit MERGE_HEAD must refuse");
      assert.match(cm.stderr, /исполнитель спеки не коммитит код/);
      assert.match(cm.stderr, /src\/main-code\.ts/);
      git(workCopy, ["merge", "--abort"], e);

      // R20b: non-merge code commit still refused as before
      const bad = commit(workCopy, e, "src/no-merge.ts", "export const nm = 1;\n");
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, /исполнитель спеки не коммитит код/);
    }
  }
});

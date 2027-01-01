import assert from "node:assert/strict";
import test from "node:test";
import { cpSync, chmodSync, existsSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { makeBbThreadGoneError } from "./helpers/bb-thread-gone.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import {
  DelegationStore,
  MIGRATIONS,
  TERMINAL_RELEASES_AUDIT_CLEANUP_SQL,
  type CommandRunRow,
  type ReleaseRow,
} from "../src/store.js";
import {
  commitIdentityMissing,
  parseReleaseConfig,
  resolveProject,
  isCommitIdentity,
  applyEffectiveReleasePublic,
} from "../src/release-config.js";
import {
  isAllowed,
  maskSecrets,
  parseAddedLines,
  hasBbIds,
  machineScan,
  runGitleaks,
} from "../src/scan.js";
import { canonicalRepoPath, saveLiveCheckoutRequest } from "../src/live-checkout.js";
import {
  createInstanceState,
  registerLiveInstance,
  unregisterLiveInstance,
} from "../src/instance-state.js";
import { createCommandRunner, type SpawnedCommand } from "../src/commands.js";
import { acquireCopyLock } from "../src/merge.js";
import { resolveGitWorktreeRoot } from "../src/repo-root.js";
import {
  parseAuditVerdict,
  validRoleVerdictInText,
  resolveCommitIdentity,
  reviewVerdictOk,
  docsForChanges,
  releaseThreadsGet,
  runRelease,
  pumpReleases,
  runPostPublish,
  isBuildArtifactPath,
  releaseAllPostPublishLocks,
  POSTPUBLISH_MAX_MS,
  writePushToken,
  settingsProjectId,
  repoMainDir,
  resolveEffectiveReleasePublic,
  parseGithubOrigin,
  commitRange,
  writeAuditPacket,
  type ReleaseDeps,
  type ReleaseThreads,
} from "../src/release.js";
import { T_RU } from "../src/i18n/index.js";
import {
  GLUED_PATH_LINE,
  LEAK_GHP_SECRET,
  LEAK_HOME_PATH,
  LEAK_PERSONAL_EMAIL,
  LEAK_USERS_PATH,
  MIXED_PATH_LINE,
  SAFE_HOME_PATH,
  SAFE_USERS_PATH,
} from "./fixtures/leak-samples.js";
import { parsePolicy } from "../src/policy.js";
import { createT, type T } from "../src/i18n/index.js";
import { renderPrePush } from "../src/release.js";
import { OrchestratorError } from "../src/errors.js";
import { dispatchToRoute } from "../src/delegate.js";
import { withPublicSha } from "../src/public-egress.js";
import { withDispatchInstructions } from "../src/zero-leak-gate.js";
import {
  isPluginUiFile,
  pluginNameForPaths,
  pluginNameForRepo,
} from "../src/staged.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { CmdRunner } from "../src/cmd.js";
import type { ThreadFacts } from "../src/agent-config.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
const COORD: ThreadFacts = {
  threadId: "thr_coord",
  parentThreadId: null,
  title: "coord",
  originPluginId: null,
  projectId: "proj_main",
};

const RELEASE_CFG = JSON.stringify({
  commitIdentity: "Agent <agent@x.io>",
  defaults: { target: { action: "push", branch: "main" }, checks: [] },
  projects: { proj_main: {} },
});

const POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["proj_bb", "proj_main"],
  levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
  routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
});

// ── release-config ─────────────────────────────────────────────────────

test("release config: empty = disabled, invalid JSON = error", () => {
  assert.equal(parseReleaseConfig("").empty, true);
  assert.equal(parseReleaseConfig("{bad").errors.length > 0, true);
  const c = parseReleaseConfig(RELEASE_CFG);
  assert.equal(c.errors.length, 0);
  assert.equal(c.config!.commitIdentity, "Agent <agent@x.io>");
});

test("release config: project fields override defaults and top identity", () => {
  const c = parseReleaseConfig(
    JSON.stringify({
      commitIdentity: "Top <t@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        checks: ["a"],
        public: false,
        sync: "merge",
      },
      projects: {
        proj_b: {
          target: { action: "pr", branch: "dev" },
          sync: "rebase",
          commitIdentity: "repo",
          checks: ["make lint"],
          leaks: { machine: "warn", bbIds: "warn", allow: ["docs/PLAN.md"] },
          public: true,
        },
        proj_c: { excluded: true },
      },
    }),
  ).config!;
  const b = resolveProject(c, "proj_b");
  assert.deepEqual(b.target, { action: "pr", branch: "dev" });
  assert.equal(b.sync, "rebase");
  assert.equal(b.commitIdentity, "repo");
  assert.deepEqual(b.checks, ["make lint"]);
  assert.equal(resolveProject(c, "proj_c").excluded, true);
  const d = resolveProject(c, "proj_z");
  assert.deepEqual(d.target, { action: "push", branch: "main" });
  assert.equal(d.leaks.machine, "warn");
  assert.equal(b.leaks.machine, "warn"); // explicit wins over public default
  assert.equal(resolveProject({ ...c, projects: { p: { public: true } } }, "p").leaks.bbIds, "block");
});

test("release config: validation errors carry paths", () => {
  const l = parseReleaseConfig(
    JSON.stringify({
      commitIdentity: "bad",
      projects: { p: { target: { action: "x", branch: "m" }, sync: "ff" } },
    }),
  );
  assert.ok(l.errors.some((e) => e.path === "commitIdentity"));
  assert.ok(l.errors.some((e) => e.path === "projects.p.target.action"));
  assert.ok(l.errors.some((e) => e.path === "projects.p.sync"));
  assert.equal(isCommitIdentity("repo"), true);
  assert.equal(isCommitIdentity("N <n@e.io>"), true);
  assert.equal(isCommitIdentity("no email"), false);
});

// ── scan helpers ───────────────────────────────────────────────────────

test("isAllowed: prefix dir, glob, exact", () => {
  assert.equal(isAllowed("docs/PLAN.md", ["docs/PLAN.md"]), true);
  assert.equal(isAllowed("docs/a/b.md", ["docs/"]), true);
  assert.equal(isAllowed("docs/a/b.md", ["docs/*.md"]), false);
  assert.equal(isAllowed("docs/a/b.md", ["docs/**"]), true);
  assert.equal(isAllowed("src/x.ts", ["docs/"]), false);
});

test("maskSecrets hides values", () => {
  const masked = maskSecrets("token ghp_abcdefghij123456 and PrivateKey = abc123xyz");
  assert.ok(!masked.includes("abcdefghij123456"));
  assert.ok(!masked.includes("abc123xyz"));
  assert.match(masked, /\*\*\*/);
});

test("parseAddedLines tracks file+line of + lines", () => {
  const diff = [
    "diff --git a/f.ts b/f.ts",
    "+++ b/f.ts",
    "@@ -2,0 +3,2 @@",
    "+one",
    "+two",
    "+++ b/g.ts",
    "@@ -0,0 +1 @@",
    "+three",
  ].join("\n");
  assert.deepEqual(parseAddedLines(diff), [
    { file: "f.ts", line: 3, text: "one" },
    { file: "f.ts", line: 4, text: "two" },
    { file: "g.ts", line: 1, text: "three" },
  ]);
});

const LEAKS = {
  machine: "block" as const,
  bbIds: "warn" as const,
  trailers: "block" as const,
  allow: [],
};

const SCAN_BASE = {
  repoPath: "/r",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  commits: [
    {
      sha: "b".repeat(40),
      authorName: "Wrong",
      authorEmail: "w@x.io",
      committerName: "Agent",
      committerEmail: "agent@x.io",
      body: "feat: x\n\nBB-Thread: thr_abc1234567\nCo-Authored-By: bot <b@x>",
    },
  ],
  added: [
    { file: "f.ts", line: 1, text: `const d = "${LEAK_HOME_PATH}"` },
    { file: "f.ts", line: 2, text: "see thr_abc1234567" },
    { file: "allow/x.md", line: 1, text: "thr_abc1234567" },
    { file: ".env", line: 1, text: "X=1" },
  ],
  leaks: { ...LEAKS, allow: ["allow/"] },
  identity: { state: "resolved" as const, name: "Agent", email: "agent@x.io" },
};

const GL_EMPTY: CmdRunner = {
  run: async (file) =>
    file === "gitleaks" ? { exitCode: 7, stdout: "[]", stderr: "" } : ok(),
};

test("machine scan: categories 1-3 always; threadIds on → thr_ in the diff flags, trailer exempt (§22.5)", async () => {
  const findings = await machineScan(GL_EMPTY, SCAN_BASE);
  const cat = (n: number) => findings.filter((f) => f.category === n);
  assert.ok(cat(1).some((f) => f.rule === "secret-file" && f.file === ".env"));
  assert.ok(cat(2).some((f) => f.rule === "commit-identity"));
  assert.ok(cat(2).some((f) => f.rule === "foreign-bot-trailer"));
  assert.ok(cat(3).some((f) => f.rule === "home-path"));
  // §22.5: thr_ in FILE content is a finding even with threadIds on —
  // the setting exempts only the BB-Thread trailer in commit messages;
  // `allow` places relax category 4.
  assert.ok(
    cat(4).some((f) => f.rule === "bb-thread-id" && f.file === "f.ts"),
  );
  assert.ok(
    !findings.some(
      (f) => f.rule === "bb-thread-id" && f.file === "allow/x.md",
    ),
  );
  assert.ok(
    !findings.some((f) => f.rule === "bb-thread-id" && f.file === null),
  );
});

test("machine scan: threadIds off → thr_ a finding incl. BB-Thread trailer", async () => {
  const findings = await machineScan(GL_EMPTY, {
    ...SCAN_BASE,
    threadIds: false,
  });
  const cat = (n: number) => findings.filter((f) => f.category === n);
  // thr_ in the diff is cat 4 (warn) and, with the exemption off, even
  // the BB-Thread trailer line counts — file:null findings exist.
  assert.ok(cat(4).some((f) => f.file === "f.ts"));
  assert.ok(cat(4).some((f) => f.file === null));
  assert.ok(!cat(4).some((f) => f.file === "allow/x.md"));
});

test("gitleaks missing → gitleaks-missing with hint", async () => {
  await assert.rejects(
    runGitleaks(
      { run: async () => ({ exitCode: 127, stdout: "", stderr: "no" }) },
      "/r",
      "a",
      "b",
    ),
    (e: unknown) => (e as OrchestratorError).code === "gitleaks-missing",
  );
});

// ── §4 r11.1: синтетические секреты только в файлах фикстур ────────────

test("§4 r11.1: шаблоны — синтетика в фикстурах проходит; вне и реальная форма — отказ", async () => {
  const FIX = "tests/fixtures/leak-samples.ts";
  // §5: a real-form literal may not exist anywhere (it is always a
  // finding, fixture file included) — tests corrupt one char of the
  // imported synthetic sample at runtime instead.
  const realForm = LEAK_GHP_SECRET.replace(/x$/, "xQ");
  const realMail = LEAK_PERSONAL_EMAIL.replace("EXAMPLE", "petr");
  const scan = (added: { file: string; line: number; text: string }[]) =>
    machineScan(GL_EMPTY, {
      repoPath: "/r",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      commits: [],
      added,
      leaks: LEAKS,
    });
  const okScan = await scan([
    { file: FIX, line: 1, text: `export const s = "${LEAK_GHP_SECRET}";` },
    { file: FIX, line: 2, text: `export const e = "${LEAK_PERSONAL_EMAIL}";` },
  ]);
  assert.ok(
    !okScan.some((f) => f.category <= 2),
    `synthetic fixture values exempt: ${JSON.stringify(okScan)}`,
  );
  const bad = await scan([
    { file: "a.ts", line: 1, text: `const s = "${LEAK_GHP_SECRET}";` },
    { file: "a.ts", line: 2, text: `const e = "${LEAK_PERSONAL_EMAIL}";` },
    { file: FIX, line: 3, text: `export const s = "${realForm}";` },
    { file: FIX, line: 4, text: `export const e = "${realMail}";` },
    // synthetic + real on ONE fixture line — still a finding
    {
      file: FIX,
      line: 5,
      text: `export const a = "${LEAK_GHP_SECRET}", b = "${realForm}";`,
    },
  ]);
  assert.ok(bad.some((f) => f.rule === "github-token" && f.file === "a.ts"));
  assert.ok(bad.some((f) => f.rule === "personal-email" && f.file === "a.ts"));
  assert.ok(bad.some((f) => f.rule === "github-token" && f.file === FIX));
  assert.ok(bad.some((f) => f.rule === "personal-email" && f.file === FIX));
  assert.ok(bad.some((f) => f.rule === "github-token" && f.line === 5));
});

test("§4 r11.1: gitleaks — синтетика в фикстурах не находка, остальное остаётся", async () => {
  const sha = "c".repeat(40);
  const hit = (file: string, line: number) => ({
    RuleID: "github-pat",
    File: file,
    StartLine: line,
    Commit: sha,
  });
  const gl = (rows: unknown[], blobs: Record<string, string>): CmdRunner => ({
    run: async (file, args) => {
      if (file === "gitleaks") {
        return { exitCode: 7, stdout: JSON.stringify(rows), stderr: "" };
      }
      if (file === "git" && args.includes("show")) {
        const f = String(args[args.length - 1]).split(":").slice(1).join(":");
        return { exitCode: 0, stdout: blobs[f] ?? "", stderr: "" };
      }
      return ok();
    },
  });
  const FIX = "tests/fixtures/leak-samples.ts";
  const scan = (rows: unknown[], blobs: Record<string, string>) =>
    runGitleaks(gl(rows, blobs), "/r", "a".repeat(40), sha);

  // synthetic line in the builtin fixture file → dropped
  const dropped = await scan([hit(FIX, 1)], {
    [FIX]: `export const s = "${LEAK_GHP_SECRET}";\n`,
  });
  assert.equal(dropped.length, 0);

  // real-form line in the fixture file → kept
  const realForm = LEAK_GHP_SECRET.replace(/x$/, "xQ");
  const keptReal = await scan([hit(FIX, 1)], {
    [FIX]: `export const s = "${realForm}";\n`,
  });
  assert.equal(keptReal.length, 1);
  assert.equal(keptReal[0]!.severity, "block");

  // synthetic line but NOT an allow file → kept
  const keptFile = await scan([hit("a.ts", 1)], {
    "a.ts": `const s = "${LEAK_GHP_SECRET}";\n`,
  });
  assert.equal(keptFile.length, 1);

  // project leaks.allow entry (not the builtin path) exempts too —
  // checked through machineScan so the allow list flows into gitleaks
  const proj = await machineScan(
    gl([hit("fx/l.ts", 2)], {
      "fx/l.ts": `// f\nexport const s = "${LEAK_GHP_SECRET}";\n`,
    }),
    {
      repoPath: "/r",
      baseSha: "a".repeat(40),
      headSha: sha,
      commits: [],
      added: [],
      leaks: { ...LEAKS, allow: ["fx/l.ts"] },
    },
  );
  assert.ok(!proj.some((f) => f.rule.startsWith("gitleaks:")));
});

// ── verdict parsing ────────────────────────────────────────────────────

test("parseAuditVerdict: strict json, fenced, garbage → REJECT", () => {
  assert.deepEqual(
    parseAuditVerdict('{"verdict":"APPROVE","findings":[]}'),
    { verdict: "APPROVE", findings: [], unparseable: false },
  );
  assert.equal(
    parseAuditVerdict('ok:\n```json\n{"verdict":"REJECT","findings":[{"problem":"x"}]}\n```').verdict,
    "REJECT",
  );
  const bad = parseAuditVerdict("I think it is fine");
  assert.equal(bad.verdict, "REJECT");
  assert.equal(bad.unparseable, true);
});

test("reviewVerdictOk: §16.7 strict JSON verdict line", () => {
  // The report ends with {"verdict":"OK"|"CHANGES","blockers":<n>} —
  // prose «ОК» alone no longer counts.
  assert.equal(reviewVerdictOk("ОК. Замечаний нет."), false);
  assert.equal(
    reviewVerdictOk('Замечаний нет\n{"verdict":"OK","blockers":0}'),
    true,
  );
  assert.equal(
    reviewVerdictOk('Итог\n{"verdict":"CHANGES","blockers":2}'),
    false,
  );
  // OK with open blockers is not accepted.
  assert.equal(
    reviewVerdictOk('{"verdict":"OK","blockers":1}'),
    false,
  );
  // PLUG-186: `blockers` is required — an OK without it (or with a
  // non-number) is not accepted.
  assert.equal(reviewVerdictOk('{"verdict":"OK"}'), false);
  assert.equal(reviewVerdictOk('{"verdict":"OK","blockers":"0"}'), false);
  // Last JSON verdict line wins.
  assert.equal(
    reviewVerdictOk(
      '{"verdict":"CHANGES","blockers":1}\n…\n{"verdict":"OK","blockers":0}',
    ),
    true,
  );
  // Ревью PLUG-244 заход 1 (Н8): JSON-хвост после прозы в той же строке
  // вердиктом НЕ считается — только отдельная строка-JSON.
  assert.equal(
    reviewVerdictOk('итог: {"verdict":"OK","blockers":0}'),
    false,
  );
  assert.equal(
    reviewVerdictOk('… {"verdict":"OK","blockers":0} …'),
    false,
  );
});

test("docsForChanges: map prefixes → docs, no map → null", () => {
  assert.deepEqual(
    docsForChanges(["plugins/foo/a.ts"], {
      "plugins/foo/": ["docs/specs/foo.md"],
    }),
    ["docs/specs/foo.md"],
  );
  assert.equal(docsForChanges(["x"], {}), null);
  assert.deepEqual(docsForChanges(["z"], { "plugins/foo/": ["d.md"] }), []);
});

// ── pipeline: runRelease / pumpReleases with a real temp repo ─────────

function gitR(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

function makeRepo(): { repo: string; remote: string; seed: string } {
  const base = makeTempDir("rel-");
  const remote = join(base, "remote.git");
  const repo = join(base, "wt");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", repo]);
  gitR(repo, ["config", "user.name", "Agent"]);
  gitR(repo, ["config", "user.email", "agent@x.io"]);
  gitR(repo, ["checkout", "-b", "feat-x"]);
  writeFileSync(join(repo, "f.txt"), "hello\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: x"]);
  gitR(repo, ["remote", "add", "origin", remote]);
  // main exists on remote with an older root commit
  execFileSync("git", ["init", join(base, "seed")]);
  const seed = join(base, "seed");
  gitR(seed, ["config", "user.name", "Agent"]);
  gitR(seed, ["config", "user.email", "agent@x.io"]);
  gitR(seed, ["checkout", "-b", "main"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: base"]);
  gitR(seed, ["remote", "add", "origin", remote]);
  gitR(seed, ["push", "origin", "main"]);
  gitR(repo, ["fetch", "origin"]);
  // Give the feature branch a real merge-base with main.
  gitR(repo, ["rebase", "origin/main"]);
  return { repo, remote, seed };
}

/** §18.3 / PLUG-457 (#678): копия с вынесенными метаданными
 * (`separate-git-dir`) — `repo_root` старой версии указывал на `meta`,
 * хотя рабочий корень — `repo`. */
function makeSeparateGitDirRepo(): {
  repo: string;
  meta: string;
  remote: string;
} {
  const base = makeTempDir("rel-sep-");
  const remote = join(base, "remote.git");
  const meta = join(base, "meta");
  const repo = join(base, "wt");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "--separate-git-dir", meta, repo]);
  gitR(repo, ["config", "user.name", "Agent"]);
  gitR(repo, ["config", "user.email", "agent@x.io"]);
  gitR(repo, ["checkout", "-b", "feat-x"]);
  writeFileSync(join(repo, "f.txt"), "hello\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: x"]);
  gitR(repo, ["remote", "add", "origin", remote]);
  const seed = join(base, "seed");
  execFileSync("git", ["init", seed]);
  gitR(seed, ["config", "user.name", "Agent"]);
  gitR(seed, ["config", "user.email", "agent@x.io"]);
  gitR(seed, ["checkout", "-b", "main"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: base"]);
  gitR(seed, ["remote", "add", "origin", remote]);
  gitR(seed, ["push", "origin", "main"]);
  gitR(repo, ["fetch", "origin"]);
  gitR(repo, ["rebase", "origin/main"]);
  return { repo, meta, remote };
}

function makeDeps(repo: string, overrides: Partial<{
  policyText: string;
  releaseText: string;
  comments: unknown[];
  dispatchFail: boolean;
  auditVerdict: string;
  auditStatus: string;
  reviewLevel: string;
  coordPath: string;
  ghCalls: string[][];
  /** Open PRs `gh pr list` reports — a thunk so tests can flip the
   * answer between release rounds. */
  ghPrList: () => unknown[];
  /** §18.3: ответ `gh` для команд вне встроенных заглушек (`auth
   * status` и пр.); undefined → стандартный `{}` с кодом 0. */
  ghFallback?: (
    args: string[],
  ) => { exitCode: number; stdout: string; stderr: string } | undefined;
  /** §17.3 (мелко 5): the reviewer thread's final output — the verdict
   * fallback when the task carries no verdict comment. */
  reviewThreadOutput: string | null;
  /** §17.3 (ревью PLUG-214): the executor thread's events — the step-1
   * check refuses while a turn is in flight. */
  execEvents: () => unknown[];
  /** §17.3 (ревью PLUG-216 п.2): the executor thread's status — the
   * primary turn signal; absent → the journal heuristic decides. */
  execStatus: string | null;
  /** §6 (r7): the executor copy path — a worktree path instead of the
   * main checkout exercises the settings-project resolution. */
  execPath: string;
  /** §6 (r7): the executor copy's branch (worktree copies cannot share
   * the main checkout's branch). */
  execBranch: string;
  /** §6 (r7/r8): what `bb project list --json` returns — absent, the
   * harness advertises the project that owns this repo (the r8
   * resolver needs SOME match — there is no delegation fallback). */
  projects?: unknown[];
  /** §6 (r8): `bb project list` exits non-zero — the resolver fails. */
  projectListFail?: boolean;
  /** §6 (r8): the local bb hostId — project sources on another hostId
   * never count as candidates. */
  localHostId?: string;
  /** §6 (r8): the delegation rows' `project_id` (default proj_main). */
  delegationProjectId?: string;
  /** §4.1 r28.1: mark the executor delegation «задача без кода». */
  execNoCode?: boolean;
  /** §4.1 r28.1: the executor round's own commit count (default 1). */
  execCommits?: number | null;
  /** r10 п.2: `bb plugin list --json` — установленные плагины
   * (rootDir → id) для postPublish. */
  pluginList?: () => unknown[];
  /** r10 п.2 (ревью Б2): `bb provider list --json` — реестр
   * провайдер→pluginId. */
  providerList?: () => unknown[];
  /** r10 п.2 (ревью Б2): `bb provider list` exits non-zero — реестр
   * не читается, консервативный пропуск. */
  providerListFail?: boolean;
  /** r10 п.2: `bb automation create` падает → строка «вручную». */
  automationCreateFail?: boolean;
  /** r10 п.2: `bb plugin reload` падает → «перезагрузка не удалась». */
  pluginReloadFail?: boolean;
  /** r10 п.5 (ревью Б4): первые N `threads.send` бросают. */
  sendFails?: number;
  /** r10 п.5 (ревью заход 4 Н5): ошибка, которой бросают первые N
   * send'ов (по умолчанию «send failed (test)»). */
  sendError?: () => Error;
  /** r10 п.5 (§46.3): тред координатора удалён — send бросает BbHttpError (по умолчанию thread_not_found из фикстуры; строка задаёт конкретный код, например "not_found"). */
  sendThreadGone?: boolean | string;
  presetEnvironmentKind?: string;
}> = {}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  // executor done + review done-OK — §17.3 (Б4): the review is bound to
  // the round's result sha via `continue_from`. The gate runs
  // `git cat-file -e` on it — a real repo needs a real commit.
  let RESULT_SHA = "f".repeat(40);
  try {
    RESULT_SHA = gitR(repo, ["rev-parse", "HEAD"]);
  } catch { /* fake path — the fake sha stands */ }
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: overrides.delegationProjectId ?? "proj_main",
    coordinatorThreadId: "thr_coord", level: "complex",
    route: "c", preset: "c", provider: "p",
    noCode: overrides.execNoCode,
  });
  store.setThreadInfo(exec.id, "thr_exec");
  store.setStatus(exec.id, "done");
  store.setRoundResult(exec.id, {
    branch: "feat-x", sha: RESULT_SHA,
    commits: overrides.execCommits === undefined ? 1 : overrides.execCommits,
    dirty: false,
  });
  const rev = store.insert({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: overrides.reviewLevel ?? "review",
    route: "r", preset: "r", provider: "p",
    continueFrom: RESULT_SHA,
  });
  store.setThreadInfo(rev.id, "thr_rev");
  store.setStatus(rev.id, "running");
  store.setStatusIf(rev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });
  /** Re-bind a review's sha — merged tests point it at `merged_sha`. */
  const bindReview = (sha: string, id = rev.id) =>
    db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?")
      .run(sha, id);
  const calls: string[][] = [];
  /** §4 r30: recorded `threads.spawn` calls of the audit dispatch. */
  const spawnCalls: unknown[] = [];
  const comments: string[] = [];
  const sent: string[] = [];
  const bbCli: BbCli = {
    run: async (args) => {
      calls.push(args);
      const key = args.join(" ");
      if (key.startsWith("tasks show"))
        return ok(JSON.stringify({
          task: {
            id: "task-1",
            key: args[2] ?? "PLUG-1",
            title: "do x",
            status: "in_review",
          },
          project: { name: "p", linkedBbProjectId: "proj_main" },
          subtasks: [],
          attachments: [],
          comments: overrides.comments ?? [
            {
              kind: "agent",
              threadId: "thr_rev",
              body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
              createdAt: "2026-01-01",
            },
          ],
        }));
      if (key.startsWith("tasks comment")) {
        comments.push(args[args.length - 1]!);
        return ok();
      }
      if (key.startsWith("thread show"))
        return ok(
          JSON.stringify({
            thread: {
              parentThreadId: "thr_coord",
              parentNotifications: "auto",
              visibility: "hidden",
            },
          }),
        );
      if (key.startsWith("tasks dispatch"))
        return overrides.dispatchFail
          ? { exitCode: 1, stdout: "", stderr: "boom" }
          : ok(JSON.stringify({ threadId: "thr_audit" }));
      if (key.startsWith("provider-retry status"))
        return ok(JSON.stringify({ retries: [] }));
      if (key.startsWith("provider-retry cancel")) return ok();
      if (key.startsWith("tasks preset show"))
        return ok(
          JSON.stringify({
            preset: {
              providerId: "p",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: overrides.presetEnvironmentKind ?? "project-default",
            },
          }),
        );
      if (key.startsWith("thread options"))
        return ok(JSON.stringify({ options: [] }));
      if (key.startsWith("plugin reload"))
        return overrides.pluginReloadFail
          ? { exitCode: 1, stdout: "", stderr: "reload boom" }
          : ok();
      if (key.startsWith("plugin list"))
        return ok(JSON.stringify(overrides.pluginList?.() ?? []));
      if (key.startsWith("provider list"))
        return overrides.providerListFail
          ? { exitCode: 1, stdout: "", stderr: "provider list boom" }
          : ok(JSON.stringify(overrides.providerList?.() ?? []));
      if (key.startsWith("automation create"))
        return overrides.automationCreateFail
          ? { exitCode: 1, stdout: "", stderr: "automation boom" }
          : ok();
      if (key.startsWith("project list"))
        return overrides.projectListFail
          ? { exitCode: 1, stdout: "", stderr: "project list boom" }
          : ok(JSON.stringify(
              overrides.projects ?? [{
                id: "proj_main",
                sources: [{
                  type: "local_path",
                  path: overrides.coordPath ?? repo,
                  isDefault: true,
                }],
              }],
            ));
      return ok();
    },
  };
  let sendFailsLeft = overrides.sendFails ?? 0;
  const stoppedThreads = new Set<string>();
  const queuedRows = new Map<string, { id: string; threadId: string }[]>();
  const coordEnvironment = (path: string, branchName: string | null) => ({
    id: "env_coord",
    projectId: "proj_main",
    hostId: overrides.localHostId ?? "host_test",
    path,
    isGitRepo: true,
    status: "ready",
    branchName,
  });
  const threads = {
    get: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_exec"
        ? { id: threadId, status: overrides.execStatus ?? undefined, environmentPath: overrides.execPath ?? repo, environmentBranchName: overrides.execBranch ?? "feat-x", parentThreadId: null }
        : threadId === "thr_coord" && overrides.coordPath
          ? { id: threadId, environmentPath: overrides.coordPath, environmentBranchName: null, parentThreadId: null, projectId: "proj_main", environment: coordEnvironment(overrides.coordPath, null) }
          : {
              id: threadId,
              status: stoppedThreads.has(threadId) ? "idle" : "active",
              parentThreadId: null,
              title: null,
              originPluginId: null,
              projectId: "proj_main",
              environment: threadId === "thr_coord" || threadId === "thr_other"
                ? coordEnvironment(repo, "feat-x")
                : null,
            },
    send: async (a: { threadId: string; input: unknown[] }) => {
      if (overrides.sendThreadGone) {
        // §46.3 п.3: заглушка отвечает формой BbHttpError из фикстуры BB 0.52
        // (по умолчанию code: "thread_not_found"; строка — для проверки старого "not_found").
        throw makeBbThreadGoneError(
          typeof overrides.sendThreadGone === "string"
            ? overrides.sendThreadGone
            : undefined,
        );
      }
      if (sendFailsLeft > 0) {
        sendFailsLeft--;
        throw overrides.sendError?.() ?? new Error("send failed (test)");
      }
      sent.push((a.input[0] as { text: string }).text);
      return {};
    },
    events: {
      list: async (a: { threadId?: string }) =>
        a?.threadId === "thr_exec" && overrides.execEvents !== undefined
          ? overrides.execEvents()
          : overrides.auditVerdict !== undefined
            ? [{
                seq: 9, type: "item/completed", createdAt: 1,
                data: { item: { type: "agentMessage", text: overrides.auditVerdict } },
              }]
            : [],
    },
    output: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_rev"
        ? { output: overrides.reviewThreadOutput ?? null }
        : overrides.auditVerdict !== undefined
          ? { output: overrides.auditVerdict }
          : { output: null },
  };
  const tmp = makeTempDir("hooks-");
  const deps = {
    store, bbCli, threads: threads as never,
    cmd: { run: async (file: string, args: string[], o?: { cwd?: string; stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
      if (file === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
      if (file === "gh") {
        overrides.ghCalls?.push(args);
        if (args[0] === "pr" && args[1] === "list")
          return {
            exitCode: 0,
            stdout: JSON.stringify(overrides.ghPrList?.() ?? []),
            stderr: "",
          };
        // §17.3 (Б1): `gh pr create` prints the URL as plain text, not
        // JSON — the mock returns the real output format.
        if (args[0] === "pr" && args[1] === "create")
          return {
            exitCode: 0,
            stdout: "https://example.test/pr/7\n",
            stderr: "",
          };
        const fb = overrides.ghFallback?.(args);
        if (fb) return fb;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
          env: { ...process.env, ...(o?.env ?? {}) },
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
      }
    } } as CmdRunner,
    stepsDeps: {
      store, bbCli,
      policy: () => parsePolicy(overrides.policyText ?? POLICY).policy,
      serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
      threads: {
        get: threads.get,
        spawn: async (a: unknown) => {
          spawnCalls.push(a);
          if (overrides.dispatchFail) {
            const e = new Error("HTTP 400: boom") as Error & {
              code: string | null;
              status: number;
            };
            e.code = "invalid_params";
            e.status = 400;
            throw e;
          }
          return { id: "thr_audit" };
        },
        list: async () => [],
        update: async () => ({}),
        stop: async ({ threadId }: { threadId: string }) => {
          stoppedThreads.add(threadId);
          return {};
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) =>
            [...(queuedRows.get(threadId) ?? [])],
          delete: async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
            queuedRows.set(
              threadId,
              (queuedRows.get(threadId) ?? []).filter((row) => row.id !== queuedMessageId),
            );
            return {};
          },
        },
        updatePluginMetadata: async () => ({}),
      },
      primaryHostId: async () => "host_test",
    },
    serverCapabilities: async () => ({ atomicThreadSpawnMetadata: true, immutablePluginMetadata: true, version: "0.50.0" }),
    loadPolicy: async () => parsePolicy(overrides.policyText ?? POLICY),
    loadReleaseConfig: () =>
      parseReleaseConfig(overrides.releaseText ?? RELEASE_CFG),
    probes: {
      delegationByThreadId: (id: string) => store.byThreadId(id),
      hasFreshDispatching: () => false,
      roleByThreadId: (id: string) =>
        id === "thr_coord" ? "orchestrator" : undefined,
    },
    hooksDir: () => tmp,
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => makeTempDir("pkt-"),
    localHostId: async () => overrides.localHostId ?? "host_test",
    enqueue: <T>(f: () => Promise<T>) => f(),
    t: undefined as T | undefined,
    now: undefined as (() => number) | undefined,
    spawn: undefined as ReleaseDeps["spawn"],
    killGraceMs: undefined as ReleaseDeps["killGraceMs"],
    log: {},
  } satisfies ReleaseDeps;
  (deps.stepsDeps as { cmd?: unknown; localHostId?: unknown }).cmd = deps.cmd;
  (deps.stepsDeps as { cmd?: unknown; localHostId?: unknown }).localHostId = deps.localHostId;
  return { deps, store, calls, spawnCalls, comments, sent, tmp, exec, rev, bindReview, db, stoppedThreads, queuedRows };
}

test("release: refuses without release config / level / coordinator", async () => {
  const { deps } = makeDeps("/tmp/none");
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD, }, { ...deps, loadReleaseConfig: () => parseReleaseConfig("") }),
    (e: unknown) => (e as OrchestratorError).code === "release-disabled",
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, {
      ...deps,
      loadPolicy: async () =>
        parsePolicy(JSON.stringify({ version: 1,
  publicProjects: ["proj_bb", "proj_main"], levels: { simple: { chain: ["s"] } }, routes: { s: { preset: "s", provider: "p" } } })),
    }),
    (e: unknown) => (e as OrchestratorError).code === "release-level-missing",
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: { ...COORD, threadId: "thr_other", parentThreadId: "p" } }, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-a-coordinator",
  );
});

test("§24.1 п.6 (16): release refuses during live checkout migration with live-checkout-migrating", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  saveLiveCheckoutRequest(store, {
    id: "lc-test-16",
    projectId: "proj_main",
    repoRoot: repo,
    canonicalRoot: canonicalRepoPath(repo),
    liveDir: join(repo, "..", "live-copy"),
    targetBranch: "main",
    requestedBy: null,
    requestedAt: Date.now(),
    status: "migrating",
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "live-checkout-migrating",
  );
});

test("release happy path: приёмка → sync → скан → аудит раздан", async () => {
  const { repo } = makeRepo();
  // branch off main so merge-base exists
  const { deps, store, spawnCalls } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  const row = store.getRelease(res.releaseId)!;
  assert.equal(row.status, "auditing");
  assert.equal(row.target_action, "push");
  assert.equal(spawnCalls.length, 1, "audit dispatched via own spawn");
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  assert.equal(audit.status, "running");
  assert.equal(store.threadRole("thr_audit")?.role, "release-auditor");
});

test("§31.9 Connected standard release in shadow mode: accepted task without graph succeeds, new task / different sha rejects", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls } = makeDeps(repo);
  (deps as any).workGraphMode = "shadow";
  (deps as any).stepsDeps.workGraphMode = "shadow";

  // Verify DB state: count(task_queue) = 0, count(task_spec_contracts) = 0
  assert.equal(store.listAllTasks().length, 0);
  assert.equal(store.getSpecContract("PLUG-1"), null);

  // 1. Accepted task without task_queue or task_spec_contracts:
  // Must pass verifyReleaseDocumentsGate at line 2980 and reach auditing
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);

  // 2. Different SHA: if published commit differs from reviewed commit, must reject
  const { repo: repo2 } = makeRepo();
  const { deps: deps2, store: store2 } = makeDeps(repo2);
  (deps2 as any).workGraphMode = "shadow";
  (deps2 as any).stepsDeps.workGraphMode = "shadow";
  const exec2 = store2.delegationsByTask("PLUG-1").find(d => d.level !== "review")!;
  store2.setRoundResult(exec2.id, {
    branch: "feat-x",
    sha: "1111111111111111111111111111111111111111",
    commits: 1,
    dirty: false,
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2),
    (e: any) => e.code === "release-refused" || e.code === "spec-gate-violation",
  );

  // 3. New task without any delegation or review records: must reject
  await assert.rejects(
    runRelease({ taskKey: "PLUG-NEW", caller: COORD }, deps),
    (e: any) => Boolean(e),
  );
});

test("§31.9 Release candidate selection: reproduces live records #1553/#1744/#1745 (verifier confirms SHA bound to source code)", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls, db } = makeDeps(repo);
  (deps as any).workGraphMode = "shadow";
  (deps as any).stepsDeps.workGraphMode = "shadow";

  // Base commit in repo (original release artifact)
  const PREV_SHA = gitR(repo, ["rev-parse", "HEAD"]);

  // Create successor commit with test-only changes
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "tests", "candidate.test.ts"), "test('ok', () => {});\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "test: add test file"]);
  const VERIFIED_SHA = gitR(repo, ["rev-parse", "HEAD"]);

  // Clean out delegations seeded by makeDeps
  db.prepare("DELETE FROM delegations WHERE task_key = 'PLUG-1'").run();

  // 1. Release artifact (like release #333) for PLUG-1 in proj_main
  const rel = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  store.updateRelease(rel.id, {
    headSha: PREV_SHA,
    status: "failed",
  });

  // 2. #1744: auditor review on VERIFIED_SHA with OK verdict in proj_main
  const rev1744 = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
    continueFrom: VERIFIED_SHA,
  });
  store.setThreadInfo(rev1744.id, "thr_rev");
  store.setStatus(rev1744.id, "running");
  store.setStatusIf(rev1744.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  // 3. #1745: verifier round confirming VERIFIED_SHA with no_code=1, result_commits=0 in proj_main
  const exec1745 = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "c",
    preset: "c",
    provider: "p",
    noCode: true,
  });
  store.setThreadInfo(exec1745.id, "thr_exec");
  store.setStatus(exec1745.id, "done");
  store.setRoundResult(exec1745.id, {
    branch: "feat-x",
    sha: VERIFIED_SHA,
    commits: 0,
    dirty: false,
  });

  // Standard release must succeed, resolving transition contract on VERIFIED_SHA and reaching auditing
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

test("§31.9 Release candidate negative: old done-round and OK on candidate, but without proven transfer or in other project -> reject", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  (deps as any).workGraphMode = "shadow";
  (deps as any).stepsDeps.workGraphMode = "shadow";

  const BASE_SHA = gitR(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "src_production.ts"), "export const prod = 1;\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: production change"]);
  const CANDIDATE_SHA = gitR(repo, ["rev-parse", "HEAD"]);

  db.prepare("DELETE FROM delegations WHERE task_key = 'PLUG-1'").run();

  // Old done-round exists on task
  const oldExec = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
    noCode: false,
  });
  store.setThreadInfo(oldExec.id, "thr_old");
  store.setStatus(oldExec.id, "done");
  store.setRoundResult(oldExec.id, {
    branch: "feat-old",
    sha: BASE_SHA,
    commits: 1,
    dirty: false,
  });

  // Review OK on CANDIDATE_SHA
  const rev = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
    continueFrom: CANDIDATE_SHA,
  });
  store.setThreadInfo(rev.id, "thr_rev");
  store.setStatus(rev.id, "running");
  store.setStatusIf(rev.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  // Verifier on CANDIDATE_SHA
  const verifier = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "c",
    preset: "c",
    provider: "p",
    noCode: true,
  });
  store.setThreadInfo(verifier.id, "thr_exec");
  store.setStatus(verifier.id, "done");
  store.setRoundResult(verifier.id, {
    branch: "feat-x",
    sha: CANDIDATE_SHA,
    commits: 0,
    dirty: false,
  });

  // Case A: No release artifact exists (only old done-round) -> must reject
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: any) => e.code === "release-refused" && (e.message.includes("rel.noCode") || e.message.includes("задача без кода")),
  );

  // Case B: Release artifact exists, but in a different project -> must reject
  const relDiffProject = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_other",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  store.updateRelease(relDiffProject.id, {
    headSha: BASE_SHA,
    status: "failed",
  });

  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: any) => e.code === "release-refused" && (e.message.includes("rel.noCode") || e.message.includes("задача без кода")),
  );

  // Case C: Release artifact exists in same project, but transfer has production changes (not test/doc) -> must reject
  db.prepare("UPDATE releases SET project_id = 'proj_main' WHERE id = ?").run(relDiffProject.id);

  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: any) => e.code === "release-refused" && (e.message.includes("rel.noCode") || e.message.includes("задача без кода")),
  );
});

test("§31.9 Review gate canonical SHA matching: two different full 40-char SHAs sharing prefix must NOT match; short ref resolves in repo", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls, db } = makeDeps(repo);
  (deps as any).workGraphMode = "shadow";
  (deps as any).stepsDeps.workGraphMode = "shadow";

  // Create second commit
  writeFileSync(join(repo, "b.txt"), "b\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "commit b"]);
  const FULL_SHA_2 = gitR(repo, ["rev-parse", "HEAD"]);

  db.prepare("DELETE FROM delegations WHERE task_key = 'PLUG-1'").run();

  // Executor is on FULL_SHA_2
  const exec = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
    noCode: false,
  });
  store.setThreadInfo(exec.id, "thr_exec");
  store.setStatus(exec.id, "done");
  store.setRoundResult(exec.id, {
    branch: "feat-x",
    sha: FULL_SHA_2,
    commits: 1,
    dirty: false,
  });

  // Review is on a synthetic full 40-char SHA that shares the first 8 characters with FULL_SHA_2
  const FAKE_PREFIX_SHA = FULL_SHA_2.slice(0, 8) + "0".repeat(32);
  const revPrefix = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
    continueFrom: FAKE_PREFIX_SHA,
  });
  store.setThreadInfo(revPrefix.id, "thr_rev");
  store.setStatus(revPrefix.id, "running");
  store.setStatusIf(revPrefix.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  // Case A: Different 40-char SHA sharing 8-char prefix MUST NOT match -> must reject
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: any) => e.code === "release-refused" && (e.message.includes("rel.missingNoReview") || e.message.includes("нет ревью")),
  );

  // Case B: Valid short ref (e.g. 10 chars) of FULL_SHA_2 resolves in repo and matches
  const SHORT_REF = FULL_SHA_2.slice(0, 10);
  db.prepare("UPDATE delegations SET continue_from = ? WHERE id = ?").run(SHORT_REF, revPrefix.id);

  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

// §25 (r33.4): the caller gate is the orchestrator ROLE — a thread that
// became orchestrator releases another coordinator's delegation; the
// `coordinator_thread_id` author match is gone.
test("§25: an orchestrator-role caller releases another coordinator's delegation", async () => {
  const { repo } = makeRepo();
  const { deps, spawnCalls } = makeDeps(repo);
  deps.probes.roleByThreadId = (id: string) =>
    id === "thr_other" || id === "thr_coord" ? "orchestrator" : undefined;
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: { ...COORD, threadId: "thr_other" } },
    deps,
  );
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

// ── PLUG-229: server-side threads.get (environmentId → env show) ─────

test("PLUG-229: SDK thread без envPath — копия из environment show", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  const shown: string[] = [];
  // The real SDK thread carries `environmentId` only — the mocked
  // `environmentPath`/`environmentBranchName` hid the bug on live runs.
  const sdkGet = async ({ threadId }: { threadId: string }) =>
    threadId === "thr_exec"
      ? {
          id: threadId,
          status: "idle",
          environmentId: "env_exec",
          parentThreadId: null,
          title: null,
          originPluginId: null,
          projectId: "proj_main",
        }
      : {
          id: threadId,
          parentThreadId: null,
          title: null,
          originPluginId: null,
          projectId: "proj_main",
        };
  (deps.threads as ReleaseThreads).get = releaseThreadsGet(sdkGet, async (envId) => {
    shown.push(envId);
    return { path: repo, branchName: "feat-x" };
  });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  // Step 1's copy read + the §17.3 turn gate both go through the wrap.
  assert.deepEqual(shown, ["env_exec", "env_exec"]);
});

test("PLUG-229: без environmentId — прежний отказ «нет рабочей копии»", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  (deps.threads as ReleaseThreads).get = releaseThreadsGet(
    async ({ threadId }: { threadId: string }) => ({ id: threadId }),
    async () => ({ path: repo, branchName: "feat-x" }),
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /нет рабочей копии/.test((e as OrchestratorError).message),
  );
});

test("PLUG-229: ошибка environment show → поля null → тот же отказ", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  (deps.threads as ReleaseThreads).get = releaseThreadsGet(
    async ({ threadId }: { threadId: string }) =>
      threadId === "thr_exec"
        ? { id: threadId, environmentId: "env_gone" }
        : { id: threadId },
    async () => {
      throw new Error("environment show: no such environment");
    },
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );
});

test("release r7: настройка — по проекту репозитория копии исполнителя", async () => {
  const { repo } = makeRepo();
  // The executor copy is a linked worktree of the repo nested inside a
  // parent project's directory — the spec's own scenario.
  const wt = join(makeTempDir("exec-"), "copy");
  gitR(repo, ["worktree", "add", "-b", "exec-copy", wt, "HEAD"]);
  const { deps } = makeDeps(repo, {
    execPath: wt,
    execBranch: "exec-copy",
    projects: [
      { id: "proj_par", sources: [{ type: "local_path", path: tmpdir(), isDefault: true }] },
      { id: "proj_repo", sources: [{ type: "local_path", path: repo, isDefault: true }] },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_repo: {}, proj_main: { excluded: true } },
    }),
  });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  // proj_main (the delegation project) is excluded — only the repo
  // project's settings let the release through.
  assert.equal(res.ok, true);
  assert.equal(res.settingsProjectId, "proj_repo");
  assert.equal(res.delegationProjectId, "proj_main");
});

test("release r7: excluded у проекта репозитория → отказ с обоими id", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, {
    projects: [
      { id: "proj_repo", sources: [{ type: "local_path", path: repo, isDefault: true }] },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_repo: { excluded: true }, proj_main: {} },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => {
      const x = e as OrchestratorError;
      assert.equal(x.code, "release-excluded");
      assert.match(x.message, /proj_repo/);
      assert.match(x.message, /proj_main/);
      return true;
    },
  );
});

test("release r8: ни один проект не совпал → отказ, не проект делегирования", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, {
    projects: [],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_main: { target: { action: "push", branch: "dev" } } },
    }),
  });
  // §6 (r8): no path candidate and no origin match — the gate fails
  // closed, never substituting the delegation project.
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-unknown",
  );
});

test("settingsProjectId r8: ошибка git → отказ, не проект делегирования", async () => {
  const cmd: CmdRunner = {
    run: async () => ({ exitCode: 1, stdout: "", stderr: "fatal" }),
  };
  const bbCli: BbCli = { run: async () => ok("[]") };
  await assert.rejects(
    settingsProjectId({ cmd, bbCli }, "/no/such/dir", "proj_main", null),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-unknown",
  );
});

test("settingsProjectId: worktree → проект основного каталога репозитория", async () => {
  const { repo } = makeRepo();
  const wt = join(makeTempDir("exec-"), "copy");
  gitR(repo, ["worktree", "add", "--detach", wt, "HEAD"]);
  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
      }
    },
  };
  const bbCli: BbCli = {
    run: async () =>
      ok(JSON.stringify([
        { id: "proj_repo", sources: [{ type: "local_path", path: repo, isDefault: true }] },
      ])),
  };
  // resolving from the worktree copy finds the main checkout's project
  assert.equal(
    await settingsProjectId({ cmd, bbCli }, wt, "proj_main", null),
    "proj_repo",
  );
  // and from the checkout itself
  assert.equal(
    await settingsProjectId({ cmd, bbCli }, repo, "proj_main", null),
    "proj_repo",
  );
});

test("§2 п.0/§6 п.5: separate-git-dir — выкладка из связанной копии отклоняется, корень основной копии один", async () => {
  const base = makeTempDir("rel-sgd-");
  const main = join(base, "main");
  const meta = join(base, "meta.git");
  mkdirSync(main, { recursive: true });
  execFileSync("git", [
    "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, main,
  ]);
  gitR(main, ["config", "user.name", "Agent"]);
  gitR(main, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(main, "base.txt"), "base\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "chore: base"]);
  // §6 п.3: совпадающий origin — проект настройки разрешим по нему, чтобы
  // проверка дошла именно до блокировки цели §2 п.0.
  gitR(main, ["remote", "add", "origin", "https://github.com/acme/sg.git"]);
  const wt = join(base, "copy");
  gitR(main, ["worktree", "add", "-b", "exec-copy", wt, "HEAD"]);

  const runReal: CmdRunner = {
    run: async (file, args, o) => {
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return {
          exitCode: x.status ?? 1,
          stdout: x.stdout ?? "",
          stderr: x.stderr ?? "",
        };
      }
    },
  };

  // (а) основная копия даёт единый корень, связанная — fail-closed.
  assert.equal(await repoMainDir({ cmd: runReal }, main), realpathSync(main));
  await assert.rejects(
    repoMainDir({ cmd: runReal }, wt),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );

  // (б) выкладка из связанной копии отклоняется до захвата цели: её
  // собственный путь не становится `repo_root`.
  const { deps } = makeDeps(main, {
    execPath: wt,
    execBranch: "exec-copy",
    projects: [
      {
        id: "proj_sg",
        gitRemoteUrl: "https://github.com/acme/sg.git",
        sources: [{ type: "local_path", path: main, isDefault: true }],
      },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_sg: {} },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );
});

test("settingsProjectId §6 п.5: ошибка git worktree list (128) — отказ до bb project list и origin", async () => {
  const { repo } = makeRepo();
  gitR(repo, ["remote", "set-url", "origin", "https://github.com/acme/two.git"]);
  const calls: string[][] = [];
  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      calls.push([file, ...args]);
      if (
        file === "git" &&
        args.includes("worktree") &&
        args.includes("list")
      ) {
        return {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: worktree list failed (test)",
        };
      }
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return {
          exitCode: x.status ?? 1,
          stdout: x.stdout ?? "",
          stderr: x.stderr ?? "",
        };
      }
    },
  };
  const bbCalls: string[][] = [];
  const bbCli: BbCli = {
    run: async (args) => {
      bbCalls.push(args);
      return ok(JSON.stringify([
        {
          id: "proj_t",
          gitRemoteUrl: "https://github.com/acme/two.git",
          sources: [{ type: "local_path", path: repo, isDefault: true }],
        },
      ]));
    },
  };
  const cfg = parseReleaseConfig(JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: { proj_t: {} },
  })).config!;
  await assert.rejects(
    settingsProjectId({ cmd, bbCli }, repo, "proj_main", cfg),
    (e: unknown) => {
      const x = e as OrchestratorError;
      assert.equal(x.code, "release-settings-unknown");
      assert.match(x.message, /128/);
      return true;
    },
  );
  assert.deepEqual(bbCalls, []);
  assert.ok(
    !calls.some((c) => c.join(" ").includes("remote get-url origin")),
    "origin must not be queried after a worktree-list failure",
  );
});

test("release: scan finding (cat 2 identity) refuses before audit", async () => {
  const { repo } = makeRepo();
  const { deps, store, calls, spawnCalls } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Other <o@x.io>",
      defaults: { target: { action: "push", branch: "main" } },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /commit-identity|личность/.test((e as OrchestratorError).message),
  );
  assert.ok(!calls.some((c) => c.join(" ").startsWith("tasks dispatch")));
  assert.equal(spawnCalls.length, 0, "no audit spawn either");
  assert.equal(store.releasesByStatuses(["auditing"]).length, 0);
});

test("release: dirty worktree refuses (step 2)", async () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, "dirty.txt"), "x");
  const { deps } = makeDeps(repo);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => /незакоммиченные/.test((e as OrchestratorError).message),
  );
});

test("release: not-OK review refuses at step 1", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, {
    comments: [
      {
        kind: "agent",
        threadId: "thr_rev",
        body: 'ЕСТЬ ЗАМЕЧАНИЯ: …\n{"verdict":"CHANGES","blockers":2}',
        createdAt: "x",
      },
    ],
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => /не «OK»/.test((e as OrchestratorError).message),
  );
});

test("pump: REJECT verdict → rejected + coordinator message", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"REJECT","findings":[{"file":"f.ts","line":1,"problem":"leak ghp_abcdef123456","fix":"remove"}]}',
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "done");
  const s = await pumpReleases(deps);
  assert.equal(s.rejected, 1);
  assert.equal(store.list()[0] && store.releasesByStatuses(["rejected"]).length, 1);
  assert.ok(sent.some((m) => m.includes("REJECT")));
  assert.ok(!sent.some((m) => m.includes("ghp_abcdef123456"))); // masked
});

test("pump: APPROVE → push to target, token consumed, task done", async () => {
  const { repo, remote } = makeRepo();
  const { deps, store, calls, tmp } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "done");
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const rel = store.releasesByStatuses(["published"])[0]!;
  // remote actually received the commit
  const remoteLog = execFileSync("git", ["--git-dir", remote, "log", "--format=%H", "-1", "main"], { encoding: "utf8" }).trim();
  assert.equal(remoteLog, rel.head_sha);
  assert.ok(calls.some((c) => c.join(" ").includes("--status done")));
});

test("PLUG-602 R3: уборка А стоит — вердикт Б в том же такте публикует её, уборка Б — после А", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  const started: string[] = [];
  const finish: (() => void)[] = [];
  const deps2: ReleaseDeps = {
    ...deps,
    taskCleanup: ({ taskKey }) =>
      new Promise((resolve) => {
        started.push(taskKey);
        finish.push(() =>
          resolve({ envsRemoved: 0, branchesRemoved: 0, threadsArchived: 0, rescued: 0, kept: [] }),
        );
      }),
  };
  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 400 && !cond(); i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(cond(), what);
  };
  const a = store.insertRelease({
    taskKey: "PLUG-2", projectId: "proj_main", coordinatorThreadId: "thr_coord",
    repoPath: repo, branch: "main", targetAction: "push", targetBranch: "main",
    settingsProjectId: "proj_main", repoRoot: repo,
  });
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "origin/main"], { encoding: "utf8" }).trim();
  store.updateRelease(a.id, { status: "published", headSha: sha, publishedSha: sha });
  await pumpReleases(deps2);
  await until(() => started.length === 1, "уборка А началась");

  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  store.setStatus(store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id, "done");
  const s = await pumpReleases(deps2);
  assert.equal(s.published, 1);
  assert.ok(sent.some((m) => /выложено PLUG-1/.test(m)), JSON.stringify(sent));
  assert.deepEqual(started, ["PLUG-2"]);
  finish[0]!();
  await until(() => started.length === 2, "уборка Б началась после А");
  assert.deepEqual(started, ["PLUG-2", "PLUG-1"]);
  finish[1]!();
});

test("§24.1 п.1 (аудит р.3 п.5): шаг 6 с настоящим hooks doctor — без хуков hooks-missing, с установленными — публикация", async () => {
  const { installHooks } = await import("../src/hooks.js");
  const prevG = process.env.GIT_CONFIG_GLOBAL;
  const gcfg = join(makeTempDir("hooks-"), "gitconfig");
  writeFileSync(gcfg, "[user]\n\tname = T\n\temail = t@example.invalid\n");
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  try {
    // 1) no hooks installed → the real doctor refuses step 6
    {
      const { repo } = makeRepo();
      const { deps, store } = makeDeps(repo, { auditVerdict: '{"verdict":"APPROVE","findings":[]}' });
      const real = { ...deps, hooksDoctor: undefined };
      await runRelease({ taskKey: "PLUG-1", caller: COORD }, real);
      store.setStatus(store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id, "done");
      const s = await pumpReleases(real);
      assert.equal(s.failed, 1);
      assert.match(store.releasesByStatuses(["failed"])[0]!.error ?? "", /hooks-missing/);
    }
    // 2) hooks installed into the release hooks dir (isolated global) → published
    {
      const { repo, remote } = makeRepo();
      const { deps, store, tmp } = makeDeps(repo, { auditVerdict: '{"verdict":"APPROVE","findings":[]}' });
      await installHooks({ hooksDir: tmp });
      const real = { ...deps, hooksDoctor: undefined };
      await runRelease({ taskKey: "PLUG-1", caller: COORD }, real);
      store.setStatus(store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id, "done");
      const s = await pumpReleases(real);
      assert.equal(s.published, 1, JSON.stringify(store.releasesByStatuses(["failed"])[0] ?? null));
      const rel = store.releasesByStatuses(["published"])[0]!;
      const remoteLog = execFileSync("git", ["--git-dir", remote, "log", "--format=%H", "-1", "main"], { encoding: "utf8" }).trim();
      assert.equal(remoteLog, rel.head_sha);
    }
  } finally {
    process.env.GIT_CONFIG_GLOBAL = prevG;
  }
});

test("pump: audit chain exhausted → failed + message", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "failed");
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1);
  assert.ok(sent.some((m) => /исчерпана/.test(m)));
});

test("push token file: branch+sha+expiry, one file per run (§16.6)", () => {
  const dir = makeTempDir("tok-");
  const file = writePushToken(dir, "abc123", "main");
  const data = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(data.sha, "abc123");
  assert.equal(data.branch, "main");
  assert.ok(data.expiresAt > Date.now());
  assert.match(file, /push-token-[0-9a-f]+\.json$/);
  // two runs — two files, nothing clobbered
  const file2 = writePushToken(dir, "def456", "dev");
  assert.notEqual(file, file2);
  assert.ok(readFileSync(file, "utf8").includes("abc123"));
});

// ── review findings 1–9 ────────────────────────────────────────────────

test("f1: allow does NOT suppress categories 1-2", async () => {
  const cmd: CmdRunner = { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
  const findings = await machineScan(cmd, {
    repoPath: "/r", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    commits: [],
    added: [
      { file: "docs/PLAN.md", line: 1, text: "vless://srv/x y@gmail.com" },
      { file: "docs/PLAN.md", line: 2, text: "proj_abc1234567" },
    ],
    leaks: {
      machine: "block",
      bbIds: "warn",
      trailers: "warn",
      allow: ["docs/"],
    },
  });
  assert.ok(findings.some((f) => f.category === 1));
  assert.ok(findings.some((f) => f.category === 2 && f.rule === "personal-email"));
  assert.ok(!findings.some((f) => f.category === 4));
});

test("f1.1: real thread ID thr_[a-z0-9]{10} in docs/ is banned and NOT suppressed by leaks.allow", async () => {
  const cmd: CmdRunner = { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
  const findings = await machineScan(cmd, {
    repoPath: "/r", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    commits: [],
    added: [
      { file: "docs/PLAN.md", line: 1, text: "reference to thr_dsjymhnts5" },
    ],
    leaks: {
      machine: "block",
      bbIds: "warn",
      trailers: "warn",
      allow: ["docs/"],
    },
  });
  const docLeak = findings.find((f) => f.category === 4 && f.rule === "bb-thread-id");
  assert.ok(docLeak, "Must produce a category 4 bb-thread-id finding even with docs/ in allow");
  assert.equal(docLeak.severity, "block", "Docs thread ID finding must have severity block");
});

test("f2: maskSecrets applied to fix and file fields", async () => {
  const { repo } = makeRepo();
  const { deps, sent, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"REJECT","findings":[{"file":"f ghp_abcdef1234567890","problem":"p sk-abcdefghijklmnop1234","fix":"use ghp_abcdef1234567890"}]}',
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(store.latestDelegationByTaskAndLevel("PLUG-1","release-audit")!.id, "done");
  await pumpReleases(deps);
  assert.ok(sent.length && !sent.some((m) => m.includes("ghp_abcdef1234567890") || m.includes("sk-abcdefghijklmnop1234")));
});

test("f3: gitInstructions + roles forbid bypass flags", async () => {
  const { DEFAULT_GIT_INSTRUCTIONS } = await import("../src/instructions.js");
  assert.match(DEFAULT_GIT_INSTRUCTIONS, /--no-verify/);
  assert.match(DEFAULT_GIT_INSTRUCTIONS, /core\.hooksPath/);

});

test("f8: shaWasReleased counts only published releases", () => {
  const { store } = makeDeps("/tmp/x");
  const r = store.insertRelease({
    taskKey: "PLUG-9", projectId: "p", coordinatorThreadId: "t",
    repoPath: "/r", branch: "b", targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(r.id, { headSha: "abc", status: "rejected" });
  assert.equal(store.shaWasReleased("abc"), false);
  store.updateRelease(r.id, { status: "published", publishedSha: "abc" });
  assert.equal(store.shaWasReleased("abc"), true);
});

test("f9: task-key template flags PLUG-123, not UTF-8", async () => {
  const cmd: CmdRunner = { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
  const findings = await machineScan(cmd, {
    repoPath: "/r", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    commits: [],
    added: [
      { file: "a.md", line: 1, text: "see PLUG-123" },
      { file: "b.md", line: 1, text: 'charset="UTF-8"' },
    ],
    leaks: { machine: "block", bbIds: "warn", trailers: "warn", allow: [] },
    // §16.6: the template itself is tested — `threadIds` off, else
    // task-key is exempt like `thr_…` (PLUG-189).
    threadIds: false,
  });
  const keys = findings.filter((f) => f.rule === "task-key");
  assert.equal(keys.length, 1);
  assert.equal(keys[0]!.file, "a.md");
});

// ── N1: non-string verdict finding fields → rejected, not failed ──────

test("N1: parseAuditVerdict coerces numeric/missing finding fields", () => {
  const v = parseAuditVerdict(
    '{"verdict":"REJECT","findings":[{"category":2,"file":123,"line":"x","problem":"leak","fix":42},{"problem":"g"}],"extra":true}',
  );
  assert.equal(v.verdict, "REJECT");
  assert.equal(v.unparseable, false);
  assert.equal(v.findings.length, 2);
  const f = v.findings[0]!;
  assert.strictEqual(f.category, "2");
  assert.strictEqual(f.file, "123");
  assert.equal(f.line, undefined); // "x" is not finite
  assert.strictEqual(f.fix, "42");
  // findings not an array → empty list, still parses
  const v2 = parseAuditVerdict('{"verdict":"REJECT","findings":"oops"}');
  assert.equal(v2.verdict, "REJECT");
  assert.equal(v2.findings.length, 0);
});

test("N1: pump on non-string verdict fields → rejected, no exception", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict:
      '{"verdict":"REJECT","findings":[{"category":2,"file":123,"line":"x","problem":"leak ghp_abcdef1234567890","fix":42}]}',
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.rejected, 1);
  assert.equal(s.failed, 0);
  assert.equal(store.releasesByStatuses(["rejected"]).length, 1);
  assert.equal(store.releasesByStatuses(["failed"]).length, 0);
  assert.ok(sent.some((m) => m.includes("REJECT")));
  // still masked even through coercion
  assert.ok(!sent.some((m) => m.includes("ghp_abcdef1234567890")));
});


// ── §2.3 r24: reviews on any auditor-role level count at step 1 ──────

test("release step 1: a review on an arbitrary auditor level counts", async () => {
  const { repo } = makeRepo();
  const policy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      "release-audit": { chain: ["ra"], autoFallback: true },
      "review-mid": { role: "auditor", chain: ["ra"] },
      complex: { chain: ["ra"] },
    },
    routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
  });
  const { deps } = makeDeps(repo, {
    policyText: policy,
    reviewLevel: "review-mid",
  });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("release step 1: auditor-level rows never count as executor work", async () => {
  const { repo } = makeRepo();
  // "complex" is declared auditor here — its done row must not satisfy
  // the executor requirement.
  const policy = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    levels: {
      "release-audit": { chain: ["ra"], autoFallback: true },
      complex: { role: "auditor", chain: ["ra"] },
    },
    routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
  });
  const { deps } = makeDeps(repo, { policyText: policy });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      /нет делегирования/.test((e as OrchestratorError).message),
  );
});

// ── §16.6 r25: publishable branch, -m, per-commit scan, threadIds ──────

test("release: merged round publishes merged_into from coordinator copy", async () => {
  const { remote } = makeRepo();
  const base = makeTempDir("rel-coord-");
  const coord = join(base, "coord");
  execFileSync("git", ["clone", "--branch", "main", remote, coord]);
  gitR(coord, ["config", "user.name", "Agent"]);
  gitR(coord, ["config", "user.email", "agent@x.io"]);
  gitR(coord, ["checkout", "-b", "work"]);
  writeFileSync(join(coord, "merged.txt"), "merged\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "feat: merged result"]);
  // Executor env deliberately absent — a merged result must come from
  // the coordinator's copy, not the executor's.
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  const mergedSha = gitR(coord, ["rev-parse", "HEAD"]);
  store.setMerged(exec.id, {
    into: "work",
    sha: mergedSha,
  });
  bindReview(mergedSha);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const row = store.getRelease(res.releaseId)!;
  assert.equal(row.branch, "work");
  assert.equal(row.repo_path, coord);
  assert.equal(res.status, "auditing");
});

test("release: sync merge message carries no branch names or ids (§16.6)", async () => {
  const { repo, seed } = makeRepo();
  // Advance main so the sync step must create a merge commit.
  writeFileSync(join(seed, "new.txt"), "new\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: more"]);
  gitR(seed, ["push", "origin", "main"]);
  const { deps } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const msg = gitR(repo, ["log", "-1", "--format=%B"]);
  assert.match(msg, /^merge [0-9a-f]{7}\s*$/);
  assert.ok(!/feat-x|origin\/main|thr_/.test(msg));
});

test("release: leak added and removed inside the range is still caught (§16.6)", async () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, "leak.txt"), `path ${LEAK_HOME_PATH}\n`);
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "wip: leak"]);
  execFileSync("rm", [join(repo, "leak.txt")]);
  gitR(repo, ["add", "-A"]);
  gitR(repo, ["commit", "-m", "wip: cleanup"]);
  const { deps } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        leaks: { machine: "block" },
      },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /привязка|home-path/.test((e as OrchestratorError).message),
  );
});

test("release config: threadIds parses, defaults true, validates (§16.6)", () => {
  const c = parseReleaseConfig(
    JSON.stringify({
      defaults: { threadIds: false },
      projects: { p1: { threadIds: true }, p2: {} },
    }),
  );
  assert.equal(c.errors.length, 0);
  assert.equal(resolveProject(c.config!, "p1").threadIds, true);
  assert.equal(resolveProject(c.config!, "p2").threadIds, false);
  assert.equal(resolveProject(c.config!, "unknown").threadIds, false);
  const bad = parseReleaseConfig(
    JSON.stringify({ projects: { p: { threadIds: "yes" } } }),
  );
  assert.ok(bad.errors.some((e) => e.path === "projects.p.threadIds"));
});

test("pump: «Источник» line follows threadIds; repeat release on own PR (§16.6)", async () => {
  const publish = async (threadIds: boolean) => {
    const { repo } = makeRepo();
    const ghCalls: string[][] = [];
    const { deps, store } = makeDeps(repo, {
      ghCalls,
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: {
          target: { action: "pr", branch: "main" },
          threadIds,
        },
      }),
    });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    const audit = store.latestDelegationByTaskAndLevel(
      "PLUG-1",
      "release-audit",
    )!;
    store.setStatus(audit.id, "done");
    const s = await pumpReleases(deps);
    assert.equal(s.published, 1);
    const create = ghCalls.find(
      (a) => a[0] === "pr" && a[1] === "create",
    )!;
    return {
      body: create[create.indexOf("--body") + 1]!,
      head: create[create.indexOf("--head") + 1]!,
      args: create,
    };
  };
  const on = await publish(true);
  // §18.6: тело по умолчанию — шаблон BB-Thread/BB-Task (прежний
  // «Источник»/«Задача» — явной настройкой prBody у установки автора).
  assert.match(on.body, /BB-Thread: thr_coord/);
  assert.match(on.body, /BB-Task: PLUG-1/);
  assert.equal(on.head, "feat-x"); // local executor branch published as-is
  const off = await publish(false);
  // §16.6: with threadIds off nothing bb-identifiable reaches the remote
  // — no thread/task markers, a neutral release/<sha7> head.
  assert.doesNotMatch(off.body, /Источник|Задача|BB-Thread|BB-Task/);
  assert.match(off.head, /^release\/[0-9a-f]{7}$/);
});

// ── §16.6 (PLUG-189): coordinator-copy lock/restore, neutral publish ──

/** A coordinator copy: clone on `main`, task result committed on `work`
 * (the merged_into branch). */
function makeMergedCoordinatorCopy(): {
  coord: string;
  workTip: string;
  seed: string;
} {
  const { remote, seed } = makeRepo();
  const base = makeTempDir("rel-coord-");
  const coord = join(base, "coord");
  execFileSync("git", ["clone", "--branch", "main", remote, coord]);
  gitR(coord, ["config", "user.name", "Agent"]);
  gitR(coord, ["config", "user.email", "agent@x.io"]);
  gitR(coord, ["checkout", "-b", "work"]);
  writeFileSync(join(coord, "merged.txt"), "merged\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "feat: merged result"]);
  const workTip = gitR(coord, ["rev-parse", "HEAD"]);
  // The coordinator's own position — another branch with its own commit.
  gitR(coord, ["checkout", "-b", "work-2"]);
  writeFileSync(join(coord, "own.txt"), "own\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "coord own work"]);
  return { coord, workTip, seed };
}

test("release (merged): copy restored to original branch+HEAD, lock gone", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const originalHead = gitR(coord, ["rev-parse", "HEAD"]);
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  // §16.6: the copy is back on work-2 at its original commit, clean.
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work-2");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), originalHead);
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  assert.equal(
    existsSync(join(gitDir, "orchestrator-merge.lock")),
    false,
  );
});

test("release (merged): dirty copy refuses BEFORE the switch", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  writeFileSync(join(coord, "dirty.txt"), "x"); // uncommitted
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dirty-coordinator",
  );
  // The dirty copy was never moved onto `work`.
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work-2");
});

test("release (merged): same lock as merge — held lock refuses", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  // A live lock (registered live instance stands in for a running merge/release, §48.2 п.2).
  const liveInst = `orch-${process.pid}-rel-live`;
  registerLiveInstance(liveInst);
  writeFileSync(
    join(gitDir, "orchestrator-merge.lock"),
    `${process.pid}\n${new Date().toISOString()}\n\n\nmerge:${liveInst}:1\n`,
  );
  try {
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
      (e: unknown) =>
        (e as OrchestratorError).code === "merge-in-progress",
    );
    assert.equal(
      gitR(coord, ["symbolic-ref", "--short", "HEAD"]),
      "work-2",
    );
  } finally {
    unregisterLiveInstance(liveInst);
    execFileSync("rm", ["-f", join(gitDir, "orchestrator-merge.lock")]);
  }
});

test("release (merged): restore failure → copy-not-restored", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const realRun = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      // Once the pipeline moves the copy onto `work`, `work-2` is
      // deleted behind its back — the restore switch must fail.
      if (file === "git" && args[2] === "switch" && args[3] === "--detach" && args[4] === workTip) {
        gitR(coord, ["branch", "-D", "work-2"]);
      }
      return res;
    },
  };
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "copy-not-restored",
  );
});

test("release: audit instructions bind the sha, not the copy's branch", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const headSha = store.getRelease(res.releaseId)!.head_sha!;
  // §4 r30: the sha-binding instructions ride inside the spawn prompt
  const prompt = (spawnCalls[0] as { prompt?: string }).prompt!;
  assert.ok(prompt.includes(headSha));
});

test("release: stale installed hook refuses with reinstall hint", async () => {
  const { repo } = makeRepo();
  const { deps, tmp } = makeDeps(repo);
  writeFileSync(join(tmp, "pre-push"), "#!/bin/sh\n# outdated hook\n");
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "hook-stale" &&
      /install\.mjs/.test((e as OrchestratorError).hint ?? ""),
  );
});

/** Install the full wrapper set into `dir` — `pre-push`/`pre-commit`
 * are the gates (§22.1), every other name is a byte-copy of `chain`,
 * `leak-scan.ts` lands alongside (what install.mjs does). */
function installAllWrappers(dir: string) {
  const src = new URL("../hooks", import.meta.url).pathname;
  const names = readFileSync(join(src, "hook-names"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  for (const n of names) {
    const isSpecial =
      n === "pre-push" ||
      n === "pre-commit" ||
      n === "post-checkout" ||
      n === "reference-transaction";
    cpSync(
      join(src, isSpecial ? n : "chain"),
      join(dir, n),
    );
  }
  cpSync(join(src, "leak-scan.ts"), join(dir, "leak-scan.ts"));
  cpSync(join(src, "hook-lib.mjs"), join(dir, "hook-lib.mjs"));
  return names;
}

test("release: up-to-date installed hook passes the freshness check", async () => {
  const { repo } = makeRepo();
  const { deps, tmp } = makeDeps(repo);
  installAllWrappers(tmp);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("§18.1 (ревью PLUG-247a Б1): an installer's ru pre-push under language=en is fresh — synced to en", async () => {
  const { repo } = makeRepo();
  const { deps, tmp } = makeDeps(repo);
  // install.mjs copies the shipped file as is — the ru rendering.
  installAllWrappers(tmp);
  deps.t = createT("en");
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  // …and the installed hook was rewritten to the current language.
  assert.equal(
    readFileSync(join(tmp, "pre-push"), "utf8"),
    renderPrePush(createT("en")).toString("utf8"),
  );
});

test("§17.3 (ревью PLUG-210): a missing wrapper is stale — a partial install refuses", async () => {
  const { repo } = makeRepo();
  const { deps, tmp } = makeDeps(repo);
  // a pre-r26 install: real pre-push, none of the other wrappers
  cpSync(
    new URL("../hooks/pre-push", import.meta.url).pathname,
    join(tmp, "pre-push"),
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "hook-stale" &&
      /install\.mjs/.test((e as OrchestratorError).hint ?? ""),
  );
});

test("machine scan: threadIds governs task-key too (§16.6)", async () => {
  const input = {
    ...SCAN_BASE,
    commits: [
      {
        sha: "b".repeat(40),
        authorName: "Agent",
        authorEmail: "agent@x.io",
        committerName: "Agent",
        committerEmail: "agent@x.io",
        body: "merge PLUG-1 r2 (abc1234)",
      },
    ],
    added: [
      { file: "m.ts", line: 1, text: "note: merge PLUG-1 r2 (abc1234)" },
    ],
  };
  // The pipeline's own merge commit (§14) is not a finding while
  // threadIds is on.
  const on = await machineScan(GL_EMPTY, input);
  assert.ok(!on.some((f) => f.rule === "task-key"));
  const off = await machineScan(GL_EMPTY, { ...input, threadIds: false });
  assert.ok(off.some((f) => f.rule === "task-key"));
});

test("parseAddedLines: combined @@@ hunks — only all-+ columns scan", () => {
  const diff = [
    "diff --combined f.ts",
    "index 1111111,2222222..3333333",
    "--- a/f.ts",
    "+++ b/f.ts",
    "@@@ -1,3 -1,3 +1,4 @@@",
    "++added-by-merge",
    " -not-in-result",
    "+ already-in-parent1",
    "  context-line",
  ].join("\n");
  assert.deepEqual(parseAddedLines(diff), [
    { file: "f.ts", line: 1, text: "added-by-merge" },
  ]);
});

test("f7: prWasReleased is scoped to coordinator AND task (§18.3)", () => {
  const { store } = makeDeps("/tmp/x");
  const r = store.insertRelease({
    taskKey: "PLUG-9",
    projectId: "p",
    coordinatorThreadId: "thr_a",
    repoPath: "/r",
    branch: "b",
    targetAction: "pr",
    targetBranch: "main",
  });
  store.updateRelease(r.id, { prUrl: "https://x.test/pr/1" });
  assert.equal(
    store.prWasReleased("https://x.test/pr/1", "thr_a", "PLUG-9"),
    true,
  );
  assert.equal(
    store.prWasReleased("https://x.test/pr/1", "thr_b", "PLUG-9"),
    false,
  );
  // §18.3: «свой PR» — pr_url прошлых выкладок ЭТОЙ задачи этим
  // координатором; другая задача того же координатора — чужая.
  assert.equal(
    store.prWasReleased("https://x.test/pr/1", "thr_a", "PLUG-8"),
    false,
  );
});

// ── §16.6 (PLUG-191): hunk counting, neutral title, stable branch ─────

test("parseAddedLines: +++ inside a hunk is content, not a file header", () => {
  // PLUG-191 finding 2: an added line `++ /dev/null` prints as
  // `+++ /dev/null`; the old parser read it as a deleted-file header and
  // dropped the rest of the file. The hunk's own `+N,M` count bounds it.
  const diff = [
    "diff --git a/g.txt b/g.txt",
    "--- a/g.txt",
    "+++ b/g.txt",
    "@@ -0,0 +1,3 @@",
    "+++ /dev/null",
    "+++ b/docs/PLAN.md",
    `+${LEAK_HOME_PATH}`,
    "diff --git a/h.txt b/h.txt",
    "+++ b/h.txt",
    "@@ -0,0 +1 @@",
    "+x",
  ].join("\n");
  assert.deepEqual(parseAddedLines(diff), [
    { file: "g.txt", line: 1, text: "++ /dev/null" },
    { file: "g.txt", line: 2, text: "++ b/docs/PLAN.md" },
    { file: "g.txt", line: 3, text: LEAK_HOME_PATH },
    { file: "h.txt", line: 1, text: "x" },
  ]);
});

test("pump: threadIds=false — PR title is the HEAD subject, never a task key", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  const { deps, store } = makeDeps(repo, {
    ghCalls,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        threadIds: false,
      },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const create = ghCalls.find((a) => a[0] === "pr" && a[1] === "create")!;
  const title = create[create.indexOf("--title") + 1]!;
  // §16.6: HEAD-commit subject — never the tracker title («do x») or key.
  assert.equal(title, gitR(repo, ["log", "-1", "--format=%s"]));
  assert.notEqual(title, "do x");
  assert.doesNotMatch(title, /[A-Z][A-Z0-9]+-\d+/);
});

test("pump: threadIds=false — repeat release reuses the first release/<sha7>", async () => {
  const { repo, remote } = makeRepo();
  const ghCalls: string[][] = [];
  const { deps, store, exec, bindReview } = makeDeps(repo, {
    ghCalls,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        threadIds: false,
      },
    }),
  });
  const round = async () => {
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    store.setStatus(
      store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
      "done",
    );
    const s = await pumpReleases(deps);
    assert.equal(s.published, 1);
  };
  await round();
  const create = ghCalls.find((a) => a[0] === "pr" && a[1] === "create")!;
  const branch = create[create.indexOf("--head") + 1]!;
  assert.match(branch, /^release\/[0-9a-f]{7}$/);
  assert.equal(
    store.releasesByStatuses(["published"])[0]!.publish_branch,
    branch,
  );
  // A repeat release has a DIFFERENT head — the branch must stay the
  // recorded one anyway (§16.6: one branch and one PR per task). The
  // §17.3 gate binds it as the round's reviewed result.
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const newHead = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x", sha: newHead, commits: 2, dirty: false,
  });
  bindReview(newHead);
  assert.notEqual(newHead.slice(0, 7), branch.slice("release/".length));
  await round();
  const remoteTip = execFileSync(
    "git",
    ["--git-dir", remote, "rev-parse", `refs/heads/${branch}`],
    { encoding: "utf8" },
  ).trim();
  const rows = store.releasesByStatuses(["published"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.publish_branch, branch);
  assert.equal(remoteTip, rows[1]!.head_sha);
});

test("release (merged): a failing project check restores the copy (PLUG-191)", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const originalHead = gitR(coord, ["rev-parse", "HEAD"]); // work-2 tip
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        checks: ["exit 1"],
      },
    }),
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => /проверка проекта упала/.test((e as Error).message),
  );
  // the copy went back to work-2 at its commit, clean, lock released
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work-2");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), originalHead);
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  assert.equal(existsSync(join(gitDir, "orchestrator-merge.lock")), false);
});

test("PLUG-288: a failed check report keeps the FAILED line and separate stream tails", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        checks: [
          "i=1; while [ $i -le 30 ]; do echo \"out-$i\"; " +
            "echo \"err-$i\" >&2; i=$((i+1)); done; " +
            "echo 'check-changed-plugins: FAILED: bb-plugin-orchestrator' >&2; " +
            "exit 3",
        ],
      },
    }),
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  let text = "";
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => {
      text = (e as Error).message;
      return (e as OrchestratorError).code === "release-refused";
    },
  );
  const lines = text.split("\n");
  assert.match(lines[0]!, /проверка проекта упала/);
  // The failure summary is lifted into the header, not left in the tail.
  const failedAt = lines.indexOf(
    "check-changed-plugins: FAILED: bb-plugin-orchestrator",
  );
  assert.ok(failedAt > 0);
  // stdout and stderr are separate blocks, each keeping its own tail.
  const stdoutAt = lines.findIndex((l) => l.startsWith("stdout ("));
  const stderrAt = lines.findIndex((l) => l.startsWith("stderr ("));
  assert.ok(stdoutAt > failedAt && stderrAt > stdoutAt);
  assert.ok(lines.slice(stdoutAt).includes("out-30"));
  assert.ok(!lines.slice(stdoutAt).includes("out-1"));
  assert.ok(lines.slice(stderrAt).includes("err-30"));
  assert.ok(!lines.slice(stderrAt).includes("err-1"));
  // No stderr content is glued into the stdout block.
  assert.ok(!lines.slice(stdoutAt, stderrAt).includes("err-30"));
});

/** A deferred gate: `entered` fires when the wrapped git call starts,
 * `open` releases it. Used to hold a release mid-run inside the lock. */
function fetchGate(deps: { cmd: CmdRunner }) {
  let open!: () => void;
  let mark!: () => void;
  const entered = new Promise<void>((r) => {
    mark = r;
  });
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let once = true;
  const realRun = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      if (once && file === "git" && args[2] === "fetch") {
        once = false;
        mark();
        await gate;
      }
      return realRun(file, args, o);
    },
  };
  return { entered, open };
}

test("release: two parallel runs in the executor worktree — second refused", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  const gate = fetchGate(deps);
  const slow = runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await gate.entered;
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "merge-in-progress",
  );
  gate.open();
  assert.equal((await slow).status, "auditing");
});

test("release (merged): two releases of different tasks into one coordinator copy", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  // A second task whose round was also merged into the same copy.
  const exec2 = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
  });
  store.setThreadInfo(exec2.id, "thr_exec");
  store.setStatus(exec2.id, "done");
  store.setMerged(exec2.id, { into: "work", sha: workTip });
  const rev2 = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
  });
  store.setThreadInfo(rev2.id, "thr_rev");
  store.setStatus(rev2.id, "done");
  bindReview(workTip, rev2.id);
  const gate = fetchGate(deps);
  const slow = runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await gate.entered;
  await assert.rejects(
    runRelease({ taskKey: "PLUG-2", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "merge-in-progress",
  );
  gate.open();
  assert.equal((await slow).status, "auditing");
  // the first release's copy came back to its own branch
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work-2");
});

test("release (merged): lock records EMPTY head on the publish branch (PLUG-191)", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  // The copy already sits on merged_into — the sync merge legitimately
  // moves its tip, so the lock must not pin a HEAD it can never match.
  gitR(coord, ["checkout", "work"]);
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  const lock = join(gitDir, "orchestrator-merge.lock");
  const gate = fetchGate(deps);
  const pending = runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await gate.entered;
  const recorded = readFileSync(lock, "utf8").split("\n");
  assert.equal(recorded[2], "work");
  assert.equal(recorded[3], ""); // branch+clean only on restore
  gate.open();
  assert.equal((await pending).status, "auditing");
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  assert.equal(existsSync(lock), false);
});

// ── §16.6 (PLUG-194): release/… names only, neutral title, merged sync ──

test("hasBbIds: thr_ and task-key hit, plain subject does not (PLUG-194)", () => {
  assert.equal(hasBbIds("fix: rework (PLUG-187)"), true);
  assert.equal(hasBbIds("wip: notes for thr_abc1234567"), true);
  assert.equal(hasBbIds("see proj_abc1234567"), true);
  assert.equal(hasBbIds('charset="UTF-8"'), false);
  assert.equal(hasBbIds("feat: add a thing"), false);
});

test("pump: threadIds true→false — the executor branch is never published (PLUG-194)", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  let threadIds = true;
  const { deps, store, exec, bindReview } = makeDeps(repo, {
    ghCalls,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  deps.loadReleaseConfig = () =>
    parseReleaseConfig(
      JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "pr", branch: "main" }, threadIds },
      }),
    );
  const round = async () => {
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    store.setStatus(
      store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
      "done",
    );
    const s = await pumpReleases(deps);
    assert.equal(s.published, 1);
  };
  await round();
  // §17.3 (С4): the publish branch IS recorded so the repeat release
  // reuses it — but an executor-branch name is only reusable while
  // threadIds stays on; `releasePublishBranch` keeps yielding only
  // `release/…` names.
  const first = store.releasesByStatuses(["published"])[0]!;
  assert.equal(first.publish_branch, "feat-x");
  // the reuse filter takes only `release/…` names — `feat-x` recorded
  // while threadIds was on must never be reused (PLUG-194).
  assert.equal(store.lastPublishBranch("PLUG-1"), "feat-x");
  // The project flips to no-ids: the next release publishes a neutral
  // release/<sha7>, not `feat-x`.
  threadIds = false;
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  // §17.3 gate: the new round's tip is the reviewed result.
  const tip = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x", sha: tip, commits: 2, dirty: false,
  });
  bindReview(tip);
  await round();
  const creates = ghCalls.filter((a) => a[0] === "pr" && a[1] === "create");
  assert.equal(creates.length, 2);
  assert.equal(creates[0]![creates[0]!.indexOf("--head") + 1], "feat-x");
  const second = creates[1]![creates[1]!.indexOf("--head") + 1]!;
  assert.match(second, /^release\/[0-9a-f]{7}$/);
  assert.equal(
    store.releasesByStatuses(["published"])[1]!.publish_branch,
    second,
  );
});

test("pump: threadIds=false — HEAD subject with a task key → release <sha7> (PLUG-194)", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  // §16.6: the subject carries a tracker key — under bbIds=warn it is
  // only a warning, yet the PR title must stay neutral. r11.21
  // (PLUG-466): warn needs a confirmed private repo — an unconfirmed one
  // is fail-closed public (bbIds=block).
  gitR(repo, ["commit", "--amend", "-m", "fix: rework (PLUG-1)"]);
  const { deps, store } = makeDeps(repo, {
    ghCalls,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        threadIds: false,
      },
      projects: { proj_main: { public: false } },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const create = ghCalls.find((a) => a[0] === "pr" && a[1] === "create")!;
  assert.match(
    create[create.indexOf("--title") + 1]!,
    /^release [0-9a-f]{7}$/,
  );
});

test("release (merged): sync=rebase never applies — merge keeps the resolution (PLUG-194)", async () => {
  const { remote, seed } = makeRepo();
  const base = makeTempDir("rel-coord-");
  const coord = join(base, "coord");
  execFileSync("git", ["clone", "--branch", "main", remote, coord]);
  gitR(coord, ["config", "user.name", "Agent"]);
  gitR(coord, ["config", "user.email", "agent@x.io"]);
  gitR(coord, ["checkout", "-b", "work"]);
  // A §14 merge commit whose conflict resolution exists only in it —
  // `git rebase` would flatten it away.
  writeFileSync(join(coord, "res.txt"), "base\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "feat: result"]);
  gitR(coord, ["checkout", "-b", "side"]);
  writeFileSync(join(coord, "res.txt"), "side\n");
  gitR(coord, ["commit", "-am", "side edit"]);
  gitR(coord, ["checkout", "work"]);
  writeFileSync(join(coord, "res.txt"), "work\n");
  gitR(coord, ["commit", "-am", "work edit"]);
  try {
    execFileSync("git", ["-C", coord, "merge", "-m", "merge r1", "side"]);
  } catch {
    // expected conflict — resolve it with content unique to the merge
  }
  writeFileSync(join(coord, "res.txt"), "RESOLVED-ONLY-IN-MERGE\n");
  gitR(coord, ["add", "res.txt"]);
  gitR(coord, ["commit", "-m", "merge r1"]);
  const workTip = gitR(coord, ["rev-parse", "HEAD"]);
  gitR(coord, ["checkout", "-b", "work-2"]);
  // Advance origin/main so the sync step actually runs.
  writeFileSync(join(seed, "new.txt"), "new\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: more"]);
  gitR(seed, ["push", "origin", "main"]);
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        sync: "rebase",
      },
    }),
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const subcommands: string[] = [];
  const realRun = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      if (file === "git" && args[0] === "-C") subcommands.push(args[2]!);
      return realRun(file, args, o);
    },
  };
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  // §16.6: a §14-merged result is synced by merge only.
  assert.ok(subcommands.includes("merge"));
  assert.ok(!subcommands.includes("rebase"));
  // The §14 merge commit is still in `work` and its resolution survived.
  execFileSync("git", [
    "-C",
    coord,
    "merge-base",
    "--is-ancestor",
    workTip,
    "work",
  ]);
  assert.match(
    execFileSync("git", ["-C", coord, "show", "work:res.txt"], {
      encoding: "utf8",
    }),
    /RESOLVED-ONLY-IN-MERGE/,
  );
  // The coordinator copy returned to its own branch, lock released.
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work-2");
});

// ── §17.3 r26: очередь, SHA-гейт ревью, PR текстом, rev-list ──────────

test("§17.3 С1: only the audit dispatch goes through the delegate queue", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  let enqueued = 0;
  deps.enqueue = async <T,>(f: () => Promise<T>) => {
    enqueued++;
    return f();
  };
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  // the outer release never enqueues — exactly the one audit dispatch does
  assert.equal(enqueued, 1);
});

test("§17.3 Б4: a review bound to a stale sha does not satisfy the gate", async () => {
  const { repo } = makeRepo();
  const { deps, bindReview } = makeDeps(repo);
  // a review of an older round — not of the result being published
  bindReview("0".repeat(40));
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      /нет ревью.*публикуемый итог/.test((e as OrchestratorError).message),
  );
});

function commitCodeThenDocs(repo: string): { baseSha: string; headSha: string } {
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "code.ts"), "export const answer = 42;\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: add code"]);
  mkdirSync(join(repo, "docs", "specs"), { recursive: true });
  writeFileSync(join(repo, "docs", "specs", "guardrail.md"), "# Guardrail\n\nDocs only.\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "docs: add guardrail spec"]);
  return {
    baseSha: gitR(repo, ["merge-base", "origin/main", "HEAD"]),
    headSha: gitR(repo, ["rev-parse", "HEAD"]),
  };
}

function commitDocsOnly(repo: string): { baseSha: string; headSha: string } {
  mkdirSync(join(repo, "docs", "specs"), { recursive: true });
  writeFileSync(join(repo, "docs", "specs", "guardrail.md"), "# Guardrail\n\nDocs only.\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "docs: add guardrail spec"]);
  return {
    baseSha: gitR(repo, ["merge-base", "origin/main", "HEAD"]),
    headSha: gitR(repo, ["rev-parse", "HEAD"]),
  };
}

function specReviewAttach(baseSha: string, headSha: string): string {
  return JSON.stringify({
    kind: "spec_review",
    baseSha,
    headSha,
    specPaths: ["docs/specs/guardrail.md"],
  });
}

test("§35.8: spec_review on a docs tip does not satisfy code release review", async () => {
  const { repo } = makeRepo();
  const { baseSha, headSha } = commitCodeThenDocs(repo);
  const { deps, store, exec, rev, db, spawnCalls } = makeDeps(repo);
  store.setAttach(rev.id, specReviewAttach(baseSha, headSha));

  db.prepare("UPDATE delegations SET level = 'spec' WHERE id = ?").run(exec.id);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /нет ревью/.test((e as OrchestratorError).message),
  );

  db.prepare("UPDATE delegations SET level = 'complex' WHERE id = ?").run(exec.id);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /нет ревью/.test((e as OrchestratorError).message),
  );
  assert.equal(spawnCalls.length, 0);

  store.setAttach(rev.id, null);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

test("§35.8: merged code branch ignores spec_review until a plain review exists", async () => {
  const { coord } = makeMergedCoordinatorCopy();
  gitR(coord, ["checkout", "work"]);
  const { baseSha, headSha } = commitCodeThenDocs(coord);
  gitR(coord, ["checkout", "work-2"]);
  const { deps, store, exec, rev, bindReview, spawnCalls } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: headSha });
  bindReview(headSha);
  store.setAttach(rev.id, specReviewAttach(baseSha, headSha));

  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      /нет ревью на влитый итог/.test((e as OrchestratorError).message),
  );
  assert.equal(spawnCalls.length, 0);

  store.setAttach(rev.id, null);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

test("§35.8: docs-only executor branch may release on spec_review OK", async () => {
  const { repo } = makeRepo();
  const { baseSha, headSha } = commitDocsOnly(repo);
  const { deps, store, exec, rev, db, spawnCalls } = makeDeps(repo);
  db.prepare("UPDATE delegations SET level = 'spec' WHERE id = ?").run(exec.id);
  store.setAttach(rev.id, specReviewAttach(baseSha, headSha));

  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

test("§35.8: merged docs-only branch may release on spec_review OK", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const baseSha = gitR(coord, ["merge-base", "origin/main", workTip]);
  const { deps, store, exec, rev, bindReview, db, spawnCalls } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  db.prepare("UPDATE delegations SET level = 'spec' WHERE id = ?").run(exec.id);
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  store.setAttach(rev.id, specReviewAttach(baseSha, workTip));

  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

test("§17.3 Б4: merged — a commit outside the merged shas is unreviewed-commits", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  // a coordinator commit on `work` that no merged delegation explains
  gitR(coord, ["checkout", "work"]);
  writeFileSync(join(coord, "sneaky.txt"), "x\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "coord: unreviewed"]);
  gitR(coord, ["checkout", "work-2"]);
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "unreviewed-commits",
  );
});

test("§17.3 Б4: merged — every merged delegation needs an OK review on its merged_sha", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  // a second task's result merged into the same branch
  gitR(coord, ["checkout", "work"]);
  writeFileSync(join(coord, "task2.txt"), "x\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "feat: task2 result"]);
  const sha2 = gitR(coord, ["rev-parse", "HEAD"]);
  gitR(coord, ["checkout", "work-2"]);
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const exec2 = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
  });
  store.setThreadInfo(exec2.id, "thr_exec2");
  store.setStatus(exec2.id, "done");
  store.setMerged(exec2.id, { into: "work", sha: sha2 });
  const rev2 = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
  });
  store.setThreadInfo(rev2.id, "thr_rev");
  store.setStatus(rev2.id, "done");
  // PLUG-2's review is bound to an older sha — not its merged result
  bindReview("0".repeat(40), rev2.id);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => /нет ревью на влитый итог/.test((e as OrchestratorError).message),
  );
});

test("PLUG-395: reviewGate recognizes legacy merged delegations under coordinator's project", async () => {
  const { remote } = makeRepo();
  const base = makeTempDir("rel-coord-");
  const coord = join(base, "coord");
  execFileSync("git", ["clone", "--branch", "main", remote, coord]);
  gitR(coord, ["config", "user.name", "Agent"]);
  gitR(coord, ["config", "user.email", "agent@x.io"]);

  // 1. PLUG-2 (legacy task under proj_coord) on its branch feat2
  gitR(coord, ["checkout", "-b", "feat2", "origin/main"]);
  writeFileSync(join(coord, "task2.txt"), "task2\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "feat: task2 result"]);
  const sha2 = gitR(coord, ["rev-parse", "HEAD"]);

  // 2. PLUG-1 (new task under proj_task) on its branch feat1
  gitR(coord, ["checkout", "-b", "feat1", "origin/main"]);
  writeFileSync(join(coord, "task1.txt"), "task1\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "feat: task1 result"]);
  const sha1 = gitR(coord, ["rev-parse", "HEAD"]);

  // 3. Work branch merges both feat1 and feat2 from main (first parent origin/main)
  gitR(coord, ["checkout", "-b", "work", "origin/main"]);
  gitR(coord, ["merge", "--no-ff", "-m", "merge feat1 and feat2", "feat1", "feat2"]);
  const tipSha = gitR(coord, ["rev-parse", "HEAD"]);

  gitR(coord, ["checkout", "-b", "work-2"]);

  const { deps, store, exec, rev, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
    delegationProjectId: "proj_task",
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    comments: [
      {
        kind: "agent",
        threadId: "thr_rev",
        body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
        createdAt: "2026-01-01",
      },
      {
        kind: "agent",
        threadId: "thr_rev2",
        body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
        createdAt: "2026-01-01",
      },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" } },
    }),
  });

  // tipSha is recorded as a pipeline commit (first parent origin/main, so candidate loop stops at c0 without an OK review)
  const rel0 = store.insertRelease({
    taskKey: "PLUG-0",
    projectId: "proj_task",
    coordinatorThreadId: "thr_coord",
    repoPath: coord,
    branch: "work",
    targetAction: "pr",
    targetBranch: "main",
    repoRoot: coord,
  }, deps.t);
  store.addReleasePipelineShas(rel0.id, [tipSha]);
  store.updateRelease(rel0.id, { status: "failed" });

  // PLUG-1 merged at sha1 with OK review
  store.setMerged(exec.id, { into: "work", sha: sha1 });
  bindReview(sha1, rev.id);

  // PLUG-2 merged under coordinator's project proj_coord at sha2 with OK review
  const exec2 = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_coord",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
  });
  store.setThreadInfo(exec2.id, "thr_exec2");
  store.setStatus(exec2.id, "done");
  store.setMerged(exec2.id, { into: "work", sha: sha2 });

  const rev2 = store.insert({
    taskKey: "PLUG-2",
    projectId: "proj_coord",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
  });
  store.setThreadInfo(rev2.id, "thr_rev2");
  store.setStatus(rev2.id, "running");
  store.setStatusIf(rev2.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });
  bindReview(sha2, rev2.id);

  // Coordinator belongs to proj_coord
  const coordCaller = { ...COORD, projectId: "proj_coord" };
  const res = await runRelease({ taskKey: "PLUG-1", caller: coordCaller }, deps);
  assert.equal(res.status, "auditing");
});

test("§17.3 Б1: gh pr create URL is read from plain-text stdout", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" } },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  // the mock returns gh's real output format — a bare URL, no JSON
  assert.equal(
    store.releasesByStatuses(["published"])[0]!.pr_url,
    "https://example.test/pr/7",
  );
});

test("§17.3 С4: repeat release reuses the recorded branch and the existing PR", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  let prs: unknown[] = [];
  const { deps, store, exec, bindReview } = makeDeps(repo, {
    ghCalls,
    ghPrList: () => prs,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        threadIds: false,
      },
    }),
  });
  const round = async () => {
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    store.setStatus(
      store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
      "done",
    );
    const s = await pumpReleases(deps);
    assert.equal(s.published, 1);
  };
  await round();
  const branch =
    store.releasesByStatuses(["published"])[0]!.publish_branch!;
  assert.match(branch, /^release\/[0-9a-f]{7}$/);
  // GitHub now reports the PR round 1 created.
  prs = [
    {
      url: "https://example.test/pr/7",
      body: "",
      headRefName: branch,
      baseRefName: "main",
    },
  ];
  // a new round fast-forwards from the published tip — and the gate
  // reviews the new tip as the round's result
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const tip2 = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x", sha: tip2, commits: 2, dirty: false,
  });
  bindReview(tip2);
  await round();
  const creates = ghCalls.filter((a) => a[0] === "pr" && a[1] === "create");
  assert.equal(creates.length, 1); // one PR per task, ever
  const rows = store.releasesByStatuses(["published"]);
  assert.equal(rows[1]!.publish_branch, branch);
  assert.equal(rows[1]!.pr_url, "https://example.test/pr/7");
});

test("PLUG-523 (C4) successor re-releases predecessor PR", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  let prs: unknown[] = [];
  const { deps, store, exec, bindReview } = makeDeps(repo, {
    ghCalls,
    ghPrList: () => prs,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        threadIds: true,
      },
    }),
  });
  const round = async (caller: ThreadFacts) => {
    await runRelease({ taskKey: "PLUG-1", caller }, deps);
    store.setStatus(
      store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
      "done",
    );
    const s = await pumpReleases(deps);
    assert.equal(s.published, 1);
  };
  await round(COORD);
  const branch =
    store.releasesByStatuses(["published"])[0]!.publish_branch!;
  assert.equal(branch, "feat-x");
  // GitHub now reports the PR round 1 created.
  prs = [
    {
      url: "https://example.test/pr/7",
      body: `BB-Thread: ${COORD.threadId}`,
      headRefName: branch,
      baseRefName: "main",
    },
  ];
  const successor = { ...COORD, threadId: "thr_other", originPluginId: "handoff" };
  store.setThreadRole(successor.threadId, "orchestrator", "owner");
  store.metaSet("handoff_role:" + successor.threadId, JSON.stringify({
    source: COORD.threadId, role: "orchestrator", via: "failover", at: Date.now(),
  }));
  Object.assign(deps.probes, {
    roleByThreadId: (id: string) => store.threadRole(id)?.role,
    handoffInherited: (id: string) => store.handoffInherited(id),
  });
  store.rebindCoordinator(COORD.threadId, successor.threadId);
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const tip2 = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x", sha: tip2, commits: 2, dirty: false,
  });
  bindReview(tip2);
  await round(successor);
  const creates = ghCalls.filter((a) => a[0] === "pr" && a[1] === "create");
  assert.equal(creates.length, 1); // one PR per task, ever
  const rows = store.releasesByStatuses(["published"]);
  assert.equal(rows[1]!.publish_branch, branch);
  assert.equal(rows[1]!.pr_url, "https://example.test/pr/7");
});

test("§17.3 С5: post-check reports commits landed outside the pushed range", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  let pushedSeen = false;
  let injected = false;
  const realRun = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      if (file === "git" && args.includes("push")) pushedSeen = true;
      // a foreign commit lands on origin/main between push and post-check
      if (
        pushedSeen &&
        !injected &&
        file === "git" &&
        args.includes("fetch")
      ) {
        injected = true;
        // the release push already moved main — fast-forward the seed
        // first so the foreign commit lands ON TOP of it
        gitR(seed, ["pull", "--ff-only", "origin", "main"]);
        writeFileSync(join(seed, "foreign.txt"), "x\n");
        gitR(seed, ["add", "."]);
        gitR(seed, ["commit", "-m", "chore: foreign"]);
        gitR(seed, ["push", "origin", "main"]);
        await realRun("git", ["-C", repo, "fetch", "origin"], o);
      }
      return res;
    },
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  assert.ok(
    sent.some((m) => /коммиты вне release/.test(m)),
    `expected «выложено в обход» notice, got: ${JSON.stringify(sent)}`,
  );
});

test("§17.3 С6: allowedTrailers/allowedEmails parse and exempt matching findings", async () => {
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: {
        allowedTrailers: ["co-authored-by"],
        allowedEmails: ["dev@gmail.com", "@corp.io"],
      },
    }),
  );
  assert.equal(cfg.errors.length, 0);
  const p = resolveProject(cfg.config!, "x");
  assert.deepEqual(p.allowedTrailers, ["co-authored-by"]);
  assert.deepEqual(p.allowedEmails, ["dev@gmail.com", "@corp.io"]);
  const bad = parseReleaseConfig(
    JSON.stringify({ projects: { p: { allowedEmails: "x@y.z" } } }),
  );
  assert.ok(bad.errors.some((e) => e.path === "projects.p.allowedEmails"));

  const meta = {
    sha: "b".repeat(40),
    authorName: "Agent",
    authorEmail: "agent@x.io",
    committerName: "Agent",
    committerEmail: "agent@x.io",
    body: "feat: x\n\nCo-Authored-By: helper <h@x.io>",
  };
  const base = {
    repoPath: "/r",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    commits: [meta],
    added: [{ file: "f.ts", line: 1, text: "contact dev@gmail.com" }],
    leaks: LEAKS,
    identity: { state: "resolved" as const, name: "Agent", email: "agent@x.io" },
  };
  const strict = await machineScan(GL_EMPTY, base);
  assert.ok(strict.some((f) => f.rule === "foreign-bot-trailer"));
  assert.ok(strict.some((f) => f.rule === "personal-email"));
  const allowed = await machineScan(GL_EMPTY, {
    ...base,
    allowedTrailers: ["Co-Authored-By"],
    allowedEmails: ["dev@gmail.com"],
  });
  assert.ok(!allowed.some((f) => f.rule === "foreign-bot-trailer"));
  assert.ok(!allowed.some((f) => f.rule === "personal-email"));
  // a different personal address still blocks
  const other = await machineScan(GL_EMPTY, {
    ...base,
    added: [{ file: "f.ts", line: 1, text: "other@gmail.com" }],
    allowedEmails: ["dev@gmail.com"],
  });
  assert.ok(other.some((f) => f.rule === "personal-email"));
  // a domain entry exempts any address on it
  const dom = await machineScan(GL_EMPTY, {
    ...base,
    added: [{ file: "f.ts", line: 1, text: "anyone@gmail.com" }],
    allowedEmails: ["gmail.com"],
  });
  assert.ok(!dom.some((f) => f.rule === "personal-email"));
});

test("§17.3 С6 (PLUG-224): allowedTrailers «name: value prefix», case-insensitive", async () => {
  const meta = (body: string) => ({
    sha: "b".repeat(40),
    authorName: "Agent",
    authorEmail: "agent@x.io",
    committerName: "Agent",
    committerEmail: "agent@x.io",
    body,
  });
  const base = {
    repoPath: "/r",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    added: [],
    leaks: LEAKS,
    identity: { state: "resolved" as const, name: "Agent", email: "agent@x.io" },
  };
  const claude =
    "feat: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
  const devin = "feat: x\n\nCo-Authored-By: Devin <devin@x.io>";
  const scan = (body: string, allowedTrailers: string[]) =>
    machineScan(GL_EMPTY, {
      ...base,
      commits: [meta(body)],
      allowedTrailers,
    });
  // «name: prefix»: Claude's trailer passes, Devin's does not
  assert.ok(
    !(await scan(claude, ["Co-Authored-By: Claude"])).some(
      (f) => f.rule === "foreign-bot-trailer",
    ),
  );
  assert.ok(
    (await scan(devin, ["Co-Authored-By: Claude"])).some(
      (f) => f.rule === "foreign-bot-trailer",
    ),
  );
  // a bare name allows every value
  for (const body of [claude, devin]) {
    assert.ok(
      !(await scan(body, ["Co-Authored-By"])).some(
        (f) => f.rule === "foreign-bot-trailer",
      ),
    );
  }
  // name, prefix and trailer text all compare case-insensitively
  assert.ok(
    !(await scan("feat: x\n\nco-authored-by: CLAUDE Opus <c@x.io>", [
      "CO-AUTHORED-BY: claude",
    ])).some((f) => f.rule === "foreign-bot-trailer"),
  );

  // validation: an unknown name or an empty prefix is a config error
  for (const entry of ["Co-Authered-By", "Co-Authored-By:", "Unknown: x"]) {
    const bad = parseReleaseConfig(
      JSON.stringify({ defaults: { allowedTrailers: [entry] } }),
    );
    assert.ok(
      bad.errors.some((e) => e.path === "defaults.allowedTrailers[0]"),
      `expected a config error for ${entry}, got ${JSON.stringify(bad.errors)}`,
    );
  }
  const good = parseReleaseConfig(
    JSON.stringify({
      defaults: {
        allowedTrailers: ["Co-Authored-By: Claude", "Signed-off-by"],
      },
    }),
  );
  assert.equal(good.errors.length, 0);
});

test("§17.3 мелко5: review verdict falls back to the reviewer thread's output", async () => {
  const { repo } = makeRepo();
  const okCase = makeDeps(repo, {
    comments: [], // no verdict comment on the task
    reviewThreadOutput: 'итог ревью\n{"verdict":"OK","blockers":0}',
  });
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: COORD },
    okCase.deps,
  );
  assert.equal(res.status, "auditing");

  const badCase = makeDeps(repo, {
    comments: [],
    reviewThreadOutput: 'итог ревью\n{"verdict":"CHANGES","blockers":3}',
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, badCase.deps),
    (e: unknown) => /не «OK»/.test((e as OrchestratorError).message),
  );

  // §17 r31 (ревью Н8): JSON внутри строки прозы — вердиктом не
  // считается вовсе (только отдельная строка), приёмка: «не найден».
  const proseCase = makeDeps(repo, {
    comments: [],
    reviewThreadOutput: 'итог: {"verdict":"CHANGES","blockers":3}',
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, proseCase.deps),
    (e: unknown) => /не найден/.test((e as OrchestratorError).message),
  );
});

// ── ревью PLUG-210: ретрай после отказа, гейт вершины, очередь ─────

test("PLUG-210 Б1: retry after a post-sync REJECT — pipeline commits are not foreign", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store } = makeDeps(repo, {
    auditVerdict:
      '{"verdict":"REJECT","findings":[{"file":"f.ts","line":1,"problem":"p","fix":"x"}]}',
  });
  // advance main so the sync step creates a merge commit — the
  // pipeline's own work on top of the reviewed result
  writeFileSync(join(seed, "adv.txt"), "adv\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: advance"]);
  gitR(seed, ["push", "origin", "main"]);

  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const afterSync = gitR(repo, ["rev-parse", "HEAD"]);
  // the sync created a real merge commit on top of the reviewed result
  assert.equal(
    gitR(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ").length,
    3,
  );
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s1 = await pumpReleases(deps);
  assert.equal(s1.rejected, 1);
  // the sync merge landed in releases.pipeline_shas
  const row = store.releasesByStatuses(["rejected"])[0]!;
  const recorded = JSON.parse(row.pipeline_shas ?? "[]") as string[];
  assert.ok(recorded.includes(afterSync));

  // second run: review still bound to result_sha; the recorded pipeline
  // commit on top is not foreign work — the run reaches auditing again.
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-210 Б2: executor tip above result_sha → unreviewed-commits with the sha", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  writeFileSync(join(repo, "extra.txt"), "x\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: unreviewed"]);
  const extra = gitR(repo, ["rev-parse", "HEAD"]);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      (e as OrchestratorError).message.includes(extra.slice(0, 7)),
  );
});

test("PLUG-210 Б4: merged — an OK review on the branch tip covers coordinator commits", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  // a coordinator docs commit on `work` — covered by a whole-tip review
  gitR(coord, ["checkout", "work"]);
  writeFileSync(join(coord, "docs-note.md"), "docs\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "docs: coordinator edits"]);
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  gitR(coord, ["checkout", "work-2"]);
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  const tipRev = store.insert({
    taskKey: "PLUG-9",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
  });
  // the verdict comment the mock serves carries threadId "thr_rev"
  store.setThreadInfo(tipRev.id, "thr_rev");
  store.setStatus(tipRev.id, "done");
  bindReview(tip, tipRev.id);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-210: merged — a merged_sha absent from the copy is a clear refusal", async () => {
  const { coord } = makeMergedCoordinatorCopy();
  const { deps, store, exec } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: "d".repeat(40) });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /отсутствует в копии/.test((e as OrchestratorError).message),
  );
});

test("PLUG-210 мелко9: the audit row is inserted inside the delegate queue", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  let before: unknown;
  let after: unknown;
  deps.enqueue = async <T,>(f: () => Promise<T>) => {
    // the watchdog must never observe a `dispatching` audit row before
    // its dispatch actually ran — the insert rides inside the queue.
    before = store.latestDelegationByTaskAndLevel(
      "PLUG-1",
      "release-audit",
    );
    const r = await f();
    after = store.latestDelegationByTaskAndLevel(
      "PLUG-1",
      "release-audit",
    );
    return r;
  };
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(before, undefined);
  assert.ok(after);
});

test("PLUG-210 мелко: continuePoint picks by ancestry, not timestamps", async () => {
  const { store } = makeDeps("/tmp/x");
  const r = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "p",
    coordinatorThreadId: "t",
    repoPath: "/r",
    branch: "b",
    targetAction: "push",
    targetBranch: "main",
  });
  store.updateRelease(r.id, {
    status: "published",
    publishedSha: "e".repeat(40),
  });
  // result_sha is NOT an ancestor of the published tip → the new round
  // continues from the result, not from an unrelated published sha.
  assert.equal(
    await store.continuePoint("PLUG-1", async () => false),
    "f".repeat(40),
  );
  // the published tip CONTAINS the result → continue from it
  // (it carries the sync merge + docs trailer).
  assert.equal(
    await store.continuePoint("PLUG-1", async () => true),
    "e".repeat(40),
  );
});

// ── ревью PLUG-214: вершина после проверок, ревью ниже вершины ────────

test("PLUG-214 Б1: a commit landed during project checks → unreviewed-commits", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        // the «оживление после ревью» scenario: while the check runs,
        // something commits onto the branch behind the pipeline's back
        checks: ["git commit --allow-empty -m mid-check"],
      },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      /во время проверок/.test((e as OrchestratorError).message),
  );
  // refused mid-run — the release row is closed, the audit never ran
  assert.equal(store.releasesByStatuses(["failed"]).length, 1);
});

test("PLUG-214 Б1: an in-flight executor turn refuses at step 1", async () => {
  const { repo } = makeRepo();
  let events: unknown[] = [
    { seq: 5, type: "turn/started", createdAt: 2, data: {} },
    { seq: 4, type: "turn/completed", createdAt: 1, data: {} },
  ];
  const { deps } = makeDeps(repo, { execEvents: () => events });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /идёт ход/.test((e as OrchestratorError).message),
  );
  // a queued request counts as an active turn too
  events = [
    { seq: 6, type: "client/turn/requested", createdAt: 3, data: {} },
    { seq: 4, type: "turn/completed", createdAt: 1, data: {} },
  ];
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );
  // the newest verdict event is a completion — no turn in flight
  events = [
    { seq: 7, type: "turn/completed", createdAt: 4, data: {} },
    { seq: 5, type: "turn/started", createdAt: 2, data: {} },
  ];
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-214 Б2: merged — a review below the tip counts when only pipeline commits intervene", async () => {
  const { coord, workTip, seed } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
    auditVerdict:
      '{"verdict":"REJECT","findings":[{"file":"f","line":1,"problem":"p","fix":"x"}]}',
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  // the OK review of the whole tip — the sha it is bound to is the
  // branch tip AT REVIEW TIME
  bindReview(workTip);
  // advance origin/main so the sync step adds a pipeline merge on top
  writeFileSync(join(seed, "adv.txt"), "adv\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: advance"]);
  gitR(seed, ["push", "origin", "main"]);

  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const syncTip = gitR(coord, ["rev-parse", "work"]);
  assert.notEqual(syncTip, workTip); // the pipeline's own merge on top
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s1 = await pumpReleases(deps);
  assert.equal(s1.rejected, 1);

  // run 2: the tip is the failed run's sync merge; the review sits
  // below it with only pipeline_shas between — the gate must accept.
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-214 мелко: merged delegations are scoped to the released project", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", {
    coordPath: coord,
  });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  // another project's row with the same merged_into — its merge commit
  // does not even exist in this copy; it must not block the gate
  const other = store.insert({
    taskKey: "PLUG-7",
    projectId: "proj_other",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
  });
  store.setStatus(other.id, "done");
  store.setMerged(other.id, { into: "work", sha: "e".repeat(40) });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-214 мелко: the fast-forward gate fires at step 1 — «нет в копии» is its own refusal", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const r1 = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "push",
    targetBranch: "main",
  });
  // a published sha this copy never saw — not a bare is-ancestor error
  store.updateRelease(r1.id, {
    status: "published",
    publishedSha: "d".repeat(40),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /отсутствует в копии/.test((e as OrchestratorError).message),
  );
  // an existing commit that is not an ancestor — «не fast-forward»
  gitR(repo, ["checkout", "-b", "side"]);
  writeFileSync(join(repo, "side.txt"), "s\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "side work"]);
  const sideSha = gitR(repo, ["rev-parse", "HEAD"]);
  gitR(repo, ["checkout", "feat-x"]);
  store.updateRelease(r1.id, { publishedSha: sideSha });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /не fast-forward/.test((e as OrchestratorError).message),
  );
  // an ancestor published tip passes the gate
  store.updateRelease(r1.id, {
    publishedSha: gitR(repo, ["rev-parse", "HEAD~"]),
  });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-214 Б3: a leftover push-to-checkout wrapper is a stale install", async () => {
  const { repo } = makeRepo();
  const { deps, tmp } = makeDeps(repo);
  installAllWrappers(tmp);
  // a pre-r26-fix install left the retired wrapper — it still breaks
  // updateInstead pushes, so its presence alone is «stale»
  writeFileSync(join(tmp, "push-to-checkout"), "#!/bin/sh\n# retired\n");
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "hook-stale" &&
      /install\.mjs/.test((e as OrchestratorError).hint ?? ""),
  );
});

// ── ревью PLUG-216: fetch-окно sync, статус треда ───────────────────

test("PLUG-216 Б1: a commit landed during the sync fetch → unreviewed-commits, not in pipeline_shas", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  let fetches = 0;
  let xSha = "";
  const realRun = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      // «оживление после ревью» раньше: the step-1 fetch already ran —
      // during the sync's own fetch window the executor lands a commit
      // no review covers.
      if (file === "git" && args.includes("fetch") && ++fetches === 2) {
        writeFileSync(join(repo, "x-mid-fetch.txt"), "x\n");
        gitR(repo, ["add", "."]);
        gitR(repo, ["commit", "-m", "feat: mid-fetch"]);
        xSha = gitR(repo, ["rev-parse", "HEAD"]);
      }
      return res;
    },
  };
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      /во время sync/.test((e as OrchestratorError).message) &&
      (e as OrchestratorError).message.includes(xSha.slice(0, 7)),
  );
  // the foreign commit must not land in pipeline_shas — on a retry the
  // gate still calls it foreign.
  const row = store.releasesByStatuses(["failed"])[0]!;
  const recorded = JSON.parse(row.pipeline_shas ?? "[]") as string[];
  assert.ok(!recorded.includes(xSha));
});

test("PLUG-216 Б1: pipeline_shas records only the pipeline's own sync merge", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"REJECT","findings":[]}',
  });
  // advance main — the sync merge pulls in the origin range too; only
  // the merge commit itself is pipeline-made.
  writeFileSync(join(seed, "adv.txt"), "adv\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: advance"]);
  gitR(seed, ["push", "origin", "main"]);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const mergeTip = gitR(repo, ["rev-parse", "HEAD"]);
  const originTip = gitR(repo, ["rev-parse", "origin/main"]);
  const row = store.releasesByStatuses(["auditing"])[0]!;
  const recorded = JSON.parse(row.pipeline_shas ?? "[]") as string[];
  assert.deepEqual(recorded, [mergeTip]);
  assert.ok(!recorded.includes(originTip));
  // and a retry still passes the gate — the origin range is excused by
  // remote reachability, not by the pipeline set.
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s1 = await pumpReleases(deps);
  assert.equal(s1.rejected, 1);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("PLUG-216 Б1: rebase sync records the rewritten commits (patch-id), refuses foreign ones", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_main: { sync: "rebase" } },
    }),
  });
  // advance main — the rebase rewrites the branch commits on top of it
  writeFileSync(join(seed, "adv.txt"), "adv\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: advance"]);
  gitR(seed, ["push", "origin", "main"]);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  // the rewritten tip is recorded as pipeline-made — a retry's gate
  // must not call it foreign
  const tip = gitR(repo, ["rev-parse", "HEAD"]);
  const row = store.releasesByStatuses(["auditing"])[0]!;
  const recorded = JSON.parse(row.pipeline_shas ?? "[]") as string[];
  assert.ok(recorded.includes(tip), `tip ${tip} in ${recorded}`);

  // a foreign commit on the rebased tip has no matching patch-id —
  // sync refuses before it can land in pipeline_shas
  const { deps: deps2, store: store2 } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_main: { sync: "rebase" } },
    }),
  });
  const realRun = deps2.cmd.run;
  let xSha = "";
  deps2.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      if (!xSha && file === "git" && args.includes("rebase")) {
        writeFileSync(join(repo, "x-mid-rebase.txt"), "x\n");
        gitR(repo, ["add", "."]);
        gitR(repo, ["commit", "-m", "feat: mid-rebase"]);
        xSha = gitR(repo, ["rev-parse", "HEAD"]);
      }
      return res;
    },
  };
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      (e as OrchestratorError).message.includes(xSha.slice(0, 7)),
  );
  const failed = store2.releasesByStatuses(["failed"])[0]!;
  const rec2 = JSON.parse(failed.pipeline_shas ?? "[]") as string[];
  assert.ok(!rec2.includes(xSha));
});

test("PLUG-216 п.2: a turn ended on provider/error without turn/completed is not active", async () => {
  const { repo } = makeRepo();
  // the journal's newest event stays `turn/started` forever — the
  // status says the thread stopped, so the release must proceed.
  const idleCase = makeDeps(repo, {
    execStatus: "idle",
    execEvents: () => [
      { seq: 6, type: "turn/started", createdAt: 2, data: {} },
    ],
  });
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: COORD },
    idleCase.deps,
  );
  assert.equal(res.status, "auditing");

  // a FRESH queued request on a stopped thread still counts as active
  const queuedCase = makeDeps(repo, {
    execStatus: "idle",
    execEvents: () => [
      {
        seq: 7,
        type: "client/turn/requested",
        createdAt: Date.now(),
        data: {},
      },
      { seq: 6, type: "turn/started", createdAt: Date.now() - 60_000, data: {} },
    ],
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, queuedCase.deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /идёт ход/.test((e as OrchestratorError).message),
  );

  // a live status refuses even when the journal tail looks finished
  const runningCase = makeDeps(repo, {
    execStatus: "running",
    execEvents: () => [
      { seq: 8, type: "turn/completed", createdAt: 4, data: {} },
      { seq: 6, type: "turn/started", createdAt: 2, data: {} },
    ],
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, runningCase.deps),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );

  // status unreadable → the journal heuristic decides, as before
  const legacyCase = makeDeps(repo, {
    execEvents: () => [
      { seq: 6, type: "turn/started", createdAt: 2, data: {} },
    ],
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, legacyCase.deps),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );
});

test("PLUG-217 Б1: a commit slipped in after the last tip check is not the audited head", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  let fetches = 0;
  let tipReads = 0;
  let xSha = "";
  let verifiedSha = "";
  const realRun = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      if (file === "git" && args.includes("fetch")) fetches++;
      // the 4th `rev-parse HEAD` after the sync's own fetch reads the
      // pre-trailer tip — the LAST verification the pipeline makes. A
      // commit landing right after it used to be picked up by a fresh
      // rev-parse and go to the auditor unreviewed.
      if (
        !xSha &&
        fetches === 2 &&
        file === "git" &&
        args.at(-2) === "rev-parse" &&
        args.at(-1) === "HEAD" &&
        ++tipReads === 4
      ) {
        verifiedSha = res.stdout.trim();
        writeFileSync(join(repo, "x-after-gate.txt"), "x\n");
        gitR(repo, ["add", "."]);
        gitR(repo, ["commit", "-m", "feat: after-gate"]);
        xSha = gitR(repo, ["rev-parse", "HEAD"]);
      }
      return res;
    },
  };
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.ok(xSha, "the injection never ran");
  assert.equal(res.status, "auditing");
  const row = store.releasesByStatuses(["auditing"])[0]!;
  // the audit is bound to the verified tip — X is neither recorded nor
  // pushed by the publish step (it pushes head_sha explicitly)
  assert.equal(row.head_sha, verifiedSha);
  assert.notEqual(row.head_sha, xSha);
});

test("PLUG-217 Б1: a commit slipped in before the docs trailer is refused", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo);
  const realRun = deps.cmd.run;
  let xSha = "";
  deps.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      // `log -1 --format=%B` is the first call of applyDocsTrailer —
      // right after the pre-trailer tip read. A commit landing here
      // puts real diff between the checked tip and the trailer commit.
      if (
        !xSha &&
        file === "git" &&
        args.includes("log") &&
        args.includes("--format=%B")
      ) {
        writeFileSync(join(repo, "x-mid-trailer.txt"), "x\n");
        gitR(repo, ["add", "."]);
        gitR(repo, ["commit", "-m", "feat: mid-trailer"]);
        xSha = gitR(repo, ["rev-parse", "HEAD"]);
      }
      return res;
    },
  };
  await assert.rejects(
    runRelease(
      { taskKey: "PLUG-1", caller: COORD, noDocs: "no docs needed" },
      deps,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      /во время записи трейлера/.test((e as OrchestratorError).message),
  );
});

test("PLUG-217: a stale queued request on a stopped executor does not block release", async () => {
  const { repo } = makeRepo();
  // confirmed-idle thread; the newest journal event is a queued request
  // OLDER than the fresh window — a request that never reached
  // turn/started, not a live turn
  const stale = makeDeps(repo, {
    execStatus: "idle",
    execEvents: () => [
      {
        seq: 9,
        type: "client/turn/requested",
        createdAt: Date.now() - 10 * 60 * 1000,
        data: {},
      },
    ],
  });
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: COORD },
    stale.deps,
  );
  assert.equal(res.status, "auditing");

  // a request that pre-dates the last completed turn is not a live turn
  // either even when it is still fresh — in a desc-ordered feed such a
  // request can never head the list: the fresher completion does
  const beforeDone = makeDeps(repo, {
    execStatus: "idle",
    execEvents: () => [
      {
        seq: 9,
        type: "turn/completed",
        createdAt: Date.now() - 10_000,
        data: {},
      },
      {
        seq: 8,
        type: "client/turn/requested",
        createdAt: Date.now() - 30_000,
        data: {},
      },
    ],
  });
  const res2 = await runRelease(
    { taskKey: "PLUG-1", caller: COORD },
    beforeDone.deps,
  );
  assert.equal(res2.status, "auditing");

  // a FRESH request newer than the last completion is a real queued turn
  const fresh = makeDeps(repo, {
    execStatus: "idle",
    execEvents: () => [
      {
        seq: 9,
        type: "client/turn/requested",
        createdAt: Date.now(),
        data: {},
      },
      {
        seq: 8,
        type: "turn/completed",
        createdAt: Date.now() - 60_000,
        data: {},
      },
    ],
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, fresh.deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /идёт ход/.test((e as OrchestratorError).message),
  );
});

test("PLUG-217: rebase — a foreign empty commit is not excused by the pre-range's empty slots", async () => {
  const { repo, seed } = makeRepo();
  // an empty-diff commit inside the range the rebase will rewrite — it
  // has no patch-id, and the rebase drops it, freeing a «slot» that the
  // old count matching would excuse ANY foreign empty commit with
  gitR(repo, ["commit", "--allow-empty", "-m", "chore: empty slot"]);
  const { deps, store } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_main: { sync: "rebase" } },
    }),
  });
  // advance main so the rebase actually rewrites the range
  writeFileSync(join(seed, "adv.txt"), "adv\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: advance"]);
  gitR(seed, ["push", "origin", "main"]);
  const realRun = deps.cmd.run;
  let xSha = "";
  deps.cmd = {
    run: async (file, args, o) => {
      const res = await realRun(file, args, o);
      if (!xSha && file === "git" && args.includes("rebase")) {
        // a foreign EMPTY commit — no patch-id, different message: only
        // identity matching can call it foreign
        gitR(repo, ["commit", "--allow-empty", "-m", "feat: foreign empty"]);
        xSha = gitR(repo, ["rev-parse", "HEAD"]);
      }
      return res;
    },
  };
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "unreviewed-commits" &&
      (e as OrchestratorError).message.includes(xSha.slice(0, 7)),
  );
  const failed = store.releasesByStatuses(["failed"])[0]!;
  const rec = JSON.parse(failed.pipeline_shas ?? "[]") as string[];
  assert.ok(!rec.includes(xSha));
});

// ── PLUG-230: пост-проверка по правилам проекта (§2 шаг 7) ────────────

test("PLUG-230: пост-проверка — коммиты подписи commitIdentity «repo» без находок", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "repo",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_main: {} },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  // every published commit is signed by the copy's own git config —
  // «repo» resolves to it and the rescan stays silent (the releaseId 1
  // false positive flagged them all «commitIdentity не задан»).
  assert.ok(
    !sent.some((m) => m.includes("пост-проверка")),
    `unexpected post-check message: ${JSON.stringify(sent)}`,
  );
});

test("PLUG-230: пост-проверка — чужой автор в выложенном диапазоне это находка", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "repo",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_main: {} },
    }),
  });
  // a commit signed by someone else inside the pushed range — the
  // release row is seeded mid-publish (past step 4) to reach step 7.
  writeFileSync(join(repo, "foreign.txt"), "x\n");
  gitR(repo, ["add", "."]);
  gitR(repo, [
    "-c", "user.name=Foreign", "-c", "user.email=foreign@x.io",
    "commit", "-m", "feat: foreign",
  ]);
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(r.id, {
    status: "publishing",
    headSha,
    remoteBaseSha: gitR(repo, ["rev-parse", "origin/main"]),
  });
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  assert.ok(
    sent.some(
      (m) => m.includes("пост-проверка") && m.includes("личность автора"),
    ),
    `expected a commit-identity finding, got: ${JSON.stringify(sent)}`,
  );
});

test("PLUG-230: пост-проверка — leaks.allow проекта уважается", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "repo",
      defaults: {
        target: { action: "push", branch: "main" },
        checks: [],
        public: true,
        leaks: { allow: ["docs/"] },
      },
      projects: { proj_main: {} },
    }),
  });
  // the same positive sample under an allow-listed prefix and outside
  // it; a fixture-prefix path in a third file — only the unlisted
  // positive sample may surface in the rescan findings (§4 r8).
  mkdirSync(join(repo, "docs"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "docs/plan.md"), `build in ${LEAK_HOME_PATH}\n`);
  writeFileSync(join(repo, "src/leak.txt"), `build in ${LEAK_HOME_PATH}\n`);
  writeFileSync(join(repo, "src/ok.txt"), `build in ${SAFE_HOME_PATH}\n`);
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore: paths"]);
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(r.id, {
    status: "publishing",
    headSha,
    remoteBaseSha: gitR(repo, ["rev-parse", "origin/main"]),
  });
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const msg = sent.find((m) => m.includes("повторный скан"));
  assert.ok(msg, `expected rescan findings, got: ${JSON.stringify(sent)}`);
  assert.ok(msg.includes("src/leak.txt"));
  assert.ok(!msg.includes("docs/plan.md"));
});

// ── §6 r8: проект настройки падает закрыто (PLUG-231) ────────────────

/** A cmd/bbCli/localHostId set for settingsProjectId unit tests —
 * real git passes through, `worktree list`/`remote get-url` and
 * `project list` are stubbed per test. */
function resolverDeps(opts: {
  projects?: unknown[];
  hostId?: string;
  projectList?: () => BbCliResult;
  worktreeList?: string;
  worktreeExit?: number;
  remoteUrl?: string;
}) {
  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      if (file === "git" && args.includes("worktree")) {
        if (opts.worktreeList !== undefined || opts.worktreeExit !== undefined) {
          return {
            exitCode: opts.worktreeExit ?? 0,
            stdout: opts.worktreeList ?? "",
            stderr: "",
          };
        }
      }
      if (
        file === "git" &&
        args.includes("remote") &&
        opts.remoteUrl !== undefined
      ) {
        return { exitCode: 0, stdout: `${opts.remoteUrl}\n`, stderr: "" };
      }
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
      }
    },
  };
  const bbCli: BbCli = {
    run: async () =>
      opts.projectList
        ? opts.projectList()
        : ok(JSON.stringify(opts.projects ?? [])),
  };
  return { cmd, bbCli, localHostId: () => opts.hostId ?? "host_test" };
}

test("settingsProjectId r8: сбой bb project list и мусорный JSON → отказ", async () => {
  const { repo } = makeRepo();
  for (const projectList of [
    () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    () => ok("not json at all"),
    () => ok("{}"),
  ]) {
    await assert.rejects(
      settingsProjectId(resolverDeps({ projectList }), repo, "proj_main", null),
      (e: unknown) =>
        (e as OrchestratorError).code === "release-settings-unknown",
    );
  }
});

test("settingsProjectId r8: realpath основного каталога → отказ", async () => {
  await assert.rejects(
    settingsProjectId(
      resolverDeps({
        worktreeList: "worktree /gone/no-such-dir\nHEAD 0\ndetached\n",
      }),
      "/anywhere",
      "proj_main",
      null,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-unknown",
  );
});

test("settingsProjectId r8: несуществующий и чужой-hostId пути — не кандидаты, не ошибка", async () => {
  const { repo } = makeRepo();
  const res = await settingsProjectId(
    resolverDeps({
      projects: [
        { id: "proj_gone", sources: [{ type: "local_path", path: "/gone/nope", isDefault: true }] },
        { id: "proj_far", sources: [{ type: "local_path", path: repo, isDefault: true, hostId: "host_other" }] },
        { id: "proj_main", sources: [{ type: "local_path", path: repo, isDefault: true }] },
      ],
    }),
    repo,
    "proj_del",
    null,
  );
  // only proj_main is a real candidate — no error, no ambiguity
  assert.equal(res, "proj_main");
});

test("settingsProjectId r8: второстепенный путь не делает кандидатом", async () => {
  const { repo } = makeRepo();
  const res = await settingsProjectId(
    resolverDeps({
      projects: [
        { id: "proj_sec", sources: [
          { type: "local_path", path: repo, isDefault: false },
          { type: "local_path", path: "/other/nope", isDefault: true },
        ] },
        { id: "proj_main", sources: [{ type: "local_path", path: repo, isDefault: true }] },
      ],
    }),
    repo,
    "proj_del",
    null,
  );
  // a secondary-source match must not join the candidate set — else
  // proj_sec + proj_main would be ambiguous, not proj_main.
  assert.equal(res, "proj_main");
});

test("settingsProjectId r8: несколько кандидатов → проект делегирования если среди них, иначе отказ", async () => {
  const { repo } = makeRepo();
  const projects = [
    { id: "proj_a", sources: [{ type: "local_path", path: repo, isDefault: true }] },
    { id: "proj_b", sources: [{ type: "local_path", path: repo, isDefault: true }] },
  ];
  assert.equal(
    await settingsProjectId(resolverDeps({ projects }), repo, "proj_a", null),
    "proj_a",
  );
  await assert.rejects(
    settingsProjectId(resolverDeps({ projects }), repo, "proj_del", null),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-ambiguous",
  );
});

test("settingsProjectId r8: bare-копия — совпадение по origin с явной записью", async () => {
  const base = makeTempDir("rel-bare-");
  const bare = join(base, "bare.git");
  execFileSync("git", ["init", "--bare", bare]);
  const projDir = makeTempDir("projdir-");
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: { proj_o: {} },
    }),
  ).config!;
  const res = await settingsProjectId(
    resolverDeps({
      remoteUrl: "git@GH.Example:Team/Repo.git",
      projects: [
        {
          id: "proj_o",
          gitRemoteUrl: "https://u:t@gh.example:8443/Team/Repo.git",
          sources: [{ type: "local_path", path: projDir, isDefault: true }],
        },
      ],
    }),
    bare,
    "proj_del",
    cfg,
  );
  assert.equal(res, "proj_o");
});

test("settingsProjectId r8: совпадение по origin без явной записи и без пути → unknown", async () => {
  const base = makeTempDir("rel-bare-");
  const bare = join(base, "bare.git");
  execFileSync("git", ["init", "--bare", bare]);
  const cfg = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: {},
    }),
  ).config!;
  // no `projects.proj_o` entry → the origin candidate is dropped
  await assert.rejects(
    settingsProjectId(
      resolverDeps({
        remoteUrl: "git@gh.example:Team/Repo.git",
        projects: [
          {
            id: "proj_o",
            gitRemoteUrl: "https://gh.example/Team/Repo",
            sources: [{ type: "local_path", path: base, isDefault: true }],
          },
        ],
      }),
      bare,
      "proj_del",
      cfg,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-unknown",
  );
  // an explicit entry but a path missing on this machine → dropped too
  const cfg2 = parseReleaseConfig(
    JSON.stringify({
      defaults: { target: { action: "push", branch: "main" } },
      projects: { proj_o: {} },
    }),
  ).config!;
  await assert.rejects(
    settingsProjectId(
      resolverDeps({
        remoteUrl: "git@gh.example:Team/Repo.git",
        projects: [
          {
            id: "proj_o",
            gitRemoteUrl: "https://gh.example/Team/Repo",
            sources: [{ type: "local_path", path: "/gone/nope", isDefault: true }],
          },
        ],
      }),
      bare,
      "proj_del",
      cfg2,
    ),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-unknown",
  );
});

test("settingsProjectId r8: url origin не попадает в отказ", async () => {
  const secret = "sekret-token-xyz";
  await assert.rejects(
    settingsProjectId(
      resolverDeps({
        worktreeList: "worktree /gone/x\nbare\n",
        remoteUrl: `https://u:${secret}@h.example/o/r`,
        projects: [],
      }),
      "/anywhere",
      "proj_del",
      null,
    ),
    (e: unknown) => {
      const x = e as OrchestratorError;
      assert.equal(x.code, "release-settings-unknown");
      assert.ok(!x.message.includes(secret));
      assert.ok(!(x.hint ?? "").includes(secret));
      return true;
    },
  );
});

test("release r8: неоднозначные проекты → отказ release-settings-ambiguous", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, {
    projects: [
      { id: "proj_a", sources: [{ type: "local_path", path: repo, isDefault: true }] },
      { id: "proj_b", sources: [{ type: "local_path", path: repo, isDefault: true }] },
    ],
  });
  // the delegation project (proj_main) is not among the candidates
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-ambiguous",
  );
});

test("release r8: сбой git в копии → отказ release-settings-unknown", async () => {
  const { deps } = makeDeps("/gone/nope", {
    execPath: "/gone/nope",
    execBranch: "feat-x",
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-settings-unknown",
  );
});

test("release r8: settings_project_id пишется на шаге 1 и живёт в записи", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.settingsProjectId, "proj_main");
  assert.equal(
    store.getRelease(res.releaseId)!.settings_project_id,
    "proj_main",
  );
});

test("release r8: publish берёт проект из записи — сбой project list не страшен", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  const { deps, store, sent } = makeDeps(repo, {
    ghCalls,
    projectListFail: true,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" }, checks: [] },
      projects: { proj_th: { threadIds: false }, proj_main: {} },
    }),
  });
  // a pre-resolved row (as step 1 left it): publish must read
  // settings_project_id and never call `project list` — a CLI failure
  // at step 6 must not change threadIds.
  writeFileSync(join(repo, "f2.txt"), "y\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "pr", targetBranch: "main",
    settingsProjectId: "proj_th",
  });
  store.updateRelease(r.id, {
    status: "publishing",
    headSha,
    remoteBaseSha: gitR(repo, ["rev-parse", "origin/main"]),
  });
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const create = ghCalls.find((a) => a[0] === "pr" && a[1] === "create")!;
  // proj_th has threadIds off — the «Источник» line proves the
  // RECORDED project drove the publish, not proj_main's default.
  assert.equal(create[create.indexOf("--body") + 1], "");
  assert.ok(!sent.some((m) => m.includes("находк")), JSON.stringify(sent));
});

test("release r8: пост-проверка — пропуск скана это строка, а не молчание", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "newbr" }, checks: [] },
      projects: { proj_main: {} },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  // first release onto a new branch: no remote base → the skipped
  // rescan is a coordinator line, not silence (§2 шаг 7, r8).
  assert.ok(
    sent.some(
      (m) => m.includes("пост-проверка") && m.includes("скан пропущен"),
    ),
    `expected the skip line, got: ${JSON.stringify(sent)}`,
  );
});

test("release r8: пост-проверка pr — commitIdentity repo + leaks.allow без находок", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "repo",
      defaults: {
        target: { action: "pr", branch: "main" },
        checks: [],
        leaks: { allow: ["docs/"] },
      },
      projects: { proj_main: {} },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.setStatus(
    store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id,
    "done",
  );
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  assert.ok(
    !sent.some((m) => m.includes("находк")),
    `unexpected findings, got: ${JSON.stringify(sent)}`,
  );
});

test("release r8: postPublish — старая запись решает проект заново, не делегирования", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    projects: [
      { id: "proj_repo", sources: [{ type: "local_path", path: repo, isDefault: true }] },
      { id: "proj_main", sources: [{ type: "local_path", path: "/gone/other", isDefault: true }] },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_repo: {
          postPublish: { checkout: seed, branch: "main", reloadPlugins: false },
        },
        proj_main: {},
      },
    }),
  });
  // a PRE-R8 row: no settings_project_id — the resolver must run anew
  // (§6 п.6); a silent delegation fallback would find no postPublish.
  writeFileSync(join(repo, "f2.txt"), "y\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(r.id, {
    status: "publishing",
    headSha,
    remoteBaseSha: gitR(repo, ["rev-parse", "origin/main"]),
  });
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  // proj_repo (resolved anew) drove postPublish — the checkout caught
  // up with the pushed tip.
  assert.equal(gitR(seed, ["rev-parse", "HEAD"]), headSha);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /postPublish: копия обновлена/);
});

test("release r8: postPublish — сбой резолвера → строка, postPublish не выполняется", async () => {
  const { repo, seed } = makeRepo();
  const seedHead = gitR(seed, ["rev-parse", "HEAD"]);
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    projectListFail: true,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: { checkout: seed, branch: "main", reloadPlugins: false },
        },
      },
    }),
  });
  writeFileSync(join(repo, "f2.txt"), "y\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(r.id, {
    status: "publishing",
    headSha,
    remoteBaseSha: gitR(repo, ["rev-parse", "origin/main"]),
  });
  const s = await pumpReleases(deps);
  // the push itself still landed — only the settings resolution failed
  assert.equal(s.published, 1);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /postPublish: проект настройки не определён/);
  // fail closed: postPublish did NOT run even though the delegation
  // project carries a postPublish config.
  assert.equal(gitR(seed, ["rev-parse", "HEAD"]), seedHead);
});

test("machine scan r8: префиксы-фикстуры — не находки, и по каждому вхождению", async () => {
  const scan = (added: { file: string; line: number; text: string }[], body = "") =>
    machineScan(GL_EMPTY, {
      ...SCAN_BASE,
      commits: [{ ...SCAN_BASE.commits[0]!, body }],
      added,
    });
  // negative samples — silence in added lines and in commit text
  let f = await scan(
    [
      { file: "f.ts", line: 1, text: `x = ${SAFE_HOME_PATH}` },
      { file: "g.ts", line: 1, text: `y = ${SAFE_USERS_PATH}` },
    ],
    `note ${SAFE_HOME_PATH}`,
  );
  assert.ok(!f.some((x) => x.category === 3), JSON.stringify(f));
  // positive samples — a finding in added lines and in commit text
  f = await scan(
    [{ file: "f.ts", line: 1, text: `x = ${LEAK_HOME_PATH}` }],
    `see ${LEAK_USERS_PATH}`,
  );
  assert.ok(f.some((x) => x.category === 3 && x.file === "f.ts"));
  assert.ok(f.some((x) => x.category === 3 && x.file === null));
  // a fixture prefix next to a real path in one line — still a finding
  f = await scan(
    [{ file: "f.ts", line: 1, text: MIXED_PATH_LINE }],
    MIXED_PATH_LINE,
  );
  assert.ok(f.some((x) => x.category === 3 && x.file === "f.ts"));
  assert.ok(f.some((x) => x.category === 3 && x.file === null));
  // a fixture prefix GLUED to a real path with no separator — the
  // exempt match must not eat the real path's leading slash (ревью
  // PLUG-231 заход 2); a finding in added lines and in commit text
  f = await scan(
    [{ file: "f.ts", line: 1, text: `x = ${GLUED_PATH_LINE}` }],
    `see ${GLUED_PATH_LINE}`,
  );
  assert.ok(f.some((x) => x.category === 3 && x.file === "f.ts"));
  assert.ok(f.some((x) => x.category === 3 && x.file === null));
});

// ── §4.1 r28.1: «задача без кода» — вливать нечего ─────────────────────

test("§4.1 r28.1: no-code round with 0 commits — release отказывает «вливать нечего»", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, { execNoCode: true, execCommits: 0 });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "release-refused");
      assert.match(err.message, /задача без кода: вливать нечего/);
      return true;
    },
  );
});

test("§4.1 r28.1: no-code round без записанных коммитов — тот же отказ", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, { execNoCode: true, execCommits: null });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /задача без кода: вливать нечего/.test((e as OrchestratorError).message),
  );
});

test("§4.1 r28.1: no-code round WITH commits — release идёт как обычно", async () => {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, { execNoCode: true });
  // commits appeared anyway — the pipeline runs its normal gates
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

// ── r10: детерминированная выкладка (§2 п.0–6) ─────────────────────────

const auditDone = async (
  deps: ReleaseDeps,
  store: DelegationStore,
  key = "PLUG-1",
) => {
  const audit = store.latestDelegationByTaskAndLevel(key, "release-audit")!;
  store.setStatus(audit.id, "done");
  return pumpReleases(deps);
};

test("r10 п.0: одна выкладка в цель — repo_root + target_branch", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const mainDir = execFileSync(
    "git", ["-C", repo, "worktree", "list", "--porcelain"],
    { encoding: "utf8" },
  ).split("\n").find((l) => l.startsWith("worktree "))!.slice(9);
  const root = execFileSync("realpath", [mainDir], { encoding: "utf8" }).trim();
  // другая задача уже выкладывается в ту же цель — через ДРУГУЮ копию
  store.insertRelease({
    taskKey: "PLUG-2", projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: "/other/copy", branch: "b2",
    targetAction: "push", targetBranch: "main", repoRoot: root,
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => /уже идёт выкладка/.test((e as OrchestratorError).message),
  );
  // атомарность — прямой второй insert той же цели тоже отказан
  assert.throws(
    () =>
      store.insertRelease({
        taskKey: "PLUG-3", projectId: "proj_main",
        coordinatorThreadId: "thr_coord", repoPath: "/c3", branch: "b",
        targetAction: "push", targetBranch: "main", repoRoot: root,
      }),
    /уже идёт выкладка/,
  );
  // другая цель (другая ветка) — не конфликт
  const ok = store.insertRelease({
    taskKey: "PLUG-4", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: "/c4", branch: "b",
    targetAction: "push", targetBranch: "dev", repoRoot: root,
  });
  assert.equal(ok.status, "auditing");
});

test("r10 п.1: push — одна строка успеха, пост-проверка внутри неё", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const lines = sent.filter((m) => /выложено|пост-проверка/.test(m));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /выложено PLUG-1: [0-9a-f]{7} в main; задача done/);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.ok(rel.notified_at != null && rel.notified_at > 0);
});

test("r10 п.5: падение между публикацией и строкой — строка в следующем такте", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, db } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  // крах ДО сохранения строки: ни отметки, ни текста — досмотр
  // собирает строку заново (работа повторяется — сохранять нечего)
  db.prepare(
    `UPDATE releases SET notified_at = NULL, notice_text = NULL WHERE id = ?`,
  ).run(rel.id);
  sent.length = 0;
  await pumpReleases(deps);
  assert.ok(sent.some((m) => /выложено PLUG-1:/.test(m)), "досмотр дослал строку");
  assert.ok(sent.length > 0);
});

test("r10 п.2: postPublish — ff копии, перезагрузка изменённых плагинов", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: plugin change"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
      { id: "otherplug", rootDir: join(seed, "plugins", "otherplug") },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: { checkout: seed, branch: "main", reloadPlugins: true },
        },
      },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  // копия догнала удалённую вершину
  const remoteTip = execFileSync(
    "git", ["-C", repo, "rev-parse", "origin/main"], { encoding: "utf8" },
  ).trim();
  assert.equal(gitR(seed, ["rev-parse", "HEAD"]), remoteTip);
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "изменённый плагин перезагружен",
  );
  assert.ok(
    !calls.some((c) => c.join(" ") === "plugin reload otherplug"),
    "неизменённый плагин НЕ перезагружен",
  );
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /postPublish: копия обновлена; перезагружено: fakeplug/);
});

test("r10 п.2 (r34.72 / §48.3): postPublish — orchestrator перезагружает сам себя автоматизацией, итог шлёт насос нового экземпляра", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-orchestrator", "src"), {
    recursive: true,
  });
  writeFileSync(join(repo, "plugins", "bb-plugin-orchestrator", "src", "x.ts"), "");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: orchestrator change"]);
  let at = Date.now();
  const instBefore = createInstanceState("inst-before", at - 10_000);
  const { deps: rawDeps, store, sent, calls, comments } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    pluginList: () => [
      {
        id: "orchestrator",
        rootDir: join(seed, "plugins", "bb-plugin-orchestrator"),
      },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: { checkout: seed, branch: "main", reloadPlugins: true },
        },
      },
    }),
  });
  const deps: ReleaseDeps = rawDeps;
  deps.now = () => at;
  deps.instanceId = instBefore.instanceId;
  deps.instanceState = instBefore;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  // §48.3 п.2–3: автоматизацию создаёт только насос на следующем такте.
  await pumpReleases(deps);
  const auto = calls.find((c) => c[0] === "automation" && c[1] === "create");
  assert.ok(auto, "создана разовая автоматизация самоперезагрузки");
  const flag = (name: string) => auto![auto!.indexOf(name) + 1];
  assert.equal(flag("--interpreter"), "sh");
  assert.equal(flag("--timeout"), "10m");
  assert.equal(flag("--project"), "proj_main");
  const script = flag("--script")!;
  assert.match(script, /bb plugin reload orchestrator/);
  assert.match(script, /bb orchestrator self-reload claim/);
  assert.match(script, /bb orchestrator self-reload finish/);
  // §48.3 п.5: в сценарии нет текста строк и адресатов выкладки
  assert.ok(!script.includes("выложено PLUG-1"));
  assert.ok(!script.includes(COORD.threadId));
  // До смены экземпляра итоговой строки нет
  assert.ok(!sent.some((m) => /выложено PLUG-1/.test(m)));
  // Новый экземпляр разбирает метку и доставляет ровно одну строку
  at += 5_000;
  const instAfter = createInstanceState("inst-after", at);
  deps.instanceId = instAfter.instanceId;
  deps.instanceState = instAfter;
  await pumpReleases(deps);
  assert.equal(sent.filter((m) => /выложено PLUG-1/.test(m)).length, 1);
  assert.match(sent[0]!, /перезагружено: orchestrator/);
  assert.ok(comments.some((c) => /выложено PLUG-1/.test(c)));
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.ok(rel.notified_at != null && rel.notified_at > 0);
  // Повторный такт молчит
  sent.length = 0;
  await pumpReleases(deps);
  await pumpReleases(deps);
  assert.equal(sent.length, 0);
});

const PR_CFG = JSON.stringify({
  commitIdentity: "Agent <agent@x.io>",
  defaults: { target: { action: "pr", branch: "main" }, threadIds: false },
});

const publishPr = async (deps: ReleaseDeps, store: DelegationStore) => {
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  return auditDone(deps, store);
};

const ghView = (
  deps: ReleaseDeps,
  view: string | { exitCode: number; stdout: string; stderr: string },
) => {
  const orig = deps.cmd.run;
  deps.cmd = {
    run: async (file, args, o) => {
      if (file === "gh" && args[0] === "pr" && args[1] === "view") {
        return typeof view === "string"
          ? { exitCode: 0, stdout: view, stderr: "" }
          : view;
      }
      return orig(file, args, o);
    },
  };
};

test("r10 п.1/п.3: PR открыт — строка «слежу до влития», MERGED → задача done", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CFG,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel.pr_state, "open");
  assert.match(
    sent.find((m) => /PR открыт/.test(m))!,
    /PR открыт PLUG-1: https:\/\/example\.test\/pr\/7; слежу до влития/,
  );
  ghView(deps, JSON.stringify({
    state: "MERGED", mergedAt: "2026-01-01",
    mergeCommit: { oid: "abcdef1234567890" },
  }));
  sent.length = 0;
  now += 6 * 60 * 1000; // следующий такт сторожа — после интервала опроса
  await pumpReleases(deps);
  const rel2 = store.getRelease(rel.id)!;
  assert.equal(rel2.pr_state, "merged");
  assert.ok(sent.some((m) => /PR влит PLUG-1: .*→ abcdef1$/.test(m)));
  assert.ok(calls.some((c) => c.join(" ").includes("--status done")));
});

test("r10 п.3: PR закрыт без влития — строка, 72 ч досмотра, потом конец", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CFG,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  ghView(deps, JSON.stringify({ state: "CLOSED" }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  let fresh = store.getRelease(rel.id)!;
  assert.equal(fresh.pr_state, "closed");
  assert.ok(sent.some((m) => /PR закрыт без влития/.test(m)));
  sent.length = 0;
  // 72 ч — переоткрытия не было, слежение закончено молча
  now += 73 * 60 * 60 * 1000;
  await pumpReleases(deps);
  fresh = store.getRelease(rel.id)!;
  assert.equal(fresh.pr_state, "closed_final");
  assert.equal(sent.length, 0);
});

test("r10 п.3: PR висит 72 ч — одна строка, опрос идёт дальше до исхода", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, db } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CFG,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  db.prepare(`UPDATE releases SET updated_at = ?, pr_checked_at = NULL WHERE id = ?`)
    .run(Date.now() - 73 * 60 * 60 * 1000, rel.id);
  ghView(deps, JSON.stringify({ state: "OPEN" }));
  await pumpReleases(deps);
  let fresh = store.getRelease(rel.id)!;
  // ревью Б5: «дальше молча» — флаг, не состояние; запись остаётся open
  assert.equal(fresh.pr_state, "open");
  assert.equal(fresh.pr_stale_notified, 1);
  assert.equal(sent.filter((m) => /висит 72 ч/.test(m)).length, 1);
  sent.length = 0;
  // следующий такт всё ещё опрашивает — молча, второй строки нет
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  assert.equal(sent.length, 0);
  assert.equal(store.getRelease(rel.id)!.pr_state, "open");
  // а влитие на 73+ часу всё же ловится — задача done, строка «PR влит»
  ghView(deps, JSON.stringify({
    state: "MERGED", mergedAt: "2026-01-01",
    mergeCommit: { oid: "cafe1234567890" },
  }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  fresh = store.getRelease(rel.id)!;
  assert.equal(fresh.pr_state, "merged");
  assert.ok(sent.some((m) => /PR влит PLUG-1: .*→ cafe123$/.test(m)));
});

test("r10 п.3: три сбоя gh подряд — строка «слежение невозможно»", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CFG,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  ghView(deps, { exitCode: 1, stdout: "", stderr: "gh boom" });
  for (let i = 0; i < 3; i++) {
    now += 6 * 60 * 1000;
    await pumpReleases(deps);
  }
  const fresh = store.getRelease(rel.id)!;
  assert.equal(fresh.pr_state, "error");
  assert.equal(sent.filter((m) => /слежение за PR/.test(m)).length, 1);
});

// ── §18.3/§18.6: prProvider, prBody, requireNote (PLUG-248) ─────────

test("§18.3 config: command требует create+view argv, find необязателен", () => {
  const noView = parseReleaseConfig(
    JSON.stringify({
      projects: { p: { prProvider: { type: "command", create: ["/x/c"] } } },
    }),
  );
  assert.ok(
    noView.errors.some((e) => e.path === "projects.p.prProvider.view"),
  );
  const badArgv = parseReleaseConfig(
    JSON.stringify({
      projects: {
        p: { prProvider: { type: "command", create: ["/x/c"], view: [] } },
      },
    }),
  );
  assert.ok(
    badArgv.errors.some((e) => e.path === "projects.p.prProvider.view"),
  );
  const good = parseReleaseConfig(
    JSON.stringify({
      projects: {
        p: {
          prProvider: {
            type: "command",
            create: ["/x/c"],
            view: ["/x/v"],
            find: ["/x/f"],
          },
        },
      },
    }),
  );
  assert.equal(good.errors.length, 0);
  const r = resolveProject(good.config!, "p");
  assert.equal(r.prProvider.type, "command");
  assert.deepEqual(r.prProvider.create, ["/x/c"]);
  assert.deepEqual(r.prProvider.find, ["/x/f"]);
  // github/none — argv-ключи игнорируются с предупреждением
  const w = parseReleaseConfig(
    JSON.stringify({
      projects: { p: { prProvider: { type: "none", create: ["/x"] } } },
    }),
  );
  assert.equal(w.errors.length, 0);
  assert.ok(w.warnings.some((x) => x.path === "projects.p.prProvider.create"));
  assert.equal(resolveProject(w.config!, "p").prProvider.type, "none");
});

test("§18.6 config: prBody/requireNote — дефолты и переопределение", () => {
  const d = resolveProject(parseReleaseConfig(RELEASE_CFG).config!, "proj_main");
  assert.equal(d.prBody, "BB-Thread: {thread}\n\nBB-Task: {task}");
  assert.equal(d.requireNote, false);
  const c = parseReleaseConfig(
    JSON.stringify({
      defaults: {
        prBody: "Источник: bb тред {thread}\n\nЗадача: {task}",
        requireNote: true,
      },
      projects: { p: { requireNote: false } },
    }),
  );
  assert.equal(c.errors.length, 0);
  const r = resolveProject(c.config!, "p");
  assert.equal(r.requireNote, false, "ключ проекта перекрывает defaults");
  assert.match(r.prBody, /^Источник: bb тред \{thread\}/);
  const bad = parseReleaseConfig(
    JSON.stringify({ projects: { p: { prBody: 42, requireNote: "yes" } } }),
  );
  assert.ok(bad.errors.some((e) => e.path === "projects.p.prBody"));
  assert.ok(bad.errors.some((e) => e.path === "projects.p.requireNote"));
});

test("§18.3 п.0: gh не авторизован — отказ шага 1 до аудита", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" } },
    }),
    ghFallback: (args) =>
      args[0] === "auth"
        ? { exitCode: 1, stdout: "", stderr: "not logged in" }
        : undefined,
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /провайдер PR недоступен/.test((e as OrchestratorError).message),
  );
  assert.equal(spawnCalls.length, 0, "аудит не раздавался");
  assert.equal(
    store.releasesByStatuses(["auditing", "publishing", "published"]).length,
    0,
  );
});

test("§18.3 п.0: command без исполняемого файла — отказ шага 1", async () => {
  const { repo } = makeRepo();
  const { deps, spawnCalls } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        prProvider: {
          type: "command",
          create: ["/definitely/missing/pr-create"],
          view: ["/definitely/missing/pr-view"],
        },
      },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      /провайдер PR недоступен/.test((e as OrchestratorError).message) &&
      /create/.test((e as OrchestratorError).message),
  );
  assert.equal(spawnCalls.length, 0);
});

test("§18.6 requireNote: без --kb/--no-kb — отказ шага 1", async () => {
  const { repo } = makeRepo();
  const { deps, spawnCalls } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "push", branch: "main" },
        requireNote: true,
      },
    }),
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      /нужна заметка: --kb <заметка> или --no-kb <причина>/.test(
        (e as OrchestratorError).message,
      ),
  );
  assert.equal(spawnCalls.length, 0);
  // с одним из флагов приёмка проходит
  const res = await runRelease(
    { taskKey: "PLUG-1", caller: COORD, noKb: "не требуется" },
    deps,
  );
  assert.equal(res.status, "auditing");
});

test("§18.3 none: ветка опубликована, PR открой вручную, слежения нет", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  const { deps, store, sent, calls } = makeDeps(repo, {
    ghCalls,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        prProvider: { type: "none" },
      },
    }),
  });
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel.pr_url, null);
  assert.equal(rel.pr_state, null, "слежения нет");
  assert.equal(ghCalls.length, 0, "gh не вызывался вообще");
  assert.ok(
    sent.some((m) =>
      /ветка опубликована PLUG-1: feat-x; PR открой вручную/.test(m),
    ),
    JSON.stringify(sent),
  );
  assert.ok(!sent.some((m) => /слежу до влития/.test(m)));
  assert.ok(calls.some((c) => c.join(" ").includes("--status in_review")));
  // и следующий такт ничего не добавляет — досмотр молчит
  sent.length = 0;
  await pumpReleases(deps);
  assert.equal(sent.length, 0);
});

/** §18.3 command-провайдер: sh-скрипт в tmpdir — ответ и захват
 * env/stdin файлами рядом со скриптом ($DIR). */
const writePrTool = (dir: string, name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\nDIR=$(dirname "$0")\n${body}\n`, {
    mode: 0o755,
  });
  return p;
};

const PR_CMD_CFG = (create: string, view: string, find?: string) =>
  JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: {
      target: { action: "pr", branch: "main" },
      prProvider: {
        type: "command",
        create: [create],
        view: [view],
        ...(find ? { find: [find] } : {}),
      },
    },
  });

test("§18.3 command: create (env+stdin) → слежение через view", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `cat > "$DIR/stdin.txt"
env | grep '^ORCH_' | sort > "$DIR/env.txt"
echo "https://example.test/pr/9"`,
  );
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view),
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel.pr_url, "https://example.test/pr/9");
  assert.equal(rel.pr_state, "open");
  // §18.6: тело по умолчанию — BB-Thread/BB-Task — ушло в stdin
  assert.equal(
    readFileSync(join(dir, "stdin.txt"), "utf8"),
    "BB-Thread: thr_coord\n\nBB-Task: PLUG-1",
  );
  const env = readFileSync(join(dir, "env.txt"), "utf8");
  assert.match(env, /ORCH_BRANCH=feat-x/);
  assert.match(env, /ORCH_TARGET=main/);
  assert.match(env, /ORCH_TITLE=do x/);
  assert.ok(
    sent.some((m) =>
      /PR открыт PLUG-1: https:\/\/example\.test\/pr\/9/.test(m)
    ),
    JSON.stringify(sent),
  );
  // §18.3: слежение — через command.view
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "MERGED", mergeCommit: "cafe1234567" }),
  );
  now += 6 * 60 * 1000;
  sent.length = 0;
  await pumpReleases(deps);
  assert.equal(store.getRelease(rel.id)!.pr_state, "merged");
  assert.ok(sent.some((m) => /PR влит PLUG-1: .*→ cafe123/.test(m)));
  assert.ok(calls.some((c) => c.join(" ").includes("--status done")));
});

test("§18.3 command: find → «PR обновлён» без create", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `echo x >> "$DIR/calls.txt"; cat "$DIR/url.txt"`,
  );
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  const find = writePrTool(
    dir,
    "pr-find",
    `cat "$DIR/find.txt" 2>/dev/null || true`,
  );
  writeFileSync(join(dir, "url.txt"), "https://example.test/pr/9\n");
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  writeFileSync(join(dir, "find.txt"), "");
  const { deps, store, sent, exec, bindReview } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view, find),
  });
  await publishPr(deps, store);
  const rel1 = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel1.pr_url, "https://example.test/pr/9");
  // повторная выкладка: find отвечает URL, записанным у этой задачи
  // этим координатором → «PR обновлён», create не вызывается
  writeFileSync(join(dir, "find.txt"), "https://example.test/pr/9\n");
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const tip2 = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x",
    sha: tip2,
    commits: 2,
    dirty: false,
  });
  bindReview(tip2);
  sent.length = 0;
  await publishPr(deps, store);
  const rels = store.releasesByStatuses(["published"]);
  assert.equal(rels.length, 2);
  assert.equal(rels[1]!.pr_url, "https://example.test/pr/9");
  assert.ok(
    sent.some((m) => /PR обновлён PLUG-1/.test(m)),
    JSON.stringify(sent),
  );
  assert.equal(
    readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").length,
    1,
    "create вызывался один раз",
  );
});

test("§18.3 command: find вернул чужой PR — release в него не пишет", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(dir, "pr-create", `echo "https://example.test/pr/9"`);
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  // URL никогда не был записан выкладкой этой задачи этим координатором
  const find = writePrTool(dir, "pr-find", `echo "https://example.test/pr/77"`);
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view, find),
  });
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["failed"])[0]!;
  assert.match(rel.error ?? "", /создан не этим release/);
  assert.ok(sent.some((m) => /упала на публикации/.test(m)));
});

test("§18.3 #678: публикация переходной записи separate-git-dir — cwd рабочий корень", async () => {
  const { repo, meta } = makeSeparateGitDirRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `pwd > "$DIR/create-cwd.txt"; echo "https://example.test/pr/678"`,
  );
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  const find = writePrTool(dir, "pr-find", `pwd > "$DIR/find-cwd.txt"`);
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store, db } = makeDeps(repo, {
    releaseText: PR_CMD_CFG(create, view, find),
  });
  deps.now = () => Date.now();
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "pr", targetBranch: "main",
  });
  db.prepare(
    `UPDATE releases SET status='publishing', head_sha=?, repo_root=?,
       host_id=NULL, common_dir=NULL, settings_project_id='proj_main'
     WHERE id=?`,
  ).run(gitR(repo, ["rev-parse", "HEAD"]), realpathSync(meta), r.id);
  await pumpReleases(deps);
  const root = realpathSync(repo);
  assert.equal(readFileSync(join(dir, "find-cwd.txt"), "utf8").trim(), root);
  assert.equal(readFileSync(join(dir, "create-cwd.txt"), "utf8").trim(), root);
  assert.equal(
    store.getRelease(r.id)!.pr_url,
    "https://example.test/pr/678",
  );
});

test("§18.3 #678: опрос PR переходной записи separate-git-dir — view в рабочем корне", async () => {
  const { repo, meta } = makeSeparateGitDirRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `echo "https://example.test/pr/678"`,
  );
  const view = writePrTool(
    dir,
    "pr-view",
    `pwd > "$DIR/view-cwd.txt"; echo '{"state":"OPEN","mergeCommit":null}'`,
  );
  const { deps, store, db } = makeDeps(repo, {
    releaseText: PR_CMD_CFG(create, view),
  });
  const now = Date.now();
  deps.now = () => now;
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "pr", targetBranch: "main",
  });
  db.prepare(
    `UPDATE releases SET status='published', notified_at=?, head_sha=?,
       published_sha=?, pr_url='https://example.test/pr/678',
       pr_state='open', pr_checked_at=NULL, repo_root=?, host_id=NULL,
       common_dir=NULL, settings_project_id='proj_main'
     WHERE id=?`,
  ).run(now, headSha, headSha, realpathSync(meta), r.id);
  await pumpReleases(deps);
  assert.equal(
    readFileSync(join(dir, "view-cwd.txt"), "utf8").trim(),
    realpathSync(repo),
  );
});

test("§18.3 command без find: view OPEN → переиспользование pr_url", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `echo x >> "$DIR/calls.txt"; cat "$DIR/url.txt"`,
  );
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  writeFileSync(join(dir, "url.txt"), "https://example.test/pr/9\n");
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store, sent, exec, bindReview } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view),
  });
  await publishPr(deps, store);
  assert.equal(
    store.releasesByStatuses(["published"])[0]!.pr_url,
    "https://example.test/pr/9",
  );
  const nextRound = () => {
    writeFileSync(join(repo, `more-${Date.now()}-${Math.random()}.txt`), "m\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-m", "feat: more"]);
    const tip = gitR(repo, ["rev-parse", "HEAD"]);
    store.setRoundResult(exec.id, {
      branch: "feat-x",
      sha: tip,
      commits: 2,
      dirty: false,
    });
    bindReview(tip);
  };
  // заход 2: view OPEN → pr_url переиспользуется, create не вызывается
  nextRound();
  sent.length = 0;
  await publishPr(deps, store);
  const rels = store.releasesByStatuses(["published"]);
  assert.equal(rels[1]!.pr_url, "https://example.test/pr/9");
  assert.ok(sent.some((m) => /PR обновлён PLUG-1/.test(m)));
  assert.equal(
    readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").length,
    1,
  );
  // заход 3: view MERGED → новый PR через create
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "MERGED", mergeCommit: "abc1234" }),
  );
  writeFileSync(join(dir, "url.txt"), "https://example.test/pr/10\n");
  nextRound();
  sent.length = 0;
  await publishPr(deps, store);
  const rels3 = store.releasesByStatuses(["published"]);
  assert.equal(rels3[2]!.pr_url, "https://example.test/pr/10");
  assert.equal(
    readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").length,
    2,
  );
  assert.ok(sent.some((m) => /PR открыт PLUG-1: https:\/\/example\.test\/pr\/10/.test(m)));
});

test("§18.3 command: create упал или не отдал URL → «PR не открыт»", async () => {
  const run = async (createBody: string) => {
    const { repo } = makeRepo();
    const dir = makeTempDir("prtool-");
    const create = writePrTool(dir, "pr-create", createBody);
    const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
    writeFileSync(join(dir, "view.json"), "{}");
    const { deps, store, sent } = makeDeps(repo, {
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
      releaseText: PR_CMD_CFG(create, view),
    });
    await publishPr(deps, store);
    return { rel: store.releasesByStatuses(["failed"])[0]!, sent };
  };
  // ненулевой код — отказ, даже если URL напечатан
  const a = await run(`echo "https://example.test/pr/9"; exit 3`);
  assert.match(a.rel.error ?? "", /PR не открыт \(код 3\)/);
  // код 0, но URL нет — отказ «PR не открыт: <вывод>»
  const b = await run(`echo "nothing here"`);
  assert.match(b.rel.error ?? "", /PR не открыт: nothing here/);
});

test("§18.3 command: view сломан — prErrorLimit → «слежение невозможно»", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(dir, "pr-create", `echo "https://example.test/pr/9"`);
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view),
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  // провайдер начал отвечать не-JSON — ошибка провайдера, не «open»
  writeFileSync(join(dir, "view.json"), "not-json{{{");
  for (let i = 0; i < 3; i++) {
    now += 6 * 60 * 1000;
    await pumpReleases(deps);
  }
  assert.equal(store.getRelease(rel.id)!.pr_state, "error");
  assert.equal(
    sent.filter((m) => /слежение за PR/.test(m)).length,
    1,
  );
});

test("§18.3: маркер BB-Thread узнаётся — свой → обновление, чужой → отказ", async () => {
  const run = async (body: string) => {
    const { repo } = makeRepo();
    const ghCalls: string[][] = [];
    const { deps, store, sent } = makeDeps(repo, {
      ghCalls,
      ghPrList: () => [
        {
          url: "https://example.test/pr/7",
          body,
          headRefName: "feat-x",
          baseRefName: "main",
        },
      ],
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "pr", branch: "main" } },
      }),
    });
    await publishPr(deps, store);
    return { store, sent, ghCalls };
  };
  const own = await run("BB-Thread: thr_coord\n\nBB-Task: PLUG-1");
  const rel = own.store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel.pr_url, "https://example.test/pr/7");
  assert.ok(own.sent.some((m) => /PR обновлён/.test(m)));
  assert.equal(
    own.ghCalls.filter((a) => a[1] === "create").length,
    0,
    "create не вызывался — PR уже наш",
  );
  const foreign = await run("BB-Thread: thr_other\n\nBB-Task: PLUG-2");
  const failed = foreign.store.releasesByStatuses(["failed"])[0]!;
  assert.match(failed.error ?? "", /создан не этим release/);
});

test("§18.3: шаблон без {thread} — «чей PR» по своим записям", async () => {
  const { repo } = makeRepo();
  let prs: unknown[] = [];
  const cfg = JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: {
      target: { action: "pr", branch: "main" },
      prBody: "custom body without markers",
    },
  });
  const { deps, store, sent, exec, bindReview } = makeDeps(repo, {
    ghPrList: () => prs,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: cfg,
  });
  await publishPr(deps, store);
  const rel1 = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel1.pr_url, "https://example.test/pr/7");
  // GitHub сообщает открытый PR без маркера — по записям он наш
  prs = [
    {
      url: "https://example.test/pr/7",
      body: "custom body without markers",
      headRefName: "feat-x",
      baseRefName: "main",
    },
  ];
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const tip2 = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x",
    sha: tip2,
    commits: 2,
    dirty: false,
  });
  bindReview(tip2);
  sent.length = 0;
  await publishPr(deps, store);
  assert.equal(
    store.releasesByStatuses(["published"])[1]!.pr_url,
    "https://example.test/pr/7",
  );
  assert.ok(sent.some((m) => /PR обновлён/.test(m)));
  // чужой PR без маркера — записей нет → release в него не пишет
  const { repo: repo2 } = makeRepo();
  const { deps: deps2, store: store2 } = makeDeps(repo2, {
    ghPrList: () => [
      {
        url: "https://example.test/pr/8",
        body: "custom body without markers",
        headRefName: "feat-x",
        baseRefName: "main",
      },
    ],
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: cfg,
  });
  await publishPr(deps2, store2);
  assert.match(
    store2.releasesByStatuses(["failed"])[0]!.error ?? "",
    /создан не этим release/,
  );
});

test("§18.6 prBody: дефолт, шаблон автора байт-в-байт, {title}, threadIds off — пусто", async () => {
  const bodyOf = async (extra: Record<string, unknown>) => {
    const { repo } = makeRepo();
    const ghCalls: string[][] = [];
    const { deps, store } = makeDeps(repo, {
      ghCalls,
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "pr", branch: "main" }, ...extra },
      }),
    });
    await publishPr(deps, store);
    const create = ghCalls.find((a) => a[1] === "create")!;
    return create[create.indexOf("--body") + 1]!;
  };
  // дефолт §18.6
  assert.equal(await bodyOf({}), "BB-Thread: thr_coord\n\nBB-Task: PLUG-1");
  // живой шаблон установки автора — тело остаётся байт-в-байт как было
  assert.equal(
    await bodyOf({ prBody: "Источник: bb тред {thread}\n\nЗадача: {task}" }),
    "Источник: bb тред thr_coord\n\nЗадача: PLUG-1",
  );
  assert.equal(await bodyOf({ prBody: "{title} :: {task}" }), "do x :: PLUG-1");
  // threadIds: false — шаблон не применяется вовсе
  assert.equal(
    await bodyOf({ threadIds: false, prBody: "x {thread} {task}" }),
    "",
  );
});

test("§18.3 command: таймаут — SIGTERM группе → SIGKILL, такт не висит", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(dir, "pr-create", `echo never`);
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        prProvider: { type: "command", create: [create], view: [view] },
        timing: { prCommandTimeoutSec: 5 },
      },
    }),
  });
  // запускатель §18.5: «процесс» игнорирует SIGTERM и умирает только по
  // SIGKILL — убийство идёт группой; без него зависший внук держал бы
  // такт на `close` бессрочно.
  const kills: string[] = [];
  deps.spawn = () => {
    let resolveDone!: (r: {
      code: number | null;
      signal: string | null;
      output: string;
      stdout: string;
      stderr: string;
    }) => void;
    const done = new Promise<{
      code: number | null;
      signal: string | null;
      output: string;
      stdout: string;
      stderr: string;
    }>((r) => (resolveDone = r));
    return {
      pid: 4242,
      pgid: 4242,
      done,
      killGroup: (sig: "SIGTERM" | "SIGKILL") => {
        kills.push(sig);
        if (sig === "SIGKILL") {
          resolveDone({
            code: null,
            signal: "SIGKILL",
            output: "",
            stdout: "",
            stderr: "",
          });
        }
      },
    };
  };
  deps.killGraceMs = 5;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["failed"])[0]!;
  assert.match(rel.error ?? "", /PR не открыт \(код 124\)/);
  assert.match(rel.error ?? "", /timed out/);
  assert.deepEqual(kills, ["SIGTERM", "SIGKILL"]);
});

test("§18.3: свой шаблон с {thread} в другом виде — «чей PR» по записям", async () => {
  const { repo } = makeRepo();
  const cfg = JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: {
      target: { action: "pr", branch: "main" },
      prBody: "Thread: {thread} · {task}",
    },
  });
  let prs: unknown[] = [];
  const { deps, store, sent, exec, bindReview } = makeDeps(repo, {
    ghPrList: () => prs,
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: cfg,
  });
  await publishPr(deps, store);
  assert.equal(
    store.releasesByStatuses(["published"])[0]!.pr_url,
    "https://example.test/pr/7",
  );
  // Тело PR — «Thread: thr_coord · PLUG-1»: разбираемого маркера
  // («Источник: bb тред» / «BB-Thread:») в нём нет, и отрендеренный
  // шаблон его не создаёт → «свой PR» по своим записям, а не «чужой»
  // из-за отсутствия маркера.
  prs = [
    {
      url: "https://example.test/pr/7",
      body: "Thread: thr_coord · PLUG-1",
      headRefName: "feat-x",
      baseRefName: "main",
    },
  ];
  writeFileSync(join(repo, "more.txt"), "more\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: more"]);
  const tip2 = gitR(repo, ["rev-parse", "HEAD"]);
  store.setRoundResult(exec.id, {
    branch: "feat-x",
    sha: tip2,
    commits: 2,
    dirty: false,
  });
  bindReview(tip2);
  sent.length = 0;
  await publishPr(deps, store);
  assert.equal(
    store.releasesByStatuses(["published"])[1]!.pr_url,
    "https://example.test/pr/7",
  );
  assert.ok(
    sent.some((m) => /PR обновлён/.test(m)),
    JSON.stringify(sent),
  );
  // чужой PR с такой же строкой (другой тред) — записей о нём нет →
  // release в него не пишет
  const { repo: repo2 } = makeRepo();
  const { deps: deps2, store: store2 } = makeDeps(repo2, {
    ghPrList: () => [
      {
        url: "https://example.test/pr/8",
        body: "Thread: thr_other · PLUG-9",
        headRefName: "feat-x",
        baseRefName: "main",
      },
    ],
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: cfg,
  });
  await publishPr(deps2, store2);
  assert.match(
    store2.releasesByStatuses(["failed"])[0]!.error ?? "",
    /создан не этим release/,
  );
});

test("§18.3 command без find: чужой pr_url (другой координатор) не переиспользуется", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `echo x >> "$DIR/calls.txt"; cat "$DIR/url.txt"`,
  );
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  writeFileSync(join(dir, "url.txt"), "https://example.test/pr/9\n");
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  const { deps, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view),
  });
  // прошлая выкладка ЭТОЙ задачи на ту же ветку — но ДРУГИМ
  // координатором: её pr_url переиспользовать нельзя, новый create.
  const foreign = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_other",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "pr",
    targetBranch: "main",
  });
  store.updateRelease(foreign.id, {
    status: "published",
    prUrl: "https://example.test/pr/55",
    publishBranch: "feat-x",
  });
  await publishPr(deps, store);
  const rel = store
    .releasesByStatuses(["published"])
    .find((r) => r.coordinator_thread_id === "thr_coord")!;
  assert.equal(rel.pr_url, "https://example.test/pr/9");
  assert.equal(
    readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n").length,
    1,
    "create вызван — чужой pr_url не переиспользован",
  );
});

test("§18.3 command: URL с учётными данными — отказ, в записи не попадает", async () => {
  const { repo } = makeRepo();
  const dir = makeTempDir("prtool-");
  const create = writePrTool(
    dir,
    "pr-create",
    `echo "https://user:secret@example.test/pr/9"`,
  );
  const view = writePrTool(dir, "pr-view", `cat "$DIR/view.json"`);
  const find = writePrTool(
    dir,
    "pr-find",
    `echo "https://user:secret@example.test/pr/77"`,
  );
  writeFileSync(
    join(dir, "view.json"),
    JSON.stringify({ state: "OPEN", mergeCommit: null }),
  );
  // create печатает URL с userinfo — отказ, токен нигде не сохраняется
  const a = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view),
  });
  await publishPr(a.deps, a.store);
  const relA = a.store.releasesByStatuses(["failed"])[0]!;
  assert.match(relA.error ?? "", /URL с учётными данными/);
  assert.equal(relA.pr_url, null);
  assert.ok(!a.sent.some((m) => /secret/.test(m)), JSON.stringify(a.sent));
  // find печатает URL с userinfo — тот же отказ до обращения к записям
  const { repo: repo2 } = makeRepo();
  const b = makeDeps(repo2, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    releaseText: PR_CMD_CFG(create, view, find),
  });
  await publishPr(b.deps, b.store);
  const relB = b.store.releasesByStatuses(["failed"])[0]!;
  assert.match(relB.error ?? "", /URL с учётными данными/);
  assert.equal(relB.pr_url, null);
  assert.ok(!b.sent.some((m) => /secret/.test(m)), JSON.stringify(b.sent));
});


test("r10 п.4: аудит не завершился за 30 мин — отказ и стоп треда", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, db } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  let now = 1_700_000_000_000;
  deps.now = () => now;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  // аудит висит 31 минуту — делегирование осталось running
  db.prepare(`UPDATE delegations SET created_at = ? WHERE level = 'release-audit'`)
    .run(now - 31 * 60 * 1000);
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1);
  const rel = store.releasesByStatuses(["failed"])[0]!;
  assert.match(rel.error ?? "", /30 мин/);
  assert.ok(sent.some((m) => /аудит не завершился за 30 мин/.test(m)));
});

// ── ревью PLUG-244 заход 1 — дополненные тесты п.6 и r31 ──────────────

const PP_CFG = JSON.stringify({
  commitIdentity: "Agent <agent@x.io>",
  defaults: { target: { action: "push", branch: "main" }, checks: [] },
  projects: { proj_main: {} },
});
const ppCfg = (seed: string) =>
  JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: {
      proj_main: {
        postPublish: { checkout: seed, branch: "main", reloadPlugins: true },
      },
    },
  });
const APPROVE = '{"verdict":"APPROVE","findings":[]}';

test("r10 п.5 (ревью Б4): сбой send снимает захват — досмотр досылает", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    sendFails: 1,
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  // отправка упала → захват снят, строка не потеряна
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel.notified_at, null);
  assert.ok(!sent.some((m) => /выложено PLUG-1:/.test(m)));
  await pumpReleases(deps);
  assert.ok(
    sent.some((m) => /выложено PLUG-1:/.test(m)),
    "досмотр дослал строку после сбоя send",
  );
  assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
});

test("r10 п.5: устаревший захват (-1 старше 2 мин) перехватывается", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, db } = makeDeps(repo, {
    auditVerdict: APPROVE,
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  // имитация падения процесса посреди отправки: захват повис
  db.prepare(
    `UPDATE releases SET notified_at = -1, updated_at = ? WHERE id = ?`,
  ).run(Date.now() - 3 * 60 * 1000, rel.id);
  sent.length = 0;
  await pumpReleases(deps);
  assert.equal(sent.length, 1, "досмотр переслал строку ровно один раз");
  assert.match(sent[0]!, /выложено PLUG-1:/);
  assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
});

test("r10: записи до миграции молчат — бэкфилл notified_at и pr_state legacy", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, db } = makeDeps(repo, {
    releaseText: PR_CFG,
  });
  // «старая» конечная запись — бэкфилл проставил notified_at
  const done = store.insertRelease({
    taskKey: "PLUG-8", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "b",
    targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(done.id, { status: "published" });
  db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(
    Date.now(),
    done.id,
  );
  // «старый» PR — миграция разметила legacy, слежение его не ведёт
  const old = store.insertRelease({
    taskKey: "PLUG-9", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "b",
    targetAction: "pr", targetBranch: "main",
  });
  store.updateRelease(old.id, {
    status: "published",
    prUrl: "https://example.test/pr/1",
  });
  db.prepare(
    `UPDATE releases SET pr_state = 'legacy', notified_at = ? WHERE id = ?`,
  ).run(Date.now(), old.id);
  await pumpReleases(deps);
  await pumpReleases(deps);
  assert.equal(sent.length, 0, "старые записи не шлют строк");
});

test("r10 п.2: копия не на целевой ветке — причина в строке, перезагрузки нет", async () => {
  const { repo, seed } = makeRepo();
  gitR(seed, ["checkout", "-b", "side"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(
    line,
    /копия на side — новая версия не загружена; переключи копию на main/,
  );
  assert.ok(
    !calls.some((c) => c[0] === "plugin" && c[1] === "reload"),
    "перезагрузки не было",
  );
});

test("r10 п.2: чужой origin у копии — причина в строке, перезагрузки нет", async () => {
  const { repo, seed } = makeRepo();
  gitR(seed, ["remote", "set-url", "origin", "/nonexistent-remote.git"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /другой репозиторий — не обновлена/);
  assert.ok(
    !calls.some((c) => c[0] === "plugin" && c[1] === "reload"),
    "перезагрузки не было",
  );
});

test("r10 п.2: ff не прошёл — причина в строке, перезагрузки нет", async () => {
  const { repo, seed } = makeRepo();
  // у копии есть локальный коммит, которого нет в origin — расходятся
  writeFileSync(join(seed, "local.txt"), "local\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "local"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(
    line,
    /в копии 1 локальных коммитов не в main — новая версия не загружена/,
  );
  assert.ok(
    !calls.some((c) => c[0] === "plugin" && c[1] === "reload"),
    "перезагрузки не было",
  );
});

test("r10 п.2: плагины не менялись — копия обновлена, перезагрузок нет", async () => {
  const { repo, seed } = makeRepo(); // в диффе только f.txt — не plugins/
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /плагины не менялись/);
  assert.ok(
    !calls.some((c) => c[0] === "plugin" && c[1] === "reload"),
    "перезагрузок не было",
  );
});

test("r10 п.2: изменённый dist/ внутри плагина — ff и перезагрузка идут", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug", "dist"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "dist", "bundle.js"), "x\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "build: dist"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "изменённый dist/ перезагружает плагин",
  );
  assert.match(sent.find((m) => /выложено/.test(m))!, /перезагружено: fakeplug/);
});

test("r11: package.json у плагина — пропуск «переустанови и перезагрузи вручную»", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(
    join(repo, "plugins", "fakeplug", "package.json"),
    '{"name":"fakeplug"}\n',
  );
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore: manifest"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    !calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "манифест изменён — перезагрузки нет",
  );
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /пропущено: fakeplug: изменены зависимости — переустанови их и перезагрузи вручную/,
  );
});

test("r10 п.2 (ревью Б2): провайдер с ходами — пропуск по реестру acp-devin", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-provider-devin", "src"), {
    recursive: true,
  });
  writeFileSync(join(repo, "plugins", "bb-plugin-provider-devin", "src", "x.ts"), "");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: devin provider"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      {
        id: "provider-devin",
        rootDir: join(seed, "plugins", "bb-plugin-provider-devin"),
      },
    ],
    providerList: () => [{ id: "acp-devin", pluginId: "provider-devin" }],
    releaseText: ppCfg(seed),
  });
  // идёт ход на реальном id провайдера этого плагина
  const run = store.insert({
    taskKey: "PLUG-2", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", level: "complex",
    route: "r", preset: "r", provider: "acp-devin",
  });
  store.setStatus(run.id, "running");
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    !calls.some((c) => c.join(" ") === "plugin reload provider-devin"),
    "провайдер с ходами не перезагружается",
  );
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /пропущено: provider-devin: идут ходы — перезагрузи позже/,
  );
});

test("r10 п.2 (ревью Б2): ходы на ЧУЖОМ провайдере — плагин перезагружается", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-provider-devin", "src"), {
    recursive: true,
  });
  writeFileSync(join(repo, "plugins", "bb-plugin-provider-devin", "src", "x.ts"), "");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: devin provider"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      {
        id: "provider-devin",
        rootDir: join(seed, "plugins", "bb-plugin-provider-devin"),
      },
    ],
    providerList: () => [{ id: "acp-devin", pluginId: "provider-devin" }],
    releaseText: ppCfg(seed),
  });
  // ход идёт на провайдере ДРУГОГО плагина — реестр различает
  const run = store.insert({
    taskKey: "PLUG-2", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", level: "complex",
    route: "r", preset: "r", provider: "agy",
  });
  store.setStatus(run.id, "running");
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload provider-devin"),
    "чужой провайдер занят — provider-devin всё же перезагружен",
  );
  assert.match(sent.find((m) => /выложено/.test(m))!, /перезагружено: provider-devin/);
});

test("r10 п.2 (ревью Б2): реестр не прочитан — provider-плагин пропускается даже без ходов", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-provider-devin", "src"), {
    recursive: true,
  });
  writeFileSync(join(repo, "plugins", "bb-plugin-provider-devin", "src", "x.ts"), "");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: devin provider"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      {
        id: "provider-devin",
        rootDir: join(seed, "plugins", "bb-plugin-provider-devin"),
      },
    ],
    providerListFail: true,
    releaseText: ppCfg(seed),
  });
  // running-делегирований нет вовсе — пропуск всё равно обязателен
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    !calls.some((c) => c.join(" ") === "plugin reload provider-devin"),
    "реестр не прочитан — пропуск всех плагинов-провайдеров",
  );
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /пропущено: provider-devin: реестр провайдеров не прочитан — перезагрузи вручную/,
  );
});

test("r10 п.2 (ревью Н6): плагин из другой копии — пропуск, reload по имени каталога нет", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: plugin"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    // установлен из ДРУГОЙ копии — rootDir не внутри postPublish checkout
    pluginList: () => [
      { id: "fakeplug", rootDir: "/other/copy/plugins/fakeplug" },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    !calls.some((c) => c[0] === "plugin" && c[1] === "reload"),
    "плагин другой копии не перезагружается",
  );
  // r11: rootDir вне копии — запись не кандидат, молча (изменённые пути
  // вне rootDir плагина — молча по спеке).
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /плагины не менялись/,
  );
});

test("r10 п.2 (r34.72 / §48.3 п.6): automation create упал 3 раза — плагин сам шлёт «вручную»", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-orchestrator", "src"), {
    recursive: true,
  });
  writeFileSync(join(repo, "plugins", "bb-plugin-orchestrator", "src", "x.ts"), "");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: orchestrator"]);
  let at = Date.now();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      {
        id: "orchestrator",
        rootDir: join(seed, "plugins", "bb-plugin-orchestrator"),
      },
    ],
    automationCreateFail: true,
    releaseText: ppCfg(seed),
  });
  deps.now = () => at;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  // 3 попытки подряд с паузой 60 с
  await pumpReleases(deps);
  assert.ok(sent.some((m) => /попытка 1 из 3/.test(m)), "после 1-й неудачи объявлена попытка 1 из 3");
  at += 61_000;
  await pumpReleases(deps);
  at += 61_000;
  await pumpReleases(deps);
  assert.equal(
    calls.filter((c) => c[0] === "automation" && c[1] === "create").length,
    3,
    "были ровно 3 попытки create",
  );
  const manual = sent.find((m) => /перезагрузи orchestrator вручную: automation boom/.test(m));
  assert.ok(manual, `expected manual line in ${JSON.stringify(sent)}`);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.ok(rel.notified_at != null && rel.notified_at > 0);
});

test("r10 п.3: закрыт → переоткрыт → влит — «PR влит» и задача done", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: PR_CFG,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  ghView(deps, JSON.stringify({ state: "CLOSED" }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  assert.equal(store.getRelease(rel.id)!.pr_state, "closed");
  assert.ok(sent.some((m) => /PR закрыт без влития/.test(m)));
  sent.length = 0;
  // переоткрыт — молча возвращается в open
  ghView(deps, JSON.stringify({ state: "OPEN" }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  assert.equal(store.getRelease(rel.id)!.pr_state, "open");
  assert.equal(sent.length, 0);
  // и влит — финальная строка + задача done
  ghView(deps, JSON.stringify({
    state: "MERGED", mergedAt: "2026-01-01",
    mergeCommit: { oid: "deed1234567890" },
  }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  assert.equal(store.getRelease(rel.id)!.pr_state, "merged");
  assert.ok(sent.some((m) => /PR влит PLUG-1: .*→ deed123$/.test(m)));
  assert.ok(calls.some((c) => c.join(" ").includes("--status done")));
});

test("r10 п.3: две выкладки одного PR — следит только новейшая запись", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: PR_CFG,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel1 = store.releasesByStatuses(["published"])[0]!;
  assert.equal(rel1.pr_state, "open");
  // вторая выкладка записала тот же pr_url — следящая запись одна
  const rel2 = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "b2",
    targetAction: "pr", targetBranch: "main",
  });
  store.updateRelease(rel2.id, {
    status: "published",
    prUrl: rel1.pr_url,
  });
  store.initPrTracking(rel2.id);
  ghView(deps, JSON.stringify({ state: "OPEN" }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  assert.equal(store.getRelease(rel1.id)!.pr_state, "superseded");
  const tracked = store.trackedPrReleases();
  assert.deepEqual(tracked.map((r) => r.id), [rel2.id]);
  assert.ok(!sent.some((m) => /PR влит|PR закрыт|висит 72 ч/.test(m)));
});


test("r10 п.5 (ревью заход 2 Б1): сбой send два такта — строка переотправлена, работа не повторена", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: plugin change"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfg(seed),
    sendFails: 2,
  });
  let repoFetches = 0, seedFetches = 0;
  const origRun = deps.cmd.run;
  deps.cmd = {
    run: async (f, a, o) => {
      if (f === "git" && a[0] === "-C" && a[2] === "fetch") {
        if (a[1] === repo) repoFetches++;
        if (a[1] === seed) seedFetches++;
      }
      return origRun(f, a, o);
    },
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  const reloads = () =>
    calls.filter((c) => c.join(" ") === "plugin reload fakeplug").length;
  const fetches = () => repoFetches + seedFetches;
  assert.equal(reloads(), 1, "перезагрузка выполнена при публикации");
  assert.equal(sent.length, 0, "первая отправка упала — строки нет");
  assert.match(rel.notice_text ?? "", /выложено PLUG-1:/);
  const fetchesAfterPublish = fetches();
  // два такта досмотра: вторая отправка тоже падает, третья проходит —
  // и ни разу не повторяются fetch/ff/reload/postCheck (Б1)
  await pumpReleases(deps);
  assert.equal(sent.length, 0);
  await pumpReleases(deps);
  assert.equal(sent.filter((m) => /выложено PLUG-1:/.test(m)).length, 1);
  assert.equal(reloads(), 1, "plugin reload вызван ровно один раз");
  assert.equal(fetches(), fetchesAfterPublish, "fetch не повторялся");
  assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
});

test("r10 п.5: тред координатора удалён — текст комментарием в задачу, без повтора", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, comments } = makeDeps(repo, {
    auditVerdict: APPROVE,
    sendThreadGone: true,
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(sent.length, 0);
  assert.ok(
    comments.some((c) => /выложено PLUG-1:/.test(c)),
    "текст ушёл комментарием в задачу",
  );
  assert.ok(rel.notified_at! > 0, "подтверждено — вечного повтора нет");
  sent.length = 0;
  comments.length = 0;
  await pumpReleases(deps);
  assert.equal(sent.length + comments.length, 0, "досмотр молчит");
});

test("PLUG-557 (§46.3 п.3/5): deliverReleaseNotice — thread_not_found и старый not_found уходят комментарием с notified_at, plugin_not_found повторяется", async () => {
  // 1. Legacy code "not_found" (BbHttpError shape) -> §61.1 (release r11.43):
  // does NOT remove role or fall back to task comment; retries until delivery succeeds.
  {
    const { repo } = makeRepo();
    const { deps, store, sent, comments } = makeDeps(repo, {
      auditVerdict: APPROVE,
      sendFails: 1,
      sendError: () => makeBbThreadGoneError("not_found"),
    });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    await auditDone(deps, store);
    const rel = store.releasesByStatuses(["published"])[0]!;
    assert.equal(sent.length, 0);
    assert.ok(
      !comments.some((c) => /выложено PLUG-1:/.test(c)),
      "not_found must not fall back to task comment",
    );
    assert.equal(rel.notified_at, null, "notified_at must stay null for retry");
    await pumpReleases(deps);
    assert.equal(sent.filter((m) => /выложено PLUG-1:/.test(m)).length, 1);
    assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
  }

  // 2. Foreign 404 code "plugin_not_found" -> transient retry, notified_at stays null, no task comment.
  {
    const { repo } = makeRepo();
    const { deps, store, sent, comments } = makeDeps(repo, {
      auditVerdict: APPROVE,
      sendFails: 1,
      sendError: () => makeBbThreadGoneError("plugin_not_found"),
    });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    await auditDone(deps, store);
    const rel = store.releasesByStatuses(["published"])[0]!;
    assert.equal(sent.length, 0);
    assert.ok(
      !comments.some((c) => /выложено PLUG-1:/.test(c)),
      "plugin_not_found must not fall back to task comment",
    );
    assert.equal(rel.notified_at, null, "notified_at must stay null for retry");
    await pumpReleases(deps);
    assert.equal(sent.filter((m) => /выложено PLUG-1:/.test(m)).length, 1);
    assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
  }
});

test("r10 п.5: отказ аудита при сбое send — переотправлен досмотром", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict:
      '{"verdict":"REJECT","findings":[{"file":"a.ts","line":1,"category":"leaks","problem":"x"}]}',
    sendFails: 1,
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const rel = store.releasesByStatuses(["rejected"])[0]!;
  assert.equal(sent.length, 0, "send упал — строка не ушла");
  assert.match(rel.notice_text ?? "", /REJECT/, "строка сохранена в записи");
  await pumpReleases(deps);
  assert.equal(
    sent.filter((m) => /аудит выкладки PLUG-1: REJECT/.test(m)).length,
    1,
  );
  assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
});

test("r10 п.5 (ревью заход 4 Н5): ENOTFOUND — повтор, не комментарий в задачу", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, comments } = makeDeps(repo, {
    auditVerdict: APPROVE,
    sendFails: 1,
    // «тред не найден» решается по коду SDK, не по тексту: ENOTFOUND —
    // временный сбой, строка ждёт переотправки.
    sendError: () =>
      Object.assign(new Error("getaddrinfo ENOTFOUND bb.host"), {
        code: "ENOTFOUND",
      }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(sent.length, 0);
  assert.equal(rel.notified_at, null, "захват снят — строка ждёт повтора");
  assert.ok(
    !comments.some((c) => /выложено PLUG-1:/.test(c)),
    "временный сбой не уходит комментарием в задачу",
  );
  await pumpReleases(deps);
  assert.ok(sent.some((m) => /выложено PLUG-1:/.test(m)));
});

test("r10 п.5 (ревью заход 4 Н2): легаси-запись self-reload со старым захватом — досмотр шлёт «автоматизация не подтверждена», create не повторяется", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, calls, db } = makeDeps(repo, {
    auditVerdict: APPROVE,
  });
  const rel = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: COORD.threadId,
    repoPath: repo,
    branch: "feat",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  store.updateRelease(rel.id, { status: "published" });
  store.setReleaseNotice(rel.id, "self-reload", "выложено PLUG-1: abc1234 в main; задача done");
  db.prepare("UPDATE releases SET notified_at = -1 WHERE id = ?").run(rel.id);
  await pumpReleases(deps);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(
    line,
    /перезагрузи orchestrator вручную: автоматизация не подтверждена/,
  );
  assert.equal(
    calls.filter((c) => c[0] === "automation" && c[1] === "create").length,
    0,
    "automation create повторно не выполняется",
  );
  assert.ok(store.getRelease(rel.id)!.notified_at! > 0);
});

test("r10 п.3 (ревью заход 4 Н1): PR-переход ждёт доставки строки п.1", async () => {
  const { repo } = makeRepo();
  const ghCalls: string[][] = [];
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: PR_CFG,
    ghCalls,
    sendFails: 2,
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.match(rel.notice_text ?? "", /PR открыт/, "строка п.1 сохранена");
  ghView(deps, JSON.stringify({ state: "MERGED", mergedAt: "2026-01-01", mergeCommit: { oid: "abc1234" } }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps);
  // вторая отправка тоже упала — недоставленная строка не затирается:
  // gh даже не опрашивался, перехода нет, «PR влит» не ушёл
  assert.equal(sent.length, 0);
  assert.ok(
    !ghCalls.some((a) => a[0] === "pr" && a[1] === "view"),
    "gh pr view не вызывался, пока строка недоставлена",
  );
  assert.equal(store.getRelease(rel.id)!.pr_state, "open");
  // send починился — досмотр доносит п.1, затем обычный переход MERGED
  await pumpReleases(deps);
  assert.match(sent[0] ?? "", /PR открыт PLUG-1:/);
  assert.match(sent[1] ?? "", /PR влит PLUG-1:/);
  assert.equal(store.getRelease(rel.id)!.pr_state, "merged");
});

test("r10 п.2: plugin reload упал — «перезагрузка не удалась: <ошибка>»", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: plugin change"]);
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    pluginReloadFail: true,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /пропущено: fakeplug: перезагрузка не удалась: reload boom/,
  );
});

// ── PLUG-245: postPublish r11 (§2 п.6), запускатель в конвейере ────────

/** Фейковый спаунер для депс — done резолвится из теста. */
function cmdFake() {
  const spawned: {
    spec: { argv: string[]; cwd: string; env: Record<string, string> };
    pid: number;
    kills: string[];
    resolve: (r: {
      code: number | null;
      signal: string | null;
      output: string;
    }) => void;
  }[] = [];
  let pid = 200;
  const spawner = (spec: {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
  }): SpawnedCommand => {
    pid += 1;
    let resolve!: (r: {
      code: number | null;
      signal: string | null;
      output: string;
    }) => void;
    const done = new Promise<{
      code: number | null;
      signal: string | null;
      output: string;
    }>((r) => (resolve = r));
    const rec = { spec, pid, kills: [] as string[], resolve };
    spawned.push(rec);
    return {
      pid,
      pgid: pid,
      done,
      killGroup: (sig) => {
        rec.kills.push(sig);
      },
    };
  };
  return { spawner, spawned };
}

const cmdRunner = (store: DelegationStore, fake: ReturnType<typeof cmdFake>) =>
  createCommandRunner({
    store,
    spawn: fake.spawner,
    maxConcurrent: () => 4,
    procStart: () => "1",
    alive: () => false,
    killGraceMs: 1,
  });

test("§2 п.6 r11 (без prProvider): postPublish-команды через журнал — env, порядок, замок, итог", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          // prProvider не задан вообще — r11 работает без него
          postPublish: {
            checkout: seed,
            branch: "main",
            on: "published",
            commands: [
              { name: "deploy", argv: ["/bin/true"], cwd: "checkout" },
              { name: "note", argv: ["echo", "hi"] },
            ],
          },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  // такт 1: журналная постановка, deploy стартовал, note ждёт группу
  assert.equal(fake.spawned.length, 1);
  const sp = fake.spawned[0];
  assert.equal(sp.spec.cwd, seed, "cwd:checkout — каталог копии");
  // §24.1 п.7.2: команды postPublish идут под nice -n 10.
  assert.deepEqual(sp.spec.argv.slice(0, 3), ["nice", "-n", "10"]);
  assert.equal(sp.spec.argv[3], "/bin/true");
  assert.equal(sp.spec.env.ORCH_EVENT, "release.published");
  assert.equal(sp.spec.env.ORCH_TASK, "PLUG-1");
  assert.match(sp.spec.env.ORCH_SHA, /^[0-9a-f]{40}$/);
  assert.equal(sp.spec.env.ORCH_TARGET, "main");
  // замок копии держится, пока команды в полёте
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock), "копия под замком на весь postPublish");
  const rel = store.releasesByStatuses(["published"])[0]!;
  // §18.2: следующая команда ставится только после итога предыдущей —
  // пока deploy в полёте, записи note ещё нет (защита stopOnFail).
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:note`),
    undefined,
    "вторая команда ждёт итога первой, а не очереди",
  );
  sp.resolve({ code: 0, signal: null, output: "ok" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(fake.spawned.length, 2);
  fake.spawned[1].resolve({ code: 0, signal: null, output: "done" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(
    line,
    /postPublish: копия обновлена; deploy: ok; note: ok/,
  );
  assert.ok(!existsSync(lock), "замок снят после postPublish");
  assert.equal(store.commandRunByKey(`pp:${rel.id}:deploy`)!.status, "ok");
});

test("§2 п.6 r11: when-патчи и пропуски — «нет изменений по when», «нет checkout»", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: {
            commands: [
              { name: "docs", argv: ["x"], when: ["docs/**"] },
              { name: "cp", argv: ["y"], cwd: "checkout" },
              { name: "main", argv: ["z"] },
            ],
          },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  // только main идёт — docs по when не подошла, cp без checkout пропущена
  assert.equal(fake.spawned.length, 1);
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /docs: пропущена — нет изменений по when/);
  assert.match(line, /cp: нет checkout/);
  assert.match(line, /main: ok/);
});

test("§2 п.6 r11: stopOnFail — поздние пропущены «не прошла <имя>»", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: {
            commands: [
              { name: "must", argv: ["x"], stopOnFail: true },
              { name: "later", argv: ["y"] },
            ],
          },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1);
  fake.spawned[0].resolve({ code: 2, signal: null, output: "boom" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(fake.spawned.length, 1, "later не запускалась");
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /must: упала \(код 2\): boom/);
  assert.match(line, /later: пропущена — не прошла must/);
});

test("§2 п.6 r11: рестарт mid-command — interrupted без повтора", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: { commands: [{ name: "deploy", argv: ["x"] }] },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1);
  // «рестарт»: новый процесс — recover журнала, группы нет → interrupted
  const runner2 = createCommandRunner({
    store, maxConcurrent: () => 4,
    procStart: () => "1", alive: () => false, killGraceMs: 1,
  });
  await runner2.recover();
  await pumpReleases({ ...deps2, commandRunner: runner2 });
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /deploy: прервана перезапуском/);
  assert.equal(fake.spawned.length, 1, "команда не запускалась повторно");
});

test("§2 п.6 r11 (заход 3 Б3): ff не прошёл — пропуск по фактическому cwd, явный cwd идёт", async () => {
  const { repo, seed } = makeRepo();
  // расходим копию: локальный коммит на main, которого нет на remote
  gitR(seed, ["commit", "--allow-empty", "-m", "local only"]);
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: {
            checkout: seed,
            branch: "main",
            commands: [
              { name: "cp", argv: ["x"], cwd: "checkout" },
              // cwd по умолчанию при заданном checkout — ТОЖЕ копия:
              // в необновлённой копии не выполняется
              { name: "def", argv: ["z"] },
              // другой явный cwd — выполняется (в каталоге репо)
              { name: "main", argv: ["y"], cwd: "." },
            ],
          },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1, "только main с явным cwd идёт");
  assert.equal(
    fake.spawned[0].spec.cwd,
    repo,
    "явный cwd «.» — каталог репозитория, не копия",
  );
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /в копии 1 локальных коммитов не в main/);
  assert.match(line, /cp: пропущена — копия не обновлена/);
  assert.match(line, /def: пропущена — копия не обновлена/);
  assert.match(line, /main: ok/);
  releaseAllPostPublishLocks();
});

test("§2 п.6 r11: PR влит → on:merged команды до строки «влит → sha7»", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" }, threadIds: false },
      projects: {
        proj_main: {
          postPublish: {
            on: "merged",
            commands: [{ name: "after", argv: ["x"] }],
          },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  let now = Date.now();
  deps2.now = () => now;
  await publishPr(deps2, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  ghView(
    deps2,
    JSON.stringify({
      state: "MERGED",
      mergedAt: "2026-01-01",
      mergeCommit: { oid: "beef1234567890" },
    }),
  );
  sent.length = 0;
  now += 6 * 60 * 1000;
  await pumpReleases(deps2);
  // merging: команда в полёте — строка «влит» ещё не ушла
  assert.equal(store.getRelease(rel.id)!.pr_state, "merging");
  assert.equal(fake.spawned.length, 1);
  assert.equal(fake.spawned[0].spec.env.ORCH_EVENT, "pr.merged");
  assert.equal(fake.spawned[0].spec.env.ORCH_SHA, "beef1234567890");
  assert.ok(!sent.some((m) => /PR влит/.test(m)));
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(store.getRelease(rel.id)!.pr_state, "merged");
  const line = sent.find((m) => /PR влит/.test(m))!;
  assert.match(line, /PR влит PLUG-1: .*→ beef123/);
  assert.match(line, /postPublish: after: ok/);
});

test("§18.5: timing.prStaleHours — число из настройки в строке", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, db } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: {
        target: { action: "pr", branch: "main" },
        threadIds: false,
        timing: { prStaleHours: 1 },
      },
    }),
  });
  let now = Date.now();
  deps.now = () => now;
  await publishPr(deps, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  db.prepare(
    `UPDATE releases SET updated_at = ?, pr_checked_at = NULL WHERE id = ?`,
  ).run(Date.now() - 2 * 60 * 60 * 1000, rel.id);
  ghView(deps, JSON.stringify({ state: "OPEN" }));
  await pumpReleases(deps);
  assert.equal(
    sent.filter((m) => /PR висит 1 ч/.test(m)).length,
    1,
    "число из timing попало в текст",
  );
});

test("§2 п.6 r11: самоперезагрузка — скрипт без интерполяции (base64)", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-orchestrator", "src"), {
    recursive: true,
  });
  writeFileSync(join(repo, "plugins", "bb-plugin-orchestrator", "src", "x.ts"), "");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: orchestrator change"]);
  const { deps, store, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "orchestrator", rootDir: join(seed, "plugins", "bb-plugin-orchestrator") },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: {
        proj_main: {
          postPublish: { checkout: seed, branch: "main", reloadPlugins: true },
        },
      },
    }),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  await pumpReleases(deps);
  const auto = calls.find((c) => c[0] === "automation" && c[1] === "create")!;
  const script = auto[auto.indexOf("--script") + 1]!;
  assert.match(script, /base64 -d/, "значения в скрипт — base64");
  assert.ok(!script.includes("thr_coord"), "id треда не интерполирован");
  assert.ok(!script.includes("выложено"), "текст строки не интерполирован");
});

// ── PLUG-245 заход 2: регрессии ревью ────────────────────────────────

const ppCfgCmds = (seed: string | null, commands: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: {
      proj_main: {
        postPublish: {
          ...(seed ? { checkout: seed, branch: "main" } : {}),
          ...extra,
          commands,
        },
      },
    },
  });

test("§18.2 (Б1): следующая команда не ставится, пока предыдущая в полёте", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(null, [
      { name: "a", run: ["x"] },
      { name: "b", run: ["y"] },
    ]),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(fake.spawned.length, 1, "стартовала только a");
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:b`),
    undefined,
    "b не в журнале, пока a в полёте — stopOnFail не обгоняется",
  );
  // «полёт между тактами»: ещё два такта — b всё так же не стартует
  await pumpReleases(deps2);
  await pumpReleases(deps2);
  assert.equal(fake.spawned.length, 1);
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(fake.spawned.length, 2, "b стартовала после итога a");
});

test("§18.5 (Б1+Б6): stopOnFail через рестарт — прерванная считается не ok", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(null, [
      { name: "must", run: ["x"], stopOnFail: true },
      { name: "later", run: ["y"] },
      { name: "last", run: ["z"] },
    ]),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(fake.spawned.length, 1);
  // рестарт посреди must: группа мертва → interrupted, повтора нет
  const runner2 = createCommandRunner({
    store, maxConcurrent: () => 4,
    procStart: () => null, alive: () => false, killGraceMs: 1,
  });
  await runner2.recover();
  await pumpReleases({ ...deps2, commandRunner: runner2 });
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /must: прервана перезапуском/);
  assert.match(line, /later: пропущена — не прошла must/);
  assert.match(line, /last: пропущена — не прошла must/);
  assert.equal(fake.spawned.length, 1, "later/last не стартовали");
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:later`)!.status,
    "skipped",
  );
});

test("§18.5 (Б2): замок postPublish — владелец-экземпляр, снимается стопом и итогом", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  const inst1 = createInstanceState("inst-1");
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake), instanceId: "inst-1", instanceState: inst1 };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock), "замок держится, пока команда в полёте");
  const content = readFileSync(lock, "utf8");
  assert.match(content, /inst-1/, "владелец — экземпляр плагина, не голый pid");
  assert.equal(content.split("\n")[2], "", "branch не записан — restoreCopy не нужен");
  // рестарт плагина: стоп снимает файл-замок
  await releaseAllPostPublishLocks(inst1);
  assert.ok(!existsSync(lock), "stop снял замок экземпляра");
  // «мертвый» экземпляр оставил замок — новый ломает его без restoreCopy,
  // пока команда ещё в полёте (cwd по умолчанию — копия)
  writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n\n\ninst-0\n`);
  const inst2 = createInstanceState("inst-2");
  const deps3 = { ...deps2, instanceId: "inst-2", instanceState: inst2 };
  await pumpReleases(deps3);
  assert.match(
    readFileSync(lock, "utf8"),
    /inst-2/,
    "новый экземпляр перевооружил замок, сломав inst-0",
  );
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps3);
  assert.ok(!existsSync(lock), "замок снят по итогу postPublish");
});

test("§18.5 (заход 3 Б2): срок — только на ожидание: running дольше срока не прерывается", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(null, [
      { name: "a", run: ["x"] },
      { name: "b", run: ["y"] },
    ]),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  let now = Date.now();
  deps2.now = () => now;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1);
  const rel = store.releasesByStatuses(["published"])[0]!;
  // a бежит дольше postPublishWaitMinutes — итога нет, замок и журнал
  // не тронуты: её ограничивает только свой timeoutSec
  now += POSTPUBLISH_MAX_MS + 60_000;
  await pumpReleases(deps2);
  await pumpReleases(deps2);
  assert.ok(
    !sent.some((m) => /выложено/.test(m)),
    "итог не отдан, пока команда running",
  );
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "running",
    "running не тронута сроком",
  );
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:b`),
    undefined,
    "b не помечена «не дождались» — срок не действовал",
  );
  // a завершилась — счётчик ожидания обнуляется: b ставится и идёт
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(
    fake.spawned.length,
    2,
    "b стартовала — после running бюджет ожидания свежий",
  );
  fake.spawned[1].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.ok(sent.some((m) => /выложено/.test(m)), "итог отдан по окончании");
});

test("§18.5 (заход 3 Б2): срок на ожидание в очереди — истёк → «не дождались очереди команд»", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(null, [{ name: "a", run: ["x"] }]),
  });
  // слотов нет — команда висит queued (ожидание очереди)
  const runner = createCommandRunner({
    store,
    spawn: fake.spawner,
    maxConcurrent: () => 0,
    procStart: () => "1",
    alive: () => false,
    killGraceMs: 1,
  });
  const deps2 = { ...deps, commandRunner: runner };
  let now = Date.now();
  deps2.now = () => now;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "queued",
  );
  now += POSTPUBLISH_MAX_MS + 1;
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /не дождались очереди команд/);
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "skipped",
  );
});

test("§18.5 (заход 4 Б1): истёкший срок — строка включает уже сделанное (копия, завершённые команды)", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [
      { name: "a", run: ["x"] },
      { name: "b", run: ["y"] },
    ]),
  });
  let slots = 4;
  const runner = createCommandRunner({
    store,
    spawn: fake.spawner,
    maxConcurrent: () => slots,
    procStart: () => "1",
    alive: () => false,
    killGraceMs: 1,
  });
  const deps2 = { ...deps, commandRunner: runner, instanceId: "inst-1" };
  let now = Date.now();
  deps2.now = () => now;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock), "копия обновлена, замок держится — a в полёте");
  const rel = store.releasesByStatuses(["published"])[0]!;
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  // слотов больше нет — b встанет queued и не стартует
  slots = 0;
  await pumpReleases(deps2);
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:b`)!.status,
    "queued",
  );
  now += POSTPUBLISH_MAX_MS + 1;
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(
    line,
    /postPublish: копия обновлена; a: ok; не дождались очереди команд/,
    "истёкшее ожидание не теряет уже сделанное",
  );
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:b`)!.status,
    "skipped",
  );
  assert.ok(!existsSync(lock), "замок снят по истёкшему сроку");
  releaseAllPostPublishLocks();
});

test("§18.5 (заход 5): ранний выход при running — замок и итог держатся, после resolve — done и замок снят", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  const deps2 = {
    ...deps,
    commandRunner: cmdRunner(store, fake),
    instanceId: "inst-1",
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock), "замок держится, пока команда в полёте");
  const rel = store.releasesByStatuses(["published"])[0]!;
  // Настройка сломана (cfg = null), но команда running: итог не
  // отдаётся и замок держится — merge в копию под живой командой не
  // заходит (§18.5, ревью заход 4).
  deps2.loadReleaseConfig = () => parseReleaseConfig("");
  await pumpReleases(deps2);
  assert.ok(existsSync(lock), "running → замок держится");
  assert.ok(
    !sent.some((m) => /выложено/.test(m)),
    "итог не отдан, пока команда running",
  );
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "running",
  );
  // merge того же экземпляра уважает живой замок postPublish.
  await assert.rejects(
    acquireCopyLock(
      async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      seed,
      lock,
      { owner: "merge:inst-1:test" },
    ),
    /already running/,
    "merge в копию под живой командой не заходит",
  );
  // Команда завершилась — следующий такт отдаёт итог и снимает замок.
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.ok(!existsSync(lock), "замок снят после завершения команды");
  assert.ok(sent.some((m) => /выложено/.test(m)), "итог отдан");
  const release = await acquireCopyLock(
    async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    seed,
    lock,
    { owner: "other" },
  );
  release();
  releaseAllPostPublishLocks();
});

test("§18.5 (заход 5): ранний выход при queued — skipped «настройка сменилась», pump её не запускает", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  // слотов нет — команда висит queued
  let slots = 0;
  const runner = createCommandRunner({
    store,
    spawn: fake.spawner,
    maxConcurrent: () => slots,
    procStart: () => "1",
    alive: () => false,
    killGraceMs: 1,
  });
  const deps2 = { ...deps, commandRunner: runner, instanceId: "inst-1" };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock), "замок держится, пока команда ждёт слот");
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "queued",
  );
  // postPublish убрали из настройки → ранний done по `!pp`: queued
  // помечается skipped, замок снят, итог ушёл.
  deps2.loadReleaseConfig = () =>
    parseReleaseConfig(
      JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_main: {} },
      }),
    );
  await pumpReleases(deps2);
  const run = store.commandRunByKey(`pp:${rel.id}:a`)!;
  assert.equal(run.status, "skipped");
  assert.equal(run.output_tail, "настройка сменилась");
  assert.ok(!existsSync(lock), "ранний done по `!pp` снял файл-замок");
  // Слоты появились — терминальная запись не стартует.
  slots = 4;
  await pumpReleases(deps2);
  assert.equal(fake.spawned.length, 0, "pump не запустил снятую с очереди");
  const release = await acquireCopyLock(
    async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    seed,
    lock,
    { owner: "other" },
  );
  release();
  releaseAllPostPublishLocks();
});

test("§18.5 (заход 6): бросок store при running — замок и итог держатся, после resolve — итог", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  const deps2 = {
    ...deps,
    commandRunner: cmdRunner(store, fake),
    instanceId: "inst-1",
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock), "команда в полёте — замок держится");
  const rel = store.releasesByStatuses(["published"])[0]!;
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "running",
  );
  // §18.5 (ревью заход 6): store кинул внутри runPostPublish — пока
  // команда running, замок не снимается и итог не отдаётся (повтор
  // следующим тактом), ошибка — только в журнал плагина.
  const origByKey = store.commandRunByKey.bind(store);
  store.commandRunByKey = () => {
    throw new Error("store down");
  };
  try {
    await pumpReleases(deps2);
  } finally {
    store.commandRunByKey = origByKey;
  }
  assert.ok(existsSync(lock), "бросок при running — замок на месте");
  assert.ok(
    !sent.some((m) => /выложено/.test(m)),
    "итог не отдан, пока команда running",
  );
  assert.equal(
    store.commandRunByKey(`pp:${rel.id}:a`)!.status,
    "running",
  );
  // Команда завершилась — следующий такт отдаёт итог и снимает замок.
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.ok(!existsSync(lock), "замок снят после завершения команды");
  assert.ok(sent.some((m) => /выложено/.test(m)), "итог отдан");
  releaseAllPostPublishLocks();
});

test("§18.5 (заход 4): stop во время acquire — замок отпускается сразу", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  const runner = cmdRunner(store, fake);
  // isStopped: первый вызов (до acquire) — false, дальше — true:
  // stop пришёл, пока ждали acquireCopyLock.
  let isStoppedCalls = 0;
  const deps2 = {
    ...deps,
    commandRunner: { ...runner, isStopped: () => ++isStoppedCalls > 1 },
    instanceId: "inst-1",
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(!existsSync(lock), "замок, взятый после stop, отпущен сразу");
  assert.equal(
    fake.spawned.length,
    0,
    "команда не ставилась — такт ушёл в pending",
  );
  releaseAllPostPublishLocks();
});

test("§18.5 (заход 3 Б1): замок своего экземпляра занят — вторая выкладка ждёт, merge не заходит", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  const deps2 = {
    ...deps,
    commandRunner: cmdRunner(store, fake),
    instanceId: "inst-1",
  };
  let now = Date.now();
  deps2.now = () => now;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1, "команда A в полёте — замок у A");
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock));
  // merge в ту же копию не заходит, пока команда A идёт
  await assert.rejects(
    acquireCopyLock(
      async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      seed,
      lock,
      { owner: "merge:inst-1:test" },
    ),
    /already running/,
  );
  // вторая выкладка того же экземпляра в ту же цель (п.0 её уже не
  // держит — A published): её postPublish ждёт замок, не крадёт
  const root = execFileSync("realpath", [repo], {
    encoding: "utf8",
  }).trim();
  const relB = store.insertRelease({
    taskKey: "PLUG-2",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "push",
    targetBranch: "main",
    settingsProjectId: "proj_main",
    repoRoot: root,
  });
  store.updateRelease(relB.id, {
    status: "published",
    publishedSha: gitR(repo, ["rev-parse", "HEAD"]),
  });
  await pumpReleases(deps2);
  assert.equal(
    fake.spawned.length,
    1,
    "команда B не встала — замок своего экземпляра занят",
  );
  assert.equal(
    store.commandRunByKey(`pp:${relB.id}:a`),
    undefined,
    "B не дошла до постановки команд (под работающей A)",
  );
  assert.match(
    readFileSync(lock, "utf8"),
    /inst-1/,
    "замок A на месте",
  );
  // ждёт дольше срока ожидания → итог «не дождались замка копии»
  now += POSTPUBLISH_MAX_MS + 1;
  await pumpReleases(deps2);
  const line = sent.find((m) => /PLUG-2/.test(m))!;
  assert.match(line, /не дождались замка копии/);
  releaseAllPostPublishLocks();
});

test("§18.5 (заход 3): флаг «остановлен» — идущий такт не берёт замок заново", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }]),
  });
  const runner = cmdRunner(store, fake);
  const inst1 = createInstanceState("inst-1");
  const deps2 = { ...deps, commandRunner: runner, instanceId: "inst-1", instanceState: inst1 };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  const lock = join(seed, ".git", "orchestrator-merge.lock");
  assert.ok(existsSync(lock));
  // стоп плагина: записи interrupted, замки сняты
  await runner.stopAll();
  await releaseAllPostPublishLocks(inst1);
  assert.ok(!existsSync(lock));
  // «идущий такт»: запись ещё published без строки — повторный прогон
  // не перевооружает замок и не запускает queued
  await pumpReleases(deps2);
  await pumpReleases(deps2);
  assert.ok(!existsSync(lock), "остановленный запускатель — замков нет");
  assert.equal(fake.spawned.length, 1, "новых запусков нет");
});

test("§18.2 (заход 3): пропуск по when — не сбой, stopOnFail-цепочку не останавливает", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(null, [
      { name: "docs", run: ["x"], when: ["docs/**"], stopOnFail: true },
      { name: "next", run: ["y"] },
    ]),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(
    fake.spawned.length,
    1,
    "next стартовала — when-пропуск docs не остановил цепочку",
  );
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /docs: пропущена — нет изменений по when/);
  assert.match(line, /next: ok/);
});

test("§18.2 (Б4): поле run, cwd по умолчанию — checkout, относительный cwd — от репозитория", async () => {
  const { repo, seed } = makeRepo();
  const fake = cmdFake();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfgCmds(seed, [
      { name: "a", run: ["echo", "a"] },
      { name: "b", run: ["echo", "b"], cwd: "sub/dir" },
    ]),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1);
  assert.equal(
    fake.spawned[0].spec.cwd,
    seed,
    "cwd без значения — checkout, а не каталог репозитория",
  );
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(fake.spawned.length, 2);
  assert.equal(
    fake.spawned[1].spec.cwd,
    join(repo, "sub/dir"),
    "относительный cwd — от каталога репозитория",
  );
  releaseAllPostPublishLocks();
});

test("§2 п.6 r11 (Б6): плагин в корне репозитория и в packages/x — перезагрузка по rootDir", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "packages", "x"), { recursive: true });
  writeFileSync(join(repo, "packages", "x", "x.txt"), "1\n");
  writeFileSync(join(repo, "rootfile.txt"), "r\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: root+pkg plugin files"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "rootplug", rootDir: seed },
      { id: "pkgx", rootDir: join(seed, "packages", "x") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload rootplug"),
    "rootDir = корень копии — любой diff триггерит",
  );
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload pkgx"),
    "packages/x тоже перезагружен",
  );
  assert.match(sent.find((m) => /выложено/.test(m))!, /перезагружено: rootplug, pkgx|перезагружено: pkgx, rootplug/);
});

test("§2 п.6 r11 (Б6): pnpm-lock.yaml в КОРНЕ копии — «изменены зависимости»", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore: plugin + root lockfile"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    !calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "корневой lockfile — перезагрузки нет",
  );
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /пропущено: fakeplug: изменены зависимости/,
  );
});

test("§2 п.6 r11 (Б6): вложенный package.json (фикстура) зависимостями не считается", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug", "fixtures"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "fixtures", "package.json"), "{}\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore: fixture manifest"]);
  const { deps, store, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "фикстурный манифест — перезагрузка идёт",
  );
});

test("§2 п.6 r11 (Б6): installsDeps ok — перезагрузка при изменённом манифесте", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "package.json"), "{\"name\":\"x\"}\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore: manifest"]);
  const fake = cmdFake();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfgCmds(seed, [
      { name: "install", run: ["npm", "i"], installsDeps: true },
    ], { reloadPlugins: true }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1);
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "installsDeps ok — перезагрузка идёт",
  );
  assert.match(sent.find((m) => /выложено/.test(m))!, /перезагружено: fakeplug/);
});

test("§2 п.6 r11 (Б6): реестр не прочитан — пропускаются ВСЕ плагины, не только провайдеры", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: plugin"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    providerListFail: true,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.ok(
    !calls.some((c) => c[0] === "plugin" && c[1] === "reload"),
    "реестр не прочитан — ни один плагин не перезагружен",
  );
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /пропущено: fakeplug: реестр провайдеров не прочитан — перезагрузи вручную/,
  );
});

test("§2 п.6 r11 (r34.72 / §48.3): самоперезагрузка при running-команде — отложена и ждёт", async () => {
  const { repo, seed } = makeRepo();
  mkdirSync(join(repo, "plugins", "bb-plugin-orchestrator"), { recursive: true });
  writeFileSync(join(repo, "plugins", "bb-plugin-orchestrator", "x.ts"), "x\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: orchestrator change"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "orchestrator", rootDir: join(seed, "plugins", "bb-plugin-orchestrator") },
    ],
    releaseText: ppCfg(seed),
  });
  // в журнале — running команда ДРУГОЙ выкладки: самоперезагрузка ждёт (§48.3)
  const r = store.enqueueCommandRun({
    source: "postPublish",
    runKey: "pp:other:x",
    groupKey: "pp:other",
    name: "x",
    argv: ["sleep", "1"],
    cwd: "/tmp",
  }, 1);
  store.claimCommandRun(r.id, 2);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  await pumpReleases(deps);
  assert.ok(
    !calls.some((c) => c[0] === "automation" && c[1] === "create"),
    "автоматизация не ставилась — команды ещё идут",
  );
  assert.match(
    sent.find((m) => /выложено/.test(m))!,
    /orchestrator перезагрузится сам, когда закончатся: x/,
  );
});

test("§2 п.6 r11 (Б6): merged + рестарт между строкой и merged — одна строка «PR влит»", async () => {
  const { repo } = makeRepo();
  const fake = cmdFake();
  const { deps, store, sent, db } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" }, threadIds: false },
      projects: {
        proj_main: {
          postPublish: { on: "merged", commands: [{ name: "after", run: ["x"] }] },
        },
      },
    }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  let now = Date.now();
  deps2.now = () => now;
  await publishPr(deps2, store);
  const rel = store.releasesByStatuses(["published"])[0]!;
  ghView(deps2, JSON.stringify({
    state: "MERGED", mergedAt: "2026-01-01",
    mergeCommit: { oid: "beef1234567890" },
  }));
  now += 6 * 60 * 1000;
  await pumpReleases(deps2);
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  assert.equal(store.getRelease(rel.id)!.pr_state, "merged");
  const first = sent.filter((m) => /PR влит/.test(m));
  assert.equal(first.length, 1);
  // Реальное окно краха: строка и метка finish записаны одной
  // транзакцией, переход в merged не случился. Досмотр шлёт текст и
  // стирает notice_text — такт не должен пересобрать итог и слать дубль.
  const stored = first[0].replace("[orchestrator] ", "");
  db.prepare(
    "UPDATE releases SET pr_state = 'merging', notice_text = ?, " +
      "notice_kind = 'pr', notified_at = NULL WHERE id = ?",
  ).run(stored, rel.id);
  store.metaSet(
    `release-pp:${rel.id}`,
    JSON.stringify({ finish: stored }),
  );
  sent.length = 0;
  await pumpReleases(deps2);
  await pumpReleases(deps2);
  assert.equal(store.getRelease(rel.id)!.pr_state, "merged");
  const resent = sent.filter((m) => /PR влит/.test(m));
  assert.equal(
    resent.length,
    1,
    "строка «PR влит» доставлена ровно один раз, без пересборки итога",
  );
  assert.equal(resent[0], first[0], "ушёл сохранённый текст, не новый");
  assert.ok(
    store.commandRunByKey(`pp:${rel.id}:after`)!.status === "ok" &&
      fake.spawned.length === 1,
    "postPublish не перезапускался",
  );
});

test("§2 п.6 r11 (мелочь): сбой fetch в позднем такте не отменяет сделанный ff", async () => {
  const { repo, seed } = makeRepo();
  // Файл плагина — в публикуемом коммите: ff копии его принесёт.
  mkdirSync(join(repo, "plugins", "fakeplug"), { recursive: true });
  writeFileSync(join(repo, "plugins", "fakeplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: plugin file"]);
  const fake = cmdFake();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "fakeplug", rootDir: join(seed, "plugins", "fakeplug") },
    ],
    releaseText: ppCfgCmds(seed, [{ name: "a", run: ["x"] }], { reloadPlugins: true }),
  });
  const deps2 = { ...deps, commandRunner: cmdRunner(store, fake) };
  // первый такт делает ff; команда уходит в полёт
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps2);
  await auditDone(deps2, store);
  assert.equal(fake.spawned.length, 1);
  // ломаем fetch копии — мемоизированный итог не пересчитывается
  const origRun = deps2.cmd.run;
  deps2.cmd = {
    run: async (file, args, o) => {
      if (file === "git" && args.includes("fetch")) {
        return { exitCode: 1, stdout: "", stderr: "fetch boom" };
      }
      return origRun(file, args, o);
    },
  };
  fake.spawned[0].resolve({ code: 0, signal: null, output: "" });
  await new Promise((r) => setImmediate(r));
  await pumpReleases(deps2);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(line, /копия обновлена/, "поздний сбой fetch не отменил ff");
  assert.ok(
    calls.some((c) => c.join(" ") === "plugin reload fakeplug"),
    "перезагрузка состоялась по мемоизированному итогу",
  );
});

// ── §18.6 (PLUG-249): leaks.trailers / commitIdentity defaults ─────────

test("§18.6: leaks.trailers — warn default, per-key merge, explicit block", () => {
  const c = parseReleaseConfig(
    JSON.stringify({
      defaults: {
        leaks: { machine: "block", trailers: "block", allow: ["docs/"] },
      },
      projects: { p1: { leaks: { bbIds: "warn" } } },
    }),
  ).config!;
  // per-key merge — the project's bbIds wins, every other key inherits
  const r = resolveProject(c, "p1");
  assert.equal(r.leaks.bbIds, "warn");
  assert.equal(r.leaks.machine, "block");
  assert.equal(r.leaks.trailers, "block");
  assert.deepEqual(r.leaks.allow, ["docs/"]);
  // no `trailers` anywhere → "warn" for a new installation — the
  // public/private strictness does NOT apply to trailers
  const c2 = parseReleaseConfig(
    JSON.stringify({ defaults: { public: true }, projects: { p: {} } }),
  ).config!;
  const r2 = resolveProject(c2, "p");
  assert.equal(r2.leaks.machine, "block");
  assert.equal(r2.leaks.trailers, "warn");
  // an invalid value is a config error with a path
  const bad = parseReleaseConfig(
    JSON.stringify({ defaults: { leaks: { trailers: "x" } } }),
  );
  assert.ok(
    bad.errors.some((e) => e.path === "defaults.leaks.trailers"),
    JSON.stringify(bad.errors),
  );
});

test("§18.6: commitIdentityMissing — no inheritable identity → missing", () => {
  const none = parseReleaseConfig(
    JSON.stringify({
      defaults: {},
      projects: { p: { commitIdentity: "A <a@x.io>" } },
    }),
  ).config!;
  // a project with its own identity covers only itself — the defaults
  // context (any unlisted project) still lacks one
  assert.equal(commitIdentityMissing(none), true);
  const top = parseReleaseConfig(
    JSON.stringify({ commitIdentity: "A <a@x.io>" }),
  ).config!;
  assert.equal(commitIdentityMissing(top), false);
  const inDefaults = parseReleaseConfig(
    JSON.stringify({ defaults: { commitIdentity: "A <a@x.io>" } }),
  ).config!;
  assert.equal(commitIdentityMissing(inDefaults), false);
});

test("§18.6: scan — missing commitIdentity warns; trailers follow leaks.trailers", async () => {
  const commit = {
    sha: "b".repeat(40),
    authorName: "Someone",
    authorEmail: "s@x.io",
    committerName: "Someone",
    committerEmail: "s@x.io",
    body: "feat: x\n\nCo-Authored-By: bot <b@x>",
  };
  const base = {
    repoPath: "/r",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    commits: [commit],
    added: [],
    leaks: {
      machine: "block" as const,
      bbIds: "warn" as const,
      trailers: "block" as const,
      allow: [],
    },
  };
  // no commitIdentity → the signature finding WARNS, never blocks
  const noId = await machineScan(GL_EMPTY, base);
  assert.equal(
    noId.find((f) => f.rule === "commit-identity")!.severity,
    "warn",
  );
  // trailers: "block" → the foreign-bot trailer finding blocks
  assert.equal(
    noId.find((f) => f.rule === "foreign-bot-trailer")!.severity,
    "block",
  );
  // trailers: "warn" → the same finding warns
  const trWarn = await machineScan(GL_EMPTY, {
    ...base,
    leaks: { ...base.leaks, trailers: "warn" as const },
  });
  assert.equal(
    trWarn.find((f) => f.rule === "foreign-bot-trailer")!.severity,
    "warn",
  );
  // allowedTrailers still exempts, whatever the strictness
  const exempt = await machineScan(GL_EMPTY, {
    ...base,
    allowedTrailers: ["Co-Authored-By"],
  });
  assert.ok(!exempt.some((f) => f.rule === "foreign-bot-trailer"));
  // configured identity + mismatching signature → blocks
  const withId = await machineScan(GL_EMPTY, {
    ...base,
    identity: { state: "resolved" as const, name: "Agent", email: "agent@x.io" },
  });
  assert.equal(
    withId.find((f) => f.rule === "commit-identity")!.severity,
    "block",
  );
  // matching signature → no identity finding at all
  const okScan = await machineScan(GL_EMPTY, {
    ...base,
    commits: [
      {
        ...commit,
        authorName: "Agent",
        authorEmail: "agent@x.io",
        committerName: "Agent",
        committerEmail: "agent@x.io",
        body: "feat: x",
      },
    ],
    identity: { state: "resolved" as const, name: "Agent", email: "agent@x.io" },
  });
  assert.ok(!okScan.some((f) => f.rule === "commit-identity"));
  // §18.6 (ревью Б2): "repo" без user.name/user.email в конфиге
  // репозитория — ОТКАЗ с текстом про репо, не warn
  const repoUnset = await machineScan(GL_EMPTY, {
    ...base,
    identity: { state: "repo-unset" },
  });
  const repoFinding = repoUnset.find((f) => f.rule === "commit-identity")!;
  assert.equal(repoFinding.severity, "block");
  assert.match(repoFinding.problem, /user\.name\/user\.email/);
  // an unparseable literal blocks too
  const invalid = await machineScan(GL_EMPTY, {
    ...base,
    identity: { state: "invalid" },
  });
  assert.equal(
    invalid.find((f) => f.rule === "commit-identity")!.severity,
    "block",
  );
  // the post-check's no-config fallback keeps the pre-§18.6 strict
  // default: the signature check BLOCKS
  const strict = await machineScan(GL_EMPTY, {
    ...base,
    identity: { state: "strict" },
  });
  const strictFinding = strict.find(
    (f) => f.rule === "commit-identity",
  )!;
  assert.equal(strictFinding.severity, "block");
  assert.match(strictFinding.problem, /commitIdentity не задан/);
});

test("§18.6: resolveCommitIdentity — unset/literal/repo/repo-unset/invalid", async () => {
  const deps = {
    cmd: {
      run: async (_f: string, args: string[]) => {
        const key = args[args.length - 1];
        if (key === "user.name")
          return { exitCode: 0, stdout: "Repo Agent\n", stderr: "" };
        if (key === "user.email")
          return { exitCode: 0, stdout: "repo@x.io\n", stderr: "" };
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    },
  } as unknown as ReleaseDeps;
  // nothing configured → unset (the scan warns, status reports)
  assert.deepEqual(await resolveCommitIdentity(deps, "/r", undefined), {
    state: "unset",
  });
  // a literal identity resolves directly
  assert.deepEqual(
    await resolveCommitIdentity(deps, "/r", "A <a@x.io>"),
    { state: "resolved", name: "A", email: "a@x.io" },
  );
  // an unparseable literal → invalid (the scan blocks)
  assert.deepEqual(await resolveCommitIdentity(deps, "/r", "no-email"), {
    state: "invalid",
  });
  // "repo" with user.* in the repo config → resolved from git
  assert.deepEqual(await resolveCommitIdentity(deps, "/r", "repo"), {
    state: "resolved",
    name: "Repo Agent",
    email: "repo@x.io",
  });
  // "repo" without user.* in the repo config → repo-unset (blocks)
  const noCfg = {
    cmd: {
      run: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
    },
  } as unknown as ReleaseDeps;
  assert.deepEqual(await resolveCommitIdentity(noCfg, "/r", "repo"), {
    state: "repo-unset",
  });
});

// ── §22.3 (r33.1): понятные причины postPublish по порядку проверок ────

const ppLine = (sent: string[]) => sent.find((m) => /выложено/.test(m))!;
const noReload = (calls: string[][]) =>
  !calls.some((c) => c[0] === "plugin" && c[1] === "reload");

test("§22.3: отделённый HEAD — причина «отдельном коммите», без перезагрузки", async () => {
  const { repo, seed } = makeRepo();
  gitR(seed, ["checkout", "--detach", "HEAD"]);
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /копия на отдельном коммите — новая версия не загружена; переключи копию на main/,
  );
  assert.ok(noReload(calls));
});

test("§22.3: правки в отслеживаемых — причина «незакоммиченные правки»", async () => {
  const { repo, seed } = makeRepo();
  writeFileSync(join(seed, "base.txt"), "dirty\n"); // отслеживаемый, не коммитим
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /в копии незакоммиченные правки \(1 файлов\) — новая версия не загружена/,
  );
  assert.ok(noReload(calls));
});

test("§22.3: неотслеживаемый файл из входящего диффа — блокирует", async () => {
  const { repo, seed } = makeRepo();
  // входящий дифф: f.txt (первый коммит repo) — создаём его в копии
  // без индекса: ff его перезаписал бы.
  writeFileSync(join(seed, "f.txt"), "untracked\n");
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /в копии незакоммиченные правки \(1 файлов\) — новая версия не загружена/,
  );
  assert.ok(noReload(calls));
});

test("§22.3: чужой неотслеживаемый файл — не мешает, копия обновлена", async () => {
  const { repo, seed } = makeRepo();
  writeFileSync(join(seed, "scratch.txt"), "mine\n"); // не во входящем диффе
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(ppLine(sent), /postPublish: копия обновлена/);
});

test("§22.3: fetch упал — «не удалось», сырое — только в журнал", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  const warned: string[] = [];
  deps.log = { warn: (m: string) => warned.push(m) };
  const realRun = deps.cmd.run.bind(deps.cmd);
  deps.cmd = {
    run: async (file: string, args: string[], o?: never) =>
      file === "git" && args[1] === seed && args.includes("fetch")
        ? { exitCode: 128, stdout: "", stderr: "fetch exploded x9" }
        : realRun(file, args, o),
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const line = ppLine(sent);
  assert.match(
    line,
    /копию обновить не удалось — новая версия не загружена; подробности в журнале плагина/,
  );
  assert.ok(!/fetch exploded/.test(line), "сырой stderr не в строке");
  assert.ok(
    warned.some((m) => /fetch exploded/.test(m)),
    "сырой stderr в журнале",
  );
  assert.ok(noReload(calls));
});

test("§22.3: ff упал после проверок — «не удалось», сырое в журнал", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  const warned: string[] = [];
  deps.log = { warn: (m: string) => warned.push(m) };
  const realRun = deps.cmd.run.bind(deps.cmd);
  deps.cmd = {
    run: async (file: string, args: string[], o?: never) =>
      file === "git" && args[1] === seed && args.includes("merge")
        ? { exitCode: 128, stdout: "", stderr: "merge exploded q7" }
        : realRun(file, args, o),
  };
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  const line = ppLine(sent);
  assert.match(line, /копию обновить не удалось — новая версия не загружена/);
  assert.ok(!/merge exploded/.test(line));
  assert.ok(warned.some((m) => /merge exploded/.test(m)));
  assert.ok(noReload(calls));
});

// ── PLUG-525 (§22.3 шаг (2.5), r34.51): артефакты сборки в обычной копии ─

function makePlug525Repo(): { repo: string; remote: string; seed: string } {
  const base = makeTempDir("rel-plug525-");
  const remote = join(base, "remote.git");
  const seed = join(base, "seed");
  const repo = join(base, "wt");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", seed]);
  gitR(seed, ["config", "user.name", "Agent"]);
  gitR(seed, ["config", "user.email", "agent@x.io"]);
  gitR(seed, ["checkout", "-b", "main"]);
  mkdirSync(join(seed, "plugins", "plug-a", "src"), { recursive: true });
  mkdirSync(join(seed, "plugins", "plug-a", "dist"), { recursive: true });
  mkdirSync(join(seed, "plugins", "plug-b", "src"), { recursive: true });
  mkdirSync(join(seed, "plugins", "plug-b", "dist"), { recursive: true });
  writeFileSync(
    join(seed, "plugins", "plug-a", "plugin.json"),
    JSON.stringify({ id: "plug-a", app: "./dist/app.js" }) + "\n",
  );
  writeFileSync(join(seed, "plugins", "plug-a", "src", "app.tsx"), "export const a = 1;\n");
  writeFileSync(join(seed, "plugins", "plug-a", "dist", "app.js"), "/* plug-a v1 */\n");
  writeFileSync(
    join(seed, "plugins", "plug-a", "dist", "app.meta.json"),
    '{"builtWith":{"bbVersion":"1.0.0"}}\n',
  );
  writeFileSync(
    join(seed, "plugins", "plug-b", "plugin.json"),
    JSON.stringify({ id: "plug-b" }) + "\n",
  );
  writeFileSync(join(seed, "plugins", "plug-b", "src", "index.ts"), "export const b = 1;\n");
  writeFileSync(join(seed, "plugins", "plug-b", "dist", "server.js"), "/* plug-b v1 */\n");
  writeFileSync(
    join(seed, "plugins", "plug-b", "dist", "app.meta.json"),
    '{"builtWith":{"bbVersion":"1.0.0"}}\n',
  );
  writeFileSync(
    join(seed, "plugins", "plug-b", "dist", "build-info.json"),
    '{"sha":"v1"}\n',
  );
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "chore: base plugins"]);
  gitR(seed, ["remote", "add", "origin", remote]);
  gitR(seed, ["push", "origin", "main"]);
  execFileSync("git", ["clone", "-q", "-b", "main", remote, repo]);
  gitR(repo, ["config", "user.name", "Agent"]);
  gitR(repo, ["config", "user.email", "agent@x.io"]);
  gitR(repo, ["checkout", "-b", "feat-x"]);
  return { repo, remote, seed };
}

test("PLUG-525: isBuildArtifactPath распознаёт dist/ и build-info.json, не трогает исходники", () => {
  assert.equal(isBuildArtifactPath("plugins/plug-a/dist/app.js"), true);
  assert.equal(isBuildArtifactPath("plugins/plug-a/dist/app.meta.json"), true);
  assert.equal(isBuildArtifactPath("plugins/plug-b/dist/build-info.json"), true);
  assert.equal(isBuildArtifactPath("plugins/plug-b/build-info.json"), true);
  assert.equal(isBuildArtifactPath("dist/index.js"), true);
  assert.equal(isBuildArtifactPath("build-info.json"), true);
  assert.equal(isBuildArtifactPath("plugins/plug-a/src/app.tsx"), false);
  assert.equal(isBuildArtifactPath("plugins/plug-a/src/distribution.ts"), false);
  assert.equal(isBuildArtifactPath("plugins/plug-a/dist-backup/app.js"), false);
  assert.equal(isBuildArtifactPath("plugins/plug-a/my-build-info.json"), false);
  assert.equal(isBuildArtifactPath(""), false);
});

test("PLUG-525 (M1): непересекающиеся артефакты соседнего плагина в обычной копии — ff проходит, локальный app.js сохранён", async () => {
  const { repo, seed } = makePlug525Repo();
  // Релиз меняет только plug-b (src + dist/server.js).
  writeFileSync(join(repo, "plugins", "plug-b", "src", "index.ts"), "export const b = 2;\n");
  writeFileSync(join(repo, "plugins", "plug-b", "dist", "server.js"), "/* plug-b v2 */\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat(plug-b): v2"]);
  const expectedHead = gitR(repo, ["rev-parse", "HEAD"]);

  // В обычной копии без .bb-live-checkout хост пересобрал соседний plug-a (статус ` M ` на первой строке stdout).
  const localAppJs = "/* host-rebuilt plug-a sdk2 */\n";
  const localAppMeta = '{"builtWith":{"bbVersion":"1.1.0","sdkVersion":"2.0.0"}}\n';
  writeFileSync(join(seed, "plugins", "plug-a", "dist", "app.js"), localAppJs);
  writeFileSync(join(seed, "plugins", "plug-a", "dist", "app.meta.json"), localAppMeta);
  const preStatus = execFileSync("git", ["-C", seed, "status", "--porcelain", "-uno"], {
    encoding: "utf8",
  });
  assert.ok(
    preStatus.startsWith(" M plugins/plug-a/dist/app.js\n"),
    `первая строка должна начинаться с ведущего пробела ' M ': ${JSON.stringify(preStatus)}`,
  );

  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "plug-a", rootDir: join(seed, "plugins", "plug-a") },
      { id: "plug-b", rootDir: join(seed, "plugins", "plug-b") },
    ],
    releaseText: ppCfg(seed),
  });
  const infos: string[] = [];
  deps.log = { info: (m: string) => infos.push(m), warn: (m: string) => infos.push(m) };
  let restoreCalled = false;
  const realRun = deps.cmd.run.bind(deps.cmd);
  deps.cmd = {
    run: async (file: string, args: string[], o?: never) => {
      if (file === "git" && args[1] === seed && args.includes("restore")) {
        restoreCalled = true;
      }
      return realRun(file, args, o);
    },
  };

  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);

  const line = ppLine(sent);
  assert.ok(!/незакоммиченные правки/.test(line), `неожиданный copyDirty: ${line}`);
  assert.match(line, /postPublish: копия обновлена/);
  assert.match(line, /перезагружено: plug-b/);
  assert.ok(
    calls.some((c) => c[0] === "plugin" && c[1] === "reload" && c[2] === "plug-b"),
    "перезагрузка plug-b должна быть вызвана",
  );
  assert.equal(gitR(seed, ["rev-parse", "HEAD"]), expectedHead);
  assert.equal(readFileSync(join(seed, "plugins", "plug-a", "dist", "app.js"), "utf8"), localAppJs);
  assert.equal(
    readFileSync(join(seed, "plugins", "plug-a", "dist", "app.meta.json"), "utf8"),
    localAppMeta,
  );
  const postStatus = execFileSync("git", ["-C", seed, "status", "--porcelain", "-uno"], {
    encoding: "utf8",
  });
  assert.match(postStatus, /^ M plugins\/plug-a\/dist\/app\.js$/m);
  assert.match(postStatus, /^ M plugins\/plug-a\/dist\/app\.meta\.json$/m);
  assert.equal(restoreCalled, false, "git restore не должен вызываться без пересечения");
  assert.ok(
    !infos.some((m) => m.includes("сброс артефактов сборки")),
    `лишняя строка сброса в журнале: ${infos.join(" | ")}`,
  );
});

test("PLUG-525 (M2): пересекающийся артефакт сбрасывается к релизу, непересекающийся build-info.json остаётся на диске", async () => {
  const { repo, seed } = makePlug525Repo();
  const releaseMeta = '{"builtWith":{"bbVersion":"1.2.0-release"}}\n';
  writeFileSync(join(repo, "plugins", "plug-b", "dist", "app.meta.json"), releaseMeta);
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore(plug-b): release meta"]);
  const expectedHead = gitR(repo, ["rev-parse", "HEAD"]);

  // В обычной копии локально изменены и пересекающийся app.meta.json, и непересекающийся build-info.json.
  const localBuildInfo = '{"sha":"local-host-build"}\n';
  writeFileSync(
    join(seed, "plugins", "plug-b", "dist", "app.meta.json"),
    '{"builtWith":{"bbVersion":"1.1.0-local"}}\n',
  );
  writeFileSync(join(seed, "plugins", "plug-b", "dist", "build-info.json"), localBuildInfo);

  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [{ id: "plug-b", rootDir: join(seed, "plugins", "plug-b") }],
    releaseText: ppCfg(seed),
  });
  const infos: string[] = [];
  deps.log = { info: (m: string) => infos.push(m), warn: (m: string) => infos.push(m) };

  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);

  const line = ppLine(sent);
  assert.ok(!/незакоммиченные правки/.test(line), `неожиданный copyDirty: ${line}`);
  assert.match(line, /postPublish: копия обновлена/);
  assert.equal(gitR(seed, ["rev-parse", "HEAD"]), expectedHead);
  assert.ok(
    infos.some(
      (m) =>
        m.includes("сброс артефактов сборки (1):") &&
        m.includes("plugins/plug-b/dist/app.meta.json") &&
        !m.includes("build-info.json"),
    ),
    `ожидали лог сброса ровно 1 пересекающегося артефакта: ${infos.join(" | ")}`,
  );
  assert.equal(
    readFileSync(join(seed, "plugins", "plug-b", "dist", "app.meta.json"), "utf8"),
    releaseMeta,
  );
  assert.equal(
    readFileSync(join(seed, "plugins", "plug-b", "dist", "build-info.json"), "utf8"),
    localBuildInfo,
  );
  const postStatus = execFileSync("git", ["-C", seed, "status", "--porcelain", "-uno"], {
    encoding: "utf8",
  });
  assert.equal(postStatus, " M plugins/plug-b/dist/build-info.json\n");
});

test("PLUG-525 (M3): fail-closed на исходнике, индексированном и удалённом dist/, смешанном случае и сбое git diff", async () => {
  const runDirtyCase = async (
    mutateSeed: (seed: string) => void,
    opts?: { failIncomingDiff?: boolean },
  ) => {
    const { repo, seed } = makePlug525Repo();
    writeFileSync(join(repo, "plugins", "plug-b", "src", "index.ts"), "export const b = 2;\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-m", "feat(plug-b): v2"]);
    const beforeHead = gitR(seed, ["rev-parse", "HEAD"]);
    mutateSeed(seed);
    const { deps, store, sent, calls } = makeDeps(repo, {
      auditVerdict: APPROVE,
      pluginList: () => [{ id: "plug-b", rootDir: join(seed, "plugins", "plug-b") }],
      releaseText: ppCfg(seed),
    });
    if (opts?.failIncomingDiff) {
      const realRun = deps.cmd.run.bind(deps.cmd);
      deps.cmd = {
        run: async (file: string, args: string[], o?: never) =>
          file === "git" &&
          args[1] === seed &&
          args[2] === "diff" &&
          args[3] === "--name-only" &&
          args[4]?.startsWith("HEAD..origin/")
            ? { exitCode: 128, stdout: "", stderr: "fatal: diff failed" }
            : realRun(file, args, o),
      };
    }
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    await auditDone(deps, store);
    assert.match(
      ppLine(sent),
      /в копии незакоммиченные правки \(1 файлов\) — новая версия не загружена/,
    );
    assert.equal(gitR(seed, ["rev-parse", "HEAD"]), beforeHead, "HEAD копии не должен сдвигаться");
    assert.ok(noReload(calls), "перезагрузок быть не должно");
  };

  // (а) изменён исходник plugins/plug-a/src/app.tsx вне релиза
  await runDirtyCase((seed) => {
    writeFileSync(join(seed, "plugins", "plug-a", "src", "app.tsx"), "export const a = 99;\n");
  });

  // (б) git add изменённого plugins/plug-a/dist/app.js вне релиза (статус `M `)
  await runDirtyCase((seed) => {
    writeFileSync(join(seed, "plugins", "plug-a", "dist", "app.js"), "/* staged */\n");
    gitR(seed, ["add", "plugins/plug-a/dist/app.js"]);
  });

  // (в) удалён без индекса plugins/plug-a/dist/app.meta.json вне релиза (статус ` D`)
  await runDirtyCase((seed) => {
    rmSync(join(seed, "plugins", "plug-a", "dist", "app.meta.json"));
  });

  // (г) исходник + неиндексированный dist/app.js → отказ с числом 1 (артефакт не входит в подсчёт)
  await runDirtyCase((seed) => {
    writeFileSync(join(seed, "plugins", "plug-a", "src", "app.tsx"), "export const a = 99;\n");
    writeFileSync(join(seed, "plugins", "plug-a", "dist", "app.js"), "/* host-rebuilt */\n");
  });

  // (д) сбой `git diff --name-only HEAD..origin/<target>` → fail-closed, артефакт в dist/ блокирует ff
  await runDirtyCase(
    (seed) => {
      writeFileSync(join(seed, "plugins", "plug-a", "dist", "app.js"), "/* host-rebuilt */\n");
    },
    { failIncomingDiff: true },
  );
});

// ── §22.4 (r33.1): хвост «обнови страницу BB» для плагинов с app ──────

const withPluginChange = (repo: string, id: string, manifest?: string) => {
  mkdirSync(join(repo, "plugins", id), { recursive: true });
  writeFileSync(join(repo, "plugins", id, "x.txt"), "1\n");
  if (manifest !== undefined) {
    writeFileSync(join(repo, "plugins", id, "plugin.json"), manifest);
    if (/"app"/.test(manifest)) {
      writeFileSync(join(repo, "plugins", id, "app.tsx"), "x\n");
    }
  }
  gitR(repo, ["add", "."]);
};

test("§22.4: один плагин с app — хвост «обнови страницу BB»", async () => {
  const { repo, seed } = makeRepo();
  withPluginChange(repo, "appplug", JSON.stringify({ app: "./app.tsx" }));
  gitR(repo, ["commit", "-m", "feat: app plug"]);
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "appplug", rootDir: join(seed, "plugins", "appplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /обнови страницу BB, чтобы увидеть новую версию: appplug$/,
  );
});

test("§22.4 / §26.6: плагин с app + --kb — строка KB предшествует хвосту «обнови страницу BB»", async () => {
  const { repo, seed } = makeRepo();
  withPluginChange(repo, "appplug", JSON.stringify({ app: "./app.tsx" }));
  gitR(repo, ["commit", "-m", "feat: app plug with kb"]);
  const kbDir = makeTempDir("kb-repo-");
  gitR(kbDir, ["init", "-q"]);
  gitR(kbDir, ["config", "user.name", "Agent"]);
  gitR(kbDir, ["config", "user.email", "agent@test.local"]);
  writeFileSync(join(kbDir, "README.md"), "# KB\n");
  gitR(kbDir, ["add", "."]);
  gitR(kbDir, ["commit", "-m", "init kb"]);

  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "appplug", rootDir: join(seed, "plugins", "appplug") },
    ],
    releaseText: ppCfg(seed),
  });
  (deps as unknown as ReleaseDeps).kbConfig = () => ({
    enabled: true,
    path: kbDir,
    autoSync: false,
    requireCleanOnRelease: false,
  });

  await runRelease({ taskKey: "PLUG-1", caller: COORD, kb: "Release with app" }, deps);
  await auditDone(deps, store);
  const line = ppLine(sent);
  assert.match(
    line,
    /обнови страницу BB, чтобы увидеть новую версию: appplug$/,
  );
  assert.match(line, /KB: записан локально/);
  const kbIdx = line.indexOf("KB: записан");
  const reloadIdx = line.indexOf("обнови страницу BB");
  assert.ok(kbIdx < reloadIdx, "KB status bit must precede reloadPage tail");
});

test("§22.4: серверный плагин без app — хвоста нет", async () => {
  const { repo, seed } = makeRepo();
  withPluginChange(repo, "srvplug", JSON.stringify({ name: "srvplug" }));
  gitR(repo, ["commit", "-m", "feat: server plug"]);
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "srvplug", rootDir: join(seed, "plugins", "srvplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(ppLine(sent), /перезагружено: srvplug/);
  assert.ok(!/обнови страницу BB/.test(ppLine(sent)));
});

test("§22.4: несколько плагинов с app — все в хвосте", async () => {
  const { repo, seed } = makeRepo();
  for (const id of ["ui1", "ui2"]) {
    withPluginChange(repo, id, JSON.stringify({ app: "./app.tsx" }));
  }
  gitR(repo, ["commit", "-m", "feat: two ui plugs"]);
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "ui1", rootDir: join(seed, "plugins", "ui1") },
      { id: "ui2", rootDir: join(seed, "plugins", "ui2") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /обнови страницу BB, чтобы увидеть новую версию: ui1, ui2$/,
  );
});

test("§22.3 (ревью): неотслеживаемый ФАЙЛ foo блокирует входящий foo/bar.ts", async () => {
  const { repo, seed } = makeRepo();
  // Входящий дифф несёт файл ВНУТРИ каталога foo — а в копии `foo`
  // занято неотслеживаемым ФАЙЛОМ: ff бы упал, проверка ловит раньше.
  mkdirSync(join(repo, "foo"), { recursive: true });
  writeFileSync(join(repo, "foo", "bar.ts"), "x\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: foo dir"]);
  writeFileSync(join(seed, "foo"), "untracked file, not a dir\n");
  const { deps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /в копии незакоммиченные правки \(1 файлов\) — новая версия не загружена/,
  );
  assert.ok(noReload(calls));
});

test("§22.4 (ревью): объявленное поле app без собранного файла — хвост всё равно", async () => {
  const { repo, seed } = makeRepo();
  // plugin.json declares `app` pointing to a not-yet-built file — the
  // declaration alone means «есть интерфейс»: браузер держит старую
  // сборку в любом случае.
  mkdirSync(join(repo, "plugins", "declplug"), { recursive: true });
  writeFileSync(
    join(repo, "plugins", "declplug", "plugin.json"),
    JSON.stringify({ app: "./dist/app.js" }),
  );
  writeFileSync(join(repo, "plugins", "declplug", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: declared app"]);
  const { deps, store, sent } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "declplug", rootDir: join(seed, "plugins", "declplug") },
    ],
    releaseText: ppCfg(seed),
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  assert.match(
    ppLine(sent),
    /обнови страницу BB, чтобы увидеть новую версию: declplug$/,
  );
});

test("§22.4 (ревью, r34.72): самоперезагрузка orchestrator с app — id в хвосте итоговой строки", async () => {
  const { repo, seed } = makeRepo();
  // The orchestrator itself declares an interface — its self-reload
  // still ends the outcome line with the reload-page tail.
  mkdirSync(join(repo, "plugins", "orchestrator"), { recursive: true });
  writeFileSync(
    join(repo, "plugins", "orchestrator", "plugin.json"),
    JSON.stringify({ app: "./app.tsx" }),
  );
  writeFileSync(join(repo, "plugins", "orchestrator", "app.tsx"), "x\n");
  writeFileSync(join(repo, "plugins", "orchestrator", "x.txt"), "1\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: orchestrator ui"]);
  let at = Date.now();
  const instBefore = createInstanceState("inst-ui-before", at - 5_000);
  const { deps: rawDeps, store, sent, calls } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [
      { id: "orchestrator", rootDir: join(seed, "plugins", "orchestrator") },
    ],
    releaseText: ppCfg(seed),
  });
  const deps: ReleaseDeps = rawDeps;
  deps.now = () => at;
  deps.instanceId = instBefore.instanceId;
  deps.instanceState = instBefore;
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  await auditDone(deps, store);
  await pumpReleases(deps);
  const auto = calls.find(
    (c) => c[0] === "automation" && c[1] === "create",
  );
  assert.ok(auto, "создана разовая автоматизация самоперезагрузки");
  at += 5_000;
  const instAfter = createInstanceState("inst-ui-after", at);
  deps.instanceId = instAfter.instanceId;
  deps.instanceState = instAfter;
  await pumpReleases(deps);
  const line = sent.find((m) => /выложено/.test(m))!;
  assert.match(
    line,
    /обнови страницу BB, чтобы увидеть новую версию: orchestrator/,
  );
});

// ── §24.2 (r33.5): файлы UI и имя плагина ─────────────────────────────

test("§24.2: isPluginUiFile — UI-файлы, тесты и служебные исключены", () => {
  for (const p of [
    "app.tsx",
    "app.css",
    "plugins/x/app.tsx",
    "plugins/x/ui/main.ts",
    "plugins/x/components/Btn.ts",
    "plugins/x/manifest.json",
    "pkg/page.jsx",
    "pkg/styles.css",
  ]) {
    assert.equal(isPluginUiFile(p), true, p);
  }
  for (const p of [
    "plugins/x/app.test.tsx",
    "plugins/x/app.spec.css",
    "plugins/x/node_modules/y/app.tsx",
    "plugins/x/dist/app.tsx",
    "src/server.ts",
    "docs/readme.md",
    "x/ui.ts", // «ui» в имени файла — не каталог /ui/
  ]) {
    assert.equal(isPluginUiFile(p), false, p);
  }
});

test("§24.2: pluginNameForPaths — монорепо plugins/<name>, иначе пакет/каталог", () => {
  const dir = mkdtempSync(join(tmpdir(), "staged-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "my-plugin" }),
  );
  assert.equal(pluginNameForPaths(["plugins/orch/app.tsx"], dir), "orch");
  assert.equal(
    pluginNameForPaths(["src/app.tsx", "src/a.css"], dir),
    "my-plugin",
  );
  const bare = mkdtempSync(join(tmpdir(), "staged-bare-"));
  assert.equal(pluginNameForPaths(["src/app.tsx"], bare), basename(bare));
  assert.equal(pluginNameForRepo(bare), basename(bare));
});

// ── §24.2 (r33.5) / release §2 шаг 0.1 (r11.4): гейт unmerged-ui ──────

/** Коммит «задачи A» на боковой ветке — вне истории feat-x. */
function sideCommit(repo: string): string {
  gitR(repo, ["checkout", "-b", "side-a"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "feat: a"]);
  const sha = gitR(repo, ["rev-parse", "HEAD"]);
  gitR(repo, ["checkout", "feat-x"]);
  return sha;
}

function stageA(
  store: ReturnType<typeof makeDeps>["store"],
  repo: string,
  opts: { sha: string; ui?: boolean; plugin?: string },
) {
  store.recordStagedFeature({
    taskKey: "PLUG-A",
    pluginName: opts.plugin ?? pluginNameForRepo(repo),
    branchName: "side-a",
    resultSha: opts.sha,
    uiTouched: opts.ui ?? true,
    uiFiles: opts.ui === false ? [] : ["app.tsx"],
  });
}

test("§24.2/r11.4: незамерженная UI-фича того же плагина — отказ unmerged-ui", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo);
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      return (
        err.code === "release-refused" &&
        err.message.includes("unmerged-ui") &&
        err.message.includes("PLUG-A") &&
        err.message.includes("app.tsx")
      );
    },
  );
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
});

test("§24.2/r11.4: фича без UI (ui_touched=0) — выкладка проходит", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo);
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA, ui: false });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
});

test("§24.2/r11.4: UI-фича другого плагина — выкладка проходит", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo);
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA, plugin: "other-plugin" });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
});

test("§24.2/r11.4: коммит фичи влит в выкладываемую ветку — проходит", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo);
  // Задача A влита в ветку выкладки — merge коммит делает shaA предком.
  gitR(repo, ["merge", "--no-edit", "side-a"]);
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
});

test("§24.2/r11.4: --force-drop-unmerged — проходит, фича в dropped после публикации", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo);
  const { deps, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  const pktDir = mkdtempSync(join(tmpdir(), "pkt-drop-"));
  deps.packetDir = () => pktDir;
  stageA(store, repo, { sha: shaA });
  const res = await runRelease(
    {
      taskKey: "PLUG-1",
      caller: COORD,
      forceDropUnmerged: "задача A заброшена",
    },
    deps,
  );
  assert.equal(res.status, "auditing");
  // r11.5: `dropped` фиксируется только после успешной публикации —
  // на шаге 0.1 запись ещё `in_review` и сторожит гейт.
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
  const rel = store.getRelease(res.releaseId)!;
  assert.equal(rel.dropped_unmerged_reason, "задача A заброшена");
  // r11.4: обход гейта виден аудитору — причина и сброшенная задача
  // печатаются в пакете аудита.
  const packet = readFileSync(
    join(pktDir, `release-${res.releaseId}-audit.md`),
    "utf8",
  );
  assert.ok(packet.includes("--force-drop-unmerged: задача A заброшена"));
  assert.ok(packet.includes("PLUG-A"));
  assert.ok(packet.includes("app.tsx"));
  // Публикация — запись уходит в `dropped` с сохранённой причиной.
  const audit = store.latestDelegationByTaskAndLevel(
    "PLUG-1",
    "release-audit",
  )!;
  store.setStatus(audit.id, "done");
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const a = store.stagedFeature("PLUG-A")!;
  assert.equal(a.status, "dropped");
  assert.equal(a.dropped_reason, "задача A заброшена");
});

test("§24.2/r11.5: коммит фичи в origin/<target>, ветка от старой базы — проходит", async () => {
  const { repo, seed } = makeRepo();
  // Задача A опубликована раньше: её коммит уже в origin/main, а
  // выкладываемая ветка отведена от более старой базы и его не содержит.
  writeFileSync(join(seed, "a.txt"), "a\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "feat: a"]);
  const shaA = gitR(seed, ["rev-parse", "HEAD"]);
  gitR(seed, ["push", "origin", "main"]);
  gitR(repo, ["fetch", "origin"]);
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
});

test("§24.2/r11.5: опубликованный релиз покрывает result_sha — гейт пропускает", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo); // ни HEAD, ни origin/main его не содержит
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA });
  const relA = store.insertRelease({
    taskKey: "PLUG-A",
    projectId: "p",
    coordinatorThreadId: "t",
    repoPath: repo,
    branch: "side-a",
    targetAction: "push",
    targetBranch: "main",
  });
  store.updateRelease(relA.id, { status: "published", publishedSha: shaA });
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
});

test("§24.2/r11.5: опубликованный релиз НЕ покрывает result_sha — отказ unmerged-ui", async () => {
  const { repo } = makeRepo();
  const shaA = sideCommit(repo); // ни HEAD, ни origin/main его не содержит
  const { deps, store } = makeDeps(repo);
  stageA(store, repo, { sha: shaA });
  // Задача A публиковалась ранее, но `published_sha` — коммит прошлого
  // захода: новый `result_sha` он не содержит — фича снова сторожит гейт.
  const relA = store.insertRelease({
    taskKey: "PLUG-A",
    projectId: "p",
    coordinatorThreadId: "t",
    repoPath: repo,
    branch: "side-a",
    targetAction: "push",
    targetBranch: "main",
  });
  const oldSha = gitR(repo, ["rev-parse", "origin/main"]);
  store.updateRelease(relA.id, {
    status: "published",
    publishedSha: oldSha,
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      return (
        err.code === "release-refused" &&
        err.message.includes("unmerged-ui") &&
        err.message.includes("PLUG-A")
      );
    },
  );
  assert.equal(store.stagedFeature("PLUG-A")!.status, "in_review");
});

test("§24.2/r11.5: после публикации выкладки её фича → merged", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo, {
    auditVerdict: '{"verdict":"APPROVE","findings":[]}',
  });
  store.recordStagedFeature({
    taskKey: "PLUG-1",
    pluginName: pluginNameForRepo(repo),
    branchName: "feat-x",
    resultSha: gitR(repo, ["rev-parse", "HEAD"]),
    uiTouched: true,
    uiFiles: ["app.tsx"],
  });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel(
    "PLUG-1",
    "release-audit",
  )!;
  store.setStatus(audit.id, "done");
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  assert.equal(store.stagedFeature("PLUG-1")!.status, "merged");
});

test("§24.2: recordStagedFeature — повторный заход без UI сохраняет ui_touched=1 и ui_files", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  // Заход 1: правил UI (app.tsx)
  store.recordStagedFeature({
    taskKey: "PLUG-100",
    pluginName: "my-plugin",
    branchName: "feat-100",
    resultSha: "sha1",
    uiTouched: true,
    uiFiles: ["src/app.tsx"],
  });
  let row = store.stagedFeature("PLUG-100")!;
  assert.equal(row.ui_touched, 1);
  assert.deepEqual(JSON.parse(row.ui_files!), ["src/app.tsx"]);
  assert.equal(row.result_sha, "sha1");

  // Заход 2: правил только бекенд (server.ts), без UI
  store.recordStagedFeature({
    taskKey: "PLUG-100",
    pluginName: "my-plugin",
    branchName: "feat-100",
    resultSha: "sha2",
    uiTouched: false,
    uiFiles: [],
  });
  row = store.stagedFeature("PLUG-100")!;
  assert.equal(row.ui_touched, 1);
  assert.deepEqual(JSON.parse(row.ui_files!), ["src/app.tsx"]);
  assert.equal(row.result_sha, "sha2");

  // Заход 3: добавил ещё один UI файл (app.css)
  store.recordStagedFeature({
    taskKey: "PLUG-100",
    pluginName: "my-plugin",
    branchName: "feat-100",
    resultSha: "sha3",
    uiTouched: true,
    uiFiles: ["src/app.css"],
  });
  row = store.stagedFeature("PLUG-100")!;
  assert.equal(row.ui_touched, 1);
  assert.deepEqual(JSON.parse(row.ui_files!), ["src/app.tsx", "src/app.css"]);
  assert.equal(row.result_sha, "sha3");
});

// ── §2 п.0.2 (r34.1, PLUG-317): release on merge_status=merged-upstream ──

test("§2 п.0.2 (r34.1): merged-upstream release — ancestor landing publishes merged_sha and closes the task", async () => {
  const { repo } = makeRepo();
  const { deps, store, sent, calls, spawnCalls, exec } = makeDeps(repo);
  const resultSha = gitR(repo, ["rev-parse", "HEAD"]);
  // The result is already on origin/main (external merge).
  gitR(repo, ["push", "origin", "feat-x:main"]);
  assert.ok(
    store.markMergedUpstream(exec.id, resultSha, "origin/main", resultSha),
  );
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "published");
  const row = store.getRelease(res.releaseId)!;
  assert.equal(row.status, "published");
  assert.equal(row.target_action, "push");
  assert.equal(row.published_sha, resultSha);
  assert.ok(
    calls.some(
      (c) => c.join(" ") === "tasks update PLUG-1 --status done",
    ),
    "the task is closed",
  );
  assert.equal(spawnCalls.length, 0, "no audit dispatch");
  assert.ok(
    sent.some((s) => s.includes("уже в main")),
    "the «уже в <target>» outcome line went out",
  );
});

test("§2 п.0.2 (r34.1): merged-upstream on a squash landing — published_sha is the squash commit", async () => {
  const { repo } = makeRepo();
  const { deps, store, exec } = makeDeps(repo);
  const resultSha = gitR(repo, ["rev-parse", "HEAD"]);
  gitR(repo, ["switch", "-c", "sq", "origin/main"]);
  gitR(repo, ["merge", "--squash", "feat-x"]);
  gitR(repo, ["commit", "-m", "squashed feat-x"]);
  const squashSha = gitR(repo, ["rev-parse", "HEAD"]);
  gitR(repo, ["push", "origin", "sq:main"]);
  gitR(repo, ["switch", "feat-x"]);
  assert.ok(
    store.markMergedUpstream(exec.id, resultSha, "origin/main", squashSha),
  );
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "published");
  const row = store.getRelease(res.releaseId)!;
  assert.equal(row.published_sha, squashSha);
  assert.equal(row.head_sha, resultSha);
});

test("§2 п.0.2 (r34.1): merged-upstream still requires the OK verdict on result_sha", async () => {
  const { repo } = makeRepo();
  const { deps, store, calls, sent, exec } = makeDeps(repo, {
    comments: [],
    reviewThreadOutput: null,
  });
  const resultSha = gitR(repo, ["rev-parse", "HEAD"]);
  gitR(repo, ["push", "origin", "feat-x:main"]);
  assert.ok(
    store.markMergedUpstream(exec.id, resultSha, "origin/main", resultSha),
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "release-refused",
  );
  assert.equal(
    calls.filter(
      (c) => c.join(" ") === "tasks update PLUG-1 --status done",
    ).length,
    0,
    "the task is NOT closed",
  );
  assert.equal(sent.length, 0);
});

test("§2 п.0.2 (r34.1): merged-upstream with the commit NOT on origin/<target> — release-refused, release row failed", async () => {
  const { repo } = makeRepo();
  const { deps, store, calls, exec } = makeDeps(repo);
  const resultSha = gitR(repo, ["rev-parse", "HEAD"]);
  // The mark claims a landing that never happened — no push.
  assert.ok(
    store.markMergedUpstream(exec.id, resultSha, "origin/main", resultSha),
  );
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      /upstream-commit-missing/.test((e as Error).message),
  );
  const row = store.latestReleaseByTask("PLUG-1");
  assert.equal(row?.status, "failed");
  assert.equal(
    calls.filter(
      (c) => c.join(" ") === "tasks update PLUG-1 --status done",
    ).length,
    0,
  );
});

test("PLUG-452 (ADR-0048): --no-adr writes Adr-not-needed trailer and both trailers together enter pipeline_shas", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease(
    {
      taskKey: "PLUG-1",
      caller: COORD,
      noDocs: "docs not needed for test",
      noAdr: "adr not needed for test",
    },
    deps,
  );
  assert.equal(res.status, "auditing");
  const row = store.releasesByStatuses(["auditing"])[0]!;
  assert.equal(row.no_docs_reason, "docs not needed for test");
  assert.equal(row.no_adr_reason, "adr not needed for test");
  const headMsg = gitR(repo, ["log", "-1", "--format=%B"]);
  assert.match(headMsg, /Docs-not-needed:\s*docs not needed for test/);
  assert.match(headMsg, /Adr-not-needed:\s*adr not needed for test/);
  const pipelineShas = JSON.parse(row.pipeline_shas ?? "[]") as string[];
  assert.ok(row.head_sha && pipelineShas.includes(row.head_sha));
});

test("PLUG-452 review: ADR directory and indexes come from the headSha tree, not the working copy", async () => {
  const releaseText = JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: { target: { action: "push", branch: "main" }, checks: [] },
    projects: {
      proj_main: { docsMap: { "f.txt": ["docs/specs/foo.md"] } },
    },
  });

  const runCase = async (
    withCommittedIndex: boolean,
    mutateFs: (repo: string) => void,
  ): Promise<string> => {
    const { repo } = makeRepo();
    mkdirSync(join(repo, "docs", "adr"), { recursive: true });
    writeFileSync(join(repo, "docs", "adr", "0001-test.md"), "# test ADR\n");
    if (withCommittedIndex) {
      writeFileSync(join(repo, "docs", "adr", "README.md"), "# ADR index\n");
    }
    gitR(repo, ["add", "docs/adr"]);
    gitR(repo, ["commit", "-m", "docs: add test adr"]);

    const { deps } = makeDeps(repo, { releaseText });
    const pktDir = mkdtempSync(join(tmpdir(), "pkt-adr-tree-"));
    deps.packetDir = () => pktDir;
    const realRun = deps.cmd.run.bind(deps.cmd);
    let mutated = false;
    deps.cmd.run = async (file, args, opts) => {
      if (
        !mutated &&
        file === "git" &&
        args.includes("diff") &&
        args.includes("--name-only") &&
        args[args.length - 1] !== "HEAD"
      ) {
        mutateFs(repo);
        mutated = true;
      }
      return realRun(file, args, opts);
    };
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.equal(res.status, "auditing");
    assert.equal(mutated, true);
    return readFileSync(join(pktDir, `release-${res.releaseId}-audit.md`), "utf8");
  };

  const untrackedIndexPacket = await runCase(false, (repo) => {
    writeFileSync(join(repo, "docs", "adr", "README.md"), "# stray local index\n");
  });
  assert.ok(
    !untrackedIndexPacket.includes("индекс docs/adr/README.md или docs/adr/decision-tree.md не затронут"),
    "an untracked leftover index must not count as an existing ADR index",
  );

  const missingFsPacket = await runCase(true, (repo) => {
    renameSync(join(repo, "docs"), join(repo, "docs-hidden"));
  });
  assert.ok(
    missingFsPacket.includes("- docs/adr/"),
    "docs/adr/ must be included when it exists in the headSha tree even if the working copy lacks it",
  );
});

// ── PLUG-448 / ADR-0049: split-brain release-audit guards ─────────────

test("PLUG-448 п.0.3: step 1 refuses with task-already-delegated when any delegation is active", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  // The orphaned-audit shape from the incident: the first release row is
  // terminal but its audit delegation still runs — a retry must refuse at
  // step 1, not crash on the unique index after steps 2–4.
  const first = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  store.updateRelease(first.releaseId, { status: "failed", error: "test" });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "task-already-delegated",
  );
  // No second release ever reached the pipeline — nothing is active.
  assert.equal(store.releasesByStatuses(["auditing", "publishing"]).length, 0);
});

test("PLUG-448 п.3: release persists audit root/packet/head before dispatch", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const row = store.getRelease(res.releaseId)!;
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  assert.equal(row.audit_delegation_id, audit.id);
  assert.equal(row.audit_root_delegation_id, audit.id, "first row is its own chain root");
  assert.ok(row.audit_packet_path && existsSync(row.audit_packet_path), "packet path persisted and file exists");
  assert.ok(row.audit_head_sha && row.audit_head_sha.length === 40, "head sha persisted");
});

test("PLUG-448 п.4: reissue-pending terminal row does not drop the release", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // Real watchdog crash-window shape: the row is still ACTIVE and owns
  // the unique index; only the reissue hold marker has been written.
  store.addSetupError(audit.id, "reissue-pending", "quota");
  assert.equal(store.get(audit.id)!.status, "running");
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 0, "marked active row must not drop the release");
  assert.equal(store.releasesByStatuses(["auditing"]).length, 1, "release still auditing");
});

test("PLUG-448 п.4: pump follows the chain leaf, not the latest row of the task", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // Atomic reissue: old row → reissued, successor inserted, pointer moved.
  store.addSetupError(audit.id, "reissue-pending", "quota");
  assert.equal(store.get(audit.id)!.status, "running", "hold written before terminal status");
  const next = store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" })!;
  assert.ok(next, "reissue of an auditing release chain succeeds");
  const row = store.getRelease(res.releaseId)!;
  assert.equal(row.audit_delegation_id, next.id, "pointer moved atomically to the successor");
  assert.equal(row.audit_root_delegation_id, audit.id, "root unchanged");
  // Marker stripped in the same transaction.
  assert.ok(!store.get(audit.id)!.setup_errors.includes("reissue-pending"));
  // The old reissued row is terminal, but the pump tracks the successor.
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 0);
  assert.equal(store.releasesByStatuses(["auditing"]).length, 1);
});

test("PLUG-448 п.4: reissue refused once the release left auditing", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.updateRelease(res.releaseId, { status: "failed", error: "x" });
  store.setStatus(audit.id, "quota");
  const next = store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" });
  assert.equal(next, undefined, "no reissue against a terminal release");
  assert.equal(store.get(audit.id)!.status, "quota", "old row keeps its outcome");
});

test("PLUG-448 п.4: coordinator-cancel blocks the reissue insert", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "quota");
  store.addSetupError(audit.id, "coordinator-cancel", "thr_coord");
  const next = store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" });
  assert.equal(next, undefined);
});

test("PLUG-448 п.4: timeout counts from the chain root, not the leaf", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.addSetupError(audit.id, "reissue-pending", "quota");
  const next = store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" })!;
  // Model the watchdog's completed successor dispatch: in production the
  // insert is immediately followed by spawn and thread_id persistence.
  db.prepare(`UPDATE delegations SET thread_id = 'thr_audit_re', status = 'running' WHERE id = ?`).run(next.id);
  // The successor is young; the ROOT is older than the 30-minute budget.
  const old = Date.now() - 31 * 60_000;
  db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(old, audit.id);
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1, "root-aged chain times out even with a young successor");
  // Orphan cancellation: the active successor was cancelled and stopped.
  assert.equal(store.get(next.id)!.status, "cancelled");
});

test("PLUG-448 п.4: missing audit row fails the release with audit-lost", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  db.prepare(`DELETE FROM delegations WHERE id = ?`).run(audit.id);
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1);
  assert.match(store.releasesByStatuses(["failed"])[0]!.error ?? "", /аудит|audit/i);
});


test("PLUG-448 race matrix: server spawn refusal keeps dispatch-unknown holder and release auditing", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo, { dispatchFail: true });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) => (e as OrchestratorError).code === "dispatch-unknown",
  );
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // A server-side 4xx is not proof of non-creation: the row must keep the
  // unique-index slot and wait for the exact metadata reconcile.
  assert.equal(audit.status, "dispatching");
  assert.equal(audit.thread_id, null);
  assert.match(audit.setup_errors, /coordinator-cancel-pending/);
  assert.equal(store.releasesByStatuses(["auditing"]).length, 1);
  assert.equal(store.releasesByStatuses(["failed"]).length, 0);
});

test("PLUG-448 race matrix: orphan cancellation waits for confirmed queue/thread cleanup", async () => {
  const { repo } = makeRepo();
  const { deps, store, queuedRows, stoppedThreads } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  assert.equal(audit.thread_id, "thr_audit");
  queuedRows.set("thr_audit", [{ id: "qm_1", threadId: "thr_audit" }]);
  const queue = deps.stepsDeps.threads.queuedMessages!;
  const realDelete = queue.delete!.bind(queue);
  let deleteFails = true;
  queue.delete = async (args: { threadId: string; queuedMessageId: string }) => {
    if (deleteFails) throw new Error("queue delete down");
    return realDelete(args);
  };
  store.updateRelease(res.releaseId, { status: "failed", error: "test terminal" });

  await pumpReleases(deps);
  let fresh = store.get(audit.id)!;
  assert.equal(fresh.status, "running", "failed cleanup must not free the unique-index holder");
  assert.match(fresh.setup_errors, /coordinator-cancel-pending/);
  assert.equal(stoppedThreads.has("thr_audit"), false, "stop is not even claimed as confirmed");

  deleteFails = false;
  await pumpReleases(deps);
  fresh = store.get(audit.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.match(fresh.setup_errors, /coordinator-cancel/);
  assert.ok(!fresh.setup_errors.includes("coordinator-cancel-pending"));
  assert.equal(stoppedThreads.has("thr_audit"), true);
  assert.equal((queuedRows.get("thr_audit") ?? []).length, 0);
});

test("PLUG-448 race matrix: queued pre-spawn audit row is cancelled without thread-not-created inference", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // Simulate the busy-route state before the spawn call: no thread id,
  // a live queued_at claim AND the durable queue-waiting proof marker.
  db.prepare(`UPDATE delegations SET thread_id = NULL, status = 'dispatching' WHERE id = ?`)
    .run(audit.id);
  store.setQueuedAt(audit.id, Date.now());
  assert.match(store.get(audit.id)!.setup_errors, /queue-waiting/);
  store.updateRelease(res.releaseId, { status: "failed", error: "test terminal" });
  await pumpReleases(deps);
  const fresh = store.get(audit.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.equal(fresh.queued_at, null);
  assert.ok(!fresh.setup_errors.includes("thread-not-created"));
  assert.ok(!fresh.setup_errors.includes("queue-waiting"));
  assert.match(fresh.setup_errors, /coordinator-cancel/);
});

test("PLUG-448 race matrix: after spawn-side queue CAS cancellation stays pending", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  db.prepare(`UPDATE delegations SET thread_id = NULL, status = 'dispatching' WHERE id = ?`)
    .run(audit.id);
  store.setQueuedAt(audit.id, Date.now());
  assert.equal(store.clearQueueWaitingForSpawn(audit.id), true);
  store.updateRelease(res.releaseId, { status: "failed", error: "test terminal" });
  await pumpReleases(deps);
  const fresh = store.get(audit.id)!;
  assert.equal(fresh.status, "dispatching", "cancel loses once spawn-side CAS removed the marker");
  assert.match(fresh.setup_errors, /coordinator-cancel-pending/);
  assert.ok(!fresh.setup_errors.includes("queue-waiting"));
  assert.equal(fresh.finished_at, null);
});

test("PLUG-448 race matrix: queued_at without durable queue-waiting is not pre-spawn proof", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // A bare timestamp is ordering state only. Without the durable marker the
  // row may be a lost spawn and must keep the unique-index slot while the
  // exact dispatch-unknown reconcile runs.
  db.prepare(`UPDATE delegations SET thread_id = NULL, status = 'dispatching', queued_at = ? WHERE id = ?`)
    .run(Date.now(), audit.id);
  assert.ok(!store.get(audit.id)!.setup_errors.includes("queue-waiting"));
  store.updateRelease(res.releaseId, { status: "failed", error: "test terminal" });
  await pumpReleases(deps);
  const fresh = store.get(audit.id)!;
  assert.equal(fresh.status, "dispatching");
  assert.equal(fresh.thread_id, null);
  assert.match(fresh.setup_errors, /coordinator-cancel-pending/);
  assert.ok(!fresh.setup_errors.includes("thread-not-created"));
});

test("PLUG-448 verdict matrix: APPROVE without findings is valid, REJECT requires findings", () => {
  assert.equal(
    validRoleVerdictInText('{"verdict":"APPROVE"}', "release-audit")?.audit?.verdict,
    "APPROVE",
  );
  assert.equal(
    validRoleVerdictInText('{"verdict":"APPROVE","findings":[]}', "release-audit")?.audit?.verdict,
    "APPROVE",
  );
  assert.equal(
    validRoleVerdictInText('{"verdict":"REJECT"}', "release-audit"),
    null,
  );
});

test("PLUG-448 verdict matrix: comment-only APPROVE without findings publishes", async () => {
  const { repo } = makeRepo();
  const taskComments: unknown[] = [
    {
      kind: "agent",
      threadId: "thr_rev",
      body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
      createdAt: "2026-01-01",
    },
  ];
  const { deps, store } = makeDeps(repo, { comments: taskComments });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  taskComments.push({
    kind: "agent",
    threadId: audit.thread_id,
    body: '{"verdict":"APPROVE"}',
    createdAt: new Date().toISOString(),
  });
  store.setStatus(audit.id, "done");
  const s = await pumpReleases(deps);
  assert.equal(s.rejected, 0);
  assert.equal(s.failed, 0, JSON.stringify(store.releasesByStatuses(["failed"])[0] ?? null));
  assert.equal(s.published, 1);
});

test("PLUG-448 verdict matrix: mixed source outage waits, then bounded unreadable terminal", async () => {
  const { repo } = makeRepo();
  const policyText = JSON.stringify({
    version: 1,
  publicProjects: ["proj_bb", "proj_main"],
    timing: { reviewVerdictMaxAttempts: 1 },
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
  });
  const { deps, store } = makeDeps(repo, { policyText });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "done");
  (deps.threads as ReleaseDeps["threads"]).output = async () => ({ output: "not a verdict json" });
  const realRun = deps.bbCli.run.bind(deps.bbCli);
  deps.bbCli.run = async (args: string[]) => {
    if (args.join(" ").startsWith("tasks show")) {
      throw new Error("comments api down");
    }
    return realRun(args);
  };

  let s = await pumpReleases(deps);
  assert.equal(s.rejected, 0, "a mixed read failure must never fabricate REJECT");
  assert.equal(store.releasesByStatuses(["auditing"]).length, 1);
  assert.match(store.get(audit.id)!.setup_errors, /verdict-read-failure/);

  s = await pumpReleases(deps);
  assert.equal(s.failed, 1);
  const fresh = store.get(audit.id)!;
  assert.match(fresh.setup_errors, /review-verdict-unreadable/);
  const failed = store.releasesByStatuses(["failed"])[0]!;
  assert.match(failed.error ?? "", /review-verdict-unreadable|вердикт аудита не читается/);
});

test("PLUG-448 race matrix: release step 1 fail-closed without atomic-spawn capability", async () => {
  const { repo } = makeRepo();
  const { deps, spawnCalls } = makeDeps(repo);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, {
      ...deps,
      serverCapabilities: async () => ({
        atomicThreadSpawnMetadata: false,
        immutablePluginMetadata: true,
        version: "0.49.0",
      }),
    }),
    (e: unknown) => (e as OrchestratorError).code === "server-atomic-spawn-unsupported",
  );
  assert.equal(spawnCalls.length, 0);
});

test("PLUG-448 race matrix: release step 1 accepts explicit atomic-spawn capability", async () => {
  const { repo } = makeRepo();
  const { deps, spawnCalls } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, {
    ...deps,
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
      version: "0.49.0",
    }),
  });
  assert.equal(res.status, "auditing");
  assert.equal(spawnCalls.length, 1);
});

test("PLUG-448 race matrix: pump does not fail release for transient metadata outage marker", async () => {
  const { repo } = makeRepo();
  const { deps, store, db } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  db.prepare(`UPDATE delegations SET thread_id = NULL, status = 'dispatching' WHERE id = ?`).run(audit.id);
  store.addSetupError(audit.id, "metadata-api-unavailable", "temporary outage");
  store.addSetupError(audit.id, "dispatch-unknown", "spawn answer lost");
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 0);
  assert.equal(store.releasesByStatuses(["auditing"]).length, 1);
  assert.equal(store.get(audit.id)!.status, "dispatching");
});

test("PLUG-448 race matrix: store.reissue rejects terminal release-audit row without reissue-pending", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "failed");
  assert.equal(
    store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" }),
    undefined,
  );
});

test("PLUG-448 regression: done audit delegation with reissue-pending marker reads verdict", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // Mark reissue-pending on the audit delegation, but it is done with APPROVE verdict
  store.addSetupError(audit.id, "reissue-pending", "quota");
  store.setStatusIf(audit.id, "running", "done", {
    reviewVerdict: { verdict: "APPROVE", findings: [], blockers: null },
  });
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1, "release publishes because done reads verdict despite reissue-pending");
  assert.equal(store.getRelease(res.releaseId)!.status, "published");
});

test("PLUG-448 regression: cancelled audit delegation with reissue-pending marker immediately fails with rel.auditCancelled", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.addSetupError(audit.id, "reissue-pending", "quota");
  store.setStatus(audit.id, "cancelled");
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1, "immediately fails without waiting for timeout");
  const rel = store.getRelease(res.releaseId)!;
  assert.equal(rel.status, "failed");
  assert.match(rel.error ?? "", /cancelled/i);
});

test("PLUG-448 regression: leaf reissued audit delegation with reissue-pending marker immediately fails with rel.auditExhausted", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  // Old/legacy marker left on reissued leaf (no successor in chain)
  store.addSetupError(audit.id, "reissue-pending", "quota");
  store.setStatus(audit.id, "reissued");
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1, "immediately fails without waiting for timeout");
  const rel = store.getRelease(res.releaseId)!;
  assert.equal(rel.status, "failed");
  assert.match(rel.error ?? "", /перевыпуск|reissue/i);
});

test("PLUG-448 race matrix: terminal release between queue-waiting exit and threads.spawn skips spawn", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  spawnCalls.length = 0; // reset initial spawn call

  // Create a successor audit delegation in dispatching with queue-waiting (simulated reissue)
  store.addSetupError(audit.id, "reissue-pending", "quota");
  const successor = store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" })!;
  store.setQueuedAt(successor.id, Date.now());
  assert.match(store.get(successor.id)!.setup_errors, /queue-waiting/);

  // Now, exit the queue (as busy queue processor does)
  assert.equal(store.clearQueueWaitingForSpawn(successor.id), true);

  // Simulate release transitioning to terminal status before spawn runs!
  store.updateRelease(res.releaseId, { status: "failed", error: "aborted by coordinator" });

  // Now run dispatchToRoute on the successor delegation
  store.setAttach(
    successor.id,
    withDispatchInstructions(store.get(successor.id)!.attach, "test instructions"),
  );
  const dispatchRes = await dispatchToRoute(
    store.get(successor.id)!,
    {
      onDispatchFailure: "fail",
      auditRootDelegationId: audit.id,
    },
    deps.stepsDeps,
  );

  assert.equal(dispatchRes.status, "cancelled");
  assert.equal(dispatchRes.threadId, null);
  assert.equal(spawnCalls.length, 0, "threads.spawn was NOT called!");
  const fresh = store.get(successor.id)!;
  assert.equal(fresh.status, "cancelled");
  assert.match(fresh.setup_errors, /coordinator-cancel/);
});

test("PLUG-448 regression: terminal release cleans up reissued/failed audit delegation with live thread and queued retry without reviving", async () => {
  const { repo } = makeRepo();
  const { deps, store, stoppedThreads, queuedRows } = makeDeps(repo);
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  assert.equal(audit.thread_id, "thr_audit");

  // Reissue the audit delegation: audit becomes reissued (terminal) with thread_id = thr_audit
  store.addSetupError(audit.id, "reissue-pending", "quota");
  store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" })!;

  // The old delegation is now in 'reissued' status with thread_id 'thr_audit'.
  assert.equal(store.get(audit.id)!.status, "reissued");

  // Queue a provider-retry and a queued message on the old thread 'thr_audit'
  queuedRows.set("thr_audit", [{ id: "qm_old_1", threadId: "thr_audit" }]);
  const pendingRetries = new Map<string, unknown[]>([["thr_audit", [{ id: "pr_1" }]]]);

  // Intercept bbCli to track provider-retry cancel calls
  const oldRun = deps.bbCli.run.bind(deps.bbCli);
  let providerRetryCancelled = false;
  deps.bbCli.run = async (args, opts) => {
    if (args[0] === "provider-retry" && args[1] === "status") {
      const tid = args[2];
      const retries = pendingRetries.get(tid) ?? [];
      return { exitCode: 0, stdout: JSON.stringify({ retries }), stderr: "" };
    }
    if (args[0] === "provider-retry" && args[1] === "cancel") {
      const tid = args[2];
      providerRetryCancelled = true;
      pendingRetries.delete(tid);
      return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
    }
    return oldRun(args, opts);
  };

  // Mark release as terminal
  store.updateRelease(res.releaseId, { status: "failed", error: "terminal test" });

  // Run pumpReleases (which executes cancelOrphanAuditChain)
  await pumpReleases(deps);

  // Verify:
  // 1) Provider retry was cancelled
  assert.ok(providerRetryCancelled, "provider-retry cancel was called");
  // 2) Queued messages were deleted
  assert.equal((queuedRows.get("thr_audit") ?? []).length, 0, "queued messages were drained");
  // 3) Thread was stopped
  assert.ok(stoppedThreads.has("thr_audit"), "thread thr_audit was stopped");
  // 4) Old delegation preserves its terminal status 'reissued' (does NOT revive and does NOT become cancelled)
  const auditFresh = store.get(audit.id)!;
  assert.equal(auditFresh.status, "reissued", "delegation status remained reissued, not overwritten");
  // 5) Revive is strictly rejected
  assert.equal(store.revive(audit.id), false, "revive must be forbidden on release-audit row");
});

test("PLUG-448: primary local pre-spawn refusal marks delegation failed, release rel.auditDispatchFailed, frees index, no spawn", async () => {
  const { repo } = makeRepo();
  const { deps, store, spawnCalls } = makeDeps(repo, { presetEnvironmentKind: "new-worktree" });
  // Simulate pre-spawn refusal by returning empty primaryHostId:
  deps.stepsDeps.primaryHostId = async () => "";

  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as { code?: string }).code === "dispatch-failed" &&
      /spawn_target_invalid/.test((e as { message: string }).message),
  );

  // 1. threads.spawn was NOT called
  assert.equal(spawnCalls.length, 0, "threads.spawn was NOT called");

  // 2. Audit delegation record is in status 'failed' with machine refusal code in setup_errors
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  assert.ok(audit, "audit delegation was created");
  assert.equal(audit.status, "failed", "delegation status must be failed");
  assert.match(audit.setup_errors, /spawn_target_invalid/);

  // 3. Release status is 'failed' with error strictly equal to rel.auditDispatchFailed (not raw exception text!)
  const releases = store.releasesByStatuses(["failed"]);
  assert.equal(releases.length, 1);
  assert.equal(
    releases[0]!.error,
    T_RU("rel.auditDispatchFailed"),
    "release error must be deterministic rel.auditDispatchFailed",
  );

  // 4. Partial unique index delegations(task_key) is freed: no active delegations for PLUG-1
  const active = store.activeByTaskKey("PLUG-1");
  assert.equal(active, undefined, "unique index slot must be freed immediately");
});

test("PLUG-448 verdict matrix: pumpReleases does not accept journal verdict when output and comments read without verdict", async () => {
  const { repo } = makeRepo();
  const taskComments: unknown[] = [
    {
      kind: "agent",
      threadId: "thr_rev",
      body: 'ОК, замечаний нет\n{"verdict":"OK","blockers":0}',
      createdAt: "2026-01-01",
    },
  ];
  const { deps, store } = makeDeps(repo, { comments: taskComments });
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
  store.setStatus(audit.id, "done");

  // Output read without verdict:
  (deps.threads as ReleaseDeps["threads"]).output = async () => ({ output: "отчёт закончен, вердикта тут нет" });
  // Event journal has item/completed with APPROVE:
  (deps.threads as ReleaseDeps["threads"]).events = {
    list: async () => [
      {
        seq: 9,
        type: "item/completed",
        createdAt: 1,
        data: { item: { type: "agentMessage", text: '{"verdict":"APPROVE","findings":[]}' } },
      },
    ],
  };

  const s = await pumpReleases(deps);
  assert.equal(s.published, 0, "must not publish based on unreferenced journal verdict");
  assert.equal(store.releasesByStatuses(["published"]).length, 0);
});

test("PLUG-457: обновление плагина — активная выкладка со старым ненулевым repo_root (separate-git-dir) блокирует цель", async () => {
  const base = makeTempDir("rel-sgd-");
  const main = join(base, "main");
  const meta = join(base, "meta.git");
  mkdirSync(main, { recursive: true });
  execFileSync("git", [
    "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, main,
  ]);
  gitR(main, ["config", "user.name", "Agent"]);
  gitR(main, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(main, "base.txt"), "base\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "chore: base"]);
  gitR(main, ["checkout", "-b", "feat-x"]);
  writeFileSync(join(main, "f.txt"), "hello\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "feat: x"]);
  const wt = join(base, "copy");
  gitR(main, ["worktree", "add", "-b", "exec-copy", wt, "HEAD"]);

  const { deps, store } = makeDeps(main, {
    projects: [
      {
        id: "proj_sg",
        sources: [{ type: "local_path", path: main, isDefault: true }],
      },
    ],
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [] },
      projects: { proj_sg: {} },
    }),
  });
  // Старая версия плагина при `separate-git-dir` писала в `repo_root`
  // каталог метаданных, а не `show-toplevel`; переходная запись не несёт
  // подтверждённого `host_id` (аудит #666: такие сверяются по старым ключам).
  store.insertRelease({
    taskKey: "PLUG-F",
    projectId: "proj_sg",
    coordinatorThreadId: "thr_sg",
    repoPath: wt,
    branch: "exec-copy",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: realpathSync(meta),
    hostId: null,
  });

  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    /уже идёт выкладка|release-target-busy/,
    "активная legacy-выкладка с repo_root каталога метаданных должна блокировать цель",
  );
});

test("PLUG-457: неразрешённая активная legacy-выкладка блокирует цель fail-closed, чужая подтверждённая — нет", async () => {
  // (а) legacy-строка старой схемы без host_id, чей путь недоступен:
  // принадлежность не доказана → launch отклоняется до её завершения.
  {
    const { repo } = makeRepo();
    const { deps, store } = makeDeps(repo);
    store.insertRelease({
      taskKey: "PLUG-G",
      projectId: "proj_main",
      coordinatorThreadId: "thr_g",
      repoPath: "/gone/legacy-copy",
      branch: "legacy",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: "/gone/legacy-copy",
      hostId: null,
    });
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
      /уже идёт выкладка|release-target-busy/,
    );
  }

  // (б) legacy-строка ДРУГОГО подтверждённого реального репозитория не
  // блокирует `main` нашего репозитория.
  {
    const a = makeRepo().repo;
    const b = makeRepo().repo;
    const { deps, store } = makeDeps(a);
    store.insertRelease({
      taskKey: "PLUG-H",
      projectId: "proj_main",
      coordinatorThreadId: "thr_h",
      repoPath: realpathSync(b),
      branch: "other",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: realpathSync(b),
      hostId: null,
    });
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.ok(res.releaseId > 0, "чужая legacy-выкладка не блокирует нашу цель");
  }
});

test("PLUG-457: EACCES на основном .git linked worktree — release-settings-unknown до bb project list и origin", async () => {
  const { repo } = makeRepo();
  const wt = join(makeTempDir("exec-"), "copy");
  gitR(repo, ["worktree", "add", "--detach", wt, "HEAD"]);
  const calls: string[][] = [];
  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      calls.push([file, ...args]);
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return {
          exitCode: x.status ?? 1,
          stdout: x.stdout ?? "",
          stderr: x.stderr ?? "",
        };
      }
    },
  };
  let bbCalls = 0;
  const bbCli: BbCli = {
    run: async () => {
      bbCalls++;
      return ok("[]");
    },
  };
  // При запуске без прав root это настоящий EACCES на `lstat(main/.git)`.
  chmodSync(repo, 0o000);
  try {
    await assert.rejects(
      settingsProjectId({ cmd, bbCli }, wt, "proj_main", null),
      (e: unknown) =>
        (e as OrchestratorError).code === "release-settings-unknown",
    );
  } finally {
    chmodSync(repo, 0o700);
  }
  assert.equal(bbCalls, 0, "bb project list не должен вызываться");
  const originCalls = calls.filter(
    (c) =>
      c[0] === "git" &&
      c.includes("remote") &&
      c.includes("get-url") &&
      c.includes("origin"),
  );
  assert.equal(originCalls.length, 0, "git remote get-url origin не должен вызываться");
});

test("PLUG-448: cancelReissuePending CAS wins against store.reissue: holds unique index in running, blocks re-release, and fails release with rel.auditCancelled", async () => {
  const { repo } = makeRepo();
  const { deps, store } = makeDeps(repo);
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;

  // 1. Audit is put into quota with reissue-pending marker
  store.setStatus(audit.id, "quota");
  store.addSetupError(audit.id, "reissue-pending", "quota");

  // 2. Coordinator cancels with reissue-pending: atomic CAS wins
  const won = store.cancelReissuePending(audit.id, "thr_coord");
  assert.equal(won, true, "cancelReissuePending must win the CAS");

  const cur = store.get(audit.id)!;
  assert.equal(cur.status, "running", "status must atomically return to running to hold unique index");
  assert.ok(!cur.setup_errors.includes('"step":"reissue-pending"'), "reissue-pending must be removed");
  assert.match(cur.setup_errors, /"step":"coordinator-cancel"/, "coordinator-cancel recorded");
  assert.match(cur.setup_errors, /"step":"coordinator-cancel-pending"/, "coordinator-cancel-pending recorded");
  assert.equal(cur.result_notice, "self-cancel", "result_notice must be self-cancel");

  // 3. Concurrent store.reissue loses the race
  const reissued = store.reissue(audit.id, { route: "ra", preset: "ra", provider: "p" });
  assert.equal(reissued, undefined, "store.reissue must lose the race against cancelReissuePending");
  assert.equal(store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!.id, audit.id, "no successor inserted");

  // 4. Repeated release is blocked while unique index is held
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    /уже идёт выкладка|task-already-delegated/,
    "repeated release must be refused while unique index is held",
  );

  // 5. Cleanup confirms stop and completes coordinator cancel
  store.completeCoordinatorCancel(audit.id, "thr_coord");
  assert.equal(store.get(audit.id)!.status, "cancelled");
  assert.equal(store.activeByTaskKey("PLUG-1"), undefined, "index slot freed");

  // 6. Release pump detects cancelled audit and marks release failed with rel.auditCancelled
  const s = await pumpReleases(deps);
  assert.equal(s.failed, 1, "release must transition to failed on cancelled audit");
  const failedRel = store.releasesByStatuses(["failed"])[0]!;
  assert.match(failedRel.error ?? "", /rel.auditCancelled|отмен|cancel/i);
});

test("PLUG-457: обрезанный repo_root соседнего репозитория не снимает блокировку цели", async () => {
  // Аудит выкладки #658: если старая рабочая копия недоступна, код принимал
  // `repo_root` старого формата за доказательство принадлежности другому
  // репозиторию. Старая версия обрезала пробелы, поэтому `repo ` превращался
  // в `repo` — путь соседнего репозитория. Активная legacy-запись ошибочно
  // признавалась чужой и вторая выкладка в ту же цель проходила. §2 п.0
  // требует отказа, когда принадлежность старой записи подтвердить нельзя.
  const tmp = makeTempDir("rel-legacy-space-");
  const makeRepoAt = (name: string): string => {
    const remote = join(tmp, `${name}-remote.git`);
    const repo = join(tmp, name);
    execFileSync("git", ["init", "--bare", remote]);
    execFileSync("git", ["init", repo]);
    gitR(repo, ["config", "user.name", "Agent"]);
    gitR(repo, ["config", "user.email", "agent@x.io"]);
    gitR(repo, ["checkout", "-b", "feat-x"]);
    writeFileSync(join(repo, "f.txt"), "hello\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-m", "feat: x"]);
    gitR(repo, ["remote", "add", "origin", remote]);
    const seed = join(tmp, `${name}-seed`);
    execFileSync("git", ["init", seed]);
    gitR(seed, ["config", "user.name", "Agent"]);
    gitR(seed, ["config", "user.email", "agent@x.io"]);
    gitR(seed, ["checkout", "-b", "main"]);
    writeFileSync(join(seed, "base.txt"), "base\n");
    gitR(seed, ["add", "."]);
    gitR(seed, ["commit", "-m", "chore: base"]);
    gitR(seed, ["remote", "add", "origin", remote]);
    gitR(seed, ["push", "origin", "main"]);
    gitR(repo, ["fetch", "origin"]);
    gitR(repo, ["rebase", "origin/main"]);
    return repo;
  };
  const repoNoSpace = makeRepoAt("repo");
  const repoWithSpace = makeRepoAt("repo ");
  const { deps, store } = makeDeps(repoWithSpace, {
    projects: [
      {
        id: "proj_main",
        sources: [{ type: "local_path", path: repoWithSpace, isDefault: true }],
      },
    ],
  });
  // Legacy-выкладка старой версии: рабочая копия от `repo ` уже удалена, а
  // `repo_root` записан без завершающего пробела — как `realpath(repo)`.
  store.insertRelease({
    taskKey: "PLUG-SP",
    projectId: "proj_main",
    coordinatorThreadId: "thr_sp1",
    repoPath: join(tmp, "gone-wt"),
    branch: "legacy",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: realpathSync(repoNoSpace),
    hostId: null,
  });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    /уже идёт выкладка|release-target-busy/,
    "недоступная legacy-копия с обрезанным repo_root должна блокировать цель fail-closed",
  );
});

test("PLUG-457: доступная legacy-выкладка соседнего репозитория с обрезанным repo_root не блокирует цель", async () => {
  // Аудит выкладки #659: сохранённый `repo_root` legacy-строки не доказывает
  // принадлежность — старая версия обрезала пробелы, и `repo ` превращался в
  // `repo`. Если `repo_path` доступен и подтверждает ДРУГОЙ репозиторий, такая
  // запись подтверждённо чужая и не занимает нашу цель, даже при совпадении
  // обрезанного `repo_root` с нашим корнем. Также не блокирует незавершённая
  // проверка (`command_runs`) этой чужой записи.
  const tmp = makeTempDir("rel-legacy-neighbor-");
  const makeRepoAt = (name: string): string => {
    const remote = join(tmp, `${name}-remote.git`);
    const repo = join(tmp, name);
    execFileSync("git", ["init", "--bare", remote]);
    execFileSync("git", ["init", repo]);
    gitR(repo, ["config", "user.name", "Agent"]);
    gitR(repo, ["config", "user.email", "agent@x.io"]);
    gitR(repo, ["checkout", "-b", "feat-x"]);
    writeFileSync(join(repo, "f.txt"), "hello\n");
    gitR(repo, ["add", "."]);
    gitR(repo, ["commit", "-m", "feat: x"]);
    gitR(repo, ["remote", "add", "origin", remote]);
    const seed = join(tmp, `${name}-seed`);
    execFileSync("git", ["init", seed]);
    gitR(seed, ["config", "user.name", "Agent"]);
    gitR(seed, ["config", "user.email", "agent@x.io"]);
    gitR(seed, ["checkout", "-b", "main"]);
    writeFileSync(join(seed, "base.txt"), "base\n");
    gitR(seed, ["add", "."]);
    gitR(seed, ["commit", "-m", "chore: base"]);
    gitR(seed, ["remote", "add", "origin", remote]);
    gitR(seed, ["push", "origin", "main"]);
    gitR(repo, ["fetch", "origin"]);
    gitR(repo, ["rebase", "origin/main"]);
    return repo;
  };
  const repoNoSpace = makeRepoAt("repo");
  const repoWithSpace = makeRepoAt("repo ");

  // (а) Без незавершённой проверки: чужая legacy-выкладка не блокирует цель.
  {
    const { deps, store } = makeDeps(repoNoSpace);
    store.insertRelease({
      taskKey: "PLUG-NB",
      projectId: "proj_main",
      coordinatorThreadId: "thr_nb",
      repoPath: repoWithSpace,
      branch: "legacy",
      targetAction: "push",
      targetBranch: "main",
      // Обрезанный старой версией путь совпал с соседним `repo`.
      repoRoot: realpathSync(repoNoSpace),
      hostId: null,
    });
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.ok(
      res.releaseId > 0,
      "доступная legacy-выкладка соседнего репозитория не блокирует нашу цель",
    );
  }

  // (б) С незавершённой проверкой этой же подтверждённо чужой записи:
  // `command_runs` чужой legacy-выкладки не блокирует нашу цель.
  {
    const { deps, store } = makeDeps(repoNoSpace);
    const legacy = store.insertRelease({
      taskKey: "PLUG-NB",
      projectId: "proj_main",
      coordinatorThreadId: "thr_nb",
      repoPath: repoWithSpace,
      branch: "legacy",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: realpathSync(repoNoSpace),
      hostId: null,
    });
    (store as unknown as { db: Database.Database }).db
      .prepare(
        `INSERT INTO command_runs (source, run_key, name, status)
         VALUES ('check', ?, 'test', 'running')`,
      )
      .run(`${legacy.id}:check:test`);
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.ok(
      res.releaseId > 0,
      "незавершённая проверка чужой legacy-выкладки не блокирует нашу цель",
    );
  }
});

test("PLUG-457/#666: самостоятельный репозиторий в каталоге метаданных не блокирует separate-git-dir копию", async () => {
  const base = makeTempDir("rel-sgd666-");
  const remote = join(base, "remote.git");
  const main = join(base, "main");
  const meta = join(base, "meta.git");
  execFileSync("git", ["init", "--bare", "-q", remote]);
  mkdirSync(main, { recursive: true });
  execFileSync("git", [
    "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, main,
  ]);
  gitR(main, ["config", "user.name", "Agent"]);
  gitR(main, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(main, "base.txt"), "base\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "chore: base"]);
  gitR(main, ["remote", "add", "origin", remote]);
  gitR(main, ["push", "origin", "main"]);
  gitR(main, ["checkout", "-b", "feat-x"]);
  writeFileSync(join(main, "f.txt"), "hello\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "feat: x"]);
  gitR(main, ["fetch", "origin"]);
  gitR(main, ["rebase", "origin/main"]);

  // Аудит #666: каталог метаданных репозитория 1 (`separate-git-dir`)
  // становится рабочим корнем самостоятельного репозитория 2.
  execFileSync("git", ["init", "-q", "-b", "main", meta]);
  const metaRoot = realpathSync(meta);
  const mainRoot = realpathSync(main);

  // (1) Новая активная выкладка репозитория 2 не блокирует цель
  // репозитория 1 по одноимённой ветке.
  {
    const { deps, store } = makeDeps(main);
    store.insertRelease({
      taskKey: "PLUG-R2A",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2a",
      repoPath: meta,
      branch: "main",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      commonDir: realpathSync(join(meta, ".git")),
      hostId: "host_test",
    });
    assert.equal(
      store.releaseStartConflict({
        targetBranch: "main",
        repoRoot: mainRoot,
        repoRootAliases: [metaRoot],
        enforceLegacyTargetCheck: true,
      }),
      null,
      "новая выкладка репозитория 2 не занимает цель репозитория 1",
    );
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.ok(
      res.releaseId > 0,
      "выкладка репозитория 1 проходит, release-target-busy не поднимается",
    );
  }

  // (2) Незавершённая проверка новой выкладки репозитория 2 не блокирует
  // цель репозитория 1.
  {
    const { store } = makeDeps(main);
    const r2 = store.insertRelease({
      taskKey: "PLUG-R2B",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2b",
      repoPath: meta,
      branch: "main",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      commonDir: realpathSync(join(meta, ".git")),
      hostId: "host_test",
    });
    (store as unknown as { db: Database.Database }).db
      .prepare(
        `INSERT INTO command_runs (source, run_key, name, status)
         VALUES ('check', ?, 'test', 'running')`,
      )
      .run(`${r2.id}:check:test`);
    assert.equal(
      store.releaseStartConflict({
        targetBranch: "main",
        repoRoot: mainRoot,
        repoRootAliases: [metaRoot],
        enforceLegacyTargetCheck: true,
      }),
      null,
      "незавершённая проверка репозитория 2 не занимает цель репозитория 1",
    );
  }

  // (3) Переходная (legacy) выкладка с repo_root каталога метаданных
  // по-прежнему блокирует цель и по активной выкладке, и по проверке.
  {
    const { store } = makeDeps(main);
    const legacy = store.insertRelease({
      taskKey: "PLUG-R2C",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2c",
      repoPath: main,
      branch: "feat-x",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      hostId: null,
    });
    const target = store.releaseStartConflict({
      targetBranch: "main",
      repoRoot: mainRoot,
      repoRootAliases: [metaRoot],
      enforceLegacyTargetCheck: true,
    });
    assert.equal(target?.kind, "target");
    (store as unknown as { db: Database.Database }).db
      .prepare(
        `INSERT INTO command_runs (source, run_key, name, status)
         VALUES ('check', ?, 'test', 'running')`,
      )
      .run(`${legacy.id}:check:test`);
    (store as unknown as { db: Database.Database }).db
      .prepare(`UPDATE releases SET status = 'published' WHERE id = ?`)
      .run(legacy.id);
    const checks = store.releaseStartConflict({
      targetBranch: "main",
      repoRoot: mainRoot,
      repoRootAliases: [metaRoot],
      enforceLegacyTargetCheck: true,
    });
    assert.equal(checks?.kind, "checks");
  }
});

test("PLUG-457/#668: две копии с общим каталогом метаданных не идут в одну ветку", async () => {
  const base = makeTempDir("rel-668-");
  const meta = join(base, "meta");
  const workA = join(base, "workA");
  const workB = join(base, "workB");
  execFileSync("git", [
    "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, workA,
  ]);
  gitR(workA, ["config", "user.name", "Agent"]);
  gitR(workA, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(workA, "base.txt"), "base\n");
  gitR(workA, ["add", "."]);
  gitR(workA, ["commit", "-m", "chore: base"]);
  // Вторая рабочая копия: другой рабочий корень, тот же каталог метаданных.
  mkdirSync(workB, { recursive: true });
  writeFileSync(join(workB, ".git"), `gitdir: ${meta}\n`);
  gitR(workB, ["reset", "--hard", "HEAD"]);

  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
      }
    },
  };
  const [rootA, rootB] = await Promise.all([
    resolveGitWorktreeRoot(cmd, workA),
    resolveGitWorktreeRoot(cmd, workB),
  ]);
  assert.equal(rootA.repoRoot, realpathSync(workA));
  assert.equal(rootA.commonDir, realpathSync(meta));
  assert.equal(rootB.repoRoot, realpathSync(workB));
  assert.equal(rootB.commonDir, realpathSync(meta));

  const { store } = makeDeps(workA);
  store.insertRelease({
    taskKey: "PLUG-668A",
    projectId: "proj_main",
    coordinatorThreadId: "thr_668a",
    repoPath: workA,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: realpathSync(workA),
    commonDir: realpathSync(meta),
    hostId: "host_test",
  });

  // Прямая вставка второй копии с тем же каталогом метаданных отклоняется.
  assert.throws(
    () =>
      store.insertRelease({
        taskKey: "PLUG-668B",
        projectId: "proj_main",
        coordinatorThreadId: "thr_668b",
        repoPath: workB,
        branch: "main",
        targetAction: "push",
        targetBranch: "main",
        repoRoot: realpathSync(workB),
        commonDir: realpathSync(meta),
        hostId: "host_test",
      }),
    (e: unknown) => (e as OrchestratorError).code === "release-target-busy",
  );

  // Настоящий запуск выкладки из workB получает тот же отказ.
  const { deps: depsB } = makeDeps(workB);
  depsB.store = store;
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, depsB),
    (e: unknown) => (e as OrchestratorError).code === "release-target-busy",
  );

  // Самостоятельный репозиторий, инициализированный в каталоге метаданных,
  // имеет свой `common_dir` и по-прежнему не блокируется.
  execFileSync("git", ["init", "-q", "-b", "main", meta]);
  const standaloneRoot = await resolveGitWorktreeRoot(cmd, meta);
  assert.equal(standaloneRoot.repoRoot, realpathSync(meta));
  assert.equal(standaloneRoot.commonDir, realpathSync(join(meta, ".git")));
  assert.equal(
    store.releaseStartConflict({
      targetBranch: "main",
      repoRoot: realpathSync(meta),
      commonDir: realpathSync(join(meta, ".git")),
      enforceLegacyTargetCheck: true,
    }),
    null,
    "самостоятельный репозиторий в каталоге метаданных не занимает цель",
  );
});

test("PLUG-457/#667: переходная запись самостоятельного репозитория в каталоге метаданных не блокирует separate-git-dir копию", async () => {
  // Аудит выкладки #667: доступная legacy-строка (`host_id = NULL`) второго
  // репозитория, инициализированного в каталоге метаданных `meta` репозитория 1
  // (`separate-git-dir`), не должна блокировать цель репозитория 1. Раньше
  // `other.repoRoot = meta` совпадал с историческим legacy-ключом репозитория 1
  // (`repoRootAliases`), и такая запись ошибочно оставалась блокирующей.
  // Принадлежность доказывается только идентичностью Git-репозитория:
  // `repoRoot` (рабочее дерево) либо `commonDir` (общий каталог метаданных).
  const base = makeTempDir("rel-sgd667-");
  const remote = join(base, "remote.git");
  const main = join(base, "main");
  const meta = join(base, "meta.git");
  execFileSync("git", ["init", "--bare", "-q", remote]);
  mkdirSync(main, { recursive: true });
  execFileSync("git", [
    "init", "-q", "-b", "main", `--separate-git-dir=${meta}`, main,
  ]);
  gitR(main, ["config", "user.name", "Agent"]);
  gitR(main, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(main, "base.txt"), "base\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "chore: base"]);
  gitR(main, ["remote", "add", "origin", remote]);
  gitR(main, ["push", "origin", "main"]);
  gitR(main, ["checkout", "-b", "feat-x"]);
  writeFileSync(join(main, "f.txt"), "hello\n");
  gitR(main, ["add", "."]);
  gitR(main, ["commit", "-m", "feat: x"]);
  gitR(main, ["fetch", "origin"]);
  gitR(main, ["rebase", "origin/main"]);

  // Самостоятельный репозиторий 2 в каталоге метаданных репозитория 1.
  execFileSync("git", ["init", "-q", "-b", "main", meta]);
  const metaRoot = realpathSync(meta);
  const mainRoot = realpathSync(main);

  // Случай А: активная (auditing) переходная запись второго репозитория
  // (`host_id = NULL`, `repo_path = meta`, `repo_root = realpath(meta)`) не
  // занимает цель репозитория 1.
  {
    const { deps, store } = makeDeps(main);
    store.insertRelease({
      taskKey: "PLUG-R2L-A",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2la",
      repoPath: meta,
      branch: "main",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      hostId: null,
    });
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.ok(
      res.releaseId > 0,
      "активная переходная запись репозитория 2 не блокирует цель репозитория 1",
    );
  }

  // Случай Б: незавершённая проверка (`command_runs`) переходной записи
  // второго репозитория тоже не блокирует цель репозитория 1.
  {
    const { deps, store } = makeDeps(main);
    const legacy = store.insertRelease({
      taskKey: "PLUG-R2L-B",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2lb",
      repoPath: meta,
      branch: "main",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      hostId: null,
    });
    (store as unknown as { db: Database.Database }).db
      .prepare(`UPDATE releases SET status = 'failed' WHERE id = ?`)
      .run(legacy.id);
    (store as unknown as { db: Database.Database }).db
      .prepare(
        `INSERT INTO command_runs (source, run_key, name, status)
         VALUES ('check', ?, 'test', 'running')`,
      )
      .run(`${legacy.id}:check:test`);
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.ok(
      res.releaseId > 0,
      "незавершённая проверка переходной записи репозитория 2 не блокирует цель",
    );
  }

  // Случай В (1): переходная запись самого репозитория 1 (`repo_path = main`)
  // по-прежнему блокирует цель — принадлежность подтверждена как наша.
  {
    const { deps, store } = makeDeps(main);
    store.insertRelease({
      taskKey: "PLUG-R2L-C1",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2lc1",
      repoPath: main,
      branch: "feat-x",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      hostId: null,
    });
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
      /уже идёт выкладка|release-target-busy/,
      "переходная запись самого репозитория 1 должна блокировать цель",
    );
  }

  // Случай В (2): переходная запись с недоступным `repo_path` — принадлежность
  // не доказана, блокировка сохраняется (fail-closed).
  {
    const { deps, store } = makeDeps(main);
    store.insertRelease({
      taskKey: "PLUG-R2L-C2",
      projectId: "proj_main",
      coordinatorThreadId: "thr_r2lc2",
      repoPath: join(base, "gone-wt"),
      branch: "feat-x",
      targetAction: "push",
      targetBranch: "main",
      repoRoot: metaRoot,
      hostId: null,
    });
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
      /уже идёт выкладка|release-target-busy/,
      "недоступная переходная запись должна блокировать цель fail-closed",
    );
  }
});

// ── PLUG-457/#669: цель выкладки резервируется только с ОБОИМИ ключами ──

const realCmd: CmdRunner = {
  run: async (file, args, o) => {
    try {
      const out = execFileSync(file, args, {
        cwd: o?.cwd, encoding: "utf8", input: o?.stdin,
      });
      return { exitCode: 0, stdout: out, stderr: "" };
    } catch (e: unknown) {
      const x = e as { status?: number; stdout?: string; stderr?: string };
      return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
    }
  },
};

function failOnDotGit(dotGit: string) {
  const mutable = fsp as unknown as {
    realpath: (path: string, ...rest: unknown[]) => Promise<string>;
  };
  const original = mutable.realpath;
  mutable.realpath = async (path, ...rest) => {
    if (path === dotGit) {
      const error = new Error("EIO: i/o error") as NodeJS.ErrnoException;
      error.code = "EIO";
      throw error;
    }
    return original(path, ...rest);
  };
  syncBuiltinESMExports();
  return () => {
    mutable.realpath = original;
    syncBuiltinESMExports();
  };
}

test("PLUG-457/#669: ошибка realpath .git — корень не подтверждён, выкладка не стартует", async () => {
  const { repo } = makeRepo();
  const dotGit = join(realpathSync(repo), ".git");

  // (1) Быстрый путь обычного репозитория: если realpath `.git` не удался,
  // корень НЕ подтверждён — возвращается отказ, а не успех без commonDir.
  const root = await resolveGitWorktreeRoot(realCmd, repo, {
    realpath: async (path) => {
      if (path === dotGit) return { ok: false as const };
      return { ok: true as const, value: realpathSync(path) };
    },
  });
  assert.equal(root.notRepo, false);
  assert.equal(root.failed, true);
  assert.equal(root.failureReason, "realpath-failed");
  assert.equal(root.repoRoot, undefined);
  assert.equal(root.commonDir, undefined);

  // (2) `runRelease` при уже занятой цели падает закрыто и не оставляет
  // вторую запись `auditing` с неподтверждённым `common_dir`.
  const { deps, store } = makeDeps(repo);
  const busy = store.insertRelease({
    taskKey: "PLUG-669A",
    projectId: "proj_main",
    coordinatorThreadId: "thr_669a",
    repoPath: repo,
    branch: "feat-x",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: realpathSync(repo),
    commonDir: dotGit,
    hostId: "host_test",
  });
  assert.equal(busy.status, "auditing");

  const restore = failOnDotGit(dotGit);
  try {
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
      (e: unknown) => {
        const code = (e as OrchestratorError).code;
        return code === "release-settings-unknown" || code === "release-refused";
      },
      "неподтверждённый commonDir должен отклонять выкладку fail-closed",
    );
  } finally {
    restore();
  }
  const rows = store.releasesByStatuses(["auditing"]);
  assert.equal(rows.length, 1, "вторая активная выкладка не создана");
  assert.equal(rows[0].common_dir, dotGit);
});

test("PLUG-457/#669: переходная запись без подтверждённого commonDir остаётся блокирующей", async () => {
  const a = makeRepo().repo;
  const bRoot = realpathSync(makeRepo().repo);
  const bDotGit = join(bRoot, ".git");
  const { deps, store } = makeDeps(a);
  store.insertRelease({
    taskKey: "PLUG-669B",
    projectId: "proj_main",
    coordinatorThreadId: "thr_669b",
    repoPath: bRoot,
    branch: "other",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: bRoot,
    hostId: null,
  });

  // Доступная копия переходной записи есть, но её `.git` не разрешается:
  // `commonDir` не подтверждён, значит чужую принадлежность доказать нельзя.
  const restore = failOnDotGit(bDotGit);
  try {
    await assert.rejects(
      runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
      (e: unknown) => (e as OrchestratorError).code === "release-target-busy",
      "переходная запись с неподтверждённым commonDir блокирует цель",
    );
  } finally {
    restore();
  }
});

// ── PLUG-457/#679: переходные записи — опрос PR без копии, fail-closed
//    уборка и postPublish при неподтверждённом рабочем корне ───────────

test("PLUG-457/#679: опрос GitHub PR работает после удаления копии переходной записи", async () => {
  const { repo } = makeRepo();
  const metaDir = makeTempDir("meta-");
  const deletedCopy = join(makeTempDir("gone-"), "wt");
  await fsp.rm(deletedCopy, { recursive: true, force: true });
  const oid = "a".repeat(40);
  const ghCalls: string[][] = [];
  const { deps, store, db } = makeDeps(repo, {
    ghCalls,
    ghFallback: (args) =>
      args[0] === "pr" && args[1] === "view"
        ? {
            exitCode: 0,
            stdout: JSON.stringify({
              state: "MERGED",
              mergeCommit: { oid },
            }),
            stderr: "",
          }
        : undefined,
  });
  const r = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: deletedCopy,
    branch: "feat-x",
    targetAction: "pr",
    targetBranch: "main",
    settingsProjectId: "proj_main",
    repoRoot: metaDir,
    hostId: null,
  });
  store.updateRelease(r.id, {
    status: "published",
    prUrl: "https://example.test/pr/99",
    publishedSha: "b".repeat(40),
  });
  store.initPrTracking(r.id);
  // Итоговая строка уже доставлена — насос не пересобирает публикацию.
  db.prepare("UPDATE releases SET notified_at = ? WHERE id = ?").run(
    Date.now(),
    r.id,
  );

  await pumpReleases(deps);

  const fresh = store.getRelease(r.id)!;
  assert.equal(fresh.pr_state, "merged", "влитие PR зафиксировано");
  assert.equal(fresh.pr_merge_sha, oid);
  assert.equal(fresh.pr_error_count, 0, "опрос не спотыкается об удалённую копию");
  assert.ok(
    ghCalls.some((c) => c[0] === "pr" && c[1] === "view"),
    "gh pr view выполнен по URL без рабочего каталога",
  );
});

test("PLUG-457/#679: уборка и postPublish переходной записи без копии — fail-closed", async () => {
  const { repo } = makeRepo();
  const metaDir = makeTempDir("meta-");
  const deletedCopy = join(makeTempDir("gone-"), "wt");
  await fsp.rm(deletedCopy, { recursive: true, force: true });
  const cfg = (postPublish?: unknown) =>
    JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" }, checks: [] },
      projects: { proj_main: postPublish ? { postPublish } : {} },
    });

  // 1) Уборка копий: подтвердить корень нельзя — уборщик не вызывается,
  //    причина приходит второй строкой (r11.39); прежний repo_root (metaDir) не уходит.
  {
    const { deps, store, sent, db } = makeDeps(repo, {
      releaseText: cfg(),
    });
    const cleanupCalls: string[] = [];
    const deps2 = {
      ...deps,
      taskCleanup: async (a: { repoPath: string }) => {
        cleanupCalls.push(a.repoPath);
        return {
          blocked: undefined,
          envsRemoved: 0,
          branchesRemoved: 0,
          threadsArchived: 0,
          rescued: 0,
          kept: [],
        };
      },
    };
    const r = store.insertRelease({
      taskKey: "PLUG-1",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: deletedCopy,
      branch: "feat-x",
      targetAction: "pr",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: metaDir,
      hostId: null,
    });
    store.updateRelease(r.id, {
      status: "published",
      prUrl: "https://example.test/pr/98",
      publishedSha: "c".repeat(40),
    });
    store.initPrTracking(r.id);
    store.setPrMergeSha(r.id, "c".repeat(40));
    store.transitionPrState(r.id, ["open"], "merging");
    db.prepare("UPDATE releases SET notified_at = ? WHERE id = ?").run(
      Date.now(),
      r.id,
    );

    await pumpReleases(deps2);

    assert.deepEqual(
      cleanupCalls,
      [],
      "уборщик не получил неподтверждённый рабочий корень",
    );
    const line = sent.find((m) => /влит/.test(m));
    assert.ok(line, `итог влития отправлен: ${JSON.stringify(sent)}`);
    assert.doesNotMatch(line!, /очистка задачи|уборка копий/);
    for (let i = 0; i < 200 && sent.length < 2; i += 1) {
      await new Promise((r2) => setTimeout(r2, 5));
    }
    const second = sent.find((m) => /уборка копий пропущена/.test(m));
    assert.ok(second, `причина — второй строкой: ${JSON.stringify(sent)}`);
    assert.ok(
      !sent.some((m) => m.includes(metaDir)),
      "каталог метаданных переходной записи не попал в строки",
    );
  }

  // 2) runPostPublish: команды не запускаются, итог — repoRootUnconfirmed.
  {
    const { deps, store } = makeDeps(repo, {
      releaseText: cfg({
        on: "published",
        commands: [{ name: "deploy", argv: ["/bin/true"] }],
      }),
    });
    const r = store.insertRelease({
      taskKey: "PLUG-1",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      repoPath: deletedCopy,
      branch: "feat-x",
      targetAction: "pr",
      targetBranch: "main",
      settingsProjectId: "proj_main",
      repoRoot: metaDir,
      hostId: null,
    });
    store.updateRelease(r.id, {
      status: "published",
      prUrl: "https://example.test/pr/97",
      publishedSha: "d".repeat(40),
    });
    const row = store.getRelease(r.id)!;

    const pp = await runPostPublish(deps, row, "release.published");

    assert.equal(pp.done, true);
    assert.match(
      pp.summary ?? "",
      /рабочий корень репозитория копии не подтверждён/,
    );
    assert.equal(
      store.commandRunsByGroup(`pp:${r.id}`).length,
      0,
      "команды postPublish не запускаются до подтверждения корня",
    );
  }
});

// ── PLUG-457/#680: переходная запись без settings_project_id и удалённой
//    копией — проект настройки не определяется, счётчик ошибок растёт
//    без вызова `gh` до `prErrorLimit` ─────────────────────────────────

test("PLUG-457/#680: переходная запись без settings_project_id и с удалённой копией — gh не вызывается до лимита", async () => {
  const { repo } = makeRepo();
  const deletedCopy = join(makeTempDir("gone-"), "wt");
  await fsp.rm(deletedCopy, { recursive: true, force: true });
  const ghCalls: string[][] = [];
  const { deps, store, sent, db } = makeDeps(repo, {
    ghCalls,
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "pr", branch: "main" }, checks: [] },
      projects: { proj_main: {} },
    }),
  });
  let now = Date.now();
  deps.now = () => now;
  const r = store.insertRelease({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    repoPath: deletedCopy,
    branch: "feat-x",
    targetAction: "pr",
    targetBranch: "main",
    repoRoot: null,
    hostId: null,
  });
  assert.equal(
    store.getRelease(r.id)!.settings_project_id,
    null,
    "переходная запись без settings_project_id",
  );
  store.updateRelease(r.id, {
    status: "published",
    prUrl: "https://example.test/pr/100",
    publishedSha: "b".repeat(40),
  });
  store.initPrTracking(r.id);
  db.prepare("UPDATE releases SET notified_at = ? WHERE id = ?").run(now, r.id);

  // Такт 1: удалённая копия не даёт определить проект настройки — ошибка
  // счётчика, `gh` не вызывается, слежение продолжается.
  await pumpReleases(deps);
  let row = store.getRelease(r.id)!;
  assert.equal(ghCalls.length, 0, "gh не вызывался без проекта настройки");
  assert.equal(row.pr_error_count, 1);
  assert.equal(row.pr_state, "open");

  // Проект настройки не определился, поэтому действуют дефолтные
  // таймауты §18.5: опрос раз в 5 минут, лимит ошибок 3. Такт 2 — вторая
  // ошибка, слежение продолжается.
  now += 6 * 60_000;
  await pumpReleases(deps);
  row = store.getRelease(r.id)!;
  assert.equal(ghCalls.length, 0, "gh не вызывался и на такте 2");
  assert.equal(row.pr_error_count, 2);
  assert.equal(row.pr_state, "open");

  // Такт 3: лимит достигнут — слежение остановлено и отправлена одна
  // строка «слежение за PR невозможно».
  now += 6 * 60_000;
  await pumpReleases(deps);
  row = store.getRelease(r.id)!;
  assert.equal(ghCalls.length, 0, "gh не вызывался и на такте 3");
  assert.equal(row.pr_error_count, 3);
  assert.equal(row.pr_state, "error");
  assert.ok(
    sent.some((m) => /слежение за PR .* невозможно:/.test(m)),
    `уведомление отправлено: ${JSON.stringify(sent)}`,
  );
});


// ── r11.21 (PLUG-466): fail-closed repository visibility ──────────────

/** A cmd fake for `resolveEffectiveReleasePublic`: `origin` answer and
 * the `gh repo view` answer; every call is recorded. */
function visCmd(opts: {
  origin?: { exitCode: number; stdout: string };
  gh?: { exitCode: number; stdout: string; timedOut?: boolean } | "throw";
}): { cmd: CmdRunner; calls: { file: string; args: string[]; timeoutMs?: number }[] } {
  const calls: { file: string; args: string[]; timeoutMs?: number }[] = [];
  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      calls.push({ file, args, timeoutMs: o?.timeoutMs });
      if (file === "git") {
        return { stderr: "", ...(opts.origin ?? { exitCode: 2, stdout: "" }) };
      }
      if (file === "gh") {
        if (opts.gh === "throw") throw new Error("spawn gh ENOENT");
        return { stderr: "", ...(opts.gh ?? { exitCode: 1, stdout: "" }) };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  };
  return { cmd, calls };
}

const GH_ORIGIN = { exitCode: 0, stdout: "git@github.com:example/infra.git\n" };

test("PLUG-466: parseGithubOrigin — HTTPS, scp-SSH, ssh:// and non-GitHub", () => {
  for (const url of [
    "https://github.com/example/infra",
    "https://github.com/example/infra.git",
    "git@github.com:example/infra.git",
    "ssh://git@github.com/example/infra.git",
  ]) {
    assert.deepEqual(parseGithubOrigin(url), { owner: "example", repo: "infra" }, url);
  }
  assert.equal(parseGithubOrigin("https://gitlab.com/example/infra.git"), null);
  assert.equal(parseGithubOrigin("/srv/git/infra.git"), null);
  assert.equal(parseGithubOrigin(""), null);
  assert.equal(parseGithubOrigin(null), null);
});

test("PLUG-466: own.public true/false wins without probing origin or gh", async () => {
  for (const [ownPublic, want] of [
    [true, { effectivePublic: true, source: "config", detail: "explicit-public" }],
    [false, { effectivePublic: false, source: "config", detail: "explicit-private" }],
  ] as const) {
    const { cmd, calls } = visCmd({ origin: GH_ORIGIN, gh: { exitCode: 0, stdout: '{"isPrivate":true}' } });
    assert.deepEqual(
      await resolveEffectiveReleasePublic({ project: { ownPublic }, cmd, repoRoot: "/r" }),
      want,
    );
    assert.equal(calls.length, 0);
  }
});

test("PLUG-466: gh isPrivate true → confirmed private (github), gh args and 10 s timeout", async () => {
  const { cmd, calls } = visCmd({ origin: GH_ORIGIN, gh: { exitCode: 0, stdout: '{"isPrivate":true}\n' } });
  assert.deepEqual(
    await resolveEffectiveReleasePublic({ project: {}, cmd, repoRoot: "/r" }),
    { effectivePublic: false, source: "github", detail: "github-private" },
  );
  const gh = calls.find((c) => c.file === "gh")!;
  assert.deepEqual(gh.args, ["repo", "view", "example/infra", "--json", "isPrivate"]);
  assert.equal(gh.timeoutMs, 10_000);
  // a given originUrl skips the git probe
  const v = visCmd({ gh: { exitCode: 0, stdout: '{"isPrivate":true}' } });
  assert.equal(
    (await resolveEffectiveReleasePublic({
      project: {}, cmd: v.cmd, repoRoot: "/r",
      originUrl: "https://github.com/example/infra.git",
    })).effectivePublic,
    false,
  );
  assert.ok(!v.calls.some((c) => c.file === "git"));
});

test("PLUG-466: gh isPrivate false → public (github)", async () => {
  const { cmd } = visCmd({ origin: GH_ORIGIN, gh: { exitCode: 0, stdout: '{"isPrivate":false}' } });
  assert.deepEqual(
    await resolveEffectiveReleasePublic({ project: {}, cmd, repoRoot: "/r" }),
    { effectivePublic: true, source: "github", detail: "github-public" },
  );
});

test("PLUG-466: gh error, timeout, bad JSON, no isPrivate, non-GitHub or no origin → fail-closed public", async () => {
  const closed = { effectivePublic: true, source: "fail-closed", detail: "unconfirmed-default-public" };
  const cases: Parameters<typeof visCmd>[0][] = [
    { origin: GH_ORIGIN, gh: { exitCode: 1, stdout: "" } },
    { origin: GH_ORIGIN, gh: { exitCode: 0, stdout: '{"isPrivate":true}', timedOut: true } },
    { origin: GH_ORIGIN, gh: { exitCode: 0, stdout: "not json" } },
    { origin: GH_ORIGIN, gh: { exitCode: 0, stdout: "{}" } },
    { origin: GH_ORIGIN, gh: { exitCode: 0, stdout: '{"isPrivate":"true"}' } },
    { origin: GH_ORIGIN, gh: "throw" },
    { origin: { exitCode: 0, stdout: "https://gitlab.com/example/infra.git" }, gh: { exitCode: 0, stdout: '{"isPrivate":true}' } },
    { origin: { exitCode: 2, stdout: "" }, gh: { exitCode: 0, stdout: '{"isPrivate":true}' } },
  ];
  for (const c of cases) {
    const { cmd } = visCmd(c);
    assert.deepEqual(
      await resolveEffectiveReleasePublic({ project: {}, cmd, repoRoot: "/r" }),
      closed,
      JSON.stringify(c),
    );
  }
});

test("PLUG-466: ownPublic/ownLeaks come only from the project layer; effective leaks per visibility", () => {
  const cfg = parseReleaseConfig(JSON.stringify({
    defaults: { public: false, leaks: { machine: "warn", bbIds: "warn" } },
    projects: {
      proj_new: {},
      proj_priv: { public: false },
      proj_own: { leaks: { machine: "warn" } },
    },
  })).config!;
  const fresh = resolveProject(cfg, "proj_new");
  assert.equal(fresh.ownPublic, undefined, "defaults.public is not ownPublic");
  assert.equal(fresh.ownLeaks, undefined, "defaults.leaks are not ownLeaks");
  assert.equal(fresh.leaks.machine, "warn", "plain resolveProject stays compatible");
  // fail-closed / github-public: defaults.leaks never weaken a public repo
  const pub = applyEffectiveReleasePublic(fresh, { effectivePublic: true });
  assert.equal(pub.leaks.machine, "block");
  assert.equal(pub.leaks.bbIds, "block");
  assert.equal(pub.public, true);
  // confirmed private: own ?? defaults ?? warn
  const priv = applyEffectiveReleasePublic(fresh, { effectivePublic: false });
  assert.equal(priv.leaks.machine, "warn");
  assert.equal(priv.leaks.bbIds, "warn");
  assert.equal(resolveProject(cfg, "proj_priv").ownPublic, false);
  // an explicit own leaks key wins even for a public repo
  const own = resolveProject(cfg, "proj_own");
  assert.deepEqual(own.ownLeaks, { machine: "warn" });
  const ownPub = applyEffectiveReleasePublic(own, { effectivePublic: true });
  assert.equal(ownPub.leaks.machine, "warn");
  assert.equal(ownPub.leaks.bbIds, "block");
  // defaults.public:true without leaks no longer bakes block into a
  // github-confirmed private repo
  const cfg2 = parseReleaseConfig(JSON.stringify({
    defaults: { public: true }, projects: { proj_x: {} },
  })).config!;
  const x = applyEffectiveReleasePublic(resolveProject(cfg2, "proj_x"), { effectivePublic: false });
  assert.equal(x.leaks.machine, "warn");
  assert.equal(x.leaks.bbIds, "warn");
});

const PRIVATE_DEFAULTS_CFG = (own: Record<string, unknown>) => JSON.stringify({
  commitIdentity: "repo",
  defaults: {
    target: { action: "push", branch: "main" },
    checks: [],
    public: false,
    leaks: { machine: "warn", bbIds: "warn" },
  },
  projects: { proj_main: own },
});

function commitMachinePath(repo: string): void {
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/leak.txt"), `build in ${LEAK_HOME_PATH}\n`);
  gitR(repo, ["add", "."]);
  gitR(repo, ["commit", "-m", "chore: paths"]);
}

test("PLUG-466 step 4: unconfirmed repo without own.public → machine block despite defaults public:false/warn", async () => {
  const { repo } = makeRepo();
  commitMachinePath(repo);
  const { deps } = makeDeps(repo, { releaseText: PRIVATE_DEFAULTS_CFG({}) });
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, deps),
    (e: unknown) =>
      (e as OrchestratorError).code === "release-refused" &&
      (e as Error).message.includes("src/leak.txt"),
  );
});

test("PLUG-466 step 4: own.leaks.machine warn or own.public false → machine stays a warning", async () => {
  for (const own of [{ leaks: { machine: "warn" } }, { public: false }]) {
    const { repo } = makeRepo();
    commitMachinePath(repo);
    const { deps } = makeDeps(repo, { releaseText: PRIVATE_DEFAULTS_CFG(own) });
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.equal(res.status, "auditing", JSON.stringify(own));
  }
});

function seedPublishing(store: DelegationStore, repo: string): void {
  const headSha = gitR(repo, ["rev-parse", "HEAD"]);
  const r = store.insertRelease({
    taskKey: "PLUG-1", projectId: "proj_main",
    coordinatorThreadId: "thr_coord", repoPath: repo, branch: "feat-x",
    targetAction: "push", targetBranch: "main",
  });
  store.updateRelease(r.id, {
    status: "publishing",
    headSha,
    remoteBaseSha: gitR(repo, ["rev-parse", "origin/main"]),
  });
}

test("PLUG-466 step 7: post-check applies step 4's fail-closed rules (no stored visibility → resolved anew)", async () => {
  const { repo } = makeRepo();
  commitMachinePath(repo);
  const { deps, store, sent } = makeDeps(repo, { releaseText: PRIVATE_DEFAULTS_CFG({}) });
  seedPublishing(store, repo);
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  const msg = sent.find((m) => m.includes("повторный скан"));
  assert.ok(msg, `expected a fail-closed rescan finding, got: ${JSON.stringify(sent)}`);
  assert.ok(msg.includes("src/leak.txt"));
});

test("PLUG-466 step 7: confirmed private (own.public false) keeps warn — no rescan blocker", async () => {
  const { repo } = makeRepo();
  commitMachinePath(repo);
  const { deps, store, sent } = makeDeps(repo, {
    releaseText: PRIVATE_DEFAULTS_CFG({ public: false }),
  });
  seedPublishing(store, repo);
  const s = await pumpReleases(deps);
  assert.equal(s.published, 1);
  assert.ok(
    !sent.some((m) => m.includes("повторный скан")),
    `unexpected rescan finding: ${JSON.stringify(sent)}`,
  );
});

async function packetHeader(
  releaseText: string,
  opts: { lang?: "ru" | "en"; ghPrivate?: boolean } = {},
): Promise<string> {
  const { repo } = makeRepo();
  const { deps } = makeDeps(repo, { releaseText });
  if (opts.lang) deps.t = createT(opts.lang);
  if (opts.ghPrivate !== undefined) {
    // the copy's origin as GitHub for the visibility probe only — the
    // fetch/push paths keep the real local remote.
    const inner = deps.cmd;
    deps.cmd = {
      run: async (file, args, o) => {
        if (file === "git" && args.join(" ") === `-C ${repo} remote get-url origin` && o?.timeoutMs === 15_000) {
          return { exitCode: 0, stdout: "https://github.com/example/infra.git\n", stderr: "" };
        }
        if (file === "gh" && args[0] === "repo" && args[1] === "view") {
          return { exitCode: 0, stdout: JSON.stringify({ isPrivate: opts.ghPrivate }), stderr: "" };
        }
        return inner.run(file, args, o);
      },
    };
    (deps.stepsDeps as { cmd?: unknown }).cmd = deps.cmd;
  }
  const pktDir = mkdtempSync(join(tmpdir(), "pkt-vis-"));
  deps.packetDir = () => pktDir;
  // the packet is written at step 5 before the audit dispatch — a
  // dispatch refusal of the faked GitHub origin does not matter here.
  await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).catch(() => null);
  const file = readdirSync(pktDir).find((f) => /^release-\d+-audit\.md$/.test(f));
  assert.ok(file, "audit packet written");
  const packet = readFileSync(join(pktDir, file), "utf8");
  return packet.split("\n").find((l) => /^- (Видимость репозитория|Repository visibility):/.test(l)) ?? "";
}

test("PLUG-466 step 5: audit packet header — status, source and effective leaks", async () => {
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({})),
    "- Видимость репозитория: публичный (источник: fail-closed); leaks.machine=block, leaks.bbIds=block",
  );
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({ public: true })),
    "- Видимость репозитория: публичный (источник: config); leaks.machine=block, leaks.bbIds=block",
  );
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({ public: false, leaks: { bbIds: "block" } })),
    "- Видимость репозитория: подтверждённо приватный (источник: config); leaks.machine=warn, leaks.bbIds=block",
  );
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({}), { ghPrivate: true }),
    "- Видимость репозитория: подтверждённо приватный (источник: github); leaks.machine=warn, leaks.bbIds=warn",
  );
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({}), { ghPrivate: false }),
    "- Видимость репозитория: публичный (источник: github); leaks.machine=block, leaks.bbIds=block",
  );
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({}), { lang: "en" }),
    "- Repository visibility: public (source: fail-closed); leaks.machine=block, leaks.bbIds=block",
  );
  assert.equal(
    await packetHeader(PRIVATE_DEFAULTS_CFG({ public: false }), { lang: "en" }),
    "- Repository visibility: confirmed private (source: config); leaks.machine=warn, leaks.bbIds=warn",
  );
});

test("§37.14: release on empty origin refuses with remote-empty before creating release row or token", async () => {
  const base = makeTempDir("rel-empty-");
  const origin = join(base, "empty.git");
  const repo = join(base, "wt");
  execFileSync("git", ["init", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "feat-x", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Agent"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "agent@x.io"]);
  writeFileSync(join(repo, "README.md"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "feat: x"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);

  const { deps, store, db, tmp } = makeDeps(repo);
  const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
    () => null,
    (e) => e as OrchestratorError,
  );
  assert.equal(err?.code, "remote-empty");
  assert.match(err?.hint ?? "", /bootstrap/);
  assert.doesNotMatch(err?.hint ?? "", /--no-verify/);
  assert.equal((db.prepare("SELECT COUNT(*) as c FROM releases").get() as { c: number }).c, 0);
  assert.deepEqual(readdirSync(tmp).filter((f) => f.startsWith("push-token")), []);
  assert.equal(store.releasesByStatuses(["pending", "scan", "audit", "published"]).length, 0);
});

test("§37.11 / §37.12 / §37.14: release blocks unsafe .gitattributes, evil merge, and core.bigFileThreshold=1 hides nothing in step 5 or step 7", async () => {
  // 1) Unsafe .gitattributes + secret -> release-refused before audit packet or auditor spawn
  {
    const { repo } = makeRepo();
    writeFileSync(join(repo, ".gitattributes"), "* -diff\n");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs/a.md"), `k=${LEAK_GHP_SECRET}\n`);
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "unsafe attr"]);
    const pktDir = mkdtempSync(join(tmpdir(), "pkt-unsafe-"));
    const { deps, spawnCalls } = makeDeps(repo);
    deps.packetDir = () => pktDir;
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /gitattributes-unsafe/);
    assert.equal(readdirSync(pktDir).length, 0);
    assert.equal(spawnCalls.length, 0);
  }

  // 2) core.bigFileThreshold=1: step 5 audit packet carries real diff lines, AND step 7 catches post-audit info/attributes hiding
  {
    const { repo } = makeRepo();
    execFileSync("git", ["-C", repo, "config", "core.bigFileThreshold", "1"]);
    const pktDir = mkdtempSync(join(tmpdir(), "pkt-bft-"));
    const { deps, store, sent } = makeDeps(repo, { auditVerdict: '{"verdict":"APPROVE","findings":[]}' });
    deps.packetDir = () => pktDir;
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    const pktFile = readdirSync(pktDir).find((f) => /^release-\d+-audit\.md$/.test(f))!;
    const packet = readFileSync(join(pktDir, pktFile), "utf8");
    assert.match(packet, /\+hello/);
    assert.doesNotMatch(packet, /Binary files/);

    // Now poison info/attributes before step 7 post-publish scan -> step 7 rescan reports attribute-hides-content!
    mkdirSync(join(repo, ".git/info"), { recursive: true });
    writeFileSync(join(repo, ".git/info/attributes"), "* -diff\n");
    const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
    store.setStatus(audit.id, "done");
    const step7 = await pumpReleases(deps);
    assert.equal(step7.published, 1);
    assert.ok(sent.some((m) => m.includes("attribute-hides-content")), `expected step 7 rescan alert, got: ${JSON.stringify(sent)}`);
  }

  // 3) Evil merge resolution secret deleted before HEAD -> refused before step 5
  {
    const { repo } = makeRepo();
    const baseRev = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "side", baseRev]);
    writeFileSync(join(repo, "s.txt"), "s\n");
    execFileSync("git", ["-C", repo, "add", "s.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "side"]);
    execFileSync("git", ["-C", repo, "checkout", "-q", "feat-x"]);
    execFileSync("git", ["-C", repo, "merge", "--no-commit", "--no-ff", "side"]);
    writeFileSync(join(repo, "evil.md"), `k=${LEAK_GHP_SECRET}\n`);
    execFileSync("git", ["-C", repo, "add", "evil.md"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "evil merge"]);
    execFileSync("git", ["-C", repo, "rm", "-q", "evil.md"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "drop evil"]);

    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /evil\.md/);
    assert.equal(spawnCalls.length, 0);
  }
});

test("§37.12 / PLUG-478: commitRange and release step 4/7 structurally parse git cat-file commit across \\x1e, \\x1f, and control bytes in author/committer", async () => {
  // 1) commitRange preserves \\x1e and \\x1f in body and control bytes in author/committer without truncation or field shifting
  {
    const { repo } = makeRepo();
    const baseRev = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    const sha1 = execFileSync(
      "git",
      ["-C", repo, "commit-tree", tree, "-p", baseRev, "-m", `clean\n\x1einjected\n${LEAK_PERSONAL_EMAIL}\n\x1f${LEAK_HOME_PATH}`],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Agent\x1eEvil",
          GIT_AUTHOR_EMAIL: "agent@x.io",
          GIT_COMMITTER_NAME: "Agent\x1fEvil",
          GIT_COMMITTER_EMAIL: LEAK_PERSONAL_EMAIL,
        },
      },
    ).trim();
    execFileSync("git", ["-C", repo, "update-ref", "refs/heads/feat-x", sha1]);
    const { deps } = makeDeps(repo);
    const commits = await commitRange(deps, repo, baseRev, sha1);
    const found = commits.find((c) => c.sha === sha1);
    assert.ok(found, "commit with \\x1e in author and body must not be skipped");
    assert.equal(found!.authorName, "Agent\x1eEvil");
    assert.equal(found!.authorEmail, "agent@x.io");
    assert.equal(found!.committerName, "Agent\x1fEvil");
    assert.equal(found!.committerEmail, LEAK_PERSONAL_EMAIL);
    assert.ok(found!.body.includes(LEAK_PERSONAL_EMAIL));
    assert.ok(found!.body.includes(LEAK_HOME_PATH));
  }

  // 2) Step 4 refuses commit with personal email hidden after \\x1e in message (even with matching author/committer)
  {
    const { repo } = makeRepo();
    execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", `clean subject\n\x1einjected\n${LEAK_PERSONAL_EMAIL}`]);
    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /personal-email/);
    assert.equal(spawnCalls.length, 0);
  }

  // 3) Step 4 refuses commit with control byte in author/committer + personal email (no silent skip or field shift)
  {
    const { repo } = makeRepo();
    const headRev = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    const badSha = execFileSync(
      "git",
      ["-C", repo, "commit-tree", tree, "-p", headRev, "-m", `clean\n\x1f${LEAK_HOME_PATH}`],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Agent\x1fSpoof",
          GIT_AUTHOR_EMAIL: LEAK_PERSONAL_EMAIL,
          GIT_COMMITTER_NAME: "Agent\x1eSpoof",
          GIT_COMMITTER_EMAIL: "agent@x.io",
        },
      },
    ).trim();
    execFileSync("git", ["-C", repo, "update-ref", "refs/heads/feat-x", badSha]);
    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /commit-identity/);
    assert.match(err?.message ?? "", /home-path/);
    assert.equal(spawnCalls.length, 0);
  }

  // 4) Malformed cat-file commit fails closed with scan-failed (never skipped)
  {
    const { repo } = makeRepo();
    const baseRev = execFileSync("git", ["-C", repo, "rev-parse", "origin/main"], { encoding: "utf8" }).trim();
    const headRev = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const badCmd: CmdRunner = {
      async run(file, args) {
        if (file === "git" && args.includes("cat-file") && args.includes("commit")) {
          return { exitCode: 0, stdout: "tree " + "a".repeat(40) + "\nno-blank-line", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: `${headRev}\n`, stderr: "", timedOut: false };
      },
    };
    await assert.rejects(
      commitRange({ cmd: badCmd }, repo, baseRev, headRev),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );
  }
});

test("§37.12 / PLUG-478: step 4 & step 7 reject non-ASCII-compatible commit encoding (UTF-16LE) and catch typechange T hidden by -diff", async () => {
  // 1) Step 4 refuses commit with i18n.commitEncoding=UTF-16LE + even-length ASCII body + personal email + /home path
  {
    const { repo } = makeRepo();
    writeFileSync(join(repo, "clean.txt"), "ok\n");
    execFileSync("git", ["-C", repo, "add", "clean.txt"]);
    let msg = `fix ${LEAK_PERSONAL_EMAIL} ${LEAK_HOME_PATH}`;
    if ((Buffer.byteLength(msg, "utf8") + 1) % 2 !== 0) msg += "x";
    execFileSync("git", ["-C", repo, "-c", "i18n.commitEncoding=UTF-16LE", "commit", "-q", "-m", msg]);
    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "scan-failed");
    assert.match(err?.message ?? "", /encoding/i);
    assert.equal(spawnCalls.length, 0);
  }

  // 2) Step 7 (rescan) catches UTF-16LE commit in pushed range (never silent)
  {
    const { repo } = makeRepo();
    const { deps, store, sent } = makeDeps(repo, { auditVerdict: '{"verdict":"APPROVE","findings":[]}' });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);

    // Inject a commit with i18n.commitEncoding=UTF-16LE into the pushed range before step 7 rescan
    const featHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    let msg = `note ${LEAK_PERSONAL_EMAIL} ${LEAK_HOME_PATH}`;
    if ((Buffer.byteLength(msg, "utf8") + 1) % 2 !== 0) msg += "x";
    const badSha = execFileSync(
      "git",
      ["-C", repo, "-c", "i18n.commitEncoding=UTF-16LE", "commit-tree", tree, "-p", featHead, "-m", msg],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Agent",
          GIT_AUTHOR_EMAIL: "agent@x.io",
          GIT_COMMITTER_NAME: "Agent",
          GIT_COMMITTER_EMAIL: "agent@x.io",
        },
      },
    ).trim();
    execFileSync("git", ["-C", repo, "update-ref", "refs/heads/feat-x", badSha]);
    const rel = store.releasesByStatuses(["auditing"])[0]!;
    store.updateRelease(rel.id, { headSha: badSha });

    const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
    store.setStatus(audit.id, "done");
    const step7 = await pumpReleases(deps);
    assert.equal(step7.published, 1);
    assert.ok(
      sent.some((m) => /encoding|scan-failed/i.test(m)),
      `expected step 7 rescan failure alert for UTF-16LE encoding, got: ${JSON.stringify(sent)}`,
    );
  }

  // 3) Step 4 refuses regular -> symlink -> regular with secret -> deleted + info/attributes '* -diff'
  {
    const { repo } = makeRepo();
    writeFileSync(join(repo, "t.txt"), "init\n");
    execFileSync("git", ["-C", repo, "add", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add t.txt"]);
    rmSync(join(repo, "t.txt"));
    symlinkSync("target.txt", join(repo, "t.txt"));
    execFileSync("git", ["-C", repo, "add", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "to symlink"]);
    rmSync(join(repo, "t.txt"));
    writeFileSync(join(repo, "t.txt"), `k=${LEAK_GHP_SECRET}\n`);
    execFileSync("git", ["-C", repo, "add", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "back to regular with secret"]);
    rmSync(join(repo, "t.txt"));
    execFileSync("git", ["-C", repo, "rm", "-q", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "delete t.txt"]);

    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "* -diff\n");

    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /attribute-hides-content/);
    assert.match(err?.message ?? "", /patch-hides-content/);
    assert.equal(spawnCalls.length, 0);
  }

  // 4) Step 7 (rescan) catches typechange T hidden by info/attributes '* -diff'
  {
    const { repo } = makeRepo();
    writeFileSync(join(repo, "t.txt"), "init\n");
    execFileSync("git", ["-C", repo, "add", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add t.txt"]);
    rmSync(join(repo, "t.txt"));
    symlinkSync("target.txt", join(repo, "t.txt"));
    execFileSync("git", ["-C", repo, "add", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "to symlink"]);
    rmSync(join(repo, "t.txt"));
    writeFileSync(join(repo, "t.txt"), "clean back to regular\n");
    execFileSync("git", ["-C", repo, "add", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "back to regular clean"]);
    rmSync(join(repo, "t.txt"));
    execFileSync("git", ["-C", repo, "rm", "-q", "t.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "delete t.txt"]);

    const { deps, store, sent } = makeDeps(repo, { auditVerdict: '{"verdict":"APPROVE","findings":[]}' });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);

    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "* -diff\n");

    const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
    store.setStatus(audit.id, "done");
    const step7 = await pumpReleases(deps);
    assert.equal(step7.published, 1);
    assert.ok(
      sent.some((m) => m.includes("attribute-hides-content") && m.includes("patch-hides-content")),
      `expected step 7 rescan alert for typechange T, got: ${JSON.stringify(sent)}`,
    );
  }

  // 5) Audit packet includes [raw-utf8] alongside decoded body for ASCII-compatible non-UTF-8 encoding
  {
    const { repo } = makeRepo();
    const pktDir = mkdtempSync(join(tmpdir(), "pkt-enc-"));
    const { deps } = makeDeps(repo);
    deps.packetDir = () => pktDir;
    const headRev = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const pkt = await writeAuditPacket(deps, {
      release: { id: 99 } as any,
      baseSha: "a".repeat(40),
      headSha: headRev,
      commits: [
        {
          sha: headRev,
          authorName: "Agent",
          authorEmail: "agent@x.io",
          committerName: "Agent",
          committerEmail: "agent@x.io",
          body: "decoded text",
          rawBody: "raw utf8 text",
        },
      ],
      changed: [],
      diff: "",
      docs: [],
      findings: [],
      effectivePublic: true,
      visibilitySource: "fail-closed",
      leaks: { machine: "block", bbIds: "block" },
    });
    const pktBody = readFileSync(pkt.path, "utf8");
    assert.match(pktBody, /decoded text/);
    assert.match(pktBody, /\[raw-utf8\]/);
    assert.match(pktBody, /raw utf8 text/);
  }
});

// ── PLUG-537 (ADR-0079, §40): indexed terminal-release cleanup in pumpReleases ──

function makePlug537Db(): { db: Database.Database; store: DelegationStore } {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function seedPlug537ConfirmedHistory(
  db: Database.Database,
  store: DelegationStore,
  count: number,
  nowMs: number,
): void {
  const terminalStatuses = ["published", "failed", "rejected"] as const;
  const otherLevels = ["simple", "medium", "complex", "review", "spec"] as const;
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const taskKey = `HIST-${i + 1}`;
      const status = terminalStatuses[i % terminalStatuses.length]!;
      for (let j = 0; j < 5; j++) {
        const d = store.insert({
          taskKey,
          projectId: "proj_m",
          coordinatorThreadId: "thr_c",
          level: otherLevels[j]!,
          route: "r",
          preset: "p",
          provider: "p",
        });
        store.setThreadInfo(d.id, `t_h_${i}_${j}`);
        store.setStatus(d.id, "done");
      }
      let rootId: number | null = null;
      let leafId: number | null = null;
      for (let a = 0; a < 3; a++) {
        const d = store.insert({
          taskKey,
          projectId: "proj_m",
          coordinatorThreadId: "thr_c",
          level: "release-audit",
          route: "ra",
          preset: "ra",
          provider: "p",
        });
        if (rootId === null) rootId = d.id;
        if (leafId !== null) {
          db.prepare(`UPDATE delegations SET reissue_of = ? WHERE id = ?`).run(leafId, d.id);
        }
        leafId = d.id;
        store.setThreadInfo(d.id, `t_a_${i}_${a}`);
        store.setStatus(d.id, a < 2 ? "reissued" : "done");
        store.addSetupError(d.id, "stop-confirmed", "release-terminal");
      }
      const rel = store.insertRelease({
        taskKey,
        projectId: "proj_m",
        coordinatorThreadId: "thr_c",
        repoPath: "/tmp/plug537-repo",
        branch: `feat/h-${i}`,
        targetAction: "push",
        targetBranch: "main",
        now: nowMs,
      });
      store.updateRelease(rel.id, {
        status,
        auditRootDelegationId: rootId,
        auditDelegationId: leafId,
      });
      // Mark notice already delivered so pendingReleaseNotices() is empty.
      db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(nowMs, rel.id);
    }
  })();
}

function makePlug537PumpHarness(
  store: DelegationStore,
  opts: {
    nowMs: number;
    threadStatuses?: Map<string, string>;
    pendingRetries?: Map<string, unknown[]>;
    queuedMsgs?: Map<string, Array<{ id: string }>>;
    onGetThread?: (threadId: string) => string;
  },
) {
  const threadStatuses = opts.threadStatuses ?? new Map<string, string>();
  const pendingRetries = opts.pendingRetries ?? new Map<string, unknown[]>();
  const queuedMsgs = opts.queuedMsgs ?? new Map<string, Array<{ id: string }>>();
  const counts = {
    bbCli: 0,
    providerRetryCancel: [] as string[],
    queuedDeleted: [] as Array<{ threadId: string; id: string }>,
    threadsGet: [] as string[],
    threadsStop: [] as string[],
    killGroup: [] as number[],
  };

  const bbCli: BbCli = {
    run: async (args) => {
      counts.bbCli++;
      if (args[0] === "provider-retry" && args[1] === "status") {
        const tid = args[2]!;
        return ok(JSON.stringify({ retries: pendingRetries.get(tid) ?? [] }));
      }
      if (args[0] === "provider-retry" && args[1] === "cancel") {
        const tid = args[2]!;
        counts.providerRetryCancel.push(tid);
        pendingRetries.delete(tid);
        return ok(JSON.stringify({ ok: true }));
      }
      return ok();
    },
  };

  const threads: ReleaseThreads = {
    get: async ({ threadId }) => {
      counts.threadsGet.push(threadId);
      const st = opts.onGetThread
        ? opts.onGetThread(threadId)
        : (threadStatuses.get(threadId) ?? "idle");
      return { id: threadId, status: st };
    },
    output: async () => ({ output: null }),
    send: async () => ({}),
    events: { list: async () => [] },
  };

  const stepsDeps = {
    threads: {
      spawn: async () => ({ id: "t_unused" }),
      list: async () => [],
      update: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        counts.threadsStop.push(threadId);
        if (!opts.onGetThread) threadStatuses.set(threadId, "idle");
        return {};
      },
      updatePluginMetadata: async () => ({}),
      queuedMessages: {
        list: async ({ threadId }: { threadId: string }) => [
          ...(queuedMsgs.get(threadId) ?? []),
        ],
        delete: async ({
          threadId,
          queuedMessageId,
        }: {
          threadId: string;
          queuedMessageId: string;
        }) => {
          counts.queuedDeleted.push({ threadId, id: queuedMessageId });
          const cur = queuedMsgs.get(threadId) ?? [];
          queuedMsgs.set(
            threadId,
            cur.filter((m) => m.id !== queuedMessageId),
          );
          return {};
        },
      },
    },
    bbCli,
  } as unknown as ReleaseDeps["stepsDeps"];

  const deps: ReleaseDeps = {
    store,
    bbCli,
    threads,
    stepsDeps,
    loadPolicy: async () => parsePolicy(POLICY, new Set(["ra"])),
    loadReleaseConfig: () => parseReleaseConfig(RELEASE_CFG),
    cmd: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
    },
    hooksDir: () => "/tmp/plug537-hooks",
    packetDir: () => "/tmp/plug537-packets",
    enqueue: async (fn) => fn(),
    now: () => opts.nowMs,
    alive: () => false,
    killGroup: (pgid) => {
      counts.killGroup.push(pgid);
    },
    procStart: () => null,
    groupBelongsToCwd: () => false,
    sleep: async () => {},
    killGraceMs: 1,
    log: { warn: () => {}, info: () => {} },
  };
  return { deps, counts };
}

function seedPlug537FourCases(
  db: Database.Database,
  store: DelegationStore,
  nowMs: number,
) {
  // (a) running release-audit with thread_id
  const delA = store.insert({
    taskKey: "CASE-A",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setThreadInfo(delA.id, "t_case_a");
  store.setStatus(delA.id, "running");
  const relA = store.insertRelease({
    taskKey: "CASE-A",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    repoPath: "/tmp/plug537-repo",
    branch: "feat/a",
    targetAction: "push",
    targetBranch: "main",
    now: nowMs,
  });
  store.updateRelease(relA.id, {
    status: "failed",
    auditRootDelegationId: delA.id,
    auditDelegationId: delA.id,
  });
  db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(nowMs, relA.id);

  // (b) stalled release-audit with thread_id, without stop-confirmed, with pending + watchdog-stop markers
  const delB = store.insert({
    taskKey: "CASE-B",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setThreadInfo(delB.id, "t_case_b");
  store.setStatus(delB.id, "stalled");
  store.addSetupError(delB.id, "coordinator-cancel-pending", "release-terminal");
  store.addSetupError(delB.id, "watchdog-stop", "stale");
  const relB = store.insertRelease({
    taskKey: "CASE-B",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    repoPath: "/tmp/plug537-repo",
    branch: "feat/b",
    targetAction: "push",
    targetBranch: "main",
    now: nowMs,
  });
  store.updateRelease(relB.id, {
    status: "rejected",
    auditRootDelegationId: delB.id,
    auditDelegationId: delB.id,
  });
  db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(nowMs, relB.id);

  // (c) dispatching release-audit without thread_id, with queue-waiting
  const delC = store.insert({
    taskKey: "CASE-C",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.addSetupError(delC.id, "queue-waiting", "busy");
  const relC = store.insertRelease({
    taskKey: "CASE-C",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    repoPath: "/tmp/plug537-repo",
    branch: "feat/c",
    targetAction: "push",
    targetBranch: "main",
    now: nowMs,
  });
  store.updateRelease(relC.id, {
    status: "failed",
    auditRootDelegationId: delC.id,
    auditDelegationId: delC.id,
  });
  db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(nowMs, relC.id);

  // (d) terminal release whose audit IS confirmed, but has a running check command_run
  const delD = store.insert({
    taskKey: "CASE-D",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setThreadInfo(delD.id, "t_case_d");
  store.setStatus(delD.id, "done");
  store.addSetupError(delD.id, "stop-confirmed", "release-terminal");
  const relD = store.insertRelease({
    taskKey: "CASE-D",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    repoPath: "/tmp/plug537-repo",
    branch: "feat/d",
    targetAction: "push",
    targetBranch: "main",
    now: nowMs,
  });
  store.updateRelease(relD.id, {
    status: "failed",
    auditRootDelegationId: delD.id,
    auditDelegationId: delD.id,
  });
  db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(nowMs, relD.id);
  const runD = store.enqueueCommandRun(
    {
      source: "check",
      runKey: `${relD.id}:check:1`,
      name: "test-check",
      argv: ["echo", "ok"],
      cwd: "/tmp/plug537-repo",
    },
    nowMs,
  );
  db.prepare(
    `UPDATE command_runs SET status = 'running', pid = 424242, pgid = 424242, started_at = ? WHERE id = ?`,
  ).run(nowMs, runD.id);

  return { delA, relA, delB, relB, delC, relC, delD, relD, runD };
}

async function waitForCommandRunStatus(
  store: DelegationStore,
  runKey: string,
  expected: string,
  timeoutMs = 2000,
): Promise<CommandRunRow> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = store.commandRunByKey(runKey);
    if (row?.status === expected) return row;
    await new Promise((r) => setTimeout(r, 5));
  }
  const finalRow = store.commandRunByKey(runKey);
  assert.fail(
    `command_run ${runKey} did not reach ${expected} within ${timeoutMs}ms (got ${finalRow?.status})`,
  );
}

test("PLUG-537 (A2) TERMINAL_RELEASES_AUDIT_CLEANUP_SQL uses delegations_task_id_idx via +d.level", () => {
  const { db, store } = makePlug537Db();
  const nowMs = Date.now();
  seedPlug537ConfirmedHistory(db, store, 220, nowMs);

  assert.ok(
    TERMINAL_RELEASES_AUDIT_CLEANUP_SQL.includes("+d.level = 'release-audit'"),
    "TERMINAL_RELEASES_AUDIT_CLEANUP_SQL must contain unary +d.level = 'release-audit'",
  );

  const plan = (
    db
      .prepare(`EXPLAIN QUERY PLAN ${TERMINAL_RELEASES_AUDIT_CLEANUP_SQL}`)
      .all() as Array<{ detail: string }>
  )
    .map((r) => r.detail)
    .join(" | ");
  assert.match(
    plan,
    /USING INDEX delegations_task_id_idx/,
    `expected USING INDEX delegations_task_id_idx in plan: ${plan}`,
  );
  assert.doesNotMatch(plan, /\bSCAN d\b/, `unexpected SCAN d in plan: ${plan}`);
  assert.doesNotMatch(
    plan,
    /\bSCAN delegations\b/,
    `unexpected SCAN delegations in plan: ${plan}`,
  );
  assert.doesNotMatch(
    plan,
    /delegations_level_status_idx/,
    `unexpected delegations_level_status_idx in plan: ${plan}`,
  );

  // Spy on db.prepare to confirm terminalReleasesNeedingAuditCleanup prepares the exact constant
  const preparedSql: string[] = [];
  const origPrepare = db.prepare.bind(db);
  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    preparedSql.push(sql);
    return origPrepare(sql);
  }) as typeof db.prepare;
  try {
    const rows = store.terminalReleasesNeedingAuditCleanup!();
    assert.deepEqual(rows, []);
    assert.deepEqual(preparedSql, [TERMINAL_RELEASES_AUDIT_CLEANUP_SQL]);
  } finally {
    (db as unknown as { prepare: typeof db.prepare }).prepare = origPrepare;
  }

  db.close();
});

test("PLUG-537 (A3) terminalReleasesNeedingAuditCleanup selection matrix, oracle, case-insensitive task_key, and no cache", () => {
  const { db, store } = makePlug537Db();
  const nowMs = Date.now();

  const addCase = (spec: {
    key: string;
    relStatus: "failed" | "rejected" | "published" | "auditing" | "publishing";
    delLevel?: string;
    delStatus: string;
    threadId?: string | null;
    setupSteps?: string[];
    setRoot?: "both" | "legacy-only" | "none";
    delTaskKey?: string;
  }) => {
    const d = store.insert({
      taskKey: spec.delTaskKey ?? spec.key,
      projectId: "proj_m",
      coordinatorThreadId: "thr_c",
      level: spec.delLevel ?? "release-audit",
      route: "ra",
      preset: "ra",
      provider: "p",
    });
    if (spec.threadId !== undefined && spec.threadId !== null) {
      db.prepare(`UPDATE delegations SET thread_id = ? WHERE id = ?`).run(
        spec.threadId,
        d.id,
      );
    }
    if (spec.delStatus !== "dispatching") {
      db.prepare(`UPDATE delegations SET status = ? WHERE id = ?`).run(
        spec.delStatus,
        d.id,
      );
    }
    for (const step of spec.setupSteps ?? []) {
      store.addSetupError(d.id, step, "test");
    }
    const rel = store.insertRelease({
      taskKey: spec.key,
      projectId: "proj_m",
      coordinatorThreadId: "thr_c",
      repoPath: "/tmp/plug537-repo",
      branch: `b/${spec.key}`,
      targetAction: "push",
      targetBranch: "main",
      now: nowMs,
    });
    const mode = spec.setRoot ?? "both";
    store.updateRelease(rel.id, {
      status: spec.relStatus,
      auditRootDelegationId: mode === "both" ? d.id : null,
      auditDelegationId: mode === "none" ? null : d.id,
    });
    return { d, rel };
  };

  // Included cases
  const incRunningWithThread = addCase({
    key: "M-RUN-T",
    relStatus: "failed",
    delStatus: "running",
    threadId: "t_1",
  });
  const incRunningNoThread = addCase({
    key: "M-RUN-N",
    relStatus: "rejected",
    delStatus: "running",
    threadId: null,
  });
  const incDispQueue = addCase({
    key: "M-DISP-Q",
    relStatus: "published",
    delStatus: "dispatching",
    threadId: null,
    setupSteps: ["queue-waiting"],
  });
  const incDispConfirmed = addCase({
    key: "M-DISP-SC",
    relStatus: "failed",
    delStatus: "dispatching",
    threadId: "t_2",
    setupSteps: ["stop-confirmed"],
  });
  const incStalled = addCase({
    key: "M-STALLED",
    relStatus: "failed",
    delStatus: "stalled",
    threadId: "t_3",
  });
  const incQuota = addCase({
    key: "M-QUOTA",
    relStatus: "rejected",
    delStatus: "quota",
    threadId: "t_4",
  });
  const incFailed = addCase({
    key: "M-FAILED",
    relStatus: "published",
    delStatus: "failed",
    threadId: "t_5",
  });
  const incReissued = addCase({
    key: "M-REISSUED",
    relStatus: "failed",
    delStatus: "reissued",
    threadId: "t_6",
  });
  const incDone = addCase({
    key: "M-DONE",
    relStatus: "published",
    delStatus: "done",
    threadId: "t_7",
  });
  const incCancelledNoMarker = addCase({
    key: "M-CANC-NONE",
    relStatus: "failed",
    delStatus: "cancelled",
    threadId: "t_8",
  });
  const incCancelledPending = addCase({
    key: "M-CANC-PEND",
    relStatus: "failed",
    delStatus: "cancelled",
    threadId: "t_9",
    setupSteps: ["coordinator-cancel-pending"],
  });
  const incLegacyRootOnly = addCase({
    key: "M-LEGACY",
    relStatus: "failed",
    delStatus: "stalled",
    threadId: "t_10",
    setRoot: "legacy-only",
  });
  // Case-insensitive task_key normalization
  const incCaseNorm = addCase({
    key: "  m-case-1 ",
    delTaskKey: "M-case-1",
    relStatus: "failed",
    delStatus: "stalled",
    threadId: "t_11",
  });

  // Excluded cases
  for (const st of ["stalled", "quota", "failed", "reissued", "done", "cancelled"]) {
    addCase({
      key: `EX-SC-${st}`,
      relStatus: "published",
      delStatus: st,
      threadId: `t_sc_${st}`,
      setupSteps: ["stop-confirmed"],
    });
  }
  addCase({
    key: "EX-CANC-CC",
    relStatus: "failed",
    delStatus: "cancelled",
    threadId: "t_cc",
    setupSteps: ["coordinator-cancel"],
  });
  for (const st of ["failed", "cancelled", "reissued"]) {
    addCase({
      key: `EX-NT-${st}`,
      relStatus: "rejected",
      delStatus: st,
      threadId: null,
    });
  }
  addCase({
    key: "EX-EMPTY-T",
    relStatus: "failed",
    delStatus: "stalled",
    threadId: "",
  });
  addCase({
    key: "EX-AUDITING",
    relStatus: "auditing",
    delStatus: "running",
    threadId: "t_aud",
  });
  addCase({
    key: "EX-PUBLISHING",
    relStatus: "publishing",
    delStatus: "running",
    threadId: "t_pub",
  });
  addCase({
    key: "EX-NULL-ROOT",
    relStatus: "failed",
    delStatus: "running",
    threadId: "t_nr",
    setRoot: "none",
  });
  // Unconfirmed release-audit only on another task
  const exOtherTask = addCase({
    key: "EX-OTHER-OWN",
    relStatus: "published",
    delStatus: "done",
    threadId: "t_other_ok",
    setupSteps: ["stop-confirmed"],
  });
  store.insert({
    taskKey: "EX-OTHER-UNRELATED",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  // Unconfirmed delegation of non-audit level (medium)
  addCase({
    key: "EX-NON-AUDIT",
    relStatus: "failed",
    delLevel: "medium",
    delStatus: "stalled",
    threadId: "t_med",
  });

  const expectedIds = [
    incRunningWithThread.rel.id,
    incRunningNoThread.rel.id,
    incDispQueue.rel.id,
    incDispConfirmed.rel.id,
    incStalled.rel.id,
    incQuota.rel.id,
    incFailed.rel.id,
    incReissued.rel.id,
    incDone.rel.id,
    incCancelledNoMarker.rel.id,
    incCancelledPending.rel.id,
    incLegacyRootOnly.rel.id,
    incCaseNorm.rel.id,
  ].sort((a, b) => a - b);

  const gotIds = store.terminalReleasesNeedingAuditCleanup!().map((r) => r.id);
  assert.deepEqual(gotIds, expectedIds);

  // No caching between calls: manual DB edit to setup_errors reflects immediately
  db.prepare(`UPDATE delegations SET setup_errors = ? WHERE id = ?`).run(
    JSON.stringify([{ step: "stop-confirmed", message: "manual" }]),
    incStalled.d.id,
  );
  const afterConfirm = store.terminalReleasesNeedingAuditCleanup!().map((r) => r.id);
  assert.ok(!afterConfirm.includes(incStalled.rel.id), "manual stop-confirmed excludes release immediately");
  assert.ok(!afterConfirm.includes(exOtherTask.rel.id));

  db.prepare(`UPDATE delegations SET setup_errors = '[]' WHERE id = ?`).run(
    exOtherTask.d.id,
  );
  const afterClear = store.terminalReleasesNeedingAuditCleanup!().map((r) => r.id);
  assert.ok(afterClear.includes(exOtherTask.rel.id), "manual clearing of stop-confirmed re-includes release immediately");
  db.close();

  // Randomized oracle (>= 50 releases, deterministic LCG)
  const { db: odb, store: ostore } = makePlug537Db();
  let seed = 53701;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const relStatuses = ["failed", "rejected", "published", "auditing", "publishing"] as const;
  const delStatuses = ["dispatching", "running", "stalled", "quota", "failed", "reissued", "done", "cancelled"] as const;
  const levels = ["release-audit", "release-audit", "medium", "review"] as const;
  const errorPresets: string[][] = [
    [],
    ["stop-confirmed"],
    ["coordinator-cancel"],
    ["coordinator-cancel-pending"],
    ["queue-waiting"],
    ["watchdog-stop"],
  ];

  const allInsertedReleases: ReleaseRow[] = [];
  for (let i = 0; i < 65; i++) {
    const taskKey = `ORC-${i}`;
    const relStatus = relStatuses[nextRand() % relStatuses.length]!;
    const delCount = 1 + (nextRand() % 4);
    let lastAuditId: number | null = null;
    for (let j = 0; j < delCount; j++) {
      const level = levels[nextRand() % levels.length]!;
      const delStatus = delStatuses[nextRand() % delStatuses.length]!;
      const tidKind = nextRand() % 3; // 0: null, 1: "", 2: non-empty
      // Retire any prior active row for this task before inserting the next one (delegations_active_task_idx).
      odb
        .prepare(
          `UPDATE delegations SET status = 'done' WHERE task_key = ? AND status IN ('dispatching','running')`,
        )
        .run(taskKey);
      const d = ostore.insert({
        taskKey,
        projectId: "proj_m",
        coordinatorThreadId: "thr_c",
        level,
        route: "ra",
        preset: "ra",
        provider: "p",
      });
      if (tidKind === 1) {
        odb.prepare(`UPDATE delegations SET thread_id = '' WHERE id = ?`).run(d.id);
      } else if (tidKind === 2) {
        odb.prepare(`UPDATE delegations SET thread_id = ? WHERE id = ?`).run(`t_o_${i}_${j}`, d.id);
      }
      odb.prepare(`UPDATE delegations SET status = ? WHERE id = ?`).run(delStatus, d.id);
      for (const step of errorPresets[nextRand() % errorPresets.length]!) {
        ostore.addSetupError(d.id, step, "oracle");
      }
      if (level === "release-audit") lastAuditId = d.id;
    }
    const rel = ostore.insertRelease({
      taskKey,
      projectId: "proj_m",
      coordinatorThreadId: "thr_c",
      repoPath: "/tmp/plug537-repo",
      branch: `b/o-${i}`,
      targetAction: "push",
      targetBranch: "main",
      now: nowMs,
    });
    const rootMode = nextRand() % 4; // 0: none, 1: legacy, 2-3: both
    ostore.updateRelease(rel.id, {
      status: relStatus,
      auditRootDelegationId: rootMode >= 2 ? lastAuditId : null,
      auditDelegationId: rootMode >= 1 ? lastAuditId : null,
    });
    allInsertedReleases.push(ostore.getRelease(rel.id)!);
  }

  const oracleExpectedIds = allInsertedReleases
    .filter(
      (r) =>
        (r.status === "failed" || r.status === "rejected" || r.status === "published") &&
        (r.audit_root_delegation_id ?? r.audit_delegation_id) != null,
    )
    .filter((r) =>
      ostore.delegationsByTask(r.task_key).some((d) => {
        if (d.level !== "release-audit") return false;
        const isLive = d.status === "dispatching" || d.status === "running";
        if (isLive) return true;
        if (!d.thread_id) return false;
        const alreadyConfirmed =
          d.setup_errors.includes('"step":"stop-confirmed"') ||
          (d.status === "cancelled" && d.setup_errors.includes('"step":"coordinator-cancel"'));
        return !alreadyConfirmed;
      }),
    )
    .map((r) => r.id)
    .sort((a, b) => a - b);

  const oracleGotIds = ostore.terminalReleasesNeedingAuditCleanup!().map((r) => r.id);
  assert.deepEqual(oracleGotIds, oracleExpectedIds);
  // Strictly ascending by id
  for (let i = 1; i < oracleGotIds.length; i++) {
    assert.ok(oracleGotIds[i]! > oracleGotIds[i - 1]!, "results ordered ascending by releases.id");
  }
  odb.close();
});

test("PLUG-537 (A4) runningChecksForTerminalReleases filters by run_key, source, status, and terminal release", () => {
  const { db, store } = makePlug537Db();
  const nowMs = Date.now();

  const makeRel = (taskKey: string, status: "failed" | "rejected" | "published" | "auditing") => {
    const rel = store.insertRelease({
      taskKey,
      projectId: "proj_m",
      coordinatorThreadId: "thr_c",
      repoPath: "/tmp/plug537-repo",
      branch: `b/${taskKey}`,
      targetAction: "push",
      targetBranch: "main",
      now: nowMs,
    });
    store.updateRelease(rel.id, { status });
    return store.getRelease(rel.id)!;
  };

  // Seed releases at IDs 1..12 so IDs 7, 8, 9, 12 match the spec cases literally
  for (let i = 1; i <= 6; i++) makeRel(`PAD-${i}`, "published");
  const rel7 = makeRel("CHK-7", "failed");
  const rel8 = makeRel("CHK-8", "auditing");
  const rel9 = makeRel("CHK-9", "rejected");
  makeRel("PAD-10", "published");
  makeRel("PAD-11", "published");
  const rel12 = makeRel("CHK-12", "published");
  assert.equal(rel7.id, 7);
  assert.equal(rel8.id, 8);
  assert.equal(rel9.id, 9);
  assert.equal(rel12.id, 12);

  const addRun = (runKey: string, source: "check" | "postPublish", status: "running" | "ok") => {
    const r = store.enqueueCommandRun(
      { source, runKey, name: "cmd", argv: ["true"], cwd: "/tmp/plug537-repo" },
      nowMs,
    );
    db.prepare(`UPDATE command_runs SET status = ? WHERE id = ?`).run(status, r.id);
    return store.commandRunByKey(runKey)!;
  };

  const r7Run1 = addRun("7:check:1", "check", "running");
  addRun("7:check:2", "check", "ok");
  addRun("8:check:1", "check", "running");
  addRun("9:check:1", "postPublish", "running");
  addRun("70:check:1", "check", "running");
  addRun("07:check:1", "check", "running");
  addRun("x:check:1", "check", "running");
  addRun("7:checkx", "check", "running");
  const r12Run1 = addRun("12:CHECK:1", "check", "running");
  const r7Run3 = addRun("7:check:3", "check", "running");

  const getReleaseCalls: number[] = [];
  const origGetRelease = store.getRelease.bind(store);
  store.getRelease = (id: number) => {
    getReleaseCalls.push(id);
    return origGetRelease(id);
  };

  const got = store.runningChecksForTerminalReleases!();
  assert.deepEqual(
    got.map((x) => ({ releaseId: x.releaseId, id: x.run.id, runKey: x.run.run_key })),
    [
      { releaseId: 7, id: r7Run1.id, runKey: "7:check:1" },
      { releaseId: 12, id: r12Run1.id, runKey: "12:CHECK:1" },
      { releaseId: 7, id: r7Run3.id, runKey: "7:check:3" },
    ],
  );
  // getRelease called at most once per distinct releaseId (7, 8, 70, 12)
  assert.equal(
    getReleaseCalls.filter((id) => id === 7).length,
    1,
    "getRelease must be called at most once per releaseId per invocation",
  );

  // Set equivalence with union of runningChecksForRelease across terminal releases
  const unionSet = new Set<string>();
  for (const t of store.releasesByStatuses(["failed", "rejected", "published"])) {
    for (const run of store.runningChecksForRelease(t.id)) {
      unionSet.add(`${t.id}:${run.id}`);
    }
  }
  const fastSet = new Set(got.map((x) => `${x.releaseId}:${x.run.id}`));
  assert.deepEqual(fastSet, unionSet);

  // Zero running checks -> exactly 1 db.prepare and 0 getRelease calls
  db.prepare(`UPDATE command_runs SET status = 'ok' WHERE status = 'running'`).run();
  getReleaseCalls.length = 0;
  let prepareCount = 0;
  const origPrepare = db.prepare.bind(db);
  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    prepareCount++;
    return origPrepare(sql);
  }) as typeof db.prepare;
  try {
    const empty = store.runningChecksForTerminalReleases!();
    assert.deepEqual(empty, []);
    assert.equal(prepareCount, 1, "expected exactly 1 db.prepare when no running checks exist");
    assert.equal(getReleaseCalls.length, 0, "expected 0 getRelease calls when no running checks exist");
  } finally {
    (db as unknown as { prepare: typeof db.prepare }).prepare = origPrepare;
    store.getRelease = origGetRelease;
  }

  db.close();
});

test("PLUG-537 (A5) pumpReleases skips 300+ confirmed terminal releases with zero delegationsByTask calls", async () => {
  const { db, store } = makePlug537Db();
  const nowMs = Date.now();
  seedPlug537ConfirmedHistory(db, store, 320, nowMs);

  const snapshot = () => ({
    releases: db.prepare(`SELECT id, status, worktree_path, notified_at FROM releases ORDER BY id`).all(),
    delegations: db.prepare(`SELECT id, status, setup_errors FROM delegations ORDER BY id`).all(),
    commandRuns: db.prepare(`SELECT id, status FROM command_runs ORDER BY id`).all(),
  });
  const before = snapshot();

  let delegationsByTaskCalls = 0;
  let getCalls = 0;
  let terminalReleasesByStatusesCalls = 0;
  let runningChecksForReleaseCalls = 0;

  const origByTask = store.delegationsByTask.bind(store);
  const origGet = store.get.bind(store);
  const origByStatuses = store.releasesByStatuses.bind(store);
  const origRunningChecks = store.runningChecksForRelease.bind(store);

  store.delegationsByTask = (taskKey: string) => {
    delegationsByTaskCalls++;
    return origByTask(taskKey);
  };
  store.get = (id: number) => {
    getCalls++;
    return origGet(id);
  };
  store.releasesByStatuses = (statuses: readonly string[]) => {
    if (statuses.some((s) => s === "failed" || s === "rejected" || s === "published")) {
      terminalReleasesByStatusesCalls++;
    }
    return origByStatuses(statuses);
  };
  store.runningChecksForRelease = (id: number) => {
    runningChecksForReleaseCalls++;
    return origRunningChecks(id);
  };

  const { deps, counts } = makePlug537PumpHarness(store, { nowMs });

  const t0 = performance.now();
  await pumpReleases(deps);
  const elapsedMs = performance.now() - t0;

  assert.equal(delegationsByTaskCalls, 0, "delegationsByTask must not be called");
  assert.equal(getCalls, 0, "store.get must not be called");
  assert.equal(
    terminalReleasesByStatusesCalls,
    0,
    "releasesByStatuses with terminal statuses must not be called",
  );
  assert.equal(runningChecksForReleaseCalls, 0, "runningChecksForRelease must not be called");
  assert.equal(counts.threadsStop.length, 0, "threads.stop must not be called");
  assert.equal(counts.threadsGet.length, 0, "threads.get must not be called");
  assert.equal(counts.bbCli, 0, "bbCli must not be called");
  assert.deepEqual(snapshot(), before, "DB must remain unchanged");
  assert.ok(elapsedMs < 100, `expected pumpReleases < 100ms, took ${elapsedMs.toFixed(1)}ms`);

  db.close();
});

test("PLUG-537 (A6) pumpReleases cleans up four unfinished terminal cases per ADR-0049 and retries unconfirmed stops", async () => {
  const { db, store } = makePlug537Db();
  const nowMs = Date.now();
  seedPlug537ConfirmedHistory(db, store, 300, nowMs);
  const { delA, delB, delC, relD, runD } = seedPlug537FourCases(db, store, nowMs);

  const byTaskKeys: string[] = [];
  const origByTask = store.delegationsByTask.bind(store);
  store.delegationsByTask = (taskKey: string) => {
    byTaskKeys.push(taskKey);
    return origByTask(taskKey);
  };

  const pendingRetries = new Map<string, unknown[]>([["t_case_a", [{ id: "pr-1" }]]]);
  const queuedMsgs = new Map<string, Array<{ id: string }>>([["t_case_a", [{ id: "qm-1" }]]]);
  const threadStatuses = new Map<string, string>([
    ["t_case_a", "running"],
    ["t_case_b", "running"],
  ]);

  const { deps, counts } = makePlug537PumpHarness(store, {
    nowMs,
    threadStatuses,
    pendingRetries,
    queuedMsgs,
  });

  await pumpReleases(deps);
  // Wait for detached scheduleCheckRunCleanup (d) to mark command_run interrupted before second pass
  const runDAfter = await waitForCommandRunStatus(store, runD.run_key, "interrupted");
  assert.equal(runDAfter.status, "interrupted");

  // (a) running with thread -> cancelled with coordinator-cancel; retries + queue drained + stop + control get
  const freshA = store.get(delA.id)!;
  assert.equal(freshA.status, "cancelled");
  assert.ok(freshA.setup_errors.includes('"step":"coordinator-cancel"'));
  assert.ok(counts.providerRetryCancel.includes("t_case_a"));
  assert.ok(counts.queuedDeleted.some((q) => q.threadId === "t_case_a" && q.id === "qm-1"));
  assert.ok(counts.threadsStop.includes("t_case_a"));
  assert.ok(counts.threadsGet.includes("t_case_a"));

  // (b) stalled with thread -> status stays stalled, stop-confirmed added, pending & watchdog-stop cleared
  const freshB = store.get(delB.id)!;
  assert.equal(freshB.status, "stalled");
  assert.ok(freshB.setup_errors.includes('"step":"stop-confirmed"'));
  assert.ok(!freshB.setup_errors.includes('"step":"coordinator-cancel-pending"'));
  assert.ok(!freshB.setup_errors.includes('"step":"watchdog-stop"'));

  // (c) dispatching without thread + queue-waiting -> cancelQueuedPreSpawn -> cancelled
  const freshC = store.get(delC.id)!;
  assert.equal(freshC.status, "cancelled");
  assert.ok(freshC.setup_errors.includes('"step":"coordinator-cancel"'));
  assert.ok(!freshC.setup_errors.includes('"step":"queue-waiting"'));

  // delegationsByTask called ONLY for (a), (b), (c) — not (d) and not the 300 confirmed rows
  assert.deepEqual([...byTaskKeys].sort(), ["CASE-A", "CASE-B", "CASE-C"]);

  // Second pumpReleases -> nothing selected, 0 delegationsByTask calls
  byTaskKeys.length = 0;
  assert.deepEqual(store.terminalReleasesNeedingAuditCleanup!(), []);
  assert.deepEqual(store.runningChecksForTerminalReleases!(), []);
  await pumpReleases(deps);
  assert.equal(byTaskKeys.length, 0, "second pumpReleases must not call delegationsByTask");

  // Unconfirmed stop (threads.get returns active on first pass, idle on second) -> stays in selection & retries
  const delStuck = store.insert({
    taskKey: "CASE-STUCK",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setThreadInfo(delStuck.id, "t_stuck");
  store.setStatus(delStuck.id, "stalled");
  const relStuck = store.insertRelease({
    taskKey: "CASE-STUCK",
    projectId: "proj_m",
    coordinatorThreadId: "thr_c",
    repoPath: "/tmp/plug537-repo",
    branch: "feat/stuck",
    targetAction: "push",
    targetBranch: "main",
    now: nowMs,
  });
  store.updateRelease(relStuck.id, {
    status: "failed",
    auditRootDelegationId: delStuck.id,
    auditDelegationId: delStuck.id,
  });
  db.prepare(`UPDATE releases SET notified_at = ? WHERE id = ?`).run(nowMs, relStuck.id);

  let stuckGetCount = 0;
  const { deps: stuckDeps } = makePlug537PumpHarness(store, {
    nowMs,
    onGetThread: (tid) => {
      if (tid === "t_stuck") {
        stuckGetCount++;
        return stuckGetCount === 1 ? "active" : "idle";
      }
      return "idle";
    },
  });

  await pumpReleases(stuckDeps);
  assert.ok(
    !store.get(delStuck.id)!.setup_errors.includes('"step":"stop-confirmed"'),
    "active thread must remain unconfirmed",
  );
  assert.deepEqual(
    store.terminalReleasesNeedingAuditCleanup!().map((r) => r.id),
    [relStuck.id],
    "unconfirmed release must stay in selection for next tick",
  );

  await pumpReleases(stuckDeps);
  assert.ok(
    store.get(delStuck.id)!.setup_errors.includes('"step":"stop-confirmed"'),
    "second pass confirms stop once thread is idle",
  );
  assert.deepEqual(store.terminalReleasesNeedingAuditCleanup!(), []);

  // Final DB state of (a)-(d) matches fallback path exactly (compare with clean DBs)
  const runScenario = async (useFallback: boolean) => {
    const { db: sdb, store: sstore } = makePlug537Db();
    seedPlug537ConfirmedHistory(sdb, sstore, 10, nowMs);
    const seeded = seedPlug537FourCases(sdb, sstore, nowMs);
    const targetStore = useFallback
      ? (Object.assign(Object.create(sstore), {
          terminalReleasesNeedingAuditCleanup: undefined,
          runningChecksForTerminalReleases: undefined,
        }) as DelegationStore)
      : sstore;
    const { deps: sdeps } = makePlug537PumpHarness(targetStore, {
      nowMs,
      threadStatuses: new Map([
        ["t_case_a", "running"],
        ["t_case_b", "running"],
      ]),
      pendingRetries: new Map([["t_case_a", [{ id: "pr-1" }]]]),
      queuedMsgs: new Map([["t_case_a", [{ id: "qm-1" }]]]),
    });
    await pumpReleases(sdeps);
    await waitForCommandRunStatus(sstore, seeded.runD.run_key, "interrupted");
    const state = {
      releases: sdb
        .prepare(`SELECT task_key, status, worktree_path FROM releases ORDER BY id`)
        .all(),
      delegations: sdb
        .prepare(`SELECT task_key, level, status, setup_errors FROM delegations ORDER BY id`)
        .all(),
      commandRuns: sdb
        .prepare(`SELECT run_key, status FROM command_runs ORDER BY id`)
        .all(),
    };
    sdb.close();
    return state;
  };

  assert.deepEqual(await runScenario(false), await runScenario(true));
  assert.ok(relD.id > 0);
  db.close();
});

test("PLUG-537 (A7) pumpReleases fallback when optional store methods are absent (both, checks-only, audit-only, neither)", async () => {
  const nowMs = Date.now();

  const runMode = async (mode: "neither" | "audit-only" | "checks-only" | "both") => {
    const { db, store } = makePlug537Db();
    seedPlug537ConfirmedHistory(db, store, 8, nowMs);
    const seeded = seedPlug537FourCases(db, store, nowMs);

    let terminalByStatusesCalls = 0;
    let runningChecksCalls = 0;
    let fastAuditCalls = 0;
    let fastChecksCalls = 0;

    const origByStatuses = store.releasesByStatuses.bind(store);
    const origRunningChecks = store.runningChecksForRelease.bind(store);
    const origFastAudit = store.terminalReleasesNeedingAuditCleanup!.bind(store);
    const origFastChecks = store.runningChecksForTerminalReleases!.bind(store);

    const wrapped = Object.create(store) as DelegationStore;
    wrapped.releasesByStatuses = (statuses: readonly string[]) => {
      if (statuses.some((s) => s === "failed" || s === "rejected" || s === "published")) {
        terminalByStatusesCalls++;
      }
      return origByStatuses(statuses);
    };
    wrapped.runningChecksForRelease = (id: number) => {
      runningChecksCalls++;
      return origRunningChecks(id);
    };
    wrapped.terminalReleasesNeedingAuditCleanup =
      mode === "both" || mode === "audit-only"
        ? () => {
            fastAuditCalls++;
            return origFastAudit();
          }
        : undefined;
    wrapped.runningChecksForTerminalReleases =
      mode === "both" || mode === "checks-only"
        ? () => {
            fastChecksCalls++;
            return origFastChecks();
          }
        : undefined;

    const { deps } = makePlug537PumpHarness(wrapped, {
      nowMs,
      threadStatuses: new Map([
        ["t_case_a", "running"],
        ["t_case_b", "running"],
      ]),
    });

    await pumpReleases(deps);
    await waitForCommandRunStatus(store, seeded.runD.run_key, "interrupted");

    const terminalCount = origByStatuses(["failed", "rejected", "published"]).length;
    assert.equal(store.get(seeded.delA.id)!.status, "cancelled");
    assert.equal(store.get(seeded.delB.id)!.status, "stalled");
    assert.ok(store.get(seeded.delB.id)!.setup_errors.includes('"step":"stop-confirmed"'));
    assert.equal(store.get(seeded.delC.id)!.status, "cancelled");
    assert.equal(store.commandRunByKey(seeded.runD.run_key)!.status, "interrupted");

    db.close();
    return {
      terminalCount,
      terminalByStatusesCalls,
      runningChecksCalls,
      fastAuditCalls,
      fastChecksCalls,
    };
  };

  // 1) Both methods absent -> releasesByStatuses called once, runningChecksForRelease once per terminal
  const neither = await runMode("neither");
  assert.equal(neither.terminalByStatusesCalls, 1);
  assert.equal(neither.runningChecksCalls, neither.terminalCount);
  assert.equal(neither.fastAuditCalls, 0);
  assert.equal(neither.fastChecksCalls, 0);

  // 2) Only audit method present -> audit fast path, checks fallback (releasesByStatuses once)
  const auditOnly = await runMode("audit-only");
  assert.equal(auditOnly.fastAuditCalls, 1);
  assert.equal(auditOnly.fastChecksCalls, 0);
  assert.equal(auditOnly.terminalByStatusesCalls, 1);
  assert.equal(auditOnly.runningChecksCalls, auditOnly.terminalCount);

  // 3) Only checks method present -> audit fallback (releasesByStatuses once), checks fast path
  const checksOnly = await runMode("checks-only");
  assert.equal(checksOnly.fastAuditCalls, 0);
  assert.equal(checksOnly.fastChecksCalls, 1);
  assert.equal(checksOnly.terminalByStatusesCalls, 1);
  assert.equal(checksOnly.runningChecksCalls, 0);

  // 4) Both methods present -> releasesByStatuses with terminal statuses 0 times, runningChecksForRelease 0 times
  const both = await runMode("both");
  assert.equal(both.fastAuditCalls, 1);
  assert.equal(both.fastChecksCalls, 1);
  assert.equal(both.terminalByStatusesCalls, 0);
  assert.equal(both.runningChecksCalls, 0);
});

// ── PLUG-538 (§37.11 п.2, ADR-0081): safe built-in language userdiff drivers in release (steps 4 & 7) ──

test("PLUG-538 (U1) release: swift/objc with built-in drivers publish cleanly and catch secret on step 4", async () => {
  const attrContent = "*.swift diff=swift\n*.m diff=objc\n*.mm diff=objc\n";

  // 1) Clean .swift/.m/.mm with info/attributes publishes through steps 4 and 7 with no attribute-hides-content
  {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), attrContent);
    writeFileSync(join(repo, "App.swift"), "struct App { let ok = true }\n");
    writeFileSync(join(repo, "View.m"), "@interface View @end\n");
    writeFileSync(join(repo, "Bridge.mm"), "int bridge_ok(void) { return 0; }\n");
    execFileSync("git", ["-C", repo, "add", "App.swift", "View.m", "Bridge.mm"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add swift and objc"]);

    const { deps, store, sent } = makeDeps(repo, {
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
    store.setStatus(audit.id, "done");
    const step7 = await pumpReleases(deps);
    assert.equal(step7.published, 1);
    assert.equal(
      sent.some((m) => m.includes("attribute-hides-content") || m.includes("scan-failed")),
      false,
      `unexpected step 7 alert: ${JSON.stringify(sent)}`,
    );
  }

  // 2) .swift with synthetic secret under core.attributesFile -> release-refused by secret, NOT attribute-hides-content
  {
    const { repo } = makeRepo();
    const attrFile = join(mkdtempSync(join(tmpdir(), "plug538-attrs-")), "attributes");
    writeFileSync(attrFile, attrContent);
    execFileSync("git", ["-C", repo, "config", "core.attributesFile", attrFile]);
    writeFileSync(join(repo, "Secret.swift"), `let token = "${LEAK_GHP_SECRET}"\n`);
    execFileSync("git", ["-C", repo, "add", "Secret.swift"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add secret swift"]);

    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /github-token/);
    assert.doesNotMatch(err?.message ?? "", /attribute-hides-content/);
    assert.equal(spawnCalls.length, 0);
  }
});

test("PLUG-538 (U2) release: diff.swift.{binary,command,textconv} blocks step 4 with release-refused and alerts on step 7", async () => {
  // 1) Step 4 refuses valueless [diff "swift"] binary
  {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.swift diff=swift\n");
    const cfgPath = join(repo, ".git", "config");
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + '\n[diff "swift"]\n\tbinary\n');
    writeFileSync(join(repo, "App.swift"), "let ok = 1\n");
    execFileSync("git", ["-C", repo, "add", "App.swift"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add swift"]);

    const { deps, spawnCalls } = makeDeps(repo);
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "release-refused");
    assert.match(err?.message ?? "", /attribute-hides-content/);
    assert.equal(spawnCalls.length, 0);
  }

  // 2) Step 7 detects diff.swift.textconv added after audit approval
  {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.swift diff=swift\n");
    writeFileSync(join(repo, "App.swift"), "let ok = 1\n");
    execFileSync("git", ["-C", repo, "add", "App.swift"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add swift"]);

    const { deps, store, sent } = makeDeps(repo, {
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    execFileSync("git", ["-C", repo, "config", "diff.swift.textconv", "/bin/cat"]);

    const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
    store.setStatus(audit.id, "done");
    const step7 = await pumpReleases(deps);
    assert.equal(step7.published, 1);
    assert.ok(
      sent.some((m) => m.includes("attribute-hides-content")),
      `expected step 7 attribute-hides-content alert, got: ${JSON.stringify(sent)}`,
    );
  }
});

test("PLUG-538 (U3) release: git config signal/spawnError fails closed with scan-failed on steps 4 and 7", async () => {
  // 1) Step 4 fails closed with scan-failed when git config dies with SIGKILL
  {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.swift diff=swift\n");
    writeFileSync(join(repo, "App.swift"), "let ok = 1\n");
    execFileSync("git", ["-C", repo, "add", "App.swift"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add swift"]);

    const { deps, spawnCalls } = makeDeps(repo);
    const origCmd = deps.cmd;
    deps.cmd = {
      async run(file, args, opts) {
        if (file === "git" && args.includes("config") && args.includes("--get-regexp")) {
          return { exitCode: 1, stdout: "", stderr: "", signal: "SIGKILL" };
        }
        return origCmd.run(file, args, opts);
      },
    };
    const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
      () => null,
      (e) => e as OrchestratorError,
    );
    assert.equal(err?.code, "scan-failed");
    assert.equal(spawnCalls.length, 0);
  }

  // 2) Step 7 fails closed and alerts scan-failed when git config returns spawnError
  {
    const { repo } = makeRepo();
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.swift diff=swift\n");
    writeFileSync(join(repo, "App.swift"), "let ok = 1\n");
    execFileSync("git", ["-C", repo, "add", "App.swift"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "add swift"]);

    const { deps, store, sent } = makeDeps(repo, {
      auditVerdict: '{"verdict":"APPROVE","findings":[]}',
    });
    await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);

    const origCmd = deps.cmd;
    deps.cmd = {
      async run(file, args, opts) {
        if (file === "git" && args.includes("config") && args.includes("--get-regexp")) {
          return { exitCode: 1, stdout: "", stderr: "", spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" };
        }
        return origCmd.run(file, args, opts);
      },
    };
    const audit = store.latestDelegationByTaskAndLevel("PLUG-1", "release-audit")!;
    store.setStatus(audit.id, "done");
    const step7 = await pumpReleases(deps);
    assert.equal(step7.published, 1);
    assert.ok(
      sent.some((m) => /scan-failed|git config/i.test(m)),
      `expected step 7 scan-failed alert, got: ${JSON.stringify(sent)}`,
    );
  }
});

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { compileRolePackFiles, installRolePackRevision } from "../src/role-packs.js";
import { isReleaseReviewRow } from "../src/release.js";

test("PLUG-540 (CR7) release CLI refuses --role before graph resolution or task reads", async (t) => {
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("role-release-cli-"),
    settings: { workGraph: "strict", policy: POLICY },
  });
  const calls: string[][] = [];
  const { store } = await createPlugin(host.bb, {
    bbCli: { run: async (args) => { calls.push(args); return ok("{}"); } },
  });
  t.after(() => host.harness.lifecycle.dispose());
  const before = calls.length;
  const result = await host.harness.runCli(["release", "PLUG-101", "--role", "fixture-pack", "--json"], { threadId: "coordinator" });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.code, "invalid-arguments");
  assert.equal(calls.length, before);
  assert.equal(store.getTask("PLUG-101"), null);
});

test("PLUG-540 (CR7) a finished release-audit with role auditor cannot open the step-1 review gate", async (t) => {
  const { repo } = makeRepo();
  const policyObject = JSON.parse(POLICY);
  policyObject.levels["release-audit"] = { ...policyObject.levels["release-audit"], role: "auditor", autoFallback: true };
  const policyText = JSON.stringify(policyObject);
  const policy = parsePolicy(policyText).policy;
  assert.ok(policy);
  assert.equal(policy.levels["release-audit"]?.role, "auditor");
  const h = makeDeps(repo, {
    policyText, reviewLevel: "release-audit",
    comments: [{ kind: "agent", threadId: "ordinary-reviewer", body: '{"verdict":"OK","blockers":0}' }],
  });
  t.after(() => h.db.close());
  const loadRev = (id: number) => h.store.rolePackRevision(id);
  const getReview = () => h.store.get(h.rev.id)!;
  assert.equal(getReview().status, "done");
  assert.equal(isReleaseReviewRow(getReview(), policy, loadRev), false);

  const missing = createT("ru")("rel.missingNoReview", { sha7: getReview().continue_from!.slice(0, 7) });
  const refused = () => assert.rejects(runRelease({ taskKey: "PLUG-1", caller: COORD }, h.deps), (error) => {
    assert.ok(error instanceof OrchestratorError);
    assert.equal(error.code, "release-refused");
    assert.ok(error.message.includes(missing), error.message);
    return true;
  });
  await refused();
  function installReviewPack(role: "executor" | "auditor") {
    const id = `fixture-${role}`;
    const md = `---\n${JSON.stringify({ id, name: "Review fixture", description: "Fixture", extends: role })}\n---\nBody.\n`;
    const compiled = compileRolePackFiles(new Map([["ROLE.md", new TextEncoder().encode(md)]]), { scope: "*" });
    assert.ok(compiled.ok);
    const result = installRolePackRevision(h.store, compiled.compiled, { scope: "*", sourceKind: "test" });
    return { id, rev: result.revId };
  }
  const auditor = installReviewPack("auditor");
  const executor = installReviewPack("executor");
  const pin = (id: number, ref: { id: string; rev: number }) => {
    h.db.prepare("UPDATE delegations SET role_pack = ?, role_pack_rev = ? WHERE id = ?").run(ref.id, ref.rev, id);
  };
  pin(h.rev.id, auditor);
  assert.equal(isReleaseReviewRow(getReview(), policy, loadRev), false);
  await refused();

  const ordinary = h.store.insert({
    taskKey: h.rev.task_key, projectId: h.rev.project_id ?? undefined, coordinatorThreadId: h.rev.coordinator_thread_id!,
    level: "review", route: h.rev.route, preset: h.rev.preset, provider: h.rev.provider,
    continueFrom: h.rev.continue_from ?? undefined,
  });
  h.store.setThreadInfo(ordinary.id, "ordinary-reviewer");
  h.store.setStatus(ordinary.id, "running");
  h.store.setStatusIf(ordinary.id, "running", "done", { reviewVerdict: { verdict: "OK", blockers: 0 } });
  pin(ordinary.id, executor);
  await refused();
  pin(ordinary.id, { id: auditor.id, rev: 999_999 });
  await refused();
  pin(ordinary.id, auditor);
  const changedLevels = { ...policy.levels, review: { ...policy.levels.review!, role: "executor" as const } };
  assert.equal(isReleaseReviewRow(h.store.get(ordinary.id)!, { ...policy, levels: changedLevels }, loadRev), false);
  const result = await runRelease({ taskKey: "PLUG-1", caller: COORD }, h.deps);
  assert.equal(result.status, "auditing");
  const currentAudit = h.store.delegationsByTask("PLUG-1").find((row) => row.level === "release-audit" && row.id !== h.rev.id);
  assert.ok(currentAudit);
  assert.deepEqual([
    currentAudit.role_pack, currentAudit.role_pack_rev, currentAudit.role_pack_base_sha,
    currentAudit.role_pack_target_url, currentAudit.role_pack_target_branch,
  ], [null, null, null, null, null]);
});

// ── PLUG-548 (release §4 r11.29): подсказка о переупаковке при отказе
// шага 4 по `commit-identity` ─────────────────────────────────────────
import { scanReleaseRange } from "../src/scan.js";

const PLUG548_HINT_RU =
  "сначала проверь, что git config репозитория совпадает с разрешённой подписью {expected} (при расхождении устрани его до раздачи); затем перенеси проверенное дерево новой раздачей (bb orchestrator delegate {taskKey} --level <уровень> --fresh в off/shadow; в strict — через owner-only dequeue + enqueue) без --author и Co-Authored-By (для внешнего PR добавь Closes #<N>), проведи review и повтори release — не проси владельца о ручном gh pr merge или правке releaseConfig";
const PLUG548_HINT_EN =
  "first verify repo git config matches the allowed identity {expected} (resolve any mismatch before delegating); then re-apply the verified tree via a fresh round (bb orchestrator delegate {taskKey} --level <level> --fresh in off/shadow; owner-only dequeue + enqueue in strict) with no --author or Co-Authored-By (add Closes #<N> for an external PR), run review, and rerun release — do not ask the owner for manual gh pr merge or releaseConfig edits";
const PLUG548_OUTSIDER = { name: "Outsider EXAMPLE", email: "outsider@example.test" };
const PLUG548_ALLOWED = { name: "Allowed EXAMPLE", email: "allowed@example.test" };

function plug548CommitAs(
  repo: string,
  who: { name: string; email: string },
  message: string,
): void {
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", message], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
    },
  });
}

function plug548Expected(lang: "ru" | "en", expected: string): string {
  return (lang === "ru" ? PLUG548_HINT_RU : PLUG548_HINT_EN)
    .replace("{taskKey}", "PLUG-1")
    .replace("{expected}", expected);
}

async function plug548Refusal(
  deps: ReturnType<typeof makeDeps>["deps"],
): Promise<OrchestratorError> {
  const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
    () => null,
    (e: unknown) => e as OrchestratorError,
  );
  assert.ok(err, "release must be refused");
  return err;
}

function plug548AssertCommon(lang: "ru" | "en", hint: string): void {
  assert.ok(!hint.includes("{taskKey}") && !hint.includes("{expected}"), hint);
  for (const s of [
    "git config", "delegate", "--level", "--fresh", "off/shadow", "strict",
    "dequeue", "enqueue", "Closes #", "gh pr merge", "releaseConfig",
  ]) assert.ok(hint.includes(s), `${lang}: hint lacks ${s}`);
  const cmd = lang === "ru"
    ? "bb orchestrator delegate PLUG-1 --level <уровень> --fresh"
    : "bb orchestrator delegate PLUG-1 --level <level> --fresh";
  assert.ok(hint.includes(cmd), `${lang}: hint lacks ${cmd}`);
  assert.ok(hint.indexOf("--level") < hint.indexOf("--fresh"));
}

test("PLUG-548 CR1: шаблоны подсказки — дословно из спеки (469/447 символов)", () => {
  assert.equal(PLUG548_HINT_RU.length, 469);
  assert.equal(PLUG548_HINT_EN.length, 447);
  assert.equal(createT("ru")("rel.commitIdentityHint"), PLUG548_HINT_RU);
  assert.equal(createT("en")("rel.commitIdentityHint"), PLUG548_HINT_EN);
});

test("PLUG-548 CR1 (а): commitIdentity \"repo\" + чужой автор → hint с подписью git config и командой переупаковки (RU/EN)", async () => {
  for (const lang of ["ru", "en"] as const) {
    const { repo } = makeRepo();
    plug548CommitAs(repo, PLUG548_OUTSIDER, "feat: external change");
    const { deps, spawnCalls } = makeDeps(repo, {
      releaseText: JSON.stringify({
        commitIdentity: "repo",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_main: {} },
      }),
    });
    const t = createT(lang);
    deps.t = t;
    const identity = await resolveCommitIdentity(deps, repo, "repo");
    assert.equal(identity.state, "resolved");
    const expected = `${gitR(repo, ["config", "user.name"])} <${gitR(repo, ["config", "user.email"])}>`;
    assert.equal(expected, "Agent <agent@x.io>");
    const err = await plug548Refusal(deps);
    assert.equal(err.code, "release-refused");
    assert.ok(err.message.startsWith(t("rel.scanBlockers", { taskKey: "PLUG-1", n: 0, list: "" }).split("0")[0]!));
    assert.ok(err.message.includes(t("scan.sigMismatch", { name: "Agent", email: "agent@x.io" })));
    assert.equal(err.hint, plug548Expected(lang, expected));
    assert.ok(err.hint!.includes(expected));
    plug548AssertCommon(lang, err.hint!);
    assert.equal(spawnCalls.length, 0);
  }
});

test("PLUG-548 CR1 (а2): явная commitIdentity ≠ git config + третья чужая подпись → hint с явной подписью и сверкой git config (RU/EN)", async () => {
  const explicit = `${PLUG548_ALLOWED.name} <${PLUG548_ALLOWED.email}>`;
  for (const lang of ["ru", "en"] as const) {
    const { repo } = makeRepo();
    const repoSig = `${gitR(repo, ["config", "user.name"])} <${gitR(repo, ["config", "user.email"])}>`;
    // обе подписи зафиксированы и расходятся
    assert.equal(repoSig, "Agent <agent@x.io>");
    assert.notEqual(repoSig, explicit);
    plug548CommitAs(repo, PLUG548_OUTSIDER, "feat: external change");
    const { deps } = makeDeps(repo, {
      releaseText: JSON.stringify({
        commitIdentity: explicit,
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_main: {} },
      }),
    });
    const t = createT(lang);
    deps.t = t;
    const identity = await resolveCommitIdentity(deps, repo, explicit);
    assert.deepEqual(identity, { state: "resolved", ...PLUG548_ALLOWED });
    const err = await plug548Refusal(deps);
    assert.equal(err.code, "release-refused");
    assert.ok(err.message.includes(t("scan.sigMismatch", PLUG548_ALLOWED)));
    assert.equal(err.hint, plug548Expected(lang, explicit));
    const hint = err.hint!;
    assert.ok(hint.includes(explicit));
    assert.ok(!hint.includes(repoSig), "hint must not name the git config identity");
    assert.ok(!hint.includes(PLUG548_OUTSIDER.email), "hint must not name the commit author");
    const [verify, mismatch] = lang === "ru"
      ? ["сначала проверь, что git config", "при расхождении устрани его до раздачи"]
      : ["first verify repo git config matches the allowed identity", "resolve any mismatch before delegating"];
    assert.ok(hint.includes(verify) && hint.includes(mismatch), hint);
    assert.ok(hint.indexOf(verify) < hint.indexOf("delegate"));
    assert.ok(hint.indexOf(mismatch) < hint.indexOf("delegate"));
    plug548AssertCommon(lang, hint);
  }
});

test("PLUG-548 CR1 (а3): commit-identity за пределами первых 20 находок — hint всё равно с подписью (RU/EN)", async () => {
  const explicit = `${PLUG548_ALLOWED.name} <${PLUG548_ALLOWED.email}>`;
  for (const lang of ["ru", "en"] as const) {
    const { repo } = makeRepo();
    // самый старый коммит диапазона — чужой автор, поверх — 20 коммитов
    // с разрешённой подписью и чужим трейлером
    plug548CommitAs(repo, PLUG548_OUTSIDER, "feat: external change");
    for (let i = 0; i < 20; i++)
      plug548CommitAs(repo, PLUG548_ALLOWED, `chore: step ${i}\n\nGenerated-by: tool`);
    const { deps } = makeDeps(repo, {
      releaseText: JSON.stringify({
        commitIdentity: explicit,
        defaults: {
          target: { action: "push", branch: "main" },
          checks: [],
          leaks: { trailers: "block" },
        },
        projects: { proj_main: {} },
      }),
    });
    const t = createT(lang);
    deps.t = t;
    const identity = await resolveCommitIdentity(deps, repo, explicit);
    assert.equal(identity.state, "resolved");
    // предусловие: находка commit-identity стоит на индексе ≥ 20
    const head = gitR(repo, ["rev-parse", "HEAD"]);
    const base = gitR(repo, ["merge-base", "origin/main", "HEAD"]);
    const scan = await scanReleaseRange(deps.cmd, {
      repoPath: repo,
      baseSha: base,
      headSha: head,
      commits: await commitRange(deps, repo, base, head),
      leaks: { machine: "block", bbIds: "warn", trailers: "block", allow: [] },
      identity,
      t,
    });
    const blockers = scan.findings.filter((f) => f.severity === "block");
    assert.ok(blockers.length > 20, JSON.stringify(blockers.map((f) => f.rule)));
    assert.ok(
      blockers.findIndex((f) => f.rule === "commit-identity") >= 20,
      JSON.stringify(blockers.map((f) => f.rule)),
    );
    const err = await plug548Refusal(deps);
    assert.equal(err.code, "release-refused");
    assert.ok(
      !err.message.includes(t("scan.sigMismatch", PLUG548_ALLOWED)),
      "the commit-identity finding is cut by slice(0, 20)",
    );
    assert.equal(err.hint, plug548Expected(lang, explicit));
    assert.ok(err.hint!.includes(explicit));
  }
});

test("PLUG-548 CR1 (б): блокеры без commit-identity при resolved → hint нет", async () => {
  for (const lang of ["ru", "en"] as const) {
    const { repo } = makeRepo();
    execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", `chore: x\n\n${LEAK_PERSONAL_EMAIL}`]);
    const { deps } = makeDeps(repo);
    const t = createT(lang);
    deps.t = t;
    const err = await plug548Refusal(deps);
    assert.equal(err.code, "release-refused");
    assert.ok(!err.message.includes(t("scan.sigMismatch", { name: "Agent", email: "agent@x.io" })));
    assert.equal(err.hint, undefined);
  }
});

test("PLUG-548 CR1 (в): commit-identity при repo-unset и invalid → hint нет", async () => {
  for (const lang of ["ru", "en"] as const) {
    // repo-unset: "repo", а git config user.name/user.email пусты
    {
      const { repo } = makeRepo();
      plug548CommitAs(repo, PLUG548_OUTSIDER, "feat: external change");
      const { deps } = makeDeps(repo, {
        releaseText: JSON.stringify({
          commitIdentity: "repo",
          defaults: { target: { action: "push", branch: "main" }, checks: [] },
          projects: { proj_main: {} },
        }),
      });
      const inner = deps.cmd;
      (deps as { cmd: CmdRunner }).cmd = {
        ...inner,
        run: async (file, args, opts) => {
          const last = args[args.length - 1] ?? "";
          if (
            file === "git" &&
            args[args.length - 2] === "config" &&
            (last === "user.name" || last === "user.email")
          )
            return { exitCode: 1, stdout: "", stderr: "" };
          return inner.run(file, args, opts);
        },
      };
      const t = createT(lang);
      deps.t = t;
      assert.deepEqual(await resolveCommitIdentity(deps, repo, "repo"), { state: "repo-unset" });
      const err = await plug548Refusal(deps);
      assert.equal(err.code, "release-refused");
      assert.ok(err.message.includes(t("scan.sigRepoUnset")), err.message);
      assert.equal(err.hint, undefined);
    }
    // invalid: неразбираемая commitIdentity
    {
      const { repo } = makeRepo();
      plug548CommitAs(repo, PLUG548_OUTSIDER, "feat: external change");
      const { deps } = makeDeps(repo);
      (deps as { loadReleaseConfig: typeof deps.loadReleaseConfig }).loadReleaseConfig = () => {
        const r = parseReleaseConfig(RELEASE_CFG);
        (r.config as { commitIdentity?: string }).commitIdentity = "no-email";
        return r;
      };
      const t = createT(lang);
      deps.t = t;
      assert.deepEqual(await resolveCommitIdentity(deps, repo, "no-email"), { state: "invalid" });
      const err = await plug548Refusal(deps);
      assert.equal(err.code, "release-refused");
      assert.ok(err.message.includes(t("scan.sigInvalid")), err.message);
      assert.equal(err.hint, undefined);
    }
  }
});

test("PLUG-556: detached self-reload resolves only after a restart or timeout, and delivers once after rebind", async (ctx) => {
  for (const outcome of ["restarted", "timeout", "create failure", "merged PR"] as const) {
    await ctx.test(outcome, async () => {
      const { repo, seed, remote } = makeRepo();
      const rootDir = join(seed, "plugins", "bb-plugin-orchestrator");
      const source = join(repo, "plugins", "bb-plugin-orchestrator", "src");
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "demo.ts"), "export const example = true;\n");
      gitR(repo, ["add", "."]);
      gitR(repo, ["commit", "-m", "feat: orchestrator example"]);
      const cfg = JSON.parse(ppCfg(seed));
      if (outcome === "merged PR") {
        cfg.defaults.target.action = "pr";
        cfg.projects.proj_main.postPublish.on = "merged";
      }
      const { deps: fixtureDeps, store, sent, calls, comments } = makeDeps(repo, {
        auditVerdict: APPROVE,
        pluginList: () => [{ id: "orchestrator", rootDir }],
        releaseText: JSON.stringify(cfg),
        automationCreateFail: outcome === "create failure",
      });
      const deps: ReleaseDeps = fixtureDeps;
      let at = Date.now();
      deps.now = () => at;
      const instBefore = createInstanceState("instance-before", at - 5_000);
      deps.instanceId = instBefore.instanceId;
      deps.instanceState = instBefore;
      if (outcome === "merged PR") {
        await publishPr(deps, store);
        sent.length = 0;
        comments.length = 0;
        const published = store.releasesByStatuses(["published"])[0]!;
        const tip = gitR(remote, ["rev-parse", `refs/heads/${published.publish_branch}`]);
        gitR(remote, ["update-ref", "refs/heads/main", tip]);
        ghView(deps, JSON.stringify({ state: "MERGED", mergeCommit: { oid: tip } }));
        at += 6 * 60_000;
        store.setThreadRole(COORD.threadId, "none", "owner");
        await pumpReleases(deps);
        assert.equal(store.getRelease(published.id)?.pr_state, "merged");
      } else {
        await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
        comments.length = 0;
        store.setThreadRole(COORD.threadId, "none", "owner");
        await auditDone(deps, store);
      }

      // §48.3 п.3: первый такт после постановки метки запускает заход и автоматизацию
      await pumpReleases(deps);
      const row = store.releasesByStatuses(["published"])[0]!;
      const markerKey = `selfreload_pending:${row.id}`;
      const targetKind = outcome === "merged PR" ? "pr" : "published";
      const outcomeLines = () => sent.filter((line) => /выложено PLUG-1|PR влит PLUG-1/.test(line));

      if (outcome === "create failure") {
        // §48.3 п.6: три попытки подряд перед manual
        at += 61_000;
        await pumpReleases(deps);
        at += 61_000;
        await pumpReleases(deps);
        const autos = calls.filter((args) => args[0] === "automation" && args[1] === "create");
        assert.equal(autos.length, 3);
        const updatedRow = store.getRelease(row.id)!;
        assert.equal(updatedRow.notice_kind, targetKind);
        assert.equal(store.metaGet(markerKey), undefined);
        assert.match(updatedRow.notice_text!, /перезагрузи orchestrator вручную/);
      } else {
        const autos = calls.filter((args) => args[0] === "automation" && args[1] === "create");
        assert.equal(autos.length, 1);
        const auto = autos[0]!;
        const script = auto[auto.indexOf("--script") + 1]!;
        assert.match(script, /bb plugin reload orchestrator/);
        assert.doesNotMatch(script, /COORD=|TEXT=/);
        assert.equal(auto[auto.indexOf("--project") + 1], row.project_id);
        assert.equal(sent.length, 0);
        assert.equal(comments.length, 0);
        assert.equal(row.notice_kind, "self-reload-pending");
        const marker = JSON.parse(store.metaGet(markerKey)!);
        assert.equal(marker.targetKind, targetKind);
        assert.equal(marker.instanceId, "instance-before");
        assert.equal(row.notified_at, null);
        if (outcome === "restarted") {
          at += 5_000;
          const instAfter = createInstanceState("instance-after", at);
          deps.instanceId = instAfter.instanceId;
          deps.instanceState = instAfter;
          await pumpReleases(deps);
          assert.equal(store.getRelease(row.id)?.notice_kind, targetKind);
          assert.match(store.getRelease(row.id)!.notice_text!, /перезагружено: orchestrator/);
          assert.equal(sent.length, 0);
        } else {
          store.rebindCoordinator(COORD.threadId, "thr_successor");
          await pumpReleases(deps);
          assert.equal(outcomeLines().length, 0);
          assert.equal(store.getRelease(row.id)?.notice_kind, "self-reload-pending");
          assert.equal(store.getRelease(row.id)?.notice_text, row.notice_text);
          if (outcome === "timeout") {
            // 3 попытки по 11 мин + 60 с пауза между попытками (§48.3 пп. 3, 6)
            at += 12 * 60_000;
            await pumpReleases(deps);
            at += 61_000;
            await pumpReleases(deps);
            at += 12 * 60_000;
            await pumpReleases(deps);
            at += 61_000;
            await pumpReleases(deps);
            at += 12 * 60_000;
            await pumpReleases(deps);
          } else {
            at += 5_000;
            const instAfter = createInstanceState("instance-after", at);
            deps.instanceId = instAfter.instanceId;
            deps.instanceState = instAfter;
          }
        }
      }

      store.rebindCoordinator(COORD.threadId, "thr_successor");
      await pumpReleases(deps);
      await pumpReleases(deps);
      assert.equal(outcomeLines().length, 1);
      assert.equal(comments.filter((line) => /выложено PLUG-1|PR влит PLUG-1/.test(line)).length, 1);
      assert.equal(store.metaGet(markerKey), undefined);
      if (outcome === "timeout") {
        // При 1-й неудаче (когда координатор уже был перенесён) пришло объявление + затем late fail
        const failLine = sent.find((line) => /копия на [a-f0-9]{40}, ожидался [a-f0-9]{40}/.test(line));
        assert.ok(failLine, `expected selfReloadFail in ${JSON.stringify(sent)}`);
        assert.doesNotMatch(failLine!, /\$last|\$EXPECTED/);
      }
    });
  }
});

test("PLUG-556: corrupt selfreload_pending marker warns, deletes marker, marks release published with selfReloadFail, and does not block valid markers", async () => {
  const { repo, seed } = makeRepo();
  const rootDir = join(seed, "plugins", "bb-plugin-orchestrator");
  const headSha = gitR(seed, ["rev-parse", "HEAD"]);
  const warns: string[] = [];
  const { deps: fixtureDeps, store } = makeDeps(repo, {
    auditVerdict: APPROVE,
    pluginList: () => [{ id: "orchestrator", rootDir }],
  });
  const deps: ReleaseDeps = {
    ...fixtureDeps,
    instanceId: "instance-after",
    log: {
      warn: (msg) => warns.push(msg),
    },
  };

  // Release 1: invalid JSON marker
  const rel1 = store.insertRelease({
    taskKey: "PLUG-10",
    projectId: "proj_main",
    coordinatorThreadId: COORD.threadId,
    repoPath: repo,
    branch: "bb/plug-10",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  store.updateRelease(rel1.id, { status: "published", publishedSha: headSha });
  store.setReleaseNotice(rel1.id, "self-reload-pending", "выложено PLUG-10: abc1234 в main");
  store.metaSet(`selfreload_pending:${rel1.id}`, "{not-valid-json");

  // Release 2: malformed object shape (missing required fields)
  const rel2 = store.insertRelease({
    taskKey: "PLUG-11",
    projectId: "proj_main",
    coordinatorThreadId: COORD.threadId,
    repoPath: repo,
    branch: "bb/plug-11",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  store.updateRelease(rel2.id, { status: "published", publishedSha: headSha });
  store.setReleaseNotice(rel2.id, "self-reload-pending", "выложено PLUG-11: def5678 в main");
  store.metaSet(`selfreload_pending:${rel2.id}`, JSON.stringify({ rootDir: 123, targetKind: "invalid" }));

  // Release 3: valid marker must still resolve in the same pump pass
  const rel3 = store.insertRelease({
    taskKey: "PLUG-12",
    projectId: "proj_main",
    coordinatorThreadId: COORD.threadId,
    repoPath: repo,
    branch: "bb/plug-12",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  store.updateRelease(rel3.id, { status: "published", publishedSha: headSha });
  store.setReleaseNotice(rel3.id, "self-reload-pending", "выложено PLUG-12: 9999999 в main");
  store.metaSet(
    `selfreload_pending:${rel3.id}`,
    JSON.stringify({
      rootDir: seed,
      expectedSha: headSha,
      instanceId: "instance-before",
      createdAt: Date.now() - 10_000,
      targetKind: "published",
    }),
  );

  // Detach coordinator so pump resolves notices without delivering yet
  store.setThreadRole(COORD.threadId, "none", "owner");
  await pumpReleases(deps);

  assert.equal(store.metaGet(`selfreload_pending:${rel1.id}`), undefined, "corrupt JSON marker deleted");
  assert.equal(store.metaGet(`selfreload_pending:${rel2.id}`), undefined, "invalid-shape marker deleted");
  assert.equal(store.metaGet(`selfreload_pending:${rel3.id}`), undefined, "valid marker resolved and deleted");
  assert.ok(warns.some((w) => w.includes(`selfreload_pending:${rel1.id}`)), "warn logged for corrupt JSON");
  assert.ok(warns.some((w) => w.includes(`selfreload_pending:${rel2.id}`)), "warn logged for invalid shape");

  const r1 = store.getRelease(rel1.id)!;
  assert.equal(r1.notice_kind, "published");
  assert.match(r1.notice_text!, /orchestrator после перезагрузки не поднялся/);
  assert.doesNotMatch(r1.notice_text!, /\$last|\$EXPECTED/);

  const r2 = store.getRelease(rel2.id)!;
  assert.equal(r2.notice_kind, "published");
  assert.match(r2.notice_text!, /orchestrator после перезагрузки не поднялся/);
  assert.doesNotMatch(r2.notice_text!, /\$last|\$EXPECTED/);

  const r3 = store.getRelease(rel3.id)!;
  assert.equal(r3.notice_kind, "published");
  assert.match(r3.notice_text!, /перезагружено: orchestrator/);
});

test("PLUG-608 (§50.6 п.7): release takes the accepted round, not the newer one refused for a missing base", async () => {
  const { repo } = makeRepo();
  const { deps, store, exec } = makeDeps(repo);
  const refused = store.insert({
    taskKey: "PLUG-1", projectId: "proj_main", coordinatorThreadId: "thr_coord",
    level: "complex", route: "c", preset: "c", provider: "p",
    round: 2, continueFrom: store.get(exec.id)!.result_sha,
  });
  store.setStatus(refused.id, "failed");
  store.addSetupError(refused.id, "result-base-missing", "mark");
  const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
  assert.equal(res.status, "auditing");
  assert.equal(store.getRelease(res.releaseId)!.head_sha, store.get(exec.id)!.result_sha);
});

// ── orchestrator §53.4 п.4 (PLUG-631): the «waiting for a human» mark ──

test("PLUG-631 §53.4: a refused acceptance keeps the mark, an accepted release clears it", async () => {
  const mark = (store: DelegationStore) =>
    store.setCoordinatorWait("PLUG-1", {
      reason: "ждём", set_at: 1,
      delegation_id: store.newestDelegation("PLUG-1")!.id, coordinator_thread_id: "thr_coord",
    });
  const refused = makeDeps(makeRepo().repo, {
    comments: [{
      kind: "agent", threadId: "thr_rev",
      body: 'ЕСТЬ ЗАМЕЧАНИЯ: …\n{"verdict":"CHANGES","blockers":2}', createdAt: "x",
    }],
  });
  mark(refused.store);
  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: COORD }, refused.deps));
  assert.equal(refused.store.clearCoordinatorWait("PLUG-1"), true, "acceptance refused");

  const accepted = makeDeps(makeRepo().repo);
  mark(accepted.store);
  assert.equal((await runRelease({ taskKey: "PLUG-1", caller: COORD }, accepted.deps)).status, "auditing");
  assert.equal(accepted.store.clearCoordinatorWait("PLUG-1"), false);
  mark(accepted.store);
  await assert.rejects(
    runRelease({ taskKey: "PLUG-1", caller: COORD }, accepted.deps),
    { code: "release-in-progress" },
  );
  assert.equal(accepted.store.clearCoordinatorWait("PLUG-1"), true, "a second release refused");
});

// ── §57.4 (r34.89, PLUG-607): the release finishes a header-only conflict ──

const P607_DOC = "docs/specs/sample-feature.md";
const p607Doc = (rev: string, updated: string, own: string, body = "") =>
  `---\ntitle: Sample Feature\nupdated: ${updated}\nrevision: ${rev} (${own}r1.3 / DEMO-0)\n---\n\n## 1. Rules\n\nRule a.\n${body}`;

/** `feat-x` and `origin/main` both took r1.4; extra files collide on demand. */
function makePlug607Repo(opts: {
  task?: Record<string, string>;
  target?: Record<string, string>;
  taskBody?: string;
  targetBody?: string;
} = {}) {
  const { repo, seed } = makeRepo();
  const put = (dir: string, files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    gitR(dir, ["add", "."]);
    gitR(dir, ["commit", "-m", message]);
  };
  put(seed, { [P607_DOC]: p607Doc("1.3", "2026-12-01", "") }, "docs: base");
  gitR(seed, ["push", "origin", "main"]);
  gitR(repo, ["fetch", "origin"]);
  gitR(repo, ["rebase", "origin/main"]);
  put(repo, {
    [P607_DOC]: p607Doc("1.4", "2026-12-02", "r1.4 / DEMO-1; предыдущая — ", opts.taskBody),
    "docs/specs/acceptance/demo-1.md": "# DEMO-1, r1.4\n",
    ...opts.task,
  }, "docs: demo 1");
  put(seed, {
    [P607_DOC]: p607Doc("1.4", "2026-12-03", "r1.4 / DEMO-2; предыдущая — ", opts.targetBody),
    ...opts.target,
  }, "docs: demo 2");
  gitR(seed, ["push", "origin", "main"]);
  return { repo, seed, tip: gitR(repo, ["rev-parse", "HEAD"]) };
}

const p607Hook = (repo: string, body: string) =>
  writeFileSync(join(repo, ".git/hooks/pre-commit"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

/** The release refuses, and the copy is back on the task's commit. */
async function plug607Refusal(repo: string, tip: string, deps: ReleaseDeps): Promise<string> {
  const err = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps).then(
    () => null,
    (e: unknown) => e as OrchestratorError,
  );
  assert.equal(err?.code, "release-refused", err?.message);
  assert.equal(gitR(repo, ["status", "--porcelain"]), "");
  assert.equal(gitR(repo, ["rev-parse", "HEAD"]), tip);
  assert.equal(existsSync(join(repo, ".git/MERGE_HEAD")), false);
  return err!.message;
}

test("PLUG-607 R14/R17: a header-only conflict does not stop the release", async () => {
  const { repo, seed, tip } = makePlug607Repo();
  // The role rules of the shared pre-commit hook must not see the agent thread
  // whose shell started the server; the hook itself still runs.
  const seen = join(makeTempDir("p607-hook-"), "seen");
  p607Hook(repo, `echo "thread=\${BB_THREAD_ID-none}" >> '${seen}'`);
  const { deps, db } = makeDeps(repo);
  const lines: string[] = [];
  deps.log = { info: (m: string) => lines.push(m) } as never;
  const before = process.env.BB_THREAD_ID;
  process.env.BB_THREAD_ID = "thr_demo_agent";
  try {
    const res = await runRelease({ taskKey: "PLUG-1", caller: COORD }, deps);
    assert.equal(res.status, "auditing");
  } finally {
    if (before === undefined) delete process.env.BB_THREAD_ID;
    else process.env.BB_THREAD_ID = before;
  }
  const head = gitR(repo, ["rev-parse", "HEAD"]);
  const target = gitR(seed, ["rev-parse", "HEAD"]);
  assert.equal(gitR(repo, ["log", "-1", "--format=%P"]), `${tip} ${target}`);
  assert.equal(gitR(repo, ["log", "-1", "--format=%B"]), `merge ${target.slice(0, 7)}`);
  assert.ok(JSON.stringify(db.prepare("SELECT pipeline_shas FROM releases").all()).includes(head));
  assert.equal(readFileSync(seen, "utf8"), "thread=none\n");
  assert.match(
    readFileSync(join(repo, P607_DOC), "utf8"),
    /^updated: 2026-12-03\nrevision: 1\.5 \(r1\.5 \/ DEMO-1; предыдущая — r1\.4 \/ DEMO-2; предыдущая — r1\.3 \/ DEMO-0\)$/m,
  );
  assert.equal(
    readFileSync(join(repo, "docs/specs/acceptance/demo-1.md"), "utf8"),
    "# DEMO-1, r1.4\n",
  );
  assert.ok(lines.includes(`orchestrator: release PLUG-1: header merged ${P607_DOC} r1.4 -> r1.5`));
});

test("PLUG-607 R15: a conflict outside the header is refused with the files named", async () => {
  const code = makePlug607Repo({ task: { "a.ts": "1\n" }, target: { "a.ts": "2\n" } });
  assert.match(
    await plug607Refusal(code.repo, code.tip, makeDeps(code.repo).deps),
    /merge origin\/main: конфликт — сведи вручную; вне шапки документа: a\.ts$/,
  );
  const body = makePlug607Repo({ taskBody: "Rule of task.\n", targetBody: "Rule of target.\n" });
  assert.match(
    await plug607Refusal(body.repo, body.tip, makeDeps(body.repo).deps),
    /вне шапки документа: docs\/specs\/sample-feature\.md$/,
  );
  const many = (value: string) =>
    Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`c${i}.ts`, value]));
  const list = makePlug607Repo({ task: many("1\n"), target: many("2\n") });
  assert.match(
    await plug607Refusal(list.repo, list.tip, makeDeps(list.repo).deps),
    /: c0\.ts, c1\.ts, c2\.ts, c3\.ts, c4\.ts \(\+2\)$/,
  );
});

test("PLUG-607 R16: a hook that refuses the commit leaves the copy clean", async () => {
  const { repo, tip } = makePlug607Repo();
  p607Hook(repo, "echo 'demo hook says no' >&2\nexit 1");
  const { deps } = makeDeps(repo);
  const commands: string[][] = [];
  const run = deps.cmd.run;
  deps.cmd = {
    run: (file, args, o) => {
      commands.push(args);
      return run(file, args, o);
    },
  };
  assert.match(
    await plug607Refusal(repo, tip, deps),
    /коммит сведённой шапки отклонён: [\s\S]*demo hook says no/,
  );
  assert.equal(commands.flat().includes("--no-verify"), false);
});

test("PLUG-607 §57.4: an odd header and a merge without conflict records are refused", async () => {
  const bad = makePlug607Repo();
  const doc = join(bad.repo, P607_DOC);
  writeFileSync(doc, readFileSync(doc, "utf8").replace("2026-12-02", "soon"));
  gitR(bad.repo, ["commit", "-am", "docs: odd date"]);
  assert.match(
    await plug607Refusal(bad.repo, gitR(bad.repo, ["rev-parse", "HEAD"]), makeDeps(bad.repo).deps),
    /шапку свести не удалось: docs\/specs\/sample-feature\.md: дата не в виде/,
  );

  const failed = makePlug607Repo();
  const { deps } = makeDeps(failed.repo);
  const run = deps.cmd.run;
  const commits: string[][] = [];
  deps.cmd = {
    run: async (file, args, o) => {
      if (args[2] === "commit") commits.push(args);
      return args[2] === "merge" && args[3] === "-m"
        ? { exitCode: 1, stdout: "", stderr: "boom" }
        : run(file, args, o);
    },
  };
  assert.match(await plug607Refusal(failed.repo, failed.tip, deps), /сведи вручную$/);
  assert.deepEqual(commits, []);
});

test("PLUG-607 §57.4 п.3: a commit with other content is refused and undone", async () => {
  const { repo, tip } = makePlug607Repo();
  // the hook rewrites the staged document behind the release's back
  p607Hook(repo, `echo extra >> ${P607_DOC}\ngit add ${P607_DOC}`);
  assert.match(
    await plug607Refusal(repo, tip, makeDeps(repo).deps),
    /в коммите не то содержимое, что сведено/,
  );
});

test("PLUG-607 §57.4 п.6: sync=rebase keeps its refusal", async () => {
  const { repo, tip } = makePlug607Repo();
  const { deps } = makeDeps(repo, {
    releaseText: JSON.stringify({
      commitIdentity: "Agent <agent@x.io>",
      defaults: { target: { action: "push", branch: "main" }, checks: [], sync: "rebase" },
      projects: { proj_main: {} },
    }),
  });
  assert.match(await plug607Refusal(repo, tip, deps), /rebase/);
});

// ── orchestrator §64.7 п.6 (PLUG-648, T60): a public result and `release` ──

/** Mark `sha` as the commit of a finished public round of some other task. */
function recordPublicCommit(store: DelegationStore, sha: string): void {
  const row = store.insert({
    taskKey: "PLUG-9", projectId: "proj_main", coordinatorThreadId: "thr_coord",
    level: "complex", route: "g", preset: "g", provider: "pi",
  });
  store.setStatus(row.id, "failed");
  store.setAttach(row.id, withPublicSha(null, sha));
}

test("§64.7 T60: release refuses an unadmitted public commit before the switch, the hooks and the checks", async () => {
  const { coord, workTip } = makeMergedCoordinatorCopy();
  const { deps, store, exec, bindReview } = makeDeps("/nonexistent-exec", { coordPath: coord });
  store.setMerged(exec.id, { into: "work", sha: workTip });
  bindReview(workTip);
  recordPublicCommit(store, workTip);
  const ran: string[] = [];
  const realRun = deps.cmd.run;
  deps.cmd = { run: async (file, args, o) => { ran.push([file, ...args].join(" ")); return realRun(file, args, o); } };
  // An ordinary OK on the same commit is there: it is not the review of §64.7.
  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: COORD }, deps), { code: "public-result-not-admitted" });
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work-2");
  assert.deepEqual(ran.filter((line) => /^git .* (?:switch|merge|commit|worktree add) |^npm /.test(line)), []);
  assert.equal(store.latestReleaseByTask("PLUG-1"), undefined);
});

test("§64.7 T60: release refuses a target branch that already holds an unadmitted public commit", async () => {
  const { repo, seed } = makeRepo();
  const { deps, store } = makeDeps(repo);
  writeFileSync(join(seed, "foreign.txt"), "foreign\n");
  gitR(seed, ["add", "."]);
  gitR(seed, ["commit", "-m", "foreign"]);
  gitR(seed, ["push", "origin", "main"]);
  recordPublicCommit(store, gitR(seed, ["rev-parse", "HEAD"]));
  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: COORD }, deps), { code: "public-result-not-admitted" });
});

for (const sync of ["merge", "rebase"]) {
  test(`§64.7 T60 e: the target that moved between the two fetches is checked again, sync=${sync}`, async () => {
    const { repo, seed } = makeRepo();
    const { deps, store } = makeDeps(repo, {
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@x.io>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { proj_main: { sync } },
      }),
    });
    writeFileSync(join(seed, "foreign.txt"), "foreign\n");
    gitR(seed, ["add", "."]);
    gitR(seed, ["commit", "-m", "foreign"]);
    recordPublicCommit(store, gitR(seed, ["rev-parse", "HEAD"]));
    const tip = gitR(repo, ["rev-parse", "HEAD"]);
    const ran: string[] = [];
    let fetches = 0;
    const realRun = deps.cmd.run;
    deps.cmd = {
      run: async (file, args, o) => {
        ran.push([file, ...args].join(" "));
        const res = await realRun(file, args, o);
        if (file === "git" && args.includes("fetch") && ++fetches === 1) gitR(seed, ["push", "origin", "main"]);
        return res;
      },
    };
    await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: COORD }, deps), { code: "public-result-not-admitted" });
    assert.equal(fetches, 2);
    assert.deepEqual(ran.filter((line) => /^git .* (?:merge|rebase) /.test(line)), []);
    assert.equal(gitR(repo, ["rev-parse", "HEAD"]), tip);
  });
}

test("§64.7 T60: a work landed outside is not released before its public commit is admitted", async () => {
  const { repo, remote } = makeRepo();
  const resultSha = gitR(repo, ["rev-parse", "HEAD"]);
  gitR(repo, ["push", remote, "HEAD:refs/heads/main"]);
  const { deps, store, exec } = makeDeps(repo);
  store.markMergedUpstream(exec.id, resultSha, "origin/main", resultSha);
  recordPublicCommit(store, resultSha);
  await assert.rejects(runRelease({ taskKey: "PLUG-1", caller: COORD }, deps), { code: "public-result-not-admitted" });
});

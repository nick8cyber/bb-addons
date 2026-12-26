/**
 * Acceptance tests for §37 / ADR-0061 / §37.13 / §37.14 (`bb orchestrator bootstrap`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { makeTempDir } from "./helpers/temp.js";
import {
  LEAK_GHP_SECRET,
  LEAK_HOME_PREFIX,
  LEAK_PERSONAL_EMAIL,
  SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
  LEAK_THREAD_ID,
} from "./fixtures/leak-samples.js";
import { createCmd, type CmdRunOptions, type CmdRunner } from "../src/cmd.js";
type CmdResult = Awaited<ReturnType<CmdRunner["run"]>>;
import { OrchestratorError } from "../src/errors.js";
import { installHooks } from "../src/hooks.js";
import { acquireCopyLock } from "../src/merge.js";
import { registerLiveInstance, unregisterLiveInstance } from "../src/instance-state.js";
import { parsePolicy } from "../src/policy.js";
import { parseReleaseConfig, resolveProject } from "../src/release-config.js";
import { T_RU } from "../src/i18n/index.js";
import type { CommitMeta } from "../src/scan.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { ThreadFacts } from "../src/agent-config.js";
import {
  BOOTSTRAP_GIT_ENV_KEEP,
  checkBootstrapCommitMeta,
  reclaimOrphanBootstrapScanDirs,
  runBootstrap,
  type BootstrapDeps,
} from "../src/bootstrap.js";

const REAL_CMD = createCmd();
const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function hasGitleaks(): boolean {
  const r = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
  return r.status === 0;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

const POLICY = JSON.stringify({
  version: 1,
  publicProjects: ["project-main"],
  levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
  routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
});

const DEFAULT_CFG = JSON.stringify({
  commitIdentity: "Agent <agent@bb.local>",
  defaults: { target: { action: "push", branch: "main" }, checks: [] },
  projects: { "project-main": { public: true } },
});

interface SetupOpts {
  prefix: string;
  initOrigin?: boolean;
  installGlobalHooks?: boolean;
  setGitIdentity?: boolean;
  releaseText?: string;
  policyText?: string;
  projects?: unknown[];
  coordinator?: boolean;
  envPathOverride?: string | null;
  hooksDirOverride?: string;
  passThroughGitleaks?: boolean;
  ghIsPrivate?: boolean | null; // null => gh fails
  ghFallbackFail?: boolean;
  onCmd?: (name: string, args: string[], opts?: CmdRunOptions) => CmdResult | null | undefined | Promise<CmdResult | null | undefined>;
  /** Extra strings the stub `gitleaks dir` reports, by 1-based scan
   * call number (per harness) — lets a test make verification runs
   * disagree with the original run. */
  gitleaksMarkers?: (call: number) => string[];
  /** Stub `gitleaks dir` call numbers that time out. */
  gitleaksTimeoutOn?: (call: number) => boolean;
}

async function setupBootstrapHarness(opts: SetupOpts) {
  const tmp = makeTempDir(opts.prefix);
  const homeDir = join(tmp, "home");
  mkdirSync(homeDir, { recursive: true });
  const hooksDir = opts.hooksDirOverride ?? join(tmp, "hooks");
  mkdirSync(hooksDir, { recursive: true });

  const prevHome = process.env.HOME;
  const prevGcfg = process.env.GIT_CONFIG_GLOBAL;
  process.env.HOME = homeDir;
  delete process.env.GIT_CONFIG_GLOBAL;

  if (opts.installGlobalHooks !== false) {
    await installHooks({ hooksDir });
  }

  const repo = join(tmp, "repo");
  const origin = join(tmp, "origin.git");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo], {
    env: { ...process.env, HOME: homeDir },
  });
  if (opts.setGitIdentity !== false) {
    git(repo, ["config", "user.name", "Agent"], { ...process.env, HOME: homeDir });
    git(repo, ["config", "user.email", "agent@bb.local"], { ...process.env, HOME: homeDir });
  }
  if (opts.initOrigin !== false) {
    execFileSync("git", ["init", "--bare", "-q", origin]);
    git(repo, ["remote", "add", "origin", origin], { ...process.env, HOME: homeDir });
  }

  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  store.setThreadRole("coord-thread", "orchestrator", "owner");

  const calls: Array<{ name: string; args: string[]; opts?: CmdRunOptions }> = [];
  let gitleaksDirCalls = 0;
  const cmd: CmdRunner = {
    async run(name, args, runOpts) {
      calls.push({ name, args: [...args], opts: runOpts });
      if (opts.onCmd) {
        const over = await opts.onCmd(name, args, runOpts);
        if (over) return over;
      }
      if (name === "gh" && args[0] === "repo" && args[1] === "view") {
        if (opts.ghFallbackFail || opts.ghIsPrivate === null) {
          return { exitCode: 1, stdout: "", stderr: "gh error", timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ isPrivate: opts.ghIsPrivate ?? false }),
          stderr: "",
          timedOut: false,
        };
      }
      if (name === "gitleaks" && !opts.passThroughGitleaks) {
        if (args[0] === "version") {
          return { exitCode: 0, stdout: "8.30.1\n", stderr: "", timedOut: false };
        }
        if (args[0] === "dir" && args[1] === "--help") {
          return {
            exitCode: 0,
            stdout: "--ignore-gitleaks-allow --gitleaks-ignore-path --config --redact --exit-code --report-path\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (args[0] === "dir") {
          gitleaksDirCalls += 1;
          if (opts.gitleaksTimeoutOn?.(gitleaksDirCalls)) {
            return { exitCode: null as unknown as number, stdout: "", stderr: "", timedOut: true };
          }
          const markers = opts.gitleaksMarkers?.(gitleaksDirCalls) ?? [];
          // Synthesize exact canary findings for every <k>.txt in scan dir (unless overridden above)
          const scanTarget = args[args.length - 1]!;
          const outFindings: Array<Record<string, unknown>> = [];
          for (const fname of readdirSync(scanTarget)) {
            if (!fname.endsWith(".txt")) continue;
            const full = join(scanTarget, fname);
            const lines = readFileSync(full, "utf8").split("\n");
            for (let idx = 0; idx < lines.length; idx += 1) {
              const line = lines[idx]!;
              const mCanary = /(ORCHCANARY-[0-9a-f]{32}-[0-9]+)/.exec(line);
              if (mCanary) {
                outFindings.push({
                  RuleID: "orch-bootstrap-canary",
                  File: full,
                  StartLine: idx + 1,
                  EndLine: idx + 1,
                  Match: mCanary[1],
                });
              } else if (line.includes(SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN)) {
                outFindings.push({
                  RuleID: "stripe-access-token",
                  File: full,
                  StartLine: idx + 1,
                  EndLine: idx + 1,
                  Match: SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
                });
              } else if (markers.some((m) => line.includes(m))) {
                outFindings.push({
                  RuleID: "stub-marker",
                  File: full,
                  StartLine: idx + 1,
                  EndLine: idx + 1,
                  Match: "marker",
                });
              } else if (line.includes(LEAK_GHP_SECRET)) {
                outFindings.push({
                  RuleID: "github-pat",
                  File: full,
                  StartLine: idx + 1,
                  EndLine: idx + 1,
                  Match: LEAK_GHP_SECRET,
                });
              }
            }
          }
          return {
            exitCode: outFindings.length > 0 ? 7 : 0,
            stdout: JSON.stringify(outFindings),
            stderr: "",
            timedOut: false,
          };
        }
      }
      return REAL_CMD.run(name, args, runOpts);
    },
  };

  const caller: ThreadFacts = {
    threadId: opts.coordinator === false ? "exec-thread" : "coord-thread",
    parentThreadId: opts.coordinator === false ? "coord-thread" : null,
    title: "bootstrap test",
    originPluginId: null,
    projectId: "project-main",
  };

  const copyPath = opts.envPathOverride === undefined ? repo : opts.envPathOverride;

  const bbCli: BbCli = {
    async run(args) {
      if (args[0] === "project" && args[1] === "list") {
        return ok(
          JSON.stringify(
            opts.projects ?? [
              {
                id: "project-main",
                sources: [{ type: "local_path", path: repo, isDefault: true }],
              },
            ],
          ),
        );
      }
      return ok();
    },
  };

  const deps: BootstrapDeps = {
    store,
    bbCli,
    cmd,
    threads: {
      get: async () => ({
        id: caller.threadId,
        environmentPath: copyPath ?? undefined,
        projectId: "project-main",
      }),
      spawn: async () => ({ id: "unused" }),
      send: async () => ({}),
      list: async () => [],
      update: async () => ({}),
      stop: async () => ({}),
      events: { list: async () => [] },
      output: async () => ({ output: null }),
      queuedMessages: { list: async () => [], delete: async () => ({}) },
      updatePluginMetadata: async () => ({}),
    } as never,
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
      version: "0.50.0",
    }),
    loadPolicy: async () => parsePolicy(opts.policyText ?? POLICY),
    loadReleaseConfig: () => parseReleaseConfig(opts.releaseText ?? DEFAULT_CFG),
    probes: {
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
      roleByThreadId: (id: string) => (id === "coord-thread" ? "orchestrator" : "executor"),
    },
    hooksDir: () => hooksDir,
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => makeTempDir("pkt-"),
    localHostId: async () => "local-host",
    enqueue: <T>(f: () => Promise<T>) => f(),
    log: {},
  } as unknown as BootstrapDeps;

  const restore = () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevGcfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGcfg;
    db.close();
  };

  const resetGitleaksCalls = () => {
    gitleaksDirCalls = 0;
  };
  return { tmp, homeDir, hooksDir, repo, origin, db, store, cmd, calls, caller, deps, restore, resetGitleaksCalls };
}

function fastImportLinear(
  repo: string,
  commits: Array<{ file: string; content: string; msg?: string; author?: string }>,
  branch = "main",
): string[] {
  let stream = "";
  for (let i = 0; i < commits.length; i += 1) {
    const c = commits[i]!;
    const msg = c.msg ?? `commit ${i + 1}`;
    const author = c.author ?? "Agent <agent@bb.local>";
    const ts = 1700000000 + i;
    const msgBuf = Buffer.from(msg, "utf8");
    const dataBuf = Buffer.from(c.content, "utf8");
    stream += `commit refs/heads/${branch}\nmark :${i + 1}\nauthor ${author} ${ts} +0000\ncommitter ${author} ${ts} +0000\ndata ${msgBuf.length}\n${msg}${i > 0 ? `from :${i}\n` : ""}M 100644 inline ${c.file}\ndata ${dataBuf.length}\n`;
    stream += dataBuf.toString("binary");
    stream += "\n";
  }
  execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: Buffer.from(stream, "binary") });
  execFileSync("git", ["-C", repo, "checkout", "-q", branch]);
  return git(repo, ["rev-list", "--reverse", branch]).split("\n").filter(Boolean);
}

function listPushTokens(hooksDir: string): string[] {
  return readdirSync(hooksDir).filter((f) => f.startsWith("push-token"));
}

// ────────────────────────────────────────────────────────────────────────
// §37.14: Preconditions
// ────────────────────────────────────────────────────────────────────────

test("§37.14 Preconditions: role, config, copy, hooks, remote, lock, invalid-args — zero commit/token/push", async () => {
  const checkPrecond = async (name: string, setupOpts: Partial<SetupOpts>, inputExtra: Record<string, unknown>, expectedCode: string, mutate?: (h: Awaited<ReturnType<typeof setupBootstrapHarness>>) => Promise<void> | void) => {
    const h = await setupBootstrapHarness({ prefix: `orch-bs-pre-`, ...setupOpts });
    try {
      if (mutate) await mutate(h);
      const revBefore = (() => {
        try {
          return git(h.repo, ["rev-parse", "HEAD"]);
        } catch {
          return "unborn";
        }
      })();
      await assert.rejects(
        runBootstrap({ caller: h.caller, ...(inputExtra as object) }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError, `${name}: expected OrchestratorError, got ${String(e)}`);
          assert.equal(e.code, expectedCode, `${name}: expected ${expectedCode}, got ${e.code} (${e.message})`);
          assert.doesNotMatch(e.message + (e.hint ?? ""), /--no-verify/);
          return true;
        },
      );
      const revAfter = (() => {
        try {
          return git(h.repo, ["rev-parse", "HEAD"]);
        } catch {
          return "unborn";
        }
      })();
      assert.equal(revAfter, revBefore, `${name}: repo HEAD mutated!`);
      assert.deepEqual(listPushTokens(h.hooksDir), [], `${name}: token leaked`);
      assert.ok(!h.calls.some((c) => c.name === "git" && c.args.includes("push")), `${name}: unexpected push`);
    } finally {
      h.restore();
    }
  };

  await checkPrecond("not-a-coordinator", { coordinator: false }, {}, "not-a-coordinator");
  await checkPrecond("release-disabled", { releaseText: "" }, {}, "release-disabled");
  await checkPrecond("release-config-invalid", { releaseText: "{broken" }, {}, "release-config-invalid");
  await checkPrecond(
    "release-excluded",
    {
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@bb.local>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { "project-main": { excluded: true } },
      }),
    },
    {},
    "release-excluded",
  );
  await checkPrecond("release-settings-unknown", { projects: [] }, {}, "release-settings-unknown");
  await checkPrecond("bootstrap-no-copy", { envPathOverride: null }, {}, "bootstrap-no-copy");
  await checkPrecond("hooks-missing (no pre-push)", {}, {}, "bootstrap-hooks-missing", (h) => {
    rmSync(join(h.hooksDir, "pre-push"), { force: true });
  });
  await checkPrecond("hook-stale", {}, {}, "hook-stale", (h) => {
    const p = join(h.hooksDir, "pre-push");
    writeFileSync(p, readFileSync(p, "utf8") + "\n# modified\n", { mode: 0o755 });
  });
  await checkPrecond("local core.hooksPath", {}, {}, "bootstrap-hooks-missing", (h) => {
    const localHooks = join(h.tmp, "local-hooks");
    mkdirSync(localHooks, { recursive: true });
    git(h.repo, ["config", "--local", "core.hooksPath", localHooks]);
  });
  await checkPrecond("remote-not-empty", {}, {}, "remote-not-empty", (h) => {
    const cleanHome = join(h.tmp, "clean-home");
    mkdirSync(cleanHome, { recursive: true });
    writeFileSync(join(h.repo, "README.md"), "hi\n");
    git(h.repo, ["add", "README.md"]);
    git(h.repo, ["commit", "-q", "-m", "seed"], { ...process.env, HOME: cleanHome });
    git(h.repo, ["push", "-q", "origin", "main"], { ...process.env, HOME: cleanHome });
  });
  await checkPrecond("remote-missing", { initOrigin: false }, {}, "remote-missing");
  await checkPrecond("remote-unreachable", {}, {}, "remote-unreachable", (h) => {
    git(h.repo, ["remote", "set-url", "origin", join(h.tmp, "nonexistent.git")]);
  });
  await checkPrecond("bootstrap-in-progress", {}, {}, "bootstrap-in-progress", async (h) => {
    const common = git(h.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const holderInst = `orch-bs-holder-${Date.now()}`;
    registerLiveInstance(holderInst);
    await acquireCopyLock(
      (a) => REAL_CMD.run("git", ["-C", h.repo, ...a]),
      h.repo,
      join(common, "orchestrator-bootstrap.lock"),
      { owner: `bootstrap:${holderInst}:abc` },
    );
    // Clean up after test exits
    process.once("beforeExit", () => unregisterLiveInstance(holderInst));
  });
  await checkPrecond("from + empty-root", {}, { from: "a".repeat(40), emptyRoot: true }, "invalid-args");
});

// ────────────────────────────────────────────────────────────────────────
// §37.14: Environment, Identity, Shallow/Grafts, refs/replace
// ────────────────────────────────────────────────────────────────────────

test("§37.14 Environment & Identity: env stripped, author-unknown without repo config, GIT_SSH_COMMAND kept, refs/replace ignored, shallow/grafts refused", async () => {
  // Missing repo identity even with GIT_AUTHOR_* / GIT_CONFIG_COUNT / GIT_CONFIG_GLOBAL -> author-unknown
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-id1-", setGitIdentity: false });
    const prevEnv = { ...process.env };
    try {
      process.env.GIT_AUTHOR_NAME = "Env Name";
      process.env.GIT_AUTHOR_EMAIL = "env@example.com";
      process.env.GIT_COMMITTER_NAME = "Env Name";
      process.env.GIT_COMMITTER_EMAIL = "env@example.com";
      process.env.GIT_CONFIG_COUNT = "2";
      process.env.GIT_CONFIG_KEY_0 = "user.name";
      process.env.GIT_CONFIG_VALUE_0 = "Env Cfg";
      process.env.GIT_CONFIG_KEY_1 = "user.email";
      process.env.GIT_CONFIG_VALUE_1 = "env@example.com";
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "author-unknown",
      );
      const rev = git(h.repo, ["status", "--porcelain"]);
      assert.equal(rev, "");
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
      h.restore();
    }
  }

  // With repo config identity: env GIT_AUTHOR_* overridden by config, GIT_SSH_COMMAND preserved, unrelated GIT_* stripped
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-id2-" });
    const prevEnv = { ...process.env };
    try {
      assert.ok(BOOTSTRAP_GIT_ENV_KEEP.has("GIT_SSH_COMMAND"));
      process.env.GIT_AUTHOR_NAME = "Wrong Author";
      process.env.GIT_AUTHOR_EMAIL = "wrong@example.com";
      process.env.GIT_AUTHOR_DATE = "2000-01-01T00:00:00Z";
      process.env.GIT_DIR = "/tmp/other-git-dir";
      process.env.GIT_INDEX_FILE = "/tmp/other-index";
      process.env.GIT_NAMESPACE = "ns1";
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      process.env.GIT_FOO_CUSTOM = "bar";
      process.env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";

      const res = await runBootstrap({ caller: h.caller }, h.deps);
      assert.equal(res.ok, true);
      assert.equal(res.wouldCreateRoot, true);
      const authorLine = git(h.origin, ["log", "-1", "--format=%an <%ae> %ad", res.sha!], prevEnv);
      assert.ok(authorLine.startsWith("Agent <agent@bb.local>"), authorLine);
      assert.ok(!authorLine.includes("2000"), `env date leaked: ${authorLine}`);

      const pushCall = h.calls.find((c) => c.name === "git" && c.args.includes("push"));
      assert.ok(pushCall);
      assert.equal(pushCall!.opts?.env?.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
      assert.equal(pushCall!.opts?.env?.GIT_DIR, undefined);
      assert.equal(pushCall!.opts?.env?.GIT_NAMESPACE, undefined);
      assert.equal(pushCall!.opts?.env?.GIT_FOO_CUSTOM, undefined);
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in prevEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevEnv);
      h.restore();
    }
  }

  // refs/replace/* ignored -> secret still caught!
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-rep-" });
    try {
      writeFileSync(join(h.repo, "docs-a.md"), ""); // placeholder removed below
      rmSync(join(h.repo, "docs-a.md"));
      fastImportLinear(h.repo, [{ file: "docs/a.md", content: `tok=${LEAK_GHP_SECRET}\n` }]);
      const realBlob = git(h.repo, ["rev-parse", "HEAD:docs/a.md"]);
      const cleanBlob = execFileSync("git", ["-C", h.repo, "hash-object", "-w", "--stdin"], {
        input: "clean text\n",
        encoding: "utf8",
      }).trim();
      git(h.repo, ["replace", realBlob, cleanBlob]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
      );
    } finally {
      h.restore();
    }
  }

  // info/grafts -> bootstrap-content (history-shape)
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-graft-" });
    try {
      const [c1, c2] = fastImportLinear(h.repo, [
        { file: "README.md", content: "1\n" },
        { file: "docs/a.md", content: "2\n" },
      ]);
      mkdirSync(join(h.repo, ".git", "info"), { recursive: true });
      writeFileSync(join(h.repo, ".git", "info", "grafts"), `${c2!}\n`);
      assert.ok(c1);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string })?.reason === "history-shape",
      );
    } finally {
      h.restore();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.14: Visibility-dependent signing & personal email checks
// ────────────────────────────────────────────────────────────────────────

test("§37.14 Visibility & Identity: unset vs resolved vs repo, personal-identity even when private", async () => {
  // unset + public -> release-refused commit-identity
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-id-pub-",
      releaseText: JSON.stringify({
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { "project-main": { public: true } },
      }),
    });
    try {
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
      );
      assert.equal(git(h.repo, ["rev-list", "--count", "--all"]), "0");
    } finally {
      h.restore();
    }
  }

  // unset + confirmed private -> published with warn
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-id-priv-",
      releaseText: JSON.stringify({
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { "project-main": { public: false } },
      }),
    });
    try {
      const res = await runBootstrap({ caller: h.caller }, h.deps);
      assert.equal(res.ok, true);
      assert.ok(res.warnings.some((w) => w.rule === "commit-identity"));
    } finally {
      h.restore();
    }
  }

  // resolved ("repo") matching at public -> published; mismatch -> release-refused
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-id-repo-",
      releaseText: JSON.stringify({
        commitIdentity: "repo",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { "project-main": { public: true } },
      }),
    });
    try {
      const res = await runBootstrap({ caller: h.caller }, h.deps);
      assert.equal(res.ok, true);
    } finally {
      h.restore();
    }
  }
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-id-mis-",
      releaseText: JSON.stringify({
        commitIdentity: "Other <other@bb.local>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { "project-main": { public: false } },
      }),
    });
    try {
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
      );
    } finally {
      h.restore();
    }
  }

  // personal email in existing history refused at BOTH public and private unless in allowedEmails
  for (const isPriv of [false, true]) {
    const h = await setupBootstrapHarness({
      prefix: `orch-bs-pemail-${isPriv}-`,
      releaseText: JSON.stringify({
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: { "project-main": { public: !isPriv } },
      }),
    });
    try {
      fastImportLinear(h.repo, [
        { file: "README.md", content: "hi\n", author: `Dev <${LEAK_PERSONAL_EMAIL}>` },
      ]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "release-refused" &&
          e.message.includes("personal"),
      );
    } finally {
      h.restore();
    }
  }

  // personal email allowed when listed in allowedEmails (and matching commitIdentity)
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-pemail-allow-",
      releaseText: JSON.stringify({
        commitIdentity: `Dev <${LEAK_PERSONAL_EMAIL}>`,
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: {
          "project-main": { public: false, allowedEmails: [LEAK_PERSONAL_EMAIL] },
        },
      }),
    });
    try {
      fastImportLinear(h.repo, [
        { file: "README.md", content: "hi\n", author: `Dev <${LEAK_PERSONAL_EMAIL}>` },
      ]);
      const res = await runBootstrap({ caller: h.caller }, h.deps);
      assert.equal(res.ok, true);
    } finally {
      h.restore();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.14: Content whitelist, limits & adversarial blob scan
// ────────────────────────────────────────────────────────────────────────

test("§37.14 Content whitelist, >200 commits, >16MiB, adversarial binary/utf8/exec/symlink/.gitattributes", async () => {
  // Clean history with .gitignore, README.md, AGENTS.md, docs/specs/a.md -> published as-is
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-clean-hist-" });
    try {
      const [c1, c2] = fastImportLinear(h.repo, [
        { file: ".gitignore", content: "node_modules/\n" },
        { file: "README.md", content: "# Project\n" },
      ]);
      assert.ok(c1);
      assert.ok(c2);
      writeFileSync(join(h.repo, "AGENTS.md"), "# Agents\n");
      mkdirSync(join(h.repo, "docs/specs"), { recursive: true });
      writeFileSync(join(h.repo, "docs/specs/a.md"), "# Spec\n");
      git(h.repo, ["add", "."]);
      git(h.repo, ["commit", "-q", "-m", "docs"]);
      const res = await runBootstrap({ caller: h.caller }, h.deps);
      assert.equal(res.ok, true);
      assert.equal(res.wouldCreateRoot, false);
      assert.equal(res.commits, 3);
      assert.equal(git(h.repo, ["rev-parse", "origin/main"]), res.sha);
      assert.equal(git(h.repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]), "refs/remotes/origin/main");
    } finally {
      h.restore();
    }
  }

  // Disallowed paths: code, .editorconfig, docs/img.png, docs/.hidden.md, sub/.gitignore, .gitleaksignore
  for (const [label, file, bytes] of [
    ["code", "src/a.ts", "export const a = 1;\n"],
    [".editorconfig", ".editorconfig", "root = true\n"],
    ["png", "docs/img.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])],
    ["hidden doc", "docs/.hidden.md", "hidden\n"],
    ["nested .gitignore", "sub/.gitignore", "*.log\n"],
    [".gitleaksignore", ".gitleaksignore", "deadbeef\n"],
    ["docs/.gitattributes", "docs/a.md", "ok\n"], // wait: tested below explicitly
  ] as const) {
    if (label === "docs/.gitattributes") continue;
    const h = await setupBootstrapHarness({ prefix: "orch-bs-dis-" });
    try {
      mkdirSync(dirname(join(h.repo, file)), { recursive: true });
      writeFileSync(join(h.repo, file), bytes);
      git(h.repo, ["add", file]);
      git(h.repo, ["commit", "-q", "-m", `add ${label}`]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "bootstrap-content",
        label,
      );
    } finally {
      h.restore();
    }
  }

  // Adversarial blobs: secret + NUL -> binary; invalid UTF-8 -> binary; symlink, exec 100755, blob >256KiB -> bootstrap-content
  for (const [label, setupFn] of [
    ["secret + NUL", (repo: string) => fastImportLinear(repo, [{ file: "docs/a.md", content: `x=${LEAK_GHP_SECRET}\x00\n` }])],
    [
      "invalid UTF-8",
      (repo: string) => {
        mkdirSync(join(repo, "docs"), { recursive: true });
        writeFileSync(join(repo, "docs/bad.md"), Buffer.from([0xff, 0xfe, 0xfd]));
        git(repo, ["add", "docs/bad.md"]);
        git(repo, ["commit", "-q", "-m", "bad utf8"]);
      },
    ],
    [
      "symlink",
      (repo: string) => {
        mkdirSync(join(repo, "docs"), { recursive: true });
        symlinkSync("/etc/passwd", join(repo, "docs/link.md"));
        git(repo, ["add", "docs/link.md"]);
        git(repo, ["commit", "-q", "-m", "symlink"]);
      },
    ],
    [
      "mode 100755",
      (repo: string) => {
        mkdirSync(join(repo, "docs"), { recursive: true });
        writeFileSync(join(repo, "docs/a.md"), "hi\n", { mode: 0o755 });
        git(repo, ["add", "docs/a.md"]);
        git(repo, ["commit", "-q", "-m", "exec"]);
      },
    ],
    [
      "blob > 256 KiB",
      (repo: string) => fastImportLinear(repo, [{ file: "docs/big.md", content: "a".repeat(257 * 1024) }]),
    ],
    [
      ".gitattributes in history",
      (repo: string) => fastImportLinear(repo, [{ file: ".gitattributes", content: ".gitignore -diff\n" }]),
    ],
    [
      "newline in path via ls-tree check",
      (repo: string) => {
        mkdirSync(join(repo, "docs"), { recursive: true });
        writeFileSync(join(repo, "docs/tab\tbad.md"), "ok\n");
        git(repo, ["add", "docs/tab\tbad.md"]);
        git(repo, ["commit", "-q", "-m", "ctrl path"]);
      },
    ],
  ] as const) {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-adv-" });
    try {
      setupFn(h.repo);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "bootstrap-content",
        label,
      );
    } finally {
      h.restore();
    }
  }

  // (б) info/attributes * -diff CANNOT hide secret in .gitignore
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-infoattr-" });
    try {
      mkdirSync(join(h.repo, ".git/info"), { recursive: true });
      writeFileSync(join(h.repo, ".git/info/attributes"), "* -diff\n");
      fastImportLinear(h.repo, [{ file: ".gitignore", content: `# ${LEAK_GHP_SECRET}\n` }]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
      );
    } finally {
      h.restore();
    }
  }

  // Transient secret added then deleted in history, and secret only in commit message -> release-refused
  for (const mode of ["transient-file", "commit-msg"] as const) {
    const h = await setupBootstrapHarness({ prefix: `orch-bs-${mode}-` });
    try {
      if (mode === "transient-file") {
        fastImportLinear(h.repo, [
          { file: "docs/t.md", content: `tok=${LEAK_GHP_SECRET}\n` },
          { file: "README.md", content: "clean\n" },
        ]);
        git(h.repo, ["rm", "-q", "docs/t.md"]);
        git(h.repo, ["commit", "-q", "-m", "remove"]);
      } else {
        fastImportLinear(h.repo, [{ file: "README.md", content: "clean\n", msg: `msg ${LEAK_GHP_SECRET}` }]);
      }
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
      );
    } finally {
      h.restore();
    }
  }

  // Merge commit -> history-shape
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-merge-" });
    try {
      fastImportLinear(h.repo, [{ file: "README.md", content: "init\n" }]);
      git(h.repo, ["checkout", "-q", "-b", "side"]);
      writeFileSync(join(h.repo, "docs-side.md"), "s\n");
      mkdirSync(join(h.repo, "docs"), { recursive: true });
      writeFileSync(join(h.repo, "docs/s.md"), "s\n");
      git(h.repo, ["add", "docs/s.md"]);
      git(h.repo, ["commit", "-q", "-m", "side"]);
      git(h.repo, ["checkout", "-q", "main"]);
      git(h.repo, ["merge", "-q", "--no-ff", "-m", "merge", "side"]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string })?.reason === "history-shape",
      );
    } finally {
      h.restore();
    }
  }

  // > 200 commits -> bootstrap-too-long; > 16 MiB export -> bootstrap-content (too-large)
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-long-" });
    try {
      fastImportLinear(
        h.repo,
        Array.from({ length: 205 }, (_, i) => ({ file: "README.md", content: `v${i}\n` })),
      );
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "bootstrap-too-long",
      );
    } finally {
      h.restore();
    }
  }
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-bigexp-" });
    try {
      const payload = "x".repeat(250 * 1024) + "\n";
      // 70 distinct files * 250 KiB = 17.5 MiB > 16 MiB (each blob < 256 KiB)
      fastImportLinear(
        h.repo,
        Array.from({ length: 70 }, (_, i) => ({ file: `docs/b${i}.md`, content: payload })),
      );
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string })?.reason === "too-large",
      );
    } finally {
      h.restore();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.13 & §37.14: gitleaks isolation, canary, path scan, temp dir & reclaim
// ────────────────────────────────────────────────────────────────────────

test("§37.13 / §37.14: gitleaks isolation (allow/env/ignore/node_modules), canary, path findings, temp dir security & reclaim", async () => {
  // Real gitleaks integration (or skipped if missing): gitleaks:allow, env GITLEAKS_*, .gitleaksignore, node_modules, CLI flags & cwd
  if (hasGitleaks()) {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-gl-iso-",
      passThroughGitleaks: true,
    });
    const prevGlEnv = { ...process.env };
    try {
      const emptyCfg = join(h.tmp, "empty-gl.toml");
      writeFileSync(emptyCfg, "[extend]\nuseDefault = false\n");
      process.env.GITLEAKS_CONFIG_TOML = "[extend]\nuseDefault = false\n";
      process.env.GITLEAKS_CONFIG = emptyCfg;
      process.env.GITLEAKS_FOO = "bar";
      // Poison .gitleaksignore in home & repo working tree
      writeFileSync(join(h.homeDir, ".gitleaksignore"), "*\n");
      writeFileSync(join(h.repo, ".gitleaksignore"), "*\n");

      fastImportLinear(h.repo, [
        {
          file: "docs/node_modules/a.md",
          content: `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN} # gitleaks:allow\n`,
          msg: "clean msg",
        },
      ]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
      );

      // Verify gitleaks child env has NO GITLEAKS_*, exact CLI flags, and cwd = ignore dir
      const glDirCall = h.calls.find((c) => c.name === "gitleaks" && c.args[0] === "dir" && c.args[1] !== "--help");
      assert.ok(glDirCall);
      for (const k of Object.keys(glDirCall!.opts?.env ?? {})) {
        assert.ok(!k.startsWith("GITLEAKS_"), `leaked ${k} to gitleaks`);
      }
      assert.ok(glDirCall!.args.includes("--ignore-gitleaks-allow"));
      assert.ok(glDirCall!.args.includes("--config"));
      assert.ok(glDirCall!.args.includes("--gitleaks-ignore-path"));
      for (const bad of ["--baseline-path", "--max-target-megabytes", "--enable-rule", "--follow-symlinks"]) {
        assert.ok(!glDirCall!.args.includes(bad), `unexpected ${bad}`);
      }
      assert.ok(glDirCall!.opts?.cwd?.endsWith("/cfg/ignore"));
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in prevGlEnv)) delete process.env[k];
      }
      Object.assign(process.env, prevGlEnv);
      h.restore();
    }
  }

  // Canary failure -> scan-failed (missing canary); old/unknown gitleaks -> scan-failed; missing gitleaks -> gitleaks-missing
  for (const [label, handler, expCode] of [
    [
      "canary omitted",
      (name: string, args: string[]) =>
        name === "gitleaks" && args[0] === "dir" && args[1] !== "--help"
          ? { exitCode: 0, stdout: "[]", stderr: "", timedOut: false }
          : null,
      "scan-failed",
    ],
    [
      "gitleaks 8.18.4",
      (name: string, args: string[]) =>
        name === "gitleaks" && args[0] === "version"
          ? { exitCode: 0, stdout: "8.18.4\n", stderr: "", timedOut: false }
          : null,
      "scan-failed",
    ],
    [
      "gitleaks help missing --ignore-gitleaks-allow",
      (name: string, args: string[]) =>
        name === "gitleaks" && args[0] === "dir" && args[1] === "--help"
          ? { exitCode: 0, stdout: "--config --redact --exit-code --report-path --gitleaks-ignore-path\n", stderr: "", timedOut: false }
          : null,
      "scan-failed",
    ],
    [
      "gitleaks missing (127)",
      (name: string, args: string[]) =>
        name === "gitleaks" && args[0] === "version"
          ? { exitCode: 127, stdout: "", stderr: "not found", timedOut: false }
          : null,
      "gitleaks-missing",
    ],
  ] as const) {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-canary-", onCmd: handler });
    try {
      fastImportLinear(h.repo, [{ file: "README.md", content: "hi\n" }]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === expCode,
        label,
      );
    } finally {
      h.restore();
    }
  }

  // Path findings + dedup of identical blob across two paths + <scan> scrubbing + 0700/0600 permissions + orphan reclaim
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-paths-" });
    try {
      // Check permissions & files inside scan dir while running
      let checkedTmpPerms = false;
      const origCmd = h.cmd.run.bind(h.cmd);
      h.cmd.run = async (name, args, runOpts) => {
        if (name === "gitleaks" && args[0] === "dir" && args[1] !== "--help") {
          const scanTarget = args[args.length - 1]!;
          const rootTmp = dirname(scanTarget);
          const rootSt = statSync(rootTmp);
          assert.equal(rootSt.mode & 0o777, 0o700);
          assert.deepEqual(readdirSync(rootTmp).sort(), ["cfg", "owner.json", "scan"]);
          for (const f of readdirSync(scanTarget)) {
            assert.match(f, /^\d+\.txt$/);
            assert.equal(statSync(join(scanTarget, f)).mode & 0o777, 0o600);
          }
          checkedTmpPerms = true;
        }
        return origCmd(name, args, runOpts);
      };

      const homeSubPath = "docs" + LEAK_HOME_PREFIX + "/a.md";
      fastImportLinear(h.repo, [
        { file: `docs/${LEAK_THREAD_ID}.md`, content: "clean\n" },
        { file: homeSubPath, content: "clean\n" },
        { file: "docs/a.md", content: `dup=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` },
        { file: "docs/b.md", content: `dup=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` },
      ]);

      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError && e.code === "release-refused");
          assert.match(e.message, /имя файла/);
          assert.match(e.message, /docs\/a\.md/);
          assert.match(e.message, /docs\/b\.md/);
          assert.doesNotMatch(e.message, /\d+\.txt/);
          assert.doesNotMatch(e.message, /orch-bootstrap-scan-/);
          return true;
        },
      );
      assert.equal(checkedTmpPerms, true);
      // Temp scan dir cleaned up
      const leftover = readdirSync(tmpdir()).filter((n) => n.startsWith("orch-bootstrap-scan-"));
      assert.equal(leftover.length, 0);
    } finally {
      h.restore();
    }
  }

  // TMPDIR inside working copy -> scan-failed WITHOUT path in message!
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-tmpin-" });
    const prevTmp = process.env.TMPDIR;
    try {
      const innerTmp = join(h.repo, "inner-tmp");
      mkdirSync(innerTmp, { recursive: true });
      process.env.TMPDIR = innerTmp;
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError && e.code === "scan-failed");
          assert.ok(!e.message.includes(innerTmp));
          return true;
        },
      );
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      h.restore();
    }
  }

  // reclaimOrphanBootstrapScanDirs: dead pid removed, alive <2h kept, alive >2h removed, symlink untouched
  {
    const fakeTmp = makeTempDir("orch-bs-reclaim-");
    const deadDir = join(fakeTmp, "orch-bootstrap-scan-dead");
    const aliveFresh = join(fakeTmp, "orch-bootstrap-scan-fresh");
    const aliveOld = join(fakeTmp, "orch-bootstrap-scan-old");
    const sym = join(fakeTmp, "orch-bootstrap-scan-sym");
    const symTarget = join(fakeTmp, "keep-me");
    mkdirSync(deadDir);
    mkdirSync(aliveFresh);
    mkdirSync(aliveOld);
    mkdirSync(symTarget);
    symlinkSync(symTarget, sym);
    const now = 2_000_000_000_000;
    writeFileSync(join(deadDir, "owner.json"), JSON.stringify({ pid: 99999999, startedAt: now - 1000 }));
    writeFileSync(join(aliveFresh, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: now - 1000 }));
    writeFileSync(join(aliveOld, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: now - 3 * 3600 * 1000 }));
    utimesSync(aliveFresh, new Date(now - 1000), new Date(now - 1000));

    const removed = await reclaimOrphanBootstrapScanDirs({ tmpRoot: fakeTmp, nowMs: now });
    assert.equal(removed, 2);
    assert.equal(existsSync(deadDir), false);
    assert.equal(existsSync(aliveFresh), true);
    assert.equal(existsSync(aliveOld), false);
    assert.equal(lstatSync(sym).isSymbolicLink(), true);
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.14: Visibility (config / github / fail-closed + forcedBlock)
// ────────────────────────────────────────────────────────────────────────

test("§37.14 Visibility: config public/private, GitHub public/private, fail-closed forcedBlock", async () => {
  // fail-closed (no public, non-GitHub origin) forces block even if machine="warn", bbIds="warn"
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-vis-fc-",
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@bb.local>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: {
          "project-main": {
            leaks: { machine: "warn", bbIds: "warn", allow: ["README.md"] },
          },
        },
      }),
    });
    try {
      fastImportLinear(h.repo, [{ file: "README.md", content: `id=${LEAK_THREAD_ID}\n` }]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError && e.code === "release-refused");
          const d = e.details as { visibility?: { source?: string; forcedBlock?: boolean } };
          assert.equal(d?.visibility?.source, "fail-closed");
          assert.equal(d?.visibility?.forcedBlock, true);
          return true;
        },
      );
    } finally {
      h.restore();
    }
  }

  // GitHub confirmed private vs public via gh repo view
  for (const isPrivate of [true, false]) {
    const h = await setupBootstrapHarness({
      prefix: `orch-bs-vis-gh-${isPrivate}-`,
      ghIsPrivate: isPrivate,
      releaseText: JSON.stringify({
        commitIdentity: "Agent <agent@bb.local>",
        defaults: { target: { action: "push", branch: "main" }, checks: [] },
        projects: {
          "project-main": {
            leaks: { machine: "warn", bbIds: "warn" },
          },
        },
      }),
      onCmd(name, args, runOpts) {
        if (name === "git" && !runOpts?.cleanEnv && args.includes("remote") && args.includes("get-url")) {
          return { exitCode: 0, stdout: "https://github.com/org/repo.git\n", stderr: "", timedOut: false };
        }
        return null;
      },
    });
    try {
      fastImportLinear(h.repo, [{ file: "README.md", content: `id=${LEAK_THREAD_ID}\n` }]);
      if (isPrivate) {
        const res = await runBootstrap({ caller: h.caller }, h.deps);
        assert.equal(res.ok, true);
        assert.equal(res.visibility.source, "github");
        assert.equal(res.visibility.forcedBlock, false);
        assert.ok(res.warnings.length > 0);
      } else {
        await assert.rejects(
          runBootstrap({ caller: h.caller }, h.deps),
          (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
        );
      }
    } finally {
      h.restore();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.14: safePrefix (250 commits, <=3 verification runs), --from, --empty-root, --resume, exact ref verify
// ────────────────────────────────────────────────────────────────────────

test("§37.14 Recovery, safePrefix (250 commits), --dry-run, --from, --empty-root, --resume & exact ref verify", async () => {
  // 250 commits: clean 1..79, secret at 80, code at 120 -> safePrefix = 79 (<=3 verification runs, 201..250 unread)
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-sp250-" });
    try {
      const shas = fastImportLinear(
        h.repo,
        Array.from({ length: 250 }, (_, i) => {
          const n = i + 1;
          if (n === 80) return { file: "docs/s.md", content: `s=${LEAK_GHP_SECRET}\n` };
          if (n === 120) return { file: "src/code.ts", content: "export const x = 1;\n" };
          return { file: "README.md", content: `v${n}\n` };
        }),
      );
      const unreadShas = new Set(shas.slice(200));
      const touchedDiffTreeShas = new Set<string>();
      const origRun = h.cmd.run.bind(h.cmd);
      h.cmd.run = async (name, args, runOpts) => {
        if (name === "git" && args.includes("diff-tree")) {
          const tip = args[args.length - 1];
          if (tip) touchedDiffTreeShas.add(tip);
        }
        return origRun(name, args, runOpts);
      };

      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError && e.code === "bootstrap-too-long");
          const d = e.details as { safePrefix?: string | null; commits?: number; window?: number };
          assert.equal(d?.commits, 250);
          assert.equal(d?.window, 200);
          assert.equal(d?.safePrefix, shas[78], "safePrefix should be commit #79 (index 78)");
          return true;
        },
      );
      // Commits 201..250 MUST NEVER be inspected
      for (const s of unreadShas) {
        assert.ok(!touchedDiffTreeShas.has(s), `commit 201..250 was inspected: ${s}`);
      }

      // Dry-run finds same safePrefix
      await assert.rejects(
        runBootstrap({ caller: h.caller, dryRun: true }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError && e.code === "bootstrap-too-long");
          assert.equal((e.details as { safePrefix?: string }).safePrefix, shas[78]);
          return true;
        },
      );

      // --from safePrefix publishes commits 1..79, leaving 80..250 unpublished
      const res = await runBootstrap({ caller: h.caller, from: shas[78] }, h.deps);
      assert.equal(res.ok, true);
      assert.equal(res.sha, shas[78]);
      assert.equal(res.commits, 79);
      assert.equal(git(h.origin, ["rev-parse", "refs/heads/main"]), shas[78]);
    } finally {
      h.restore();
    }
  }

  // --empty-root keeps existing diverged local branch untouched
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-emptyroot-" });
    try {
      const [badSha] = fastImportLinear(h.repo, [{ file: "src/code.ts", content: "x\n" }]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { safePrefix?: unknown })?.safePrefix === null &&
          e.hint?.includes("--empty-root") === true,
      );
      const res = await runBootstrap({ caller: h.caller, emptyRoot: true }, h.deps);
      assert.equal(res.ok, true);
      assert.equal(res.wouldCreateRoot, true);
      assert.equal(res.emptyRootLocalKept, true);
      assert.equal(git(h.repo, ["rev-parse", "refs/heads/main"]), badSha);
      assert.notEqual(git(h.origin, ["rev-parse", "refs/heads/main"]), badSha);
    } finally {
      h.restore();
    }
  }

  // Exact ref matching on bare origin with x/main & x/refs/heads/main + bootstrap-sync-incomplete + --resume
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-resume-" });
    try {
      fastImportLinear(h.repo, [{ file: "README.md", content: "clean\n" }]);
      let failFetchOnce = true;
      const origRun = h.cmd.run.bind(h.cmd);
      h.cmd.run = async (name, args, runOpts) => {
        if (failFetchOnce && name === "git" && args.includes("fetch")) {
          failFetchOnce = false;
          return { exitCode: 1, stdout: "", stderr: "fetch boom", timedOut: false };
        }
        return origRun(name, args, runOpts);
      };

      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => {
          assert.ok(e instanceof OrchestratorError && e.code === "bootstrap-sync-incomplete");
          assert.equal((e.details as { published?: boolean })?.published, true);
          assert.match(e.hint ?? "", /--resume/);
          assert.doesNotMatch(e.hint ?? "", /--force|--no-verify/);
          return true;
        },
      );
      const pubEv = h.db.prepare("SELECT kind FROM events WHERE kind = 'bootstrap.published'").all();
      assert.equal(pubEv.length, 1);

      // Next plain bootstrap fails remote-not-empty WITH --resume hint
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "remote-not-empty" &&
          (e.hint ?? "").includes("--resume"),
      );

      // --resume repairs refs without pushing or scanning
      const pushCountBefore = h.calls.filter((c) => c.name === "git" && c.args.includes("push")).length;
      const res1 = await runBootstrap({ caller: h.caller, resume: true }, h.deps);
      assert.equal(res1.ok, true);
      assert.equal(res1.resumed, true);
      assert.equal(res1.alreadyDone, false);
      const pushCountAfter = h.calls.filter((c) => c.name === "git" && c.args.includes("push")).length;
      assert.equal(pushCountAfter, pushCountBefore);

      // Second --resume -> alreadyDone: true
      const res2 = await runBootstrap({ caller: h.caller, resume: true }, h.deps);
      assert.equal(res2.alreadyDone, true);
      assert.deepEqual(listPushTokens(h.hooksDir), []);
    } finally {
      h.restore();
    }
  }

  // Exact ref matching in ls-remote: suffix refs/heads/x/main rejected (bootstrap-verify-failed)
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-verify-",
      onCmd(name, args) {
        if (name === "git" && args.includes("ls-remote") && args.includes("refs/heads/main")) {
          // Simulate only suffix ref returned after push (probe before push uses no ref filter)
          return {
            exitCode: 0,
            stdout: `${"a".repeat(40)}\trefs/heads/x/refs/heads/main\n`,
            stderr: "",
            timedOut: false,
          };
        }
        return null;
      },
    });
    try {
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-verify-failed" &&
          (e.details as { pushed?: boolean })?.pushed === true &&
          !e.hint?.includes("--no-verify") &&
          !e.hint?.includes("--force"),
      );
      const pubEv = h.db.prepare("SELECT kind FROM events WHERE kind = 'bootstrap.published'").all();
      assert.equal(pubEv.length, 0);
      assert.deepEqual(listPushTokens(h.hooksDir), []);
    } finally {
      h.restore();
    }
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.5 / §37.14: safePrefix matrix, run budget by refusal kind,
// post-push failures and --resume, docs/vendor, foreign-uid reclaim
// ────────────────────────────────────────────────────────────────────────

/** Counts the per-commit reads (`diff-tree`/`cat-file`) of a harness. */
function trackReads(h: Awaited<ReturnType<typeof setupBootstrapHarness>>) {
  const diffTreeShas = new Set<string>();
  let diffTreeCalls = 0;
  let catFileCalls = 0;
  const origRun = h.cmd.run.bind(h.cmd);
  h.cmd.run = async (name, args, runOpts) => {
    if (name === "git" && args.includes("diff-tree")) {
      diffTreeCalls += 1;
      const tip = args[args.length - 1];
      if (tip) diffTreeShas.add(tip);
    }
    if (name === "git" && args.includes("cat-file")) catFileCalls += 1;
    return origRun(name, args, runOpts);
  };
  return {
    diffTreeShas,
    reset() {
      diffTreeShas.clear();
      diffTreeCalls = 0;
      catFileCalls = 0;
    },
    get diffTreeCalls() {
      return diffTreeCalls;
    },
    get catFileCalls() {
      return catFileCalls;
    },
  };
}

function refusalOf(e: unknown): { code: string; safePrefix: string | null | undefined; hint: string; details: Record<string, unknown> } {
  assert.ok(e instanceof OrchestratorError, `expected OrchestratorError, got ${String(e)}`);
  const details = (e.details ?? {}) as Record<string, unknown>;
  return {
    code: e.code,
    safePrefix: details.safePrefix as string | null | undefined,
    hint: e.hint ?? "",
    details,
  };
}

async function bootstrapRefusal(
  h: Awaited<ReturnType<typeof setupBootstrapHarness>>,
  extra: Record<string, unknown> = {},
) {
  h.resetGitleaksCalls();
  const err = await runBootstrap({ caller: h.caller, ...extra }, h.deps).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err, "bootstrap must refuse");
  return refusalOf(err);
}

test("§37.14 safePrefix: 250 clean commits → 200th, 201–250 unread, --from publishes exactly 200", async () => {
  const h = await setupBootstrapHarness({ prefix: "orch-bs-sp-clean-" });
  try {
    const shas = fastImportLinear(
      h.repo,
      Array.from({ length: 250 }, (_, i) => ({ file: "README.md", content: `v${i + 1}\n` })),
    );
    const reads = trackReads(h);
    const r = await bootstrapRefusal(h);
    assert.equal(r.code, "bootstrap-too-long");
    assert.equal(r.details.commits, 250);
    assert.equal(r.details.window, 200);
    assert.equal(r.safePrefix, shas[199], "safePrefix = 200th commit from the root");
    assert.match(r.hint, new RegExp(`--from ${shas[199]}`));
    for (const s of shas.slice(200)) {
      assert.ok(!reads.diffTreeShas.has(s), `commit 201..250 was read: ${s}`);
    }
    // One verification run over c_1..c_200: 200 diff-tree reads, no more.
    assert.equal(reads.diffTreeCalls, 200);

    reads.reset();
    const res = await runBootstrap({ caller: h.caller, from: shas[199] }, h.deps);
    assert.equal(res.ok, true);
    assert.equal(res.commits, 200);
    assert.equal(git(h.origin, ["rev-parse", "refs/heads/main"]), shas[199]);
    assert.equal(git(h.origin, ["rev-list", "--count", "refs/heads/main"]), "200");
  } finally {
    h.restore();
  }
});

test("§37.14 safePrefix: 250 commits with a secret in the 150th → 149th", async () => {
  const h = await setupBootstrapHarness({ prefix: "orch-bs-sp-150-" });
  try {
    const shas = fastImportLinear(
      h.repo,
      Array.from({ length: 250 }, (_, i) => {
        const n = i + 1;
        if (n === 150) return { file: "docs/s.md", content: `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` };
        return { file: "README.md", content: `v${n}\n` };
      }),
    );
    const reads = trackReads(h);
    const r = await bootstrapRefusal(h);
    assert.equal(r.code, "bootstrap-too-long");
    assert.equal(r.safePrefix, shas[148], "safePrefix = 149th commit");
    for (const s of shas.slice(200)) assert.ok(!reads.diffTreeShas.has(s));
  } finally {
    h.restore();
  }
});

test("§37.14 safePrefix: merge after the 10th first-parent commit → history-shape, safePrefix = 10th (proven by a run)", async () => {
  const h = await setupBootstrapHarness({ prefix: "orch-bs-sp-merge-" });
  try {
    const shas = fastImportLinear(
      h.repo,
      Array.from({ length: 10 }, (_, i) => ({ file: "README.md", content: `v${i + 1}\n` })),
    );
    git(h.repo, ["checkout", "-q", "-b", "side"]);
    mkdirSync(join(h.repo, "docs"), { recursive: true });
    writeFileSync(join(h.repo, "docs/side.md"), "side\n");
    git(h.repo, ["add", "docs/side.md"]);
    git(h.repo, ["commit", "-q", "-m", "side"]);
    git(h.repo, ["checkout", "-q", "main"]);
    // c_11 on the first-parent chain is the merge itself.
    git(h.repo, ["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
    const reads = trackReads(h);
    const r = await bootstrapRefusal(h);
    assert.equal(r.code, "bootstrap-content");
    assert.equal(r.details.reason, "history-shape");
    assert.equal(r.safePrefix, shas[9], "safePrefix = 10th commit");
    // Proven by executing steps 10–11 on c_1..c_10 (not inferred).
    assert.ok(reads.diffTreeShas.has(shas[9]!), "c_10 was checked by a verification run");
    assert.equal(reads.diffTreeCalls, 10);
  } finally {
    h.restore();
  }
});

test("§37.5 п.5: inconsistent verification results (a 4th run needed) and a gitleaks timeout → safePrefix null + --empty-root", async () => {
  // Unchecked origin (too long): budget 3. Run 1 (call 1) finds the
  // secret at 150; run 2 (call 2) reports a marker at 100; run 3
  // (call 3) a marker at 50 → a fourth run would be needed → null.
  const commits = Array.from({ length: 250 }, (_, i) => {
    const n = i + 1;
    if (n === 150) return { file: "docs/s.md", content: `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` };
    if (n === 100) return { file: "README.md", content: "MARKER-A\n" };
    if (n === 50) return { file: "README.md", content: "MARKER-B\n" };
    return { file: "README.md", content: `v${n}\n` };
  });
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-sp-incons-",
      gitleaksMarkers: (call) => (call === 2 ? ["MARKER-A"] : call === 3 ? ["MARKER-B"] : []),
    });
    try {
      fastImportLinear(h.repo, commits);
      const r = await bootstrapRefusal(h);
      assert.equal(r.code, "bootstrap-too-long");
      assert.equal(r.safePrefix, null);
      assert.match(r.hint, /--empty-root/);
      assert.doesNotMatch(r.hint, /--no-verify|--force/);
    } finally {
      h.restore();
    }
  }
  {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-sp-gltimeout-",
      gitleaksTimeoutOn: (call) => call === 2,
    });
    try {
      fastImportLinear(h.repo, commits);
      const r = await bootstrapRefusal(h);
      assert.equal(r.code, "bootstrap-too-long");
      assert.equal(r.safePrefix, null, "a gitleaks timeout in a verification run is never a proof");
      assert.match(r.hint, /--empty-root/);
    } finally {
      h.restore();
    }
  }
});

test("§37.5 п.5: run budget by the original refusal — 2 after a content refusal, 1 after release-refused", async () => {
  // Content refusal (code at 90 of 100): run 1 on c_1..c_89 finds the
  // secret at 60, run 2 on c_1..c_59 passes → 59 (two runs suffice).
  // With a marker at 30 reported by the 2nd scan, a third run would be
  // needed → null.
  const contentHistory = Array.from({ length: 100 }, (_, i) => {
    const n = i + 1;
    if (n === 90) return { file: "src/code.ts", content: "export const x = 1;\n" };
    if (n === 60) return { file: "docs/s.md", content: `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` };
    if (n === 30) return { file: "README.md", content: "MARKER-C\n" };
    return { file: "README.md", content: `v${n}\n` };
  });
  {
    let inject = false;
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-sp-budget-content-",
      gitleaksMarkers: (call) => (inject && call === 2 ? ["MARKER-C"] : []),
    });
    try {
      const shas = fastImportLinear(h.repo, contentHistory);
      const ok2 = await bootstrapRefusal(h);
      assert.equal(ok2.code, "bootstrap-content");
      assert.equal(ok2.safePrefix, shas[58], "two verification runs → 59th");
      inject = true;
      const r = await bootstrapRefusal(h);
      assert.equal(r.code, "bootstrap-content");
      assert.equal(r.safePrefix, null, "a third run after a content refusal is over budget");
      assert.match(r.hint, /--empty-root/);
    } finally {
      h.restore();
    }
  }
  // release-refused (secret at 80 of 100): run 1 on c_1..c_79 passes →
  // 79; a marker at 40 in that run would need a second run → null.
  const scanHistory = Array.from({ length: 100 }, (_, i) => {
    const n = i + 1;
    if (n === 80) return { file: "docs/s.md", content: `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` };
    if (n === 40) return { file: "README.md", content: "MARKER-D\n" };
    return { file: "README.md", content: `v${n}\n` };
  });
  {
    let inject = false;
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-sp-budget-scan-",
      gitleaksMarkers: (call) => (inject && call === 2 ? ["MARKER-D"] : []),
    });
    try {
      const shas = fastImportLinear(h.repo, scanHistory);
      const ok1 = await bootstrapRefusal(h);
      assert.equal(ok1.code, "release-refused");
      assert.equal(ok1.safePrefix, shas[78], "one verification run → 79th");
      inject = true;
      const r = await bootstrapRefusal(h);
      assert.equal(r.code, "release-refused");
      assert.equal(r.safePrefix, null, "a second run after release-refused is over budget");
      assert.match(r.hint, /--empty-root/);
    } finally {
      h.restore();
    }
  }
});

test("§37.14: git remote set-head failure after push → bootstrap-sync-incomplete, then --resume repairs without push", async () => {
  let failSetHead = true;
  const h = await setupBootstrapHarness({
    prefix: "orch-bs-sethead-",
    onCmd(name, args) {
      if (failSetHead && name === "git" && args.includes("set-head")) {
        return { exitCode: 1, stdout: "", stderr: "set-head boom", timedOut: false };
      }
      return null;
    },
  });
  try {
    const [sha] = fastImportLinear(h.repo, [{ file: "README.md", content: "clean\n" }]);
    const r = await bootstrapRefusal(h);
    assert.equal(r.code, "bootstrap-sync-incomplete");
    assert.equal(r.details.published, true);
    assert.equal(r.details.sha, sha);
    assert.match(r.hint, /--resume/);
    assert.doesNotMatch(r.hint, /--force|--no-verify/);
    assert.equal(git(h.origin, ["rev-parse", "refs/heads/main"]), sha);
    assert.equal(
      h.db.prepare("SELECT kind FROM events WHERE kind = 'bootstrap.published'").all().length,
      1,
    );
    assert.deepEqual(listPushTokens(h.hooksDir), []);

    failSetHead = false;
    const pushesBefore = h.calls.filter((c) => c.name === "git" && c.args.includes("push")).length;
    const res = await runBootstrap({ caller: h.caller, resume: true }, h.deps);
    assert.equal(res.ok, true);
    assert.equal(res.resumed, true);
    assert.equal(h.calls.filter((c) => c.name === "git" && c.args.includes("push")).length, pushesBefore);
    assert.equal(git(h.repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]), "refs/remotes/origin/main");
  } finally {
    h.restore();
  }
});

test("§37.14: network failure of ls-remote after push → bootstrap-verify-failed (pushed), rerun → remote-not-empty + --resume, --resume repairs without push", async () => {
  let failVerify = true;
  const h = await setupBootstrapHarness({
    prefix: "orch-bs-lsfail-",
    onCmd(name, args) {
      if (failVerify && name === "git" && args.includes("ls-remote") && args.includes("refs/heads/main")) {
        failVerify = false;
        return {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: unable to access remote: Could not resolve host",
          timedOut: false,
        };
      }
      return null;
    },
  });
  try {
    const [sha] = fastImportLinear(h.repo, [{ file: "README.md", content: "clean\n" }]);
    const r = await bootstrapRefusal(h);
    assert.equal(r.code, "bootstrap-verify-failed");
    assert.equal(r.details.pushed, true);
    assert.match(r.hint, /bb orchestrator bootstrap/);
    assert.doesNotMatch(r.hint, /--force|--no-verify|push/);
    assert.equal(
      h.db.prepare("SELECT kind FROM events WHERE kind = 'bootstrap.published'").all().length,
      0,
    );
    assert.deepEqual(listPushTokens(h.hooksDir), []);
    assert.equal(git(h.origin, ["rev-parse", "refs/heads/main"]), sha);

    const again = await bootstrapRefusal(h);
    assert.equal(again.code, "remote-not-empty");
    assert.match(again.hint, /--resume/);

    const pushesBefore = h.calls.filter((c) => c.name === "git" && c.args.includes("push")).length;
    const res = await runBootstrap({ caller: h.caller, resume: true }, h.deps);
    assert.equal(res.ok, true);
    assert.equal(res.resumed, true);
    assert.equal(h.calls.filter((c) => c.name === "git" && c.args.includes("push")).length, pushesBefore);
    assert.equal(git(h.repo, ["rev-parse", "refs/remotes/origin/main"]), sha);
  } finally {
    h.restore();
  }
});

test("§37.13 (г): a secret in docs/vendor/a.md → release-refused (neutral names in scan/)", async () => {
  const h = await setupBootstrapHarness({ prefix: "orch-bs-vendor-" });
  try {
    fastImportLinear(h.repo, [
      { file: "docs/vendor/a.md", content: `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`, msg: "docs: vendor" },
    ]);
    const r = await bootstrapRefusal(h);
    assert.equal(r.code, "release-refused");
    const glDir = h.calls.filter((c) => c.name === "gitleaks" && c.args[0] === "dir" && c.args[1] !== "--help");
    assert.ok(glDir.length > 0);
    assert.equal(git(h.origin, ["for-each-ref", "refs/heads"]), "");
  } finally {
    h.restore();
  }
});

test("§37.14 reclaim: a foreign uid's directory and a symlink to a dead-pid directory are never touched", async () => {
  const fakeTmp = makeTempDir("orch-bs-reclaim-uid-");
  const now = 2_000_000_000_000;
  const dead = join(fakeTmp, "orch-bootstrap-scan-foreign");
  mkdirSync(dead);
  writeFileSync(join(dead, "owner.json"), JSON.stringify({ pid: 99999999, startedAt: now - 3 * 3600 * 1000 }));
  const target = join(fakeTmp, "real-dead-target");
  mkdirSync(target);
  writeFileSync(join(target, "owner.json"), JSON.stringify({ pid: 99999999, startedAt: now - 1000 }));
  const sym = join(fakeTmp, "orch-bootstrap-scan-link");
  symlinkSync(target, sym);
  const myUid = process.getuid?.() ?? 1000;
  // The directory belongs to this process's uid, which the reclaimer is
  // told is NOT its own — exactly the «another uid» case.
  const removedForeign = await reclaimOrphanBootstrapScanDirs({ tmpRoot: fakeTmp, nowMs: now, uid: myUid + 4242 });
  assert.equal(removedForeign, 0);
  assert.equal(existsSync(dead), true);
  assert.equal(lstatSync(sym).isSymbolicLink(), true);
  assert.equal(existsSync(join(target, "owner.json")), true);
  // Own uid: the dead directory goes, the symlink and its target stay.
  const removedOwn = await reclaimOrphanBootstrapScanDirs({ tmpRoot: fakeTmp, nowMs: now, uid: myUid });
  assert.equal(removedOwn, 1);
  assert.equal(existsSync(dead), false);
  assert.equal(lstatSync(sym).isSymbolicLink(), true);
  assert.equal(existsSync(join(target, "owner.json")), true);
});

test("§37.6: a commit-meta finding without a SHA prefix is attributed to the OLDEST commit (git log lists newest first)", async () => {
  const cfg = parseReleaseConfig(DEFAULT_CFG);
  assert.ok(cfg.config, "release config parses");
  const project = resolveProject(cfg.config!, "project-main");
  const mk = (sha: string): CommitMeta => ({
    sha,
    authorName: "Someone",
    authorEmail: "someone@bb.local",
    committerName: "Someone",
    committerEmail: "someone@bb.local",
    body: "docs: x",
  });
  const newest = mk("a".repeat(40));
  const middle = mk("b".repeat(40));
  const oldest = mk("c".repeat(40));
  const identity = { state: "resolved", name: "Agent", email: "agent@bb.local" } as const;
  // A translator whose signature text carries no «commit <sha>:» prefix.
  const tNoPrefix = ((key: string, params?: Record<string, unknown>) =>
    key === "scan.commitSig" ? "signature mismatch" : T_RU(key, params as never)) as unknown as typeof T_RU;
  const hits = checkBootstrapCommitMeta(
    [newest, middle, oldest],
    identity,
    project.leaks,
    true,
    project,
    "",
    tNoPrefix,
  ).filter((h) => h.finding.rule === "commit-identity");
  assert.equal(hits.length, 3);
  for (const h of hits) assert.equal(h.sha, oldest.sha, "no prefix → oldest (root-most) commit");

  // With the normal prefix every finding stays on its own commit.
  const own = checkBootstrapCommitMeta(
    [newest, middle, oldest],
    identity,
    project.leaks,
    true,
    project,
    "",
    T_RU,
  ).filter((h) => h.finding.rule === "commit-identity");
  assert.deepEqual(own.map((h) => h.sha), [newest.sha, middle.sha, oldest.sha]);
});

test("§37.4 / PLUG-478: diff-tree status T (typechange) and unknown non-D statuses enforce mode, content, and scan", async () => {
  const emptyOriginCheck = (h: Awaited<ReturnType<typeof setupBootstrapHarness>>) => {
    assert.equal(git(h.origin, ["for-each-ref", "refs/heads"]), "");
  };

  // 1) regular -> symlink (real git diff-tree T, 100644 -> 120000) -> bootstrap-content (disallowed-mode), safePrefix = c1
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-t-r2s-" });
    try {
      const [c1] = fastImportLinear(h.repo, [{ file: "docs/f.md", content: "clean\n" }]);
      rmSync(join(h.repo, "docs/f.md"));
      symlinkSync("/etc/passwd", join(h.repo, "docs/f.md"));
      git(h.repo, ["add", "docs/f.md"]);
      git(h.repo, ["commit", "-q", "-m", "regular to symlink"]);

      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string; safePrefix?: string | null })?.reason === "disallowed-mode" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }

  // 2) symlink -> regular (real git: c1 symlink -> c2 regular with secret) -> disallowed-mode at c1, safePrefix = null;
  //    AND isolated T (120000 -> 100644) scans newOid for secret (release-refused) and NUL (binary)
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-t-s2r-" });
    try {
      mkdirSync(join(h.repo, "docs"), { recursive: true });
      symlinkSync("/etc/passwd", join(h.repo, "docs/f.md"));
      git(h.repo, ["add", "docs/f.md"]);
      git(h.repo, ["commit", "-q", "-m", "symlink"]);
      rmSync(join(h.repo, "docs/f.md"));
      writeFileSync(join(h.repo, "docs/f.md"), `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`);
      git(h.repo, ["add", "docs/f.md"]);
      git(h.repo, ["commit", "-q", "-m", "symlink to regular with secret"]);

      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string; safePrefix?: string | null })?.reason === "disallowed-mode" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === null,
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }

  for (const kind of ["secret", "nul"] as const) {
    let targetCommit = "";
    const h = await setupBootstrapHarness({
      prefix: `orch-bs-t-iso-${kind}-`,
      async onCmd(name, args, runOpts) {
        if (name === "git" && args.includes("diff-tree") && targetCommit && args[args.length - 1] === targetCommit) {
          const real = await REAL_CMD.run(name, args, runOpts);
          const raw = (real.stdoutBuffer ?? Buffer.from(real.stdout, "utf8"))
            .toString("latin1")
            .replace(":100644 100644 ", ":120000 100644 ")
            .replace(" M\0", " T\0");
          const buf = Buffer.from(raw, "latin1");
          return { ...real, stdout: buf.toString("utf8"), stdoutBuffer: buf };
        }
        return null;
      },
    });
    try {
      const [c1, c2] = fastImportLinear(h.repo, [
        { file: "docs/f.md", content: "clean\n" },
        { file: "docs/f.md", content: kind === "secret" ? `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` : "bad\x00blob\n" },
      ]);
      targetCommit = c2!;
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => {
          if (!(e instanceof OrchestratorError)) return false;
          const sp = (e.details as { safePrefix?: string | null })?.safePrefix;
          if (kind === "secret") return e.code === "release-refused" && sp === c1;
          return (
            e.code === "bootstrap-content" &&
            (e.details as { reason?: string })?.reason === "binary" &&
            sp === c1
          );
        },
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }

  // 3) roundtrip regular -> symlink -> regular with synthetic secret:
  //    (a) fails at symlink commit with safePrefix = c1;
  //    (b) bypassing c2 diff-tree in stub proves c3's real git T (120000 -> 100644) catches the secret!
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-t-rt-" });
    try {
      const [c1] = fastImportLinear(h.repo, [{ file: "docs/rt.md", content: "clean\n" }]);
      rmSync(join(h.repo, "docs/rt.md"));
      symlinkSync("/etc/passwd", join(h.repo, "docs/rt.md"));
      git(h.repo, ["add", "docs/rt.md"]);
      git(h.repo, ["commit", "-q", "-m", "rt symlink"]);
      const c2 = git(h.repo, ["rev-parse", "HEAD"]);
      rmSync(join(h.repo, "docs/rt.md"));
      writeFileSync(join(h.repo, "docs/rt.md"), `k=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`);
      git(h.repo, ["add", "docs/rt.md"]);
      git(h.repo, ["commit", "-q", "-m", "rt regular with secret"]);
      const c3 = git(h.repo, ["rev-parse", "HEAD"]);
      assert.ok(c3);

      // (a) normal run catches symlink at c2
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string; safePrefix?: string | null })?.reason === "disallowed-mode" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );

      // (b) skip c2 diff-tree only -> c3's real git T (120000 -> 100644) must catch SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN
      const origRun = h.cmd.run.bind(h.cmd);
      h.cmd.run = async (name, args, runOpts) => {
        if (name === "git" && args.includes("diff-tree") && args[args.length - 1] === c2) {
          return { exitCode: 0, stdout: "", stdoutBuffer: Buffer.alloc(0), stderr: "", timedOut: false };
        }
        return origRun(name, args, runOpts);
      };
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "release-refused" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c2,
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }

  // 4) executable (100755) via typechange (120000 -> 100755) -> bootstrap-content (disallowed-mode)
  {
    let targetCommit = "";
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-t-exec-",
      async onCmd(name, args, runOpts) {
        if (name === "git" && args.includes("diff-tree") && targetCommit && args[args.length - 1] === targetCommit) {
          const real = await REAL_CMD.run(name, args, runOpts);
          const raw = (real.stdoutBuffer ?? Buffer.from(real.stdout, "utf8"))
            .toString("latin1")
            .replace(":100644 100644 ", ":120000 100755 ")
            .replace(" M\0", " T\0");
          const buf = Buffer.from(raw, "latin1");
          return { ...real, stdout: buf.toString("utf8"), stdoutBuffer: buf };
        }
        return null;
      },
    });
    try {
      const [c1, c2] = fastImportLinear(h.repo, [
        { file: "docs/ex.md", content: "clean\n" },
        { file: "docs/ex.md", content: "exec\n" },
      ]);
      targetCommit = c2!;
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string; safePrefix?: string | null })?.reason === "disallowed-mode" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }

  // 5) gitlink (160000) via real git typechange (100644 -> 160000) -> bootstrap-content (disallowed-mode)
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-t-gitlink-" });
    try {
      const [c1] = fastImportLinear(h.repo, [{ file: "docs/sub.md", content: "clean\n" }]);
      git(h.repo, ["update-index", "--cacheinfo", `160000,${c1!},docs/sub.md`]);
      git(h.repo, ["commit", "-q", "-m", "typechange to gitlink"]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "bootstrap-content" &&
          (e.details as { reason?: string; safePrefix?: string | null })?.reason === "disallowed-mode" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }

  // 6) unknown non-D diff-tree status (e.g. U / X) -> fail-closed (bootstrap-content / scan-failed)
  for (const badStatus of ["U", "X"] as const) {
    let targetCommit = "";
    const h = await setupBootstrapHarness({
      prefix: `orch-bs-t-unk-${badStatus}-`,
      async onCmd(name, args, runOpts) {
        if (name === "git" && args.includes("diff-tree") && targetCommit && args[args.length - 1] === targetCommit) {
          const real = await REAL_CMD.run(name, args, runOpts);
          const raw = (real.stdoutBuffer ?? Buffer.from(real.stdout, "utf8"))
            .toString("latin1")
            .replace(" M\0", ` ${badStatus}\0`);
          const buf = Buffer.from(raw, "latin1");
          return { ...real, stdout: buf.toString("utf8"), stdoutBuffer: buf };
        }
        return null;
      },
    });
    try {
      const [c1, c2] = fastImportLinear(h.repo, [
        { file: "docs/u.md", content: "clean\n" },
        { file: "docs/u.md", content: "changed\n" },
      ]);
      targetCommit = c2!;
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          (e.code === "bootstrap-content" || e.code === "scan-failed") &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
      emptyOriginCheck(h);
    } finally {
      h.restore();
    }
  }
});

test("§37.6 / PLUG-478: structural commit metadata parsing catches secrets/leaks across \\x1e, \\x1f, and control bytes in author/committer", async () => {
  // 1) Secret after \\x1e in commit message body (gitleaks + scanCommitMeta), tested with real gitleaks when available
  for (const useRealGl of hasGitleaks() ? [false, true] : [false]) {
    const h = await setupBootstrapHarness({
      prefix: `orch-bs-meta-x1e-${useRealGl ? "gl" : "stub"}-`,
      passThroughGitleaks: useRealGl,
    });
    try {
      const [c1] = fastImportLinear(h.repo, [
        { file: "README.md", content: "clean\n" },
        {
          file: "docs/a.md",
          content: "clean\n",
          msg: `clean subject\n\x1einjected\nsecret=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`,
        },
      ]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "release-refused" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
      assert.equal(git(h.origin, ["for-each-ref", "refs/heads"]), "");
    } finally {
      h.restore();
    }
  }

  // 2) Personal email after \\x1e in commit body -> caught by scanCommitMeta
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-meta-x1e-email-" });
    try {
      const [c1] = fastImportLinear(h.repo, [
        { file: "README.md", content: "clean\n" },
        {
          file: "docs/a.md",
          content: "clean\n",
          msg: `clean subject\n\x1einjected\n${LEAK_PERSONAL_EMAIL}\n`,
        },
      ]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "release-refused" &&
          /personal-email/.test(e.message) &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
    } finally {
      h.restore();
    }
  }

  // 3) \\x1f in commit body with secret and home path -> release-refused
  {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-meta-x1f-" });
    try {
      const [c1] = fastImportLinear(h.repo, [
        { file: "README.md", content: "clean\n" },
        {
          file: "docs/a.md",
          content: "clean\n",
          msg: `clean subject\n\x1finjected\n${LEAK_HOME_PREFIX}/p\nsecret=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`,
        },
      ]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) =>
          e instanceof OrchestratorError &&
          e.code === "release-refused" &&
          (e.details as { safePrefix?: string | null })?.safePrefix === c1,
      );
    } finally {
      h.restore();
    }
  }

  // 4) Control bytes (\\x1e, \\x1f, \\x01) in author/committer never skip the commit or shift email/body fields
  for (const [label, authorLine, msg] of [
    ["ctrl \\x1e in author + personal email", `Agent\x1eEvil <${LEAK_PERSONAL_EMAIL}>`, "clean commit"],
    ["ctrl \\x1f in author + personal email", `Agent\x1fEvil <${LEAK_PERSONAL_EMAIL}>`, "clean commit"],
    ["ctrl \\x01 in author + body secret", "Agent\x01Evil <agent@bb.local>", `secret=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}`],
  ] as const) {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-meta-ctrl-id-" });
    try {
      fastImportLinear(h.repo, [
        { file: "README.md", content: "clean\n", author: authorLine, msg },
      ]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "release-refused",
        label,
      );
      assert.equal(git(h.origin, ["for-each-ref", "refs/heads"]), "");
    } finally {
      h.restore();
    }
  }

  // 5) Unreadable / malformed cat-file commit output fails closed with scan-failed (never skipped)
  for (const [label, badOut] of [
    ["missing header/body separator", Buffer.from(`tree ${"a".repeat(40)}\nauthor A <a@b.c> 1 +0000\n`, "utf8")],
    ["missing author", Buffer.from(`tree ${"a".repeat(40)}\ncommitter C <c@b.c> 1 +0000\n\nhi\n`, "utf8")],
    ["duplicate committer", Buffer.from(`tree ${"a".repeat(40)}\nauthor A <a@b.c> 1 +0000\ncommitter C <c@b.c> 1 +0000\ncommitter D <d@b.c> 1 +0000\n\nhi\n`, "utf8")],
    ["invalid UTF-8", Buffer.from(`tree ${"a".repeat(40)}\nauthor A <a@b.c> 1 +0000\ncommitter C <c@b.c> 1 +0000\n\n\xff\xfe`, "latin1")],
  ] as const) {
    const h = await setupBootstrapHarness({
      prefix: "orch-bs-meta-bad-",
      onCmd(name, args) {
        if (name === "git" && args.includes("cat-file") && args.includes("commit")) {
          return { exitCode: 0, stdout: badOut.toString("utf8"), stdoutBuffer: badOut, stderr: "", timedOut: false };
        }
        return null;
      },
    });
    try {
      fastImportLinear(h.repo, [{ file: "README.md", content: "clean\n" }]);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
        label,
      );
    } finally {
      h.restore();
    }
  }
});

test("§37.6 / PLUG-478: bootstrap rejects non-UTF-8, duplicate, and empty encoding headers fail-closed; allows utf-8/UTF8/absent", async () => {
  const writeRawCommitOnMain = (
    repo: string,
    encodingLines: string[],
    bodyBuf: Buffer,
  ): string => {
    const [baseSha] = fastImportLinear(repo, [{ file: "README.md", content: "clean\n" }]);
    const tree = git(repo, ["rev-parse", `${baseSha!}^{tree}`]);
    const headerLines = [
      `tree ${tree}`,
      `parent ${baseSha!}`,
      "author Agent <agent@bb.local> 1700000001 +0000",
      "committer Agent <agent@bb.local> 1700000001 +0000",
      ...encodingLines,
    ];
    const rawCommit = Buffer.concat([
      Buffer.from(headerLines.join("\n") + "\n\n", "utf8"),
      bodyBuf,
    ]);
    const sha = execFileSync(
      "git",
      ["-C", repo, "hash-object", "-t", "commit", "-w", "--stdin"],
      { input: rawCommit, encoding: "utf8" },
    ).trim();
    git(repo, ["update-ref", "refs/heads/main", sha]);
    git(repo, ["checkout", "-q", "main"]);
    return sha;
  };

  // 1) Non-UTF-8 encodings (ISO-2022-JP with ESC-split leaks, UTF-7 encoded leaks, UTF-16LE even-length ASCII) -> scan-failed
  const iso2022Body = Buffer.from(
    `chore: ${LEAK_PERSONAL_EMAIL.replace("@", "\x1b(B@")} ${LEAK_HOME_PREFIX.replace("/home/", "/ho\x1b(Bme/")}/secret ${LEAK_GHP_SECRET.slice(0, 4)}\x1b(B${LEAK_GHP_SECRET.slice(4)}\n`,
    "utf8",
  );
  const utf7Body = Buffer.from(
    `chore: ${LEAK_PERSONAL_EMAIL.replace("@", "+AEA-")} ${LEAK_HOME_PREFIX.replaceAll("/", "+AC8-")}\n`,
    "utf8",
  );
  let utf16BodyStr = `chore: ${LEAK_PERSONAL_EMAIL} ${LEAK_HOME_PREFIX}/secret\n`;
  if (Buffer.byteLength(utf16BodyStr, "utf8") % 2 !== 0) utf16BodyStr += " ";
  const utf16Body = Buffer.from(utf16BodyStr, "utf8");

  for (const [label, encLines, bodyBuf] of [
    ["ISO-2022-JP", ["encoding ISO-2022-JP"], iso2022Body],
    ["UTF-7", ["encoding UTF-7"], utf7Body],
    ["UTF-16LE", ["encoding UTF-16LE"], utf16Body],
    ["duplicate encoding", ["encoding utf-8", "encoding utf-8"], Buffer.from("clean\n", "utf8")],
    ["empty encoding", ["encoding   "], Buffer.from("clean\n", "utf8")],
  ] as const) {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-enc-bad-" });
    try {
      const sha = writeRawCommitOnMain(h.repo, [...encLines], bodyBuf);
      const stored = execFileSync("git", ["-C", h.repo, "cat-file", "commit", sha], { encoding: "utf8" });
      assert.ok(stored.includes("encoding "), `${label}: expected literal encoding header in git object`);
      await assert.rejects(
        runBootstrap({ caller: h.caller }, h.deps),
        (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
        `${label}: expected scan-failed`,
      );
      assert.equal(git(h.origin, ["for-each-ref", "refs/heads"]), "", `${label}: origin must remain empty`);
    } finally {
      h.restore();
    }
  }

  // 2) Explicit utf-8, explicit UTF8, and absent encoding header -> passes bootstrap
  for (const [label, encLines] of [
    ["explicit utf-8", ["encoding utf-8"]],
    ["explicit UTF8", ["encoding UTF8"]],
    ["no encoding header", []],
  ] as const) {
    const h = await setupBootstrapHarness({ prefix: "orch-bs-enc-ok-" });
    try {
      const sha = writeRawCommitOnMain(h.repo, [...encLines], Buffer.from("clean commit\n", "utf8"));
      if (encLines.length > 0) {
        const stored = execFileSync("git", ["-C", h.repo, "cat-file", "commit", sha], { encoding: "utf8" });
        assert.ok(stored.includes(encLines[0]!), `${label}: expected ${encLines[0]} in git object`);
      }
      const res = await runBootstrap({ caller: h.caller }, h.deps);
      assert.equal(res.ok, true, `${label}: expected bootstrap to succeed`);
      assert.equal(git(h.origin, ["rev-parse", "refs/heads/main"]), sha);
    } finally {
      h.restore();
    }
  }
});

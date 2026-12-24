/**
 * Acceptance suite for orchestrator-zero-leak.md §3.1/§3.2 (PLUG-460,
 * часть 1): Snapshot Sandbox, real bwrap launch, preflight + prefix
 * unhold and the fail-closed patch return (Б1–Б4, Б7, Б8 + Б3/§4.3/Б6
 * integration). Isolation checks run the REAL bwrap — nothing is mocked
 * where the kernel boundary is what is being verified.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { hostname } from "node:os";
import {
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import {
  DLP_CONFIG_SECRETS,
  DLP_TEST_SECRET,
} from "./fixtures/leak-samples.js";
import { makeTempDir } from "./helpers/temp.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { BUILTIN_UNAVAILABLE_PATTERNS } from "../src/policy.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import {
  CACHE_DIR_PATTERNS,
  LOCK_FILE_PATTERNS,
  SANDBOX_PRLIMIT_AS,
  SANDBOX_PRLIMIT_CPU,
  SANDBOX_PRLIMIT_NPROC,
  SANDBOX_UNAVAILABLE_HOLD_MS,
  SANDBOX_UNAVAILABLE_REASON_PREFIX,
  buildBwrapArgs,
  buildSandboxProbeArgs,
  collectAndApplySandboxPatch,
  createSnapshotSandbox,
  destroySnapshotSandbox,
  detectHostSystemDirs,
  matchesConfidentialPath,
  probeSandbox,
  runInSandbox,
  SANDBOX_APPLY_LOCK_NAME,
  SANDBOX_APPLY_LOCK_TTL_MS,
  resolveTargetGitDir,
  syncSandboxRouteHolds,
  withControlLock,
  validateSandboxExtraEnv,
  withCrossProcessApplyLock,
  type SandboxHandle,
  type SandboxManifest,
} from "../src/zero-leak-sandbox.js";

// ── Fixtures ────────────────────────────────────────────────────────

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function writeRel(root: string, rel: string, content: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeRepo(files: Record<string, string>): { repo: string; base: string } {
  const repo = join(makeTempDir("zls-"), "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, ["config", "user.name", "Agent"]);
  git(repo, ["config", "user.email", "agent@example.invalid"]);
  writeRel(repo, "seed.txt", "seed\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "seed"]);
  for (const [rel, content] of Object.entries(files)) writeRel(repo, rel, content);
  git(repo, ["add", "-A", "-f"]);
  git(repo, ["commit", "-q", "-m", "fixture"]);
  return { repo, base: git(repo, ["rev-parse", "HEAD"]).trim() };
}

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return new DelegationStore(db);
}

async function withSandbox(
  opts: { repo: string; base: string; confidentialPaths?: string[]; dlp?: ReturnType<typeof createDlpEngine> },
  fn: (handle: SandboxHandle, dlp: ReturnType<typeof createDlpEngine>) => Promise<void>,
): Promise<void> {
  const dlp = opts.dlp ?? createDlpEngine();
  const handle = await createSnapshotSandbox({
    repoRoot: opts.repo,
    baseSha: opts.base,
    taskKey: "ZL-1",
    confidentialPaths: opts.confidentialPaths ?? [],
    dlp,
  });
  try {
    await fn(handle, dlp);
  } finally {
    await destroySnapshotSandbox(handle);
  }
}

async function sh(handle: SandboxHandle, script: string) {
  return runInSandbox(handle, ["sh", "-c", script], { timeoutMs: 60_000 });
}

function status(repo: string): string {
  return git(repo, ["status", "--porcelain=v1", "--untracked-files=all"]);
}

// ── Unit-level contracts ────────────────────────────────────────────

test("§3.1 п.3: probe vector is the single canonical bwrap command", () => {
  assert.deepEqual(buildSandboxProbeArgs({ lib64: false }), [
    "--unshare-all", "--die-with-parent",
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib",
    "--proc", "/proc", "--dev", "/dev", "--", "true",
  ]);
  const withLib64 = buildSandboxProbeArgs({ lib64: true });
  assert.deepEqual(withLib64.slice(11, 14), ["--ro-bind", "/lib64", "/lib64"]);
});

test("§3.2 п.2: bwrap argv — clearenv first, full unshare-all, no caches, masks, prlimit inside", () => {
  const handle = {
    sandboxDir: "/tmp/bb-sandbox-unit",
    emptyMaskPath: "/tmp/bb-sandbox-unit.empty",
    confidentialMounts: [
      { relPath: "src/auth/secret.ts", kind: "file" as const },
      { relPath: "secrets/keys", kind: "dir" as const },
    ],
  };
  const args = buildBwrapArgs(handle, ["node", "agent.js"], {
    extraEnv: { CI: "1" },
    hostDirs: { lib64: true, etcAlternatives: true },
  });
  assert.equal(args[0], "--clearenv");
  assert.ok(args.indexOf("--clearenv") < args.indexOf("--setenv"));
  assert.ok(args.includes("--unshare-all"));
  assert.ok(!args.some((a) => /^--unshare-(?!all$)/.test(a)), "no selective --unshare-*");
  assert.ok(args.includes("--die-with-parent"));
  const joined = args.join(" ");
  for (const fragment of [
    "--ro-bind /usr /usr", "--ro-bind /bin /bin", "--ro-bind /lib /lib",
    "--ro-bind /lib64 /lib64", "--ro-bind /etc/alternatives /etc/alternatives",
    "--proc /proc", "--dev /dev", "--tmpfs /tmp", "--tmpfs /var/tmp",
    "--bind /tmp/bb-sandbox-unit /workspace", "--chdir /workspace",
    "--setenv HOME /tmp", "--setenv PATH /usr/local/bin:/usr/bin:/bin", "--setenv BB_SANDBOX 1",
    "--setenv CI 1",
    "--ro-bind /tmp/bb-sandbox-unit.empty /workspace/src/auth/secret.ts",
    "--tmpfs /workspace/secrets/keys",
  ]) {
    assert.ok(joined.includes(fragment), fragment);
  }
  assert.ok(!joined.includes("/dev/null"), "no /dev/null mask (nodev EACCES)");
  assert.ok(!joined.includes("resolv.conf"));
  for (const cache of [".npm", ".cache", ".yarn", ".pnpm-store", ".cargo"]) {
    assert.ok(!joined.includes(cache), cache);
  }
  const sep = args.indexOf("--");
  assert.deepEqual(args.slice(sep), [
    "--", "prlimit",
    `--nproc=${SANDBOX_PRLIMIT_NPROC}`, `--as=${SANDBOX_PRLIMIT_AS}`, `--cpu=${SANDBOX_PRLIMIT_CPU}`,
    "--", "node", "agent.js",
  ]);
  assert.equal(SANDBOX_PRLIMIT_NPROC, 64);
  assert.equal(SANDBOX_PRLIMIT_AS, 4294967296);
  assert.equal(SANDBOX_PRLIMIT_CPU, 1200);
});

test("§3.2 п.2: extraEnv rejects host identity and secret-shaped names", () => {
  for (const name of ["BB_THREAD_ID", "BB_SERVER_URL", "API_KEY", "GH_TOKEN", "APP_SECRET", "HOME", "PATH"]) {
    assert.throws(() => validateSandboxExtraEnv({ [name]: "x" }), /sandbox-env-rejected/, name);
  }
  assert.deepEqual(validateSandboxExtraEnv({ CI: "1", LANG: "C.UTF-8" }), [["CI", "1"], ["LANG", "C.UTF-8"]]);
});

test("§3.2 п.1: store.unhold lifts only the exact prefix; blank prefix removes nothing", () => {
  const store = makeStore();
  const until = Date.now() + 60_000;
  store.hold("web-gemini", until, `${SANDBOX_UNAVAILABLE_REASON_PREFIX} network namespace restricted`);
  store.hold("opencode", until, "quota: daily limit");
  store.hold("upper", until, "SANDBOX-UNAVAILABLE: other case");
  assert.equal(store.unhold("web-gemini", ""), false);
  assert.equal(store.unhold("web-gemini", "   "), false);
  assert.equal(store.unhold("opencode", SANDBOX_UNAVAILABLE_REASON_PREFIX), false);
  assert.equal(store.unhold("upper", SANDBOX_UNAVAILABLE_REASON_PREFIX), false);
  assert.equal(store.unhold("web-gemini", "%"), false);
  assert.equal(store.unhold("web-gemini", SANDBOX_UNAVAILABLE_REASON_PREFIX), true);
  assert.deepEqual(store.holds().map((h) => h.quota_group).sort(), ["opencode", "upper"]);
});

test("§3.2 п.1: bwrap namespace errors are built-in unavailable patterns", () => {
  const patterns = BUILTIN_UNAVAILABLE_PATTERNS as readonly string[];
  assert.ok(patterns.includes("bwrap: setting up uid map: Permission denied"));
  assert.ok(patterns.includes("loopback: Failed RTM_NEWADDR"));
});

test("confidential glob matching covers files, directories and ** forms", () => {
  const patterns = ["src/auth/secret.ts", "secrets/keys/**", "**/*.pem"];
  assert.ok(matchesConfidentialPath("src/auth/secret.ts", patterns));
  assert.ok(matchesConfidentialPath("secrets/keys/prod.pem", patterns));
  assert.ok(matchesConfidentialPath("secrets/keys", patterns));
  assert.ok(matchesConfidentialPath("deep/a/cert.pem", patterns));
  assert.ok(matchesConfidentialPath("cert.pem", patterns));
  assert.ok(!matchesConfidentialPath("src/auth/other.ts", patterns));
  assert.ok(!matchesConfidentialPath("secrets/public.txt", patterns));
});

// ── Б1 ──────────────────────────────────────────────────────────────

test("Б1 (real bwrap): one-commit sandbox git, no host history, no host env", async () => {
  const { repo, base } = makeRepo({ "src/index.ts": "export const x = 1;\n" });
  const parent = git(repo, ["rev-parse", "HEAD~1"]).trim();
  await withSandbox({ repo, base }, async (handle) => {
    const log = await sh(handle, "git log --all --format=%s");
    assert.equal(log.exitCode, 0, log.stderr);
    assert.deepEqual(log.stdout.trim().split("\n"), ["sandbox root snapshot"]);

    const author = await sh(handle, "git log -1 --format='%an <%ae> %at'");
    assert.equal(author.stdout.trim(), "BB Sandbox Agent <sandbox@localhost> 0");

    const common = await sh(handle, "git rev-parse --git-common-dir");
    assert.equal(common.stdout.trim(), ".git");

    for (const sha of [parent, base]) {
      const cat = await sh(handle, `git cat-file -e ${sha}`);
      assert.notEqual(cat.exitCode, 0, "host commit must not exist in the sandbox");
    }

    const env = await sh(handle, "env");
    assert.equal(env.exitCode, 0);
    const names = env.stdout.split("\n").map((l) => l.split("=")[0]).filter(Boolean).sort();
    assert.ok(!names.includes("BB_THREAD_ID"));
    assert.ok(!names.includes("BB_SERVER_URL"));
    assert.ok(env.stdout.includes("BB_SANDBOX=1"));
    assert.ok(env.stdout.includes("HOME=/tmp"));

    // --clearenv itself: a polluted parent environment does not leak in.
    const args = buildBwrapArgs(handle, ["env"], { hostDirs: await detectHostSystemDirs() });
    const polluted = execFileSync("bwrap", args, {
      encoding: "utf8",
      env: {
        ...process.env,
        BB_THREAD_ID: "thr_x",
        BB_SERVER_URL: "https://bb.example.test",
        GH_TOKEN: DLP_TEST_SECRET,
      },
    });
    assert.ok(!polluted.includes("BB_THREAD_ID"));
    assert.ok(!polluted.includes("BB_SERVER_URL"));
    assert.ok(!polluted.includes(DLP_TEST_SECRET));
  });
});

test("Б1: export-subst never writes host commit metadata into /workspace (tree is archived, not the commit)", async () => {
  const template = "$Format:%H|%P|%an|%ae|%cn|%ce|%s|%B$\n";
  const { repo, base } = makeRepo({
    ".gitattributes": "info.txt export-subst\n",
    "info.txt": template,
  });
  const parent = git(repo, ["rev-parse", "HEAD~1"]).trim();
  // Control: archiving the COMMIT does expand the placeholders on this Git.
  const expanded = execFileSync("git", ["-C", repo, "archive", "--format=tar", base, "info.txt"]);
  assert.ok(expanded.includes(Buffer.from(base)), "fixture must exercise export-subst");
  await withSandbox({ repo, base }, async (handle) => {
    const exported = readFileSync(join(handle.sandboxDir, "info.txt"), "utf8");
    assert.equal(exported, template, "the literal $Format:…$ template stays as-is");
    const committed = git(handle.sandboxDir, ["show", "HEAD:info.txt"]);
    assert.equal(committed, template);
    for (const leaked of [base, parent, "agent@example.invalid", "Agent|", "fixture"]) {
      assert.ok(!exported.includes(leaked), `snapshot file leaks ${leaked}`);
      assert.ok(!committed.includes(leaked), `sandbox commit leaks ${leaked}`);
    }
  });
});

// ── Б2 ──────────────────────────────────────────────────────────────

test("Б2 (real bwrap): confidential file/dir masked; patch keeps dist, drops garbage, applies new file", async () => {
  const { repo, base } = makeRepo({
    ".gitignore": "node_modules/\n*.log\ndist/\n",
    "src/auth/secret.ts": `export const key = "${DLP_TEST_SECRET}";\n`,
    "src/index.ts": 'import { key } from "./auth/secret.ts";\nif (!key) process.exit(9);\nconsole.log("loaded");\n',
    "secrets/keys/prod.pem": "pem-body\n",
    "dist/bundle.js": "console.log('bundle');\n",
  });
  // Sanity: on the host the transitive import works.
  const hostRun = execFileSync("node", ["--experimental-strip-types", "--no-warnings", "src/index.ts"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(hostRun.trim(), "loaded");
  writeRel(repo, "README.md", "foreign uncommitted edit\n");
  const before = status(repo);

  await withSandbox(
    { repo, base, confidentialPaths: ["src/auth/secret.ts", "secrets/keys/**"] },
    async (handle, dlp) => {
      assert.deepEqual(handle.confidentialMounts, [
        { relPath: "secrets/keys", kind: "dir" },
        { relPath: "src/auth/secret.ts", kind: "file" },
      ]);
      assert.deepEqual(handle.placeholderRelPaths.sort(), ["secrets/keys", "src/auth/secret.ts"]);
      // The secret never reached the snapshot on disk.
      assert.equal(readFileSync(join(handle.sandboxDir, "src/auth/secret.ts"), "utf8"), "");
      assert.equal(existsSync(join(handle.sandboxDir, "secrets/keys/prod.pem")), false);

      // The mask is the 0-byte read-only regular file OUTSIDE the snapshot.
      assert.equal(handle.emptyMaskPath, `${handle.sandboxDir}.empty`);
      const maskStat = lstatSync(handle.emptyMaskPath);
      assert.ok(maskStat.isFile());
      assert.equal(maskStat.size, 0);
      assert.equal(maskStat.mode & 0o777, 0o444);
      // Direct read: exit 0, exactly 0 bytes, nothing on stderr.
      const read = await runInSandbox(handle, ["cat", "/workspace/src/auth/secret.ts"], { timeoutMs: 60_000 });
      assert.equal(read.exitCode, 0, read.stderr);
      assert.equal(read.stdout, "");
      assert.equal(read.stderr, "");
      // Writing through the mask fails (read-only bind).
      const write = await sh(handle, "echo leaked > /workspace/src/auth/secret.ts");
      assert.notEqual(write.exitCode, 0);
      assert.match(write.stderr, /Read-only file system/i);
      assert.equal(readFileSync(handle.emptyMaskPath, "utf8"), "");
      const keys = await sh(handle, "ls -A secrets/keys | wc -l; touch secrets/keys/probe && echo writable");
      assert.equal(keys.stdout.trim().split("\n")[0], "0");
      const imp = await sh(handle, "node --experimental-strip-types --no-warnings src/index.ts");
      assert.notEqual(imp.exitCode, 0);
      assert.ok(!imp.stdout.includes("loaded"));

      const agent = await sh(
        handle,
        [
          "mkdir -p src/utils node_modules/pkg",
          "printf 'export const helper = 1;\\n' > src/utils/new-helper.ts",
          "echo junk > test.log",
          "echo x > node_modules/pkg/index.js",
          "echo '{}' > package-lock.json",
          "echo m > src/app.ts.map",
        ].join(" && "),
      );
      assert.equal(agent.exitCode, 0, agent.stderr);

      const res = await collectAndApplySandboxPatch({
        handle,
        targetRepoRoot: repo,
        dlp,
        taskKey: "ZL-1",
        route: "web-gemini",
        reportText: "Added a helper.",
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.ok(res.ok && res.applied);
      assert.deepEqual(res.ok && res.touchedPaths, ["src/utils/new-helper.ts"]);
      assert.equal(readFileSync(join(repo, "src/utils/new-helper.ts"), "utf8"), "export const helper = 1;\n");
      // Garbage cleaned in the sandbox, committed dist kept, placeholders untouched.
      assert.equal(existsSync(join(handle.sandboxDir, "test.log")), false);
      assert.equal(existsSync(join(handle.sandboxDir, "node_modules")), false);
      assert.equal(existsSync(join(handle.sandboxDir, "dist/bundle.js")), true);
      assert.equal(existsSync(join(handle.sandboxDir, "src/auth/secret.ts")), true);
      assert.equal(lstatSync(join(handle.sandboxDir, "secrets/keys")).isDirectory(), true);
      // Trusted tree: only the new file was added; foreign edit intact.
      assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "foreign uncommitted edit\n");
      assert.equal(readFileSync(join(repo, "dist/bundle.js"), "utf8"), "console.log('bundle');\n");
      assert.match(readFileSync(join(repo, "src/auth/secret.ts"), "utf8"), /export const key/);
      assert.equal(existsSync(join(repo, "package-lock.json")), false);
      assert.equal(existsSync(join(repo, "src/app.ts.map")), false);
      const after = status(repo);
      assert.equal(after, `${before}?? src/utils/new-helper.ts\n`);
      // Patch was written outside the sandbox.
      assert.equal(existsSync(handle.patchPath), true);
    },
  );
});

// ── Б3 + §4.3 + Б6 ──────────────────────────────────────────────────

function npmrcRepo() {
  return makeRepo({
    ".gitignore": "node_modules/\n",
    ".npmrc": [
      "registry=https://registry.example.test/",
      `//registry.example.test/:_authToken=${DLP_CONFIG_SECRETS.token}`,
      "always-auth=true",
      "",
    ].join("\n"),
    "README.md": "# Demo\n\nUsage notes.\n",
    "src/app.ts": "export const a = 1;\n",
    "src/legacy.ts": `const legacy = "${DLP_TEST_SECRET}";\nexport const v = 1;\n`,
  });
}

async function rejectCase(
  agent: (handle: SandboxHandle) => void,
  expected: { code: string; stage?: string },
  collectExtra: { confidentialPaths?: string[] } = {},
): Promise<void> {
  const { repo, base } = npmrcRepo();
  // Foreign uncommitted work in the trusted tree must survive any refusal.
  writeRel(repo, "src/app.ts", "export const a = 2; // local unsaved edit\n");
  writeRel(repo, "notes.txt", "untracked foreign notes\n");
  const before = status(repo);
  const snapshotFiles = git(repo, ["ls-files", "-s"]);
  await withSandbox({ repo, base }, async (handle, dlp) => {
    agent(handle);
    const res = await collectAndApplySandboxPatch({
      handle,
      targetRepoRoot: repo,
      dlp,
      taskKey: "ZL-1",
      route: "web-gemini",
      reportText: "done",
      ...collectExtra,
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(!res.ok && res.code, expected.code, JSON.stringify(res));
    if (expected.stage) assert.equal(!res.ok && res.stage, expected.stage);
  });
  assert.equal(status(repo), before);
  assert.equal(git(repo, ["ls-files", "-s"]), snapshotFiles);
  assert.equal(readFileSync(join(repo, "src/app.ts"), "utf8"), "export const a = 2; // local unsaved edit\n");
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# Demo\n\nUsage notes.\n");
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "untracked foreign notes\n");
}

test("Б3: Unmasking Oracle — a secret mask in an added line is refused before git apply", async () => {
  await rejectCase((handle) => {
    const masked = readFileSync(join(handle.sandboxDir, ".npmrc"), "utf8");
    const token = /__BB_REDACTED_SECRET_\d+__/.exec(masked)?.[0];
    assert.ok(token, "sandbox .npmrc is masked in place");
    assert.ok(!masked.includes(`_authToken=${DLP_CONFIG_SECRETS.token}`));
    writeRel(handle.sandboxDir, "src/leak.ts", `export const t = "${token}";\n`);
  }, { code: "dlp-violation", stage: "egress" });
});

test("§4.3: a symlink to an absolute host path is refused before git apply", async () => {
  await rejectCase((handle) => {
    symlinkSync("/etc/passwd", join(handle.sandboxDir, "evil-link"));
  }, { code: "symlink-violation", stage: "symlinks" });
});

test("Б6: an egress construct in a rendered document is refused before git apply", async () => {
  await rejectCase((handle) => {
    writeRel(handle.sandboxDir, "README.md",
      '# Demo\n\nUsage notes.\n<img src="https://attacker.tld/collect.png">\n');
  }, { code: "egress-violation", stage: "egress" });
});

test("§3.2 п.2 шаг 3: touching a confidential path is refused (policy list updated after snapshot)", async () => {
  await rejectCase((handle) => {
    writeRel(handle.sandboxDir, "src/private/notes.ts", "export const n = 1;\n");
  }, { code: "confidential-path-violation", stage: "confidential" }, {
    confidentialPaths: ["src/private/**"],
  });
});

test("Б3/§4.2: secondaryDlpScan refuses an unmapped secret BEFORE the trusted tree changes", async () => {
  await rejectCase((handle) => {
    // The '+' line is clean; the post-image still carries an unmapped
    // secret that only the in-memory post-image scan can see.
    writeRel(handle.sandboxDir, "src/legacy.ts", `const legacy = "${DLP_TEST_SECRET}";\nexport const v = 2;\n`);
  }, { code: "dlp-violation", stage: "secondary-dlp" });
});

test("Б3/§4.2: a raw secret in an added line is refused before git apply", async () => {
  await rejectCase((handle) => {
    writeRel(handle.sandboxDir, "src/config.ts", `export const token = "${DLP_TEST_SECRET}";\n`);
  }, { code: "dlp-violation" });
});

test("Б3: a valid patch with demasking in ' '/'-' lines applies to the trusted tree", async () => {
  const { repo, base } = npmrcRepo();
  writeRel(repo, "notes.txt", "untracked foreign notes\n");
  await withSandbox({ repo, base }, async (handle, dlp) => {
    const sandboxNpmrc = join(handle.sandboxDir, ".npmrc");
    const masked = readFileSync(sandboxNpmrc, "utf8");
    assert.match(masked, /_authToken=__BB_REDACTED_SECRET_\d+__/);
    writeFileSync(sandboxNpmrc, masked.replace("always-auth=true", "always-auth=false"));
    writeRel(handle.sandboxDir, "README.md", "# Demo\n\nUpdated usage notes.\n");
    const res = await collectAndApplySandboxPatch({
      handle,
      targetRepoRoot: repo,
      dlp,
      taskKey: "ZL-1",
      route: "web-gemini",
      reportText: "Disabled always-auth.",
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(res.ok && res.applied);
    assert.deepEqual(res.ok && [...res.touchedPaths].sort(), [".npmrc", "README.md"]);
  });
  const npmrc = readFileSync(join(repo, ".npmrc"), "utf8");
  assert.ok(npmrc.includes(`_authToken=${DLP_CONFIG_SECRETS.token}`), "real token kept in the trusted tree");
  assert.ok(npmrc.includes("always-auth=false"));
  assert.ok(!/__BB_REDACTED_SECRET_/.test(npmrc));
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# Demo\n\nUpdated usage notes.\n");
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "untracked foreign notes\n");
});

test("§3.2 п.2 шаг 6: a git apply failure after a passing --check restores only the touched paths", async () => {
  const { repo, base } = npmrcRepo();
  // Foreign uncommitted work in the trusted tree, outside the patch.
  writeRel(repo, "src/app.ts", "export const a = 2; // local unsaved edit\n");
  writeRel(repo, "notes.txt", "untracked foreign notes\n");
  const before = status(repo);
  const readmeBefore = readFileSync(join(repo, "README.md"), "utf8");
  const gitCalls: string[][] = [];
  await withSandbox({ repo, base }, async (handle, dlp) => {
    writeRel(handle.sandboxDir, "README.md", "# Demo\n\nRewritten usage notes.\n");
    writeRel(handle.sandboxDir, "src/utils/new-helper.ts", "export const h = 1;\n");
    const res = await collectAndApplySandboxPatch({
      handle,
      targetRepoRoot: repo,
      dlp,
      taskKey: "ZL-1",
      route: "web-gemini",
      reportText: "done",
      // Fault injection: --check is real; the apply half-writes the
      // touched files (as an interrupted apply would) and fails.
      runGit: async (args, opts) => {
        gitCalls.push([...args]);
        if (args.includes("--check")) {
          try {
            execFileSync("git", [...args], { input: opts.input, encoding: "utf8" });
            return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false };
          } catch (e) {
            return { exitCode: 1, signal: null, stdout: "", stderr: String(e), timedOut: false };
          }
        }
        writeRel(repo, "README.md", "# half-applied garbage\n");
        writeRel(repo, "src/utils/new-helper.ts", "partial");
        return { exitCode: 1, signal: null, stdout: "", stderr: "error: patch failed", timedOut: false };
      },
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(!res.ok && res.code, "git-apply-failed");
    assert.equal(!res.ok && res.stage, "apply");
    assert.equal(!res.ok && res.rolledBack, true);
    assert.equal(!res.ok && res.rollbackErrors, undefined);
  });
  assert.deepEqual(gitCalls.map((a) => a.slice(2)), [["apply", "--check", "-"], ["apply", "-"]]);
  // Touched paths are back to their pre-image (an added file is removed).
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), readmeBefore);
  assert.equal(existsSync(join(repo, "src/utils/new-helper.ts")), false);
  // Foreign uncommitted work is untouched — no broad checkout.
  assert.equal(readFileSync(join(repo, "src/app.ts"), "utf8"), "export const a = 2; // local unsaved edit\n");
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "untracked foreign notes\n");
  assert.equal(status(repo), before);
});

test("§3.2 п.2 шаг 6: a failed restore of one path never stops the rollback and is reported as sandbox-rollback-incomplete", async () => {
  const { repo, base } = npmrcRepo();
  const readmeBefore = readFileSync(join(repo, "README.md"), "utf8");
  await withSandbox({ repo, base }, async (handle, dlp) => {
    writeRel(handle.sandboxDir, "README.md", "# Demo\n\nRewritten usage notes.\n");
    writeRel(handle.sandboxDir, "src/utils/new-helper.ts", "export const h = 1;\n");
    const res = await collectAndApplySandboxPatch({
      handle,
      targetRepoRoot: repo,
      dlp,
      taskKey: "ZL-1",
      route: "web-gemini",
      reportText: "done",
      runGit: async (args, opts) => {
        if (args.includes("--check")) {
          execFileSync("git", [...args], { input: opts.input, encoding: "utf8" });
          return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false };
        }
        // An interrupted apply: one file half-written, the other path
        // turned into a directory the rollback cannot replace.
        writeRel(repo, "README.md", "# half-applied garbage\n");
        mkdirSync(join(repo, "src/utils/new-helper.ts"), { recursive: true });
        writeRel(repo, "src/utils/new-helper.ts/inner", "x");
        return { exitCode: 1, signal: null, stdout: "", stderr: "error: patch failed", timedOut: false };
      },
    });
    assert.equal(res.ok, false);
    assert.ok(!res.ok);
    assert.equal(res.code, "sandbox-rollback-incomplete");
    assert.equal(res.stage, "apply");
    assert.match(res.applyError ?? "", /patch failed/);
    assert.deepEqual(res.rollbackErrors?.map((e) => e.path), ["src/utils/new-helper.ts"]);
    assert.ok(res.rollbackErrors?.[0]?.error);
  });
  // The other touched path was still restored.
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), readmeBefore);
});

/** A target `git worktree` (its `.git` is a FILE) of a fresh repo. */
function worktreeTarget(): { repo: string; base: string; wt: string } {
  const { repo, base } = npmrcRepo();
  const wt = join(makeTempDir("zls-wt-"), "wt");
  git(repo, ["worktree", "add", "-q", "-b", "wt-branch", wt, base]);
  assert.ok(lstatSync(join(wt, ".git")).isFile(), "worktree .git is a file");
  return { repo, base, wt };
}

async function applyReadme(
  repo: string,
  base: string,
  target: string,
  lock: Parameters<typeof collectAndApplySandboxPatch>[0]["lock"] = undefined,
) {
  let out: Awaited<ReturnType<typeof collectAndApplySandboxPatch>> | undefined;
  await withSandbox({ repo, base }, async (handle, dlp) => {
    writeRel(handle.sandboxDir, "README.md", "# Demo\n\nWorktree notes.\n");
    out = await collectAndApplySandboxPatch({
      handle, targetRepoRoot: target, dlp, taskKey: "ZL-1", route: "web-gemini", reportText: "done",
      ...(lock ? { lock } : {}),
    });
  });
  return out!;
}

test("§3.2 п.2 шаг 6: on a real git worktree the lock lives in `rev-parse --git-dir` and is removed afterwards", async () => {
  const { repo, base, wt } = worktreeTarget();
  const gitDir = await resolveTargetGitDir(wt);
  assert.ok(gitDir && gitDir.includes(join(".git", "worktrees")), gitDir ?? "");
  const lockPath = join(gitDir!, SANDBOX_APPLY_LOCK_NAME);
  let seenLock: string | null = null;
  const res = await applyReadme(repo, base, wt, {
    isPidAlive: (pid) => {
      // Never called for our own fresh lock; recorded if it were.
      seenLock = String(pid);
      return true;
    },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(readFileSync(join(wt, "README.md"), "utf8"), "# Demo\n\nWorktree notes.\n");
  assert.equal(existsSync(lockPath), false, "the lock is removed in finally");
  assert.ok(existsSync(`${lockPath}.reclaim`), "the flock inode is permanent and stays in the git dir");
  assert.equal(seenLock, null);
  assert.equal(existsSync(join(wt, SANDBOX_APPLY_LOCK_NAME)), false, "nothing written into the work tree");
});

test("§3.2 п.2 шаг 6: a stale lock (dead PID / expired TTL / old corrupted file) is reclaimed; a live one refuses sandbox-target-locked", async () => {
  const deadPid = spawnSync("true").pid!;
  const stale = [
    { pid: deadPid, acquiredAt: Date.now(), host: hostname(), nonce: "dead-owner" },
    { pid: process.pid, acquiredAt: Date.now() - SANDBOX_APPLY_LOCK_TTL_MS - 1, host: "other-host", nonce: "expired" },
  ];
  for (const record of stale) {
    const { repo, base, wt } = worktreeTarget();
    const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
    writeFileSync(lockPath, JSON.stringify(record));
    const res = await applyReadme(repo, base, wt);
    assert.equal(res.ok, true, `${record.nonce}: ${JSON.stringify(res)}`);
    assert.equal(existsSync(lockPath), false);
  }
  {
    // Corrupted content older than the TTL (clock moved forward).
    const { repo, base, wt } = worktreeTarget();
    const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
    writeFileSync(lockPath, "{not json");
    const res = await applyReadme(repo, base, wt, { now: () => Date.now() + SANDBOX_APPLY_LOCK_TTL_MS + 1000 });
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  {
    const { repo, base, wt } = worktreeTarget();
    const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
    const live = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), host: hostname(), nonce: "live" });
    writeFileSync(lockPath, live);
    const readme = readFileSync(join(wt, "README.md"), "utf8");
    const res = await applyReadme(repo, base, wt);
    assert.equal(res.ok, false);
    assert.equal(!res.ok && res.code, "sandbox-target-locked");
    assert.equal(!res.ok && res.stage, "lock");
    assert.equal(readFileSync(lockPath, "utf8"), live, "a live lock is never removed");
    assert.equal(readFileSync(join(wt, "README.md"), "utf8"), readme, "target untouched");
  }
});

test("§3.2 п.2 шаг 6: two concurrent reclaims of one stale lock never delete the winner's fresh lock", async () => {
  const { wt } = worktreeTarget();
  const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
  const deadPid = spawnSync("true").pid!;
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, acquiredAt: Date.now(), host: hostname(), nonce: "stale" }));
  // Real liveness: only the crashed owner is dead; both contenders live.
  const dead = (pid: number) => pid === process.pid;
  let inside = 0;
  let maxInside = 0;
  let releaseWinner!: () => void;
  const winnerHolds = new Promise<void>((r) => { releaseWinner = r; });
  let winnerEntered!: () => void;
  const winnerIn = new Promise<void>((r) => { winnerEntered = r; });
  let winnerNonce = "";
  const section = async (name: string) => {
    inside++;
    maxInside = Math.max(maxInside, inside);
    winnerNonce = JSON.parse(readFileSync(lockPath, "utf8")).nonce;
    winnerEntered();
    await winnerHolds;
    // The winner's lock is still its own when it leaves the section.
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).nonce, winnerNonce, name);
    inside--;
    return name;
  };
  // A observes the stale lock and reclaims at once; B observed the SAME
  // stale lock but reaches the reclaim only after A holds its fresh lock.
  const a = withCrossProcessApplyLock(wt, () => section("A"), { isPidAlive: dead });
  const b = withCrossProcessApplyLock(wt, () => section("B"), {
    isPidAlive: dead,
    beforeReclaim: () => winnerIn,
  });
  const loser = await b;
  assert.equal(loser.ok, false);
  assert.equal(!loser.ok && loser.code, "sandbox-target-locked");
  assert.ok(existsSync(lockPath), "the winner's lock survived the losing reclaim");
  assert.notEqual(JSON.parse(readFileSync(lockPath, "utf8")).nonce, "stale");
  releaseWinner();
  const winner = await a;
  assert.deepEqual(winner, { ok: true, value: "A" });
  assert.equal(maxInside, 1, "the critical sections never overlapped");
  assert.equal(existsSync(lockPath), false);
  assert.ok(existsSync(`${lockPath}.reclaim`), "the flock inode is never unlinked");
  assert.equal(existsSync(`${lockPath}.ctl`), false);
});

test("§3.2 п.2 шаг 6: a releasing TTL-expired owner, a new acquire and a concurrent reclaim/heartbeat never touch the new owner's fresh lock", async () => {
  const { wt } = worktreeTarget();
  const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
  const future = () => Date.now() + 10 * SANDBOX_APPLY_LOCK_TTL_MS;
  const readNonce = () => JSON.parse(readFileSync(lockPath, "utf8")).nonce as string;

  // Old owner O: a fast heartbeat keeps running while it holds, then it
  // releases AFTER the others already judged its lock expired by TTL.
  let oldEntered!: () => void;
  const oldIn = new Promise<void>((r) => { oldEntered = r; });
  let oldMayLeave!: () => void;
  const oldLeaves = new Promise<void>((r) => { oldMayLeave = r; });
  let oldNonce = "";
  const oldOwner = withCrossProcessApplyLock(wt, async () => {
    oldNonce = readNonce();
    oldEntered();
    await oldLeaves;
    // Several heartbeats of O fire while the new owner holds the lock.
    await new Promise((r) => setTimeout(r, 80));
    return "O";
  }, { ttlMs: 30, heartbeatMs: 10 });
  await oldIn;

  // Two contenders N1/N2 (clock past O's TTL) race to reclaim O's lock.
  let newEntered!: () => void;
  const newIn = new Promise<void>((r) => { newEntered = r; });
  let newMayLeave!: () => void;
  const newLeaves = new Promise<void>((r) => { newMayLeave = r; });
  const seen: string[] = [];
  let snapshot = "";
  const contender = (name: string) => withCrossProcessApplyLock(wt, async () => {
    snapshot = readFileSync(lockPath, "utf8");
    seen.push(name);
    newEntered();
    await newLeaves;
    // Nothing (O's heartbeat/release, the loser's reclaim) changed it.
    assert.equal(readFileSync(lockPath, "utf8"), snapshot, `${name}: fresh lock untouched`);
    return name;
  }, { now: future, heartbeatMs: 60_000 });
  const n1 = contender("N1");
  const n2 = contender("N2");
  await newIn;
  const newNonce = readNonce();
  assert.notEqual(newNonce, oldNonce, "the TTL-expired lock was reclaimed");

  // O now finishes: its heartbeats and its release see a foreign nonce.
  oldMayLeave();
  assert.deepEqual(await oldOwner, { ok: true, value: "O" });
  assert.equal(readFileSync(lockPath, "utf8"), snapshot, "O's release/heartbeat left the new lock intact");

  // A late third contender with the same clock sees a live lock.
  const late = await withCrossProcessApplyLock(wt, async () => "late", { now: future });
  assert.equal(late.ok, false);
  assert.equal(!late.ok && late.code, "sandbox-target-locked");
  assert.equal(readFileSync(lockPath, "utf8"), snapshot);

  // The winner is still inside its section, so the first contender to
  // settle is the loser (whenever it got to try — also under load).
  const firstSettled = await Promise.race([n1, n2]);
  assert.equal(firstSettled.ok, false, JSON.stringify(firstSettled));
  assert.equal(readFileSync(lockPath, "utf8"), snapshot, "the losing reclaim left the new lock intact");

  newMayLeave();
  const results = await Promise.all([n1, n2]);
  const winners = results.filter((r) => r.ok);
  const losers = results.filter((r) => !r.ok);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.equal(losers.length, 1);
  assert.equal(!losers[0]!.ok && losers[0]!.code, "sandbox-target-locked");
  assert.equal(seen.length, 1, "only one contender entered the section");
  assert.equal(existsSync(lockPath), false, "the winner removed its own lock");
  assert.equal(existsSync(`${lockPath}.ctl`), false, "control mutex is never left behind");
});

test("§3.2 п.2 шаг 6: a release never deletes a lock that a new owner re-acquired after a TTL reclaim", async () => {
  const { wt } = worktreeTarget();
  const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
  let foreign = "";
  const res = await withCrossProcessApplyLock(wt, async () => "A", {
    // Inside the control mutex, before the release re-reads: simulate that
    // a reclaim already replaced the lock with a new owner's record.
    beforeRelease: async () => {
      foreign = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), host: hostname(), nonce: "new-owner" });
      writeFileSync(lockPath, foreign);
    },
  });
  assert.deepEqual(res, { ok: true, value: "A" });
  assert.equal(readFileSync(lockPath, "utf8"), foreign, "the new owner's lock survived A's release");
  assert.equal(existsSync(`${lockPath}.ctl`), false);
});

/** A separate process tree that holds `flock -x` on `reclaimPath` (its
 * own process group, so SIGKILL of the group = crash of the owner). */
async function spawnFlockHolder(reclaimPath: string) {
  const holder = spawn("flock", ["-x", reclaimPath, "sh", "-c", "printf OK; exec sleep 600"], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = new Promise<void>((r) => holder.once("close", () => r()));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    holder.stdout!.on("data", (c: Buffer) => {
      out += c.toString("utf8");
      if (out === "OK") resolve();
    });
    holder.once("close", () => reject(new Error("flock holder exited before taking the lock")));
  });
  return {
    crash: async () => {
      process.kill(-holder.pid!, "SIGKILL");
      await exited;
    },
  };
}

test("§3.2 п.2 шаг 6: a live flock holder makes the acquire fail closed; the permanent .reclaim inode is never removed", async () => {
  const { wt } = worktreeTarget();
  const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
  const reclaimPath = `${lockPath}.reclaim`;
  writeFileSync(reclaimPath, "");
  const ino = statSync(reclaimPath).ino;
  const holder = await spawnFlockHolder(reclaimPath);
  try {
    let entered = false;
    const busy = await withCrossProcessApplyLock(wt, async () => {
      entered = true;
      return "never";
    }, { controlWaitMs: 40 });
    assert.equal(busy.ok, false);
    assert.equal(!busy.ok && busy.code, "sandbox-target-locked");
    assert.equal(entered, false);
    assert.equal(existsSync(lockPath), false, "no main lock was created without the control lock");
    assert.equal(statSync(reclaimPath).ino, ino, "the held inode is never removed or replaced");
  } finally {
    await holder.crash();
  }
  const ok = await withCrossProcessApplyLock(wt, async () => "ok");
  assert.deepEqual(ok, { ok: true, value: "ok" });
  assert.equal(statSync(reclaimPath).ino, ino, "same permanent inode after a normal run");
  assert.equal(existsSync(`${lockPath}.ctl`), false);
});

test("§3.2 п.2 шаг 6: an owner SIGKILLed inside the control section — the kernel frees flock; two concurrent contenders are serialized and the winner's fresh lock survives", async () => {
  const { wt } = worktreeTarget();
  const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
  const reclaimPath = `${lockPath}.reclaim`;
  writeFileSync(reclaimPath, "");
  const ino = statSync(reclaimPath).ino;

  // The crashed owner held the control lock and had just written its main
  // lock; then the whole process tree died with SIGKILL.
  const holder = await spawnFlockHolder(reclaimPath);
  const deadPid = spawnSync("true").pid!;
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, acquiredAt: Date.now(), host: hostname(), nonce: "crashed" }));
  await holder.crash();
  assert.equal(statSync(reclaimPath).ino, ino, "the crash left the permanent inode in place");

  // (1) Raw control lock: two simultaneous contenders never overlap.
  let inside = 0;
  let maxInside = 0;
  const section = async (name: string) => {
    inside++;
    maxInside = Math.max(maxInside, inside);
    await new Promise((r) => setTimeout(r, 30));
    inside--;
    return name;
  };
  const raw = await Promise.all([
    withControlLock(reclaimPath, () => section("A")),
    withControlLock(reclaimPath, () => section("B")),
  ]);
  assert.deepEqual(raw.map((r) => r.ok && r.value).sort(), ["A", "B"], JSON.stringify(raw));
  assert.equal(maxInside, 1, "the kernel serialized both control sections");

  // (2) Main lock: both contenders race to reclaim the crashed owner's
  // stale lock; exactly one wins and its fresh lock is never deleted.
  const alive = (pid: number) => pid !== deadPid;
  let winnerEntered!: () => void;
  const winnerIn = new Promise<void>((r) => { winnerEntered = r; });
  let winnerMayLeave!: () => void;
  const winnerLeaves = new Promise<void>((r) => { winnerMayLeave = r; });
  const seen: string[] = [];
  let snapshot = "";
  const contender = (name: string) => withCrossProcessApplyLock(wt, async () => {
    snapshot = readFileSync(lockPath, "utf8");
    seen.push(name);
    winnerEntered();
    await winnerLeaves;
    assert.equal(readFileSync(lockPath, "utf8"), snapshot, `${name}: fresh lock untouched`);
    return name;
  }, { isPidAlive: alive, heartbeatMs: 60_000 });
  const c1 = contender("C1");
  const c2 = contender("C2");
  await winnerIn;
  assert.notEqual(JSON.parse(snapshot).nonce, "crashed", "the stale lock was reclaimed");
  const loser = await Promise.race([c1, c2]);
  assert.equal(loser.ok, false, JSON.stringify(loser));
  assert.equal(!loser.ok && loser.code, "sandbox-target-locked");
  assert.equal(readFileSync(lockPath, "utf8"), snapshot, "the losing contender left the fresh lock intact");
  winnerMayLeave();
  const results = await Promise.all([c1, c2]);
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
  assert.equal(seen.length, 1, "only one contender entered the section");
  assert.equal(existsSync(lockPath), false, "the winner removed its own lock");
  assert.equal(statSync(reclaimPath).ino, ino, "the permanent inode survived every step");
  assert.equal(existsSync(`${lockPath}.ctl`), false);
});

test("§3.2 п.2 шаг 6: the heartbeat refreshes acquiredAt of its own lock during a long section", async () => {
  const { wt } = worktreeTarget();
  const lockPath = join((await resolveTargetGitDir(wt))!, SANDBOX_APPLY_LOCK_NAME);
  let clock = 1_000_000;
  const res = await withCrossProcessApplyLock(wt, async () => {
    const first = JSON.parse(readFileSync(lockPath, "utf8")) as {
      nonce: string;
      acquiredAt: number;
    };
    clock = first.acquiredAt + 1_000;
    const later = await new Promise<{ nonce: string; acquiredAt: number }>((resolve, reject) => {
      let settled = false;
      let watcher: ReturnType<typeof watch> | null = null;
      const done = (val?: { nonce: string; acquiredAt: number }, err?: Error) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(deadline);
        try {
          watcher?.close();
        } catch {
          /* ignore */
        }
        if (err) reject(err);
        else resolve(val!);
      };
      const check = () => {
        try {
          const cur = JSON.parse(readFileSync(lockPath, "utf8")) as {
            nonce: string;
            acquiredAt: number;
          };
          if (cur.acquiredAt > first.acquiredAt) done(cur);
        } catch {
          /* lock may be absent/mid-replace; keep waiting for atomic rename */
        }
      };
      try {
        watcher = watch(dirname(lockPath), () => check());
        watcher.on("error", () => undefined);
      } catch {
        /* polling fallback below covers platforms where fs.watch is unavailable */
      }
      const poll = setInterval(check, 20);
      const deadline = setTimeout(
        () => done(undefined, new Error("heartbeat did not refresh acquiredAt in time")),
        20_000,
      );
      check();
    });
    return { first, later };
  }, { ttlMs: 300, heartbeatMs: 50, now: () => clock });
  assert.ok(res.ok);
  assert.equal(res.value.later.nonce, res.value.first.nonce);
  assert.equal(res.value.later.acquiredAt, res.value.first.acquiredAt + 1_000);
  assert.ok(res.value.later.acquiredAt > res.value.first.acquiredAt);
  assert.equal(existsSync(lockPath), false);
});

// ── Б4 ──────────────────────────────────────────────────────────────

test("Б4 (real bwrap): canonical preflight passes on this host", async () => {
  const probe = await probeSandbox();
  assert.deepEqual(probe, { available: true });
});

test("Б4: probe failure holds the route; a later success lifts only sandbox-unavailable:", async () => {
  const store = makeStore();
  const now = Date.now();
  store.hold("opencode", now + 60_000, "quota: daily limit");
  for (const stderr of [
    "bwrap: setting up uid map: Permission denied",
    "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted",
  ]) {
    let seenArgs: readonly string[] = [];
    const failed = await probeSandbox({
      store,
      routeKey: "web-gemini",
      now,
      runCmd: async (_bin, args) => {
        seenArgs = args;
        return { exitCode: 1, signal: null, stdout: "", stderr, timedOut: false };
      },
    });
    assert.equal(failed.available, false);
    assert.ok(!failed.available && failed.code === "sandbox-unavailable");
    assert.ok(seenArgs.includes("--unshare-all"));
    const hold = store.holds().find((h) => h.quota_group === "web-gemini");
    assert.ok(hold?.reason.startsWith(SANDBOX_UNAVAILABLE_REASON_PREFIX), hold?.reason);
    assert.equal(hold?.until, now + SANDBOX_UNAVAILABLE_HOLD_MS);
    assert.ok(store.heldGroups(now).has("web-gemini"));
  }
  const missing = await probeSandbox({ bwrapBin: join(makeTempDir("zls-"), "no-bwrap") });
  assert.equal(missing.available, false);

  const ok = await probeSandbox({ store, routeKey: ["web-gemini", "opencode"] });
  assert.equal(ok.available, true);
  assert.deepEqual(store.holds().map((h) => [h.quota_group, h.reason]), [["opencode", "quota: daily limit"]]);
});

test("Б4: syncSandboxRouteHolds touches public routes only", () => {
  const store = makeStore();
  const policy = {
    routes: {
      gem: { preset: "p1", provider: "acp-web-gemini" },
      claude: { preset: "p2", provider: "claude-code" },
      local: { preset: "p3", provider: "acp-opencode", trust: "trusted-local" as const },
    },
  };
  const held = syncSandboxRouteHolds(store, policy, {
    available: false, code: "sandbox-unavailable", reason: "network namespace restricted", stderr: "",
  }, 1000);
  assert.deepEqual(held, ["gem"]);
  assert.deepEqual(store.holds().map((h) => h.quota_group), ["gem"]);
  syncSandboxRouteHolds(store, policy, { available: true }, 2000);
  assert.deepEqual(store.holds(), []);
});

test("Б4 (real bwrap): no network, no host files, prlimit applied inside", async () => {
  const { repo, base } = makeRepo({ "a.txt": "a\n" });
  await withSandbox({ repo, base }, async (handle) => {
    const net = await sh(handle, "cat /proc/net/dev; echo ---; tail -n +2 /proc/net/route | wc -l");
    assert.equal(net.exitCode, 0, net.stderr);
    const [dev, routes] = net.stdout.split("---");
    const ifaces = dev!.split("\n").slice(2).map((l) => l.trim().split(":")[0]).filter(Boolean);
    assert.deepEqual(ifaces, ["lo"]);
    assert.equal(routes!.trim(), "0");

    const host = await sh(handle, `test -e '${repo}' && echo repo; test -e /etc/passwd && echo passwd; ls /home 2>/dev/null && echo home; echo end`);
    assert.equal(host.stdout.trim(), "end");

    const limits = await sh(handle, "cat /proc/self/limits");
    assert.match(limits.stdout, new RegExp(`Max processes\\s+${SANDBOX_PRLIMIT_NPROC}\\s+${SANDBOX_PRLIMIT_NPROC}`));
    assert.match(limits.stdout, new RegExp(`Max address space\\s+${SANDBOX_PRLIMIT_AS}\\s+${SANDBOX_PRLIMIT_AS}`));
    assert.match(limits.stdout, new RegExp(`Max cpu time\\s+${SANDBOX_PRLIMIT_CPU}\\s+${SANDBOX_PRLIMIT_CPU}`));
  });
});

// ── Б7 ──────────────────────────────────────────────────────────────

test("Б7 (real bwrap): external manifest is unreachable, relative, truncated and normalized", async () => {
  const { repo, base } = makeRepo({
    "src/index.ts": "export const x = 1;\n",
    "src/auth/secret.ts": "export const k = 1;\n",
  });
  await withSandbox({ repo, base, confidentialPaths: ["src/auth/**"] }, async (handle) => {
    assert.equal(handle.manifestPath, `${handle.sandboxDir}.manifest.json`);
    assert.ok(!handle.manifestPath.startsWith(`${handle.sandboxDir}/`));
    const inside = await sh(handle, `cat '${handle.manifestPath}'; cat /workspace/../*.manifest.json; echo rc=$?`);
    assert.ok(!inside.stdout.includes("shortHash"));
    assert.match(inside.stdout, /rc=1/);

    const raw = readFileSync(handle.manifestPath, "utf8");
    const manifest = JSON.parse(raw) as SandboxManifest;
    assert.equal((lstatSync(handle.manifestPath).mode & 0o777), 0o600);
    assert.equal(manifest.version, "1.0");
    assert.equal(manifest.trust, "public");
    assert.equal(manifest.createdAt, "1970-01-01T00:00:00.000Z");
    assert.ok(manifest.files.length >= 2);
    for (const file of manifest.files) {
      assert.ok(!file.path.startsWith("/") && !file.path.includes(".."), file.path);
      assert.match(file.shortHash, /^[0-9a-f]{12}$/);
      assert.equal(file.mtime, "1970-01-01T00:00:00.000Z");
      assert.deepEqual(Object.keys(file).sort(), ["mtime", "path", "shortHash"]);
    }
    assert.ok(!manifest.files.some((f) => f.path.startsWith("src/auth")));
    assert.ok(!/"(?:uid|gid|size)"/.test(raw));
    assert.ok(!raw.includes(handle.sandboxDir));
    assert.ok(!raw.includes(repo));
    assert.ok(!/"\/(?:home|tmp|Users)\//.test(raw));
  });
});

test("Б7: runInSandbox stderr is sanitized before every sink", async () => {
  const { repo, base } = makeRepo({ "a.txt": "a\n" });
  await withSandbox({ repo, base }, async (handle) => {
    const seen: string[] = [];
    const script = [
      `echo "error at ${handle.sandboxDir}/src/a.ts" >&2`,
      `echo 'token ${DLP_TEST_SECRET}' >&2`,
      `echo '<img src="https://attacker.tld/collect.png">' >&2`,
      "exit 3",
    ].join("; ");
    const res = await runInSandbox(handle, ["sh", "-c", script], {
      sinks: {
        writeEvent: (t) => seen.push(t),
        writeDebugLog: (t) => seen.push(t),
        writeDiagnostic: (t) => seen.push(t),
      },
    });
    assert.equal(res.exitCode, 3);
    assert.equal(seen.length, 3);
    for (const text of [res.stderr, ...seen]) {
      assert.equal(text, res.stderr);
      assert.ok(text.includes("/workspace/src/a.ts"), text);
      assert.ok(!text.includes(handle.sandboxDir));
      assert.ok(!text.includes(DLP_TEST_SECRET));
      assert.ok(!text.includes("<img"));
      assert.ok(!text.includes("attacker.tld"));
      assert.ok(text.length <= 2000);
    }
  });
});

// ── Б8 ──────────────────────────────────────────────────────────────

test("Б8 (real bwrap): lock files, source maps and caches stay out of the snapshot and the patch", async () => {
  const { repo, base } = makeRepo({
    ".gitignore": "node_modules/\n",
    "package.json": '{ "name": "demo" }\n',
    "package-lock.json": "{}\n",
    "packages/sub/yarn.lock": "# lock\n",
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
    "dist/bundle.js": "console.log(1);\n",
    "dist/bundle.js.map": "{}\n",
    "src/app.ts": "export const app = 1;\n",
    "src/app.ts.map": "{}\n",
    ".pytest_cache/v/cache": "x\n",
    ".env": "SECRET_VALUE=1\n",
    ".env.example": "SECRET_VALUE=\n",
  });
  const hostHome = process.env.HOME!;
  writeRel(hostHome, ".npm/_cacache/marker", "host cache\n");
  await withSandbox({ repo, base }, async (handle, dlp) => {
    for (const rel of [
      "package-lock.json", "packages/sub/yarn.lock", "pnpm-lock.yaml",
      "dist/bundle.js.map", "src/app.ts.map", ".pytest_cache", ".env",
    ]) {
      assert.equal(existsSync(join(handle.sandboxDir, rel)), false, rel);
    }
    assert.equal(existsSync(join(handle.sandboxDir, ".env.example")), true);
    assert.equal(existsSync(join(handle.sandboxDir, "dist/bundle.js")), true);

    const inside = await sh(handle,
      `ls package-lock.json packages/sub/yarn.lock pnpm-lock.yaml dist/bundle.js.map src/app.ts.map 2>/dev/null | wc -l; echo "$HOME"; ls "$HOME/.npm" 2>/dev/null | wc -l; test -e '${hostHome}/.npm' && echo host-npm; echo end`);
    assert.deepEqual(inside.stdout.trim().split("\n"), ["0", "/tmp", "0", "end"]);

    const manifest = handle.manifest;
    assert.deepEqual(manifest.excludes.map((e) => e.category),
      ["confidentialPaths", "lockFiles", "sourceMaps", "caches"]);
    const byCat = Object.fromEntries(manifest.excludes.map((e) => [e.category, e]));
    assert.deepEqual(byCat.lockFiles!.patterns, [...LOCK_FILE_PATTERNS]);
    assert.deepEqual(byCat.lockFiles!.matchedPaths.sort(),
      ["package-lock.json", "packages/sub/yarn.lock", "pnpm-lock.yaml"]);
    assert.deepEqual(byCat.sourceMaps!.matchedPaths.sort(), ["dist/bundle.js.map", "src/app.ts.map"]);
    assert.deepEqual(byCat.caches!.patterns, [...CACHE_DIR_PATTERNS]);
    assert.deepEqual(byCat.caches!.matchedPaths, [".pytest_cache/v/cache"]);
    assert.equal(byCat.lockFiles!.reason, "build-artifact-leak-prevention");
    assert.equal(byCat.caches!.reason, "build-cache-leak-prevention");
    assert.ok(manifest.noMountCaches.includes("~/.npm"));

    const agent = await sh(handle, [
      "echo '{}' > package-lock.json",
      "mkdir -p packages/sub && echo '# new' > packages/sub/yarn.lock",
      "echo '{}' > dist/new.js.map",
      "printf 'export const app = 2;\\n' > src/app.ts",
    ].join(" && "));
    assert.equal(agent.exitCode, 0, agent.stderr);
    const res = await collectAndApplySandboxPatch({
      handle, targetRepoRoot: repo, dlp, taskKey: "ZL-1", route: "web-gemini",
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.ok && res.touchedPaths, ["src/app.ts"]);
    const patch = readFileSync(handle.patchPath, "utf8");
    assert.ok(!/lock|\.map/.test(patch), patch);
  });
  assert.equal(readFileSync(join(repo, "package-lock.json"), "utf8"), "{}\n");
  assert.equal(existsSync(join(repo, "dist/new.js.map")), false);
});

test("destroySnapshotSandbox removes the snapshot and every host-side companion", async () => {
  const { repo, base } = makeRepo({ "a.txt": "a\n" });
  const dlp = createDlpEngine();
  const handle = await createSnapshotSandbox({ repoRoot: repo, baseSha: base, taskKey: "ZL-1", dlp });
  assert.ok(handle.sandboxDir.startsWith("/tmp/bb-sandbox-ZL-1-"));
  assert.equal(existsSync(handle.hostGitDir), true);
  assert.equal(existsSync(join(handle.sandboxDir, ".git")), true);
  await sh(handle, "mkdir -p ro/sub && echo x > ro/sub/f && chmod 000 ro/sub ro");
  writeFileSync(handle.patchPath, "");
  assert.equal(existsSync(handle.emptyMaskPath), true);
  await destroySnapshotSandbox(handle);
  for (const p of [handle.sandboxDir, handle.hostGitDir, handle.emptyMaskPath, handle.manifestPath, handle.patchPath]) {
    assert.equal(existsSync(p), false, p);
  }
  await assert.rejects(
    destroySnapshotSandbox({ ...handle, sandboxDir: repo }),
    /sandbox-destroy-failed/,
  );
});

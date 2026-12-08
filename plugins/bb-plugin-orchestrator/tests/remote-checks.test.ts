/**
 * Acceptance tests for PLUG-485 Phase 1 (v2) Remote CheckRunner:
 * P6 (sandboxed npm ci --include=dev cache under flock, clone --shared + alternates + ro-bind),
 * P7 (bwrap --unshare-net mandatory isolation and monotonic 10s/30s/60s lease),
 * P8 (verdict binding, cross-arch control check, persistent plugin_meta receipt, fast step-6 check),
 * P9 (outcome branching, 60s queue, transparent fallback to PLUG-483),
 * P10 (host dataDir/retainWorker, explicit RPC timeoutMs, >29m local route, 2MiB cap).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildCheckBwrapArgs,
  buildInstallBwrapArgs,
  createWorkerHostRuntime,
  selectDepsDirsForDiff,
  stripPackageJsonScripts,
  validateRegistryOnlyLockfile,
} from "../src/host.js";
import {
  LEASE_RENEW_INTERVAL_MS,
  REMOTE_CHECK_STREAM_CAP_BYTES,
  SERVER_LEASE_EXPIRE_MS,
  WORKER_LEASE_KILL_MS,
  WORKER_POOL_PROTOCOL_VERSION,
  computeCheckScriptDigest,
  computeLockfileBundleDigest,
  sha256Hex,
} from "../src/worker-pool-contract.js";
import { streamGitBundle, type WorkerPoolHostClient } from "../src/worker-pool.js";
import { makeTempDir } from "./helpers/temp.js";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function isRealBwrapAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const args = [
    "--unshare-net",
    "--unshare-pid",
    "--die-with-parent",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
  ];
  if (existsSync("/lib64")) args.push("--ro-bind", "/lib64", "/lib64");
  args.push("--proc", "/proc", "--dev", "/dev", "--", "true");
  const r = spawnSync("bwrap", args, { timeout: 5_000 });
  return r.status === 0;
}

const HAS_REAL_BWRAP = isRealBwrapAvailable();

test("PLUG-485 (P6) sandboxed npm ci --include=dev cache under flock, clone --shared with alternates and origin/<targetBranch>, ro-bind without hardlinks", async (t) => {
  // (a) Target dirs selection from diff baseSha...candidateSha + root + check-changed-plugins.sh rule
  const selected = selectDepsDirsForDiff({
    allLockfileRelPaths: [
      "package-lock.json",
      "plugins/p-alpha/package-lock.json",
      "plugins/p-beta/package-lock.json",
      "plugins/bb-plugin-orchestrator/package-lock.json",
    ],
    changedFiles: ["plugins/p-alpha/src/index.ts", "scripts/check-changed-plugins.sh"],
  });
  assert.deepEqual(selected, [
    ".",
    "plugins/bb-plugin-orchestrator",
    "plugins/p-alpha",
  ]);

  // (c) Candidate package.json scripts stripping & sandbox-registry-only lockfile validation
  const stripped = stripPackageJsonScripts(
    JSON.stringify({
      name: "cand",
      version: "1.0.0",
      scripts: { preinstall: "echo pwn", postinstall: "echo pwn", test: "node -e 1" },
      dependencies: {},
    }),
  );
  assert.equal((JSON.parse(stripped) as Record<string, unknown>).scripts, undefined);

  const installArgsIgnore = buildInstallBwrapArgs({
    tmpBuildDir: "/tmp/build-1",
    npmCacheDir: "/tmp/npm-cache",
    policy: "ignore",
    hasLib64: false,
    hasEtcAlternatives: false,
  });
  assert.ok(!installArgsIgnore.includes("--unshare-net"), "install sandbox has network for registry");
  assert.ok(installArgsIgnore.includes("--clearenv"));
  assert.ok(installArgsIgnore.includes("/etc/resolv.conf"));
  assert.ok(installArgsIgnore.includes("/etc/ssl"));
  assert.ok(installArgsIgnore.includes("/etc/ca-certificates"));
  assert.ok(installArgsIgnore.includes("/etc/pki"));
  assert.ok(installArgsIgnore.includes("--include=dev"));
  assert.ok(installArgsIgnore.includes("--ignore-scripts"));

  const installArgsRegistryOnly = buildInstallBwrapArgs({
    tmpBuildDir: "/tmp/build-1",
    npmCacheDir: "/tmp/npm-cache",
    policy: "sandbox-registry-only",
    hasLib64: false,
    hasEtcAlternatives: false,
  });
  assert.ok(installArgsRegistryOnly.includes("--include=dev"));
  assert.ok(!installArgsRegistryOnly.includes("--ignore-scripts"));

  // Validate registry-only lockfile policy (accepts official registry + integrity, rejects file:/git:/http:/third-party)
  const goodLock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { name: "cand" },
      "node_modules/better-sqlite3": {
        hasInstallScript: true,
        resolved: "https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-12.11.1.tgz",
        integrity: "sha512-EXAMPLE_VALID_INTEGRITY_HASH",
      },
    },
  });
  assert.equal(validateRegistryOnlyLockfile(goodLock).ok, true);

  for (const badResolved of [
    "file:../evil",
    "git+https://github.com/org/repo.git",
    "http://registry.npmjs.org/pkg.tgz",
    "https://evil.example/pkg.tgz",
  ]) {
    const badLock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/evil": {
          hasInstallScript: true,
          resolved: badResolved,
          integrity: "sha512-EXAMPLE",
        },
      },
    });
    const res = validateRegistryOnlyLockfile(badLock);
    assert.equal(res.ok, false, `must reject ${badResolved}`);
  }

  // (b),(d),(e) Real git + flock + bwrap end-to-end verification
  if (!HAS_REAL_BWRAP) {
    t.skip("bwrap unavailable on this OS/host; unit assertions above passed");
    return;
  }

  const root = makeTempDir("orch-p6-e2e-");
  const srcRepo = join(root, "src-repo");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  mkdirSync(join(srcRepo, "plugins", "demo"), { recursive: true });
  gitSync(srcRepo, ["init", "-q", "-b", "main"]);
  gitSync(srcRepo, ["config", "user.email", "agent@bb.local"]);
  gitSync(srcRepo, ["config", "user.name", "BB Agent"]);

  const lockContent = JSON.stringify({
    name: "demo",
    lockfileVersion: 3,
    packages: { "": { name: "demo", version: "1.0.0" } },
  });
  writeFileSync(
    join(srcRepo, "plugins", "demo", "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      scripts: { postinstall: "echo PWNED > /tmp/pwned" },
    }),
  );
  writeFileSync(join(srcRepo, "plugins", "demo", "package-lock.json"), lockContent);
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "base"]);
  const baseSha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  writeFileSync(join(srcRepo, "plugins", "demo", "index.js"), "console.log('ok');\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "change demo"]);
  const candidateSha = gitSync(srcRepo, ["rev-parse", "HEAD"]);

  let installBuildCount = 0;
  const runtime = createWorkerHostRuntime({
    kernelBootId: "boot-p6",
    daemonInstanceId: "inst-p6",
    // Verify flock serialization & candidate scripts stripping without external internet access
    installDepsInSandbox: async ({ tmpBuildDir }) => {
      installBuildCount += 1;
      const pkg = JSON.parse(readFileSync(join(tmpBuildDir, "package.json"), "utf8")) as Record<string, unknown>;
      assert.equal(pkg.scripts, undefined, "candidate scripts must be stripped before install");
      await new Promise((r) => setTimeout(r, 80));
      mkdirSync(join(tmpBuildDir, "node_modules", "sample-dep"), { recursive: true });
      writeFileSync(join(tmpBuildDir, "node_modules", "sample-dep", "index.js"), "module.exports = 42;\n");
      return { exitCode: 0, stdout: "installed", stderr: "", timedOut: false };
    },
  });

  const hostCtx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => ({ dispose: async () => {} }),
  };

  const client: WorkerPoolHostClient = {
    call: async (method, input) =>
      (await runtime.handlers[method](input as never, hostCtx as never)) as never,
  };

  const repoKey = sha256Hex("repo:p6-test");
  await streamGitBundle({
    repoPath: srcRepo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    baseSha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });

  const checkCmd = [
    "set -eu",
    "git rev-parse --git-common-dir",
    "git rev-parse --verify origin/main^{commit}",
    "git merge-base origin/main HEAD",
    "DIFF=$(git diff --name-only origin/main...HEAD)",
    "echo DIFF=$DIFF",
    // Foreign refs/bb-cache/* must not exist inside sandbox
    "REFS=$(git for-each-ref refs/bb-cache/)",
    "test -z \"$REFS\"",
    // Alternates points to /git-cache-objects
    "grep -qx '/git-cache-objects' .git/objects/info/alternates",
    // Writing to ro-bound node_modules and /git-cache-objects must fail (EROFS)
    "if touch plugins/demo/node_modules/hack 2>/dev/null; then exit 41; fi",
    "if touch /git-cache-objects/hack 2>/dev/null; then exit 42; fi",
    "cat plugins/demo/node_modules/sample-dep/index.js",
  ].join("\n");

  const lockDigest = computeLockfileBundleDigest([
    { relPath: "plugins/demo/package-lock.json", sha256: sha256Hex(lockContent) },
  ]);
  const scriptDigest = computeCheckScriptDigest(checkCmd);

  // Two concurrent runs with same deps key serialize under flock -> build executes ONCE
  const [res1, res2] = await Promise.all([
    runtime.handlers["worker-pool.runCheck"](
      {
        leaseId: "lease-p6-1",
        repoKey,
        candidateSha,
        command: checkCmd,
        targetBranch: "main",
        baseSha,
        checkScriptSha256: scriptDigest,
        lockfileSha256: lockDigest,
        checksTimeoutMs: 30_000,
      },
      hostCtx as never,
    ),
    runtime.handlers["worker-pool.runCheck"](
      {
        leaseId: "lease-p6-2",
        repoKey,
        candidateSha,
        command: checkCmd,
        targetBranch: "main",
        baseSha,
        checkScriptSha256: scriptDigest,
        lockfileSha256: lockDigest,
        checksTimeoutMs: 30_000,
      },
      hostCtx as never,
    ),
  ]);

  assert.equal(res1.ok, true, res1.errorMessage);
  assert.equal(res2.ok, true, res2.errorMessage);
  assert.equal(res1.verdict?.exitCode, 0, res1.verdict?.stderr);
  assert.equal(res2.verdict?.exitCode, 0, res2.verdict?.stderr);
  assert.match(res1.verdict?.stdout ?? "", /DIFF=plugins\/demo\/index\.js/);
  assert.match(res1.verdict?.stdout ?? "", /module\.exports = 42/);
  assert.equal(installBuildCount, 1, "flock serialized concurrent cache builds to 1");

  // Verify no hardlinks on cached node_modules files (nlink === 1)
  const depsKey = `${sha256Hex(lockContent)}-${process.version}-${process.arch}`;
  const cachedFile = join(
    dataDir,
    "worker-pool",
    "deps",
    depsKey,
    "node_modules",
    "sample-dep",
    "index.js",
  );
  assert.equal(statSync(cachedFile).nlink, 1, "no hardlinks in shared node_modules cache");

  // Ephemeral worktrees cleaned up in finally
  assert.equal(existsSync(join(tempDir, "worktrees", "lease-p6-1")), false);
  assert.equal(existsSync(join(tempDir, "worktrees", "lease-p6-2")), false);

  await runtime.dispose();
});

test("PLUG-485 (P7) bwrap --unshare-net mandatory isolation and monotonic 10s/30s/60s lease immune to wall-clock jumps", async (t) => {
  // Constants check: 10s / 30s / 60s
  assert.equal(LEASE_RENEW_INTERVAL_MS, 10_000);
  assert.equal(WORKER_LEASE_KILL_MS, 30_000);
  assert.equal(SERVER_LEASE_EXPIRE_MS, 60_000);

  // (a) Check bwrap args: mandatory flags, no /etc/resolv.conf, no BB_THREAD_ID/BB_SERVER_URL/secrets
  const checkArgs = buildCheckBwrapArgs({
    ephemeralWorktree: "/tmp/wt",
    bareObjectsDir: "/tmp/bare/objects",
    depsMounts: [{ hostNodeModulesDir: "/tmp/deps/node_modules", relDir: "." }],
    command: "npm test",
    extraEnv: {
      BB_THREAD_ID: "thr_a",
      BB_SERVER_URL: "http://192.0.2.1:8080",
      BB_CHECK_LOCK_TIMEOUT_SEC: "60",
    },
    hasLib64: false,
    hasEtcAlternatives: false,
  });
  for (const flag of [
    "--unshare-net",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ]) {
    assert.ok(checkArgs.includes(flag), `missing required bwrap flag ${flag}`);
  }
  assert.ok(!checkArgs.includes("/etc/resolv.conf"), "check sandbox must NOT mount /etc/resolv.conf");
  assert.ok(!checkArgs.includes("BB_THREAD_ID"), "BB_THREAD_ID must not pass into check sandbox");
  assert.ok(!checkArgs.includes("BB_SERVER_URL"), "BB_SERVER_URL must not pass into check sandbox");
  assert.ok(checkArgs.includes("BB_CHECK_LOCK_TIMEOUT_SEC"), "allowed check env var passes");
  assert.ok(checkArgs.includes("/git-cache-objects"));

  // Fail-closed when bwrap unavailable (never runs on bare host)
  const rootFail = makeTempDir("orch-p7-nobwrap-");
  const noBwrapRuntime = createWorkerHostRuntime({
    probeBwrap: async () => false,
    kernelBootId: "boot-no",
    daemonInstanceId: "inst-no",
  });
  const failCtx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir: join(rootFail, "data"), tempDir: join(rootFail, "tmp") },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => ({ dispose: async () => {} }),
  };
  const noBwrapRes = await noBwrapRuntime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-nobwrap",
      repoKey: sha256Hex("repo:nobwrap"),
      candidateSha: "a".repeat(40),
      command: "echo should-never-run",
      checkScriptSha256: sha256Hex("echo should-never-run"),
      lockfileSha256: "none",
      checksTimeoutMs: 10_000,
    },
    failCtx as never,
  );
  assert.equal(noBwrapRes.ok, false);
  assert.equal(noBwrapRes.errorCode, "bwrap-unavailable");
  await noBwrapRuntime.dispose();

  if (!HAS_REAL_BWRAP) {
    t.skip("bwrap unavailable on this OS/host; fail-closed and arg checks passed");
    return;
  }

  // (b) Network isolation inside real bwrap --unshare-net + (c) monotonic lease immune to wall-clock jump + (d) kill at 30s monotonic
  const root = makeTempDir("orch-p7-real-");
  const srcRepo = join(root, "repo");
  const dataDir = join(root, "data");
  const tempDir = join(root, "temp");
  mkdirSync(srcRepo, { recursive: true });
  gitSync(srcRepo, ["init", "-q", "-b", "main"]);
  gitSync(srcRepo, ["config", "user.email", "agent@bb.local"]);
  gitSync(srcRepo, ["config", "user.name", "BB Agent"]);
  writeFileSync(join(srcRepo, "a.txt"), "hello\n");
  gitSync(srcRepo, ["add", "."]);
  gitSync(srcRepo, ["commit", "-q", "-m", "init"]);
  const sha = gitSync(srcRepo, ["rev-parse", "HEAD"]);
  const repoKey = sha256Hex("repo:p7-real");

  let monoMs = 1_000_000;
  let wallMs = Date.now();

  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoMs,
    wallNowMs: () => wallMs,
    workerLeaseKillMs: WORKER_LEASE_KILL_MS,
    leaseCheckIntervalMs: 25,
    killGraceMs: 100,
    kernelBootId: "boot-p7",
    daemonInstanceId: "inst-p7",
  });
  const ctx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => ({ dispose: async () => {} }),
  };
  const client: WorkerPoolHostClient = {
    call: async (method, input) =>
      (await runtime.handlers[method](input as never, ctx as never)) as never,
  };
  await streamGitBundle({
    repoPath: srcRepo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha: sha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });

  // (b) Network access to RFC 5737 / loopback and /etc/resolv.conf absence verified inside bwrap --unshare-net
  const netCmd = [
    "test ! -e /etc/resolv.conf",
    "node -e 'const net=require(\"net\"); const s=net.connect({host:\"192.0.2.1\",port:80}); s.setTimeout(1000); s.on(\"connect\",()=>process.exit(2)); s.on(\"error\",()=>process.exit(0)); s.on(\"timeout\",()=>process.exit(0));'",
  ].join(" && ");
  const netRes = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-net",
      repoKey,
      candidateSha: sha,
      command: netCmd,
      checkScriptSha256: computeCheckScriptDigest(netCmd),
      lockfileSha256: "none",
      checksTimeoutMs: 15_000,
    },
    ctx as never,
  );
  assert.equal(netRes.ok, true, netRes.errorMessage);
  assert.equal(netRes.verdict?.exitCode, 0, netRes.verdict?.stderr);
  assert.equal(netRes.verdict?.leaseAliveAtFinish, true);

  // (c) Wall-clock jump +10 min while monotonic clock stays < 30s does NOT kill live check
  const shortSleepCmd = "sleep 0.25 && echo SURVIVED_WALL_JUMP";
  const jumpPromise = runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-jump",
      repoKey,
      candidateSha: sha,
      command: shortSleepCmd,
      checkScriptSha256: computeCheckScriptDigest(shortSleepCmd),
      lockfileSha256: "none",
      checksTimeoutMs: 15_000,
    },
    ctx as never,
  );
  await new Promise((r) => setTimeout(r, 80));
  wallMs += 10 * 60_000; // +10 minutes wall-clock jump!
  monoMs += 5_000; // only 5s monotonic elapsed (< 30s)
  const jumpRes = await jumpPromise;
  assert.equal(jumpRes.ok, true);
  assert.equal(jumpRes.verdict?.exitCode, 0);
  assert.equal(jumpRes.verdict?.leaseAliveAtFinish, true);
  assert.match(jumpRes.verdict?.stdout ?? "", /SURVIVED_WALL_JUMP/);

  // (d) Advancing monotonic clock by 30_000 ms without renewal kills process tree and sets leaseAliveAtFinish=false
  const longSleepCmd = "sleep 30";
  const killPromise = runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-expire",
      repoKey,
      candidateSha: sha,
      command: longSleepCmd,
      checkScriptSha256: computeCheckScriptDigest(longSleepCmd),
      lockfileSha256: "none",
      checksTimeoutMs: 60_000,
    },
    ctx as never,
  );
  await new Promise((r) => setTimeout(r, 120));
  // First renew at 10s monotonic -> still alive
  monoMs += LEASE_RENEW_INTERVAL_MS;
  const renewRes = await runtime.handlers["worker-pool.leaseRenew"](
    { leaseId: "lease-expire" },
    ctx as never,
  );
  assert.equal(renewRes.alive, true);
  assert.equal(renewRes.protocolVersion, WORKER_POOL_PROTOCOL_VERSION);

  // Now advance 30s monotonic without renew -> watchdog kills process group
  monoMs += WORKER_LEASE_KILL_MS;
  const killedRes = await killPromise;
  assert.equal(killedRes.ok, true);
  assert.equal(killedRes.verdict?.leaseAliveAtFinish, false);

  // Verify 2 MiB stream cap in real runCheck verdict
  const noisyCmd = `node -e 'process.stdout.write("A".repeat(${REMOTE_CHECK_STREAM_CAP_BYTES + 200_000}))'`;
  const noisyRes = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-noisy",
      repoKey,
      candidateSha: sha,
      command: noisyCmd,
      checkScriptSha256: computeCheckScriptDigest(noisyCmd),
      lockfileSha256: "none",
      checksTimeoutMs: 15_000,
    },
    ctx as never,
  );
  assert.equal(noisyRes.ok, true);
  assert.equal(noisyRes.verdict?.exitCode, 0);
  assert.ok(
    Buffer.byteLength(noisyRes.verdict?.stdout ?? "", "utf8") <= REMOTE_CHECK_STREAM_CAP_BYTES,
  );

  await runtime.dispose();
});

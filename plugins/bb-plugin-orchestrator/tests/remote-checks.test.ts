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
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  buildCheckBwrapArgs,
  buildInstallBwrapArgs,
  buildSafePathEnv,
  createSandboxProcessKiller,
  createWorkerHostRuntime,
  isValidSignalTargetPid,
  parseSandboxProcIdentity,
  readSandboxProcIdentity,
  resolveDefaultCacheRoot,
  resolveEphemeralWorktreeDir,
  selectDepsDirsForDiff,
  stripPackageJsonScripts,
  validateRegistryOnlyLockfile,
  type SandboxProcIdentity,
} from "../src/host.js";
import {
  abortActiveReleaseChecks,
  formatCheckFailure,
  pumpReleases,
  runRelease,
  type ReleaseDeps,
} from "../src/release.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { parsePolicy } from "../src/policy.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import type { CmdRunner } from "../src/cmd.js";
import type { ThreadFacts } from "../src/agent-config.js";
import {
  RemoteCheckRunner,
  computeExpectedCheckBinding,
  diffHasNativeArtifacts,
  runReleaseChecksWithPool,
  verifyLocalPrePublishIntegrity,
  verifyRemoteCheckVerdict,
} from "../src/release-checks.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
  LEASE_RENEW_INTERVAL_MS,
  MAX_HOST_RPC_TIMEOUT_MS,
  MAX_REMOTE_CHECKS_MINUTES,
  REMOTE_CHECK_STREAM_CAP_BYTES,
  SERVER_LEASE_EXPIRE_MS,
  WORKER_LEASE_KILL_MS,
  WORKER_POOL_PROTOCOL_VERSION,
  computeCheckScriptDigest,
  computeLockfileBundleDigest,
  remoteCheckReceiptMetaKey,
  sha256Hex,
  truncateUtf8Tail,
  workerPoolHostContract,
  type RemoteCheckVerdict,
  type WorkerHeartbeatResponse,
} from "../src/worker-pool-contract.js";
import {
  WorkerPoolHealth,
  computeRunCheckRpcTimeoutMs,
  streamGitBundle,
  type WorkerPoolHostClient,
} from "../src/worker-pool.js";
import { makeTempDir } from "./helpers/temp.js";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function waitForFile(filePath: string, timeoutMs = 15_000): Promise<void> {
  if (existsSync(filePath)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const dir = dirname(filePath);
    let done = false;
    let watcher: ReturnType<typeof watch> | null = null;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (watcher) {
        try {
          watcher.close();
        } catch {}
        watcher = null;
      }
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(new Error(`Timed out after ${timeoutMs}ms waiting for ${filePath}`));
    }, timeoutMs);
    const check = () => {
      if (existsSync(filePath)) finish();
    };
    try {
      watcher = watch(dir, () => check());
      watcher.on("error", () => check());
    } catch {
      finish(new Error(`Directory missing while watching for ${filePath}: ${dir}`));
      return;
    }
    check();
  });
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

  // PLUG-614 (E11): changing only scripts/check-docs-emails.mjs also selects bb-plugin-orchestrator
  const selectedForDocsEmailScript = selectDepsDirsForDiff({
    allLockfileRelPaths: [
      "package-lock.json",
      "plugins/p-alpha/package-lock.json",
      "plugins/bb-plugin-orchestrator/package-lock.json",
    ],
    changedFiles: ["scripts/check-docs-emails.mjs"],
  });
  assert.deepEqual(selectedForDocsEmailScript, [
    ".",
    "plugins/bb-plugin-orchestrator",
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
  const worktreesDir = join(tempDir, "worktrees");
  mkdirSync(worktreesDir, { recursive: true });
  const worktree1Dir = resolveEphemeralWorktreeDir(tempDir, "lease-p6-1");
  const worktree2Dir = resolveEphemeralWorktreeDir(tempDir, "lease-p6-2");
  const runtime = createWorkerHostRuntime({
    kernelBootId: "boot-p6",
    daemonInstanceId: "inst-p6",
    // Verify flock serialization & candidate scripts stripping without external internet access
    installDepsInSandbox: async ({ tmpBuildDir }) => {
      installBuildCount += 1;
      const pkg = JSON.parse(readFileSync(join(tmpBuildDir, "package.json"), "utf8")) as Record<string, unknown>;
      assert.equal(pkg.scripts, undefined, "candidate scripts must be stripped before install");
      // Hold flock until both concurrent runs have created their worktrees so both truly overlap on flock
      await Promise.all([
        waitForFile(worktree1Dir, 10_000),
        waitForFile(worktree2Dir, 10_000),
      ]).catch(() => {});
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
  const readyByLease = new Map<string, () => void>();
  const waitForSandboxReady = (leaseId: string) =>
    new Promise<void>((resolve) => {
      readyByLease.set(leaseId, resolve);
    });
  let watchdogTickWaiters: Array<() => void> = [];
  const waitForWatchdogTicks = (count: number, timeoutMs = 5_000) =>
    new Promise<void>((resolve, reject) => {
      let remaining = count;
      let settled = false;
      // Keep the event loop ref'd while waiting for the unref'd lease watchdog setInterval
      const guard = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${count} lease watchdog ticks`));
      }, timeoutMs);
      const onTick = () => {
        if (settled) return;
        remaining -= 1;
        if (remaining <= 0) {
          settled = true;
          clearTimeout(guard);
          resolve();
        } else {
          watchdogTickWaiters.push(onTick);
        }
      };
      watchdogTickWaiters.push(onTick);
    });

  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoMs,
    wallNowMs: () => wallMs,
    workerLeaseKillMs: WORKER_LEASE_KILL_MS,
    leaseCheckIntervalMs: 25,
    killGraceMs: 100,
    kernelBootId: "boot-p7",
    daemonInstanceId: "inst-p7",
    onCheckSandboxReady: ({ leaseId }) => {
      const fn = readyByLease.get(leaseId);
      if (fn) {
        readyByLease.delete(leaseId);
        fn();
      }
    },
    onLeaseWatchdogTick: () => {
      const current = watchdogTickWaiters;
      watchdogTickWaiters = [];
      for (const fn of current) fn();
    },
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
  const jumpWorktree = resolveEphemeralWorktreeDir(tempDir, "lease-jump");
  const jumpReadyPromise = waitForSandboxReady("lease-jump");
  const shortSleepCmd =
    "sh -c 'echo ok > /workspace/.ready.tmp && mv /workspace/.ready.tmp /workspace/.ready && while [ ! -e /workspace/.go ]; do sleep 0.02; done && echo SURVIVED_WALL_JUMP'";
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
  await jumpReadyPromise;
  await waitForFile(join(jumpWorktree, ".ready"));
  wallMs += 10 * 60_000; // +10 minutes wall-clock jump!
  monoMs += 5_000; // only 5s monotonic elapsed (< 30s)
  // Wait for 2 real watchdog ticks after the +10 min wall-clock jump
  await waitForWatchdogTicks(2);
  const stillAliveAfterJump = await runtime.handlers["worker-pool.leaseRenew"](
    { leaseId: "lease-jump" },
    ctx as never,
  );
  assert.equal(stillAliveAfterJump.alive, true, "lease must stay alive after +10m wall-clock jump");
  writeFileSync(join(jumpWorktree, ".go"), "1");
  const jumpRes = await jumpPromise;
  assert.equal(jumpRes.ok, true);
  assert.equal(jumpRes.verdict?.exitCode, 0);
  assert.equal(jumpRes.verdict?.leaseAliveAtFinish, true);
  assert.match(jumpRes.verdict?.stdout ?? "", /SURVIVED_WALL_JUMP/);

  // (d) Advancing monotonic clock by 30_000 ms without renewal kills process tree and sets leaseAliveAtFinish=false
  const expireWorktree = resolveEphemeralWorktreeDir(tempDir, "lease-expire");
  const expireReadyPromise = waitForSandboxReady("lease-expire");
  const longSleepCmd =
    "sh -c 'sleep 30 & echo $! > /workspace/.ready.tmp && mv /workspace/.ready.tmp /workspace/.ready && wait'";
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
  // Wait deterministically until bwrap sandbox & child process are live
  await expireReadyPromise;
  await waitForFile(join(expireWorktree, ".ready"));
  // First renew at 10s monotonic -> still alive
  monoMs += LEASE_RENEW_INTERVAL_MS;
  const renewRes = await runtime.handlers["worker-pool.leaseRenew"](
    { leaseId: "lease-expire" },
    ctx as never,
  );
  assert.equal(renewRes.alive, true);
  assert.equal(renewRes.protocolVersion, WORKER_POOL_PROTOCOL_VERSION);

  // Now advance 30s monotonic without renew -> watchdog kills live bwrap process group promptly
  const killStartMs = Date.now();
  monoMs += WORKER_LEASE_KILL_MS;
  const killedRes = await killPromise;
  assert.ok(Date.now() - killStartMs < 3_000, "lease watchdog must kill live bwrap promptly");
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

function initTestStore(dbPath = ":memory:"): { db: InstanceType<typeof Database>; store: DelegationStore } {
  const db = new Database(dbPath);
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function openExistingStore(dbPath: string): { db: InstanceType<typeof Database>; store: DelegationStore } {
  const db = new Database(dbPath);
  return { db, store: new DelegationStore(db) };
}

function insertAuditingRelease(
  store: DelegationStore,
  repoPath: string,
  taskKey: string,
  headSha: string,
  targetBranch = `main-${taskKey.toLowerCase()}`,
) {
  const row = store.insertRelease({
    taskKey,
    projectId: "proj_a",
    coordinatorThreadId: "thr_coord",
    repoPath,
    branch: "feat",
    targetAction: "push",
    targetBranch,
    settingsProjectId: "proj_a",
    repoRoot: repoPath,
    worktreePath: `${repoPath}-${taskKey.toLowerCase()}`,
    now: Date.now(),
  });
  store.updateRelease(row.id, { headSha });
  return store.getRelease(row.id)!;
}

function makeHealthyPing(
  overrides: Partial<WorkerHeartbeatResponse> = {},
): WorkerHeartbeatResponse {
  return {
    protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
    sandbox_boot_id: "boot-rc:1",
    runtimeAlive: true,
    bwrapAvailable: true,
    freeRamMb: 8192,
    guestFreeDiskMb: 50_000,
    hostBackingFreeDiskMb: 40_000,
    effectiveFreeDiskMb: 40_000,
    hostBackingDiskError: null,
    nodeVersion: process.version,
    arch: "x64",
    activeCheckLeases: 0,
    ...overrides,
  };
}

function initGitTestRepo(root: string): { repo: string; baseSha: string; candidateSha: string; treeDigest: string } {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  gitSync(repo, ["init", "-q", "-b", "main"]);
  gitSync(repo, ["config", "user.email", "agent@bb.local"]);
  gitSync(repo, ["config", "user.name", "BB Agent"]);
  writeFileSync(join(repo, "index.ts"), "export const v = 1;\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "base"]);
  const baseSha = gitSync(repo, ["rev-parse", "HEAD"]);

  gitSync(repo, ["checkout", "-q", "-b", "feat"]);
  writeFileSync(join(repo, "index.ts"), "export const v = 2;\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "feature js change"]);
  const candidateSha = gitSync(repo, ["rev-parse", "HEAD"]);
  const treeDigest = gitSync(repo, ["rev-parse", `${candidateSha}^{tree}`]);
  return { repo, baseSha, candidateSha, treeDigest };
}

test("PLUG-485 (P8) verdict binding, step-3 cross-arch control check, persistent plugin_meta receipt and fast step-6 integrity check", async () => {
  const root = makeTempDir("orch-p8-");
  const { repo, baseSha, candidateSha, treeDigest } = initGitTestRepo(root);
  const binding = await computeExpectedCheckBinding(repo, candidateSha, "npm test");

  // (a) Verdict binding rejects tampering with ANY field
  const validVerdict: RemoteCheckVerdict = {
    candidateSha,
    checkScriptSha256: binding.checkScriptSha256,
    lockfileSha256: binding.lockfileSha256,
    workerArch: "x64",
    workerNodeVersion: process.version,
    sandboxBootId: "boot-rc:1",
    treeDigest,
    leaseAliveAtFinish: true,
    exitCode: 0,
    timedOut: false,
    stdout: "ok",
    stderr: "",
    durationMs: 120,
  };
  assert.equal(verifyRemoteCheckVerdict(validVerdict, binding, "boot-rc:1").ok, true);

  const tamperedCases: Array<[string, Partial<RemoteCheckVerdict>]> = [
    ["candidateSha", { candidateSha: "b".repeat(40) }],
    ["checkScriptSha256", { checkScriptSha256: "c".repeat(64) }],
    ["lockfileSha256", { lockfileSha256: "d".repeat(64) }],
    ["treeDigest", { treeDigest: "e".repeat(40) }],
    ["sandboxBootId", { sandboxBootId: "boot-other:2" }],
    ["leaseAliveAtFinish", { leaseAliveAtFinish: false }],
    ["workerArch", { workerArch: "" }],
  ];
  for (const [label, patch] of tamperedCases) {
    const check = verifyRemoteCheckVerdict({ ...validVerdict, ...patch }, binding, "boot-rc:1");
    assert.equal(check.ok, false, `tampered ${label} must be rejected`);
  }

  // Tampered verdict via RemoteCheckRunner moves node to cooldown
  const tamperedClient: WorkerPoolHostClient = {
    call: async (method) => {
      if (method === "worker-pool.ping") return makeHealthyPing() as never;
      if (method === "worker-pool.cacheTips") {
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
      }
      if (method === "worker-pool.runCheck") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          verdict: { ...validVerdict, checkScriptSha256: "0".repeat(64) },
        } as never;
      }
      return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
    },
  };
  const tamperPool = new WorkerPoolHealth({
    hostClient: tamperedClient,
    readAcceptedPoolRaw: () =>
      JSON.stringify({ enabled: true, nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }] }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await tamperPool.pingNode("worker-a");
  const tamperSlot = tamperPool.tryAcquireCheckSlot()!;
  const tamperRunner = new RemoteCheckRunner(tamperPool);
  const tamperOutcome = await tamperRunner.runCommandOnSlot({
    slot: tamperSlot,
    repoPath: repo,
    repoKey: sha256Hex("repo:p8-tamper"),
    candidateSha,
    baseSha,
    command: "npm test",
    checksTimeoutMs: 10_000,
  });
  tamperSlot.release();
  assert.equal(tamperOutcome.kind, "node-failure");
  assert.equal(tamperPool.getStatusSnapshot().nodes[0]?.state, "cooldown");

  // (b) Cross-arch (x64 worker vs arm64 primary):
  // Clean JS/TS diff persists RemoteCheckReceipt in plugin_meta (no local control check)
  const dbPath = join(root, "orch.db");
  const { db, store } = initTestStore(dbPath);
  const relJs = insertAuditingRelease(store, repo, "TASK-80", candidateSha);
  const okClient: WorkerPoolHostClient = {
    call: async (method) => {
      if (method === "worker-pool.ping") return makeHealthyPing({ arch: "x64" }) as never;
      if (method === "worker-pool.cacheTips") {
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
      }
      if (method === "worker-pool.runCheck") {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          verdict: { ...validVerdict, workerArch: "x64" },
        } as never;
      }
      return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
    },
  };
  const jsPool = new WorkerPoolHealth({
    hostClient: okClient,
    readAcceptedPoolRaw: () =>
      JSON.stringify({ enabled: true, nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }] }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await jsPool.pingNode("worker-a");
  let localControlRuns = 0;
  const jsOut = await runReleaseChecksWithPool({
    pool: jsPool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 10,
    releaseId: relJs.id,
    taskKey: "TASK-80",
    candidateSha,
    baseSha,
    localArch: "arm64",
    runLocalChecks: async () => {
      localControlRuns += 1;
    },
    formatCheckFailure,
  });
  assert.equal(jsOut.executed, "remote");
  assert.equal(localControlRuns, 0, "clean JS/TS diff skips local control check");
  assert.ok(store.metaGet(remoteCheckReceiptMetaKey(relJs.id)), "receipt persisted in plugin_meta");

  // (c) Fast step-6 verifyLocalPrePublishIntegrity across simulated server restart,
  // restored/dirty coordinator copy, and BOTH applyReleaseTrailer paths (amend sibling & 2x --allow-empty)
  db.close();
  const { db: dbRestart, store: storeRestart } = openExistingStore(dbPath);

  // Path 1: unpublished branch -> git commit --amend (sibling commit, SAME treeDigest)
  gitSync(repo, ["commit", "--amend", "-q", "-m", "feature js change\n\nDocs-not-needed: test"]);
  const amendedSha = gitSync(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(amendedSha, candidateSha);
  assert.equal(gitSync(repo, ["rev-parse", `${amendedSha}^{tree}`]), treeDigest);
  storeRestart.addReleasePipelineShas(relJs.id, [amendedSha]);
  storeRestart.updateRelease(relJs.id, { headSha: amendedSha, auditHeadSha: amendedSha });

  // Simulate restorePendingReleaseCopy: coordinator working copy switched back to `main` AND dirty!
  gitSync(repo, ["checkout", "-q", "main"]);
  writeFileSync(join(repo, "uncommitted-coord-work.txt"), "dirty working tree\n");

  const amendedRow = storeRestart.getRelease(relJs.id)!;
  const verifyAmend = await verifyLocalPrePublishIntegrity({
    store: storeRestart,
    row: amendedRow,
    repo,
  });
  assert.equal(verifyAmend.ok, true);
  assert.equal(verifyAmend.skipped, false);

  // Path 2: published branch -> 2x --allow-empty trailer commits (SAME treeDigest)
  gitSync(repo, ["checkout", "-q", "-b", "feat-published", candidateSha]);
  gitSync(repo, ["commit", "-q", "--allow-empty", "-m", "release: docs not required"]);
  const empty1 = gitSync(repo, ["rev-parse", "HEAD"]);
  gitSync(repo, ["commit", "-q", "--allow-empty", "-m", "release: ADR not required"]);
  const empty2 = gitSync(repo, ["rev-parse", "HEAD"]);
  assert.equal(gitSync(repo, ["rev-parse", `${empty2}^{tree}`]), treeDigest);
  storeRestart.addReleasePipelineShas(relJs.id, [empty1, empty2]);
  storeRestart.updateRelease(relJs.id, { headSha: empty2, auditHeadSha: empty2 });
  gitSync(repo, ["checkout", "-q", "main"]); // restored copy again

  const verifyEmpty = await verifyLocalPrePublishIntegrity({
    store: storeRestart,
    row: storeRestart.getRelease(relJs.id)!,
    repo,
  });
  assert.equal(verifyEmpty.ok, true);

  // Fail-closed negative cases for verifyLocalPrePublishIntegrity
  // 1) empty / invalid row.head_sha (NO fallback to HEAD)
  await assert.rejects(
    () =>
      verifyLocalPrePublishIntegrity({
        store: storeRestart,
        row: { id: relJs.id, head_sha: null, audit_head_sha: null, pipeline_shas: null },
        repo,
      }),
    /missing or invalid row\.head_sha/,
  );
  // 2) non-existent commit in git object DB
  await assert.rejects(
    () =>
      verifyLocalPrePublishIntegrity({
        store: storeRestart,
        row: { id: relJs.id, head_sha: "f".repeat(40), audit_head_sha: "f".repeat(40), pipeline_shas: JSON.stringify(["f".repeat(40)]) },
        repo,
      }),
    /not found in git object DB/,
  );
  // 3) head_sha !== audit_head_sha
  await assert.rejects(
    () =>
      verifyLocalPrePublishIntegrity({
        store: storeRestart,
        row: { id: relJs.id, head_sha: empty2, audit_head_sha: candidateSha, pipeline_shas: JSON.stringify([empty1, empty2]) },
        repo,
      }),
    /audit_head_sha/,
  );
  // 4) foreign head_sha outside row.pipeline_shas (even with same tree!)
  gitSync(repo, ["checkout", "-q", "-b", "foreign-empty", candidateSha]);
  gitSync(repo, ["commit", "-q", "--allow-empty", "-m", "foreign"]);
  const foreignSha = gitSync(repo, ["rev-parse", "HEAD"]);
  gitSync(repo, ["checkout", "-q", "main"]);
  await assert.rejects(
    () =>
      verifyLocalPrePublishIntegrity({
        store: storeRestart,
        row: { id: relJs.id, head_sha: foreignSha, audit_head_sha: foreignSha, pipeline_shas: JSON.stringify([amendedSha]) },
        repo,
      }),
    /pipeline_shas/,
  );
  // 5) changed treeDigest
  gitSync(repo, ["checkout", "-q", "-b", "mutated-tree", candidateSha]);
  writeFileSync(join(repo, "index.ts"), "export const v = 999;\n");
  gitSync(repo, ["add", "index.ts"]);
  gitSync(repo, ["commit", "-q", "-m", "mutated tree"]);
  const mutatedSha = gitSync(repo, ["rev-parse", "HEAD"]);
  gitSync(repo, ["checkout", "-q", "main"]);
  await assert.rejects(
    () =>
      verifyLocalPrePublishIntegrity({
        store: storeRestart,
        row: { id: relJs.id, head_sha: mutatedSha, audit_head_sha: mutatedSha, pipeline_shas: JSON.stringify([mutatedSha]) },
        repo,
      }),
    /tree digest mismatch/,
  );
  // 6) corrupt receipt JSON
  const savedReceipt = storeRestart.metaGet(remoteCheckReceiptMetaKey(relJs.id))!;
  storeRestart.metaSet(remoteCheckReceiptMetaKey(relJs.id), "{corrupt-json");
  await assert.rejects(
    () =>
      verifyLocalPrePublishIntegrity({
        store: storeRestart,
        row: storeRestart.getRelease(relJs.id)!,
        repo,
      }),
    /corrupt JSON/,
  );
  storeRestart.metaSet(remoteCheckReceiptMetaKey(relJs.id), savedReceipt);

  // Terminal status cleanup for published / failed / rejected
  for (const termStatus of ["published", "failed", "rejected"] as const) {
    const rTerm = insertAuditingRelease(storeRestart, repo, `TASK-T${termStatus.length}`, candidateSha);
    storeRestart.metaSet(remoteCheckReceiptMetaKey(rTerm.id), savedReceipt);
    assert.ok(storeRestart.metaGet(remoteCheckReceiptMetaKey(rTerm.id)));
    if (termStatus === "published") {
      storeRestart.updateRelease(rTerm.id, { status: "published" });
    } else {
      storeRestart.transitionReleaseStatus(rTerm.id, ["auditing"], termStatus, "done");
    }
    assert.equal(
      storeRestart.metaGet(remoteCheckReceiptMetaKey(rTerm.id)),
      undefined,
      `receipt must be deleted on terminal status ${termStatus}`,
    );
  }

  // (b2) Cross-arch diff WITH native artifact (binding.gyp) runs local control check on step 3
  const nativeRoot = makeTempDir("orch-p8-native-");
  const { repo: nRepo, baseSha: nBase } = initGitTestRepo(nativeRoot);
  writeFileSync(join(nRepo, "binding.gyp"), '{"targets":[]}\n');
  gitSync(nRepo, ["add", "binding.gyp"]);
  gitSync(nRepo, ["commit", "-q", "-m", "add native binding"]);
  const nCand = gitSync(nRepo, ["rev-parse", "HEAD"]);
  const nBinding = await computeExpectedCheckBinding(nRepo, nCand, "npm test");
  assert.equal(await diffHasNativeArtifacts(nRepo, nBase, nCand), true);

  const relNative = insertAuditingRelease(storeRestart, nRepo, "TASK-81", nCand);
  const nativePool = new WorkerPoolHealth({
    hostClient: {
      call: async (method) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: "x64" }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [nCand, nBase] } as never;
        }
        if (method === "worker-pool.runCheck") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              ...validVerdict,
              candidateSha: nCand,
              checkScriptSha256: nBinding.checkScriptSha256,
              lockfileSha256: nBinding.lockfileSha256,
              treeDigest: nBinding.expectedTreeDigest,
              workerArch: "x64",
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({ enabled: true, nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }] }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await nativePool.pingNode("worker-a");
  let nativeLocalRuns = 0;
  const nativeOut = await runReleaseChecksWithPool({
    pool: nativePool,
    store: storeRestart,
    repo: nRepo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 10,
    releaseId: relNative.id,
    taskKey: "TASK-81",
    candidateSha: nCand,
    baseSha: nBase,
    localArch: "arm64",
    runLocalChecks: async () => {
      nativeLocalRuns += 1;
    },
    formatCheckFailure,
  });
  assert.equal(nativeOut.executed, "remote-plus-local-control");
  assert.equal(nativeLocalRuns, 1, "native artifact triggers step-3 local control check");
  assert.equal(storeRestart.metaGet(remoteCheckReceiptMetaKey(relNative.id)), undefined);
  dbRestart.close();
});

test("PLUG-485 (P9) outcome branching (red test vs transport/lease), 60s queue and transparent local fallback to PLUG-483", async () => {
  const root = makeTempDir("orch-p9-");
  const { repo, baseSha, candidateSha, treeDigest } = initGitTestRepo(root);
  const binding = await computeExpectedCheckBinding(repo, candidateSha, "npm test");
  const { db, store } = initTestStore();

  // (a) Genuine red test (exitCode != 0, live lease) -> formatCheckFailure, 0 local retries, node stays healthy
  const relRed = insertAuditingRelease(store, repo, "TASK-90", candidateSha);
  const redPool = new WorkerPoolHealth({
    hostClient: {
      call: async (method) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              candidateSha,
              checkScriptSha256: binding.checkScriptSha256,
              lockfileSha256: binding.lockfileSha256,
              workerArch: process.arch,
              workerNodeVersion: process.version,
              sandboxBootId: "boot-rc:1",
              treeDigest,
              leaseAliveAtFinish: true,
              exitCode: 1,
              timedOut: false,
              stdout: "not ok 1 - broken assertion\n",
              stderr: "ERR_TEST_FAIL\n",
              durationMs: 250,
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({ enabled: true, nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }] }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await redPool.pingNode("worker-a");
  let localRetriesOnRed = 0;
  await assert.rejects(
    () =>
      runReleaseChecksWithPool({
        pool: redPool,
        store,
        repo,
        settingsProjectId: "proj_a",
        checks: ["npm test"],
        checksMinutes: 10,
        releaseId: relRed.id,
        taskKey: "TASK-90",
        candidateSha,
        baseSha,
        runLocalChecks: async () => {
          localRetriesOnRed += 1;
        },
        formatCheckFailure,
      }),
    /ERR_TEST_FAIL/,
  );
  assert.equal(localRetriesOnRed, 0, "red test must NOT trigger local retry");
  assert.equal(redPool.getStatusSnapshot().nodes[0]?.state, "healthy", "node stays healthy on genuine red test");

  // (b) Transport failure on worker-a -> cooldown + 1 retry on healthy worker-b -> succeeds
  const relRetry = insertAuditingRelease(store, repo, "TASK-91", candidateSha);
  const runTargets: string[] = [];
  const retryPool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, _input, options) => {
        if (method === "worker-pool.ping") {
          return makeHealthyPing({
            arch: process.arch,
            sandbox_boot_id: `boot-${options.hostId}:1`,
          }) as never;
        }
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          runTargets.push(options.hostId);
          if (options.hostId === "worker-a") {
            throw new Error("tunnel disconnected");
          }
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              candidateSha,
              checkScriptSha256: binding.checkScriptSha256,
              lockfileSha256: binding.lockfileSha256,
              workerArch: process.arch,
              workerNodeVersion: process.version,
              sandboxBootId: "boot-worker-b:1",
              treeDigest,
              leaseAliveAtFinish: true,
              exitCode: 0,
              timedOut: false,
              stdout: "passed on worker-b",
              stderr: "",
              durationMs: 100,
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [
          { id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 },
          { id: "worker-b", hostId: "worker-b", maxCheckSlots: 1 },
        ],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => 10_000,
  });
  await retryPool.pingAll();
  const retryOut = await runReleaseChecksWithPool({
    pool: retryPool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 10,
    releaseId: relRetry.id,
    taskKey: "TASK-91",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      throw new Error("should not fall back to local when worker-b succeeds");
    },
    formatCheckFailure,
  });
  assert.equal(retryOut.executed, "remote");
  assert.deepEqual(runTargets, ["worker-a", "worker-b"]);
  assert.equal(
    retryPool.getStatusSnapshot().nodes.find((n) => n.id === "worker-a")?.state,
    "cooldown",
  );

  // (b2) Server lease expiry strictly at >= 60_000 ms monotonic triggers node cooldown + fallback
  let leaseMono = 1_000;
  let runCheckEnteredResolve!: () => void;
  const runCheckEntered = new Promise<void>((r) => {
    runCheckEnteredResolve = r;
  });
  let onLeaseRenewAttempt: (() => void) | null = null;
  const waitForLeaseRenewTick = () =>
    new Promise<void>((r) => {
      onLeaseRenewAttempt = () => {
        onLeaseRenewAttempt = null;
        r();
      };
    });
  const relLease = insertAuditingRelease(store, repo, "TASK-92", candidateSha);
  const leasePool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, _input, options) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.leaseRenew") {
          queueMicrotask(() => onLeaseRenewAttempt?.());
          throw new Error("silent drop");
        }
        if (method === "worker-pool.runCheck") {
          runCheckEnteredResolve();
          return await new Promise((_, reject) => {
            options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({ enabled: true, nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }] }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => leaseMono,
  });
  await leasePool.pingNode("worker-a");
  let leaseLocalFallback = 0;
  const leasePromise = runReleaseChecksWithPool({
    pool: leasePool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 10,
    releaseId: relLease.id,
    taskKey: "TASK-92",
    candidateSha,
    baseSha,
    runnerOptions: {
      leaseRenewIntervalMs: 15,
      serverLeaseExpireMs: SERVER_LEASE_EXPIRE_MS,
      monotonicNowMs: () => leaseMono,
    },
    runLocalChecks: async () => {
      leaseLocalFallback += 1;
    },
    formatCheckFailure,
  });
  await runCheckEntered;
  leaseMono += 59_999; // still < 60s -> must NOT expire yet
  await waitForLeaseRenewTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(leaseLocalFallback, 0, "must not expire before 60s monotonic");
  leaseMono += 1; // now >= 60_000 ms -> expires & falls back
  const leaseOut = await leasePromise;
  assert.equal(leaseOut.executed, "local-fallback");
  assert.equal(leaseLocalFallback, 1);
  assert.equal(leasePool.getStatusSnapshot().nodes[0]?.state, "cooldown");

  // (c) Managed FIFO queue: slot freeing mid-wait sends to worker; queue exhaustion falls back to PLUG-483;
  // AbortSignal exits queue immediately without waiting 60s
  const relQueueWin = insertAuditingRelease(store, repo, "TASK-93", candidateSha);
  let releaseOnQueued: (() => void) | null = null;
  const queuePool = new WorkerPoolHealth({
    hostClient: {
      call: async (method) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              candidateSha,
              checkScriptSha256: binding.checkScriptSha256,
              lockfileSha256: binding.lockfileSha256,
              workerArch: process.arch,
              workerNodeVersion: process.version,
              sandboxBootId: "boot-rc:1",
              treeDigest,
              leaseAliveAtFinish: true,
              exitCode: 0,
              timedOut: false,
              stdout: "ok after queue",
              stderr: "",
              durationMs: 50,
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
        thresholds: { queueWaitTimeoutMs: 120 },
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    onQueueWaiterAdded: () => {
      const fn = releaseOnQueued;
      releaseOnQueued = null;
      if (fn) queueMicrotask(fn);
    },
  });
  await queuePool.pingNode("worker-a");
  // Occupy the single slot so next check deterministically enters FIFO queue, then release on enqueue
  const busySlot = queuePool.tryAcquireCheckSlot()!;
  releaseOnQueued = () => busySlot.release();
  const queueWinOut = await runReleaseChecksWithPool({
    pool: queuePool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 10,
    releaseId: relQueueWin.id,
    taskKey: "TASK-93",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      throw new Error("should have run on worker after slot freed");
    },
    formatCheckFailure,
  });
  assert.equal(queueWinOut.executed, "remote");
  const queuedRow = store.getRelease(relQueueWin.id)!;
  assert.equal(queuedRow.stage, "checks", "no new releases.stage added");
  assert.match(queuedRow.last_output_line ?? "", /слота|slot/i);

  // Queue timeout -> transparent fallback to local PLUG-483
  const relQueueTimeout = insertAuditingRelease(store, repo, "TASK-94", candidateSha);
  const heldSlot = queuePool.tryAcquireCheckSlot()!;
  let fallbackCalls = 0;
  const timeoutOut = await runReleaseChecksWithPool({
    pool: queuePool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 10,
    releaseId: relQueueTimeout.id,
    taskKey: "TASK-94",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      fallbackCalls += 1;
    },
    formatCheckFailure,
  });
  assert.equal(timeoutOut.executed, "local-fallback");
  assert.equal(timeoutOut.fallbackReason, "pool-queue-timeout");
  assert.equal(fallbackCalls, 1);

  // AbortSignal immediately dequeues without waiting for queueWaitTimeoutMs
  const ac = new AbortController();
  const t0 = Date.now();
  const abortedSlot = await queuePool.acquireCheckSlot({
    timeoutMs: 60_000,
    signal: ac.signal,
    onQueued: () => queueMicrotask(() => ac.abort()),
  });
  assert.equal(abortedSlot, null);
  assert.ok(Date.now() - t0 < 1_000, "aborted waiter exited immediately");
  heldSlot.release();
  db.close();
});

test("PLUG-485 (P10) host dataDir cacheRoot, experimental_retainWorker lifecycle, explicit callOptions.timeoutMs, >29m local route and 2MiB stream cap", async () => {
  // (a) & (b): dataDir cacheRoot, tempDir worktrees + orphan cleanup, experimental_retainWorker + dispose
  const root = makeTempDir("orch-p10-");
  const dataDir = join(root, "data");
  const tempDir = join(root, "temp");
  const orphan = join(tempDir, "worktrees", "stale-1");
  mkdirSync(orphan, { recursive: true });
  writeFileSync(join(orphan, "x"), "1");

  let retained = 0;
  let disposed = 0;
  const ctx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir, tempDir },
    experimental_emitSignal: async () => {},
    experimental_watch: async () => ({ dispose: async () => {} }),
    experimental_retainWorker: () => {
      retained += 1;
      return { dispose: async () => { disposed += 1; } };
    },
  };
  assert.equal(resolveDefaultCacheRoot(dataDir), join(dataDir, "worker-pool"));
  assert.equal(resolveEphemeralWorktreeDir(tempDir, "l1"), join(tempDir, "worktrees", "l1"));

  const runtime = createWorkerHostRuntime({
    probeBwrap: async () => true,
    checkExecutables: async () => true,
    readMemAvailableMb: async () => 8192,
    readGuestDiskMb: async () => 50_000,
    kernelBootId: "boot-p10",
    daemonInstanceId: "inst-p10",
  });
  await runtime.handlers["worker-pool.ping"]({}, ctx as never);
  assert.equal(retained, 1);
  assert.equal(existsSync(orphan), false);
  await runtime.dispose();
  assert.equal(disposed, 1);

  // (c) Explicit callOptions.timeoutMs and NO experimental_retryable=true on any method
  for (const [m, def] of Object.entries(workerPoolHostContract)) {
    assert.notEqual(def.experimental_retryable, true, `${m} must not be retryable`);
  }
  assert.equal(computeRunCheckRpcTimeoutMs(10 * 60_000), 10 * 60_000 + 30_000);
  assert.equal(computeRunCheckRpcTimeoutMs(29 * 60_000), 29 * 60_000 + 30_000);
  assert.equal(computeRunCheckRpcTimeoutMs(40 * 60_000), MAX_HOST_RPC_TIMEOUT_MS);

  const { repo, baseSha, candidateSha, treeDigest } = initGitTestRepo(root);
  const binding = await computeExpectedCheckBinding(repo, candidateSha, "npm test");
  const seenCalls: Array<{ method: string; timeoutMs?: number; eof?: boolean }> = [];
  const spyPool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, input, options) => {
        seenCalls.push({
          method,
          timeoutMs: options.timeoutMs,
          ...(method === "worker-pool.bundleChunk"
            ? { eof: (input as { eof: boolean }).eof }
            : {}),
        });
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [] } as never;
        }
        if (method === "worker-pool.bundleChunk") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 10 } as never;
        }
        if (method === "worker-pool.runCheck") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              candidateSha,
              checkScriptSha256: binding.checkScriptSha256,
              lockfileSha256: binding.lockfileSha256,
              workerArch: process.arch,
              workerNodeVersion: process.version,
              sandboxBootId: "boot-rc:1",
              treeDigest,
              leaseAliveAtFinish: true,
              exitCode: 0,
              timedOut: false,
              stdout: "ok",
              stderr: "",
              durationMs: 10,
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
        thresholds: { pingTimeoutMs: 2200 },
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });

  await spyPool.pingNode("worker-a");
  const { db, store } = initTestStore();
  const rel10 = insertAuditingRelease(store, repo, "TASK-100", candidateSha);
  await runReleaseChecksWithPool({
    pool: spyPool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 15,
    releaseId: rel10.id,
    taskKey: "TASK-100",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      throw new Error("expected remote execution");
    },
    formatCheckFailure,
  });
  assert.ok(seenCalls.some((c) => c.method === "worker-pool.ping" && c.timeoutMs === 2200));
  assert.ok(seenCalls.some((c) => c.method === "worker-pool.cacheTips" && c.timeoutMs === 15_000));
  assert.ok(
    seenCalls.some(
      (c) => c.method === "worker-pool.bundleChunk" && c.eof === true && c.timeoutMs === FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
    ),
  );
  assert.ok(
    seenCalls.some(
      (c) => c.method === "worker-pool.runCheck" && c.timeoutMs === 15 * 60_000 + 30_000,
    ),
  );

  // (d) checksMinutes > 29 routes immediately to local (0 remote RPCs, node stays healthy)
  const callsBefore = seenCalls.length;
  let localOver29 = 0;
  const infoLogs: string[] = [];
  const over29Out = await runReleaseChecksWithPool({
    pool: spyPool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: MAX_REMOTE_CHECKS_MINUTES + 1,
    releaseId: rel10.id,
    taskKey: "TASK-100",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      localOver29 += 1;
    },
    formatCheckFailure,
    log: { info: (m) => infoLogs.push(m) },
  });
  assert.equal(over29Out.executed, "local");
  assert.equal(localOver29, 1);
  assert.equal(seenCalls.length, callsBefore, "0 remote RPCs when checksMinutes > 29");
  assert.equal(spyPool.getStatusSnapshot().nodes[0]?.state, "healthy");
  assert.ok(infoLogs.some((l) => l.includes("30m RPC cap")));

  // (e) 2 MiB UTF-8 stream cap
  const huge = "Я".repeat(REMOTE_CHECK_STREAM_CAP_BYTES);
  const capped = truncateUtf8Tail(huge, REMOTE_CHECK_STREAM_CAP_BYTES);
  assert.ok(Buffer.byteLength(capped, "utf8") <= REMOTE_CHECK_STREAM_CAP_BYTES);
  assert.ok(!capped.includes("\uFFFD"));
  db.close();
});

test("PLUG-485 (T2) computeExpectedCheckBinding and RemoteCheckRunner verify verdict when HEAD !== candidateSha and working tree has dirty lockfile/script", async (t) => {
  const root = makeTempDir("orch-t2-");
  const repo = join(root, "repo");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  gitSync(repo, ["init", "-q", "-b", "main"]);
  gitSync(repo, ["config", "user.email", "agent@bb.local"]);
  gitSync(repo, ["config", "user.name", "BB Agent"]);

  const scriptV1 = Buffer.from("#!/bin/sh\necho check-v1-ok\n");
  const lockV1 = Buffer.from(
    JSON.stringify({ name: "t2", lockfileVersion: 3, packages: { "": { name: "t2" } } }) + "\n",
  );
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "t2", version: "1.0.0" }) + "\n");
  writeFileSync(join(repo, "package-lock.json"), lockV1);
  writeFileSync(join(repo, "scripts", "check.sh"), scriptV1);
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "v1 candidate"]);
  const candidateSha = gitSync(repo, ["rev-parse", "HEAD"]);

  // Advance HEAD to a different commit v2 with modified lockfile and script
  writeFileSync(
    join(repo, "package-lock.json"),
    JSON.stringify({ name: "t2", lockfileVersion: 3, packages: { "": { name: "t2-v2" } } }) + "\n",
  );
  writeFileSync(join(repo, "scripts", "check.sh"), "#!/bin/sh\necho check-v2\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "v2 head"]);
  const headSha = gitSync(repo, ["rev-parse", "HEAD"]);
  assert.notEqual(headSha, candidateSha);

  // Also dirty the working tree on disk (uncommitted edits to both lockfile and script)
  writeFileSync(join(repo, "package-lock.json"), "{\"dirty\":true}\n");
  writeFileSync(join(repo, "scripts", "check.sh"), "#!/bin/sh\necho DIRTY\n");

  const cmd = "sh scripts/check.sh";
  const binding = await computeExpectedCheckBinding(repo, candidateSha, cmd);
  assert.equal(
    binding.checkScriptSha256,
    computeCheckScriptDigest(cmd, scriptV1),
    "checkScriptSha256 must be computed strictly from candidateSha blob",
  );
  assert.equal(
    binding.lockfileSha256,
    computeLockfileBundleDigest([{ relPath: "package-lock.json", sha256: sha256Hex(lockV1) }]),
    "lockfileSha256 must be computed strictly from candidateSha blob",
  );

  // diffHasNativeArtifacts without baseSha uses candidateSha tree (ignores dirty/newer HEAD native file)
  writeFileSync(join(repo, "binding.gyp"), "{}\n");
  assert.equal(
    await diffHasNativeArtifacts(repo, undefined, candidateSha),
    false,
    "diffHasNativeArtifacts must inspect candidateSha tree, not dirty working tree",
  );

  if (!HAS_REAL_BWRAP) {
    t.skip("bwrap unavailable; blob binding assertions above passed");
    return;
  }

  const runtime = createWorkerHostRuntime({
    kernelBootId: "boot-t2",
    daemonInstanceId: "inst-t2",
    readMemAvailableMb: async () => 16_384,
    readGuestDiskMb: async () => 50_000,
    installDepsInSandbox: async ({ tmpBuildDir }) => {
      mkdirSync(join(tmpBuildDir, "node_modules"), { recursive: true });
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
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
  const pool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, input) =>
        (await runtime.handlers[method](input as never, hostCtx as never)) as never,
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });

  await pool.pingNode("worker-a");
  const slot = pool.tryAcquireCheckSlot()!;
  assert.ok(slot);
  try {
    const runner = new RemoteCheckRunner(pool);
    const out = await runner.runCommandOnSlot({
      slot,
      repoPath: repo,
      repoKey: sha256Hex("repo:t2"),
      candidateSha,
      command: cmd,
      checksTimeoutMs: 30_000,
    });
    assert.equal(out.kind, "passed", "RemoteCheckRunner verdict must verify cleanly when HEAD !== candidateSha");
    if (out.kind === "passed") {
      assert.match(out.verdict.stdout, /check-v1-ok/);
    }
  } finally {
    slot.release();
    await runtime.dispose();
  }
});

test("PLUG-485 (T3) end-to-end runRelease and pumpReleases with WorkerPoolHealth, real worker host, docs-trailer, audit APPROVE, verifyLocalPrePublishIntegrity, bare-origin push and watchdog abort", async (t) => {
  if (!HAS_REAL_BWRAP) {
    t.skip("bwrap unavailable on this OS/host");
    return;
  }
  const root = makeTempDir("orch-t3-e2e-");
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const repo = join(root, "wt");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  const hooksTmp = join(root, "hooks");
  const pktTmp = join(root, "pkt");
  mkdirSync(hooksTmp, { recursive: true });
  mkdirSync(pktTmp, { recursive: true });

  execFileSync("git", ["init", "--bare", "-b", "main", "-q", remote]);
  execFileSync("git", ["init", "-q", seed]);
  gitSync(seed, ["config", "user.name", "Agent"]);
  gitSync(seed, ["config", "user.email", "agent@x.io"]);
  gitSync(seed, ["checkout", "-q", "-b", "main"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  gitSync(seed, ["add", "."]);
  gitSync(seed, ["commit", "-q", "-m", "chore: base"]);
  gitSync(seed, ["remote", "add", "origin", remote]);
  gitSync(seed, ["push", "-q", "origin", "main"]);

  execFileSync("git", ["clone", "-q", "-b", "main", remote, repo]);
  gitSync(repo, ["config", "user.name", "Agent"]);
  gitSync(repo, ["config", "user.email", "agent@x.io"]);
  gitSync(repo, ["checkout", "-q", "-b", "feat-t3", "origin/main"]);
  writeFileSync(join(repo, "feature.txt"), "remote-checked-ok\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "feat: remote checked feature"]);
  const resultSha = gitSync(repo, ["rev-parse", "HEAD"]);

  let onWatchdogSandboxReady: (() => void) | null = null;
  const runtime = createWorkerHostRuntime({
    kernelBootId: "boot-t3",
    daemonInstanceId: "inst-t3",
    killGraceMs: 200,
    readMemAvailableMb: async () => 16_384,
    readGuestDiskMb: async () => 50_000,
    onCheckSandboxReady: () => {
      const fn = onWatchdogSandboxReady;
      onWatchdogSandboxReady = null;
      fn?.();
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

  let remoteRunCheckCount = 0;
  let remoteCancelCount = 0;
  const pool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, input) => {
        if (method === "worker-pool.runCheck") remoteRunCheckCount += 1;
        if (method === "worker-pool.cancelCheck") remoteCancelCount += 1;
        return (await runtime.handlers[method](input as never, hostCtx as never)) as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.state, "healthy");

  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  const execDel = store.insert({
    taskKey: "PLUG-900",
    projectId: "proj_a",
    coordinatorThreadId: "thr_c",
    level: "complex",
    route: "c",
    preset: "c",
    provider: "p",
  });
  store.setThreadInfo(execDel.id, "thr_e");
  store.setStatus(execDel.id, "done");
  store.setRoundResult(execDel.id, {
    branch: "feat-t3",
    sha: resultSha,
    commits: 1,
    dirty: false,
  });

  const revDel = store.insert({
    taskKey: "PLUG-900",
    projectId: "proj_a",
    coordinatorThreadId: "thr_c",
    level: "review",
    route: "r",
    preset: "r",
    provider: "p",
    continueFrom: resultSha,
  });
  store.setThreadInfo(revDel.id, "thr_r");
  store.setStatus(revDel.id, "running");
  store.setStatusIf(revDel.id, "running", "done", {
    reviewVerdict: { verdict: "OK", blockers: 0 },
  });

  const okCli = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
  const bbCli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return okCli(
          JSON.stringify({
            task: { id: "task-900", key: "PLUG-900", title: "t3", status: "in_review" },
            project: { name: "p", linkedBbProjectId: "proj_a" },
            subtasks: [],
            attachments: [],
            comments: [
              {
                kind: "agent",
                threadId: "thr_r",
                body: 'OK\n{"verdict":"OK","blockers":0}',
                createdAt: "2026-01-01",
              },
            ],
          }),
        );
      }
      if (key.startsWith("thread show")) {
        return okCli(
          JSON.stringify({
            thread: { parentThreadId: "thr_c", parentNotifications: "auto", visibility: "hidden" },
          }),
        );
      }
      if (key.startsWith("provider-retry status")) {
        return okCli(JSON.stringify({ retries: [] }));
      }
      if (key.startsWith("tasks preset show")) {
        return okCli(
          JSON.stringify({
            preset: {
              providerId: "p",
              modelId: "m1",
              reasoningLevel: "medium",
              permissionMode: "auto",
              environmentKind: "project-default",
            },
          }),
        );
      }
      if (key.startsWith("thread options")) return okCli(JSON.stringify({ options: [] }));
      if (key.startsWith("project list")) {
        return okCli(
          JSON.stringify([
            {
              id: "proj_a",
              sources: [{ type: "local_path", path: repo, isDefault: true }],
            },
          ]),
        );
      }
      return okCli();
    },
  };

  const coordEnv = {
    id: "env_a",
    projectId: "proj_a",
    hostId: "host_a",
    path: repo,
    isGitRepo: true,
    status: "ready",
    branchName: "feat-t3",
  };
  const auditVerdictText = '{"verdict":"APPROVE","findings":[]}';
  const threads = {
    get: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_e"
        ? {
            id: threadId,
            status: "idle",
            environmentPath: repo,
            environmentBranchName: "feat-t3",
            parentThreadId: null,
          }
        : {
            id: threadId,
            status: "active",
            parentThreadId: null,
            title: null,
            originPluginId: null,
            projectId: "proj_a",
            environment: threadId === "thr_c" ? coordEnv : null,
          },
    send: async () => ({}),
    events: {
      list: async () => [
        {
          seq: 9,
          type: "item/completed",
          createdAt: 1,
          data: { item: { type: "agentMessage", text: auditVerdictText } },
        },
      ],
    },
    output: async () => ({ output: auditVerdictText }),
  };

  const policyText = JSON.stringify({
    version: 1,
    publicProjects: ["proj_a"],
    levels: { "release-audit": { chain: ["ra"], autoFallback: true } },
    routes: { ra: { preset: "ra", provider: "p", trust: "trusted-cloud" } },
  });
  const releaseText = JSON.stringify({
    commitIdentity: "Agent <agent@x.io>",
    defaults: {
      target: { action: "push", branch: "main" },
      checks: ["test -f feature.txt && grep -q remote-checked-ok feature.txt"],
    },
    projects: { proj_a: {} },
  });

  const cmd: CmdRunner = {
    run: async (file, args, o) => {
      if (file === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
      try {
        const out = execFileSync(file, args, {
          cwd: o?.cwd,
          encoding: "utf8",
          input: o?.stdin,
          env: { ...process.env, ...(o?.env ?? {}) },
        });
        return { exitCode: 0, stdout: out, stderr: "" };
      } catch (e: unknown) {
        const x = e as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: x.status ?? 1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
      }
    },
  };

  const caller: ThreadFacts = {
    threadId: "thr_c",
    parentThreadId: null,
    title: "coord",
    originPluginId: null,
    projectId: "proj_a",
  };

  const deps = {
    store,
    bbCli,
    threads: threads as never,
    cmd,
    workerPoolHealth: pool,
    stepsDeps: {
      store,
      bbCli,
      cmd,
      policy: () => parsePolicy(policyText).policy,
      serverCapabilities: async () => ({
        atomicThreadSpawnMetadata: true,
        immutablePluginMetadata: true,
        version: "0.50.0",
      }),
      threads: {
        get: threads.get,
        spawn: async () => ({ id: "thr_a" }),
        list: async () => [],
        update: async () => ({}),
        stop: async () => ({}),
        queuedMessages: { list: async () => [], delete: async () => ({}) },
        updatePluginMetadata: async () => ({}),
      },
      primaryHostId: async () => "host_a",
      localHostId: async () => "host_a",
    } as never,
    serverCapabilities: async () => ({
      atomicThreadSpawnMetadata: true,
      immutablePluginMetadata: true,
      version: "0.50.0",
    }),
    loadPolicy: async () => parsePolicy(policyText),
    loadReleaseConfig: () => parseReleaseConfig(releaseText),
    probes: {
      delegationByThreadId: (id: string) => store.byThreadId(id),
      hasFreshDispatching: () => false,
      roleByThreadId: (id: string) => (id === "thr_c" ? "orchestrator" : undefined),
    },
    hooksDir: () => hooksTmp,
    hooksDoctor: async () => ({ ok: true, code: 0, issues: [], message: "OK" }),
    packetDir: () => pktTmp,
    localHostId: async () => "host_a",
    enqueue: <T>(f: () => Promise<T>) => f(),
    log: {},
  } satisfies ReleaseDeps;

  try {
    // Step 1-5: runRelease with --no-docs and --no-adr trailers; Step 3 runs on worker host!
    await runRelease(
      { taskKey: "PLUG-900", caller, noDocs: "unit test", noAdr: "unit test" },
      deps,
    );
    assert.equal(remoteRunCheckCount, 1, "step 3 check must execute on remote worker");

    const auditing = store.releasesByStatuses(["auditing"])[0]!;
    assert.ok(auditing, "release must be in auditing status");
    // Remote check receipt persisted in plugin_meta before step 6
    const receiptBeforePublish = store.metaGet(remoteCheckReceiptMetaKey(auditing.id));
    assert.ok(receiptBeforePublish, "release_remote_checks:<id> must be persisted in plugin_meta");

    // Step 5 audit completes with APPROVE -> Step 6 pumpReleases -> verifyLocalPrePublishIntegrity -> push
    const audit = store.latestDelegationByTaskAndLevel("PLUG-900", "release-audit")!;
    store.setStatus(audit.id, "done");
    const pumped = await pumpReleases(deps);
    assert.equal(pumped.published, 1, "release must publish after verifyLocalPrePublishIntegrity");

    const published = store.releasesByStatuses(["published"])[0]!;
    assert.equal(published.id, auditing.id);
    const remoteTip = execFileSync(
      "git",
      ["--git-dir", remote, "rev-parse", "refs/heads/main"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(remoteTip, published.head_sha, "bare-origin main must point to published head_sha");
    assert.equal(
      store.metaGet(remoteCheckReceiptMetaKey(published.id)),
      undefined,
      "release_remote_checks:<id> must be deleted on terminal published status",
    );

    // Watchdog cancellation path: abortActiveReleaseChecks aborts an in-flight remote check and calls cancelCheck
    const relWatchdog = insertAuditingRelease(store, repo, "PLUG-901", resultSha);
    const ac = new AbortController();
    const origRun = runtime.handlers["worker-pool.runCheck"];
    let runStartedResolve!: () => void;
    const runStarted = new Promise<void>((r) => {
      runStartedResolve = r;
    });
    let slowRunPromise: Promise<unknown> | null = null;
    const slowPool = new WorkerPoolHealth({
      hostClient: {
        call: async (method, input, options) => {
          if (method === "worker-pool.cancelCheck") remoteCancelCount += 1;
          if (method === "worker-pool.runCheck") {
            runStartedResolve();
            slowRunPromise = origRun(input as never, {
              ...hostCtx,
              signal: options.signal ?? new AbortController().signal,
            } as never);
            return (await slowRunPromise) as never;
          }
          return (await runtime.handlers[method](input as never, hostCtx as never)) as never;
        },
      },
      readAcceptedPoolRaw: () =>
        JSON.stringify({
          enabled: true,
          nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
        }),
      readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    });
    await slowPool.pingNode("worker-a");
    const cancelBefore = remoteCancelCount;
    const sandboxReadyForWatchdog = new Promise<void>((r) => {
      onWatchdogSandboxReady = r;
    });
    const inflight = runReleaseChecksWithPool({
      pool: slowPool,
      store,
      repo,
      settingsProjectId: "proj_a",
      checks: ["sleep 30"],
      checksMinutes: 5,
      releaseId: relWatchdog.id,
      taskKey: "PLUG-901",
      candidateSha: resultSha,
      runLocalChecks: async () => {
        throw new Error("cancelled check must not fall back locally");
      },
      formatCheckFailure,
      signal: ac.signal,
    });
    await runStarted;
    await sandboxReadyForWatchdog;
    ac.abort();
    await assert.rejects(() => inflight, /cancelled/);
    const pendingRun = slowRunPromise as Promise<unknown> | null;
    if (pendingRun) await pendingRun.catch(() => {});
    assert.ok(remoteCancelCount > cancelBefore, "abort must send worker-pool.cancelCheck");
    // Exercise abortActiveReleaseChecks no-op safety when map is empty
    abortActiveReleaseChecks(relWatchdog.id);
    abortActiveReleaseChecks();
  } finally {
    await runtime.dispose();
    db.close();
  }
});

test("PLUG-485 (T4) multi-command checks: cmd1 remote ok then cmd2 transport drop falls back locally with only cmd2; cmd2 exitCode 1 under live lease fails immediately without local retry", async () => {
  const root = makeTempDir("orch-t4-");
  const { repo, baseSha, candidateSha, treeDigest } = initGitTestRepo(root);
  const b1 = await computeExpectedCheckBinding(repo, candidateSha, "cmd1");
  const b2 = await computeExpectedCheckBinding(repo, candidateSha, "cmd2");

  const { db, store } = initTestStore();

  // Case 1: cmd1 passes remotely, cmd2 suffers transport failure -> local fallback receives ONLY ["cmd2"]
  let callIndex = 0;
  const poolDrop = new WorkerPoolHealth({
    hostClient: {
      call: async (method, input) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          callIndex += 1;
          const cmd = (input as { command: string }).command;
          if (cmd === "cmd1") {
            return {
              protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
              ok: true,
              verdict: {
                candidateSha,
                checkScriptSha256: b1.checkScriptSha256,
                lockfileSha256: b1.lockfileSha256,
                workerArch: process.arch,
                workerNodeVersion: process.version,
                sandboxBootId: "boot-rc:1",
                treeDigest,
                leaseAliveAtFinish: true,
                exitCode: 0,
                timedOut: false,
                stdout: "cmd1 ok",
                stderr: "",
                durationMs: 10,
              },
            } as never;
          }
          throw new Error("socket closed mid-cmd2");
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
        thresholds: { queueWaitTimeoutMs: 50 },
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await poolDrop.pingNode("worker-a");
  const rel1 = insertAuditingRelease(store, repo, "TASK-401", candidateSha);
  const localReceived: string[][] = [];
  const dropOut = await runReleaseChecksWithPool({
    pool: poolDrop,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["cmd1", "cmd2"],
    checksMinutes: 5,
    releaseId: rel1.id,
    taskKey: "TASK-401",
    candidateSha,
    baseSha,
    runLocalChecks: async (remaining) => {
      localReceived.push([...remaining]);
    },
    formatCheckFailure,
  });
  assert.equal(dropOut.executed, "local-fallback");
  assert.equal(callIndex, 2);
  assert.deepEqual(
    localReceived,
    [["cmd2"]],
    "local fallback must run ONLY the remaining failing command cmd2, never re-run cmd1",
  );
  assert.equal(poolDrop.getStatusSnapshot().nodes[0]?.state, "cooldown");

  // Case 2: cmd1 passes remotely, cmd2 fails with exitCode=1 under live lease -> immediate refusal, ZERO local retry
  const poolRed = new WorkerPoolHealth({
    hostClient: {
      call: async (method, input) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          const cmd = (input as { command: string }).command;
          const isCmd1 = cmd === "cmd1";
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              candidateSha,
              checkScriptSha256: isCmd1 ? b1.checkScriptSha256 : b2.checkScriptSha256,
              lockfileSha256: isCmd1 ? b1.lockfileSha256 : b2.lockfileSha256,
              workerArch: process.arch,
              workerNodeVersion: process.version,
              sandboxBootId: "boot-rc:1",
              treeDigest,
              leaseAliveAtFinish: true,
              exitCode: isCmd1 ? 0 : 1,
              timedOut: false,
              stdout: isCmd1 ? "cmd1 ok" : "",
              stderr: isCmd1 ? "" : "cmd2 assertion failed",
              durationMs: 12,
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await poolRed.pingNode("worker-a");
  const rel2 = insertAuditingRelease(store, repo, "TASK-402", candidateSha);
  let redLocalCalls = 0;
  await assert.rejects(
    () =>
      runReleaseChecksWithPool({
        pool: poolRed,
        store,
        repo,
        settingsProjectId: "proj_a",
        checks: ["cmd1", "cmd2"],
        checksMinutes: 5,
        releaseId: rel2.id,
        taskKey: "TASK-402",
        candidateSha,
        baseSha,
        runLocalChecks: async () => {
          redLocalCalls += 1;
        },
        formatCheckFailure,
      }),
    /cmd2 assertion failed/,
  );
  assert.equal(redLocalCalls, 0, "red test under live lease must NEVER trigger local fallback");
  assert.equal(poolRed.getStatusSnapshot().nodes[0]?.state, "healthy", "node must NOT enter cooldown on red test");
  db.close();
});

test("PLUG-485 (T5) server 60s lease expiry unblocks wedged runCheck ignoring AbortSignal via Promise.race, triggers cooldown, cancelCheck and local fallback, and disabled node cancels active run", async () => {
  const root = makeTempDir("orch-t5-");
  const { repo, baseSha, candidateSha } = initGitTestRepo(root);
  const { db, store } = initTestStore();

  // (a) Wedged runCheck completely ignores options.signal; leaseRenew fails -> Promise.race unblocks at serverLeaseExpireMs
  let cancelCalls = 0;
  let monoNow = 10_000;
  const wedgedPool = new WorkerPoolHealth({
    hostClient: {
      call: async (method) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.leaseRenew") {
          monoNow += 35_000; // simulate monotonic jump to >= 60s without ack
          throw new Error("tunnel silent");
        }
        if (method === "worker-pool.cancelCheck") {
          cancelCalls += 1;
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, cancelled: true } as never;
        }
        if (method === "worker-pool.runCheck") {
          // Deliberately NEVER resolves and NEVER listens to options.signal!
          return await new Promise<never>(() => {});
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
        thresholds: { queueWaitTimeoutMs: 50 },
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => monoNow,
  });

  await wedgedPool.pingNode("worker-a");
  const rel1 = insertAuditingRelease(store, repo, "TASK-501", candidateSha);
  let fallbackCount = 0;
  const startedAt = Date.now();
  const res = await runReleaseChecksWithPool({
    pool: wedgedPool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 5,
    releaseId: rel1.id,
    taskKey: "TASK-501",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      fallbackCount += 1;
    },
    formatCheckFailure,
    runnerOptions: {
      leaseRenewIntervalMs: 25,
      serverLeaseExpireMs: 60_000,
      monotonicNowMs: () => monoNow,
    },
  });
  assert.ok(Date.now() - startedAt < 2_000, "Promise.race must unblock wedged runCheck immediately on 60s lease expiry");
  assert.equal(res.executed, "local-fallback");
  assert.match(res.fallbackReason ?? "", /server-lease-expired/);
  assert.equal(fallbackCount, 1);
  assert.equal(cancelCalls, 1, "best-effort cancelCheck must be sent on server lease expiry");
  assert.equal(wedgedPool.getStatusSnapshot().nodes[0]?.state, "cooldown");

  // (b) Disabling the node via accepted config reload cancels active wedged runCheck via Promise.race + cancelCheck
  let poolEnabled = true;
  let disableCancelCalls = 0;
  let runEnteredResolve!: () => void;
  const runEntered = new Promise<void>((r) => {
    runEnteredResolve = r;
  });
  const disablePool = new WorkerPoolHealth({
    hostClient: {
      call: async (method) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.cancelCheck") {
          disableCancelCalls += 1;
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, cancelled: true } as never;
        }
        if (method === "worker-pool.runCheck") {
          runEnteredResolve();
          return await new Promise<never>(() => {});
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: poolEnabled,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await disablePool.pingNode("worker-a");
  const slot = disablePool.tryAcquireCheckSlot()!;
  const runner = new RemoteCheckRunner(disablePool, { leaseRenewIntervalMs: 5_000 });
  const runPromise = runner.runCommandOnSlot({
    slot,
    repoPath: repo,
    repoKey: sha256Hex("repo:t5-disable"),
    candidateSha,
    baseSha,
    command: "npm test",
    checksTimeoutMs: 30_000,
  });
  await runEntered;
  poolEnabled = false;
  disablePool.reloadConfig();
  const disabledOut = await runPromise;
  slot.release();
  assert.equal(disabledOut.kind, "node-failure");
  if (disabledOut.kind === "node-failure") {
    assert.equal(disabledOut.reason, "worker-node-disabled");
  }
  assert.equal(disableCancelCalls, 1, "disabling node must send best-effort cancelCheck");
  assert.equal(disablePool.getStatusSnapshot().nodes[0]?.state, "disabled");
  db.close();
});

test("PLUG-485 (T6) cancelCheck kills live bwrap process group and cleans ephemeralWorktree, abandoned transfers auto-cleanup, and buildSafePathEnv excludes user home paths", async (t) => {
  // (a) buildSafePathEnv never leaks user-home or root paths (built dynamically without literal home prefixes)
  const homeExec = ["", "h" + "ome", "alice", ".nvm", "versions", "node", "bin", "node"].join(sep);
  const usersExec = ["", "U" + "sers", "alice", ".nvm", "bin", "node"].join(sep);
  const rootExec = ["", "r" + "oot", ".local", "bin", "node"].join(sep);
  const optExec = ["", "opt", "custom-node", "bin", "node"].join(sep);
  const usrCustomExec = ["", "usr", "lib", "node-alt", "bin", "node"].join(sep);

  assert.equal(buildSafePathEnv(homeExec), "/usr/local/bin:/usr/bin:/bin");
  assert.equal(buildSafePathEnv(usersExec), "/usr/local/bin:/usr/bin:/bin");
  assert.equal(buildSafePathEnv(rootExec), "/usr/local/bin:/usr/bin:/bin");
  assert.equal(buildSafePathEnv(optExec), "/usr/local/bin:/usr/bin:/bin");
  assert.equal(
    buildSafePathEnv(usrCustomExec),
    "/usr/lib/node-alt/bin:/usr/local/bin:/usr/bin:/bin",
    "mounted /usr/* subdir is permitted",
  );

  // (b) Abandoned transfers cleanup: stale files cleaned on activation AND in-flight abandoned transfers swept after TTL
  const root = makeTempDir("orch-t6-");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  const transfersDir = join(resolveDefaultCacheRoot(dataDir), "transfers");
  mkdirSync(transfersDir, { recursive: true });
  const staleBundle = join(transfersDir, "old-crash.bundle");
  writeFileSync(staleBundle, "stale-bytes");

  let monoNow = 1_000;
  let onT6SandboxReady: (() => void) | null = null;
  let onT6Spawned: ((info: { leaseId: string; outerPid: number; worktreeDir: string }) => void) | null = null;
  const runtime = createWorkerHostRuntime({
    monotonicNowMs: () => monoNow,
    transferTtlMs: 300_000,
    transferSweepIntervalMs: 60_000,
    killGraceMs: 200,
    kernelBootId: "boot-t6",
    daemonInstanceId: "inst-t6",
    onCheckSpawned: (info) => {
      onT6Spawned?.(info);
    },
    onCheckSandboxReady: () => {
      const fn = onT6SandboxReady;
      onT6SandboxReady = null;
      fn?.();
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

  // First activation cleans pre-existing stale *.bundle files
  await runtime.handlers["worker-pool.ping"]({}, hostCtx as never);
  assert.equal(existsSync(staleBundle), false, "activation must remove pre-existing abandoned transfers/*.bundle");

  // Start a transfer without eof -> bundle file exists; advance mono clock > 5m -> sweep removes it
  const chunkRes = await runtime.handlers["worker-pool.bundleChunk"](
    {
      transferId: "tr-abandoned-1",
      repoKey: "a".repeat(64),
      candidateSha: "b".repeat(40),
      bundleRef: "HEAD",
      seq: 0,
      dataBase64: Buffer.from("partial-bundle-data").toString("base64"),
      eof: false,
    },
    hostCtx as never,
  );
  assert.equal(chunkRes.ok, true);
  const abandonedFile = join(transfersDir, "tr-abandoned-1.bundle");
  assert.equal(existsSync(abandonedFile), true);

  monoNow += 300_001;
  const swept = await runtime.sweepAbandonedTransfers();
  assert.equal(swept, 1);
  assert.equal(existsSync(abandonedFile), false, "abandoned transfer older than TTL must be deleted");

  if (!HAS_REAL_BWRAP) {
    await runtime.dispose();
    t.skip("bwrap unavailable; PATH and transfer cleanup assertions above passed");
    return;
  }

  // (c) Live cancelCheck kills bwrap process group and removes ephemeralWorktree
  const { repo, candidateSha } = initGitTestRepo(root);
  const repoKey = sha256Hex("repo:t6-cancel");
  const client: WorkerPoolHostClient = {
    call: async (method, input) =>
      (await runtime.handlers[method](input as never, hostCtx as never)) as never,
  };
  await streamGitBundle({
    repoPath: repo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });

  const leaseId = "lease-t6-cancel";
  const worktreeDir = resolveEphemeralWorktreeDir(tempDir, leaseId);
  const t6Command =
    "sh -c 'sleep 30 & echo $$:$! > /workspace/.started.tmp && mv /workspace/.started.tmp /workspace/.started && wait'";
  const binding = await computeExpectedCheckBinding(repo, candidateSha, t6Command);
  const sandboxReadyPromise = new Promise<void>((r) => {
    onT6SandboxReady = r;
  });
  const runPromise = runtime.handlers["worker-pool.runCheck"](
    {
      leaseId,
      repoKey,
      candidateSha,
      command: t6Command,
      checkScriptSha256: binding.checkScriptSha256,
      lockfileSha256: binding.lockfileSha256,
      checksTimeoutMs: 60_000,
    },
    hostCtx as never,
  );

  // Deterministically wait until bwrap sandbox is ready AND inner sh+sleep child wrote its marker
  await sandboxReadyPromise;
  await waitForFile(join(worktreeDir, ".started"));

  const t0 = Date.now();
  const cancelRes = await runtime.handlers["worker-pool.cancelCheck"]({ leaseId }, hostCtx as never);
  assert.equal(cancelRes.cancelled, true);

  const runOut = await runPromise;
  assert.ok(Date.now() - t0 < 3_000, "cancelCheck must terminate live bwrap process group promptly");
  assert.equal(runOut.ok, true);
  assert.equal(runOut.verdict?.leaseAliveAtFinish, false);
  assert.equal(existsSync(worktreeDir), false, "ephemeralWorktree must be cleaned up after cancelCheck");

  // (d) Regression: cancelCheck firing at 0ms right on bwrap spawn (startup race window before
  //     --info-fd / PR_SET_PDEATHSIG) must NOT orphan the inner --new-session PID namespace
  const startupRaceLeaseId = "lease-t6-startup-race";
  const startupRaceWorktree = resolveEphemeralWorktreeDir(tempDir, startupRaceLeaseId);
  const startupRaceCmd = "sh -c 'sleep 30 & wait'";
  const startupRaceBinding = await computeExpectedCheckBinding(repo, candidateSha, startupRaceCmd);
  let startupCancelPromise: Promise<{ cancelled: boolean }> | null = null;
  let startupCancelStartMs = 0;
  onT6Spawned = (info) => {
    if (info.leaseId !== startupRaceLeaseId) return;
    onT6Spawned = null;
    startupCancelStartMs = Date.now();
    startupCancelPromise = runtime.handlers["worker-pool.cancelCheck"](
      { leaseId: startupRaceLeaseId },
      hostCtx as never,
    );
  };
  const startupRaceRun = runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: startupRaceLeaseId,
      repoKey,
      candidateSha,
      command: startupRaceCmd,
      checkScriptSha256: startupRaceBinding.checkScriptSha256,
      lockfileSha256: startupRaceBinding.lockfileSha256,
      checksTimeoutMs: 60_000,
    },
    hostCtx as never,
  );
  const startupRaceOut = await startupRaceRun;
  const pendingStartupCancel = startupCancelPromise as Promise<{ cancelled: boolean }> | null;
  assert.ok(pendingStartupCancel, "onCheckSpawned must have triggered startup-race cancelCheck");
  const startupCancelRes = await pendingStartupCancel;
  assert.equal(startupCancelRes.cancelled, true);
  assert.ok(
    Date.now() - startupCancelStartMs < 3_000,
    "cancelCheck during bwrap startup must not leave orphaned --new-session child hanging",
  );
  assert.equal(startupRaceOut.ok, true);
  assert.equal(startupRaceOut.verdict?.leaseAliveAtFinish, false);
  assert.equal(existsSync(startupRaceWorktree), false, "ephemeralWorktree must be cleaned after startup-race cancel");

  // (e) Regression: cancelCheck arriving immediately after runCheck invocation (during probeBwrapFresh)
  const earlyLeaseId = "lease-t6-early-cancel";
  const earlyWorktree = resolveEphemeralWorktreeDir(tempDir, earlyLeaseId);
  const earlyRun = runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: earlyLeaseId,
      repoKey,
      candidateSha,
      command: startupRaceCmd,
      checkScriptSha256: startupRaceBinding.checkScriptSha256,
      lockfileSha256: startupRaceBinding.lockfileSha256,
      checksTimeoutMs: 60_000,
    },
    hostCtx as never,
  );
  const earlyCancelRes = await runtime.handlers["worker-pool.cancelCheck"](
    { leaseId: earlyLeaseId },
    hostCtx as never,
  );
  assert.equal(earlyCancelRes.cancelled, true, "early cancelCheck must find active lease before bwrap probe completes");
  const earlyOut = await earlyRun;
  assert.equal(earlyOut.ok, true);
  assert.equal(earlyOut.verdict?.leaseAliveAtFinish, false);
  assert.equal(existsSync(earlyWorktree), false, "ephemeralWorktree must be cleaned after early cancel");

  await runtime.dispose();
});

test("PLUG-485 (security) symlink escape in candidate commit (package.json, package-lock.json, check script, relDir) rejected fail-closed", async () => {
  const root = makeTempDir("orch-sec-symlink-");
  const hostOutsideDir = join(root, "outside-host");
  const hostOutsideFile = join(hostOutsideDir, "host-data.txt");
  mkdirSync(hostOutsideDir, { recursive: true });
  writeFileSync(hostOutsideFile, "HOST_SECRET_CONTENT\n");

  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  const runtime = createWorkerHostRuntime({
    probeBwrap: async () => true,
    checkExecutables: async () => true,
    kernelBootId: "boot-sym",
    daemonInstanceId: "inst-sym",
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

  const makeSymlinkRepo = (name: string, setup: (repoDir: string) => void) => {
    const r = join(root, name);
    mkdirSync(r, { recursive: true });
    gitSync(r, ["init", "-q", "-b", "main"]);
    gitSync(r, ["config", "user.email", "agent@bb.local"]);
    gitSync(r, ["config", "user.name", "BB Agent"]);
    setup(r);
    gitSync(r, ["add", "."]);
    gitSync(r, ["commit", "-q", "-m", `symlink case ${name}`]);
    return { repo: r, sha: gitSync(r, ["rev-parse", "HEAD"]) };
  };

  // (a) Symlinked package-lock.json -> rejected by both computeExpectedCheckBinding and worker host
  const caseLock = makeSymlinkRepo("sym-lock", (r) => {
    writeFileSync(join(r, "package.json"), JSON.stringify({ name: "s", version: "1.0.0" }));
    symlinkSync(hostOutsideFile, join(r, "package-lock.json"));
  });
  await assert.rejects(
    () => computeExpectedCheckBinding(caseLock.repo, caseLock.sha, "true"),
    /symlink/i,
  );
  const rkLock = sha256Hex("repo:sym-lock");
  await streamGitBundle({
    repoPath: caseLock.repo,
    repoKey: rkLock,
    hostId: "worker-a",
    hostClient: client,
    candidateSha: caseLock.sha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });
  const resLock = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-sym-lock",
      repoKey: rkLock,
      candidateSha: caseLock.sha,
      command: "true",
      checkScriptSha256: "a".repeat(64),
      lockfileSha256: "none",
      checksTimeoutMs: 10_000,
    },
    hostCtx as never,
  );
  assert.equal(resLock.ok, false);
  assert.equal(resLock.errorCode, "symlink-forbidden");

  // (b) Symlinked plugins/evil/package.json -> rejected by worker host prepareDepsCache
  const casePkg = makeSymlinkRepo("sym-pkg", (r) => {
    mkdirSync(join(r, "plugins", "evil"), { recursive: true });
    writeFileSync(
      join(r, "plugins", "evil", "package-lock.json"),
      JSON.stringify({ name: "evil", lockfileVersion: 3, packages: { "": { name: "evil" } } }),
    );
    symlinkSync(hostOutsideFile, join(r, "plugins", "evil", "package.json"));
  });
  const rkPkg = sha256Hex("repo:sym-pkg");
  await streamGitBundle({
    repoPath: casePkg.repo,
    repoKey: rkPkg,
    hostId: "worker-a",
    hostClient: client,
    candidateSha: casePkg.sha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });
  const resPkg = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-sym-pkg",
      repoKey: rkPkg,
      candidateSha: casePkg.sha,
      command: "true",
      checkScriptSha256: "a".repeat(64),
      lockfileSha256: "none",
      checksTimeoutMs: 10_000,
    },
    hostCtx as never,
  );
  assert.equal(resPkg.ok, false);
  assert.equal(resPkg.errorCode, "symlink-forbidden");

  // (c) Symlinked check script scripts/run.sh -> rejected by both server and worker
  const caseScript = makeSymlinkRepo("sym-script", (r) => {
    mkdirSync(join(r, "scripts"), { recursive: true });
    symlinkSync(hostOutsideFile, join(r, "scripts", "run.sh"));
  });
  await assert.rejects(
    () => computeExpectedCheckBinding(caseScript.repo, caseScript.sha, "sh scripts/run.sh"),
    /symlink/i,
  );
  const rkScript = sha256Hex("repo:sym-script");
  await streamGitBundle({
    repoPath: caseScript.repo,
    repoKey: rkScript,
    hostId: "worker-a",
    hostClient: client,
    candidateSha: caseScript.sha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });
  const resScript = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-sym-script",
      repoKey: rkScript,
      candidateSha: caseScript.sha,
      command: "sh scripts/run.sh",
      checkScriptSha256: "a".repeat(64),
      lockfileSha256: "none",
      checksTimeoutMs: 10_000,
    },
    hostCtx as never,
  );
  assert.equal(resScript.ok, false);
  assert.equal(resScript.errorCode, "symlink-forbidden");

  // (d) Symlinked directory plugins/evil -> hostOutsideDir + check script inside it: rejected, no node_modules created outside
  const caseDir = makeSymlinkRepo("sym-dir", (r) => {
    mkdirSync(join(r, "plugins"), { recursive: true });
    symlinkSync(hostOutsideDir, join(r, "plugins", "evil"));
  });
  await assert.rejects(
    () => computeExpectedCheckBinding(caseDir.repo, caseDir.sha, "sh plugins/evil/run.sh"),
    /symlink/i,
  );
  const rkDir = sha256Hex("repo:sym-dir");
  await streamGitBundle({
    repoPath: caseDir.repo,
    repoKey: rkDir,
    hostId: "worker-a",
    hostClient: client,
    candidateSha: caseDir.sha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });
  const resDir = await runtime.handlers["worker-pool.runCheck"](
    {
      leaseId: "lease-sym-dir",
      repoKey: rkDir,
      candidateSha: caseDir.sha,
      command: "sh plugins/evil/run.sh",
      checkScriptSha256: "a".repeat(64),
      lockfileSha256: "none",
      checksTimeoutMs: 10_000,
    },
    hostCtx as never,
  );
  assert.equal(resDir.ok, false);
  assert.equal(resDir.errorCode, "symlink-forbidden");
  assert.equal(existsSync(join(hostOutsideDir, "node_modules")), false);

  await runtime.dispose();
});

test("PLUG-485 (security) validateRegistryOnlyLockfile fails closed on v1 lockfile, missing packages, link:true, and non-registry URL without hasInstallScript", () => {
  // Lockfile v1 (no packages map) -> fail-closed
  assert.equal(
    validateRegistryOnlyLockfile(
      JSON.stringify({
        name: "legacy",
        lockfileVersion: 1,
        dependencies: { evil: { version: "1.0.0", resolved: "https://evil.example/evil.tgz" } },
      }),
    ).ok,
    false,
    "must reject lockfileVersion 1",
  );

  // Lockfile v3 missing packages map -> fail-closed
  assert.equal(
    validateRegistryOnlyLockfile(JSON.stringify({ name: "broken", lockfileVersion: 3 })).ok,
    false,
    "must reject missing packages",
  );

  // Lockfile v3 with link: true -> fail-closed
  assert.equal(
    validateRegistryOnlyLockfile(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/local-pkg": { link: true, resolved: "packages/local-pkg" },
        },
      }),
    ).ok,
    false,
    "must reject link: true",
  );

  // Lockfile v3 with non-registry URLs and NO hasInstallScript flag -> fail-closed!
  for (const badUrl of [
    "https://evil.example/pkg.tgz",
    "file:../evil",
    "git+https://github.com/org/repo.git",
    "http://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
    "https://registry.npmjs.org.evil.example/pkg.tgz",
  ]) {
    const res = validateRegistryOnlyLockfile(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/sneaky": {
            version: "1.0.0",
            resolved: badUrl,
            integrity: "sha512-EXAMPLE_HASH",
          },
        },
      }),
    );
    assert.equal(res.ok, false, `must reject non-registry URL ${badUrl} even without hasInstallScript`);
  }

  // Official registry URL without integrity (even without hasInstallScript) -> fail-closed
  assert.equal(
    validateRegistryOnlyLockfile(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/no-integrity": {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
          },
        },
      }),
    ).ok,
    false,
    "must reject missing integrity even without hasInstallScript",
  );

  // Valid v3 lockfile with all packages from official registry + integrity -> accepted
  assert.equal(
    validateRegistryOnlyLockfile(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { name: "app" },
          "node_modules/ok-pkg": {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/ok-pkg/-/ok-pkg-1.0.0.tgz",
            integrity: "sha512-EXAMPLE_HASH",
          },
        },
      }),
    ).ok,
    true,
  );
});

test("PLUG-485 (P9-depth) timedOut under live lease uses rel.checkTimeout without fallback, strict FIFO queue order, multi-node retry exhaustion, and bwrap spawn error cooldown", async () => {
  const root = makeTempDir("orch-p9-depth-");
  const { repo, baseSha, candidateSha, treeDigest } = initGitTestRepo(root);
  const binding = await computeExpectedCheckBinding(repo, candidateSha, "npm test");
  const { db, store } = initTestStore();

  // (a) timedOut: true under live verified lease -> fails with rel.checkTimeout, 0 local retries, node stays healthy
  const timeoutPool = new WorkerPoolHealth({
    hostClient: {
      call: async (method) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict: {
              candidateSha,
              checkScriptSha256: binding.checkScriptSha256,
              lockfileSha256: binding.lockfileSha256,
              workerArch: process.arch,
              workerNodeVersion: process.version,
              sandboxBootId: "boot-rc:1",
              treeDigest,
              leaseAliveAtFinish: true,
              exitCode: null,
              timedOut: true,
              stdout: "partial out",
              stderr: "timed out stderr",
              durationMs: 60_000,
            },
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await timeoutPool.pingNode("worker-a");
  const relTimeout = insertAuditingRelease(store, repo, "TASK-910", candidateSha);
  let localCallsOnTimeout = 0;
  await assert.rejects(
    () =>
      runReleaseChecksWithPool({
        pool: timeoutPool,
        store,
        repo,
        settingsProjectId: "proj_a",
        checks: ["npm test"],
        checksMinutes: 7,
        releaseId: relTimeout.id,
        taskKey: "TASK-910",
        candidateSha,
        baseSha,
        runLocalChecks: async () => {
          localCallsOnTimeout += 1;
        },
        formatCheckFailure,
      }),
    /7\s*(?:мин|min)|таймаут|timed out/i,
  );
  assert.equal(localCallsOnTimeout, 0, "timedOut under live lease must NOT retry locally");
  assert.equal(timeoutPool.getStatusSnapshot().nodes[0]?.state, "healthy");

  // (b) Strict FIFO ordering among 3 queued waiters
  const fifoSlot = timeoutPool.tryAcquireCheckSlot()!;
  const acquiredOrder: number[] = [];
  const w1 = timeoutPool.acquireCheckSlot({ timeoutMs: 5_000 }).then((s) => {
    acquiredOrder.push(1);
    return s;
  });
  const w2 = timeoutPool.acquireCheckSlot({ timeoutMs: 5_000 }).then((s) => {
    acquiredOrder.push(2);
    return s;
  });
  const w3 = timeoutPool.acquireCheckSlot({ timeoutMs: 5_000 }).then((s) => {
    acquiredOrder.push(3);
    return s;
  });
  assert.equal(timeoutPool.getStatusSnapshot().queueDepth, 3);

  fifoSlot.release();
  const s1 = (await w1)!;
  assert.ok(s1);
  s1.release();
  const s2 = (await w2)!;
  assert.ok(s2);
  s2.release();
  const s3 = (await w3)!;
  assert.ok(s3);
  s3.release();
  assert.deepEqual(acquiredOrder, [1, 2, 3], "waiters must acquire check slots in strict FIFO order");

  // (c) Multi-node retry exhaustion (remoteRetries >= 1): 3 healthy nodes -> fails on worker-a and worker-b,
  //     then immediately falls back locally without trying worker-c
  const triedHosts: string[] = [];
  const threeNodePool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, _input, opts) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.runCheck") {
          triedHosts.push(opts.hostId);
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "bwrap-spawn-failed",
            errorMessage: "spawn bwrap ENOENT",
          } as never;
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [
          { id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 },
          { id: "worker-b", hostId: "worker-b", maxCheckSlots: 1 },
          { id: "worker-c", hostId: "worker-c", maxCheckSlots: 1 },
        ],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
  });
  await threeNodePool.pingAll();
  const relExhaust = insertAuditingRelease(store, repo, "TASK-911", candidateSha);
  let exhaustLocalCalls = 0;
  const exhaustOut = await runReleaseChecksWithPool({
    pool: threeNodePool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 5,
    releaseId: relExhaust.id,
    taskKey: "TASK-911",
    candidateSha,
    baseSha,
    runLocalChecks: async () => {
      exhaustLocalCalls += 1;
    },
    formatCheckFailure,
  });
  assert.equal(exhaustOut.executed, "local-fallback");
  assert.equal(exhaustLocalCalls, 1);
  assert.equal(triedHosts.length, 2, "at most 1 remote retry (2 nodes total) before local fallback");
  const snap = threeNodePool.getStatusSnapshot();
  assert.equal(snap.nodes.find((n) => n.id === triedHosts[0])?.state, "cooldown");
  assert.equal(snap.nodes.find((n) => n.id === triedHosts[1])?.state, "cooldown");
  db.close();
});

test("PLUG-485 (abort) aborting signal during streamGitBundle cancels without putting healthy node in cooldown or local fallback", async () => {
  const root = makeTempDir("orch-abort-bundle-");
  const { repo, baseSha, candidateSha } = initGitTestRepo(root);
  const { db, store } = initTestStore();

  let bundleChunkEnteredResolve!: () => void;
  const bundleChunkEntered = new Promise<void>((r) => {
    bundleChunkEnteredResolve = r;
  });

  const pool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, _input, options) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [] } as never;
        }
        if (method === "worker-pool.bundleChunk") {
          bundleChunkEnteredResolve();
          return await new Promise((_, reject) => {
            if (options.signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        }
        if (method === "worker-pool.runCheck") {
          throw new Error("runCheck must not be invoked after abort during bundle");
        }
        return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, ok: true, receivedBytes: 0 } as never;
      },
    },
    readAcceptedPoolRaw: () =>
      JSON.stringify({
        enabled: true,
        nodes: [{ id: "worker-a", hostId: "worker-a", maxCheckSlots: 1 }],
      }),
    readAcceptedAllowRaw: () => JSON.stringify({ proj_a: true }),
    monotonicNowMs: () => 10_000,
  });

  await pool.pingNode("worker-a");
  assert.equal(pool.getStatusSnapshot().nodes[0]?.state, "healthy");

  const rel = insertAuditingRelease(store, repo, "TASK-920", candidateSha);
  const ac = new AbortController();
  let localFallbackCalls = 0;

  const runPromise = runReleaseChecksWithPool({
    pool,
    store,
    repo,
    settingsProjectId: "proj_a",
    checks: ["npm test"],
    checksMinutes: 5,
    releaseId: rel.id,
    taskKey: "TASK-920",
    candidateSha,
    baseSha,
    signal: ac.signal,
    runLocalChecks: async () => {
      localFallbackCalls += 1;
    },
    formatCheckFailure,
  });

  await bundleChunkEntered;
  ac.abort();

  await assert.rejects(() => runPromise, /release cancelled during remote checks/);
  assert.equal(localFallbackCalls, 0, "abort during bundle must not trigger local fallback");
  const nodeSnap = pool.getStatusSnapshot().nodes[0];
  assert.equal(nodeSnap?.state, "healthy", "abort during streamGitBundle must NOT move healthy node to cooldown");
  assert.equal(nodeSnap?.checkSlots.active, 0, "check slot must be released after abort during streamGitBundle");
  db.close();
});

test("PLUG-485 (signal-safety) PID-reuse, pid-namespace, forbidden PIDs, normal outer exit, and procfs parser guards", async () => {
  const makeStatLine = (opts: {
    pid: number;
    comm?: string;
    state?: string;
    ppid: number;
    pgid: number;
    startTime: string;
  }) => {
    const comm = opts.comm ?? "bwrap";
    const state = opts.state ?? "S";
    // Fields after ')': 0=state, 1=ppid, 2=pgid, 3..18=16 filler fields, 19=startTime
    const filler = Array.from({ length: 16 }, () => "0").join(" ");
    return `${opts.pid} (${comm}) ${state} ${opts.ppid} ${opts.pgid} ${filler} ${opts.startTime} 0\n`;
  };

  // (a) parseSandboxProcIdentity: comm with spaces/parens, NSpid, pidNsLink, zombie/dead fail-closed
  const parsedOk = parseSandboxProcIdentity(
    makeStatLine({ pid: 2002, comm: "my (weird) proc", state: "S", ppid: 2001, pgid: 2002, startTime: "63742278" }),
    "Name:\tbwrap\nNSpid:\t2002\t1\n",
    "pid:[4026533085]",
  );
  assert.deepEqual(parsedOk, {
    state: "S",
    ppid: 2001,
    pgid: 2002,
    startTime: "63742278",
    isPidNsInit: true,
    pidNs: "pid:[4026533085]",
  });

  // Zombie (Z) and dead (X) return null
  assert.equal(
    parseSandboxProcIdentity(
      makeStatLine({ pid: 2002, state: "Z", ppid: 2001, pgid: 2002, startTime: "63742278" }),
      "NSpid:\t2002\t1\n",
      "pid:[4026533085]",
    ),
    null,
  );
  assert.equal(
    parseSandboxProcIdentity(
      makeStatLine({ pid: 2002, state: "X", ppid: 2001, pgid: 2002, startTime: "63742278" }),
      "NSpid:\t2002\t1\n",
      "pid:[4026533085]",
    ),
    null,
  );
  // Host PID namespace (single NSpid) or non-init nested PID -> isPidNsInit: false
  assert.equal(
    parseSandboxProcIdentity(
      makeStatLine({ pid: 2002, ppid: 2001, pgid: 2002, startTime: "63742278" }),
      "NSpid:\t2002\n",
      "pid:[4026531836]",
    )?.isPidNsInit,
    false,
  );
  assert.equal(
    parseSandboxProcIdentity(
      makeStatLine({ pid: 2002, ppid: 2001, pgid: 2002, startTime: "63742278" }),
      "NSpid:\t2002\t42\n",
      "pid:[4026533085]",
    )?.isPidNsInit,
    false,
  );
  // Invalid pidNsLink fails closed to null
  assert.equal(
    parseSandboxProcIdentity(
      makeStatLine({ pid: 2002, ppid: 2001, pgid: 2002, startTime: "63742278" }),
      "NSpid:\t2002\t1\n",
      null,
    )?.pidNs,
    null,
  );
  // Real readSandboxProcIdentity on Linux returns non-null for current process (not pid-ns init) and null for PID <= 1
  assert.equal(readSandboxProcIdentity(0), null);
  assert.equal(readSandboxProcIdentity(1), null);
  assert.equal(readSandboxProcIdentity(-5), null);
  if (process.platform === "linux") {
    const selfId = readSandboxProcIdentity(process.pid);
    assert.ok(selfId !== null, "readSandboxProcIdentity(process.pid) should read live Linux procfs");
    assert.match(selfId.startTime, /^\d+$/);
    assert.match(selfId.pidNs ?? "", /^pid:\[\d+\]$/);
  }

  // (b) Forbidden pidVal in {0, 1, -1, selfPid, outerPid} and forbidden outerPid in {0, 1, -5, selfPid, null}
  const selfPid = 50000;
  const outerPid = 60000;
  const sandboxPid = 60001;
  const pidNsNum = 4026539999;
  const pidNsStr = `pid:[${pidNsNum}]`;

  assert.equal(isValidSignalTargetPid(0, selfPid), false);
  assert.equal(isValidSignalTargetPid(1, selfPid), false);
  assert.equal(isValidSignalTargetPid(-1, selfPid), false);
  assert.equal(isValidSignalTargetPid(selfPid, selfPid), false);
  assert.equal(isValidSignalTargetPid(outerPid, selfPid), true);

  for (const badOuter of [0, 1, -5, selfPid, null] as Array<number | null>) {
    const kills: Array<{ pid: number; sig: string }> = [];
    const guard = createSandboxProcessKiller({
      outerPid: badOuter,
      selfPid,
      readProcIdentity: () => ({
        state: "S",
        ppid: badOuter ?? 0,
        pgid: sandboxPid,
        startTime: "1000",
        isPidNsInit: true,
        pidNs: pidNsStr,
      }),
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    assert.equal(guard.getOuterPid(), null);
    assert.equal(guard.signalOuter("SIGTERM"), false);
    assert.equal(guard.signalOuter("SIGKILL"), false);
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      null,
    );
    assert.equal(guard.signalVerifiedSandbox("SIGKILL"), false);
    assert.equal(kills.length, 0, `bad outerPid=${String(badOuter)} must emit 0 signals`);
  }

  for (const badSandboxPid of [0, 1, -1, selfPid, outerPid]) {
    const kills: Array<{ pid: number; sig: string }> = [];
    const guard = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) => ({
        state: "S",
        ppid: pid === outerPid ? selfPid : outerPid,
        pgid: pid,
        startTime: pid === outerPid ? "1000" : "1005",
        isPidNsInit: true,
        pidNs: pidNsStr,
      }),
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": badSandboxPid, "pid-namespace": pidNsNum })),
      null,
      `forbidden pidVal=${badSandboxPid} must be rejected`,
    );
    assert.equal(guard.signalVerifiedSandbox("SIGKILL"), false);
    assert.equal(kills.length, 0, `forbidden pidVal=${badSandboxPid} must emit 0 signals`);
  }

  // Missing pid-namespace in --info-fd fails closed
  {
    const kills: Array<{ pid: number; sig: string }> = [];
    const guard = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) => ({
        state: "S",
        ppid: pid === outerPid ? selfPid : outerPid,
        pgid: pid,
        startTime: pid === outerPid ? "1000" : "1005",
        isPidNsInit: true,
        pidNs: pidNsStr,
      }),
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    assert.equal(guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid })), null);
    assert.equal(guard.signalVerifiedSandbox("SIGKILL"), false);
    assert.equal(kills.length, 0);
  }

  // (c) PID-reuse protection on re-read: startTime mismatch, isPidNsInit:false, wrong pid-namespace, ENOENT/null
  const reuseMutations: Array<{
    name: string;
    mutate: (cur: SandboxProcIdentity) => SandboxProcIdentity | null;
  }> = [
    { name: "startTime mismatch", mutate: (cur) => ({ ...cur, startTime: "9999999" }) },
    { name: "isPidNsInit false", mutate: (cur) => ({ ...cur, isPidNsInit: false }) },
    { name: "different pid-namespace", mutate: (cur) => ({ ...cur, pidNs: "pid:[4026530000]" }) },
    { name: "missing pidNs (readlink failed)", mutate: (cur) => ({ ...cur, pidNs: null }) },
    { name: "ENOENT / zombie (null)", mutate: () => null },
  ];

  for (const scenario of reuseMutations) {
    const kills: Array<{ pid: number; sig: string }> = [];
    let currentSandbox: SandboxProcIdentity | null = {
      state: "S",
      ppid: outerPid,
      pgid: sandboxPid,
      startTime: "1005",
      isPidNsInit: true,
      pidNs: pidNsStr,
    };
    const guard = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) => {
        if (pid === outerPid) {
          return {
            state: "S",
            ppid: selfPid,
            pgid: outerPid,
            startTime: "1000",
            isPidNsInit: false,
            pidNs: "pid:[4026531836]",
          };
        }
        if (pid === sandboxPid) return currentSandbox;
        return null;
      },
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      sandboxPid,
    );
    // Simulate PID reuse / exit before signalVerifiedSandbox
    currentSandbox = scenario.mutate(currentSandbox!);
    assert.equal(
      guard.signalVerifiedSandbox("SIGKILL"),
      false,
      `${scenario.name}: signalVerifiedSandbox must refuse to signal`,
    );
    assert.equal(guard.getSandboxPid(), null, `${scenario.name}: sandboxPid must be cleared`);
    assert.equal(kills.length, 0, `${scenario.name}: 0 signals must be sent`);
  }

  // (d) startTime < outerStartTime and wrong ppid while outerPid alive rejected at recordInfoJson
  {
    const guardEarlyStart = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) =>
        pid === outerPid
          ? { state: "S", ppid: selfPid, pgid: outerPid, startTime: "2000", isPidNsInit: false, pidNs: "pid:[1]" }
          : { state: "S", ppid: outerPid, pgid: sandboxPid, startTime: "1999", isPidNsInit: true, pidNs: pidNsStr },
    });
    assert.equal(
      guardEarlyStart.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      null,
      "sandbox startTime < outerStartTime must be rejected",
    );

    const guardWrongPpid = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) =>
        pid === outerPid
          ? { state: "S", ppid: selfPid, pgid: outerPid, startTime: "2000", isPidNsInit: false, pidNs: "pid:[1]" }
          : { state: "S", ppid: 77777, pgid: sandboxPid, startTime: "2005", isPidNsInit: true, pidNs: pidNsStr },
    });
    assert.equal(
      guardWrongPpid.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      null,
      "sandbox ppid !== outerPid while outerPid alive must be rejected",
    );
  }

  // (e) Pre-setsid pgid (pgid === outerPid !== sandboxPid) must NOT signal -sandboxPid; post-setsid signals both
  {
    const kills: Array<{ pid: number; sig: string }> = [];
    let pgid = outerPid;
    const guard = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) =>
        pid === outerPid
          ? { state: "S", ppid: selfPid, pgid: outerPid, startTime: "1000", isPidNsInit: false, pidNs: "pid:[1]" }
          : { state: "S", ppid: outerPid, pgid, startTime: "1005", isPidNsInit: true, pidNs: pidNsStr },
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      sandboxPid,
    );
    assert.equal(guard.signalVerifiedSandbox("SIGTERM"), true);
    assert.deepEqual(kills, [{ pid: sandboxPid, sig: "SIGTERM" }], "pre-setsid must not kill(-sandboxPid)");

    kills.length = 0;
    pgid = sandboxPid;
    assert.equal(guard.signalVerifiedSandbox("SIGKILL"), true);
    assert.deepEqual(kills, [
      { pid: -sandboxPid, sig: "SIGKILL" },
      { pid: sandboxPid, sig: "SIGKILL" },
    ]);
  }

  // (f) Normal exit of outerPid (code !== null, signal === null) blocks ALL subsequent sandbox & outer signals
  for (const exitCode of [0, 1]) {
    const kills: Array<{ pid: number; sig: string }> = [];
    const guard = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) =>
        pid === outerPid
          ? { state: "S", ppid: selfPid, pgid: outerPid, startTime: "1000", isPidNsInit: false, pidNs: "pid:[1]" }
          : { state: "S", ppid: outerPid, pgid: sandboxPid, startTime: "1005", isPidNsInit: true, pidNs: pidNsStr },
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      sandboxPid,
    );
    guard.markChildExit(exitCode, null);
    assert.equal(guard.isChildExited(), true);
    assert.equal(guard.isChildExitedNormally(), true);
    assert.equal(guard.getSandboxPid(), null);
    assert.equal(guard.signalOuter("SIGKILL"), false);
    assert.equal(guard.signalVerifiedSandbox("SIGKILL"), false);
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      null,
      "late recordInfoJson after normal outer exit must be ignored",
    );
    assert.equal(kills.length, 0, `normal exit code=${exitCode} must emit 0 signals`);
  }

  // (g) Signal death of outerPid (code === null, signal === "SIGTERM") STILL allows killing verified orphaned sandboxPid
  {
    const kills: Array<{ pid: number; sig: string }> = [];
    const guard = createSandboxProcessKiller({
      outerPid,
      selfPid,
      readProcIdentity: (pid) =>
        pid === outerPid
          ? { state: "S", ppid: selfPid, pgid: outerPid, startTime: "1000", isPidNsInit: false, pidNs: "pid:[1]" }
          : { state: "S", ppid: 1, pgid: sandboxPid, startTime: "1005", isPidNsInit: true, pidNs: pidNsStr },
      killProcess: (pid, sig) => kills.push({ pid, sig }),
    });
    guard.markChildExit(null, "SIGTERM");
    assert.equal(guard.isChildExited(), true);
    assert.equal(guard.isChildExitedNormally(), false);
    assert.equal(
      guard.recordInfoJson(JSON.stringify({ "child-pid": sandboxPid, "pid-namespace": pidNsNum })),
      sandboxPid,
      "reparented orphaned sandboxPid after outerPid signal death must still be accepted",
    );
    assert.equal(guard.signalOuter("SIGKILL"), false, "exited outerPid must not be signaled");
    assert.equal(guard.signalVerifiedSandbox("SIGKILL"), true, "verified live orphan sandbox must be killed");
    assert.deepEqual(kills, [
      { pid: -sandboxPid, sig: "SIGKILL" },
      { pid: sandboxPid, sig: "SIGKILL" },
    ]);
  }
});

test("PLUG-485 (signal-safety) runtime integration: PID-reuse blocks sandbox kill and mid-loop cancel skips remaining prepareDepsCache dirs", async (t) => {
  if (!HAS_REAL_BWRAP) {
    t.skip("bwrap unavailable");
    return;
  }
  const root = makeTempDir("orch-sig-int-");
  const dataDir = join(root, "worker-data");
  const tempDir = join(root, "worker-temp");
  const { repo, candidateSha } = initGitTestRepo(root);
  const repoKey = sha256Hex("repo:sig-int");

  // (a) Simulate PID reuse on a live bwrap run: killProcess must NOT be invoked for sandboxPid/-sandboxPid
  let capturedSandboxPid: number | null = null;
  let capturedOuterPid = 0;
  let simulateReuse = false;
  const recordedSignals: Array<{ pid: number; sig: string }> = [];
  let onReady: (() => void) | null = null;

  const runtime = createWorkerHostRuntime({
    killGraceMs: 150,
    kernelBootId: "boot-sig-int",
    daemonInstanceId: "inst-sig-int",
    readSandboxProcIdentity: (pid) => {
      const real = readSandboxProcIdentity(pid);
      if (simulateReuse && capturedSandboxPid !== null && pid === capturedSandboxPid && real) {
        return { ...real, startTime: String(BigInt(real.startTime) + 1n) };
      }
      return real;
    },
    killProcess: (pid, sig) => {
      recordedSignals.push({ pid, sig });
      process.kill(pid, sig);
    },
    onCheckSandboxReady: (info) => {
      capturedOuterPid = info.outerPid;
      capturedSandboxPid = info.sandboxPid;
      const fn = onReady;
      onReady = null;
      fn?.();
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
  await streamGitBundle({
    repoPath: repo,
    repoKey,
    hostId: "worker-a",
    hostClient: client,
    candidateSha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });

  const leaseId = "lease-sig-reuse";
  const cmd = "sh -c 'sleep 30 & echo ok > /workspace/.ready.tmp && mv /workspace/.ready.tmp /workspace/.ready && wait'";
  const binding = await computeExpectedCheckBinding(repo, candidateSha, cmd);
  const readyPromise = new Promise<void>((r) => {
    onReady = r;
  });
  const runPromise = runtime.handlers["worker-pool.runCheck"](
    {
      leaseId,
      repoKey,
      candidateSha,
      command: cmd,
      checkScriptSha256: binding.checkScriptSha256,
      lockfileSha256: binding.lockfileSha256,
      checksTimeoutMs: 60_000,
    },
    hostCtx as never,
  );
  await readyPromise;
  assert.ok(capturedSandboxPid !== null && capturedSandboxPid > 1, "live bwrap must report verified sandboxPid");
  assert.ok(capturedOuterPid > 1 && capturedOuterPid !== capturedSandboxPid);
  await waitForFile(join(resolveEphemeralWorktreeDir(tempDir, leaseId), ".ready"));

  // Flip on simulated PID reuse right before cancelCheck; outerPid kill triggers PR_SET_PDEATHSIG so process still exits cleanly
  simulateReuse = true;
  await runtime.handlers["worker-pool.cancelCheck"]({ leaseId }, hostCtx as never);
  const out = await runPromise;
  assert.equal(out.ok, true);
  assert.equal(out.verdict?.leaseAliveAtFinish, false);
  const sandboxSignals = recordedSignals.filter(
    (s) => s.pid === capturedSandboxPid || s.pid === -capturedSandboxPid!,
  );
  assert.equal(
    sandboxSignals.length,
    0,
    `PID-reuse simulation must block all signals to sandboxPid (${capturedSandboxPid}), got ${JSON.stringify(sandboxSignals)}`,
  );
  await runtime.dispose();

  // (b) Cancellation during first prepareDepsCache directory stops loop before second directory
  const multiRepo = join(root, "multi-repo");
  mkdirSync(join(multiRepo, "pkg-a"), { recursive: true });
  mkdirSync(join(multiRepo, "pkg-b"), { recursive: true });
  gitSync(multiRepo, ["init", "-q", "-b", "main"]);
  gitSync(multiRepo, ["config", "user.email", "agent@bb.local"]);
  gitSync(multiRepo, ["config", "user.name", "BB Agent"]);
  const lockA = JSON.stringify({
    name: "pkg-a",
    lockfileVersion: 3,
    packages: { "": { name: "pkg-a", version: "1.0.0" } },
  });
  const lockB = JSON.stringify({
    name: "pkg-b",
    lockfileVersion: 3,
    packages: { "": { name: "pkg-b", version: "1.0.0" } },
  });
  writeFileSync(join(multiRepo, "pkg-a", "package.json"), JSON.stringify({ name: "pkg-a", version: "1.0.0" }));
  writeFileSync(join(multiRepo, "pkg-a", "package-lock.json"), lockA);
  writeFileSync(join(multiRepo, "pkg-b", "package.json"), JSON.stringify({ name: "pkg-b", version: "1.0.0" }));
  writeFileSync(join(multiRepo, "pkg-b", "package-lock.json"), lockB);
  gitSync(multiRepo, ["add", "."]);
  gitSync(multiRepo, ["commit", "-q", "-m", "multi-deps"]);
  const multiSha = gitSync(multiRepo, ["rev-parse", "HEAD"]);
  const multiRepoKey = sha256Hex("repo:multi-deps-cancel");

  let installCalls = 0;
  const cancelLeaseId = "lease-deps-cancel";
  const multiRuntime = createWorkerHostRuntime({
    kernelBootId: "boot-deps",
    daemonInstanceId: "inst-deps",
    installDepsInSandbox: async ({ tmpBuildDir }) => {
      installCalls += 1;
      mkdirSync(join(tmpBuildDir, "node_modules"), { recursive: true });
      await multiRuntime.handlers["worker-pool.cancelCheck"]({ leaseId: cancelLeaseId }, hostCtx as never);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });
  const multiClient: WorkerPoolHostClient = {
    call: async (method, input) =>
      (await multiRuntime.handlers[method](input as never, hostCtx as never)) as never,
  };
  await streamGitBundle({
    repoPath: multiRepo,
    repoKey: multiRepoKey,
    hostId: "worker-a",
    hostClient: multiClient,
    candidateSha: multiSha,
    bundleMaxBytes: 10 * 1024 * 1024,
  });
  const multiBinding = await computeExpectedCheckBinding(multiRepo, multiSha, "true");
  const multiOut = await multiRuntime.handlers["worker-pool.runCheck"](
    {
      leaseId: cancelLeaseId,
      repoKey: multiRepoKey,
      candidateSha: multiSha,
      command: "true",
      checkScriptSha256: multiBinding.checkScriptSha256,
      lockfileSha256: multiBinding.lockfileSha256,
      checksTimeoutMs: 60_000,
    },
    hostCtx as never,
  );
  assert.equal(multiOut.ok, true);
  assert.equal(multiOut.verdict?.leaseAliveAtFinish, false);
  assert.equal(installCalls, 1, "cancelCheck during first deps dir must skip second deps dir");
  await multiRuntime.dispose();
});

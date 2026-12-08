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
import Database from "better-sqlite3";
import {
  buildCheckBwrapArgs,
  buildInstallBwrapArgs,
  createWorkerHostRuntime,
  resolveDefaultCacheRoot,
  resolveEphemeralWorktreeDir,
  selectDepsDirsForDiff,
  stripPackageJsonScripts,
  validateRegistryOnlyLockfile,
} from "../src/host.js";
import { formatCheckFailure } from "../src/release.js";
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
  // Wait deterministically until lease-expire is registered on worker
  let renewRes = await runtime.handlers["worker-pool.leaseRenew"](
    { leaseId: "lease-expire" },
    ctx as never,
  );
  for (let attempt = 0; attempt < 80 && !renewRes.alive; attempt++) {
    await new Promise((r) => setTimeout(r, 25));
    renewRes = await runtime.handlers["worker-pool.leaseRenew"](
      { leaseId: "lease-expire" },
      ctx as never,
    );
  }
  assert.equal(renewRes.alive, true, "lease-expire should be active on worker");
  // First renew at 10s monotonic -> still alive
  monoMs += LEASE_RENEW_INTERVAL_MS;
  renewRes = await runtime.handlers["worker-pool.leaseRenew"](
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
  const relLease = insertAuditingRelease(store, repo, "TASK-92", candidateSha);
  const leasePool = new WorkerPoolHealth({
    hostClient: {
      call: async (method, _input, options) => {
        if (method === "worker-pool.ping") return makeHealthyPing({ arch: process.arch }) as never;
        if (method === "worker-pool.cacheTips") {
          return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, tips: [candidateSha, baseSha] } as never;
        }
        if (method === "worker-pool.leaseRenew") {
          throw new Error("silent drop");
        }
        if (method === "worker-pool.runCheck") {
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
  await new Promise((r) => setTimeout(r, 40));
  leaseMono += 59_999; // still < 60s -> must NOT expire yet
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(leaseLocalFallback, 0, "must not expire before 60s monotonic");
  leaseMono += 1; // now >= 60_000 ms -> expires & falls back
  const leaseOut = await leasePromise;
  assert.equal(leaseOut.executed, "local-fallback");
  assert.equal(leaseLocalFallback, 1);
  assert.equal(leasePool.getStatusSnapshot().nodes[0]?.state, "cooldown");

  // (c) Managed FIFO queue: slot freeing mid-wait sends to worker; queue exhaustion falls back to PLUG-483;
  // AbortSignal exits queue immediately without waiting 60s
  const relQueueWin = insertAuditingRelease(store, repo, "TASK-93", candidateSha);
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
  });
  await queuePool.pingNode("worker-a");
  // Occupy the single slot so next check enters FIFO queue
  const busySlot = queuePool.tryAcquireCheckSlot()!;
  setTimeout(() => busySlot.release(), 40);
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
  setTimeout(() => ac.abort(), 15);
  const t0 = Date.now();
  const abortedSlot = await queuePool.acquireCheckSlot({
    timeoutMs: 60_000,
    signal: ac.signal,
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

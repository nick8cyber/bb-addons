/**
 * `bb.host` entry for bb-plugin-orchestrator (PLUG-485, §1.1, §2.2–§2.3, §3.1, §3.3–§3.4, ADR-0062).
 *
 * Runs inside the host-daemon worker process on external worker machines.
 * Responsibilities:
 * - Retains the worker via `context.experimental_retainWorker()` until `dispose()`
 *   (prevents 5-min idle exit and false `daemonInstanceId` rotation).
 * - Reports health (`sandbox_boot_id`, `runtimeAlive`, `bwrapAvailable`, RAM,
 *   `min(guestFreeDiskMb, hostBackingFreeDiskMb)`).
 * - Maintains bare Git cache (`refs/bb-cache/*`, `gc.auto=0`, `transfer.fsckObjects=true`)
 *   under persistent `<experimental_paths.dataDir>/worker-pool`.
 * - Receives 256 KiB streaming bundle chunks with SHA-256 and quota verification.
 * - Materializes ephemeral worktrees under `<experimental_paths.tempDir>/worktrees/<leaseId>`
 *   via `git clone --shared --no-checkout`, `refs/remotes/origin/<targetBranch>`,
 *   and `/git-cache-objects` alternates rewrite.
 * - Builds shared read-only `node_modules` cache under `flock` strictly inside
 *   an isolated install `bwrap` sandbox (`npm ci --include=dev`, candidate `scripts` stripped).
 * - Executes check commands strictly inside `bwrap --unshare-net` (fail-closed if unavailable)
 *   with monotonic lease watchdog (`30 s` kill) and `2 MiB` UTF-8 stream cap.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as net from "node:net";
import { freemem, hostname as osHostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
  experimental_defineHostEntry,
  experimental_killProcessesWithCwdUnder,
  type ExperimentalHostRpcContext,
  type ExperimentalHostWorkerLease,
} from "@get-bb/plugin-sdk/host";
import {
  BACKING_DISK_STATUS_MAX_AGE_MS,
  BUNDLE_CHUNK_BYTES,
  DEFAULT_BUNDLE_MAX_BYTES,
  QUARANTINE_TASK_KEY_RE,
  REMOTE_CHECK_STREAM_CAP_BYTES,
  REMOTE_DIRTY_FILES_CAP,
  SHA40_RE,
  SHA64_RE,
  WORKER_LEASE_KILL_MS,
  WORKER_POOL_PROTOCOL_VERSION,
  computeCheckScriptDigest,
  computeLockfileBundleDigest,
  extractLocalCheckScriptPath,
  formatDelegationLeaseId,
  isSafeBranchName,
  isSafeIdentifier,
  isValidAbsoluteSafePath,
  sha256Hex,
  truncateUtf8Tail,
  workerPoolHostContract,
  type DepsInstallScriptsPolicy,
  type RemoteCheckVerdict,
  type WorkerHeartbeatResponse,
} from "./worker-pool-contract.js";
import { sanitizeStderr } from "./zero-leak-dlp.js";

export { isSafeBranchName };

const BWRAP_PROBE_CACHE_MS = 30_000;
const MAX_CACHE_TIPS = 32;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_TRANSFER_TTL_MS = 5 * 60_000;
const DEFAULT_TRANSFER_SWEEP_INTERVAL_MS = 60_000;
const SAFE_REF_RE = /^(?:HEAD|refs\/bb-bundle\/[A-Za-z0-9._/-]{1,180})$/;
const ALLOWED_EXTRA_ENV_KEYS = new Set([
  "BB_CHECK_LOCK_TIMEOUT_SEC",
  "BB_CHECK_NO_LOCK",
  "NODE_OPTIONS",
  "FORCE_COLOR",
]);

function assertPathInsideDir(
  parentDir: string,
  candidatePath: string,
  label: string,
): string {
  const resolvedParent = resolve(parentDir);
  const resolvedCandidate = resolve(candidatePath);
  if (
    !resolvedCandidate.startsWith(`${resolvedParent}${sep}`) ||
    resolvedCandidate === resolvedParent
  ) {
    throw new Error(`${label} escapes allowed root directory`);
  }
  return resolvedCandidate;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface BackingDiskReading {
  hostBackingFreeDiskMb: number | null;
  effectiveFreeDiskMb: number;
  error: "host-backing-disk-stale" | "host-backing-disk-unreadable" | null;
}

export interface SandboxProcIdentity {
  state: string;
  ppid: number;
  pgid: number;
  startTime: string;
  isPidNsInit: boolean;
  pidNs: string | null;
}

export function isValidSignalTargetPid(
  pid: unknown,
  selfPid: number = process.pid,
): pid is number {
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 1 &&
    pid !== selfPid
  );
}

export function parseSandboxProcIdentity(
  statRaw: string,
  statusRaw: string,
  pidNsLink: string | null,
): SandboxProcIdentity | null {
  const rparen = statRaw.lastIndexOf(")");
  if (rparen < 0) return null;
  const fields = statRaw.slice(rparen + 1).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const state = fields[0] ?? "";
  if (!state || state === "Z" || state === "X" || state === "x") return null;
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const startTime = fields[19] ?? "";
  if (
    !Number.isSafeInteger(ppid) ||
    !Number.isSafeInteger(pgid) ||
    !/^\d+$/.test(startTime)
  ) {
    return null;
  }
  let isPidNsInit = false;
  const nsMatch = /^NSpid:\s+(.+)$/m.exec(statusRaw);
  if (nsMatch && nsMatch[1]) {
    const tokens = nsMatch[1].trim().split(/\s+/);
    const nsPids = tokens.map((s) => (/^\d+$/.test(s) ? Number(s) : NaN));
    if (nsPids.every((n) => Number.isSafeInteger(n) && n > 0)) {
      isPidNsInit = nsPids.length >= 2 && nsPids[nsPids.length - 1] === 1;
    }
  }
  const pidNs =
    typeof pidNsLink === "string" && /^pid:\[\d+\]$/.test(pidNsLink.trim())
      ? pidNsLink.trim()
      : null;
  return {
    state,
    ppid,
    pgid,
    startTime,
    isPidNsInit,
    pidNs,
  };
}

export function readSandboxProcIdentity(pid: number): SandboxProcIdentity | null {
  if (process.platform !== "linux") return null;
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  let statRaw: string;
  let statusRaw: string;
  try {
    statRaw = readFileSync(`/proc/${pid}/stat`, "utf8");
    statusRaw = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return null;
  }
  let pidNsLink: string | null = null;
  try {
    pidNsLink = readlinkSync(`/proc/${pid}/ns/pid`);
  } catch {
    pidNsLink = null;
  }
  return parseSandboxProcIdentity(statRaw, statusRaw, pidNsLink);
}

export interface SandboxSignalGuardOptions {
  outerPid: number | null;
  selfPid?: number;
  readProcIdentity?: (pid: number) => SandboxProcIdentity | null;
  killProcess?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
}

export function createSandboxProcessKiller(opts: SandboxSignalGuardOptions) {
  const selfPid = opts.selfPid ?? process.pid;
  const readProcId = opts.readProcIdentity ?? readSandboxProcIdentity;
  const killProc =
    opts.killProcess ??
    ((pid: number, sig: "SIGTERM" | "SIGKILL") => {
      process.kill(pid, sig);
    });
  const validOuterPid = isValidSignalTargetPid(opts.outerPid, selfPid)
    ? opts.outerPid
    : null;
  const outerIdentity =
    validOuterPid !== null ? readProcId(validOuterPid) : null;
  const outerStartTime =
    outerIdentity && /^\d+$/.test(outerIdentity.startTime)
      ? outerIdentity.startTime
      : null;

  let sandboxPid: number | null = null;
  let sandboxStartTime: string | null = null;
  let sandboxPidNs: string | null = null;
  let childExited = false;
  let childExitedNormally = false;

  const clearSandbox = () => {
    sandboxPid = null;
    sandboxStartTime = null;
    sandboxPidNs = null;
  };

  const recordInfoJson = (rawJson: string): number | null => {
    if (childExitedNormally || validOuterPid === null) {
      clearSandbox();
      return null;
    }
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(rawJson);
      if (!value || typeof value !== "object") return null;
      parsed = value as Record<string, unknown>;
    } catch {
      return null;
    }
    const pidVal = parsed["child-pid"];
    if (
      !isValidSignalTargetPid(pidVal, selfPid) ||
      pidVal === validOuterPid ||
      pidVal === opts.outerPid
    ) {
      return null;
    }
    const pidNsVal = parsed["pid-namespace"];
    let expectedPidNs: string | null = null;
    if (
      typeof pidNsVal === "number" &&
      Number.isSafeInteger(pidNsVal) &&
      pidNsVal > 0
    ) {
      expectedPidNs = `pid:[${pidNsVal}]`;
    } else if (typeof pidNsVal === "string" && /^[1-9]\d*$/.test(pidNsVal)) {
      expectedPidNs = `pid:[${pidNsVal}]`;
    }
    if (expectedPidNs === null) {
      return null;
    }
    const id = readProcId(pidVal);
    if (
      !id ||
      !id.isPidNsInit ||
      !/^\d+$/.test(id.startTime) ||
      !id.pidNs ||
      id.pidNs !== expectedPidNs
    ) {
      return null;
    }
    if (
      outerStartTime !== null &&
      BigInt(id.startTime) < BigInt(outerStartTime)
    ) {
      return null;
    }
    if (id.ppid !== validOuterPid && !childExited) {
      const outerCur = readProcId(validOuterPid);
      const outerStillAlive =
        outerCur !== null &&
        (outerStartTime === null || outerCur.startTime === outerStartTime);
      if (outerStillAlive) {
        return null;
      }
    }
    sandboxPid = pidVal;
    sandboxStartTime = id.startTime;
    sandboxPidNs = expectedPidNs;
    return sandboxPid;
  };

  const markChildExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    childExited = true;
    if (code !== null && signal === null) {
      childExitedNormally = true;
      clearSandbox();
    }
  };

  const signalOuter = (sig: "SIGTERM" | "SIGKILL"): boolean => {
    if (
      childExited ||
      validOuterPid === null ||
      !isValidSignalTargetPid(validOuterPid, selfPid)
    ) {
      return false;
    }
    try {
      killProc(-validOuterPid, sig);
    } catch {}
    try {
      killProc(validOuterPid, sig);
    } catch {}
    return true;
  };

  const signalVerifiedSandbox = (sig: "SIGTERM" | "SIGKILL"): boolean => {
    if (
      childExitedNormally ||
      sandboxPid === null ||
      sandboxStartTime === null ||
      sandboxPidNs === null
    ) {
      return false;
    }
    const targetPid = sandboxPid;
    if (
      !isValidSignalTargetPid(targetPid, selfPid) ||
      (validOuterPid !== null && targetPid === validOuterPid)
    ) {
      clearSandbox();
      return false;
    }
    const cur = readProcId(targetPid);
    if (
      !cur ||
      !cur.isPidNsInit ||
      cur.startTime !== sandboxStartTime ||
      !cur.pidNs ||
      cur.pidNs !== sandboxPidNs
    ) {
      clearSandbox();
      return false;
    }
    if (cur.pgid === targetPid) {
      try {
        killProc(-targetPid, sig);
      } catch {}
    }
    try {
      killProc(targetPid, sig);
    } catch {}
    return true;
  };

  return {
    getOuterPid: () => validOuterPid,
    getOuterStartTime: () => outerStartTime,
    getSandboxPid: () => sandboxPid,
    isChildExited: () => childExited,
    isChildExitedNormally: () => childExitedNormally,
    recordInfoJson,
    markChildExit,
    signalOuter,
    signalVerifiedSandbox,
  };
}

export interface HostRuntimeOptions {
  monotonicNowMs?: () => number;
  wallNowMs?: () => number;
  workerLeaseKillMs?: number;
  leaseCheckIntervalMs?: number;
  killGraceMs?: number;
  transferTtlMs?: number;
  transferSweepIntervalMs?: number;
  daemonInstanceId?: string;
  kernelBootId?: string;
  probeBwrap?: () => Promise<boolean>;
  probeSandboxDetailed?: (args: {
    includeLoopbackCheck: boolean;
  }) => Promise<{
    available: boolean;
    code?: "sandbox-unavailable";
    reason?: string;
    stderr: string;
    loopbackIsolated: boolean;
  }>;
  readMemAvailableMb?: () => Promise<number>;
  readGuestDiskMb?: (dir: string) => Promise<number>;
  checkExecutables?: () => Promise<boolean>;
  installDepsInSandbox?: (args: {
    tmpBuildDir: string;
    npmCacheDir: string;
    policy: DepsInstallScriptsPolicy;
  }) => Promise<ExecResult>;
  /** Optional lifecycle hooks for deterministic test synchronization (unused in production). */
  onCheckSpawned?: (info: {
    leaseId: string;
    outerPid: number;
    worktreeDir: string;
  }) => void;
  onCheckSandboxReady?: (info: {
    leaseId: string;
    outerPid: number;
    sandboxPid: number | null;
    worktreeDir: string;
  }) => void;
  onLeaseWatchdogTick?: () => void;
  readSandboxProcIdentity?: (pid: number) => SandboxProcIdentity | null;
  killProcess?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  /** §7.2 п.4 (PLUG-487): injectable cwd process killer (defaults to SDK `experimental_killProcessesWithCwdUnder`). */
  killProcessesWithCwdUnder?: (args: {
    directories: readonly string[];
    graceMs?: number;
  }) => Promise<Array<{ pid: number; cwd: string }>>;
  /** §7.2 п.3 (PLUG-487): injectable async process lister under `<workspacePath>`. */
  listProcessesWithCwdUnder?: (
    directories: readonly string[],
  ) => Promise<Array<{ pid: number; cwd: string }>>;
  /** §7.2 п.4 (PLUG-487): observer hook invoked after local delegation fencing completes. */
  onDelegationLeaseFenced?: (info: {
    delegationId: number;
    epoch: number;
    leaseId: string;
    reason: string;
    workspacePath: string;
    killedPids: number[];
  }) => void;
}

function defaultMonotonicNowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export function resolveDefaultCacheRoot(dataDir: string): string {
  return join(dataDir, "worker-pool");
}

export function resolveEphemeralWorktreeDir(
  tempDir: string,
  leaseId: string,
): string {
  if (!isSafeIdentifier(leaseId)) {
    throw new Error(`Invalid leaseId: ${String(leaseId)}`);
  }
  const worktreesRoot = resolve(tempDir, "worktrees");
  return assertPathInsideDir(
    worktreesRoot,
    join(worktreesRoot, leaseId),
    "ephemeralWorktree",
  );
}

/**
 * Resolve persistent delegation workspace directory strictly inside `<cacheRoot>/delegations`
 * (backed by `experimental_paths.dataDir`, NEVER `tempDir` — §6.1 п.4, ADR-0070).
 */
export function resolveDelegationWorkspaceDir(
  cacheRoot: string,
  delegationId: number,
  epoch: number,
): string {
  if (!Number.isInteger(delegationId) || delegationId < 1) {
    throw new Error(`Invalid delegationId: ${String(delegationId)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid epoch: ${String(epoch)}`);
  }
  const delegationsRoot = resolve(cacheRoot, "delegations");
  return assertPathInsideDir(
    delegationsRoot,
    join(delegationsRoot, `${delegationId}-a${epoch}`),
    "delegationWorkspace",
  );
}

/**
 * Resolve persistent fence marker path strictly OUTSIDE `<workspacePath>`
 * (`<cacheRoot>/delegations/.fenced-<delegationId>-a<epoch>.json`, §7.2 п.4).
 */
export function resolveDelegationFenceMarkerPath(
  cacheRoot: string,
  delegationId: number,
  epoch: number,
): string {
  if (!Number.isInteger(delegationId) || delegationId < 1) {
    throw new Error(`Invalid delegationId: ${String(delegationId)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid epoch: ${String(epoch)}`);
  }
  const delegationsRoot = resolve(cacheRoot, "delegations");
  return assertPathInsideDir(
    delegationsRoot,
    join(delegationsRoot, `.fenced-${delegationId}-a${epoch}.json`),
    "delegationFenceMarker",
  );
}

/**
 * Async (no sync FS per §24.1) lookup of live processes whose cwd is at or
 * under any of `directories` via `/proc/<pid>/cwd` on Linux (§7.2 п.3).
 */
export async function defaultListProcessesWithCwdUnder(
  directories: readonly string[],
): Promise<Array<{ pid: number; cwd: string }>> {
  if (process.platform !== "linux" || directories.length === 0) return [];
  const targets = directories
    .map((d) => resolve(d))
    .filter((d) => d.length > 1);
  if (targets.length === 0) return [];
  let entries: string[];
  try {
    entries = await fsp.readdir("/proc");
  } catch {
    return [];
  }
  const selfPid = process.pid;
  const pids: number[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== selfPid) {
      pids.push(pid);
    }
  }
  const found: Array<{ pid: number; cwd: string }> = [];
  const BATCH = 64;
  for (let i = 0; i < pids.length; i += BATCH) {
    const slice = pids.slice(i, i + BATCH);
    await Promise.all(
      slice.map(async (pid) => {
        try {
          const cwd = resolve(await fsp.readlink(`/proc/${pid}/cwd`));
          if (
            targets.some(
              (dir) => cwd === dir || cwd.startsWith(`${dir}${sep}`),
            )
          ) {
            found.push({ pid, cwd });
          }
        } catch {
          // Process exited or inaccessible — ignore
        }
      }),
    );
  }
  return found;
}

/**
 * Build canonical `bwrap --unshare-all` probe arguments for `worker-pool.probeSandbox` (§5.2 п.3).
 */
export function buildRemoteSandboxProbeBwrapArgs(opts: {
  hasLib64?: boolean;
  hasEtcAlternatives?: boolean;
  extraNodeDir?: string | null;
  command: readonly string[];
}): string[] {
  const hasLib64 = opts.hasLib64 ?? existsSync("/lib64");
  const hasEtcAlternatives =
    opts.hasEtcAlternatives ?? existsSync("/etc/alternatives");
  const args: string[] = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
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
  if (hasLib64) {
    args.push("--ro-bind", "/lib64", "/lib64");
  }
  if (hasEtcAlternatives) {
    args.push("--ro-bind", "/etc/alternatives", "/etc/alternatives");
  }
  let pathEnv = buildSafePathEnv();
  if (opts.extraNodeDir) {
    args.push("--ro-bind", opts.extraNodeDir, "/bb-node");
    pathEnv = `/bb-node:${pathEnv}`;
  }
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--setenv",
    "PATH",
    pathEnv,
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--",
    ...opts.command,
  );
  return args;
}

/**
 * Canonical `bwrap --unshare-all` + host loopback `127.0.0.1:0` isolation probe (§5.2 п.3).
 */
export async function defaultProbeSandboxDetailed(args: {
  includeLoopbackCheck: boolean;
}): Promise<{
  available: boolean;
  code?: "sandbox-unavailable";
  reason?: string;
  stderr: string;
  loopbackIsolated: boolean;
}> {
  if (!args.includeLoopbackCheck) {
    const bwrapArgs = buildRemoteSandboxProbeBwrapArgs({ command: ["true"] });
    const res = await runCommandAsync("bwrap", bwrapArgs, { timeoutMs: 5_000 });
    if (res.exitCode === 0 && !res.timedOut) {
      return { available: true, stderr: "", loopbackIsolated: false };
    }
    return {
      available: false,
      code: "sandbox-unavailable",
      reason: res.timedOut
        ? "preflight probe timed out"
        : `bwrap preflight failed (exit ${res.exitCode ?? "unknown"})`,
      stderr: sanitizeStderr(res.stderr),
      loopbackIsolated: false,
    };
  }

  let accepted = 0;
  const server = net.createServer((sock) => {
    accepted += 1;
    sock.destroy();
  });

  let port: number;
  try {
    port = await new Promise<number>((resolvePort, rejectPort) => {
      server.once("error", rejectPort);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string" || !addr.port) {
          rejectPort(new Error("failed to bind ephemeral 127.0.0.1 listener"));
          return;
        }
        resolvePort(addr.port);
      });
    });
  } catch (err) {
    try {
      server.close();
    } catch {}
    return {
      available: false,
      code: "sandbox-unavailable",
      reason: "loopback-listener-failed",
      stderr: sanitizeStderr((err as Error).message),
      loopbackIsolated: false,
    };
  }

  try {
    const execDir = resolve(dirname(process.execPath));
    const inSystem = execDir.startsWith("/usr/") || execDir.startsWith("/bin/");
    const nodeBin = inSystem ? process.execPath : "/bb-node/node";
    const probeScript = [
      `const net = require("node:net");`,
      `const s = net.createConnection({ host: "127.0.0.1", port: ${port} });`,
      `const t = setTimeout(() => { s.destroy(); process.exit(0); }, 2000);`,
      `s.once("connect", () => { clearTimeout(t); s.destroy(); process.exit(42); });`,
      `s.once("error", (err) => {`,
      `  clearTimeout(t);`,
      `  const c = err && err.code;`,
      `  if (c === "ENETUNREACH" || c === "ECONNREFUSED" || c === "EPERM" || c === "EACCES" || c === "EHOSTUNREACH" || c === "ETIMEDOUT") process.exit(0);`,
      `  process.stderr.write(String(c || err));`,
      `  process.exit(2);`,
      `});`,
    ].join("\n");
    const bwrapArgs = buildRemoteSandboxProbeBwrapArgs({
      extraNodeDir: inSystem ? null : execDir,
      command: [nodeBin, "-e", probeScript],
    });
    const res = await runCommandAsync("bwrap", bwrapArgs, { timeoutMs: 5_000 });

    if (accepted > 0 || res.exitCode === 42) {
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: "loopback-isolation-failed",
        stderr: sanitizeStderr(res.stderr),
        loopbackIsolated: false,
      };
    }
    if (res.exitCode === 0 && !res.timedOut) {
      return {
        available: true,
        stderr: "",
        loopbackIsolated: true,
      };
    }
    const rawErr = res.stderr || "";
    const reason = res.timedOut
      ? "preflight probe timed out"
      : /setting up uid map|creating new namespace failed|Permission denied/i.test(rawErr)
        ? "unprivileged userns restricted"
        : /RTM_NEWADDR|loopback/i.test(rawErr)
          ? "network namespace restricted"
          : `bwrap preflight failed (exit ${res.exitCode ?? "unknown"})`;
    return {
      available: false,
      code: "sandbox-unavailable",
      reason,
      stderr: sanitizeStderr(rawErr),
      loopbackIsolated: false,
    };
  } finally {
    await new Promise<void>((resolveClose) => {
      try {
        server.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }
}

export async function readKernelBootId(): Promise<string> {
  try {
    const raw = (
      await fsp.readFile("/proc/sys/kernel/random/boot_id", "utf8")
    ).trim();
    if (raw) return raw;
  } catch {}
  return `host-${osHostname() || process.platform}`;
}

export async function readMemAvailableMb(): Promise<number> {
  if (process.platform === "linux") {
    try {
      const meminfo = await fsp.readFile("/proc/meminfo", "utf8");
      const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (m) return Math.floor(Number(m[1]) / 1024);
    } catch {}
  }
  return Math.floor(freemem() / 1_048_576);
}

export async function readGuestFreeDiskMb(dir: string): Promise<number> {
  await fsp.mkdir(dir, { recursive: true });
  const stat = await fsp.statfs(dir);
  const bytes = BigInt(stat.bavail) * BigInt(stat.bsize);
  return Number(bytes / 1_048_576n);
}

/**
 * Read optional host backing disk status file (§2.2).
 * Supports JSON `{ freeMb, updatedAtMs }` or single-line non-negative integer
 * (freshness from `stat.mtimeMs`). Missing/unreadable/invalid/stale (> 120s)
 * fails closed with `0`.
 */
export async function readBackingDiskStatus(
  statusPath: string | undefined,
  guestFreeDiskMb: number,
  nowEpochMs: number = Date.now(),
): Promise<BackingDiskReading> {
  if (!statusPath) {
    return {
      hostBackingFreeDiskMb: null,
      effectiveFreeDiskMb: guestFreeDiskMb,
      error: null,
    };
  }
  if (!isValidAbsoluteSafePath(statusPath)) {
    return {
      hostBackingFreeDiskMb: 0,
      effectiveFreeDiskMb: 0,
      error: "host-backing-disk-unreadable",
    };
  }
  let raw: string;
  let mtimeMs: number;
  try {
    const [content, st] = await Promise.all([
      fsp.readFile(statusPath, "utf8"),
      fsp.stat(statusPath),
    ]);
    raw = content.trim();
    mtimeMs = st.mtimeMs;
  } catch {
    return {
      hostBackingFreeDiskMb: 0,
      effectiveFreeDiskMb: 0,
      error: "host-backing-disk-unreadable",
    };
  }
  if (!raw) {
    return {
      hostBackingFreeDiskMb: 0,
      effectiveFreeDiskMb: 0,
      error: "host-backing-disk-unreadable",
    };
  }

  let freeMb: number | null = null;
  let updatedAtMs: number | null = null;

  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof parsed.freeMb === "number" &&
        Number.isFinite(parsed.freeMb) &&
        parsed.freeMb >= 0 &&
        typeof parsed.updatedAtMs === "number" &&
        Number.isFinite(parsed.updatedAtMs) &&
        parsed.updatedAtMs > 0
      ) {
        freeMb = Math.floor(parsed.freeMb);
        updatedAtMs = parsed.updatedAtMs;
      }
    } catch {}
  } else if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= 0) {
      freeMb = n;
      updatedAtMs = mtimeMs;
    }
  }

  if (freeMb === null || updatedAtMs === null) {
    return {
      hostBackingFreeDiskMb: 0,
      effectiveFreeDiskMb: 0,
      error: "host-backing-disk-unreadable",
    };
  }

  if (nowEpochMs - updatedAtMs > BACKING_DISK_STATUS_MAX_AGE_MS) {
    return {
      hostBackingFreeDiskMb: 0,
      effectiveFreeDiskMb: 0,
      error: "host-backing-disk-stale",
    };
  }

  return {
    hostBackingFreeDiskMb: freeMb,
    effectiveFreeDiskMb: Math.min(guestFreeDiskMb, freeMb),
    error: null,
  };
}

/**
 * Strip the `scripts` object from a candidate `package.json` so no lifecycle
 * script (`preinstall`/`install`/`postinstall`/`prepare`) of the candidate
 * ever executes during cache population (§3.3 п.2).
 */
export function stripPackageJsonScripts(rawPackageJson: string): string {
  const parsed = JSON.parse(rawPackageJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("package.json must be a JSON object");
  }
  const clone: Record<string, unknown> = { ...parsed };
  delete clone.scripts;
  return JSON.stringify(clone, null, 2) + "\n";
}

/**
 * Validate `package-lock.json` under `depsInstallScripts: "sandbox-registry-only"` (§3.3 п.2):
 * fail-closed on lockfileVersion < 2 or missing `packages`; EVERY non-root entry
 * in `packages` (regardless of `hasInstallScript`) must have `link !== true`,
 * `resolved` under `https://registry.npmjs.org/`, and a non-empty `integrity` hash.
 */
export function validateRegistryOnlyLockfile(
  rawLockfile: string,
): { ok: true } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLockfile);
  } catch (e) {
    return { ok: false, reason: `invalid package-lock.json: ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "package-lock.json must be a JSON object" };
  }
  const root = parsed as Record<string, unknown>;
  if (
    typeof root.lockfileVersion !== "number" ||
    !Number.isInteger(root.lockfileVersion) ||
    root.lockfileVersion < 2
  ) {
    return {
      ok: false,
      reason: `deps-policy-violation: lockfileVersion must be >= 2 (got ${String(root.lockfileVersion)})`,
    };
  }
  const packages = root.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages)) {
    return {
      ok: false,
      reason: "deps-policy-violation: package-lock.json missing valid packages map",
    };
  }
  for (const [pkgPath, entry] of Object.entries(
    packages as Record<string, unknown>,
  )) {
    if (pkgPath === "") continue; // candidate root itself (its scripts are stripped)
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        reason: `deps-policy-violation: invalid package entry for ${pkgPath}`,
      };
    }
    const e = entry as Record<string, unknown>;
    if (e.link === true) {
      return {
        ok: false,
        reason: `deps-policy-violation: ${pkgPath} uses forbidden link: true`,
      };
    }
    const resolved = typeof e.resolved === "string" ? e.resolved.trim() : "";
    const integrity = typeof e.integrity === "string" ? e.integrity.trim() : "";
    let validOrigin = false;
    if (resolved.startsWith("https://registry.npmjs.org/")) {
      try {
        validOrigin = new URL(resolved).origin === "https://registry.npmjs.org";
      } catch {
        validOrigin = false;
      }
    }
    if (!validOrigin) {
      return {
        ok: false,
        reason: `deps-policy-violation: ${pkgPath} has non-registry resolved URL (${resolved || "missing"})`,
      };
    }
    if (!integrity) {
      return {
        ok: false,
        reason: `deps-policy-violation: ${pkgPath} missing integrity`,
      };
    }
  }
  return { ok: true };
}

export function buildSafePathEnv(execPath: string = process.execPath): string {
  const base = ["/usr/local/bin", "/usr/bin", "/bin"];
  if (execPath) {
    const nodeBinDir = resolve(dirname(execPath));
    const inMountedSystemPrefix =
      nodeBinDir.startsWith("/usr/") || nodeBinDir.startsWith("/bin/");
    if (
      inMountedSystemPrefix &&
      isValidAbsoluteSafePath(nodeBinDir) &&
      !base.includes(nodeBinDir)
    ) {
      base.unshift(nodeBinDir);
    }
  }
  return base.join(":");
}

/**
 * Build `bwrap` arguments for the isolated install sandbox (`npm ci --include=dev`,
 * WITHOUT `--unshare-net`, WITH read-only DNS/TLS `/etc/*` binds per architect hint 1).
 */
export function buildInstallBwrapArgs(opts: {
  tmpBuildDir: string;
  npmCacheDir: string;
  policy: DepsInstallScriptsPolicy;
  hasLib64?: boolean;
  hasEtcAlternatives?: boolean;
}): string[] {
  const hasLib64 = opts.hasLib64 ?? existsSync("/lib64");
  const hasEtcAlternatives =
    opts.hasEtcAlternatives ?? existsSync("/etc/alternatives");
  const args: string[] = [
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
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
  if (hasLib64) {
    args.push("--ro-bind", "/lib64", "/lib64");
  }
  if (hasEtcAlternatives) {
    args.push("--ro-bind", "/etc/alternatives", "/etc/alternatives");
  }
  // Network/TLS resolution files for install sandbox only (never in check sandbox)
  for (const etcPath of [
    "/etc/resolv.conf",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/ssl",
    "/etc/ca-certificates",
    "/etc/pki",
  ]) {
    args.push("--ro-bind-try", etcPath, etcPath);
  }
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--bind",
    opts.tmpBuildDir,
    "/build",
    "--bind",
    opts.npmCacheDir,
    "/npm-cache",
    "--chdir",
    "/build",
    "--setenv",
    "PATH",
    buildSafePathEnv(),
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "npm_config_cache",
    "/npm-cache",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--",
    "npm",
    "ci",
    "--include=dev",
  );
  if (opts.policy === "ignore") {
    args.push("--ignore-scripts");
  }
  return args;
}

/**
 * Build `bwrap --unshare-net` arguments for executing check commands (§3.4).
 * Strictly no `/etc/resolv.conf`, no host home/secrets, `--ro-bind` for
 * `/git-cache-objects` and every cached `node_modules` directory.
 */
export function buildCheckBwrapArgs(opts: {
  ephemeralWorktree: string;
  bareObjectsDir: string;
  depsMounts: readonly { hostNodeModulesDir: string; relDir: string }[];
  command: string;
  extraEnv?: Record<string, string>;
  hasLib64?: boolean;
  hasEtcAlternatives?: boolean;
  infoFd?: number;
}): string[] {
  const hasLib64 = opts.hasLib64 ?? existsSync("/lib64");
  const hasEtcAlternatives =
    opts.hasEtcAlternatives ?? existsSync("/etc/alternatives");
  const args: string[] = [
    "--unshare-net",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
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
  if (hasLib64) {
    args.push("--ro-bind", "/lib64", "/lib64");
  }
  if (hasEtcAlternatives) {
    args.push("--ro-bind", "/etc/alternatives", "/etc/alternatives");
  }
  args.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--bind",
    opts.ephemeralWorktree,
    "/workspace",
    "--ro-bind",
    opts.bareObjectsDir,
    "/git-cache-objects",
  );
  for (const mount of opts.depsMounts) {
    const target =
      mount.relDir === "." || mount.relDir === ""
        ? "/workspace/node_modules"
        : `/workspace/${mount.relDir}/node_modules`;
    args.push("--ro-bind", mount.hostNodeModulesDir, target);
  }
  args.push(
    "--chdir",
    "/workspace",
    "--setenv",
    "PATH",
    buildSafePathEnv(),
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "CI",
    "true",
    "--setenv",
    "LANG",
    "C.UTF-8",
  );
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (ALLOWED_EXTRA_ENV_KEYS.has(k) && typeof v === "string") {
        args.push("--setenv", k, v);
      }
    }
  }
  if (opts.infoFd !== undefined) {
    args.push("--info-fd", String(opts.infoFd));
  }
  args.push("--", "/bin/sh", "-c", opts.command);
  return args;
}

function runCommandAsync(
  bin: string,
  args: readonly string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    maxCaptureBytes?: number;
  } = {},
): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const cap = opts.maxCaptureBytes ?? REMOTE_CHECK_STREAM_CAP_BYTES * 2;
    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolvePromise({
        exitCode: 127,
        stdout: "",
        stderr: (e as Error).message,
        timedOut: false,
      });
      return;
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;

    const pushChunk = (arr: Buffer[], lenRef: "out" | "err", chunk: Buffer) => {
      arr.push(chunk);
      if (lenRef === "out") {
        outLen += chunk.length;
        while (outLen > cap && arr.length > 1) {
          outLen -= arr.shift()!.length;
        }
        if (outLen > cap && arr.length === 1) {
          arr[0] = arr[0]!.subarray(arr[0]!.length - cap);
          outLen = arr[0]!.length;
        }
      } else {
        errLen += chunk.length;
        while (errLen > cap && arr.length > 1) {
          errLen -= arr.shift()!.length;
        }
        if (errLen > cap && arr.length === 1) {
          arr[0] = arr[0]!.subarray(arr[0]!.length - cap);
          errLen = arr[0]!.length;
        }
      }
    };

    child.stdout?.on("data", (d: Buffer) => pushChunk(outChunks, "out", d));
    child.stderr?.on("data", (d: Buffer) => pushChunk(errChunks, "err", d));

    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, DEFAULT_KILL_GRACE_MS);
        killTimer.unref?.();
      }, opts.timeoutMs);
      timer.unref?.();
    }

    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        exitCode: 127,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: err.message,
        timedOut,
      });
    });

    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

function runGitBufferAsync(
  repoPath: string,
  args: readonly string[],
  timeoutMs: number = 30_000,
): Promise<{ exitCode: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawn("git", ["-C", repoPath, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolvePromise({
        exitCode: 127,
        stdout: Buffer.alloc(0),
        stderr: (e as Error).message,
      });
      return;
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, DEFAULT_KILL_GRACE_MS);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
    }
    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        exitCode: 127,
        stdout: Buffer.alloc(0),
        stderr: err.message,
      });
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

interface GitTreeEntry {
  mode: string;
  type: string;
  oid: string;
}

class SymlinkForbiddenError extends Error {
  readonly code = "symlink-forbidden";
  constructor(message: string) {
    super(message);
    this.name = "SymlinkForbiddenError";
  }
}

async function listGitTreeEntries(
  repoPath: string,
  commitRef: string,
): Promise<Map<string, GitTreeEntry>> {
  const res = await runGitBufferAsync(repoPath, ["ls-tree", "-r", "-z", commitRef]);
  if (res.exitCode !== 0) {
    throw new Error(`git ls-tree ${commitRef} failed: ${res.stderr.trim()}`);
  }
  const map = new Map<string, GitTreeEntry>();
  const raw = res.stdout.toString("utf8");
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const relPath = record.slice(tabIdx + 1);
    if (meta.length >= 3 && relPath) {
      map.set(relPath, { mode: meta[0]!, type: meta[1]!, oid: meta[2]! });
    }
  }
  return map;
}

function assertNoSymlinkPrefix(
  treeMap: ReadonlyMap<string, GitTreeEntry>,
  relPath: string,
): void {
  const parts = relPath.split("/").filter(Boolean);
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const entry = treeMap.get(prefix);
    if (entry && entry.mode === "120000") {
      throw new SymlinkForbiddenError(
        `symlink forbidden in commit tree at ${prefix}`,
      );
    }
  }
}

async function readRegularBlobFromTree(
  repoPath: string,
  commitRef: string,
  treeMap: ReadonlyMap<string, GitTreeEntry>,
  relPath: string,
): Promise<Buffer | null> {
  assertNoSymlinkPrefix(treeMap, relPath);
  const entry = treeMap.get(relPath);
  if (!entry) return null;
  if (
    entry.type !== "blob" ||
    (entry.mode !== "100644" && entry.mode !== "100755")
  ) {
    throw new SymlinkForbiddenError(
      `non-regular git entry at ${relPath} (mode ${entry.mode}, type ${entry.type})`,
    );
  }
  const blobRes = await runGitBufferAsync(repoPath, [
    "cat-file",
    "blob",
    `${commitRef}:${relPath}`,
  ]);
  if (blobRes.exitCode !== 0) {
    throw new Error(
      `git cat-file blob ${commitRef}:${relPath} failed: ${blobRes.stderr.trim()}`,
    );
  }
  return blobRes.stdout;
}

async function ensureSafeWorktreeMountPoint(
  ephemeralWorktree: string,
  relDir: string,
): Promise<string> {
  if (relDir !== ".") {
    if (
      relDir.startsWith("/") ||
      relDir.includes("\0") ||
      relDir.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      throw new SymlinkForbiddenError(`unsafe deps relDir: ${relDir}`);
    }
  }
  const realWorktree = await fsp.realpath(ephemeralWorktree);
  const segments =
    relDir === "." ? ["node_modules"] : [...relDir.split("/"), "node_modules"];
  let cur = realWorktree;
  for (const seg of segments) {
    cur = assertPathInsideDir(realWorktree, join(cur, seg), "mountPoint");
    try {
      const st = await fsp.lstat(cur);
      if (st.isSymbolicLink()) {
        throw new SymlinkForbiddenError(
          `symlink forbidden on mount path segment: ${seg}`,
        );
      }
      if (!st.isDirectory()) {
        throw new Error(`mount path segment is not a directory: ${seg}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        await fsp.mkdir(cur);
      } else {
        throw err;
      }
    }
  }
  const realMount = await fsp.realpath(cur);
  assertPathInsideDir(realWorktree, realMount, "mountPoint");
  return realMount;
}

async function defaultProbeBwrap(): Promise<boolean> {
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
  if (existsSync("/lib64")) {
    args.push("--ro-bind", "/lib64", "/lib64");
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--", "true");
  const res = await runCommandAsync("bwrap", args, { timeoutMs: 5_000 });
  return res.exitCode === 0 && !res.timedOut;
}

async function defaultCheckExecutables(): Promise<boolean> {
  const [gitR, nodeR, flockR] = await Promise.all([
    runCommandAsync("git", ["--version"], { timeoutMs: 3_000 }),
    runCommandAsync("node", ["--version"], { timeoutMs: 3_000 }),
    runCommandAsync("flock", ["--version"], { timeoutMs: 3_000 }),
  ]);
  return gitR.exitCode === 0 && nodeR.exitCode === 0 && flockR.exitCode === 0;
}

/**
 * Hold an OS-level exclusive `flock` on `lockPath` without blocking the Node
 * event loop, executing `fn` while locked and releasing automatically on exit.
 */
export async function withFlock<T>(
  lockPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  await fsp.mkdir(dirname(lockPath), { recursive: true });
  const holder = spawn(
    "flock",
    ["-x", lockPath, "/bin/sh", "-c", "printf 'LOCKED\\n'; read _"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await new Promise<void>((resolveLock, rejectLock) => {
    let out = "";
    let err = "";
    const onData = (d: Buffer) => {
      out += d.toString("utf8");
      if (out.includes("LOCKED")) {
        holder.stdout?.off("data", onData);
        resolveLock();
      }
    };
    holder.stdout?.on("data", onData);
    holder.stderr?.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    holder.once("error", (e) => rejectLock(e));
    holder.once("close", (code) => {
      if (!out.includes("LOCKED")) {
        rejectLock(new Error(`flock failed (exit ${code}): ${err.trim()}`));
      }
    });
  });

  try {
    return await fn();
  } finally {
    try {
      holder.stdin?.end("\n");
    } catch {}
    await new Promise<void>((resolveClose) => {
      const t = setTimeout(() => {
        try {
          holder.kill("SIGKILL");
        } catch {}
        resolveClose();
      }, 2_000);
      t.unref?.();
      holder.once("close", () => {
        clearTimeout(t);
        resolveClose();
      });
    });
  }
}

async function chmodReadOnlyRecursive(targetPath: string): Promise<void> {
  const st = await fsp.lstat(targetPath);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    const entries = await fsp.readdir(targetPath);
    for (const entry of entries) {
      await chmodReadOnlyRecursive(join(targetPath, entry));
    }
    await fsp.chmod(targetPath, st.mode & ~0o222);
  } else {
    await fsp.chmod(targetPath, st.mode & ~0o222);
  }
}

async function chmodWritableRecursiveForRemoval(targetPath: string): Promise<void> {
  try {
    const st = await fsp.lstat(targetPath);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      await fsp.chmod(targetPath, st.mode | 0o700);
      const entries = await fsp.readdir(targetPath);
      for (const entry of entries) {
        await chmodWritableRecursiveForRemoval(join(targetPath, entry));
      }
    } else {
      await fsp.chmod(targetPath, st.mode | 0o600);
    }
  } catch {}
}

/**
 * Determine which directories with `package-lock.json` should be prepared and
 * mounted into the check sandbox (§3.3 п.1).
 */
export function selectDepsDirsForDiff(args: {
  allLockfileRelPaths: readonly string[];
  changedFiles: readonly string[] | null;
}): string[] {
  const lockDirs = new Set<string>();
  for (const rel of args.allLockfileRelPaths) {
    const norm = rel.replace(/^\.\//, "");
    if (norm === "package-lock.json") {
      lockDirs.add(".");
    } else if (norm.endsWith("/package-lock.json")) {
      lockDirs.add(norm.slice(0, -"/package-lock.json".length));
    }
  }
  if (lockDirs.size === 0) return [];
  if (args.changedFiles === null) {
    return [...lockDirs].sort();
  }
  const selected = new Set<string>();
  if (lockDirs.has(".")) selected.add(".");
  const scriptChanged =
    args.changedFiles.includes("scripts/check-changed-plugins.sh") ||
    args.changedFiles.includes("scripts/check-docs-emails.mjs");
  if (scriptChanged && lockDirs.has("plugins/bb-plugin-orchestrator")) {
    selected.add("plugins/bb-plugin-orchestrator");
  }
  for (const file of args.changedFiles) {
    for (const dir of lockDirs) {
      if (dir === ".") continue;
      if (file === dir || file.startsWith(`${dir}/`)) {
        selected.add(dir);
      }
    }
  }
  return [...selected].sort();
}

interface TransferState {
  path: string;
  expectedSeq: number;
  bytes: number;
  maxBytes: number;
  hash: ReturnType<typeof createHash>;
  lastChunkMonoMs: number;
}

interface ActiveCheckLease {
  leaseId: string;
  lastRenewMonoMs: number;
  leaseAliveAtFinish: boolean;
  killedByLease: boolean;
  cancelled: boolean;
  pgid: number | null;
  worktreeDir: string;
  killProcessGroup: () => void;
}

export interface ActiveDelegationLease {
  delegationId: number;
  epoch: number;
  leaseId: string;
  workspacePath: string;
  cacheRoot: string;
  lastRenewMonoMs: number;
  fenced: boolean;
  expired: boolean;
  fencePromise: Promise<number[]> | null;
  workerLease: ExperimentalHostWorkerLease | null;
}

export function createWorkerHostRuntime(opts: HostRuntimeOptions = {}) {
  const monotonicNowMs = opts.monotonicNowMs ?? defaultMonotonicNowMs;
  const wallNowMs = opts.wallNowMs ?? (() => Date.now());
  const workerLeaseKillMs = opts.workerLeaseKillMs ?? WORKER_LEASE_KILL_MS;
  const leaseCheckIntervalMs = opts.leaseCheckIntervalMs ?? 500;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const transferTtlMs = opts.transferTtlMs ?? DEFAULT_TRANSFER_TTL_MS;
  const transferSweepIntervalMs =
    opts.transferSweepIntervalMs ?? DEFAULT_TRANSFER_SWEEP_INTERVAL_MS;
  const daemonInstanceId = opts.daemonInstanceId ?? randomUUID();

  let kernelBootIdPromise: Promise<string> | null = opts.kernelBootId
    ? Promise.resolve(opts.kernelBootId)
    : null;
  const getSandboxBootId = async (): Promise<string> => {
    if (!kernelBootIdPromise) kernelBootIdPromise = readKernelBootId();
    const k = await kernelBootIdPromise;
    return `${k}:${daemonInstanceId}`;
  };

  let retainedLease: ExperimentalHostWorkerLease | null = null;
  let disposed = false;
  let orphanCleanupPromise: Promise<void> | null = null;
  const cleanedTransferDirs = new Map<string, Promise<void>>();
  let bwrapCache: { value: boolean; monoMs: number } | null = null;

  const transfers = new Map<string, TransferState>();
  const pulls = new Map<
    string,
    { path: string; totalBytes: number; lastAccessMonoMs: number }
  >();
  const activeLeases = new Map<string, ActiveCheckLease>();
  const activeDelegationLeases = new Map<string, ActiveDelegationLease>();
  const fencedDelegationEpochs = new Set<string>();
  const expiredDelegationEpochs = new Set<string>();
  const fenceInFlight = new Map<string, Promise<number[]>>();
  let leaseWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  let transferSweepTimer: ReturnType<typeof setInterval> | null = null;

  const killCwdProcesses =
    opts.killProcessesWithCwdUnder ??
    ((args: { directories: readonly string[]; graceMs?: number }) =>
      experimental_killProcessesWithCwdUnder({
        directories: args.directories,
        graceMs: args.graceMs,
      }));
  const listCwdProcesses =
    opts.listProcessesWithCwdUnder ?? defaultListProcessesWithCwdUnder;

  const delegationEpochKey = (delegationId: number, epoch: number): string =>
    `${delegationId}-a${epoch}`;

  const stopLeaseWatchdogIfEmpty = () => {
    if (
      activeLeases.size === 0 &&
      activeDelegationLeases.size === 0 &&
      leaseWatchdogTimer
    ) {
      clearInterval(leaseWatchdogTimer);
      leaseWatchdogTimer = null;
    }
  };

  /**
   * Idempotent local delegation fencing pipeline (§7.2 п.4, PLUG-487):
   * 1) close local epoch `a<N>` in memory (`fenced = true`, `fencedDelegationEpochs`);
   * 2) atomically write persistent marker `<cacheRoot>/delegations/.fenced-<delegationId>-a<epoch>.json`;
   * 3) kill process tree under `<workspacePath>` via `experimental_killProcessesWithCwdUnder`;
   * 4) release additive `lease.workerLease?.dispose()`, remove from `activeDelegationLeases`,
   *    and notify `onDelegationLeaseFenced`.
   */
  const fenceLocalDelegation = async (params: {
    delegationId: number;
    epoch: number;
    cacheRoot: string;
    workspacePath: string;
    leaseId: string;
    reason: string;
    markExpired?: boolean;
  }): Promise<number[]> => {
    const key = delegationEpochKey(params.delegationId, params.epoch);
    const existingInFlight = fenceInFlight.get(key);
    if (existingInFlight) return existingInFlight;

    const lease = activeDelegationLeases.get(key);
    if (lease?.fencePromise) return lease.fencePromise;

    const markerPath = resolveDelegationFenceMarkerPath(
      params.cacheRoot,
      params.delegationId,
      params.epoch,
    );
    const alreadyFenced =
      fencedDelegationEpochs.has(key) &&
      !lease &&
      (await fsp
        .lstat(markerPath)
        .then(() => true)
        .catch(() => false));
    if (alreadyFenced) {
      return [];
    }

    const work = (async (): Promise<number[]> => {
      // Step 1: close local epoch immediately
      fencedDelegationEpochs.add(key);
      if (params.markExpired) expiredDelegationEpochs.add(key);
      if (lease) {
        lease.fenced = true;
        if (params.markExpired) lease.expired = true;
      }

      // Step 2: atomically write persistent fence marker OUTSIDE workspacePath
      const sandboxBootId = await getSandboxBootId();
      const markerPayload = JSON.stringify({
        delegationId: params.delegationId,
        epoch: params.epoch,
        leaseId: params.leaseId,
        reason: params.reason,
        fencedAtWallMs: wallNowMs(),
        sandboxBootId,
      });
      try {
        await fsp.mkdir(dirname(markerPath), { recursive: true });
        const tmpMarker = `${markerPath}.tmp-${randomUUID().slice(0, 8)}`;
        await fsp.writeFile(tmpMarker, markerPayload, { encoding: "utf8", mode: 0o600 });
        await fsp.rename(tmpMarker, markerPath);
      } catch {
        // Best-effort if cacheRoot is read-only/unavailable; in-memory fence still holds
      }

      // Step 3: kill process tree under workspacePath
      let killedPids: number[] = [];
      try {
        const killed = await killCwdProcesses({
          directories: [params.workspacePath],
          graceMs: killGraceMs,
        });
        killedPids = killed
          .map((p) => p.pid)
          .filter((pid) => Number.isInteger(pid) && pid > 0);
      } catch {
        killedPids = [];
      }

      // Step 4: release additive per-delegation workerLease and clear active entry
      if (lease) {
        const wl = lease.workerLease;
        lease.workerLease = null;
        if (wl) {
          await wl.dispose().catch(() => {});
        }
        activeDelegationLeases.delete(key);
        stopLeaseWatchdogIfEmpty();
      }

      opts.onDelegationLeaseFenced?.({
        delegationId: params.delegationId,
        epoch: params.epoch,
        leaseId: params.leaseId,
        reason: params.reason,
        workspacePath: params.workspacePath,
        killedPids,
      });

      return killedPids;
    })();

    fenceInFlight.set(key, work);
    if (lease) lease.fencePromise = work;
    try {
      return await work;
    } finally {
      if (fenceInFlight.get(key) === work) {
        fenceInFlight.delete(key);
      }
    }
  };

  const sweepAbandonedTransfers = async (): Promise<number> => {
    const nowMono = monotonicNowMs();
    let removed = 0;
    for (const [id, state] of [...transfers.entries()]) {
      if (nowMono - state.lastChunkMonoMs >= transferTtlMs) {
        transfers.delete(id);
        await fsp.rm(state.path, { force: true }).catch(() => {});
        removed += 1;
      }
    }
    for (const [id, state] of [...pulls.entries()]) {
      if (nowMono - state.lastAccessMonoMs >= transferTtlMs) {
        pulls.delete(id);
        await fsp.rm(state.path, { force: true }).catch(() => {});
        removed += 1;
      }
    }
    if (transfers.size === 0 && pulls.size === 0 && transferSweepTimer) {
      clearInterval(transferSweepTimer);
      transferSweepTimer = null;
    }
    return removed;
  };

  const ensureTransferSweepTimer = () => {
    if (transferSweepTimer) return;
    transferSweepTimer = setInterval(() => {
      void sweepAbandonedTransfers().catch(() => {});
    }, transferSweepIntervalMs);
    transferSweepTimer.unref?.();
  };

  const cleanupStaleTransferDirOnce = async (transfersDir: string): Promise<void> => {
    const key = resolve(transfersDir);
    let p = cleanedTransferDirs.get(key);
    if (!p) {
      p = (async () => {
        try {
          const activePaths = new Set([...transfers.values()].map((s) => resolve(s.path)));
          const entries = await fsp.readdir(key);
          for (const entry of entries) {
            if (!entry.endsWith(".bundle")) continue;
            const full = resolve(key, entry);
            if (activePaths.has(full)) continue;
            await fsp.rm(full, { force: true }).catch(() => {});
          }
        } catch {}
      })();
      cleanedTransferDirs.set(key, p);
    }
    await p;
  };

  const probeBwrapFresh = async (): Promise<boolean> => {
    const value = await (opts.probeBwrap ?? defaultProbeBwrap)();
    bwrapCache = { value, monoMs: monotonicNowMs() };
    return value;
  };

  const probeBwrapCached = async (): Promise<boolean> => {
    const nowMono = monotonicNowMs();
    if (bwrapCache && nowMono - bwrapCache.monoMs < BWRAP_PROBE_CACHE_MS) {
      return bwrapCache.value;
    }
    return probeBwrapFresh();
  };

  const startLeaseWatchdog = () => {
    if (leaseWatchdogTimer) return;
    leaseWatchdogTimer = setInterval(() => {
      const nowMono = monotonicNowMs();
      for (const lease of activeLeases.values()) {
        if (lease.killedByLease || lease.cancelled) continue;
        if (nowMono - lease.lastRenewMonoMs >= workerLeaseKillMs) {
          lease.killedByLease = true;
          lease.leaseAliveAtFinish = false;
          lease.killProcessGroup();
        }
      }
      for (const lease of [...activeDelegationLeases.values()]) {
        if (lease.fenced || lease.fencePromise) continue;
        if (nowMono - lease.lastRenewMonoMs >= workerLeaseKillMs) {
          void fenceLocalDelegation({
            delegationId: lease.delegationId,
            epoch: lease.epoch,
            cacheRoot: lease.cacheRoot,
            workspacePath: lease.workspacePath,
            leaseId: lease.leaseId,
            reason: "lease-expired",
            markExpired: true,
          }).catch(() => {});
        }
      }
      stopLeaseWatchdogIfEmpty();
      opts.onLeaseWatchdogTick?.();
    }, leaseCheckIntervalMs);
    leaseWatchdogTimer.unref?.();
  };

  const ensureActivated = async (
    context: ExperimentalHostRpcContext,
  ): Promise<void> => {
    if (!retainedLease && typeof context.experimental_retainWorker === "function") {
      retainedLease = context.experimental_retainWorker();
      context.lifecycle?.signal?.addEventListener(
        "abort",
        () => {
          void dispose();
        },
        { once: true },
      );
    }
    if (!orphanCleanupPromise) {
      orphanCleanupPromise = (async () => {
        const worktreesRoot = join(context.experimental_paths.tempDir, "worktrees");
        try {
          const entries = await fsp.readdir(worktreesRoot);
          for (const entry of entries) {
            const full = join(worktreesRoot, entry);
            await chmodWritableRecursiveForRemoval(full);
            await fsp.rm(full, { recursive: true, force: true });
          }
        } catch {}
        const defaultTransfersDir = join(
          resolveDefaultCacheRoot(context.experimental_paths.dataDir),
          "transfers",
        );
        await cleanupStaleTransferDirOnce(defaultTransfersDir);
      })();
    }
    await orphanCleanupPromise;
  };

  const resolveCacheRoot = (
    inputCacheRoot: string | undefined,
    context: ExperimentalHostRpcContext,
  ): string => {
    if (inputCacheRoot && inputCacheRoot.trim()) {
      if (!isValidAbsoluteSafePath(inputCacheRoot)) {
        throw new Error("Invalid cacheRoot path");
      }
      return resolve(inputCacheRoot);
    }
    return resolveDefaultCacheRoot(context.experimental_paths.dataDir);
  };

  const bareRepoInitInFlight = new Map<string, Promise<string>>();

  const ensureBareCacheRepo = async (
    cacheRoot: string,
    repoKey: string,
  ): Promise<string> => {
    const reposRoot = join(cacheRoot, "repos");
    const bareRepo = assertPathInsideDir(
      reposRoot,
      join(reposRoot, `${repoKey}.git`),
      "bareRepo",
    );
    const existing = bareRepoInitInFlight.get(bareRepo);
    if (existing) return existing;

    const initPromise = (async () => {
      if (!existsSync(join(bareRepo, "HEAD"))) {
        await fsp.mkdir(bareRepo, { recursive: true });
        const initRes = await runCommandAsync("git", ["init", "--bare", "-q", bareRepo]);
        if (initRes.exitCode !== 0) {
          throw new Error(`git init --bare failed: ${initRes.stderr.trim()}`);
        }
      }
      // Always enforce §3.1 invariants on bare cache
      for (const [k, v] of [
        ["gc.auto", "0"],
        ["transfer.fsckObjects", "true"],
        ["fetch.fsckObjects", "true"],
        ["receive.fsckObjects", "true"],
      ] as const) {
        const cfg = await runCommandAsync("git", ["-C", bareRepo, "config", k, v]);
        if (cfg.exitCode !== 0) {
          throw new Error(`git config ${k}=${v} failed: ${cfg.stderr.trim()}`);
        }
      }
      return bareRepo;
    })();

    bareRepoInitInFlight.set(bareRepo, initPromise);
    try {
      return await initPromise;
    } finally {
      if (bareRepoInitInFlight.get(bareRepo) === initPromise) {
        bareRepoInitInFlight.delete(bareRepo);
      }
    }
  };

  const pruneBareCacheTips = async (
    bareRepo: string,
    protectedShas: readonly string[],
  ): Promise<void> => {
    const lruPath = join(bareRepo, "bb-cache-lru.json");
    let lru: Record<string, number> = {};
    try {
      const raw = await fsp.readFile(lruPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        lru = parsed as Record<string, number>;
      }
    } catch {}

    const nowMs = wallNowMs();
    for (const sha of protectedShas) {
      if (SHA40_RE.test(sha)) lru[sha] = nowMs;
    }

    const listRes = await runCommandAsync("git", [
      "-C",
      bareRepo,
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/bb-cache/",
    ]);
    if (listRes.exitCode === 0) {
      const refs = listRes.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [refname, sha] = line.split(" ");
          return { refname: refname!, sha: sha ?? "", ts: lru[sha ?? ""] ?? 0 };
        });
      if (refs.length > MAX_CACHE_TIPS) {
        const protectSet = new Set(protectedShas);
        const sorted = [...refs].sort((a, b) => b.ts - a.ts);
        const toRemove = sorted.slice(MAX_CACHE_TIPS);
        for (const item of toRemove) {
          if (protectSet.has(item.sha)) continue;
          await runCommandAsync("git", [
            "-C",
            bareRepo,
            "update-ref",
            "-d",
            item.refname,
          ]);
          delete lru[item.sha];
        }
      }
    }
    try {
      await fsp.writeFile(lruPath, JSON.stringify(lru), "utf8");
    } catch {}
  };

  const prepareDepsCache = async (args: {
    cacheRoot: string;
    worktreeDir: string;
    treeMap: ReadonlyMap<string, GitTreeEntry>;
    relDir: string;
    lockBuf: Buffer;
    policy: DepsInstallScriptsPolicy;
  }): Promise<{ hostNodeModulesDir: string; relDir: string }> => {
    const pkgRelPath =
      args.relDir === "." ? "package.json" : `${args.relDir}/package.json`;
    const pkgBuf = await readRegularBlobFromTree(
      args.worktreeDir,
      "HEAD",
      args.treeMap,
      pkgRelPath,
    );
    if (!pkgBuf) {
      throw new Error(`missing regular package.json in commit tree at ${pkgRelPath}`);
    }
    const lockRaw = args.lockBuf.toString("utf8");
    const pkgRaw = pkgBuf.toString("utf8");
    const lockSha = sha256Hex(args.lockBuf);
    const depsKey = `${lockSha}-${process.version}-${process.arch}`;
    const depsBase = join(args.cacheRoot, "deps");
    const depsDir = assertPathInsideDir(depsBase, join(depsBase, depsKey), "depsDir");
    const readyPath = join(depsDir, ".ready.json");
    const lockFile = assertPathInsideDir(
      depsBase,
      join(depsBase, `${depsKey}.lock`),
      "depsLock",
    );

    const isReady = async (): Promise<boolean> => {
      try {
        const raw = await fsp.readFile(readyPath, "utf8");
        const meta = JSON.parse(raw) as Record<string, unknown>;
        return (
          meta.lockfileSha256 === lockSha &&
          meta.nodeVersion === process.version &&
          meta.arch === process.arch &&
          meta.depsInstallMode === args.policy &&
          existsSync(join(depsDir, "node_modules"))
        );
      } catch {
        return false;
      }
    };

    if (await isReady()) {
      return { hostNodeModulesDir: join(depsDir, "node_modules"), relDir: args.relDir };
    }

    await withFlock(lockFile, async () => {
      if (await isReady()) return;

      if (args.policy === "sandbox-registry-only") {
        const check = validateRegistryOnlyLockfile(lockRaw);
        if (!check.ok) {
          throw new Error(check.reason);
        }
      }

      const nonce = randomUUID().slice(0, 12);
      const tmpBuildDir = join(depsBase, `${depsKey}.tmp-${nonce}`);
      const npmCacheDir = join(args.cacheRoot, "npm-cache");
      await fsp.mkdir(tmpBuildDir, { recursive: true });
      await fsp.mkdir(npmCacheDir, { recursive: true });
      try {
        const strippedPkg = stripPackageJsonScripts(pkgRaw);
        await fsp.writeFile(join(tmpBuildDir, "package.json"), strippedPkg, "utf8");
        await fsp.writeFile(join(tmpBuildDir, "package-lock.json"), lockRaw, "utf8");

        const installRes = opts.installDepsInSandbox
          ? await opts.installDepsInSandbox({
              tmpBuildDir,
              npmCacheDir,
              policy: args.policy,
            })
          : await runCommandAsync(
              "bwrap",
              buildInstallBwrapArgs({
                tmpBuildDir,
                npmCacheDir,
                policy: args.policy,
              }),
              { timeoutMs: 10 * 60_000 },
            );

        if (installRes.exitCode !== 0 || installRes.timedOut) {
          throw new Error(
            `sandboxed npm ci failed (exit ${installRes.exitCode}): ${installRes.stderr.slice(-500)}`,
          );
        }

        // Remove stale/different-mode depsDir before atomic rename
        if (existsSync(depsDir)) {
          await chmodWritableRecursiveForRemoval(depsDir);
          await fsp.rm(depsDir, { recursive: true, force: true });
        }
        await fsp.rename(tmpBuildDir, depsDir);
        const nmDir = join(depsDir, "node_modules");
        if (existsSync(nmDir)) {
          await chmodReadOnlyRecursive(nmDir);
        }
        await fsp.writeFile(
          readyPath,
          JSON.stringify({
            lockfileSha256: lockSha,
            nodeVersion: process.version,
            arch: process.arch,
            depsInstallMode: args.policy,
            builtAt: wallNowMs(),
          }),
          "utf8",
        );
      } catch (err) {
        await chmodWritableRecursiveForRemoval(tmpBuildDir);
        await fsp.rm(tmpBuildDir, { recursive: true, force: true });
        throw err;
      }
    });

    return { hostNodeModulesDir: join(depsDir, "node_modules"), relDir: args.relDir };
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    if (leaseWatchdogTimer) {
      clearInterval(leaseWatchdogTimer);
      leaseWatchdogTimer = null;
    }
    if (transferSweepTimer) {
      clearInterval(transferSweepTimer);
      transferSweepTimer = null;
    }
    for (const lease of activeLeases.values()) {
      lease.cancelled = true;
      lease.leaseAliveAtFinish = false;
      lease.killProcessGroup();
    }
    activeLeases.clear();
    // §7.2 п.1: fence all active delegation leases (releasing each per-delegation workerLease)
    // before releasing the global retainedLease.
    const delegationLeasesToFence = [...activeDelegationLeases.values()];
    await Promise.all(
      delegationLeasesToFence.map((lease) =>
        fenceLocalDelegation({
          delegationId: lease.delegationId,
          epoch: lease.epoch,
          cacheRoot: lease.cacheRoot,
          workspacePath: lease.workspacePath,
          leaseId: lease.leaseId,
          reason: "worker-disposed",
        }).catch(() => {}),
      ),
    );
    activeDelegationLeases.clear();
    for (const [, state] of transfers) {
      await fsp.rm(state.path, { force: true }).catch(() => {});
    }
    transfers.clear();
    for (const [, state] of pulls) {
      await fsp.rm(state.path, { force: true }).catch(() => {});
    }
    pulls.clear();
    const toRelease = retainedLease;
    retainedLease = null;
    if (toRelease) {
      await toRelease.dispose().catch(() => {});
    }
  };

  const handlers = {
    "worker-pool.ping": async (
      input: { cacheRoot?: string; hostBackingDiskStatusPath?: string },
      context: ExperimentalHostRpcContext,
    ): Promise<WorkerHeartbeatResponse> => {
      await ensureActivated(context);
      await sweepAbandonedTransfers();
      const cacheRoot = resolveCacheRoot(input.cacheRoot, context);

      let cacheWritable = false;
      try {
        await fsp.mkdir(cacheRoot, { recursive: true });
        const probeFile = join(cacheRoot, `.probe-${randomUUID().slice(0, 8)}`);
        await fsp.writeFile(probeFile, "ok", "utf8");
        await fsp.unlink(probeFile);
        cacheWritable = true;
      } catch {
        cacheWritable = false;
      }

      const [
        sandboxBootId,
        execOk,
        bwrapAvailable,
        freeRamMb,
        guestFreeDiskMb,
      ] = await Promise.all([
        getSandboxBootId(),
        (opts.checkExecutables ?? defaultCheckExecutables)(),
        probeBwrapCached(),
        (opts.readMemAvailableMb ?? readMemAvailableMb)(),
        (opts.readGuestDiskMb ?? readGuestFreeDiskMb)(cacheRoot).catch(() => 0),
      ]);

      const backing = await readBackingDiskStatus(
        input.hostBackingDiskStatusPath,
        guestFreeDiskMb,
        wallNowMs(),
      );

      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        sandbox_boot_id: sandboxBootId,
        runtimeAlive: execOk && cacheWritable,
        bwrapAvailable,
        freeRamMb,
        guestFreeDiskMb,
        hostBackingFreeDiskMb: backing.hostBackingFreeDiskMb,
        effectiveFreeDiskMb: backing.effectiveFreeDiskMb,
        hostBackingDiskError: backing.error,
        nodeVersion: process.version,
        arch: process.arch,
        activeCheckLeases: activeLeases.size,
        activeDelegationLeases: activeDelegationLeases.size,
      };
    },

    "worker-pool.cacheTips": async (
      input: { repoKey: string; cacheRoot?: string },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
      const bareRepo = await ensureBareCacheRepo(cacheRoot, input.repoKey);
      const res = await runCommandAsync("git", [
        "-C",
        bareRepo,
        "for-each-ref",
        "--format=%(objectname)",
        "refs/bb-cache/",
      ]);
      const tips =
        res.exitCode === 0
          ? [
              ...new Set(
                res.stdout
                  .split("\n")
                  .map((l) => l.trim())
                  .filter((l) => SHA40_RE.test(l)),
              ),
            ]
          : [];
      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        tips,
      };
    },

    "worker-pool.bundleChunk": async (
      input: {
        transferId: string;
        repoKey: string;
        candidateSha: string;
        bundleRef?: string;
        baseSha?: string;
        baseBundleRef?: string;
        seq: number;
        dataBase64: string;
        eof: boolean;
        totalSha256?: string;
        bundleMaxBytes?: number;
        cacheRoot?: string;
      },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      await sweepAbandonedTransfers();
      if (!isSafeIdentifier(input.transferId)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "invalid-transfer-id",
          errorMessage: "transferId contains forbidden characters",
          receivedBytes: 0,
        };
      }
      if (!input.bundleRef && !input.baseBundleRef) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "invalid-bundle-ref",
          errorMessage: "either bundleRef or baseBundleRef is required",
          receivedBytes: 0,
        };
      }
      if (
        input.bundleRef !== undefined &&
        (!SAFE_REF_RE.test(input.bundleRef) || input.bundleRef.includes(".."))
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "invalid-bundle-ref",
          errorMessage: "bundleRef must be HEAD or refs/bb-bundle/*",
          receivedBytes: 0,
        };
      }
      if (
        input.baseBundleRef !== undefined &&
        (!input.baseSha ||
          !SAFE_REF_RE.test(input.baseBundleRef) ||
          input.baseBundleRef.includes(".."))
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "invalid-bundle-ref",
          errorMessage: "baseBundleRef must be HEAD or refs/bb-bundle/* with baseSha",
          receivedBytes: 0,
        };
      }

      const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
      const transfersDir = join(cacheRoot, "transfers");
      await fsp.mkdir(transfersDir, { recursive: true });
      await cleanupStaleTransferDirOnce(transfersDir);

      const chunkBuf = Buffer.from(input.dataBase64, "base64");
      if (chunkBuf.length > BUNDLE_CHUNK_BYTES) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "bundle-chunk-too-large",
          errorMessage: `chunk ${chunkBuf.length} exceeds ${BUNDLE_CHUNK_BYTES} bytes`,
          receivedBytes: 0,
        };
      }

      const nowMono = monotonicNowMs();
      let state = transfers.get(input.transferId);
      if (input.seq === 0) {
        if (state) {
          await fsp.rm(state.path, { force: true }).catch(() => {});
          transfers.delete(input.transferId);
        }
        const tmpBundlePath = assertPathInsideDir(
          transfersDir,
          join(transfersDir, `${input.transferId}.bundle`),
          "transfer bundle",
        );
        await fsp.writeFile(tmpBundlePath, Buffer.alloc(0));
        state = {
          path: tmpBundlePath,
          expectedSeq: 0,
          bytes: 0,
          maxBytes: input.bundleMaxBytes ?? DEFAULT_BUNDLE_MAX_BYTES,
          hash: createHash("sha256"),
          lastChunkMonoMs: nowMono,
        };
        transfers.set(input.transferId, state);
        ensureTransferSweepTimer();
      }

      if (!state || input.seq !== state.expectedSeq) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "bundle-seq-mismatch",
          errorMessage: `unexpected seq ${input.seq}, expected ${state?.expectedSeq ?? 0}`,
          receivedBytes: state?.bytes ?? 0,
        };
      }

      if (state.bytes + chunkBuf.length > state.maxBytes) {
        const pathToRemove = state.path;
        const soFar = state.bytes;
        transfers.delete(input.transferId);
        await fsp.rm(pathToRemove, { force: true }).catch(() => {});
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "bundle-too-large",
          errorMessage: `bundle exceeds quota ${state.maxBytes} bytes`,
          receivedBytes: soFar,
        };
      }

      if (chunkBuf.length > 0) {
        await fsp.appendFile(state.path, chunkBuf);
        state.hash.update(chunkBuf);
        state.bytes += chunkBuf.length;
      }
      state.expectedSeq += 1;
      state.lastChunkMonoMs = nowMono;

      if (!input.eof) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          receivedBytes: state.bytes,
        };
      }

      const finalState = state;
      transfers.delete(input.transferId);
      if (transfers.size === 0 && transferSweepTimer) {
        clearInterval(transferSweepTimer);
        transferSweepTimer = null;
      }
      try {
        if (!input.totalSha256 || !SHA64_RE.test(input.totalSha256)) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "bundle-sha256-missing",
            errorMessage: "totalSha256 is required on final bundle chunk",
            receivedBytes: finalState.bytes,
          };
        }
        const actualSha256 = finalState.hash.digest("hex");
        if (actualSha256 !== input.totalSha256) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "bundle-sha256-mismatch",
            errorMessage: "bundle SHA-256 verification failed",
            receivedBytes: finalState.bytes,
          };
        }

        const bareLock = join(cacheRoot, "repos", `${input.repoKey}.git.lock`);
        const fetchOutcome = await withFlock(bareLock, async () => {
          const bareRepo = await ensureBareCacheRepo(cacheRoot, input.repoKey);
          const refspecs: string[] = [];
          const protectedShas: string[] = [];
          if (input.bundleRef) {
            refspecs.push(`+${input.bundleRef}:refs/bb-cache/${input.candidateSha}`);
            protectedShas.push(input.candidateSha);
          }
          if (
            input.baseSha &&
            input.baseBundleRef &&
            (!input.bundleRef || input.baseSha !== input.candidateSha)
          ) {
            refspecs.push(`+${input.baseBundleRef}:refs/bb-cache/${input.baseSha}`);
            protectedShas.push(input.baseSha);
          }
          if (refspecs.length === 0) {
            return {
              ok: false as const,
              errorCode: "invalid-bundle-ref",
              errorMessage: "no valid bundle refspecs to fetch",
            };
          }

          const fetchRes = await runCommandAsync(
            "git",
            [
              "-C",
              bareRepo,
              "-c",
              "transfer.fsckObjects=true",
              "fetch",
              "--no-tags",
              finalState.path,
              ...refspecs,
            ],
            { timeoutMs: 90_000 },
          );
          if (fetchRes.exitCode !== 0) {
            const combined = `${fetchRes.stderr}\n${fetchRes.stdout}`;
            if (
              /lacks prerequisite commits|Repository lacks these prerequisite commits/i.test(
                combined,
              )
            ) {
              return {
                ok: false as const,
                errorCode: "bundle-missing-prerequisites",
                errorMessage: fetchRes.stderr.trim() || "bundle lacks prerequisite commits",
              };
            }
            return {
              ok: false as const,
              errorCode: "bundle-fetch-failed",
              errorMessage: fetchRes.stderr.trim() || "git fetch bundle failed",
            };
          }

          await pruneBareCacheTips(bareRepo, protectedShas);
          return { ok: true as const };
        });

        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ...fetchOutcome,
          receivedBytes: finalState.bytes,
        };
      } finally {
        await fsp.rm(finalState.path, { force: true }).catch(() => {});
      }
    },

    "worker-pool.runCheck": async (
      input: {
        leaseId: string;
        repoKey: string;
        candidateSha: string;
        command: string;
        targetBranch?: string;
        baseSha?: string;
        checkScriptSha256: string;
        lockfileSha256: string;
        checksTimeoutMs: number;
        cacheRoot?: string;
        depsInstallScripts?: DepsInstallScriptsPolicy;
        extraEnv?: Record<string, string>;
      },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const startMono = monotonicNowMs();

      // Fail-closed validation of leaseId & targetBranch BEFORE any filesystem work
      if (!isSafeIdentifier(input.leaseId)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "invalid-lease-id",
          errorMessage: "leaseId contains forbidden characters",
        };
      }
      if (
        input.targetBranch !== undefined &&
        !isSafeBranchName(input.targetBranch)
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode: "invalid-target-branch",
          errorMessage: "invalid targetBranch",
        };
      }

      const ephemeralWorktree = resolveEphemeralWorktreeDir(
        context.experimental_paths.tempDir,
        input.leaseId,
      );

      let killActiveProcess: () => void = () => {};
      const lease: ActiveCheckLease = {
        leaseId: input.leaseId,
        lastRenewMonoMs: monotonicNowMs(),
        leaseAliveAtFinish: true,
        killedByLease: false,
        cancelled: false,
        pgid: null,
        worktreeDir: ephemeralWorktree,
        killProcessGroup: () => killActiveProcess(),
      };
      activeLeases.set(input.leaseId, lease);
      startLeaseWatchdog();

      let worktreeTouched = false;

      try {
        const sandboxBootId = await getSandboxBootId();

        // Mandatory bwrap re-check before launching check (fail-closed, never bare host)
        const bwrapOk = await probeBwrapFresh();
        if (!bwrapOk) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "bwrap-unavailable",
            errorMessage: "bwrap --unshare-net is unavailable; bare-host execution is forbidden",
          };
        }

        const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
        const bareRepo = await ensureBareCacheRepo(cacheRoot, input.repoKey);

        worktreeTouched = true;
        await fsp.mkdir(dirname(ephemeralWorktree), { recursive: true });
        await fsp.rm(ephemeralWorktree, { recursive: true, force: true });

        // §3.3 п.3: O(1) self-contained checkout via clone --shared --no-checkout
        const cloneRes = await runCommandAsync("git", [
          "clone",
          "--shared",
          "--no-checkout",
          "-q",
          bareRepo,
          ephemeralWorktree,
        ]);
        if (cloneRes.exitCode !== 0) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "worktree-clone-failed",
            errorMessage: cloneRes.stderr.trim(),
          };
        }

        if (input.targetBranch && input.baseSha) {
          const refRes = await runCommandAsync("git", [
            "-C",
            ephemeralWorktree,
            "update-ref",
            `refs/remotes/origin/${input.targetBranch}`,
            input.baseSha,
          ]);
          if (refRes.exitCode !== 0) {
            return {
              protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
              ok: false,
              errorCode: "worktree-base-ref-failed",
              errorMessage: refRes.stderr.trim(),
            };
          }
        }

        const coRes = await runCommandAsync("git", [
          "-C",
          ephemeralWorktree,
          "checkout",
          "-q",
          "--detach",
          input.candidateSha,
        ]);
        if (coRes.exitCode !== 0) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "worktree-checkout-failed",
            errorMessage: coRes.stderr.trim(),
          };
        }

        // Compute tree digest, checkScriptSha256, lockfileSha256, and target deps dirs
        // BEFORE rewriting alternates to the in-sandbox `/git-cache-objects` path.
        const treeRes = await runCommandAsync("git", [
          "-C",
          ephemeralWorktree,
          "rev-parse",
          "HEAD^{tree}",
        ]);
        if (treeRes.exitCode !== 0 || !SHA40_RE.test(treeRes.stdout.trim())) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "tree-digest-failed",
            errorMessage: treeRes.stderr.trim(),
          };
        }
        const treeDigest = treeRes.stdout.trim();

        // Read all metadata strictly from Git commit tree blobs (HEAD == candidateSha)
        // via `git ls-tree -r -z` + `git cat-file blob`, rejecting symlinks (mode 120000).
        const treeMap = await listGitTreeEntries(ephemeralWorktree, "HEAD");

        const localScriptPath = extractLocalCheckScriptPath(input.command);
        let scriptContent: Buffer | null = null;
        if (localScriptPath) {
          scriptContent = await readRegularBlobFromTree(
            ephemeralWorktree,
            "HEAD",
            treeMap,
            localScriptPath,
          );
        }
        const actualCheckScriptSha256 = computeCheckScriptDigest(
          input.command,
          scriptContent,
        );

        const allLockfiles: string[] = [];
        for (const [relPath, entry] of treeMap.entries()) {
          if (
            relPath === "package-lock.json" ||
            relPath.endsWith("/package-lock.json")
          ) {
            if (
              entry.type !== "blob" ||
              (entry.mode !== "100644" && entry.mode !== "100755")
            ) {
              throw new SymlinkForbiddenError(
                `symlink or non-regular package-lock.json forbidden at ${relPath}`,
              );
            }
            allLockfiles.push(relPath);
          }
        }
        allLockfiles.sort();
        const lockEntries: { relPath: string; sha256: string }[] = [];
        const lockBuffersByDir = new Map<string, Buffer>();
        for (const rel of allLockfiles) {
          const bytes = await readRegularBlobFromTree(
            ephemeralWorktree,
            "HEAD",
            treeMap,
            rel,
          );
          if (!bytes) continue;
          lockEntries.push({ relPath: rel, sha256: sha256Hex(bytes) });
          const relDir =
            rel === "package-lock.json"
              ? "."
              : rel.slice(0, -"/package-lock.json".length);
          lockBuffersByDir.set(relDir, bytes);
        }
        const actualLockfileSha256 = computeLockfileBundleDigest(lockEntries);

        let changedFiles: string[] | null = null;
        if (input.baseSha) {
          const diffRes = await runCommandAsync("git", [
            "-C",
            ephemeralWorktree,
            "diff",
            "--name-only",
            `${input.baseSha}...HEAD`,
          ]);
          if (diffRes.exitCode === 0) {
            changedFiles = diffRes.stdout
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean);
          }
        }
        const targetDepsDirs = selectDepsDirsForDiff({
          allLockfileRelPaths: allLockfiles,
          changedFiles,
        });

        const policy: DepsInstallScriptsPolicy =
          input.depsInstallScripts ?? "ignore";
        const depsMounts: { hostNodeModulesDir: string; relDir: string }[] = [];
        const isRunCancelled = () =>
          disposed ||
          lease.killedByLease ||
          lease.cancelled ||
          Boolean(context.signal?.aborted);
        for (const relDir of targetDepsDirs) {
          if (isRunCancelled()) break;
          const lockBuf = lockBuffersByDir.get(relDir);
          if (!lockBuf) continue;
          const mount = await prepareDepsCache({
            cacheRoot,
            worktreeDir: ephemeralWorktree,
            treeMap,
            relDir,
            lockBuf,
            policy,
          });
          if (isRunCancelled()) break;
          await ensureSafeWorktreeMountPoint(ephemeralWorktree, relDir);
          depsMounts.push(mount);
        }

        if (!isRunCancelled()) {
          // Rewrite alternates to in-sandbox `/git-cache-objects` and unset host remote URL
          await fsp.writeFile(
            join(ephemeralWorktree, ".git", "objects", "info", "alternates"),
            "/git-cache-objects\n",
            "utf8",
          );
          await runCommandAsync("git", [
            "-C",
            ephemeralWorktree,
            "config",
            "--unset",
            "remote.origin.url",
          ]);
        }

        if (isRunCancelled()) {
          lease.leaseAliveAtFinish = false;
          const verdict: RemoteCheckVerdict = {
            candidateSha: input.candidateSha,
            checkScriptSha256: actualCheckScriptSha256,
            lockfileSha256: actualLockfileSha256,
            workerArch: process.arch,
            workerNodeVersion: process.version,
            sandboxBootId,
            treeDigest,
            leaseAliveAtFinish: false,
            exitCode: null,
            timedOut: false,
            stdout: "",
            stderr: "",
            durationMs: Math.max(0, monotonicNowMs() - startMono),
          };
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: true,
            verdict,
          };
        }

        const bwrapArgs = buildCheckBwrapArgs({
          ephemeralWorktree,
          bareObjectsDir: join(bareRepo, "objects"),
          depsMounts,
          command: input.command,
          extraEnv: input.extraEnv,
          infoFd: 3,
        });

        const execResult = await new Promise<
          ExecResult & { spawnError?: Error }
        >((resolveExec) => {
          const cap = REMOTE_CHECK_STREAM_CAP_BYTES + 65_536;
          const outChunks: Buffer[] = [];
          const errChunks: Buffer[] = [];
          let outLen = 0;
          let errLen = 0;
          let timedOut = false;

          let child: ChildProcess;
          try {
            child = spawn("bwrap", bwrapArgs, {
              detached: true,
              stdio: ["ignore", "pipe", "pipe", "pipe"],
            });
          } catch (err) {
            resolveExec({
              exitCode: null,
              stdout: "",
              stderr: (err as Error).message,
              timedOut: false,
              spawnError: err as Error,
            });
            return;
          }
          const outerPid = child.pid ?? null;
          const signalGuard = createSandboxProcessKiller({
            outerPid,
            readProcIdentity: opts.readSandboxProcIdentity,
            killProcess: opts.killProcess,
          });
          lease.pgid = signalGuard.getOuterPid();

          // Track the inner sandbox PID 1 reported via `--info-fd 3`.
          // With `--unshare-pid --new-session --die-with-parent`, killing the outer
          // `bwrap` process before it finishes setup can orphan the inner PID-1
          // process in its own session (`sid != outerPid`) before `PR_SET_PDEATHSIG`
          // is armed. Waiting for `--info-fd` (with a bounded startup fallback) and
          // signaling only verified outer/sandbox identities prevents both orphans
          // and PID-reuse signals against unrelated processes.
          let infoFdDone = false;
          let settled = false;
          let killRequested = false;
          let killDispatched = false;
          let startupFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          let graceTimer: ReturnType<typeof setTimeout> | null = null;

          const sendKillSignals = (sig: "SIGTERM" | "SIGKILL") => {
            signalGuard.signalOuter(sig);
            signalGuard.signalVerifiedSandbox(sig);
          };

          const dispatchKill = () => {
            if (killDispatched || settled) return;
            killDispatched = true;
            if (startupFallbackTimer) {
              clearTimeout(startupFallbackTimer);
              startupFallbackTimer = null;
            }
            sendKillSignals("SIGTERM");
            graceTimer = setTimeout(() => {
              graceTimer = null;
              if (settled) return;
              sendKillSignals("SIGKILL");
            }, killGraceMs);
            graceTimer.unref?.();
          };

          const requestKill = () => {
            if (settled) return;
            killRequested = true;
            if (infoFdDone || signalGuard.getSandboxPid() !== null) {
              dispatchKill();
            } else if (!startupFallbackTimer) {
              startupFallbackTimer = setTimeout(() => {
                startupFallbackTimer = null;
                dispatchKill();
              }, Math.max(killGraceMs, 2_000));
              startupFallbackTimer.unref?.();
            }
          };

          killActiveProcess = requestKill;

          const infoStream = child.stdio[3];
          let infoBuf = "";
          const finishInfo = () => {
            if (infoFdDone || settled) return;
            infoFdDone = true;
            if (startupFallbackTimer) {
              clearTimeout(startupFallbackTimer);
              startupFallbackTimer = null;
            }
            const wasKillDispatchedBeforeInfo = killDispatched;
            const verifiedSandboxPid = signalGuard.recordInfoJson(infoBuf);
            opts.onCheckSandboxReady?.({
              leaseId: input.leaseId,
              outerPid: outerPid ?? 0,
              sandboxPid: verifiedSandboxPid,
              worktreeDir: ephemeralWorktree,
            });
            if (settled) return;
            if (
              killRequested ||
              disposed ||
              lease.cancelled ||
              lease.killedByLease ||
              context.signal?.aborted
            ) {
              killRequested = true;
              if (!killDispatched) {
                dispatchKill();
              } else if (wasKillDispatchedBeforeInfo) {
                signalGuard.signalVerifiedSandbox("SIGKILL");
              }
            }
          };

          if (infoStream && "on" in infoStream) {
            infoStream.on("data", (d: Buffer) => {
              if (infoBuf.length < 4096) {
                infoBuf += d.toString("utf8");
              }
            });
            infoStream.once("end", finishInfo);
            infoStream.once("close", finishInfo);
            infoStream.once("error", finishInfo);
          } else {
            infoFdDone = true;
          }

          opts.onCheckSpawned?.({
            leaseId: input.leaseId,
            outerPid: outerPid ?? 0,
            worktreeDir: ephemeralWorktree,
          });

          const pushBounded = (arr: Buffer[], isOut: boolean, chunk: Buffer) => {
            arr.push(chunk);
            if (isOut) {
              outLen += chunk.length;
              while (outLen > cap && arr.length > 1) {
                outLen -= arr.shift()!.length;
              }
              if (outLen > cap && arr.length === 1) {
                arr[0] = arr[0]!.subarray(arr[0]!.length - cap);
                outLen = arr[0]!.length;
              }
            } else {
              errLen += chunk.length;
              while (errLen > cap && arr.length > 1) {
                errLen -= arr.shift()!.length;
              }
              if (errLen > cap && arr.length === 1) {
                arr[0] = arr[0]!.subarray(arr[0]!.length - cap);
                errLen = arr[0]!.length;
              }
            }
          };

          child.stdout?.on("data", (d: Buffer) => pushBounded(outChunks, true, d));
          child.stderr?.on("data", (d: Buffer) => pushBounded(errChunks, false, d));

          const onAbort = () => {
            lease.cancelled = true;
            lease.leaseAliveAtFinish = false;
            requestKill();
          };
          if (disposed || lease.cancelled || lease.killedByLease || context.signal?.aborted) {
            onAbort();
          } else {
            context.signal?.addEventListener("abort", onAbort, { once: true });
          }

          const timeoutTimer = setTimeout(() => {
            timedOut = true;
            requestKill();
          }, input.checksTimeoutMs);
          timeoutTimer.unref?.();

          const cleanupTimers = () => {
            settled = true;
            infoFdDone = true;
            clearTimeout(timeoutTimer);
            if (startupFallbackTimer) {
              clearTimeout(startupFallbackTimer);
              startupFallbackTimer = null;
            }
            if (graceTimer) {
              clearTimeout(graceTimer);
              graceTimer = null;
            }
            if (
              infoStream &&
              "destroy" in infoStream &&
              typeof infoStream.destroy === "function"
            ) {
              try {
                infoStream.destroy();
              } catch {}
            }
            killActiveProcess = () => {};
            context.signal?.removeEventListener("abort", onAbort);
          };

          child.once("exit", (code, signal) => {
            signalGuard.markChildExit(code, signal);
            if (killRequested && !settled) {
              signalGuard.signalVerifiedSandbox("SIGKILL");
            }
          });

          child.once("error", (err) => {
            if (settled) return;
            cleanupTimers();
            resolveExec({
              exitCode: null,
              stdout: Buffer.concat(outChunks).toString("utf8"),
              stderr: err.message,
              timedOut,
              spawnError: err,
            });
          });

          child.once("close", (code) => {
            if (settled) return;
            cleanupTimers();
            resolveExec({
              exitCode: code,
              stdout: Buffer.concat(outChunks).toString("utf8"),
              stderr: Buffer.concat(errChunks).toString("utf8"),
              timedOut,
            });
          });
        });

        if (execResult.spawnError) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            errorCode: "bwrap-spawn-failed",
            errorMessage: execResult.spawnError.message,
          };
        }

        const verdict: RemoteCheckVerdict = {
          candidateSha: input.candidateSha,
          checkScriptSha256: actualCheckScriptSha256,
          lockfileSha256: actualLockfileSha256,
          workerArch: process.arch,
          workerNodeVersion: process.version,
          sandboxBootId,
          treeDigest,
          leaseAliveAtFinish:
            lease.leaseAliveAtFinish && !lease.killedByLease && !lease.cancelled,
          exitCode: execResult.exitCode,
          timedOut: execResult.timedOut,
          stdout: truncateUtf8Tail(execResult.stdout, REMOTE_CHECK_STREAM_CAP_BYTES),
          stderr: truncateUtf8Tail(execResult.stderr, REMOTE_CHECK_STREAM_CAP_BYTES),
          durationMs: Math.max(0, monotonicNowMs() - startMono),
        };

        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          verdict,
        };
      } catch (err) {
        const errorCode =
          err instanceof SymlinkForbiddenError
            ? err.code
            : "worker-check-error";
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          errorCode,
          errorMessage: (err as Error).message,
        };
      } finally {
        activeLeases.delete(input.leaseId);
        if (worktreeTouched) {
          await chmodWritableRecursiveForRemoval(ephemeralWorktree);
          await fsp.rm(ephemeralWorktree, { recursive: true, force: true }).catch(() => {});
        }
      }
    },

    "worker-pool.leaseRenew": async (
      input: { leaseId: string },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const sandboxBootId = await getSandboxBootId();
      if (!isSafeIdentifier(input.leaseId)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandbox_boot_id: sandboxBootId,
          alive: false,
        };
      }
      const lease = activeLeases.get(input.leaseId);
      if (!lease || lease.killedByLease || lease.cancelled) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandbox_boot_id: sandboxBootId,
          alive: false,
        };
      }
      lease.lastRenewMonoMs = monotonicNowMs();
      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        sandbox_boot_id: sandboxBootId,
        alive: true,
      };
    },

    "worker-pool.cancelCheck": async (
      input: { leaseId: string },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      if (!isSafeIdentifier(input.leaseId)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          cancelled: false,
        };
      }
      const lease = activeLeases.get(input.leaseId);
      if (!lease) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          cancelled: false,
        };
      }
      lease.cancelled = true;
      lease.leaseAliveAtFinish = false;
      lease.killProcessGroup();
      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        cancelled: true,
      };
    },

    // ── Phase 3A handlers (PLUG-486, §5.2, §6.1, §6.2, ADR-0070) ──

    "worker-pool.probeSandbox": async (
      input: { includeLoopbackCheck?: boolean },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const sandboxBootId = await getSandboxBootId();
      const includeLoopbackCheck = input.includeLoopbackCheck !== false;
      const probe = await (
        opts.probeSandboxDetailed ?? defaultProbeSandboxDetailed
      )({ includeLoopbackCheck });
      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        available: probe.available,
        ...(probe.code ? { code: probe.code } : {}),
        ...(probe.reason ? { reason: probe.reason } : {}),
        stderr: sanitizeStderr(probe.stderr || ""),
        sandboxBootId,
        loopbackIsolated: probe.loopbackIsolated,
      };
    },

    "worker-pool.prepareDelegation": async (
      input: {
        delegationId: number;
        taskKey: string;
        epoch: number;
        repoKey: string;
        baseSha: string;
        continueFromSha?: string;
        branchName: string;
        targetBranch?: string;
        cacheRoot?: string;
        leaseId?: string;
      },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const sandboxBootId = await getSandboxBootId();
      const effectiveLeaseId =
        input.leaseId ??
        (Number.isInteger(input.delegationId) &&
        input.delegationId >= 1 &&
        Number.isInteger(input.epoch) &&
        input.epoch >= 1
          ? formatDelegationLeaseId(input.delegationId, input.epoch)
          : "");
      if (
        !Number.isInteger(input.delegationId) ||
        input.delegationId < 1 ||
        !Number.isInteger(input.epoch) ||
        input.epoch < 1 ||
        !QUARANTINE_TASK_KEY_RE.test(input.taskKey) ||
        !SHA64_RE.test(input.repoKey) ||
        !SHA40_RE.test(input.baseSha) ||
        (input.continueFromSha !== undefined && !SHA40_RE.test(input.continueFromSha)) ||
        !isSafeBranchName(input.branchName) ||
        (input.targetBranch !== undefined && !isSafeBranchName(input.targetBranch)) ||
        !isSafeIdentifier(effectiveLeaseId)
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          sandboxBootId,
          errorCode: "invalid-prepare-input",
          errorMessage: "invalid prepareDelegation parameters",
        };
      }

      const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
      const workspacePath = resolveDelegationWorkspaceDir(
        cacheRoot,
        input.delegationId,
        input.epoch,
      );

      // Fail-closed: never overwrite an existing delegation workspace (§6.1 п.4(1))
      const alreadyExists = await fsp
        .lstat(workspacePath)
        .then(() => true)
        .catch(() => false);
      if (alreadyExists) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          sandboxBootId,
          errorCode: "workspace-already-exists",
          errorMessage: `delegation workspace ${input.delegationId}-a${input.epoch} already exists`,
        };
      }

      let created = false;
      try {
        await fsp.mkdir(dirname(workspacePath), { recursive: true });
        const bareRepo = await ensureBareCacheRepo(cacheRoot, input.repoKey);

        created = true;
        const cloneRes = await runCommandAsync("git", [
          "clone",
          "--shared",
          "--no-checkout",
          "-q",
          bareRepo,
          workspacePath,
        ]);
        if (cloneRes.exitCode !== 0) {
          throw Object.assign(
            new Error(cloneRes.stderr.trim() || "git clone --shared failed"),
            { code: "worktree-clone-failed" },
          );
        }

        const startSha = input.continueFromSha ?? input.baseSha;
        const coRes = await runCommandAsync("git", [
          "-C",
          workspacePath,
          "checkout",
          "-q",
          "-b",
          input.branchName,
          startSha,
        ]);
        if (coRes.exitCode !== 0) {
          throw Object.assign(
            new Error(coRes.stderr.trim() || "git checkout -b failed"),
            { code: "worktree-checkout-failed" },
          );
        }

        if (input.targetBranch) {
          const refRes = await runCommandAsync("git", [
            "-C",
            workspacePath,
            "update-ref",
            `refs/remotes/origin/${input.targetBranch}`,
            input.baseSha,
          ]);
          if (refRes.exitCode !== 0) {
            throw Object.assign(
              new Error(refRes.stderr.trim() || "git update-ref targetBranch failed"),
              { code: "worktree-base-ref-failed" },
            );
          }
        }

        // §6.1 п.4(5): unset remote.origin.url & remote.origin.pushurl;
        // exit code 5 (CONFIG_NOTHING_TO_UNSET) is expected and ignored.
        for (const key of ["remote.origin.url", "remote.origin.pushurl"]) {
          const unsetRes = await runCommandAsync("git", [
            "-C",
            workspacePath,
            "config",
            "--unset-all",
            key,
          ]);
          if (unsetRes.exitCode !== 0 && unsetRes.exitCode !== 5) {
            throw Object.assign(
              new Error(
                unsetRes.stderr.trim() ||
                  `git config --unset-all ${key} exited ${unsetRes.exitCode}`,
              ),
              { code: "worktree-config-failed" },
            );
          }
        }

        const gcRes = await runCommandAsync("git", [
          "-C",
          workspacePath,
          "config",
          "gc.auto",
          "0",
        ]);
        if (gcRes.exitCode !== 0) {
          throw Object.assign(
            new Error(gcRes.stderr.trim() || "git config gc.auto 0 failed"),
            { code: "worktree-config-failed" },
          );
        }

        const headRes = await runCommandAsync("git", [
          "-C",
          workspacePath,
          "rev-parse",
          "--verify",
          "HEAD^{commit}",
        ]);
        const headSha = headRes.stdout.trim();
        if (headRes.exitCode !== 0 || !SHA40_RE.test(headSha)) {
          throw Object.assign(
            new Error(headRes.stderr.trim() || "failed to resolve HEAD"),
            { code: "worktree-head-failed" },
          );
        }

        // §7.1 п.3 / §7.2 п.1–2 (PLUG-487): arm local monotonic delegation lease
        // with an additive per-delegation workerLease immediately upon materialization.
        const delKey = delegationEpochKey(input.delegationId, input.epoch);
        const workerLease =
          typeof context.experimental_retainWorker === "function"
            ? context.experimental_retainWorker()
            : null;
        activeDelegationLeases.set(delKey, {
          delegationId: input.delegationId,
          epoch: input.epoch,
          leaseId: effectiveLeaseId,
          workspacePath,
          cacheRoot,
          lastRenewMonoMs: monotonicNowMs(),
          fenced: false,
          expired: false,
          fencePromise: null,
          workerLease,
        });
        startLeaseWatchdog();

        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          workspacePath,
          headSha,
          branchName: input.branchName,
          sandboxBootId,
        };
      } catch (err) {
        if (created) {
          await chmodWritableRecursiveForRemoval(workspacePath).catch(() => {});
          await fsp
            .rm(workspacePath, { recursive: true, force: true })
            .catch(() => {});
        }
        const e = err as Error & { code?: string };
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          sandboxBootId,
          errorCode: e.code ?? "prepare-delegation-failed",
          errorMessage: sanitizeStderr(e.message || "prepareDelegation failed"),
        };
      }
    },

    "worker-pool.pullSnapshot": async (
      input: {
        pullId: string;
        delegationId: number;
        taskKey: string;
        epoch: number;
        baseSha: string;
        lastPulledSha?: string;
        bundleMaxBytes: number;
        cacheRoot?: string;
      },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      await sweepAbandonedTransfers();
      const sandboxBootId = await getSandboxBootId();
      if (
        !isSafeIdentifier(input.pullId) ||
        !Number.isInteger(input.delegationId) ||
        input.delegationId < 1 ||
        !Number.isInteger(input.epoch) ||
        input.epoch < 1 ||
        !QUARANTINE_TASK_KEY_RE.test(input.taskKey) ||
        !SHA40_RE.test(input.baseSha) ||
        (input.lastPulledSha !== undefined && !SHA40_RE.test(input.lastPulledSha))
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          hasBundle: false,
          sandboxBootId,
          errorCode: "invalid-pull-input",
          errorMessage: "invalid pullSnapshot parameters",
        };
      }

      const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
      const workspacePath = resolveDelegationWorkspaceDir(
        cacheRoot,
        input.delegationId,
        input.epoch,
      );
      const wsExists = await fsp
        .lstat(workspacePath)
        .then((st) => st.isDirectory())
        .catch(() => false);
      if (!wsExists) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          hasBundle: false,
          sandboxBootId,
          errorCode: "workspace-not-found",
          errorMessage: `delegation workspace ${input.delegationId}-a${input.epoch} not found`,
        };
      }

      // Hardened git flags: workspace is agent-writable inside `bwrap`, while
      // `host.ts` runs outside `bwrap`; disable fsmonitor and hooks so a tampered
      // `.git/config` cannot execute arbitrary code on the worker host.
      const safeWsGit = [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        workspacePath,
      ] as const;

      const headRes = await runCommandAsync("git", [
        ...safeWsGit,
        "rev-parse",
        "--verify",
        "HEAD^{commit}",
      ]);
      const headSha = headRes.stdout.trim();
      if (headRes.exitCode !== 0 || !SHA40_RE.test(headSha)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          hasBundle: false,
          sandboxBootId,
          errorCode: "workspace-head-failed",
          errorMessage: sanitizeStderr(headRes.stderr || "cannot read HEAD"),
        };
      }

      const branchRes = await runCommandAsync("git", [
        ...safeWsGit,
        "symbolic-ref",
        "--short",
        "HEAD",
      ]);
      const branchName =
        branchRes.exitCode === 0 && branchRes.stdout.trim()
          ? branchRes.stdout.trim()
          : null;

      // §6.2 п.2: dirty status with PLUG-250 untracked `node_modules` exclusion
      const statusRes = await runCommandAsync("git", [
        ...safeWsGit,
        "status",
        "--porcelain",
      ]);
      const dirtyPaths: string[] = [];
      if (statusRes.exitCode === 0) {
        for (const rawLine of statusRes.stdout.split("\n")) {
          const line = rawLine.replace(/\r$/, "");
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (trimmed.startsWith("?? ")) {
            const f = trimmed.slice(3).replace(/\/$/, "");
            if (f === "node_modules" || f.endsWith("/node_modules")) continue;
          }
          const pathPart = line.length >= 3 ? line.slice(3).trim() : trimmed;
          dirtyPaths.push(pathPart || trimmed);
        }
      }
      const dirty = dirtyPaths.length > 0;
      const dirtyTruncated = dirtyPaths.length > REMOTE_DIRTY_FILES_CAP;
      const dirtyFiles = dirtyPaths.slice(0, REMOTE_DIRTY_FILES_CAP);

      const expectedPrev = input.lastPulledSha ?? input.baseSha;
      if (headSha === expectedPrev) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          hasBundle: false,
          headSha,
          branchName,
          dirty,
          dirtyFiles,
          dirtyTruncated,
          totalBytes: 0,
          totalSha256: null,
          sandboxBootId,
        };
      }

      // Determine bundle exclusion anchor (§6.2 п.2)
      let anchor: string | null = null;
      if (input.lastPulledSha) {
        const anc = await runCommandAsync("git", [
          ...safeWsGit,
          "merge-base",
          "--is-ancestor",
          input.lastPulledSha,
          "HEAD",
        ]);
        if (anc.exitCode === 0) {
          anchor = input.lastPulledSha;
        }
      }
      if (!anchor) {
        const baseAnc = await runCommandAsync("git", [
          ...safeWsGit,
          "merge-base",
          "--is-ancestor",
          input.baseSha,
          "HEAD",
        ]);
        if (baseAnc.exitCode === 0) {
          anchor = input.baseSha;
        }
      }

      const pullsDir = resolve(context.experimental_paths.tempDir, "pulls");
      await fsp.mkdir(pullsDir, { recursive: true });
      const tmpBundle = assertPathInsideDir(
        pullsDir,
        join(pullsDir, `${input.pullId}.bundle`),
        "pull bundle",
      );
      const prevSession = pulls.get(input.pullId);
      if (prevSession) {
        pulls.delete(input.pullId);
        await fsp.rm(prevSession.path, { force: true }).catch(() => {});
      }

      const bundleArgs = [
        ...safeWsGit,
        "bundle",
        "create",
        "-",
        "HEAD",
        ...(anchor ? ["--not", anchor] : []),
      ];

      let fh: fsp.FileHandle | null = null;
      let totalBytes = 0;
      let exceeded = false;
      const sha = createHash("sha256");
      const stderrChunks: Buffer[] = [];

      try {
        fh = await fsp.open(tmpBundle, "w", 0o600);
        const child = spawn("git", bundleArgs, {
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d));
        const exitPromise = new Promise<number | null>((resExit, rejExit) => {
          child.once("error", rejExit);
          child.once("close", (code) => resExit(code));
        });
        exitPromise.catch(() => {});

        try {
          for await (const raw of child.stdout!) {
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            totalBytes += buf.length;
            if (totalBytes > input.bundleMaxBytes) {
              exceeded = true;
              try {
                child.kill("SIGTERM");
              } catch {}
              break;
            }
            sha.update(buf);
            await fh.write(buf);
          }
        } finally {
          if (exceeded && child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }

        const exitCode = await exitPromise;
        await fh.close();
        fh = null;

        if (exceeded) {
          await fsp.rm(tmpBundle, { force: true }).catch(() => {});
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            hasBundle: false,
            headSha,
            branchName,
            dirty,
            dirtyFiles,
            dirtyTruncated,
            sandboxBootId,
            errorCode: "bundle-too-large",
            errorMessage: `pull bundle exceeds quota ${input.bundleMaxBytes} bytes`,
          };
        }

        if (exitCode !== 0) {
          await fsp.rm(tmpBundle, { force: true }).catch(() => {});
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            ok: false,
            hasBundle: false,
            headSha,
            branchName,
            dirty,
            dirtyFiles,
            dirtyTruncated,
            sandboxBootId,
            errorCode: "pull-bundle-create-failed",
            errorMessage: sanitizeStderr(
              Buffer.concat(stderrChunks).toString("utf8") ||
                `git bundle create exited ${exitCode}`,
            ),
          };
        }

        const totalSha256 = sha.digest("hex");
        pulls.set(input.pullId, {
          path: tmpBundle,
          totalBytes,
          lastAccessMonoMs: monotonicNowMs(),
        });
        ensureTransferSweepTimer();

        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          hasBundle: true,
          pullId: input.pullId,
          headSha,
          branchName,
          bundleRef: "HEAD",
          dirty,
          dirtyFiles,
          dirtyTruncated,
          totalBytes,
          totalSha256,
          sandboxBootId,
        };
      } catch (err) {
        if (fh) await fh.close().catch(() => {});
        await fsp.rm(tmpBundle, { force: true }).catch(() => {});
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          hasBundle: false,
          headSha,
          branchName,
          dirty,
          dirtyFiles,
          dirtyTruncated,
          sandboxBootId,
          errorCode: "pull-bundle-create-failed",
          errorMessage: sanitizeStderr((err as Error).message),
        };
      }
    },

    "worker-pool.pullBundleChunk": async (
      input: { pullId: string; offset: number; maxBytes: number },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      await sweepAbandonedTransfers();
      if (
        !isSafeIdentifier(input.pullId) ||
        !Number.isInteger(input.offset) ||
        input.offset < 0 ||
        !Number.isInteger(input.maxBytes) ||
        input.maxBytes < 1 ||
        input.maxBytes > BUNDLE_CHUNK_BYTES
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          offset: input.offset,
          dataBase64: "",
          eof: true,
          errorCode: "invalid-pull-chunk-input",
          errorMessage: "invalid pullBundleChunk parameters",
        };
      }

      const session = pulls.get(input.pullId);
      if (!session) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          offset: input.offset,
          dataBase64: "",
          eof: true,
          errorCode: "pull-session-not-found",
          errorMessage: `pull session ${input.pullId} not found`,
        };
      }
      session.lastAccessMonoMs = monotonicNowMs();

      if (input.offset >= session.totalBytes) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          offset: input.offset,
          dataBase64: "",
          eof: true,
        };
      }

      const toRead = Math.min(input.maxBytes, session.totalBytes - input.offset);
      const buf = Buffer.allocUnsafe(toRead);
      let fh: fsp.FileHandle | null = null;
      try {
        fh = await fsp.open(session.path, "r");
        const { bytesRead } = await fh.read(buf, 0, toRead, input.offset);
        const eof = input.offset + bytesRead >= session.totalBytes;
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: true,
          offset: input.offset,
          dataBase64: buf.subarray(0, bytesRead).toString("base64"),
          eof,
        };
      } catch (err) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          ok: false,
          offset: input.offset,
          dataBase64: "",
          eof: true,
          errorCode: "pull-chunk-read-failed",
          errorMessage: sanitizeStderr((err as Error).message),
        };
      } finally {
        if (fh) await fh.close().catch(() => {});
      }
    },

    "worker-pool.pullBundleClose": async (
      input: { pullId: string },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      if (!isSafeIdentifier(input.pullId)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          closed: false,
        };
      }
      const session = pulls.get(input.pullId);
      if (!session) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          closed: false,
        };
      }
      pulls.delete(input.pullId);
      await fsp.rm(session.path, { force: true }).catch(() => {});
      if (transfers.size === 0 && pulls.size === 0 && transferSweepTimer) {
        clearInterval(transferSweepTimer);
        transferSweepTimer = null;
      }
      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        closed: true,
      };
    },

    "worker-pool.cleanupDelegation": async (
      input: { delegationId: number; epoch: number; cacheRoot?: string },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      if (
        !Number.isInteger(input.delegationId) ||
        input.delegationId < 1 ||
        !Number.isInteger(input.epoch) ||
        input.epoch < 1
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          removed: false,
          alreadyGone: false,
          killedPids: [],
          errorMessage: "invalid delegationId or epoch",
        };
      }
      try {
        const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
        const workspacePath = resolveDelegationWorkspaceDir(
          cacheRoot,
          input.delegationId,
          input.epoch,
        );
        const markerPath = resolveDelegationFenceMarkerPath(
          cacheRoot,
          input.delegationId,
          input.epoch,
        );
        const key = delegationEpochKey(input.delegationId, input.epoch);

        // §8.2 п.2 (PLUG-487): close any local delegation lease and pre-kill residual
        // processes under `<workspacePath>` before removing the directory.
        fencedDelegationEpochs.add(key);
        const inFlightFence = fenceInFlight.get(key);
        if (inFlightFence) {
          await inFlightFence.catch(() => {});
        }
        const existingLease = activeDelegationLeases.get(key);
        if (existingLease) {
          existingLease.fenced = true;
          const wl = existingLease.workerLease;
          existingLease.workerLease = null;
          if (wl) {
            await wl.dispose().catch(() => {});
          }
          activeDelegationLeases.delete(key);
          stopLeaseWatchdogIfEmpty();
        }

        let killedPids: number[] = [];
        try {
          const killed = await killCwdProcesses({
            directories: [workspacePath],
            graceMs: killGraceMs,
          });
          killedPids = killed
            .map((p) => p.pid)
            .filter((pid) => Number.isInteger(pid) && pid > 0);
        } catch {
          killedPids = [];
        }

        const postKillFence = fenceInFlight.get(key);
        if (postKillFence) {
          await postKillFence.catch(() => {});
        }
        // Remove fence marker (if present)
        await fsp.rm(markerPath, { force: true }).catch(() => {});

        const existed = await fsp
          .lstat(workspacePath)
          .then(() => true)
          .catch(() => false);
        if (!existed) {
          return {
            protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
            removed: false,
            alreadyGone: true,
            killedPids,
          };
        }
        await chmodWritableRecursiveForRemoval(workspacePath).catch(() => {});
        await fsp.rm(workspacePath, { recursive: true, force: true });
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          removed: true,
          alreadyGone: false,
          killedPids,
        };
      } catch (err) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          removed: false,
          alreadyGone: false,
          killedPids: [],
          errorMessage: sanitizeStderr((err as Error).message),
        };
      }
    },

    // ── Phase 3B handlers (PLUG-487, §7.1–§7.2, ADR-0071) ──

    "worker-pool.renewDelegationLease": async (
      input: {
        delegationId: number;
        epoch: number;
        leaseId: string;
        cacheRoot?: string;
      },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const sandboxBootId = await getSandboxBootId();
      if (
        !Number.isInteger(input.delegationId) ||
        input.delegationId < 1 ||
        !Number.isInteger(input.epoch) ||
        input.epoch < 1 ||
        !isSafeIdentifier(input.leaseId)
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: false,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: "lease-mismatch",
        };
      }

      const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
      const workspacePath = resolveDelegationWorkspaceDir(
        cacheRoot,
        input.delegationId,
        input.epoch,
      );
      const markerPath = resolveDelegationFenceMarkerPath(
        cacheRoot,
        input.delegationId,
        input.epoch,
      );
      const key = delegationEpochKey(input.delegationId, input.epoch);

      const markerExists = await fsp
        .lstat(markerPath)
        .then(() => true)
        .catch(() => false);
      if (fencedDelegationEpochs.has(key) || markerExists) {
        fencedDelegationEpochs.add(key);
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: true,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: expiredDelegationEpochs.has(key)
            ? "lease-expired"
            : "epoch-fenced",
        };
      }

      const wsExists = await fsp
        .lstat(workspacePath)
        .then((st) => st.isDirectory())
        .catch(() => false);
      if (!wsExists) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: false,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: "workspace-missing",
        };
      }

      // Re-check after `await fsp.lstat(workspacePath)` to prevent TOCTOU
      // resurrection of a fenced epoch and leaking `workerLease` (PLUG-487).
      if (fencedDelegationEpochs.has(key)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: true,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: expiredDelegationEpochs.has(key)
            ? "lease-expired"
            : "epoch-fenced",
        };
      }

      let lease = activeDelegationLeases.get(key);
      if (!lease) {
        // Restore local delegation lease after worker process restart while
        // persistent `dataDir` workspace is live and unfenced (§7.2 п.3).
        const workerLease =
          typeof context.experimental_retainWorker === "function"
            ? context.experimental_retainWorker()
            : null;
        lease = {
          delegationId: input.delegationId,
          epoch: input.epoch,
          leaseId: input.leaseId,
          workspacePath,
          cacheRoot,
          lastRenewMonoMs: monotonicNowMs(),
          fenced: false,
          expired: false,
          fencePromise: null,
          workerLease,
        };
        activeDelegationLeases.set(key, lease);
        startLeaseWatchdog();
      } else if (lease.fenced) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: true,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: lease.expired ? "lease-expired" : "epoch-fenced",
        };
      } else if (lease.leaseId !== input.leaseId) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: false,
          processesAlive: false,
          activeProcesses: 0,
          errorCode: "lease-mismatch",
        };
      } else {
        lease.lastRenewMonoMs = monotonicNowMs();
      }

      let activeProcesses = 0;
      try {
        const procs = await listCwdProcesses([workspacePath]);
        activeProcesses = procs.length;
      } catch {
        activeProcesses = 0;
      }

      if (lease.fenced || fencedDelegationEpochs.has(key)) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          sandboxBootId,
          alive: false,
          fenced: true,
          processesAlive: false,
          activeProcesses: 0,
          errorCode:
            lease.expired || expiredDelegationEpochs.has(key)
              ? "lease-expired"
              : "epoch-fenced",
        };
      }

      return {
        protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
        sandboxBootId,
        alive: true,
        fenced: false,
        processesAlive: activeProcesses > 0,
        activeProcesses,
      };
    },

    "worker-pool.fenceDelegation": async (
      input: {
        delegationId: number;
        epoch: number;
        leaseId?: string;
        reason?: string;
        cacheRoot?: string;
      },
      context: ExperimentalHostRpcContext,
    ) => {
      await ensureActivated(context);
      const sandboxBootId = await getSandboxBootId();
      if (
        !Number.isInteger(input.delegationId) ||
        input.delegationId < 1 ||
        !Number.isInteger(input.epoch) ||
        input.epoch < 1 ||
        (input.leaseId !== undefined && !isSafeIdentifier(input.leaseId))
      ) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          fenced: false,
          killedPids: [],
          sandboxBootId,
          errorMessage: "invalid fenceDelegation parameters",
        };
      }
      try {
        const cacheRoot = resolveCacheRoot(input.cacheRoot, context);
        const workspacePath = resolveDelegationWorkspaceDir(
          cacheRoot,
          input.delegationId,
          input.epoch,
        );
        const key = delegationEpochKey(input.delegationId, input.epoch);
        const existing = activeDelegationLeases.get(key);
        const effectiveLeaseId =
          input.leaseId ??
          existing?.leaseId ??
          formatDelegationLeaseId(input.delegationId, input.epoch);
        const killedPids = await fenceLocalDelegation({
          delegationId: input.delegationId,
          epoch: input.epoch,
          cacheRoot,
          workspacePath,
          leaseId: effectiveLeaseId,
          reason: input.reason ?? "rpc-fenced",
        });
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          fenced: true,
          killedPids,
          sandboxBootId,
        };
      } catch (err) {
        return {
          protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
          fenced: false,
          killedPids: [],
          sandboxBootId,
          errorMessage: sanitizeStderr((err as Error).message),
        };
      }
    },
  };

  return {
    handlers,
    dispose,
    getSandboxBootId,
    isRetained: () => retainedLease !== null || activeDelegationLeases.size > 0,
    sweepAbandonedTransfers,
    getActiveDelegationLeaseCount: () => activeDelegationLeases.size,
  };
}

const defaultRuntime = createWorkerHostRuntime();

export default experimental_defineHostEntry({
  contract: workerPoolHostContract,
  handlers: defaultRuntime.handlers,
  dispose: defaultRuntime.dispose,
});

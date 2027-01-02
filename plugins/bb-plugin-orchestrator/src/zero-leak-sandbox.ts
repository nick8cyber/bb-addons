/**
 * Zero-Leak Snapshot Sandbox runtime (orchestrator-zero-leak.md §3.1,
 * §3.2 п.1–2, PLUG-460): preflight probe, one-shot snapshot, bwrap launch
 * and the fail-closed patch return pipeline.
 *
 * Every filesystem and subprocess operation here is asynchronous
 * (`node:fs/promises`, `execFile`/`spawn`) — §24.1 forbids sync calls in
 * this module. Nothing here flips `ZERO_LEAK_SANDBOX_AVAILABLE`.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { hostname } from "node:os";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import type { Policy } from "./policy.js";
import { openPrivateGitCopy, trustedGitEnv } from "./trusted-git.js";
import type { RouteHoldScope } from "./migrations.js";
import { effectiveRouteTrust, zeroLeakSandboxImplemented } from "./zero-leak-gate.js";
import {
  directMatch,
  matchesConfidentialPath,
  normalizeGlob,
} from "./zero-leak-glob.js";

export { matchesConfidentialPath } from "./zero-leak-glob.js";
import {
  type DlpRedactionEngine,
  type StderrSinks,
  emitSanitizedStderr,
  extractSafeGitPatch,
  sanitizeStderr,
  secondaryDlpScan,
  validatePatchSymlinks,
} from "./zero-leak-dlp.js";
import {
  type ParsedDiffFile,
  affectedPatchPaths,
  applyDiffToSnapshot,
  parseUnifiedDiff,
  validRelativePatchPath,
} from "./zero-leak-diff.js";
import {
  type EgressSecurityEvent,
  type EgressTrustLevel,
  filterOutboundResponse,
} from "./zero-leak-egress.js";
import {
  matchesBuiltinClosedPath,
  redactPublicText,
  scanPublicText,
} from "./public-egress.js";
import {
  MAX_REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
  MIN_REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
  REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
  WORKER_POOL_PROTOCOL_VERSION,
} from "./worker-pool-contract.js";
import {
  WORKER_POOL_RPC_TIMEOUTS,
  type WorkerPoolHealth,
} from "./worker-pool.js";

// ── Constants (§3.2 п.1–2) ──────────────────────────────────────────

export const SANDBOX_UNAVAILABLE_HOLD_MS = 86_400_000;
export const SANDBOX_UNAVAILABLE_REASON_PREFIX = "sandbox-unavailable:";
export const SANDBOX_PRLIMIT_NPROC = 64;
export const SANDBOX_PRLIMIT_AS = 4294967296;
export const SANDBOX_PRLIMIT_CPU = 1200;
export const SANDBOX_WORKSPACE = "/workspace";
export const SANDBOX_PATH_ENV = "/usr/local/bin:/usr/bin:/bin";

export const LOCK_FILE_PATTERNS = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "npm-shrinkwrap.json",
] as const;
export const SOURCE_MAP_PATTERNS = ["*.map"] as const;
export const CACHE_DIR_PATTERNS = [
  ".pytest_cache",
  ".mypy_cache",
  ".next",
  "node_modules/.cache",
] as const;
export const NO_MOUNT_CACHES = [
  "~/.npm",
  "~/.cache",
  "~/.yarn",
  "~/.pnpm-store",
  "~/.cargo/registry",
  "~/.cache/pip",
] as const;
/** §3.1 п.1: secret env files are cleaned; templates such as
 * `.env.example` stay unless `confidentialPaths` names them. */
export const SECRET_ENV_FILES = [".env", ".env.local", ".env.production"] as const;
const PACKAGE_MANAGER_CONFIGS = [".npmrc", ".yarnrc.yml"] as const;

const SANDBOX_GIT_NAME = "BB Sandbox Agent";
const SANDBOX_GIT_EMAIL = "sandbox@localhost";
const SANDBOX_COMMIT_MESSAGE = "sandbox root snapshot";
const NEUTRAL_DATE = "1970-01-01T00:00:00Z";
const NORMALIZED_MTIME = "1970-01-01T00:00:00.000Z";
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const MAX_STDOUT_BYTES = 10 * 1024 * 1024;
const MAX_RAW_STDERR_BYTES = 1024 * 1024;

// ── Small async helpers ─────────────────────────────────────────────

export interface CmdResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

export type SandboxRunCmd = (
  bin: string,
  args: readonly string[],
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<CmdResult>;

/** Spawn with bounded capture; never throws — failures come back as data. */
function runCmd(
  bin: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    input?: string | Buffer;
    maxStdoutBytes?: number;
  } = {},
): Promise<CmdResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? safeEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: (error as Error).message,
      });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let spawnError: string | undefined;
    const maxOut = opts.maxStdoutBytes ?? MAX_STDOUT_BYTES;
    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes >= maxOut) return;
      out.push(chunk.subarray(0, maxOut - outBytes));
      outBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes >= MAX_RAW_STDERR_BYTES) return;
      err.push(chunk.subarray(0, MAX_RAW_STDERR_BYTES - errBytes));
      errBytes += chunk.length;
    });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;
    child.on("error", (error) => {
      spawnError = error.message;
    });
    child.stdin.on("error", () => undefined);
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** Git env with no inherited GIT_* overrides and no system/global config. */
function safeEnv(): NodeJS.ProcessEnv {
  return trustedGitEnv();
}

const SAFE_GIT_CONFIG = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.quotePath=true",
  "-c", "commit.gpgSign=false",
  "-c", "diff.external=",
] as const;

async function git(
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string | Buffer; cwd?: string } = {},
): Promise<CmdResult> {
  return runCmd("git", [...SAFE_GIT_CONFIG, ...args], {
    env: opts.env ?? safeEnv(),
    ...(opts.input === undefined ? {} : { input: opts.input }),
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
  });
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function confidentialExcludeArgs(patterns: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of patterns) {
    const glob = normalizeGlob(raw);
    if (!glob) continue;
    out.push(`:(glob,exclude)${glob}`, `:(glob,exclude)${glob}/**`);
  }
  return out;
}

const LOCK_AND_MAP_EXCLUDES = [
  ...LOCK_FILE_PATTERNS.flatMap((name) => [`:(exclude)${name}`, `:(exclude)*/${name}`]),
  ":(exclude)*.map",
  ":(exclude)*/*.map",
];
const CACHE_EXCLUDES = CACHE_DIR_PATTERNS.flatMap((dir) => [
  `:(glob,exclude)${dir}/**`,
  `:(glob,exclude)**/${dir}/**`,
]);
const SECRET_ENV_EXCLUDES = SECRET_ENV_FILES.flatMap((name) => [
  `:(glob,exclude)${name}`,
  `:(glob,exclude)**/${name}`,
]);

function isLockFile(relPath: string): boolean {
  return (LOCK_FILE_PATTERNS as readonly string[]).includes(path.posix.basename(relPath));
}

function isSourceMap(relPath: string): boolean {
  return relPath.endsWith(".map");
}

function isSecretEnvFile(relPath: string): boolean {
  return (SECRET_ENV_FILES as readonly string[]).includes(path.posix.basename(relPath));
}

function cacheMatch(relPath: string): boolean {
  const padded = `/${relPath}/`;
  return CACHE_DIR_PATTERNS.some((dir) => padded.includes(`/${dir}/`));
}

// ── Preflight probe (§3.1 п.3, §3.2 п.1) ────────────────────────────

export type SandboxProbeResult =
  | { available: true }
  | {
      available: false;
      code: "sandbox-unavailable";
      reason: string;
      stderr: string;
    };

export interface HostSystemDirs {
  lib64: boolean;
  etcAlternatives: boolean;
}

/** Optional read-only system directories present on this host. */
export async function detectHostSystemDirs(): Promise<HostSystemDirs> {
  const [lib64, etcAlternatives] = await Promise.all([
    isDirectory("/lib64"),
    isDirectory("/etc/alternatives"),
  ]);
  return { lib64, etcAlternatives };
}

/** The single canonical probe vector; `/lib64` only when it exists. */
export function buildSandboxProbeArgs(opts: { lib64?: boolean } = {}): string[] {
  return [
    "--unshare-all",
    "--die-with-parent",
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib",
    ...(opts.lib64 ? ["--ro-bind", "/lib64", "/lib64"] : []),
    "--proc", "/proc",
    "--dev", "/dev",
    "--",
    "true",
  ];
}

export interface SandboxHoldStore {
  hold(group: string, until: number, reason: string, scope?: RouteHoldScope): void;
  unhold(group: string, reasonPrefix: string, scope?: RouteHoldScope): boolean;
}

export interface ProbeSandboxOptions {
  bwrapBin?: string;
  timeoutMs?: number;
  runCmd?: SandboxRunCmd;
  /** Test seam; defaults to an async `/lib64` check. */
  lib64?: boolean;
  /** With `store` + `routeKey`: hold on failure, prefix-unhold on success
   * — both strictly in the `sandbox` scope. */
  store?: SandboxHoldStore;
  routeKey?: string | readonly string[];
  now?: number;
}

function probeFailureReason(result: CmdResult): string {
  const text = result.stderr;
  if (result.spawnError) return "bwrap is not available on the host";
  if (result.timedOut) return "preflight probe timed out";
  if (/setting up uid map|creating new namespace failed|Permission denied/i.test(text)) {
    return "unprivileged userns restricted";
  }
  if (/RTM_NEWADDR|loopback/i.test(text)) return "network namespace restricted";
  return `preflight probe failed (exit ${result.exitCode ?? result.signal ?? "unknown"})`;
}

/** Boevoy preflight: the canonical bwrap vector must exit 0 in time. */
export async function probeSandbox(
  opts: ProbeSandboxOptions = {},
): Promise<SandboxProbeResult> {
  const lib64 = opts.lib64 ?? (await isDirectory("/lib64"));
  const args = buildSandboxProbeArgs({ lib64 });
  const runner = opts.runCmd ?? ((bin, a, o) => runCmd(bin, a, o));
  const result = await runner(opts.bwrapBin ?? "bwrap", args, {
    timeoutMs: opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    env: { PATH: SANDBOX_PATH_ENV },
  });
  const probe: SandboxProbeResult =
    result.exitCode === 0 && !result.timedOut && !result.spawnError
      ? { available: true }
      : {
          available: false,
          code: "sandbox-unavailable",
          reason: probeFailureReason(result),
          stderr: sanitizeStderr(result.stderr || result.spawnError || ""),
        };
  if (opts.store && opts.routeKey !== undefined) {
    const keys = typeof opts.routeKey === "string" ? [opts.routeKey] : [...opts.routeKey];
    applySandboxHolds(opts.store, keys, probe, opts.now ?? Date.now());
  }
  return probe;
}

function applySandboxHolds(
  store: SandboxHoldStore,
  routeKeys: readonly string[],
  probe: SandboxProbeResult,
  now: number,
): void {
  for (const key of routeKeys) {
    if (probe.available) {
      store.unhold(key, SANDBOX_UNAVAILABLE_REASON_PREFIX, "sandbox");
    } else {
      store.hold(
        key,
        now + SANDBOX_UNAVAILABLE_HOLD_MS,
        `${SANDBOX_UNAVAILABLE_REASON_PREFIX} ${probe.reason}`,
        "sandbox",
      );
    }
  }
}

/** Hold (or lift by prefix) `sandbox-unavailable:` on every public route
 * of the policy — only in the `sandbox` scope, so the quota hold of the
 * same key (and its original TTL) is never overwritten or lifted. */
export function syncSandboxRouteHolds(
  store: SandboxHoldStore,
  policy: Pick<Policy, "routes"> | null | undefined,
  probe: SandboxProbeResult,
  now: number = Date.now(),
): string[] {
  const routes = Object.entries(policy?.routes ?? {})
    .filter(([, route]) => effectiveRouteTrust(route).trust === "public")
    .map(([name]) => name);
  applySandboxHolds(store, routes, probe, now);
  return routes;
}

// ── Preflight state for the launch gate (§33.0 п.3, §3.2 п.1) ───────

/** Which hold scopes the route admission reads: only `quota` while the
 * sandbox is not active (a `sandbox` hold is diagnostics there and never
 * blocks a `publicProjects` route), both in `snapshot-sandbox` mode. */
export function admissionHoldScope(
  implemented: boolean = zeroLeakSandboxImplemented(),
): RouteHoldScope | undefined {
  return implemented ? undefined : "quota";
}

interface SandboxProbeState {
  result: SandboxProbeResult;
  at: number;
}

let sandboxProbeState: SandboxProbeState | null = null;
/** The host a launch will run on. `targetHostId` unset — no remote host
 * (the plugin host / project default); `unresolved` — the launch host
 * could not be read, so it cannot be verified (fail-closed). */
export interface SandboxProbeTarget {
  targetHostId?: string | null;
  unresolved?: boolean;
  /** BB project identifier for the `allowRemoteWorkers` fail-closed gate (§5.2). */
  projectId?: string | null;
  /** `true` at launch admission (`preSpawnGate`/`sandboxAdmission`) to bypass selection cache (§5.3). */
  bypassCache?: boolean;
}

export type SandboxProber = (target: SandboxProbeTarget) => Promise<SandboxProbeResult>;

export type RemoteSandboxProber = (target: {
  hostId: string;
  projectId: string | null;
  bypassCache: boolean;
}) => Promise<SandboxProbeResult>;

export interface ProbeSandboxForTargetOptions {
  remoteProber?: RemoteSandboxProber | null;
}

let sandboxProber: SandboxProber | null = null;
let registeredLocalHostId: string | null = null;

/** Reason prefix of the fail-closed result for an unverifiable host. */
export const SANDBOX_REMOTE_HOST_REASON_PREFIX =
  "sandbox-unavailable: cannot verify bwrap preflight on remote host";

/** `true` when the target is a host other than the plugin's own (or
 * cannot be resolved): the local bwrap says nothing about it. */
export function isRemoteSandboxTarget(
  target: SandboxProbeTarget | null | undefined,
  localHostId: string | null | undefined,
): boolean {
  if (target?.unresolved) return true;
  const wanted = target?.targetHostId?.trim();
  if (!wanted) return false;
  const local = localHostId?.trim();
  return !local || local !== wanted;
}

/**
 * Create a remote `bb.host` sandbox prober backed by `WorkerPoolHealth` (§5.2–§5.3, ADR-0070).
 *
 * Enforces the triple fail-closed gate before any RPC:
 * 1) non-empty `hostId`;
 * 2) `allowRemoteWorkers[projectId] === true` from accepted `plugin_meta` copy (0 RPC otherwise);
 * 3) `workerPool.enabled === true`, available `hostClient`, and enabled node in accepted `workerPool.nodes`.
 *
 * Supports monotonic 30–60 s selection cache (`bypassCache !== true`) bound to
 * `(hostId, sandboxBootId)`, live preflight (`bypassCache === true`), and per-node
 * failure isolation via `reportNodeFailure` without touching global `route_holds`.
 */
export function createRemoteSandboxProber(
  workerPoolHealth: Pick<
    WorkerPoolHealth,
    | "getConfig"
    | "getHostClient"
    | "isProjectAllowed"
    | "getNodeByHostId"
    | "getCachedSandboxProbe"
    | "setCachedSandboxProbe"
    | "invalidateSandboxProbeCache"
    | "reportNodeFailure"
  >,
  opts: { cacheTtlMs?: number } = {},
): RemoteSandboxProber {
  const rawTtl = opts.cacheTtlMs ?? REMOTE_SANDBOX_PROBE_CACHE_TTL_MS;
  const cacheTtlMs = Math.min(
    MAX_REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
    Math.max(MIN_REMOTE_SANDBOX_PROBE_CACHE_TTL_MS, Math.trunc(rawTtl)),
  );

  return async (target): Promise<SandboxProbeResult> => {
    const hostId = target.hostId.trim();
    if (!hostId) {
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: `${SANDBOX_REMOTE_HOST_REASON_PREFIX} (unresolved)`,
        stderr: "",
      };
    }

    // Gate 1: per-project `allowRemoteWorkers` fail-closed gate (0 RPC)
    if (!workerPoolHealth.isProjectAllowed(target.projectId)) {
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: "remote-workers-disallowed-for-project",
        stderr: "",
      };
    }

    // Gate 2: accepted `workerPool.enabled`, `hostClient`, and accepted `workerPool.nodes` whitelist (0 RPC)
    const cfg = workerPoolHealth.getConfig();
    const client = workerPoolHealth.getHostClient();
    const lookup = workerPoolHealth.getNodeByHostId(hostId);
    if (
      !cfg.enabled ||
      !client ||
      !lookup ||
      !lookup.node.enabled ||
      lookup.state === "disabled"
    ) {
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: `${SANDBOX_REMOTE_HOST_REASON_PREFIX} ${hostId}`,
        stderr: "",
      };
    }

    // Selection cache (30–60 s monotonic, bound to (hostId, sandboxBootId))
    if (!target.bypassCache) {
      const cached = workerPoolHealth.getCachedSandboxProbe(hostId, cacheTtlMs);
      if (cached) return cached;
    }

    let res: {
      protocolVersion: number;
      available: boolean;
      code?: "sandbox-unavailable";
      reason?: string;
      stderr: string;
      sandboxBootId: string;
      loopbackIsolated: boolean;
    };
    try {
      res = await client.call(
        "worker-pool.probeSandbox",
        { includeLoopbackCheck: true },
        {
          hostId,
          timeoutMs: WORKER_POOL_RPC_TIMEOUTS.probeSandboxMs,
        },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const reason = `remote-probe-error: ${msg || "rpc failed"}`;
      workerPoolHealth.invalidateSandboxProbeCache(hostId);
      workerPoolHealth.reportNodeFailure(lookup.node.id, reason);
      return {
        available: false,
        code: "sandbox-unavailable",
        reason,
        stderr: sanitizeStderr(msg),
      };
    }

    if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
      const reason = `protocol-version-mismatch: got ${res.protocolVersion}, expected ${WORKER_POOL_PROTOCOL_VERSION}`;
      workerPoolHealth.invalidateSandboxProbeCache(hostId);
      workerPoolHealth.reportNodeFailure(lookup.node.id, reason);
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: "protocol-version-mismatch",
        stderr: "",
      };
    }

    const respBootId = typeof res.sandboxBootId === "string" ? res.sandboxBootId.trim() : "";
    if (!respBootId) {
      const reason = "invalid-sandbox-boot-id";
      workerPoolHealth.invalidateSandboxProbeCache(hostId);
      workerPoolHealth.reportNodeFailure(lookup.node.id, reason);
      return {
        available: false,
        code: "sandbox-unavailable",
        reason,
        stderr: sanitizeStderr(res.stderr || ""),
      };
    }

    if (lookup.sandboxBootId && respBootId !== lookup.sandboxBootId) {
      const reason = "sandbox-boot-id-changed";
      workerPoolHealth.invalidateSandboxProbeCache(hostId);
      workerPoolHealth.reportNodeFailure(lookup.node.id, reason);
      return {
        available: false,
        code: "sandbox-unavailable",
        reason,
        stderr: sanitizeStderr(res.stderr || ""),
      };
    }

    if (!res.available || res.loopbackIsolated !== true) {
      const reason =
        res.loopbackIsolated !== true && (res.available || !res.reason)
          ? "loopback-isolation-failed"
          : res.reason || "sandbox-unavailable";
      workerPoolHealth.invalidateSandboxProbeCache(hostId);
      workerPoolHealth.reportNodeFailure(lookup.node.id, reason);
      return {
        available: false,
        code: "sandbox-unavailable",
        reason,
        stderr: sanitizeStderr(res.stderr || ""),
      };
    }

    const ok: SandboxProbeResult = { available: true };
    workerPoolHealth.setCachedSandboxProbe(hostId, respBootId, ok);
    return ok;
  };
}

/** Zero-Leak §3.2 п.1 / Б4 & §7 (PLUG-486): the preflight is bound to the launch host.
 * Local targets execute the local canonical `bwrap` vector; remote targets delegate
 * to `opts.remoteProber` (or fail closed when no remote prober is supplied or the
 * host cannot be resolved). */
export async function probeSandboxForTarget(
  target: SandboxProbeTarget | null | undefined,
  localHostId: string | null | undefined,
  probe: () => Promise<SandboxProbeResult> = () => probeSandbox(),
  opts?: ProbeSandboxForTargetOptions,
): Promise<SandboxProbeResult> {
  if (isRemoteSandboxTarget(target, localHostId)) {
    const wanted = target?.unresolved ? "" : (target?.targetHostId?.trim() ?? "");
    if (!wanted) {
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: `${SANDBOX_REMOTE_HOST_REASON_PREFIX} (unresolved)`,
        stderr: "",
      };
    }
    if (!opts?.remoteProber) {
      return {
        available: false,
        code: "sandbox-unavailable",
        reason: `${SANDBOX_REMOTE_HOST_REASON_PREFIX} ${wanted}`,
        stderr: "",
      };
    }
    return opts.remoteProber({
      hostId: wanted,
      projectId: target?.projectId?.trim() || null,
      bypassCache: target?.bypassCache === true,
    });
  }
  return probe();
}

/** Remember the latest preflight result — diagnostics only (`policy
 * show`/`validate`, startup status). No admission reads it. */
export function recordSandboxProbe(
  result: SandboxProbeResult | null,
  at: number = Date.now(),
): void {
  sandboxProbeState = result ? { result, at } : null;
}

/** The latest recorded preflight result (diagnostics); `null` until a
 * probe ran. */
export function currentSandboxProbe(): SandboxProbeResult | null {
  return sandboxProbeState?.result ?? null;
}

/** Install the live prober (the plugin start installs `probeSandbox`;
 * tests install a fake). Without one the live check runs `probeSandbox`
 * itself — there is no cached fallback. */
export function registerSandboxProber(
  prober: SandboxProber | null,
  opts?: { localHostId?: string | null },
): void {
  sandboxProber = prober;
  registeredLocalHostId = prober === null ? null : (opts?.localHostId ?? null);
}

/** One live preflight run for the launch host `target` — never a cached
 * result (§3.2 п.1). A crashed prober is a fail-closed
 * `sandbox-unavailable`. Without a registered prober the plugin host is
 * unknown, so any explicit target host fails closed. */
export async function runLiveSandboxProbe(
  target: SandboxProbeTarget = {},
): Promise<SandboxProbeResult> {
  const prober: SandboxProber = sandboxProber ?? ((t) => probeSandboxForTarget(t, null));
  let result: SandboxProbeResult;
  try {
    result = await prober(target);
  } catch (e) {
    result = {
      available: false,
      code: "sandbox-unavailable",
      reason: "preflight probe crashed",
      stderr: sanitizeStderr(e instanceof Error ? e.message : String(e)),
    };
  }
  if (!isRemoteSandboxTarget(target, registeredLocalHostId)) {
    recordSandboxProbe(result);
  }
  return result;
}

export interface SandboxHoldReader {
  holds(): readonly { quota_group: string; until: number; reason: string; scope?: string }[];
}

function sandboxHeldRoutes(
  store: SandboxHoldReader | null | undefined,
  now: number,
): Set<string> | null {
  try {
    return new Set(
      (store?.holds() ?? [])
        .filter((h) =>
          h.until > now &&
          (h.scope === undefined || h.scope === "sandbox") &&
          typeof h.reason === "string" &&
          h.reason.startsWith(SANDBOX_UNAVAILABLE_REASON_PREFIX))
        .map((h) => h.quota_group),
    );
  } catch {
    return null;
  }
}

/** `sandboxAvailable` of §33.0 п.3 for a given live probe: the probe
 * succeeded AND the route carries no live `sandbox` hold. */
export function sandboxAvailabilityFromProbe(
  probe: SandboxProbeResult | null | undefined,
  store: SandboxHoldReader | null | undefined,
  now: number = Date.now(),
): (routeName: string) => boolean {
  if (probe?.available !== true) return () => false;
  const held = sandboxHeldRoutes(store, now);
  if (!held) return () => false;
  return (routeName) => !held.has(routeName);
}

/** The admission view of the sandbox for one launch decision. */
export interface SandboxAdmission {
  /** Whether the `snapshot-sandbox` mode is active (constant/test seam). */
  implemented: boolean;
  /** The live probe of THIS decision; `null` when none was needed. */
  probe: SandboxProbeResult | null;
  /** Per-route availability (probe + no `sandbox` hold). */
  available: (routeName: string) => boolean;
  /** Hold scope for `heldGroups` (`quota` only while not implemented). */
  holdScope: RouteHoldScope | undefined;
}

/** §3.2 п.1: the sandbox view of one launch decision. In
 * `snapshot-sandbox` mode every call runs a fresh `await probeSandbox()`
 * (no cache, also for a one-off `--preset` outside the policy routes)
 * and syncs the `sandbox` holds of the policy's public routes. While the
 * sandbox is not implemented no `bwrap` runs: the gate ignores
 * availability and the admission reads only `quota` holds. */
export async function sandboxAdmission(
  store: (SandboxHoldStore & SandboxHoldReader) | null | undefined,
  policy: Pick<Policy, "routes"> | null | undefined,
  opts: {
    implemented?: boolean;
    now?: () => number;
    target?: SandboxProbeTarget | null;
    localHostId?: string | null;
  } = {},
): Promise<SandboxAdmission> {
  const implemented = opts.implemented ?? zeroLeakSandboxImplemented();
  if (!implemented) {
    return { implemented, probe: null, available: () => false, holdScope: "quota" };
  }
  const liveTarget: SandboxProbeTarget = {
    ...(opts.target ?? {}),
    bypassCache: true,
  };
  const probe = await runLiveSandboxProbe(liveTarget);
  const effectiveLocalHostId =
    opts.localHostId !== undefined ? opts.localHostId : registeredLocalHostId;
  const isRemoteByHost =
    effectiveLocalHostId !== null
      ? isRemoteSandboxTarget(liveTarget, effectiveLocalHostId)
      : Boolean(liveTarget.unresolved) ||
        (probe.available === false &&
          (probe.reason.startsWith(SANDBOX_REMOTE_HOST_REASON_PREFIX) ||
            probe.reason === "remote-workers-disallowed-for-project"));
  if (isRemoteByHost) {
    // §5.3 п.2 & spec_review note 2: a remote worker probe (whether failed
    // or succeeded) NEVER calls `syncSandboxRouteHolds` and NEVER reads or
    // clears local `sandboxHeldRoutes` of the primary server.
    return {
      implemented,
      probe,
      available: () => probe.available === true,
      holdScope: undefined,
    };
  }
  const now = opts.now?.() ?? Date.now();
  if (store) {
    try {
      syncSandboxRouteHolds(store, policy, probe, now);
    } catch {
      return { implemented, probe, available: () => false, holdScope: undefined };
    }
  }
  return {
    implemented,
    probe,
    available: sandboxAvailabilityFromProbe(probe, store, now),
    holdScope: undefined,
  };
}

/** Live availability of ONE public route right before its spawn (the
 * final `preSpawnGate`): `false` while the sandbox is not implemented
 * (the gate does not read it then) and without running `bwrap`. */
export async function liveSandboxAvailable(
  store: (SandboxHoldStore & SandboxHoldReader) | null | undefined,
  policy: Pick<Policy, "routes"> | null | undefined,
  routeName: string,
  opts: {
    implemented?: boolean;
    now?: () => number;
    target?: SandboxProbeTarget | null;
    localHostId?: string | null;
  } = {},
): Promise<boolean> {
  const admission = await sandboxAdmission(store, policy, opts);
  return admission.available(routeName);
}

/** Diagnostics for `policy show`/`validate`: a fresh probe (outside
 * tests) and the routes held by `sandbox-unavailable:`. Never blocks. */
export async function sandboxDiagnostics(
  store: (SandboxHoldStore & SandboxHoldReader) | null | undefined,
  policy: Pick<Policy, "routes"> | null | undefined,
  opts: { live?: boolean; now?: number } = {},
): Promise<{ probe: SandboxProbeResult | null; heldRoutes: string[] }> {
  let probe = currentSandboxProbe();
  if (opts.live) {
    probe = await runLiveSandboxProbe();
    if (store) {
      try {
        syncSandboxRouteHolds(store, policy, probe, opts.now ?? Date.now());
      } catch {
        // Diagnostics only: a failed hold sync never blocks the output.
      }
    }
  }
  const held = sandboxHeldRoutes(store, opts.now ?? Date.now());
  return { probe, heldRoutes: held ? [...held].sort() : [] };
}

// ── Snapshot creation (§3.2 п.2) ────────────────────────────────────

export interface ConfidentialMount {
  relPath: string;
  kind: "file" | "dir";
}

export interface SandboxManifestExclude {
  category: "confidentialPaths" | "lockFiles" | "sourceMaps" | "caches" | "redactFiles";
  reason:
    | "confidential-path"
    | "build-artifact-leak-prevention"
    | "build-cache-leak-prevention"
    | "snapshot-redaction-excluded";
  patterns: string[];
  matchedPaths: string[];
}

export interface RedactedExcludedFile {
  path: string;
  reason: "filename-finding" | "file-too-large" | "binary-or-invalid-utf8" | "residual-finding" | "closed-path";
}

export interface SandboxManifest {
  version: "1.0";
  taskKey: string;
  baseSha: string;
  trust: "public";
  createdAt: string;
  files: { path: string; shortHash: string; mtime: string }[];
  excludes: SandboxManifestExclude[];
  noMountCaches: string[];
  /** §64.7 п.1: files excluded during `redactFiles` pass (built-in closed path, binary, >2 MiB, unmasked finding, finding in filename). */
  redactedExcludedFiles?: RedactedExcludedFile[];
}

export interface RedactSnapshotFilesOptions {
  /** Maximum file size in bytes (default 2 MiB per §64.7 п.1). */
  maxFileBytes?: number;
  hostname?: string;
  knownSecrets?: readonly string[];
  extraScanner?: (text: string) => readonly string[];
}

export interface CreateSandboxOptions {
  repoRoot: string;
  baseSha: string;
  taskKey: string;
  runId?: string;
  confidentialPaths?: readonly string[];
  dlp: DlpRedactionEngine;
  /** Parent of the one-shot directory; `/tmp` by default (§3.1 п.1). */
  baseDir?: string;
  /** §64.7 п.1, a public round: redact and re-scan every snapshot file before
   * `git init`. The tree then comes from a private Git copy, because `git
   * archive` runs the smudge filters of the configuration it finds. */
  redactFiles?: boolean | RedactSnapshotFilesOptions;
  /** @internal Test seam overriding snapshot `mkdtemp`. */
  mkdtemp?: (prefix: string) => Promise<string>;
}

export interface SandboxHandle {
  sandboxId: string;
  sandboxDir: string;
  hostGitDir: string;
  /** §3.2 п.2 шаг 6: the 0-byte read-only (`0444`) regular file OUTSIDE
   * `sandboxDir` bound over every confidential FILE (`${sandboxDir}.empty`). */
  emptyMaskPath: string;
  manifestPath: string;
  patchPath: string;
  baseSha: string;
  taskKey: string;
  confidentialPaths: string[];
  /** Relative mountpoint placeholders (CREATED_PLACEHOLDERS). */
  placeholderRelPaths: string[];
  confidentialMounts: ConfidentialMount[];
  manifest: SandboxManifest;
  /** §64.7 п.1: files excluded during `redactFiles` pass. */
  redactedExcludedFiles?: RedactedExcludedFile[];
}

export class SandboxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function safeIdPart(value: string, fallback: string): string {
  const out = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return out || fallback;
}

async function assertNoSymlinkPath(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    throw new SandboxError("sandbox-create-failed", "sandbox base directory is unavailable");
  }
  if (real !== resolved) {
    throw new SandboxError("sandbox-create-failed", "sandbox base directory path contains a symlink");
  }
  return real;
}

async function listTreeFiles(repoRoot: string, baseSha: string): Promise<string[]> {
  const res = await git(["-C", repoRoot, "ls-tree", "-r", "--name-only", "-z", baseSha]);
  if (res.exitCode !== 0) {
    throw new SandboxError("sandbox-create-failed", "cannot list the base commit");
  }
  return res.stdout.split("\0").filter(Boolean);
}

/** Resolve confidential globs to mountpoints: the outermost directory (or
 * the file itself) that the pattern covers, deduplicated and un-nested. */
function resolveConfidentialMounts(
  files: readonly string[],
  patterns: readonly string[],
): { mounts: ConfidentialMount[]; matched: string[] } {
  const matched = files.filter((file) => matchesConfidentialPath(file, patterns));
  const candidates = new Map<string, ConfidentialMount["kind"]>();
  for (const file of matched) {
    const parts = file.split("/");
    // The outermost covered ancestor (or the file itself) is mounted whole.
    for (let n = 1; n <= parts.length; n += 1) {
      const prefix = parts.slice(0, n).join("/");
      if (!directMatch(prefix, patterns)) continue;
      candidates.set(prefix, n === parts.length ? "file" : "dir");
      break;
    }
  }
  const sorted = [...candidates.entries()].sort(([a], [b]) => a.localeCompare(b));
  const mounts: ConfidentialMount[] = [];
  for (const [relPath, kind] of sorted) {
    if (mounts.some((m) => m.kind === "dir" && relPath.startsWith(`${m.relPath}/`))) continue;
    mounts.push({ relPath, kind });
  }
  return { mounts, matched };
}

/** Resolve the tree of a verified base commit. `git archive` is then given
 * the tree, not the commit: with no commit id available Git performs no
 * `export-subst` (`$Format:…$`) expansion, so the host SHA, parents, author
 * and message can never be written into a file of the snapshot
 * (gitattributes(5); Zero-Leak §3.1 п.1, §6 Б1). */
async function resolveBaseTree(repoRoot: string, baseSha: string): Promise<string> {
  const commit = await git(["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`]);
  if (commit.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit.stdout.trim())) {
    throw new SandboxError("sandbox-create-failed", "base commit must be a commit id");
  }
  const tree = await git(["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${commit.stdout.trim()}^{tree}`]);
  const treeSha = tree.stdout.trim();
  if (tree.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(treeSha)) {
    throw new SandboxError("sandbox-create-failed", "cannot resolve the base tree");
  }
  return treeSha;
}

/** `git archive | tar -x` with no host ownership/permissions carried over;
 * tar strips leading `/` and refuses `..` members. `treeSha` must be a tree
 * object (see `resolveBaseTree`) so that `export-subst` stays disabled. */
async function exportArchive(
  repoRoot: string,
  treeSha: string,
  pathspecs: readonly string[],
  sandboxDir: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const env = safeEnv();
    const archive = spawn(
      "git",
      [...SAFE_GIT_CONFIG, "-C", repoRoot, "archive", "--format=tar", treeSha, "--", ".", ...pathspecs],
      { env, stdio: ["ignore", "pipe", "ignore"] },
    );
    const tar = spawn(
      "tar",
      ["-x", "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir", "-f", "-", "-C", sandboxDir],
      { env, stdio: ["pipe", "ignore", "ignore"] },
    );
    let archiveCode: number | null | undefined;
    let tarCode: number | null | undefined;
    let failed = false;
    const done = () => {
      if (archiveCode === undefined || tarCode === undefined) return;
      if (archiveCode === 0 && tarCode === 0 && !failed) resolve();
      else reject(new SandboxError("sandbox-create-failed", "snapshot export failed"));
    };
    archive.on("error", () => { failed = true; });
    tar.on("error", () => { failed = true; });
    tar.stdin.on("error", () => { failed = true; });
    archive.stdout.pipe(tar.stdin);
    archive.on("close", (code) => { archiveCode = code; done(); });
    tar.on("close", (code) => { tarCode = code; done(); });
  });
}

/** Walk the extracted tree without following symlinks. */
async function walk(
  root: string,
  visit: (relPath: string, kind: "file" | "dir" | "symlink" | "other") => Promise<"skip" | void>,
  rel = "",
): Promise<void> {
  const entries = await readdir(path.join(root, rel), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const kind = entry.isSymbolicLink()
      ? "symlink"
      : entry.isDirectory()
        ? "dir"
        : entry.isFile()
          ? "file"
          : "other";
    const verdict = await visit(childRel, kind);
    if (verdict !== "skip" && kind === "dir") await walk(root, visit, childRel);
  }
}

/** §3.1 п.1 physical cleanup: anything confidential, lock/map, cache or
 * secret env file that still reached the snapshot is removed whole. */
async function physicalCleanup(
  sandboxDir: string,
  confidentialPaths: readonly string[],
): Promise<void> {
  await walk(sandboxDir, async (relPath, kind) => {
    const remove =
      matchesConfidentialPath(relPath, confidentialPaths) ||
      cacheMatch(relPath) ||
      relPath === ".git" ||
      (kind !== "dir" && (isLockFile(relPath) || isSourceMap(relPath) || isSecretEnvFile(relPath)));
    if (!remove) return;
    await rm(path.join(sandboxDir, relPath), { recursive: true, force: true });
    return "skip";
  });
}

async function readRegularFileNoFollow(file: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    if (!(await handle.stat()).isFile()) return null;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function writeExistingFileNoFollow(file: string, content: string | Buffer): Promise<void> {
  const handle = await open(file, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

/** §3.1 п.1: in-place masking of registry tokens; structure is kept so
 * neighbouring context lines still apply. */
async function redactPackageManagerConfigs(
  sandboxDir: string,
  dlp: DlpRedactionEngine,
): Promise<void> {
  const targets: string[] = [];
  await walk(sandboxDir, async (relPath, kind) => {
    if (kind === "dir" && relPath === ".git") return "skip";
    if ((kind === "file" || kind === "symlink") &&
        (PACKAGE_MANAGER_CONFIGS as readonly string[]).includes(path.posix.basename(relPath))) {
      targets.push(relPath);
    }
  });
  for (const relPath of targets) {
    const file = path.join(sandboxDir, relPath);
    const content = await readRegularFileNoFollow(file);
    if (content === null) {
      // A symlinked config is never followed on the host: drop it.
      await rm(file, { force: true });
      continue;
    }
    let redacted: string;
    try {
      redacted = dlp.redactPackageManagerConfig(relPath, content.toString("utf8"));
    } catch {
      throw new SandboxError("sandbox-create-failed", "package manager config cannot be redacted");
    }
    await writeExistingFileNoFollow(file, redacted);
  }
}

const SANDBOX_REDACT_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** §64.7 п.1: redact and re-scan every regular file in the snapshot before
 * `git init`. Files under `BUILTIN_CLOSED_PATHS` (§64.3 п.2, whatever they
 * contain), binary, invalid UTF-8, > 2 MiB, with a finding
 * in their filename, or retaining any residual finding after redaction are
 * deleted from the snapshot and recorded in the manifest. */
async function redactSnapshotFiles(
  sandboxDir: string,
  dlp: DlpRedactionEngine,
  opts: RedactSnapshotFilesOptions,
): Promise<RedactedExcludedFile[]> {
  const maxBytes = opts.maxFileBytes ?? SANDBOX_REDACT_MAX_FILE_BYTES;
  const targets: string[] = [];
  const excluded: RedactedExcludedFile[] = [];
  await walk(sandboxDir, async (relPath, kind) => {
    if (kind === "dir") return relPath === ".git" ? "skip" : undefined;
    // Same matcher as the packet assessment: nested keys and certificates
    // are covered, `.env.example` stays.
    if (matchesBuiltinClosedPath(relPath)) {
      await rm(path.join(sandboxDir, relPath), { force: true });
      excluded.push({ path: relPath, reason: "closed-path" });
      return;
    }
    if (kind === "file") targets.push(relPath);
  });

  const decoder = new TextDecoder("utf-8", { fatal: true });

  for (const relPath of targets) {
    const file = path.join(sandboxDir, relPath);
    // 1. Check filename itself for secret/leak findings.
    const nameScan = scanPublicText(relPath, {
      file: relPath,
      hostname: opts.hostname,
      knownSecrets: opts.knownSecrets,
      extraScanner: opts.extraScanner,
    });
    if (!nameScan.clean) {
      await rm(file, { force: true });
      excluded.push({ path: relPath, reason: "filename-finding" });
      continue;
    }

    // 2. Read raw bytes without following symlinks.
    const raw = await readRegularFileNoFollow(file);
    if (raw === null) {
      await rm(file, { force: true });
      excluded.push({ path: relPath, reason: "binary-or-invalid-utf8" });
      continue;
    }
    if (raw.length > maxBytes) {
      await rm(file, { force: true });
      excluded.push({ path: relPath, reason: "file-too-large" });
      continue;
    }
    if (raw.includes(0)) {
      await rm(file, { force: true });
      excluded.push({ path: relPath, reason: "binary-or-invalid-utf8" });
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(raw);
    } catch {
      await rm(file, { force: true });
      excluded.push({ path: relPath, reason: "binary-or-invalid-utf8" });
      continue;
    }

    // 3. Redact with the round's shared DLP engine (registering `sourceFile`).
    const { redacted } = redactPublicText(text, dlp, { sourceFile: relPath });

    // 4. Re-scan redacted text; residual finding → exclude file from snapshot.
    const contentScan = scanPublicText(redacted, {
      file: relPath,
      hostname: opts.hostname,
      knownSecrets: opts.knownSecrets,
      extraScanner: opts.extraScanner,
    });
    if (!contentScan.clean) {
      await rm(file, { force: true });
      excluded.push({ path: relPath, reason: "residual-finding" });
      continue;
    }

    if (redacted !== text) {
      await writeExistingFileNoFollow(file, redacted);
    }
  }
  return excluded;
}

async function initSandboxGit(sandboxDir: string): Promise<void> {
  const env = {
    ...safeEnv(),
    GIT_AUTHOR_NAME: SANDBOX_GIT_NAME,
    GIT_AUTHOR_EMAIL: SANDBOX_GIT_EMAIL,
    GIT_COMMITTER_NAME: SANDBOX_GIT_NAME,
    GIT_COMMITTER_EMAIL: SANDBOX_GIT_EMAIL,
    GIT_AUTHOR_DATE: NEUTRAL_DATE,
    GIT_COMMITTER_DATE: NEUTRAL_DATE,
  };
  const steps: string[][] = [
    ["-C", sandboxDir, "init", "-q"],
    ["-C", sandboxDir, "config", "user.name", SANDBOX_GIT_NAME],
    ["-C", sandboxDir, "config", "user.email", SANDBOX_GIT_EMAIL],
    // -f: tracked-but-ignored files (e.g. committed dist/) must be in HEAD
    // or the later `clean -fdX` would treat them as build garbage.
    ["-C", sandboxDir, "add", "-A", "-f"],
    ["-C", sandboxDir, "commit", "-q", "--allow-empty", "--no-verify", "-m", SANDBOX_COMMIT_MESSAGE],
  ];
  for (const args of steps) {
    const res = await git(args, { env });
    if (res.exitCode !== 0) {
      throw new SandboxError("sandbox-create-failed", `sandbox git ${args[2]} failed`);
    }
  }
}

async function createPlaceholders(
  sandboxDir: string,
  mounts: readonly ConfidentialMount[],
): Promise<string[]> {
  const created: string[] = [];
  for (const mount of mounts) {
    if (!validRelativePatchPath(mount.relPath)) {
      throw new SandboxError("sandbox-create-failed", "unsafe confidential mountpoint");
    }
    const target = path.join(sandboxDir, mount.relPath);
    // Parents come from the snapshot (no symlinks are followed: the
    // physical cleanup removed the covered tree and mkdir refuses links).
    const parent = path.dirname(mount.relPath);
    if (parent !== ".") {
      let current = sandboxDir;
      for (const part of parent.split("/")) {
        current = path.join(current, part);
        try {
          const st = await lstat(current);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new SandboxError("sandbox-create-failed", "confidential mountpoint parent is not a directory");
          }
        } catch (error) {
          if (error instanceof SandboxError) throw error;
          await mkdir(current, { mode: 0o755 });
        }
      }
    }
    if (mount.kind === "dir") {
      await mkdir(target, { mode: 0o755 });
    } else {
      const handle = await open(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
      await handle.close();
    }
    created.push(mount.relPath);
  }
  return created;
}

async function manifestFiles(
  sandboxDir: string,
  skip: ReadonlySet<string>,
): Promise<SandboxManifest["files"]> {
  const files: SandboxManifest["files"] = [];
  await walk(sandboxDir, async (relPath, kind) => {
    if (relPath === ".git" || skip.has(relPath)) return "skip";
    if (kind === "dir" || kind === "other") return;
    const hash = createHash("sha256");
    if (kind === "symlink") {
      hash.update(await readlink(path.join(sandboxDir, relPath)));
    } else {
      const content = await readRegularFileNoFollow(path.join(sandboxDir, relPath));
      if (content === null) return;
      hash.update(content);
    }
    files.push({ path: relPath, shortHash: hash.digest("hex").slice(0, 12), mtime: NORMALIZED_MTIME });
  });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function writeNewFileNoFollow(file: string, content: string): Promise<void> {
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

/** §3.2 п.2: build the one-shot snapshot. On any failure everything that
 * was created is removed before the error propagates. */
export async function createSnapshotSandbox(opts: CreateSandboxOptions): Promise<SandboxHandle> {
  if (!opts.dlp) throw new SandboxError("sandbox-create-failed", "DLP engine is required");
  if (!/^[0-9a-f]{7,64}$/i.test(opts.baseSha)) {
    throw new SandboxError("sandbox-create-failed", "base commit must be a commit id");
  }
  const baseDir = await assertNoSymlinkPath(opts.baseDir ?? "/tmp");
  // `PublicGitUnsafeError` is passed on as it is: no snapshot exists yet.
  const copy = opts.redactFiles ? await openPrivateGitCopy(opts.repoRoot, baseDir) : null;
  try {
    const sourceRoot = copy?.workTree ?? opts.repoRoot;
    const runId = safeIdPart(opts.runId ?? randomBytes(4).toString("hex"), "run");
    const prefix = path.join(baseDir, `bb-sandbox-${safeIdPart(opts.taskKey, "task")}-${runId}-`);
    const sandboxDir = await (opts.mkdtemp ?? mkdtemp)(prefix);
    const partial: Pick<
      SandboxHandle,
      "sandboxDir" | "hostGitDir" | "emptyMaskPath" | "manifestPath" | "patchPath"
    > = {
      sandboxDir,
      hostGitDir: `${sandboxDir}.git-ref`,
      emptyMaskPath: `${sandboxDir}.empty`,
      manifestPath: `${sandboxDir}.manifest.json`,
      patchPath: `${sandboxDir}.patch.diff`,
    };
    try {
      await chmod(sandboxDir, 0o700);
      const confidentialPaths = [...(opts.confidentialPaths ?? [])].map(normalizeGlob).filter(Boolean);
      const baseTree = await resolveBaseTree(sourceRoot, opts.baseSha);
      const treeFiles = await listTreeFiles(sourceRoot, baseTree);
      const { mounts, matched } = resolveConfidentialMounts(treeFiles, confidentialPaths);

      await exportArchive(
        sourceRoot,
        baseTree,
        [
          ...confidentialExcludeArgs(confidentialPaths),
          ...LOCK_AND_MAP_EXCLUDES,
          ...CACHE_EXCLUDES,
          ...SECRET_ENV_EXCLUDES,
        ],
        sandboxDir,
      );
      await physicalCleanup(sandboxDir, confidentialPaths);
      await redactPackageManagerConfigs(sandboxDir, opts.dlp);
      let redactedExcludedFiles: RedactedExcludedFile[] | undefined;
      if (opts.redactFiles) {
        const redactOpts = typeof opts.redactFiles === "object" ? opts.redactFiles : {};
        redactedExcludedFiles = await redactSnapshotFiles(sandboxDir, opts.dlp, redactOpts);
      }
      await initSandboxGit(sandboxDir);
      // Host-owned reference copy BEFORE placeholders exist (§3.2 п.2 шаг 5).
      await cp(path.join(sandboxDir, ".git"), partial.hostGitDir, {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
      await chmod(partial.hostGitDir, 0o700);
      // §3.2 п.2 шаг 6: the empty read-only mask (reads give exit 0 and 0
      // bytes — no `/dev/null` nodev EACCES — writes fail with EROFS).
      await writeNewFileNoFollow(partial.emptyMaskPath, "");
      await chmod(partial.emptyMaskPath, 0o444);
      const placeholderRelPaths = await createPlaceholders(sandboxDir, mounts);

      const manifest: SandboxManifest = {
        version: "1.0",
        taskKey: opts.taskKey,
        baseSha: opts.baseSha,
        trust: "public",
        createdAt: NORMALIZED_MTIME,
        files: await manifestFiles(sandboxDir, new Set(placeholderRelPaths)),
        excludes: [
          {
            category: "confidentialPaths",
            reason: "confidential-path",
            patterns: confidentialPaths,
            matchedPaths: matched,
          },
          {
            category: "lockFiles",
            reason: "build-artifact-leak-prevention",
            patterns: [...LOCK_FILE_PATTERNS],
            matchedPaths: treeFiles.filter((f) => isLockFile(f) && !matched.includes(f)),
          },
          {
            category: "sourceMaps",
            reason: "build-artifact-leak-prevention",
            patterns: [...SOURCE_MAP_PATTERNS],
            matchedPaths: treeFiles.filter((f) => isSourceMap(f) && !isLockFile(f) && !matched.includes(f)),
          },
          {
            category: "caches",
            reason: "build-cache-leak-prevention",
            patterns: [...CACHE_DIR_PATTERNS],
            matchedPaths: treeFiles.filter(
              (f) => cacheMatch(f) && !isLockFile(f) && !isSourceMap(f) && !matched.includes(f),
            ),
          },
          ...(redactedExcludedFiles
            ? [
                {
                  category: "redactFiles" as const,
                  reason: "snapshot-redaction-excluded" as const,
                  patterns: ["closed-path", "binary", "invalid-utf8", ">2MiB", "residual-finding", "filename-finding"],
                  matchedPaths: redactedExcludedFiles.map((e) => e.path),
                },
              ]
            : []),
        ],
        noMountCaches: [...NO_MOUNT_CACHES],
        ...(redactedExcludedFiles ? { redactedExcludedFiles } : {}),
      };
      await writeNewFileNoFollow(partial.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

      return {
        sandboxId: path.basename(sandboxDir).slice("bb-sandbox-".length),
        ...partial,
        baseSha: opts.baseSha,
        taskKey: opts.taskKey,
        confidentialPaths,
        placeholderRelPaths,
        confidentialMounts: mounts,
        manifest,
        ...(redactedExcludedFiles ? { redactedExcludedFiles } : {}),
      };
    } catch (error) {
      await destroySnapshotSandbox(partial);
      if (error instanceof SandboxError) throw error;
      throw new SandboxError("sandbox-create-failed", "snapshot could not be created");
    }
  } finally {
    await copy?.close().catch(() => undefined);
  }
}

// ── bwrap launch (§3.1 п.3, §3.2 п.2) ───────────────────────────────

const FIXED_ENV = new Set(["HOME", "PATH", "BB_SANDBOX"]);
const FORBIDDEN_ENV = new Set(["BB_THREAD_ID", "BB_SERVER_URL"]);

/** Reject anything that may carry host identity or credentials. */
export function validateSandboxExtraEnv(
  extraEnv: Readonly<Record<string, string>> = {},
): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(extraEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new SandboxError("sandbox-env-rejected", `invalid variable name '${name}'`);
    }
    const upper = name.toUpperCase();
    if (
      FIXED_ENV.has(upper) ||
      FORBIDDEN_ENV.has(upper) ||
      upper.startsWith("BB_") ||
      /(?:_|^)(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(upper)
    ) {
      throw new SandboxError("sandbox-env-rejected", `variable '${name}' is not allowed in the sandbox`);
    }
    if (typeof value !== "string" || /[\0\n]/.test(value)) {
      throw new SandboxError("sandbox-env-rejected", `variable '${name}' has an invalid value`);
    }
    out.push([name, value]);
  }
  return out;
}

export interface BwrapArgsOptions {
  extraEnv?: Readonly<Record<string, string>>;
  hostDirs?: HostSystemDirs;
}

/** Immutable bwrap argv: `--clearenv` first, full `--unshare-all`, no host
 * caches or resolv.conf, prlimit applied INSIDE the sandbox. */
export function buildBwrapArgs(
  handle: Pick<SandboxHandle, "sandboxDir" | "emptyMaskPath" | "confidentialMounts">,
  command: readonly string[],
  opts: BwrapArgsOptions = {},
): string[] {
  if (!command.length) throw new SandboxError("sandbox-run-failed", "command is required");
  const hostDirs = opts.hostDirs ?? { lib64: false, etcAlternatives: false };
  const args = [
    "--clearenv",
    "--unshare-all",
    "--die-with-parent",
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib",
    ...(hostDirs.lib64 ? ["--ro-bind", "/lib64", "/lib64"] : []),
    ...(hostDirs.etcAlternatives ? ["--ro-bind", "/etc/alternatives", "/etc/alternatives"] : []),
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--tmpfs", "/var/tmp",
    "--bind", handle.sandboxDir, SANDBOX_WORKSPACE,
    "--chdir", SANDBOX_WORKSPACE,
    "--setenv", "HOME", "/tmp",
    "--setenv", "PATH", SANDBOX_PATH_ENV,
    "--setenv", "BB_SANDBOX", "1",
  ];
  for (const [name, value] of validateSandboxExtraEnv(opts.extraEnv)) {
    args.push("--setenv", name, value);
  }
  for (const mount of handle.confidentialMounts) {
    if (!validRelativePatchPath(mount.relPath)) {
      throw new SandboxError("sandbox-run-failed", "unsafe confidential mountpoint");
    }
    const target = `${SANDBOX_WORKSPACE}/${mount.relPath}`;
    if (mount.kind === "file") {
      if (!handle.emptyMaskPath) {
        throw new SandboxError("sandbox-run-failed", "empty mask file is missing");
      }
      args.push("--ro-bind", handle.emptyMaskPath, target);
    }
    else args.push("--tmpfs", target);
  }
  args.push(
    "--",
    "prlimit",
    `--nproc=${SANDBOX_PRLIMIT_NPROC}`,
    `--as=${SANDBOX_PRLIMIT_AS}`,
    `--cpu=${SANDBOX_PRLIMIT_CPU}`,
    "--",
    ...command,
  );
  return args;
}

export interface RunInSandboxOptions {
  bwrapBin?: string;
  timeoutMs?: number;
  extraEnv?: Readonly<Record<string, string>>;
  input?: string;
  trust?: EgressTrustLevel;
  dlp?: DlpRedactionEngine;
  sinks?: StderrSinks;
  allowedDomains?: readonly string[];
}

export interface SandboxRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  /** Already sanitized (§4.5); the raw stream is never returned. */
  stderr: string;
  timedOut: boolean;
}

export async function runInSandbox(
  handle: Pick<SandboxHandle, "sandboxDir" | "emptyMaskPath" | "confidentialMounts">,
  command: readonly string[],
  opts: RunInSandboxOptions = {},
): Promise<SandboxRunResult> {
  const args = buildBwrapArgs(handle, command, {
    ...(opts.extraEnv ? { extraEnv: opts.extraEnv } : {}),
    hostDirs: await detectHostSystemDirs(),
  });
  const result = await runCmd(opts.bwrapBin ?? "bwrap", args, {
    // bwrap itself receives no host environment either.
    env: { PATH: SANDBOX_PATH_ENV },
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    ...(opts.input === undefined ? {} : { input: opts.input }),
  });
  const raw = result.stderr || (result.spawnError ? "sandbox-unavailable: bwrap could not start" : "");
  const stderrOpts = {
    trust: opts.trust ?? "public",
    sandboxDir: handle.sandboxDir,
    ...(opts.dlp ? { dlp: opts.dlp } : {}),
    ...(opts.allowedDomains ? { allowedDomains: opts.allowedDomains } : {}),
  };
  const stderr = opts.sinks
    ? emitSanitizedStderr(raw, opts.sinks, stderrOpts)
    : sanitizeStderr(raw, stderrOpts);
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: result.stdout,
    stderr,
    timedOut: result.timedOut,
  };
}

// ── Patch return (§3.2 п.2 collectAndApplySandboxPatch) ─────────────

export type CollectPatchFailureCode =
  | "sandbox-placeholder-traversal"
  | "sandbox-output-inside-worktree"
  | "git-extraction-failed"
  | "patch-too-large"
  | "symlink-violation"
  | "confidential-path-violation"
  | "dlp-context-missing"
  | "dlp-violation"
  | "egress-violation"
  | "patch-apply-failed"
  | "sandbox-target-locked"
  | "git-apply-failed"
  | "sandbox-rollback-incomplete";

export interface RollbackError {
  path: string;
  error: string;
}

export type CollectPatchResult =
  | {
      ok: true;
      applied: boolean;
      /** The demasked patch applied to the trusted tree (never sent out). */
      patch: string;
      touchedPaths: string[];
      sanitizedReport: string;
      sanitizedComments: string[];
      events: EgressSecurityEvent[];
    }
  | {
      ok: false;
      code: CollectPatchFailureCode;
      message: string;
      stage:
        | "extract"
        | "symlinks"
        | "confidential"
        | "egress"
        | "check"
        | "secondary-dlp"
        | "lock"
        | "apply";
      path?: string;
      events: EgressSecurityEvent[];
      /** `git-apply-failed`: every touched path was restored. */
      rolledBack?: boolean;
      /** `git-apply-failed` / `sandbox-rollback-incomplete`: the apply error. */
      applyError?: string;
      /** `sandbox-rollback-incomplete`: the paths that could not be restored. */
      rollbackErrors?: RollbackError[];
    };

export interface CollectPatchOptions {
  handle: SandboxHandle;
  targetRepoRoot: string;
  dlp: DlpRedactionEngine;
  taskKey: string;
  route: string;
  trust?: EgressTrustLevel;
  reportText?: string;
  comments?: readonly string[];
  allowedDomains?: readonly string[];
  /** Current policy list; checked together with the snapshot's own. */
  confidentialPaths?: readonly string[];
  /** Test seam replacing the isolated git call of the trusted-tree
   * `git apply --check` / `git apply` steps (fault injection only). */
  runGit?: (args: readonly string[], opts: { input?: string }) => Promise<CmdResult>;
  /** Target-copy lock tuning (tests): TTL, heartbeat, clock, liveness. */
  lock?: TargetApplyLockOptions;
}

interface PreImage {
  exists: boolean;
  content: Buffer | null;
  mode: number | null;
}

function fail(
  code: CollectPatchFailureCode,
  message: string,
  stage: Extract<CollectPatchResult, { ok: false }>["stage"],
  extra: {
    path?: string;
    events?: EgressSecurityEvent[];
    rolledBack?: boolean;
    applyError?: string;
    rollbackErrors?: RollbackError[];
  } = {},
): CollectPatchResult {
  return {
    ok: false,
    code,
    message,
    stage,
    ...(extra.path === undefined ? {} : { path: extra.path }),
    events: extra.events ?? [],
    ...(extra.rolledBack === undefined ? {} : { rolledBack: extra.rolledBack }),
    ...(extra.applyError === undefined ? {} : { applyError: extra.applyError }),
    ...(extra.rollbackErrors === undefined ? {} : { rollbackErrors: extra.rollbackErrors }),
  };
}

/** Touched paths that a confidential glob covers (old and new side). */
export function confidentialPatchPaths(
  files: readonly ParsedDiffFile[],
  patterns: readonly string[],
): string[] {
  const hits = new Set<string>();
  for (const file of files) {
    for (const p of affectedPatchPaths(file)) {
      if (matchesConfidentialPath(p, patterns)) hits.add(p);
    }
  }
  return [...hits];
}

async function readPreImages(
  targetRepoRoot: string,
  relPaths: readonly string[],
): Promise<Map<string, PreImage>> {
  const out = new Map<string, PreImage>();
  for (const relPath of relPaths) {
    const file = path.join(targetRepoRoot, relPath);
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        out.set(relPath, { exists: false, content: null, mode: null });
        continue;
      }
      throw error;
    }
    try {
      const st = await handle.stat();
      if (!st.isFile()) throw new Error("pre-image is not a regular file");
      out.set(relPath, { exists: true, content: await handle.readFile(), mode: st.mode & 0o7777 });
    } finally {
      await handle.close();
    }
  }
  return out;
}

/** Restore EVERY touched path from its pre-image: a failing path never
 * stops the loop; each failure (including a refused write through a
 * symlink or over a non-file, and a failed read-back check) is collected. */
export async function restorePreImages(
  targetRepoRoot: string,
  pre: ReadonlyMap<string, PreImage>,
): Promise<RollbackError[]> {
  const rollbackErrors: RollbackError[] = [];
  for (const [relPath, image] of pre) {
    const file = path.join(targetRepoRoot, relPath);
    try {
      let current;
      try {
        current = await lstat(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        current = null;
      }
      if (current?.isSymbolicLink()) {
        throw new Error("refusing to restore through a symlink");
      }
      if (!image.exists) {
        if (current) {
          if (!current.isFile()) throw new Error("path is no longer a regular file");
          await rm(file, { force: true });
        }
        if (await lstatOrNull(file)) throw new Error("path still exists after restore");
        continue;
      }
      if (current && !current.isFile()) throw new Error("path is no longer a regular file");
      const handle = await open(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        image.mode ?? 0o644,
      );
      try {
        await handle.writeFile(image.content ?? Buffer.alloc(0));
      } finally {
        await handle.close();
      }
      if (image.mode !== null) await chmod(file, image.mode);
      const back = await readRegularFileNoFollow(file);
      if (!back || !back.equals(image.content ?? Buffer.alloc(0))) {
        throw new Error("restored content does not match the pre-image");
      }
    } catch (error) {
      rollbackErrors.push({
        path: relPath,
        error: sanitizeStderr(error instanceof Error ? error.message : String(error)),
      });
    }
  }
  return rollbackErrors;
}

async function lstatOrNull(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// ── Target-copy apply lock (§3.2 п.2 шаг 6) ─────────────────────────

export const SANDBOX_APPLY_LOCK_TTL_MS = 300_000;
export const SANDBOX_APPLY_LOCK_NAME = "bb-sandbox-apply.lock";
/** Cross-process control mutex: a kernel `flock(LOCK_EX)` on the
 * PERMANENT inode `bb-sandbox-apply.lock.reclaim` in the git dir (§3.2 п.2
 * шаг 6). Acquire (+ stale reclaim), heartbeat and release of the main lock
 * all run under it. The file is never unlinked; the kernel drops the lock
 * when its holder exits — also on SIGKILL — so there is no abandoned-mutex
 * recovery and no `read → unlink` race. */
export const SANDBOX_APPLY_CONTROL_SUFFIX = ".reclaim";
/** How long one control-mutex wait may take before giving up (`flock -w`). */
export const SANDBOX_APPLY_CONTROL_WAIT_MS = 5_000;
/** Grace for the `flock` helper to report or exit beyond its own wait. */
const CONTROL_LOCK_GRACE_MS = 2_000;

export interface TargetApplyLockOptions {
  ttlMs?: number;
  /** Heartbeat period; at most `ttlMs / 3`. */
  heartbeatMs?: number;
  now?: () => number;
  hostname?: string;
  /** `process.kill(pid, 0)` liveness (ESRCH → dead) by default. */
  isPidAlive?: (pid: number) => boolean;
  /** Test seam: runs after a stale lock was observed by the unlocked
   * peek, before the control mutex is taken (forces race interleavings). */
  beforeReclaim?: () => Promise<void>;
  /** Test seam: runs inside the control mutex right before the release
   * re-reads the lock (forces release/acquire interleavings). */
  beforeRelease?: () => Promise<void>;
  /** Control mutex wait (`flock -w`), tests. */
  controlWaitMs?: number;
}

interface ApplyLockRecord {
  pid: number;
  acquiredAt: number;
  host: string;
  nonce: string;
}

interface ObservedLock {
  raw: string;
  record: ApplyLockRecord | null;
  mtimeMs: number;
}

const applyQueues = new Map<string, Promise<unknown>>();

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function parseLockRecord(raw: string): ApplyLockRecord | null {
  try {
    const v = JSON.parse(raw) as Partial<ApplyLockRecord>;
    if (
      typeof v.pid === "number" &&
      typeof v.acquiredAt === "number" &&
      typeof v.host === "string" &&
      typeof v.nonce === "string"
    ) {
      return { pid: v.pid, acquiredAt: v.acquiredAt, host: v.host, nonce: v.nonce };
    }
  } catch {
    // corrupted lock content
  }
  return null;
}

async function readLockFile(lockPath: string): Promise<ObservedLock | null> {
  let handle;
  try {
    handle = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const st = await handle.stat();
    const raw = (await handle.readFile()).toString("utf8");
    return { raw, record: parseLockRecord(raw), mtimeMs: st.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function createExclusive(file: string, content: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return true;
}

async function unlinkQuiet(file: string): Promise<void> {
  await rm(file, { force: true }).catch(() => undefined);
}

/** Resolve `$(git -C <root> rev-parse --git-dir)` — a worktree's `.git`
 * is a FILE, so the lock lives in the real per-worktree git dir. */
export async function resolveTargetGitDir(targetRepoRoot: string): Promise<string | null> {
  const res = await git(["-C", targetRepoRoot, "rev-parse", "--git-dir"]);
  const out = res.stdout.trim();
  if (res.exitCode !== 0 || !out) return null;
  try {
    const dir = await realpath(path.resolve(targetRepoRoot, out));
    return (await stat(dir)).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** Exclusive lock over one target copy: an in-process queue by realpath
 * plus the cross-process `O_CREAT|O_EXCL` lock file in the git dir with a
 * nonce-checked heartbeat. Acquire (with reclaim of a stale lock: dead
 * owner on this host, expired TTL, or corrupted content older than the
 * TTL), heartbeat and release all run under the kernel `flock` on the
 * permanent `bb-sandbox-apply.lock.reclaim`, so a racing process never
 * removes or overwrites another owner's fresh lock. */
export async function withTargetApplyLock<T>(
  targetRepoRoot: string,
  fn: () => Promise<T>,
  opts: TargetApplyLockOptions = {},
): Promise<{ ok: true; value: T } | { ok: false; code: "sandbox-target-locked" | "patch-apply-failed"; message: string }> {
  let key: string;
  try {
    key = await realpath(targetRepoRoot);
  } catch {
    return { ok: false, code: "patch-apply-failed", message: "patch-apply-failed: target repository is unavailable" };
  }
  const previous = applyQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine, () => mine);
  applyQueues.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await withCrossProcessLock(key, fn, opts);
  } finally {
    release();
    if (applyQueues.get(key) === tail) applyQueues.delete(key);
  }
}

/** The cross-process half of `withTargetApplyLock` (the git-dir lock
 * file, heartbeat and race-free stale reclaim) WITHOUT the in-process
 * queue — two calls here behave like two separate processes. */
export async function withCrossProcessApplyLock<T>(
  targetRepoRoot: string,
  fn: () => Promise<T>,
  opts: TargetApplyLockOptions = {},
): Promise<{ ok: true; value: T } | { ok: false; code: "sandbox-target-locked" | "patch-apply-failed"; message: string }> {
  let key: string;
  try {
    key = await realpath(targetRepoRoot);
  } catch {
    return { ok: false, code: "patch-apply-failed", message: "patch-apply-failed: target repository is unavailable" };
  }
  return withCrossProcessLock(key, fn, opts);
}

/** Run `fn` while holding the kernel lock `flock -x` on the permanent
 * inode `reclaimPath`. A helper `flock … sh -c "printf OK; read _"` takes
 * `LOCK_EX` (waiting at most `waitMs`), reports `OK` and then blocks on its
 * stdin; closing that stdin in `finally` ends the helper and the kernel
 * releases the lock without touching the file. If this process dies, the
 * pipe closes and the kernel releases the lock just the same. Returns
 * `{ ok: false }` when the lock could not be taken in time. */
export async function withControlLock<T>(
  reclaimPath: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {},
): Promise<{ ok: true; value: T } | { ok: false }> {
  const waitMs = Math.max(1, opts.waitMs ?? SANDBOX_APPLY_CONTROL_WAIT_MS);
  // The permanent inode: created once, never truncated or unlinked; a
  // symlink in its place is refused (O_NOFOLLOW → ELOOP).
  try {
    const handle = await open(reclaimPath, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    await handle.close();
  } catch {
    return { ok: false };
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      "flock",
      ["-x", "-w", (waitMs / 1000).toFixed(3), reclaimPath, "sh", "-c", "printf OK; read _"],
      { env: safeEnv(), stdio: ["pipe", "pipe", "pipe"] },
    );
  } catch {
    return { ok: false };
  }
  let exited = false;
  const exit = new Promise<void>((resolve) => {
    child.once("close", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });
  child.stdin!.on("error", () => undefined);
  child.stderr!.resume();
  const stop = async () => {
    if (!exited) child.stdin!.end();
    const grace = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, CONTROL_LOCK_GRACE_MS);
    await exit;
    clearTimeout(grace);
  };
  const acquired = await new Promise<boolean>((resolve) => {
    let out = "";
    const timer = setTimeout(() => resolve(false), waitMs + CONTROL_LOCK_GRACE_MS);
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out === "OK") {
        clearTimeout(timer);
        resolve(true);
      } else if (!"OK".startsWith(out)) {
        clearTimeout(timer);
        resolve(false);
      }
    });
    void exit.then(() => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!acquired || exited) {
    await stop();
    return { ok: false };
  }
  try {
    return { ok: true, value: await fn() };
  } finally {
    await stop();
  }
}

/** Atomic replace of `file` via a private temp file + `rename`, so a
 * concurrent reader/acquirer never sees a truncated or foreign file. */
async function replaceAtomically(file: string, content: string, tag: string): Promise<void> {
  const tmp = `${file}.${tag}.tmp`;
  try {
    const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await unlinkQuiet(tmp);
  }
}

async function withCrossProcessLock<T>(
  targetRepoRoot: string,
  fn: () => Promise<T>,
  opts: TargetApplyLockOptions,
): Promise<{ ok: true; value: T } | { ok: false; code: "sandbox-target-locked" | "patch-apply-failed"; message: string }> {
  const gitDir = await resolveTargetGitDir(targetRepoRoot);
  if (!gitDir) {
    return { ok: false, code: "patch-apply-failed", message: "patch-apply-failed: target is not a git working copy" };
  }
  const ttlMs = opts.ttlMs ?? SANDBOX_APPLY_LOCK_TTL_MS;
  const heartbeatMs = Math.max(1, Math.min(opts.heartbeatMs ?? Math.floor(ttlMs / 3), Math.floor(ttlMs / 3)));
  const now = opts.now ?? Date.now;
  const host = opts.hostname ?? hostname();
  const isAlive = opts.isPidAlive ?? defaultPidAlive;
  const lockPath = path.join(gitDir, SANDBOX_APPLY_LOCK_NAME);
  const ctlPath = `${lockPath}${SANDBOX_APPLY_CONTROL_SUFFIX}`;
  const ctlOpts = { waitMs: opts.controlWaitMs ?? SANDBOX_APPLY_CONTROL_WAIT_MS };
  const nonce = randomBytes(16).toString("hex");
  const recordText = (acquiredAt: number) =>
    JSON.stringify({ pid: process.pid, acquiredAt, host, nonce } satisfies ApplyLockRecord);

  const isStale = (observed: ObservedLock): boolean => {
    const record = observed.record;
    if (!record) return now() - observed.mtimeMs >= ttlMs;
    if (record.host === host && !isAlive(record.pid)) return true;
    return now() - record.acquiredAt >= ttlMs;
  };

  const locked = {
    ok: false as const,
    code: "sandbox-target-locked" as const,
    message: "sandbox-target-locked: another patch is being applied to the target copy",
  };

  // Unlocked peek: only drives the test seam, never a decision.
  if (opts.beforeReclaim) {
    const peek = await readLockFile(lockPath).catch(() => null);
    if (peek && isStale(peek)) await opts.beforeReclaim();
  }

  // (1)+(4) Acquire with stale reclaim — one step under the control mutex:
  // the lock read, the stale verdict, the unlink and the fresh create can
  // never interleave with another acquire, heartbeat or release.
  const acquiredRes = await withControlLock(ctlPath, async () => {
    const current = await readLockFile(lockPath);
    if (current) {
      if (!isStale(current)) return false;
      await rm(lockPath, { force: true });
    }
    return createExclusive(lockPath, recordText(now()));
  }, ctlOpts).catch(() => ({ ok: true as const, value: false }));
  if (!acquiredRes.ok || !acquiredRes.value) return locked;

  // (2) Heartbeat: nonce re-check and atomic replace under the mutex.
  let beating: Promise<void> = Promise.resolve();
  let stopped = false;
  const timer = setInterval(() => {
    beating = beating.then(async () => {
      if (stopped) return;
      await withControlLock(ctlPath, async () => {
        const current = await readLockFile(lockPath);
        if (current?.record?.nonce !== nonce) return;
        await replaceAtomically(lockPath, recordText(now()), nonce);
      }, { ...ctlOpts, waitMs: Math.min(ctlOpts.waitMs, heartbeatMs) });
    }).catch(() => undefined);
  }, heartbeatMs);
  timer.unref();
  try {
    return { ok: true, value: await fn() };
  } finally {
    stopped = true;
    clearInterval(timer);
    await beating.catch(() => undefined);
    // (3) Release: remove the lock only while it still carries our nonce.
    // If the mutex cannot be taken, the lock is left to TTL/dead-PID reclaim.
    await withControlLock(ctlPath, async () => {
      if (opts.beforeRelease) await opts.beforeRelease();
      const current = await readLockFile(lockPath);
      if (current?.record?.nonce === nonce) await rm(lockPath, { force: true });
    }, ctlOpts).catch(() => undefined);
  }
}

/** §3.2 п.2: extract → symlinks → confidential paths → DLP/egress →
 * `apply --check` → in-memory post-image + secondary DLP → apply. The
 * target tree is modified only after every check passed. */
export async function collectAndApplySandboxPatch(
  opts: CollectPatchOptions,
): Promise<CollectPatchResult> {
  const { handle } = opts;
  if (!opts.dlp) {
    return fail("dlp-context-missing", "dlp-context-missing: DLP context is required", "egress");
  }
  const patterns = [...new Set([...handle.confidentialPaths, ...(opts.confidentialPaths ?? [])]
    .map(normalizeGlob).filter(Boolean))];
  let targetRepoRoot: string;
  try {
    targetRepoRoot = await realpath(opts.targetRepoRoot);
  } catch {
    return fail("patch-apply-failed", "patch-apply-failed: target repository is unavailable", "check");
  }

  // 1. Safe extraction against the host-owned git dir, written outside.
  const extracted = await extractSafeGitPatch({
    hostGitDir: handle.hostGitDir,
    workTreeDir: handle.sandboxDir,
    placeholderRelPaths: handle.placeholderRelPaths,
    excludeArgs: [...confidentialExcludeArgs(handle.confidentialPaths), ...SECRET_ENV_EXCLUDES],
    outputPath: handle.patchPath,
  });
  if (!extracted.ok) {
    return fail(extracted.code, extracted.message, "extract", {
      ...(extracted.path === undefined ? {} : { path: extracted.path }),
    });
  }
  const rawPatch = extracted.patch;

  const checkStructure = async (patch: string): Promise<CollectPatchResult | ParsedDiffFile[]> => {
    if (!patch) return [];
    // A binary or malformed patch is unreadable content, not a symlink
    // (orchestrator §64.7 п.3): it gets its own code before §4.3 looks.
    const parsed = parseUnifiedDiff(patch);
    if (!parsed.ok) {
      return fail("dlp-violation", `dlp-violation: ${parsed.message}`, "confidential");
    }
    // 2. Symlink traversal (§4.3).
    const symlinks = await validatePatchSymlinks(patch, targetRepoRoot);
    if (!symlinks.ok) {
      return fail("symlink-violation", symlinks.message, "symlinks", {
        ...(symlinks.path === undefined ? {} : { path: symlinks.path }),
      });
    }
    // 3. Confidential paths must never be touched.
    const hits = confidentialPatchPaths(parsed.diff.files, patterns);
    if (hits.length) {
      return fail(
        "confidential-path-violation",
        "confidential-path-violation: patch touches a confidential path",
        "confidential",
      );
    }
    return parsed.diff.files;
  };

  const rawFiles = await checkStructure(rawPatch);
  if (!Array.isArray(rawFiles)) return rawFiles;
  const touched = [...new Set(rawFiles.flatMap(affectedPatchPaths))];

  // §3.2 п.2 шаг 6: the pre-images, the checks and the apply run under
  // the exclusive lock of the target copy (in-process + git-dir file).
  const locked = await withTargetApplyLock(
    targetRepoRoot,
    () => applyLocked(opts, targetRepoRoot, rawPatch, touched, checkStructure),
    opts.lock,
  );
  if (!locked.ok) return fail(locked.code, locked.message, "lock");
  return locked.value;
}

async function applyLocked(
  opts: CollectPatchOptions,
  targetRepoRoot: string,
  rawPatch: string,
  touched: readonly string[],
  checkStructure: (patch: string) => Promise<CollectPatchResult | ParsedDiffFile[]>,
): Promise<CollectPatchResult> {
  const trust = opts.trust ?? "public";
  // Trusted pre-image snapshots (read once, never through a symlink).
  let pre: Map<string, PreImage>;
  try {
    pre = await readPreImages(targetRepoRoot, touched);
  } catch {
    return fail("symlink-violation", "symlink-violation: cannot read pre-image on host", "symlinks");
  }
  const readOriginalFile = (relPath: string): string | null => {
    const image = pre.get(relPath);
    return image?.exists ? (image.content ?? Buffer.alloc(0)).toString("utf8") : null;
  };

  // 4. DLP unmasking + egress filter over report, comments and patch.
  const filtered = filterOutboundResponse({
    trust,
    taskKey: opts.taskKey,
    route: opts.route,
    reportText: opts.reportText ?? "",
    comments: opts.comments ?? [],
    patchDiff: rawPatch || null,
    readOriginalFile,
    dlp: opts.dlp,
    ...(opts.allowedDomains ? { allowedDomains: opts.allowedDomains } : {}),
  });
  if (!filtered.ok) {
    return fail(filtered.code, filtered.message, "egress", { events: filtered.events });
  }
  const events = filtered.events;
  const patch = filtered.sanitizedPatch ?? "";
  if (!patch) {
    return {
      ok: true,
      applied: false,
      patch: "",
      touchedPaths: [],
      sanitizedReport: filtered.sanitizedReport,
      sanitizedComments: filtered.sanitizedComments,
      events,
    };
  }
  // Demasking only changes content lines; re-check the final form anyway.
  const files = await checkStructure(patch);
  if (!Array.isArray(files)) return { ...files, events } as CollectPatchResult;
  const finalTouched = [...new Set(files.flatMap(affectedPatchPaths))];
  if (finalTouched.some((p) => !pre.has(p))) {
    return fail("dlp-violation", "dlp-violation: demasked patch touches unexpected paths", "egress", { events });
  }

  const applyGit = opts.runGit ?? ((args: readonly string[], o: { input?: string }) => git(args, o));
  // 5. apply --check (no tree change), in-memory post-image, secondary DLP.
  const check = await applyGit(["-C", targetRepoRoot, "apply", "--check", "-"], { input: patch });
  if (check.exitCode !== 0) {
    return fail("patch-apply-failed", "patch-apply-failed: git apply --check rejected the patch", "check", { events });
  }
  const post = new Map<string, string>();
  for (const file of files) {
    if (file.newFilePath === "/dev/null") continue;
    const original = file.oldFilePath === "/dev/null" ? "" : readOriginalFile(file.oldFilePath);
    const result = original === null ? null : applyDiffToSnapshot(original, file);
    if (!result) {
      return fail("patch-apply-failed", "patch-apply-failed: post-image cannot be built", "check", {
        path: file.newFilePath,
        events,
      });
    }
    post.set(file.newFilePath, result.text);
  }
  const secondary = secondaryDlpScan(patch, opts.dlp, {
    readPostImageFile: (relPath) => post.get(relPath) ?? null,
    readOriginalFile,
  });
  if (!secondary.ok) {
    return fail("dlp-violation", secondary.message, "secondary-dlp", {
      ...(secondary.filePath === undefined ? {} : { path: secondary.filePath }),
      events,
    });
  }

  // 6. Apply; on a failure restore EVERY touched path — an incomplete
  // rollback is its own explicit refusal, never a silent success.
  const applied = await applyGit(["-C", targetRepoRoot, "apply", "-"], { input: patch });
  if (applied.exitCode !== 0) {
    const applyError = sanitizeStderr(applied.stderr || `exit ${applied.exitCode ?? "unknown"}`);
    const rollbackErrors = await restorePreImages(targetRepoRoot, pre);
    if (rollbackErrors.length > 0) {
      return fail(
        "sandbox-rollback-incomplete",
        `sandbox-rollback-incomplete: git apply failed and ${rollbackErrors.length} touched path(s) could not be restored`,
        "apply",
        { events, applyError, rollbackErrors },
      );
    }
    return fail("git-apply-failed", "git-apply-failed: git apply failed; touched paths restored", "apply", {
      events,
      applyError,
      rolledBack: true,
    });
  }
  return {
    ok: true,
    applied: true,
    patch,
    touchedPaths: finalTouched,
    sanitizedReport: filtered.sanitizedReport,
    sanitizedComments: filtered.sanitizedComments,
    events,
  };
}

// ── Teardown ────────────────────────────────────────────────────────

/** Remove the whole snapshot and every host-side companion. Best-effort
 * `chmod -R u+rwX` first (it does not follow links) so a directory the
 * agent made read-only cannot keep the snapshot alive. */
export async function destroySnapshotSandbox(
  handle: Pick<SandboxHandle, "sandboxDir" | "hostGitDir" | "manifestPath" | "patchPath"> &
    Partial<Pick<SandboxHandle, "emptyMaskPath">>,
): Promise<void> {
  const sandboxDir = path.resolve(handle.sandboxDir);
  if (!/\/bb-sandbox-[^/]+$/.test(sandboxDir)) {
    throw new SandboxError("sandbox-destroy-failed", "refusing to remove a non-sandbox directory");
  }
  if (await exists(sandboxDir)) {
    await new Promise<void>((resolve) => {
      execFile("chmod", ["-R", "u+rwX", "--", sandboxDir], { env: { PATH: SANDBOX_PATH_ENV } }, () => resolve());
    });
  }
  const targets = [
    sandboxDir,
    `${sandboxDir}.git-ref`,
    `${sandboxDir}.empty`,
    `${sandboxDir}.patch.diff`,
    `${sandboxDir}.manifest.json`,
  ];
  const errors: unknown[] = [];
  for (const target of targets) {
    try {
      await rm(target, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    throw new SandboxError("sandbox-destroy-failed", "snapshot could not be removed completely");
  }
}

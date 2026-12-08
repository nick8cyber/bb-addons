/**
 * Shared RPC contract, constants, schemas, and config/quarantine validators
 * for the orchestrator external worker pool (PLUG-485 §1–§4 / ADR-0062,
 * PLUG-486 §5–§6 / ADR-0070).
 *
 * Single source of truth shared between `server.ts`, `src/worker-pool.ts`,
 * `src/release-checks.ts`, `src/remote-delegate.ts`, `src/zero-leak-sandbox.ts`,
 * and `src/host.ts`.
 */
import { createHash } from "node:crypto";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const WORKER_POOL_PROTOCOL_VERSION = 3 as const;
export const MIN_HOST_SDK_COMPAT = "0.6.132" as const;

export const BUNDLE_CHUNK_BYTES = 262_144; // 256 KiB
export const FINAL_BUNDLE_CHUNK_TIMEOUT_MS = 120_000;
export const REMOTE_CHECK_STREAM_CAP_BYTES = 2_097_152; // 2 MiB UTF-8 per stream
export const MAX_REMOTE_CHECKS_MINUTES = 29;
export const MAX_HOST_RPC_TIMEOUT_MS = 30 * 60_000; // 30 min bb.host ceiling

export const REMOTE_SANDBOX_PROBE_CACHE_TTL_MS = 45_000;
export const MIN_REMOTE_SANDBOX_PROBE_CACHE_TTL_MS = 30_000;
export const MAX_REMOTE_SANDBOX_PROBE_CACHE_TTL_MS = 60_000;

export const DELEGATION_CHECKPOINT_INTERVAL_MS = 45_000;
export const MIN_DELEGATION_CHECKPOINT_INTERVAL_MS = 30_000;
export const MAX_DELEGATION_CHECKPOINT_INTERVAL_MS = 60_000;
export const REMOTE_DIRTY_FILES_CAP = 200;

export const LEASE_RENEW_INTERVAL_MS = 10_000;
export const WORKER_LEASE_KILL_MS = 30_000;
export const SERVER_LEASE_EXPIRE_MS = 60_000;
export const REMOTE_CLEANUP_BACKOFF_BASE_MS = 30_000;
export const REMOTE_CLEANUP_BACKOFF_MAX_MS = 3_600_000;

export const COOLDOWN_STEPS_MS = [30_000, 120_000, 600_000] as const;
export const COOLDOWN_RECOVERY_PINGS = 3;
export const BACKING_DISK_STATUS_MAX_AGE_MS = 120_000;

export const DEFAULT_BUNDLE_MAX_BYTES = 268_435_456; // 256 MiB
export const MIN_BUNDLE_MAX_BYTES = 1_048_576; // 1 MiB
export const MAX_BUNDLE_MAX_BYTES = 1_073_741_824; // 1 GiB

export const DEFAULT_WORKER_POOL_THRESHOLDS = {
  pingTimeoutMs: 2500,
  heartbeatFreshMs: 30_000,
  minFreeRamMb: 4096,
  minFreeDiskMb: 10_240,
  queueWaitTimeoutMs: 60_000,
  pollIntervalMs: 10_000,
} as const;

export const WORKER_POOL_DEFAULT_ACCEPTED_JSON = JSON.stringify({
  enabled: false,
  nodes: [],
});
export const ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON = "{}";

export const REMOTE_CHECK_RECEIPT_META_PREFIX = "release_remote_checks:";

export function remoteCheckReceiptMetaKey(releaseId: number): string {
  return `${REMOTE_CHECK_RECEIPT_META_PREFIX}${releaseId}`;
}

export type WorkerNodeState =
  | "healthy"
  | "busy"
  | "cooldown"
  | "draining"
  | "disabled";

export type DepsInstallScriptsPolicy = "ignore" | "sandbox-registry-only";

export const SHA40_RE = /^[0-9a-f]{40}$/;
export const SHA64_RE = /^[0-9a-f]{64}$/;
export const NODE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const QUARANTINE_TASK_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-[0-9]+$/;

export function isSafeIdentifier(value: string): boolean {
  return (
    typeof value === "string" &&
    SAFE_ID_RE.test(value) &&
    !value.includes("..")
  );
}

export const safeIdentifierSchema = z
  .string()
  .refine(isSafeIdentifier, "invalid identifier");

export function isSafeBranchName(branch: string): boolean {
  if (typeof branch !== "string" || branch.length === 0 || branch.length > 200) {
    return false;
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(branch)) return false;
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/")) {
    return false;
  }
  if (
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("/.") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes(".lock/")
  ) {
    return false;
  }
  return true;
}

export const safeBranchNameSchema = z
  .string()
  .refine(isSafeBranchName, "invalid branch name");

export function isValidAbsoluteSafePath(value: string): boolean {
  if (!value || !value.startsWith("/")) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  const parts = value.split("/");
  if (parts.some((segment) => segment === "..")) return false;
  return true;
}

export function formatDelegationLeaseId(
  delegationId: number,
  epoch: number,
): string {
  if (!Number.isInteger(delegationId) || delegationId < 1) {
    throw new Error(`Invalid delegationId for leaseId: ${String(delegationId)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid epoch for leaseId: ${String(epoch)}`);
  }
  return `del-${delegationId}-a${epoch}`;
}

/**
 * Validate and format the server-side quarantine ref for incoming worker
 * commits (§3.2: `refs/bb-incoming/<taskKey>/a<N>`, `N >= 1`).
 */
export function formatQuarantineRef(taskKey: string, epoch: number): string {
  if (typeof taskKey !== "string" || !QUARANTINE_TASK_KEY_RE.test(taskKey)) {
    throw new Error(`Invalid quarantine taskKey: ${String(taskKey)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid quarantine epoch: ${String(epoch)}`);
  }
  return `refs/bb-incoming/${taskKey}/a${epoch}`;
}

export function parseQuarantineRef(
  ref: string,
): { taskKey: string; epoch: number } | null {
  if (typeof ref !== "string") return null;
  if (ref.includes("..") || /[\x00-\x1f\x7f\s]/.test(ref)) return null;
  const m = /^refs\/bb-incoming\/([A-Z][A-Z0-9]{1,9}-[0-9]+)\/a([1-9][0-9]*)$/.exec(
    ref,
  );
  if (!m) return null;
  const epoch = Number(m[2]);
  if (!Number.isSafeInteger(epoch) || epoch < 1) return null;
  return { taskKey: m[1]!, epoch };
}

/**
 * Truncate a UTF-8 string to its trailing `maxBytes` bytes without splitting a
 * multi-byte UTF-8 sequence.
 */
export function truncateUtf8Tail(
  text: string,
  maxBytes: number = REMOTE_CHECK_STREAM_CAP_BYTES,
): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we land on a valid
  // leading byte and never emit replacement characters at the slice boundary.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Canonical SHA-256 over the check command string and, when the command
 * references a repo-local script file, that file's bytes at candidateSha.
 */
export function computeCheckScriptDigest(
  command: string,
  scriptContent?: string | Buffer | null,
): string {
  const hash = createHash("sha256");
  hash.update(command);
  if (scriptContent !== undefined && scriptContent !== null) {
    hash.update("\0");
    hash.update(scriptContent);
  }
  return hash.digest("hex");
}

/**
 * Canonical SHA-256 over a sorted list of `(relPath, sha256)` lockfile entries,
 * or `"none"` when the repository tree contains no `package-lock.json`.
 */
export function computeLockfileBundleDigest(
  entries: readonly { relPath: string; sha256: string }[],
): string {
  if (entries.length === 0) return "none";
  const sorted = [...entries].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
  const canonical = sorted.map((e) => `${e.relPath}:${e.sha256}\n`).join("");
  return sha256Hex(canonical);
}

/**
 * Extract the first repo-local script path referenced by a check command
 * (e.g. `scripts/check-changed-plugins.sh` or `./scripts/run.sh`).
 */
export function extractLocalCheckScriptPath(command: string): string | null {
  const tokens = command.trim().split(/\s+/);
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^['"]|['"]$/g, "");
    if (!token || token.startsWith("-")) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    if (
      token === "bash" ||
      token === "sh" ||
      token === "/bin/bash" ||
      token === "/bin/sh" ||
      token === "env" ||
      token === "node"
    ) {
      continue;
    }
    const normalized = token.startsWith("./") ? token.slice(2) : token;
    if (
      !normalized.startsWith("/") &&
      !normalized.includes("..") &&
      normalized.includes("/")
    ) {
      return normalized;
    }
    return null;
  }
  return null;
}

// ── Zod schemas for bb.host RPC contract (strict, no experimental_retryable) ──

export const workerHeartbeatResponseSchema = z
  .object({
    protocolVersion: z.number().int(),
    sandbox_boot_id: z.string(),
    runtimeAlive: z.boolean(),
    bwrapAvailable: z.boolean(),
    freeRamMb: z.number(),
    guestFreeDiskMb: z.number(),
    hostBackingFreeDiskMb: z.number().nullable(),
    effectiveFreeDiskMb: z.number(),
    hostBackingDiskError: z
      .enum(["host-backing-disk-stale", "host-backing-disk-unreadable"])
      .nullable()
      .optional(),
    nodeVersion: z.string(),
    arch: z.string(),
    activeCheckLeases: z.number().int().min(0),
    activeDelegationLeases: z.number().int().min(0).optional(),
  })
  .strict();

export type WorkerHeartbeatResponse = z.infer<
  typeof workerHeartbeatResponseSchema
>;

export const remoteCheckVerdictSchema = z
  .object({
    candidateSha: z.string(),
    checkScriptSha256: z.string(),
    lockfileSha256: z.string(),
    workerArch: z.string(),
    workerNodeVersion: z.string(),
    sandboxBootId: z.string(),
    treeDigest: z.string(),
    leaseAliveAtFinish: z.boolean(),
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    stdout: z.string(),
    stderr: z.string(),
    durationMs: z.number().min(0),
  })
  .strict();

export type RemoteCheckVerdict = z.infer<typeof remoteCheckVerdictSchema>;

export const remoteCheckReceiptSchema = z
  .object({
    candidateSha: z.string().regex(SHA40_RE),
    treeDigest: z.string().regex(SHA40_RE),
    workerArch: z.string().min(1),
    workerNodeVersion: z.string().min(1),
    checkScriptSha256: z.string().regex(SHA64_RE),
    lockfileSha256: z
      .string()
      .refine((v) => v === "none" || SHA64_RE.test(v), "invalid lockfileSha256"),
    recordedAt: z.number().int().nonnegative(),
  })
  .strict();

export type RemoteCheckReceipt = z.infer<typeof remoteCheckReceiptSchema>;

export const workerPoolHostContract = defineRpcContract({
  "worker-pool.ping": {
    experimental_retryable: false,
    input: z
      .object({
        cacheRoot: z.string().optional(),
        hostBackingDiskStatusPath: z.string().optional(),
      })
      .strict(),
    output: workerHeartbeatResponseSchema,
  },
  "worker-pool.cacheTips": {
    experimental_retryable: false,
    input: z
      .object({
        repoKey: z.string().regex(SHA64_RE),
        cacheRoot: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        tips: z.array(z.string().regex(SHA40_RE)),
      })
      .strict(),
  },
  "worker-pool.bundleChunk": {
    experimental_retryable: false,
    input: z
      .object({
        transferId: safeIdentifierSchema,
        repoKey: z.string().regex(SHA64_RE),
        candidateSha: z.string().regex(SHA40_RE),
        bundleRef: z.string().min(1).max(256).optional(),
        baseSha: z.string().regex(SHA40_RE).optional(),
        baseBundleRef: z.string().min(1).max(256).optional(),
        seq: z.number().int().min(0),
        dataBase64: z.string(),
        eof: z.boolean(),
        totalSha256: z.string().regex(SHA64_RE).optional(),
        bundleMaxBytes: z.number().int().min(MIN_BUNDLE_MAX_BYTES).max(MAX_BUNDLE_MAX_BYTES).optional(),
        cacheRoot: z.string().optional(),
      })
      .strict()
      .refine(
        (v) => Boolean(v.bundleRef || v.baseBundleRef),
        "either bundleRef or baseBundleRef is required",
      )
      .refine(
        (v) => !v.baseBundleRef || Boolean(v.baseSha),
        "baseSha is required when baseBundleRef is provided",
      )
      .refine(
        (v) => !v.eof || (typeof v.totalSha256 === "string" && SHA64_RE.test(v.totalSha256)),
        "totalSha256 is required when eof is true",
      ),
    output: z
      .object({
        protocolVersion: z.number().int(),
        ok: z.boolean(),
        errorCode: z.string().optional(),
        errorMessage: z.string().optional(),
        receivedBytes: z.number().int().min(0),
      })
      .strict(),
  },
  "worker-pool.runCheck": {
    experimental_retryable: false,
    input: z
      .object({
        leaseId: safeIdentifierSchema,
        repoKey: z.string().regex(SHA64_RE),
        candidateSha: z.string().regex(SHA40_RE),
        command: z.string().min(1),
        targetBranch: z.string().min(1).max(256).optional(),
        baseSha: z.string().regex(SHA40_RE).optional(),
        checkScriptSha256: z.string().regex(SHA64_RE),
        lockfileSha256: z.string().min(1),
        checksTimeoutMs: z.number().int().min(1000).max(MAX_HOST_RPC_TIMEOUT_MS),
        cacheRoot: z.string().optional(),
        depsInstallScripts: z.enum(["ignore", "sandbox-registry-only"]).optional(),
        extraEnv: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        ok: z.boolean(),
        errorCode: z.string().optional(),
        errorMessage: z.string().optional(),
        verdict: remoteCheckVerdictSchema.optional(),
      })
      .strict(),
  },
  "worker-pool.leaseRenew": {
    experimental_retryable: false,
    input: z
      .object({
        leaseId: safeIdentifierSchema,
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        sandbox_boot_id: z.string(),
        alive: z.boolean(),
      })
      .strict(),
  },
  "worker-pool.cancelCheck": {
    experimental_retryable: false,
    input: z
      .object({
        leaseId: safeIdentifierSchema,
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        cancelled: z.boolean(),
      })
      .strict(),
  },
  // ── Phase 3A RPC methods (PLUG-486, §5.1, ADR-0070) ──
  "worker-pool.probeSandbox": {
    experimental_retryable: false,
    input: z
      .object({
        includeLoopbackCheck: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        available: z.boolean(),
        code: z.literal("sandbox-unavailable").optional(),
        reason: z.string().optional(),
        stderr: z.string(),
        sandboxBootId: z.string(),
        loopbackIsolated: z.boolean(),
      })
      .strict(),
  },
  "worker-pool.prepareDelegation": {
    experimental_retryable: false,
    input: z
      .object({
        delegationId: z.number().int().min(1),
        taskKey: z.string().regex(QUARANTINE_TASK_KEY_RE),
        epoch: z.number().int().min(1),
        repoKey: z.string().regex(SHA64_RE),
        baseSha: z.string().regex(SHA40_RE),
        continueFromSha: z.string().regex(SHA40_RE).optional(),
        branchName: safeBranchNameSchema,
        targetBranch: safeBranchNameSchema.optional(),
        cacheRoot: z.string().optional(),
        leaseId: safeIdentifierSchema.optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        ok: z.boolean(),
        workspacePath: z.string().optional(),
        headSha: z.string().regex(SHA40_RE).optional(),
        branchName: z.string().optional(),
        sandboxBootId: z.string(),
        errorCode: z.string().optional(),
        errorMessage: z.string().optional(),
      })
      .strict(),
  },
  "worker-pool.pullSnapshot": {
    experimental_retryable: false,
    input: z
      .object({
        pullId: safeIdentifierSchema,
        delegationId: z.number().int().min(1),
        taskKey: z.string().regex(QUARANTINE_TASK_KEY_RE),
        epoch: z.number().int().min(1),
        baseSha: z.string().regex(SHA40_RE),
        lastPulledSha: z.string().regex(SHA40_RE).optional(),
        bundleMaxBytes: z.number().int().min(1).max(MAX_BUNDLE_MAX_BYTES),
        cacheRoot: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        ok: z.boolean(),
        hasBundle: z.boolean(),
        pullId: z.string().optional(),
        headSha: z.string().regex(SHA40_RE).optional(),
        branchName: z.string().nullable().optional(),
        bundleRef: z.string().optional(),
        dirty: z.boolean().optional(),
        dirtyFiles: z.array(z.string()).optional(),
        dirtyTruncated: z.boolean().optional(),
        totalBytes: z.number().int().min(0).optional(),
        totalSha256: z.string().regex(SHA64_RE).nullable().optional(),
        sandboxBootId: z.string(),
        errorCode: z.string().optional(),
        errorMessage: z.string().optional(),
      })
      .strict(),
  },
  "worker-pool.pullBundleChunk": {
    experimental_retryable: false,
    input: z
      .object({
        pullId: safeIdentifierSchema,
        offset: z.number().int().min(0),
        maxBytes: z.number().int().min(1).max(BUNDLE_CHUNK_BYTES),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        ok: z.boolean(),
        offset: z.number().int().min(0),
        dataBase64: z.string(),
        eof: z.boolean(),
        errorCode: z.string().optional(),
        errorMessage: z.string().optional(),
      })
      .strict(),
  },
  "worker-pool.pullBundleClose": {
    experimental_retryable: false,
    input: z
      .object({
        pullId: safeIdentifierSchema,
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        closed: z.boolean(),
      })
      .strict(),
  },
  "worker-pool.cleanupDelegation": {
    experimental_retryable: false,
    input: z
      .object({
        delegationId: z.number().int().min(1),
        epoch: z.number().int().min(1),
        cacheRoot: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        removed: z.boolean(),
        alreadyGone: z.boolean().optional(),
        killedPids: z.array(z.number().int().min(1)).optional(),
        errorMessage: z.string().optional(),
      })
      .strict(),
  },
  // ── Phase 3B RPC methods (PLUG-487, §7.1, ADR-0071) ──
  "worker-pool.renewDelegationLease": {
    experimental_retryable: false,
    input: z
      .object({
        delegationId: z.number().int().min(1),
        epoch: z.number().int().min(1),
        leaseId: safeIdentifierSchema,
        cacheRoot: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        sandboxBootId: z.string(),
        alive: z.boolean(),
        fenced: z.boolean(),
        processesAlive: z.boolean(),
        activeProcesses: z.number().int().min(0),
        errorCode: z.string().optional(),
      })
      .strict(),
  },
  "worker-pool.fenceDelegation": {
    experimental_retryable: false,
    input: z
      .object({
        delegationId: z.number().int().min(1),
        epoch: z.number().int().min(1),
        leaseId: safeIdentifierSchema.optional(),
        reason: z.string().max(256).optional(),
        cacheRoot: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        protocolVersion: z.number().int(),
        fenced: z.boolean(),
        killedPids: z.array(z.number().int().min(1)),
        sandboxBootId: z.string(),
        errorMessage: z.string().optional(),
      })
      .strict(),
  },
});

export type WorkerPoolHostContract = typeof workerPoolHostContract;

// ── Config types & parsers (§1.2) ─────────────────────────────────────────

export interface WorkerPoolNodeConfig {
  id: string;
  hostId: string;
  enabled: boolean;
  draining: boolean;
  maxCheckSlots: number;
  maxDelegateSlots: number;
  hostBackingDiskStatusPath?: string;
  cacheRoot?: string;
  depsInstallScripts: DepsInstallScriptsPolicy;
}

export interface WorkerPoolThresholds {
  pingTimeoutMs: number;
  heartbeatFreshMs: number;
  minFreeRamMb: number;
  minFreeDiskMb: number;
  queueWaitTimeoutMs: number;
  pollIntervalMs: number;
}

export interface WorkerPoolConfig {
  enabled: boolean;
  nodes: WorkerPoolNodeConfig[];
  thresholds: WorkerPoolThresholds;
  bundleMaxBytes: number;
}

export interface ParsedWorkerPoolConfig {
  config: WorkerPoolConfig;
  errors: string[];
}

export interface ParsedAllowRemoteWorkers {
  projects: Record<string, boolean>;
  errors: string[];
}

export function defaultWorkerPoolConfig(): WorkerPoolConfig {
  return {
    enabled: false,
    nodes: [],
    thresholds: { ...DEFAULT_WORKER_POOL_THRESHOLDS },
    bundleMaxBytes: DEFAULT_BUNDLE_MAX_BYTES,
  };
}

function parseIntInRange(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
  errors: string[],
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    errors.push(`${field}: expected integer, using ${fallback}`);
    return fallback;
  }
  if (raw < min || raw > max) {
    errors.push(`${field}: value ${raw} out of range [${min}, ${max}], using ${fallback}`);
    return fallback;
  }
  return raw;
}

/**
 * Parse and validate the `workerPool` setting (§1.2).
 * Invalid JSON or non-object value degrades fail-closed to `enabled: false`.
 */
export function parseWorkerPoolConfig(
  raw: string | null | undefined,
): ParsedWorkerPoolConfig {
  const errors: string[] = [];
  if (!raw || !raw.trim()) {
    return { config: defaultWorkerPoolConfig(), errors };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    errors.push(`workerPool: invalid JSON (${(e as Error).message})`);
    return { config: defaultWorkerPoolConfig(), errors };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push("workerPool: expected JSON object");
    return { config: defaultWorkerPoolConfig(), errors };
  }
  const obj = parsed as Record<string, unknown>;
  const enabled = obj.enabled === true;
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    errors.push("workerPool.enabled: expected boolean, defaulting to false");
  }

  const rawThresh =
    obj.thresholds && typeof obj.thresholds === "object" && !Array.isArray(obj.thresholds)
      ? (obj.thresholds as Record<string, unknown>)
      : {};
  if (
    obj.thresholds !== undefined &&
    (typeof obj.thresholds !== "object" || obj.thresholds === null || Array.isArray(obj.thresholds))
  ) {
    errors.push("workerPool.thresholds: expected object, using defaults");
  }

  const pingTimeoutMs = parseIntInRange(
    rawThresh.pingTimeoutMs,
    "thresholds.pingTimeoutMs",
    500,
    2500,
    DEFAULT_WORKER_POOL_THRESHOLDS.pingTimeoutMs,
    errors,
  );
  const heartbeatFreshMs = parseIntInRange(
    rawThresh.heartbeatFreshMs,
    "thresholds.heartbeatFreshMs",
    10_000,
    30_000,
    DEFAULT_WORKER_POOL_THRESHOLDS.heartbeatFreshMs,
    errors,
  );
  const minFreeRamMb = parseIntInRange(
    rawThresh.minFreeRamMb,
    "thresholds.minFreeRamMb",
    4096,
    Number.MAX_SAFE_INTEGER,
    DEFAULT_WORKER_POOL_THRESHOLDS.minFreeRamMb,
    errors,
  );
  const minFreeDiskMb = parseIntInRange(
    rawThresh.minFreeDiskMb,
    "thresholds.minFreeDiskMb",
    10_240,
    Number.MAX_SAFE_INTEGER,
    DEFAULT_WORKER_POOL_THRESHOLDS.minFreeDiskMb,
    errors,
  );
  const queueWaitTimeoutMs = parseIntInRange(
    rawThresh.queueWaitTimeoutMs,
    "thresholds.queueWaitTimeoutMs",
    0,
    60_000,
    DEFAULT_WORKER_POOL_THRESHOLDS.queueWaitTimeoutMs,
    errors,
  );
  let pollIntervalMs = parseIntInRange(
    rawThresh.pollIntervalMs,
    "thresholds.pollIntervalMs",
    3000,
    14_999,
    DEFAULT_WORKER_POOL_THRESHOLDS.pollIntervalMs,
    errors,
  );

  // §1.2: pollIntervalMs < Math.floor(heartbeatFreshMs / 2)
  const maxAllowedPoll = Math.max(3000, Math.floor(heartbeatFreshMs / 2) - 1);
  if (pollIntervalMs >= Math.floor(heartbeatFreshMs / 2)) {
    errors.push(
      `thresholds.pollIntervalMs: ${pollIntervalMs} >= floor(heartbeatFreshMs/2) (${Math.floor(heartbeatFreshMs / 2)}), clamped to ${maxAllowedPoll}`,
    );
    pollIntervalMs = maxAllowedPoll;
  }

  const bundleMaxBytes = parseIntInRange(
    obj.bundleMaxBytes,
    "bundleMaxBytes",
    MIN_BUNDLE_MAX_BYTES,
    MAX_BUNDLE_MAX_BYTES,
    DEFAULT_BUNDLE_MAX_BYTES,
    errors,
  );

  const nodes: WorkerPoolNodeConfig[] = [];
  if (obj.nodes !== undefined) {
    if (!Array.isArray(obj.nodes)) {
      errors.push("workerPool.nodes: expected array");
    } else {
      const seenIds = new Set<string>();
      const seenHostIds = new Set<string>();
      for (let i = 0; i < obj.nodes.length; i++) {
        const entry = obj.nodes[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push(`nodes[${i}]: expected object`);
          continue;
        }
        const n = entry as Record<string, unknown>;
        const id = typeof n.id === "string" ? n.id.trim() : "";
        const hostId = typeof n.hostId === "string" ? n.hostId.trim() : "";
        if (!id || !NODE_ID_RE.test(id)) {
          errors.push(`nodes[${i}].id: invalid node id`);
          continue;
        }
        if (!hostId) {
          errors.push(`nodes[${i}].hostId: required non-empty string`);
          continue;
        }
        if (seenIds.has(id)) {
          errors.push(`nodes[${i}]: duplicate id '${id}' skipped`);
          continue;
        }
        if (seenHostIds.has(hostId)) {
          errors.push(`nodes[${i}]: duplicate hostId for '${id}' skipped`);
          continue;
        }

        const nodeEnabled = n.enabled === undefined ? true : n.enabled;
        if (typeof nodeEnabled !== "boolean") {
          errors.push(`nodes[${i}].enabled: expected boolean`);
          continue;
        }
        const draining = n.draining === undefined ? false : n.draining;
        if (typeof draining !== "boolean") {
          errors.push(`nodes[${i}].draining: expected boolean`);
          continue;
        }
        const maxCheckSlots = n.maxCheckSlots === undefined ? 1 : n.maxCheckSlots;
        if (
          typeof maxCheckSlots !== "number" ||
          !Number.isInteger(maxCheckSlots) ||
          maxCheckSlots < 0 ||
          maxCheckSlots > 16
        ) {
          errors.push(`nodes[${i}].maxCheckSlots: expected integer 0..16`);
          continue;
        }
        const maxDelegateSlots =
          n.maxDelegateSlots === undefined ? 0 : n.maxDelegateSlots;
        if (
          typeof maxDelegateSlots !== "number" ||
          !Number.isInteger(maxDelegateSlots) ||
          maxDelegateSlots < 0 ||
          maxDelegateSlots > 16
        ) {
          errors.push(`nodes[${i}].maxDelegateSlots: expected integer 0..16`);
          continue;
        }

        let hostBackingDiskStatusPath: string | undefined;
        if (n.hostBackingDiskStatusPath !== undefined && n.hostBackingDiskStatusPath !== null && n.hostBackingDiskStatusPath !== "") {
          if (
            typeof n.hostBackingDiskStatusPath !== "string" ||
            !isValidAbsoluteSafePath(n.hostBackingDiskStatusPath)
          ) {
            errors.push(`nodes[${i}].hostBackingDiskStatusPath: expected safe absolute path`);
            continue;
          }
          hostBackingDiskStatusPath = n.hostBackingDiskStatusPath;
        }

        let cacheRoot: string | undefined;
        if (n.cacheRoot !== undefined && n.cacheRoot !== null && n.cacheRoot !== "") {
          if (
            typeof n.cacheRoot !== "string" ||
            !isValidAbsoluteSafePath(n.cacheRoot)
          ) {
            errors.push(`nodes[${i}].cacheRoot: expected safe absolute path`);
            continue;
          }
          cacheRoot = n.cacheRoot;
        }

        let depsInstallScripts: DepsInstallScriptsPolicy = "ignore";
        if (n.depsInstallScripts !== undefined) {
          if (
            n.depsInstallScripts !== "ignore" &&
            n.depsInstallScripts !== "sandbox-registry-only"
          ) {
            errors.push(`nodes[${i}].depsInstallScripts: expected 'ignore' or 'sandbox-registry-only'`);
            continue;
          }
          depsInstallScripts = n.depsInstallScripts;
        }

        seenIds.add(id);
        seenHostIds.add(hostId);
        nodes.push({
          id,
          hostId,
          enabled: nodeEnabled,
          draining,
          maxCheckSlots,
          maxDelegateSlots,
          ...(hostBackingDiskStatusPath ? { hostBackingDiskStatusPath } : {}),
          ...(cacheRoot ? { cacheRoot } : {}),
          depsInstallScripts,
        });
      }
    }
  }

  return {
    config: {
      enabled,
      nodes,
      thresholds: {
        pingTimeoutMs,
        heartbeatFreshMs,
        minFreeRamMb,
        minFreeDiskMb,
        queueWaitTimeoutMs,
        pollIntervalMs,
      },
      bundleMaxBytes,
    },
    errors,
  };
}

/**
 * Parse the fail-closed per-project `allowRemoteWorkers` setting (§1.2).
 * Only strict boolean `true` values are treated as allowed.
 */
export function parseAllowRemoteWorkers(
  raw: string | null | undefined,
): ParsedAllowRemoteWorkers {
  const errors: string[] = [];
  if (!raw || !raw.trim()) {
    return { projects: {}, errors };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    errors.push(`allowRemoteWorkers: invalid JSON (${(e as Error).message})`);
    return { projects: {}, errors };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push("allowRemoteWorkers: expected JSON object");
    return { projects: {}, errors };
  }
  const projects: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== "boolean") {
      errors.push(`allowRemoteWorkers.${k}: expected boolean, treated as false`);
      projects[k] = false;
    } else {
      projects[k] = v;
    }
  }
  return { projects, errors };
}

export function isProjectAllowedRemoteWorkers(
  rawAccepted: string | null | undefined,
  projectId: string | null | undefined,
): boolean {
  if (!projectId || !projectId.trim()) return false;
  const { projects } = parseAllowRemoteWorkers(rawAccepted);
  return projects[projectId] === true;
}

export function isWorkerPoolSettingPendingApproval(
  setting: "workerPool" | "allowRemoteWorkers",
  currentRaw: string | null | undefined,
  acceptedRaw: string | null | undefined,
): boolean {
  const defaultVal =
    setting === "workerPool"
      ? WORKER_POOL_DEFAULT_ACCEPTED_JSON
      : ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON;
  const normCurrent = currentRaw && currentRaw.trim() ? currentRaw : defaultVal;
  const normAccepted = acceptedRaw && acceptedRaw.trim() ? acceptedRaw : defaultVal;
  return normCurrent !== normAccepted;
}

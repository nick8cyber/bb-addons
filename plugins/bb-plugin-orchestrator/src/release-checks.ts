/**
 * Remote CheckRunner, managed 60s queue + local PLUG-483 fallback, verdict
 * binding, step-3 cross-arch control check, persistent `plugin_meta` receipt,
 * and fast step-6 `verifyLocalPrePublishIntegrity` (PLUG-485, §4.1–§4.3, ADR-0062).
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { OrchestratorError } from "./errors.js";
import { createT, type T } from "./i18n/index.js";
import type { DelegationStore, ReleaseRow } from "./store.js";
import {
  LEASE_RENEW_INTERVAL_MS,
  MAX_REMOTE_CHECKS_MINUTES,
  SERVER_LEASE_EXPIRE_MS,
  SHA40_RE,
  WORKER_POOL_PROTOCOL_VERSION,
  computeCheckScriptDigest,
  computeLockfileBundleDigest,
  extractLocalCheckScriptPath,
  remoteCheckReceiptMetaKey,
  remoteCheckReceiptSchema,
  sha256Hex,
  type RemoteCheckReceipt,
  type RemoteCheckVerdict,
} from "./worker-pool-contract.js";
import {
  WORKER_POOL_RPC_TIMEOUTS,
  WorkerPoolHealth,
  computeRunCheckRpcTimeoutMs,
  streamGitBundle,
  type AcquiredCheckSlot,
} from "./worker-pool.js";

const T_RU = createT("ru");
const NATIVE_ARTIFACT_PATH_RE =
  /(?:^|\/)(?:binding\.gyp|CMakeLists\.txt|Cargo\.toml)$|\.(?:node|so|dylib|wasm)$/i;
const NATIVE_OPTIONAL_DEPS_HINT_RE =
  /"optionalDependencies"|"cpu"\s*:|"os"\s*:|better-sqlite3|@esbuild\/|-(?:linux|darwin|win32)-(?:arm64|x64)/i;

/** §45.3: save the same localized failure line for local and pooled checks. */
export function checksFailedNotice(t: T, taskKey: string, error: string): { text: string } {
  return { text: t("rel.checksFailedNotice", { taskKey, error: error.slice(0, 600) }) };
}

function runGitAsync(
  repoPath: string,
  args: readonly string[],
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["-C", repoPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    child.once("error", (e) => {
      resolvePromise({ exitCode: 127, stdout: "", stderr: e.message });
    });
    child.once("close", (code) => {
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function runGitBufferAsync(
  repoPath: string,
  args: readonly string[],
): Promise<{ exitCode: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["-C", repoPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    child.once("error", (e) => {
      resolvePromise({ exitCode: 127, stdout: Buffer.alloc(0), stderr: e.message });
    });
    child.once("close", (code) => {
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

interface GitTreeEntry {
  mode: string;
  type: string;
  oid: string;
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
      throw new Error(`symlink forbidden in commit tree at ${prefix}`);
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
    throw new Error(
      `symlink or non-regular git entry forbidden at ${relPath} (mode ${entry.mode})`,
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

export interface ExpectedCheckBinding {
  candidateSha: string;
  expectedTreeDigest: string;
  checkScriptSha256: string;
  lockfileSha256: string;
}

/**
 * Compute the expected cryptographic binding tuple on the primary server
 * strictly from the Git commit object `candidateSha` (`git ls-tree -r -z` +
 * raw `git cat-file blob` Buffers, never reading the working tree and
 * rejecting symlinks mode `120000`) (§4.1 п.1).
 */
export async function computeExpectedCheckBinding(
  repoPath: string,
  candidateSha: string,
  command: string,
): Promise<ExpectedCheckBinding> {
  const treeRes = await runGitAsync(repoPath, [
    "rev-parse",
    "--verify",
    `${candidateSha}^{tree}`,
  ]);
  if (treeRes.exitCode !== 0 || !SHA40_RE.test(treeRes.stdout.trim())) {
    throw new Error(
      `cannot resolve tree digest for ${candidateSha}: ${treeRes.stderr.trim()}`,
    );
  }
  const expectedTreeDigest = treeRes.stdout.trim();
  const treeMap = await listGitTreeEntries(repoPath, candidateSha);

  const localScriptPath = extractLocalCheckScriptPath(command);
  let scriptContent: Buffer | null = null;
  if (localScriptPath) {
    scriptContent = await readRegularBlobFromTree(
      repoPath,
      candidateSha,
      treeMap,
      localScriptPath,
    );
  }
  const checkScriptSha256 = computeCheckScriptDigest(command, scriptContent);

  const lockPaths: string[] = [];
  for (const [relPath, entry] of treeMap.entries()) {
    if (
      relPath === "package-lock.json" ||
      relPath.endsWith("/package-lock.json")
    ) {
      if (
        entry.type !== "blob" ||
        (entry.mode !== "100644" && entry.mode !== "100755")
      ) {
        throw new Error(
          `symlink or non-regular package-lock.json forbidden at ${relPath}`,
        );
      }
      lockPaths.push(relPath);
    }
  }
  lockPaths.sort();

  const entries: { relPath: string; sha256: string }[] = [];
  for (const rel of lockPaths) {
    const bytes = await readRegularBlobFromTree(
      repoPath,
      candidateSha,
      treeMap,
      rel,
    );
    if (bytes !== null) {
      entries.push({ relPath: rel, sha256: sha256Hex(bytes) });
    }
  }
  const lockfileSha256 = computeLockfileBundleDigest(entries);

  return {
    candidateSha,
    expectedTreeDigest,
    checkScriptSha256,
    lockfileSha256,
  };
}

/**
 * Verify every binding field of `RemoteCheckVerdict` against the server's
 * expected tuple (§4.1 п.1, P8a). Any mismatch rejects the verdict fail-closed.
 */
export function verifyRemoteCheckVerdict(
  verdict: RemoteCheckVerdict,
  expected: ExpectedCheckBinding,
  expectedBootId: string,
): { ok: true } | { ok: false; reason: string } {
  if (verdict.candidateSha !== expected.candidateSha) {
    return { ok: false, reason: "verdict-candidate-sha-mismatch" };
  }
  if (verdict.checkScriptSha256 !== expected.checkScriptSha256) {
    return { ok: false, reason: "verdict-check-script-mismatch" };
  }
  if (verdict.lockfileSha256 !== expected.lockfileSha256) {
    return { ok: false, reason: "verdict-lockfile-sha-mismatch" };
  }
  if (verdict.treeDigest !== expected.expectedTreeDigest) {
    return { ok: false, reason: "verdict-tree-digest-mismatch" };
  }
  if (!expectedBootId || verdict.sandboxBootId !== expectedBootId) {
    return { ok: false, reason: "verdict-sandbox-boot-id-mismatch" };
  }
  if (verdict.leaseAliveAtFinish !== true) {
    return { ok: false, reason: "verdict-lease-dead-at-finish" };
  }
  if (!verdict.workerArch || !verdict.workerArch.trim()) {
    return { ok: false, reason: "verdict-missing-worker-arch" };
  }
  return { ok: true };
}

/**
 * Inspect the release diff (`baseSha...candidateSha`) for architecture-dependent
 * native artifacts (`*.node`, `binding.gyp`, `CMakeLists.txt`, `Cargo.toml`,
 * `*.so`, `*.dylib`, `*.wasm`, or CPU/OS-bound `optionalDependencies` changes)
 * (§4.1 п.2, P8b).
 */
export async function diffHasNativeArtifacts(
  repoPath: string,
  baseSha: string | undefined,
  candidateSha: string,
): Promise<boolean> {
  let files: string[];
  if (baseSha && SHA40_RE.test(baseSha) && baseSha !== candidateSha) {
    const diffNames = await runGitAsync(repoPath, [
      "diff",
      "--name-only",
      `${baseSha}...${candidateSha}`,
    ]);
    files =
      diffNames.exitCode === 0
        ? diffNames.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
  } else {
    const ls = await runGitAsync(repoPath, [
      "ls-tree",
      "-r",
      "--name-only",
      candidateSha,
    ]);
    files =
      ls.exitCode === 0
        ? ls.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
  }

  for (const f of files) {
    if (NATIVE_ARTIFACT_PATH_RE.test(f)) return true;
  }

  const pkgFiles = files.filter(
    (f) =>
      f === "package.json" ||
      f.endsWith("/package.json") ||
      f === "package-lock.json" ||
      f.endsWith("/package-lock.json"),
  );
  for (const pkgFile of pkgFiles) {
    const diffRes =
      baseSha && SHA40_RE.test(baseSha) && baseSha !== candidateSha
        ? await runGitAsync(repoPath, [
            "diff",
            `${baseSha}...${candidateSha}`,
            "--",
            pkgFile,
          ])
        : await runGitAsync(repoPath, [
            "cat-file",
            "blob",
            `${candidateSha}:${pkgFile}`,
          ]);
    if (diffRes.exitCode === 0 && NATIVE_OPTIONAL_DEPS_HINT_RE.test(diffRes.stdout)) {
      return true;
    }
  }
  return false;
}

export type RemoteSingleCommandResult =
  | {
      kind: "passed";
      verdict: RemoteCheckVerdict;
      binding: ExpectedCheckBinding;
    }
  | {
      kind: "check-failed";
      verdict: RemoteCheckVerdict;
    }
  | {
      kind: "node-failure";
      nodeId: string;
      reason: string;
    };

export interface RemoteCheckRunnerOptions {
  leaseRenewIntervalMs?: number;
  serverLeaseExpireMs?: number;
  monotonicNowMs?: () => number;
}

/**
 * Executes a single check command on an acquired worker slot with streaming
 * bundle delivery, monotonic 10s lease renewal / 60s expiry detection, boot-id
 * watch, and full cryptographic verdict binding verification (§3–§4).
 */
export class RemoteCheckRunner {
  private readonly pool: WorkerPoolHealth;
  private readonly leaseRenewIntervalMs: number;
  private readonly serverLeaseExpireMs: number;
  private readonly monotonicNowMs: () => number;

  constructor(pool: WorkerPoolHealth, opts: RemoteCheckRunnerOptions = {}) {
    this.pool = pool;
    this.leaseRenewIntervalMs =
      opts.leaseRenewIntervalMs ?? LEASE_RENEW_INTERVAL_MS;
    this.serverLeaseExpireMs = opts.serverLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
    this.monotonicNowMs =
      opts.monotonicNowMs ?? (() => pool.getMonotonicNowMs());
  }

  async runCommandOnSlot(args: {
    slot: AcquiredCheckSlot;
    repoPath: string;
    repoKey: string;
    candidateSha: string;
    baseSha?: string;
    targetBranch?: string;
    command: string;
    checksTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<RemoteSingleCommandResult> {
    const hostClient = this.pool.getHostClient();
    if (!hostClient) {
      return {
        kind: "node-failure",
        nodeId: args.slot.node.id,
        reason: "bb-host-transport-unavailable",
      };
    }

    const binding = await computeExpectedCheckBinding(
      args.repoPath,
      args.candidateSha,
      args.command,
    );

    const leaseId = `lease-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const { node, bootId: startBootId } = args.slot;

    // 1. Stream Git bundle (with cache-hit short-circuit and prerequisite fallback)
    try {
      await streamGitBundle({
        repoPath: args.repoPath,
        repoKey: args.repoKey,
        hostId: node.hostId,
        hostClient,
        candidateSha: args.candidateSha,
        baseSha: args.baseSha,
        bundleMaxBytes: this.pool.getConfig().bundleMaxBytes,
        cacheRoot: node.cacheRoot,
        signal: args.signal,
      });
    } catch (err) {
      if (args.signal?.aborted) {
        throw err;
      }
      const reason = `bundle-failed: ${(err as Error).message}`;
      this.pool.reportNodeFailure(node.id, reason);
      return { kind: "node-failure", nodeId: node.id, reason };
    }

    // 2. Run check with monotonic 10s lease renewal and >= 60s server lease expiry
    const callAbort = new AbortController();
    let leaseFailureReason: string | null = null;
    let lastAckMonoMs = this.monotonicNowMs();

    const onExternalAbort = () => {
      callAbort.abort();
    };
    args.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (args.signal?.aborted) {
      callAbort.abort();
    }

    const unsubBoot = this.pool.onNodeBootChanged(node.id, (newBootId) => {
      leaseFailureReason =
        newBootId === null ? "worker-node-disabled" : "sandbox-boot-id-changed";
      callAbort.abort();
    });

    let leaseExpireTimer: ReturnType<typeof setTimeout> | null = null;
    const armLeaseExpireTimer = () => {
      if (leaseExpireTimer) {
        clearTimeout(leaseExpireTimer);
        leaseExpireTimer = null;
      }
      if (callAbort.signal.aborted) return;
      const elapsed = this.monotonicNowMs() - lastAckMonoMs;
      const remaining = Math.max(0, this.serverLeaseExpireMs - elapsed);
      leaseExpireTimer = setTimeout(() => {
        leaseExpireTimer = null;
        if (callAbort.signal.aborted) return;
        const nowElapsed = this.monotonicNowMs() - lastAckMonoMs;
        if (nowElapsed >= this.serverLeaseExpireMs) {
          leaseFailureReason = `server-lease-expired (${nowElapsed}ms >= ${this.serverLeaseExpireMs}ms)`;
          callAbort.abort();
        } else {
          armLeaseExpireTimer();
        }
      }, remaining);
      leaseExpireTimer.unref?.();
    };
    armLeaseExpireTimer();

    const renewTimer = setInterval(() => {
      if (callAbort.signal.aborted) return;
      const elapsed = this.monotonicNowMs() - lastAckMonoMs;
      if (elapsed >= this.serverLeaseExpireMs) {
        leaseFailureReason = `server-lease-expired (${elapsed}ms >= ${this.serverLeaseExpireMs}ms)`;
        callAbort.abort();
        return;
      }
      void hostClient
        .call(
          "worker-pool.leaseRenew",
          { leaseId },
          {
            hostId: node.hostId,
            timeoutMs: WORKER_POOL_RPC_TIMEOUTS.leaseRenewMs,
            signal: callAbort.signal,
          },
        )
        .then((res) => {
          if (callAbort.signal.aborted) return;
          if (
            res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION ||
            res.sandbox_boot_id !== startBootId
          ) {
            leaseFailureReason = "lease-renew-boot-changed";
            callAbort.abort();
            return;
          }
          if (res.alive) {
            lastAckMonoMs = this.monotonicNowMs();
            armLeaseExpireTimer();
          } else {
            leaseFailureReason = "worker-lease-not-alive";
            callAbort.abort();
          }
        })
        .catch(() => {
          const sinceAck = this.monotonicNowMs() - lastAckMonoMs;
          if (sinceAck >= this.serverLeaseExpireMs) {
            leaseFailureReason = `server-lease-expired (${sinceAck}ms >= ${this.serverLeaseExpireMs}ms)`;
            callAbort.abort();
          }
        });
    }, this.leaseRenewIntervalMs);

    const rpcTimeoutMs = computeRunCheckRpcTimeoutMs(args.checksTimeoutMs);
    let removeRaceAbort: (() => void) | undefined;
    try {
      const runCallPromise = hostClient.call(
        "worker-pool.runCheck",
        {
          leaseId,
          repoKey: args.repoKey,
          candidateSha: args.candidateSha,
          command: args.command,
          ...(args.targetBranch ? { targetBranch: args.targetBranch } : {}),
          ...(args.baseSha ? { baseSha: args.baseSha } : {}),
          checkScriptSha256: binding.checkScriptSha256,
          lockfileSha256: binding.lockfileSha256,
          checksTimeoutMs: args.checksTimeoutMs,
          ...(node.cacheRoot ? { cacheRoot: node.cacheRoot } : {}),
          depsInstallScripts: node.depsInstallScripts,
        },
        {
          hostId: node.hostId,
          timeoutMs: rpcTimeoutMs,
          signal: callAbort.signal,
        },
      );
      // Prevent unhandled rejection when abortPromise wins Promise.race on a wedged call
      runCallPromise.catch(() => {});

      const abortPromise = new Promise<never>((_, rejectAbort) => {
        const rejectNow = () => {
          rejectAbort(
            new Error(
              leaseFailureReason ??
                (args.signal?.aborted ? "aborted" : "worker-run-check-aborted"),
            ),
          );
        };
        if (callAbort.signal.aborted) {
          rejectNow();
          return;
        }
        callAbort.signal.addEventListener("abort", rejectNow, { once: true });
        removeRaceAbort = () =>
          callAbort.signal.removeEventListener("abort", rejectNow);
      });

      const res = await Promise.race([runCallPromise, abortPromise]);

      if (leaseFailureReason) {
        if (leaseFailureReason !== "worker-node-disabled") {
          this.pool.reportNodeFailure(node.id, leaseFailureReason);
        }
        return { kind: "node-failure", nodeId: node.id, reason: leaseFailureReason };
      }

      if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
        const reason = `protocol-version-mismatch: ${res.protocolVersion}`;
        this.pool.reportNodeFailure(node.id, reason);
        return { kind: "node-failure", nodeId: node.id, reason };
      }

      if (!res.ok || !res.verdict) {
        const reason = res.errorCode ?? res.errorMessage ?? "worker-run-check-failed";
        this.pool.reportNodeFailure(node.id, reason);
        return { kind: "node-failure", nodeId: node.id, reason };
      }

      const verified = verifyRemoteCheckVerdict(
        res.verdict,
        binding,
        startBootId,
      );
      if (!verified.ok) {
        this.pool.reportNodeFailure(node.id, verified.reason);
        return { kind: "node-failure", nodeId: node.id, reason: verified.reason };
      }

      // §4.2 п.1: Genuine test failure / command timeout under live verified lease ->
      // DO NOT cooldown node and DO NOT retry locally!
      if (res.verdict.timedOut || res.verdict.exitCode !== 0) {
        return { kind: "check-failed", verdict: res.verdict };
      }

      return { kind: "passed", verdict: res.verdict, binding };
    } catch (err) {
      // Best-effort worker-pool.cancelCheck on any abort (external, lease expiry, disabled)
      // except when the worker already rebooted (sandbox-boot-id-changed).
      if (
        (args.signal?.aborted || callAbort.signal.aborted) &&
        leaseFailureReason !== "sandbox-boot-id-changed" &&
        leaseFailureReason !== "lease-renew-boot-changed"
      ) {
        void hostClient
          .call(
            "worker-pool.cancelCheck",
            { leaseId },
            {
              hostId: node.hostId,
              timeoutMs: WORKER_POOL_RPC_TIMEOUTS.cancelCheckMs,
            },
          )
          .catch(() => {});
      }
      if (args.signal?.aborted) {
        throw err;
      }
      const reason =
        leaseFailureReason ?? `transport-error: ${(err as Error).message || "failed"}`;
      if (leaseFailureReason !== "worker-node-disabled") {
        this.pool.reportNodeFailure(node.id, reason);
      }
      return { kind: "node-failure", nodeId: node.id, reason };
    } finally {
      clearInterval(renewTimer);
      if (leaseExpireTimer) clearTimeout(leaseExpireTimer);
      removeRaceAbort?.();
      unsubBoot();
      args.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

export interface FormatCheckFailureFn {
  (
    t: T,
    check: string,
    res: { stdout?: string; stderr?: string; exitCode: number | null },
    customHeader?: string,
  ): string;
}

export interface RunReleaseChecksWithPoolInput {
  pool: WorkerPoolHealth | null | undefined;
  store: DelegationStore;
  repo: string;
  repoRoot?: string;
  settingsProjectId: string | null | undefined;
  checks: readonly string[];
  checksMinutes: number;
  releaseId: number;
  taskKey: string;
  candidateSha: string;
  baseSha?: string;
  targetBranch?: string;
  /** Existing local check runner (`runProjectChecks` in `src/release.ts` under PLUG-483). */
  runLocalChecks: (remainingChecks: readonly string[]) => Promise<void>;
  /** Existing failure formatter (`formatCheckFailure` in `src/release.ts`). */
  formatCheckFailure: FormatCheckFailureFn;
  t?: T;
  now?: () => number;
  signal?: AbortSignal;
  isStopped?: () => boolean;
  /** Override local architecture for cross-arch testing (default `process.arch`). */
  localArch?: string;
  runnerOptions?: RemoteCheckRunnerOptions;
  log?: {
    info?(m: string): void;
    warn?(m: string): void;
  };
}

export interface RunReleaseChecksWithPoolOutcome {
  executed: "none" | "local" | "remote" | "remote-plus-local-control" | "local-fallback";
  receipt?: RemoteCheckReceipt;
  fallbackReason?: string;
}

/**
 * Orchestrate Step 3 release checks between external `WorkerPoolHealth` nodes
 * and the local `PLUG-483` shield (`runProjectChecks`), enforcing:
 * - instant 0ms local path when disabled / project not allowed / `checksMinutes > 29` / no eligible nodes;
 * - genuine red tests (`exitCode !== 0` / `timedOut` under live lease) fail immediately via `formatCheckFailure` with ZERO local retries;
 * - transport/lease/verdict failures move node to `cooldown`, allow up to 1 remote retry on another `healthy` node, wait up to `queueWaitTimeoutMs` (60s) in FIFO queue updating `last_output_line`, and fall back transparently to `runLocalChecks` (`PLUG-483`);
 * - cross-arch native artifacts trigger local control check on step 3; otherwise persist `RemoteCheckReceipt` in `plugin_meta`.
 */
export async function runReleaseChecksWithPool(
  input: RunReleaseChecksWithPoolInput,
): Promise<RunReleaseChecksWithPoolOutcome> {
  if (input.checks.length === 0) return { executed: "none" };

  const t = input.t ?? T_RU;
  const now = input.now ?? (() => Date.now());
  const pool = input.pool;

  // §4.3 п.1: Instant 0ms local path
  if (!pool || !pool.getConfig().enabled || !pool.sdkTransportAvailable) {
    await input.runLocalChecks(input.checks);
    return { executed: "local" };
  }
  if (!pool.isProjectAllowed(input.settingsProjectId)) {
    await input.runLocalChecks(input.checks);
    return { executed: "local" };
  }
  if (input.checksMinutes > MAX_REMOTE_CHECKS_MINUTES) {
    input.log?.info?.(
      `orchestrator: checksMinutes (${input.checksMinutes}) exceeds bb.host 30m RPC cap — running release checks locally`,
    );
    await input.runLocalChecks(input.checks);
    return { executed: "local" };
  }
  if (!pool.hasEligibleCheckNodes()) {
    await input.runLocalChecks(input.checks);
    return { executed: "local" };
  }

  const runner = new RemoteCheckRunner(pool, input.runnerOptions);
  const canonicalRepoId = resolve(input.repoRoot ?? input.repo);
  const repoKey = sha256Hex(`repo:${canonicalRepoId}`);
  const checksTimeoutMs = Math.max(1, input.checksMinutes) * 60_000;
  const queueBudgetMs = pool.getConfig().thresholds.queueWaitTimeoutMs;
  const localArch = input.localArch ?? process.arch;

  let lastVerdict: RemoteCheckVerdict | null = null;
  let lastBinding: ExpectedCheckBinding | null = null;
  let sawCrossArch = false;

  for (let i = 0; i < input.checks.length; i++) {
    if (input.isStopped?.() || input.signal?.aborted) {
      throw new OrchestratorError("release-refused", "release stopped before checks completed");
    }

    const check = input.checks[i]!;
    const detail = `${i + 1}/${input.checks.length} ${check.slice(0, 120)}`;
    const trans = input.store.transitionReleaseStage(
      input.releaseId,
      "checks",
      detail,
      now(),
    );
    if (!trans.ok) {
      throw new OrchestratorError("release-refused", "release no longer auditing");
    }

    const failedNodes = new Set<string>();
    let remoteRetries = 0;
    let commandDone = false;

    while (!commandDone) {
      const slot = await pool.acquireCheckSlot({
        excludeNodeIds: failedNodes,
        timeoutMs: queueBudgetMs,
        signal: input.signal,
        onQueued: (depth, budgetMs) => {
          input.store.updateReleaseOutputLine(
            input.releaseId,
            t("rel.poolQueueWait", {
              depth,
              sec: Math.ceil(budgetMs / 1000),
            }),
            trans.stageVersion,
          );
        },
      });

      if (!slot) {
        if (input.signal?.aborted || input.isStopped?.()) {
          throw new OrchestratorError("release-refused", "release cancelled while waiting for worker slot");
        }
        const reason =
          failedNodes.size > 0
            ? `remote-worker-failed (${[...failedNodes].join(",")})`
            : "pool-queue-timeout";
        input.log?.info?.(
          `orchestrator: release checks fallback to local (${reason})`,
        );
        await input.runLocalChecks(input.checks.slice(i));
        return { executed: "local-fallback", fallbackReason: reason };
      }

      let outcome: RemoteSingleCommandResult;
      try {
        outcome = await runner.runCommandOnSlot({
          slot,
          repoPath: input.repo,
          repoKey,
          candidateSha: input.candidateSha,
          baseSha: input.baseSha,
          targetBranch: input.targetBranch,
          command: check,
          checksTimeoutMs,
          signal: input.signal,
        });
      } catch (err) {
        if (input.signal?.aborted || input.isStopped?.()) {
          throw new OrchestratorError(
            "release-refused",
            "release cancelled during remote checks",
          );
        }
        throw err;
      } finally {
        slot.release();
      }

      if (outcome.kind === "passed") {
        lastVerdict = outcome.verdict;
        lastBinding = outcome.binding;
        if (outcome.verdict.workerArch !== localArch) {
          sawCrossArch = true;
        }
        commandDone = true;
        break;
      }

      if (outcome.kind === "check-failed") {
        // §4.2 п.1: Genuine test failure / command timeout under live lease ->
        // formatCheckFailure, NO local retry, NO cooldown!
        const customHeader = outcome.verdict.timedOut
          ? t("rel.checkTimeout", { command: check, min: input.checksMinutes })
          : undefined;
        const errMsg = input.formatCheckFailure(
          t,
          check,
          {
            stdout: outcome.verdict.stdout,
            stderr: outcome.verdict.stderr,
            exitCode: outcome.verdict.exitCode,
          },
          customHeader,
        );
        input.store.failReleaseIfAuditing(
          input.releaseId, errMsg, checksFailedNotice(t, input.taskKey, errMsg),
        );
        throw new OrchestratorError("release-refused", errMsg);
      }

      // outcome.kind === "node-failure" (§4.2 п.2):
      // Node is already in cooldown. Allow at most 1 remote retry on another healthy node.
      failedNodes.add(outcome.nodeId);
      if (remoteRetries >= 1 || !pool.hasEligibleCheckNodes(failedNodes)) {
        input.log?.info?.(
          `orchestrator: release checks fallback to local (${outcome.reason})`,
        );
        await input.runLocalChecks(input.checks.slice(i));
        return { executed: "local-fallback", fallbackReason: outcome.reason };
      }
      remoteRetries += 1;
    }
  }

  // §4.1 п.2: Cross-arch native artifact control check on Step 3 (within checksMinutes)
  if (sawCrossArch) {
    const hasNative = await diffHasNativeArtifacts(
      input.repo,
      input.baseSha,
      input.candidateSha,
    );
    if (hasNative) {
      input.log?.info?.(
        `orchestrator: cross-arch (${lastVerdict?.workerArch} vs ${localArch}) native artifacts detected — running local control check on step 3`,
      );
      await input.runLocalChecks(input.checks);
      input.store.deleteRemoteCheckReceipt(input.releaseId);
      return { executed: "remote-plus-local-control" };
    }
  }

  if (lastVerdict && lastBinding) {
    const receipt: RemoteCheckReceipt = {
      candidateSha: lastBinding.candidateSha,
      treeDigest: lastBinding.expectedTreeDigest,
      workerArch: lastVerdict.workerArch,
      workerNodeVersion: lastVerdict.workerNodeVersion,
      checkScriptSha256: lastBinding.checkScriptSha256,
      lockfileSha256: lastBinding.lockfileSha256,
      recordedAt: now(),
    };
    input.store.metaSet(
      remoteCheckReceiptMetaKey(input.releaseId),
      JSON.stringify(receipt),
    );
    return { executed: "remote", receipt };
  }

  return { executed: "remote" };
}

export interface PrePublishIntegrityResult {
  ok: true;
  skipped: boolean;
  receipt?: RemoteCheckReceipt;
}

/**
 * Fast local pre-publish integrity check before Step 6 (`publishReleaseLocked`,
 * §4.1 п.2 r38.3, P8c).
 *
 * Reads persistent `release_remote_checks:<releaseId>` from `plugin_meta`
 * (survives server restart) and verifies ONLY the immutable commit object
 * `targetSha = row.head_sha` in Git's object DB — never depends on working-copy
 * `HEAD` or `git status --porcelain` and never runs builds inside the publish lock.
 */
export async function verifyLocalPrePublishIntegrity(args: {
  store: DelegationStore;
  row: Pick<ReleaseRow, "id" | "head_sha" | "audit_head_sha" | "pipeline_shas">;
  repo: string;
}): Promise<PrePublishIntegrityResult> {
  const metaKey = remoteCheckReceiptMetaKey(args.row.id);
  const raw = args.store.metaGet(metaKey);
  if (raw === undefined) {
    return { ok: true, skipped: true };
  }

  // 1. Validate RemoteCheckReceipt schema (fail-closed on corruption)
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new OrchestratorError(
      "release-refused",
      `remote check receipt ${metaKey} is corrupt JSON`,
    );
  }
  const parsed = remoteCheckReceiptSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new OrchestratorError(
      "release-refused",
      `remote check receipt ${metaKey} failed schema validation`,
    );
  }
  const receipt = parsed.data;

  // 2. targetSha = row.head_sha (valid 40-hex, NO fallback to HEAD), matches audit_head_sha if recorded, exists as commit
  const targetSha = args.row.head_sha;
  if (typeof targetSha !== "string" || !SHA40_RE.test(targetSha)) {
    throw new OrchestratorError(
      "release-refused",
      `remote check integrity failed: missing or invalid row.head_sha (${String(targetSha)})`,
    );
  }
  if (
    args.row.audit_head_sha &&
    args.row.audit_head_sha !== targetSha
  ) {
    throw new OrchestratorError(
      "release-refused",
      `remote check integrity failed: row.head_sha (${targetSha}) !== row.audit_head_sha (${args.row.audit_head_sha})`,
    );
  }
  const verifyCommit = await runGitAsync(args.repo, [
    "rev-parse",
    "--verify",
    `${targetSha}^{commit}`,
  ]);
  if (verifyCommit.exitCode !== 0) {
    throw new OrchestratorError(
      "release-refused",
      `remote check integrity failed: commit ${targetSha} not found in git object DB`,
    );
  }

  // 3. Tree digest byte-for-byte match (`targetSha^{tree} === receipt.treeDigest`)
  const treeRes = await runGitAsync(args.repo, [
    "rev-parse",
    `${targetSha}^{tree}`,
  ]);
  if (treeRes.exitCode !== 0 || treeRes.stdout.trim() !== receipt.treeDigest) {
    throw new OrchestratorError(
      "release-refused",
      `remote check integrity failed: tree digest mismatch for ${targetSha} (got ${treeRes.stdout.trim()}, expected ${receipt.treeDigest})`,
    );
  }

  // 4. targetSha === receipt.candidateSha || pipelineShas.includes(targetSha)
  let pipelineShas: string[] = [];
  if (args.row.pipeline_shas) {
    try {
      const arr = JSON.parse(args.row.pipeline_shas) as unknown;
      if (Array.isArray(arr)) {
        pipelineShas = arr.filter(
          (x): x is string => typeof x === "string" && SHA40_RE.test(x),
        );
      }
    } catch {
      throw new OrchestratorError(
        "release-refused",
        `remote check integrity failed: corrupt row.pipeline_shas`,
      );
    }
  }
  if (
    targetSha !== receipt.candidateSha &&
    !pipelineShas.includes(targetSha)
  ) {
    throw new OrchestratorError(
      "release-refused",
      `remote check integrity failed: ${targetSha} is neither receipt.candidateSha (${receipt.candidateSha}) nor in row.pipeline_shas`,
    );
  }

  return { ok: true, skipped: false, receipt };
}

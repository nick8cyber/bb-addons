/**
 * Distributed remote delegation orchestration, server-side Git quarantine pull
 * with attempt epochs `a<N>`, checkpoint loop, and server-side tracker bridge
 * (PLUG-486, §6.1–§6.4, ADR-0070).
 *
 * Security invariants:
 * - Zero inbound SSH/Git keys and zero `post-commit` pushes from workers.
 * - All Git operations in the canonical repo are asynchronous (§24.1) and run
 *   strictly on the primary server (`transfer.fsckObjects=true`, `core.hooksPath=/dev/null`).
 * - Incoming bundles land only in `refs/bb-incoming/<taskKey>/a<N>`, pass
 *   checksum, quota, ancestry (`baseSha`), strict fast-forward (`lastPulledSha`),
 *   and (for spec rounds) `specRoundCodePaths` BEFORE two-phase SQLite `BEGIN IMMEDIATE`
 *   CAS promotion into `refs/heads/bb/<task>-<thread>/a<N>`.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbCli } from "./bb-cli.js";
import { isCodePath } from "./spec-gate.js";
import type { DelegationRow, DelegationStore } from "./store.js";
import {
  BUNDLE_CHUNK_BYTES,
  DELEGATION_CHECKPOINT_INTERVAL_MS,
  MAX_DELEGATION_CHECKPOINT_INTERVAL_MS,
  MIN_DELEGATION_CHECKPOINT_INTERVAL_MS,
  QUARANTINE_TASK_KEY_RE,
  SHA40_RE,
  SHA64_RE,
  WORKER_POOL_PROTOCOL_VERSION,
  formatQuarantineRef,
  isSafeBranchName,
  type WorkerPoolNodeConfig,
} from "./worker-pool-contract.js";
import {
  WORKER_POOL_RPC_TIMEOUTS,
  streamGitBundle,
  type WorkerPoolHealth,
  type WorkerPoolHostClient,
} from "./worker-pool.js";
import { createDlpEngine, extractSecretCandidates } from "./zero-leak-dlp.js";
import type { SandboxProbeResult } from "./zero-leak-sandbox.js";

const ZERO_SHA = "0000000000000000000000000000000000000000";
const MAX_TRACKER_REPORT_BODY_CHARS = 4_000;

// Per-taskKey async mutex to serialize quarantine pulls and two-phase CAS promotions (§6.3).
const taskKeyMutexes = new Map<string, Promise<void>>();

export async function withTaskKeyMutex<T>(
  taskKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = taskKeyMutexes.get(taskKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  taskKeyMutexes.set(taskKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (taskKeyMutexes.get(taskKey) === tail) {
      taskKeyMutexes.delete(taskKey);
    }
  }
}

export function runGitAsync(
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

/**
 * Format canonical per-epoch branch name on the primary server (§6.3 п.2):
 * `refs/heads/bb/<taskLower>-<threadSuffix>/a<N>`.
 */
export function formatRemoteEpochBranch(
  taskKey: string,
  threadId: string | null | undefined,
  delegationId: number,
  epoch: number,
): { ref: string; shortBranch: string } {
  if (!QUARANTINE_TASK_KEY_RE.test(taskKey)) {
    throw new Error(`Invalid taskKey for remote epoch branch: ${taskKey}`);
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid epoch for remote epoch branch: ${String(epoch)}`);
  }
  const taskLower = taskKey.toLowerCase();
  const rawSuffix = threadId?.trim() ?? "";
  const cleanSuffix = rawSuffix
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = cleanSuffix || `d${delegationId}`;
  const shortBranch = `bb/${taskLower}-${suffix}/a${epoch}`;
  if (!isSafeBranchName(shortBranch)) {
    throw new Error(`Unsafe remote epoch branch: ${shortBranch}`);
  }
  return { ref: `refs/heads/${shortBranch}`, shortBranch };
}

/**
 * Format the worker-side branch name created by `worker-pool.prepareDelegation` (§6.1 п.4(3)):
 * `bb/<taskLower>-d<delegationId>/a<N>`.
 */
export function formatWorkerDelegationBranch(
  taskKey: string,
  delegationId: number,
  epoch: number,
): string {
  if (!QUARANTINE_TASK_KEY_RE.test(taskKey)) {
    throw new Error(`Invalid taskKey for worker branch: ${taskKey}`);
  }
  if (!Number.isInteger(delegationId) || delegationId < 1) {
    throw new Error(`Invalid delegationId: ${String(delegationId)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid epoch: ${String(epoch)}`);
  }
  const branch = `bb/${taskKey.toLowerCase()}-d${delegationId}/a${epoch}`;
  if (!isSafeBranchName(branch)) {
    throw new Error(`Unsafe worker branch: ${branch}`);
  }
  return branch;
}

function isAllowedBundleRef(bundleRef: string): boolean {
  if (bundleRef === "HEAD") return true;
  if (bundleRef.startsWith("refs/heads/")) {
    const short = bundleRef.slice("refs/heads/".length);
    return short.startsWith("bb/") && /\/a[1-9][0-9]*$/.test(short) && isSafeBranchName(short);
  }
  return (
    bundleRef.startsWith("bb/") &&
    /\/a[1-9][0-9]*$/.test(bundleRef) &&
    isSafeBranchName(bundleRef)
  );
}

export interface PrepareRemoteDelegationInput {
  store: DelegationStore;
  workerPoolHealth: WorkerPoolHealth;
  delegationId: number;
  taskKey: string;
  projectId: string | null | undefined;
  repoPath: string;
  repoKey: string;
  baseSha: string;
  continueFrom?: string | null;
  targetBranch?: string | null;
  contractBaseSha?: string | null;
  probeRemoteSandbox: (target: {
    targetHostId: string;
    projectId: string | null;
    bypassCache: boolean;
  }) => Promise<SandboxProbeResult>;
  signal?: AbortSignal;
}

export type PrepareRemoteDelegationResult =
  | {
      mode: "remote";
      node: WorkerPoolNodeConfig;
      epoch: number;
      workspacePath: string;
      workerBranch: string;
      baseSha: string;
      continueFromSha: string | null;
      sandboxBootId: string;
    }
  | {
      mode: "local";
      reason: string;
      failedNodes: Array<{ nodeId: string; reason: string }>;
    };

/**
 * Select an eligible remote worker, probe its sandbox (selection cache + live
 * preflight), stream `baseSha`/`continueFromSha` into its bare cache, allocate
 * monotonic epoch `a<N>` in SQLite, and materialize its persistent `dataDir`
 * workspace (§6.1).
 *
 * Returns `{ mode: "local" }` with 0 RPC when `workerPool.enabled !== true`,
 * `allowRemoteWorkers[projectId] !== true`, `!QUARANTINE_TASK_KEY_RE.test(taskKey)`,
 * `continueFrom` cannot be resolved to a 40-hex commit, or `contractBaseSha` is
 * outside the delivered commit chain.
 */
export async function prepareRemoteDelegation(
  input: PrepareRemoteDelegationInput,
): Promise<PrepareRemoteDelegationResult> {
  const cfg = input.workerPoolHealth.getConfig();
  const hostClient = input.workerPoolHealth.getHostClient();
  if (!cfg.enabled || !hostClient) {
    return { mode: "local", reason: "worker-pool-disabled", failedNodes: [] };
  }
  if (!input.workerPoolHealth.isProjectAllowed(input.projectId)) {
    return {
      mode: "local",
      reason: "remote-workers-disallowed-for-project",
      failedNodes: [],
    };
  }
  if (!QUARANTINE_TASK_KEY_RE.test(input.taskKey)) {
    return { mode: "local", reason: "task-key-not-quarantine-safe", failedNodes: [] };
  }
  if (!SHA40_RE.test(input.baseSha)) {
    return { mode: "local", reason: "invalid-base-sha", failedNodes: [] };
  }

  // §6.1 п.3 (Н3): resolve `continueFrom` (branch/ref/SHA) to canonical 40-hex SHA
  let continueFromSha: string | null = null;
  if (input.continueFrom && input.continueFrom.trim()) {
    const rev = await runGitAsync(input.repoPath, [
      "rev-parse",
      "--verify",
      `${input.continueFrom.trim()}^{commit}`,
    ]);
    const sha = rev.stdout.trim();
    if (rev.exitCode !== 0 || !SHA40_RE.test(sha)) {
      return {
        mode: "local",
        reason: "continue-from-unresolvable",
        failedNodes: [],
      };
    }
    continueFromSha = sha;
    // §6.1 п.3 / §6.2 п.4: verify `baseSha` is an ancestor of `continueFromSha`
    // before dispatching remotely so quarantine pull will not reject valid work
    // as `quarantine-not-descendant-of-base` when `HEAD` has moved past `continueFrom`.
    if (continueFromSha !== input.baseSha) {
      const baseAnc = await runGitAsync(input.repoPath, [
        "merge-base",
        "--is-ancestor",
        input.baseSha,
        continueFromSha,
      ]);
      if (baseAnc.exitCode !== 0) {
        return {
          mode: "local",
          reason: "continue-from-not-descendant-of-base",
          failedNodes: [],
        };
      }
    }
  }

  const startSha = continueFromSha ?? input.baseSha;

  // §6.1 п.1 (Н3): ensure `spec_review` `contractBaseSha` is in delivered history
  if (input.contractBaseSha && input.contractBaseSha.trim()) {
    const cb = input.contractBaseSha.trim();
    if (!SHA40_RE.test(cb)) {
      return {
        mode: "local",
        reason: "contract-base-not-in-chain",
        failedNodes: [],
      };
    }
    const anc = await runGitAsync(input.repoPath, [
      "merge-base",
      "--is-ancestor",
      cb,
      startSha,
    ]);
    if (anc.exitCode !== 0) {
      return {
        mode: "local",
        reason: "contract-base-not-in-chain",
        failedNodes: [],
      };
    }
  }

  const excluded = new Set<string>();
  const failedNodes: Array<{ nodeId: string; reason: string }> = [];

  for (;;) {
    if (input.signal?.aborted) {
      input.workerPoolHealth.releaseDelegateSlot(input.delegationId);
      return { mode: "local", reason: "aborted", failedNodes };
    }
    const acquired = input.workerPoolHealth.acquireDelegateNode(
      input.delegationId,
      excluded,
    );
    if (!acquired) {
      return {
        mode: "local",
        reason:
          failedNodes.length > 0
            ? "all-remote-nodes-failed"
            : "no-eligible-remote-node",
        failedNodes,
      };
    }
    const { node } = acquired;

    const failCandidate = (reason: string) => {
      excluded.add(node.id);
      failedNodes.push({ nodeId: node.id, reason });
      input.workerPoolHealth.releaseDelegateSlot(input.delegationId);
      input.workerPoolHealth.reportNodeFailure(node.id, reason);
    };

    // Step 1: fast selection probe (uses 30–60 s monotonic cache)
    const selProbe = await input.probeRemoteSandbox({
      targetHostId: node.hostId,
      projectId: input.projectId ?? null,
      bypassCache: false,
    });
    if (!selProbe.available) {
      failCandidate(selProbe.reason);
      continue;
    }

    // Step 2: live admission preflight (bypassCache: true — §5.3 п.1)
    const liveProbe = await input.probeRemoteSandbox({
      targetHostId: node.hostId,
      projectId: input.projectId ?? null,
      bypassCache: true,
    });
    if (!liveProbe.available) {
      failCandidate(liveProbe.reason);
      continue;
    }

    // Step 3: stream `baseSha` (and `continueFromSha`) into worker bare cache (§6.1 п.3)
    try {
      await streamGitBundle({
        repoPath: input.repoPath,
        repoKey: input.repoKey,
        hostId: node.hostId,
        hostClient,
        candidateSha: startSha,
        ...(startSha !== input.baseSha ? { baseSha: input.baseSha } : {}),
        bundleMaxBytes: cfg.bundleMaxBytes,
        ...(node.cacheRoot ? { cacheRoot: node.cacheRoot } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (e) {
      failCandidate(
        `bundle-delivery-failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      continue;
    }

    // Step 4: allocate monotonic epoch `a<N>` in SQLite `BEGIN IMMEDIATE` (§6.1 п.2)
    const epochRow = input.store.allocateRemoteEpoch({
      taskKey: input.taskKey,
      delegationId: input.delegationId,
      hostId: node.hostId,
      nodeId: node.id,
      baseSha: input.baseSha,
      bootId: acquired.bootId || null,
    });
    const epoch = epochRow.active_epoch;
    const workerBranch = formatWorkerDelegationBranch(
      input.taskKey,
      input.delegationId,
      epoch,
    );

    // Step 5: materialize persistent workspace in `dataDir` (§6.1 п.4)
    let prepRes: {
      protocolVersion: number;
      ok: boolean;
      workspacePath?: string;
      headSha?: string;
      branchName?: string;
      sandboxBootId: string;
      errorCode?: string;
      errorMessage?: string;
    };
    try {
      prepRes = await hostClient.call(
        "worker-pool.prepareDelegation",
        {
          delegationId: input.delegationId,
          taskKey: input.taskKey,
          epoch,
          repoKey: input.repoKey,
          baseSha: input.baseSha,
          ...(continueFromSha ? { continueFromSha } : {}),
          branchName: workerBranch,
          ...(input.targetBranch && isSafeBranchName(input.targetBranch)
            ? { targetBranch: input.targetBranch }
            : {}),
          ...(node.cacheRoot ? { cacheRoot: node.cacheRoot } : {}),
        },
        {
          hostId: node.hostId,
          timeoutMs: WORKER_POOL_RPC_TIMEOUTS.prepareDelegationMs,
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
    } catch (e) {
      input.store.closeRemoteEpoch(input.taskKey, undefined, {
        clearDelegationId: input.delegationId,
      });
      failCandidate(
        `prepare-delegation-rpc-failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      continue;
    }

    if (prepRes.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
      input.store.closeRemoteEpoch(input.taskKey, undefined, {
        clearDelegationId: input.delegationId,
      });
      failCandidate("protocol-version-mismatch");
      continue;
    }
    if (!prepRes.ok || !prepRes.workspacePath) {
      input.store.closeRemoteEpoch(input.taskKey, undefined, {
        clearDelegationId: input.delegationId,
      });
      failCandidate(
        prepRes.errorCode || prepRes.errorMessage || "prepare-delegation-failed",
      );
      continue;
    }

    input.store.setDelegationRemoteWorkspace(
      input.delegationId,
      prepRes.workspacePath,
      prepRes.sandboxBootId || acquired.bootId || null,
    );

    return {
      mode: "remote",
      node,
      epoch,
      workspacePath: prepRes.workspacePath,
      workerBranch: prepRes.branchName ?? workerBranch,
      baseSha: input.baseSha,
      continueFromSha,
      sandboxBootId: prepRes.sandboxBootId,
    };
  }
}

export interface PullRemoteDelegationInput {
  store: DelegationStore;
  hostClient: WorkerPoolHostClient;
  repoPath: string;
  delegationId: number;
  taskKey: string;
  threadId: string | null;
  hostId: string;
  nodeId: string;
  epoch: number;
  baseSha: string;
  continueFromSha?: string | null;
  bundleMaxBytes: number;
  cacheRoot?: string;
  final: boolean;
  isSpecOnly: boolean;
  recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  signal?: AbortSignal;
  tempDir?: string;
  /** Test seam invoked right after Phase 2 `git update-ref` and before Phase 3 CAS commit. */
  onBeforeCommitCas?: () => Promise<void> | void;
}

export type PullRemoteDelegationResult =
  | {
      ok: true;
      hasBundle: boolean;
      headSha: string;
      promotedBranch: string | null;
      commits: number;
      dirty: boolean;
      dirtyFiles: string[];
      dirtyTruncated: boolean;
      sandboxBootId: string;
    }
  | {
      ok: false;
      kind: "integrity" | "transport" | "stale-epoch" | "spec-code-violation";
      code: string;
      message: string;
      codePaths?: string[];
    };

async function collectSpecCodePathsInRange(
  repoPath: string,
  countAnchor: string,
  tipSha: string,
): Promise<string[]> {
  if (countAnchor === tipSha) return [];
  const files = new Set<string>();
  const addLines = (out: string) => {
    for (const line of out.split("\n")) {
      const clean = line.trim();
      if (clean) files.add(clean);
    }
  };
  const diffRes = await runGitAsync(repoPath, [
    "diff",
    "--name-only",
    `${countAnchor}..${tipSha}`,
  ]);
  if (diffRes.exitCode === 0) addLines(diffRes.stdout);
  const logRes = await runGitAsync(repoPath, [
    "log",
    "--no-merges",
    "--name-only",
    "--pretty=format:",
    `${countAnchor}..${tipSha}`,
  ]);
  if (logRes.exitCode === 0) addLines(logRes.stdout);
  return [...files].filter((p) => isCodePath(p));
}

/**
 * Pull new commits and dirty snapshot from a remote worker strictly into the
 * primary server's quarantine ref `refs/bb-incoming/<taskKey>/a<N>`, verify
 * checksum, quota, `transfer.fsckObjects=true`, `baseSha` ancestry, strict
 * fast-forward from `last_pulled_sha`, and (for spec rounds) `specRoundCodePaths`,
 * then promote via two-phase SQLite `BEGIN IMMEDIATE` CAS (§6.2–§6.3).
 */
export async function pullRemoteDelegationIntoQuarantine(
  input: PullRemoteDelegationInput,
): Promise<PullRemoteDelegationResult> {
  return withTaskKeyMutex(input.taskKey, async () => {
    const emitStale = (reason: string) => {
      input.recordEvent?.("worker-pool.stale-epoch-rejected", {
        taskKey: input.taskKey,
        delegationId: input.delegationId,
        epoch: input.epoch,
        hostId: input.hostId,
        nodeId: input.nodeId,
        reason,
      });
    };

    const epochRow = input.store.getRemoteEpoch(input.taskKey);
    if (
      !epochRow ||
      epochRow.active_epoch !== input.epoch ||
      epochRow.active_delegation_id !== input.delegationId
    ) {
      emitStale("pre-pull-epoch-mismatch");
      return {
        ok: false,
        kind: "stale-epoch",
        code: "stale-epoch",
        message: `epoch a${input.epoch} for ${input.taskKey} is no longer active`,
      };
    }

    const lastPulledSha = epochRow.last_pulled_sha;
    const countAnchor =
      input.continueFromSha && SHA40_RE.test(input.continueFromSha)
        ? input.continueFromSha
        : input.baseSha;
    const pullId = `pull-${input.delegationId}-a${input.epoch}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    let snap: {
      protocolVersion: number;
      ok: boolean;
      hasBundle: boolean;
      pullId?: string;
      headSha?: string;
      branchName?: string | null;
      bundleRef?: string;
      dirty?: boolean;
      dirtyFiles?: string[];
      dirtyTruncated?: boolean;
      totalBytes?: number;
      totalSha256?: string | null;
      sandboxBootId: string;
      errorCode?: string;
      errorMessage?: string;
    };
    try {
      snap = await input.hostClient.call(
        "worker-pool.pullSnapshot",
        {
          pullId,
          delegationId: input.delegationId,
          taskKey: input.taskKey,
          epoch: input.epoch,
          baseSha: input.baseSha,
          ...(lastPulledSha ? { lastPulledSha } : {}),
          bundleMaxBytes: input.bundleMaxBytes,
          ...(input.cacheRoot ? { cacheRoot: input.cacheRoot } : {}),
        },
        {
          hostId: input.hostId,
          timeoutMs: WORKER_POOL_RPC_TIMEOUTS.pullSnapshotMs,
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
    } catch (e) {
      return {
        ok: false,
        kind: "transport",
        code: "pull-snapshot-transport-error",
        message: e instanceof Error ? e.message : String(e),
      };
    }

    if (snap.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
      return {
        ok: false,
        kind: "transport",
        code: "protocol-version-mismatch",
        message: `pullSnapshot protocolVersion ${snap.protocolVersion} !== ${WORKER_POOL_PROTOCOL_VERSION}`,
      };
    }

    if (!snap.ok) {
      if (snap.errorCode === "bundle-too-large") {
        return {
          ok: false,
          kind: "integrity",
          code: "bundle-too-large",
          message: snap.errorMessage || "worker bundle exceeded bundleMaxBytes",
        };
      }
      return {
        ok: false,
        kind: "transport",
        code: snap.errorCode || "pull-snapshot-failed",
        message: snap.errorMessage || "pullSnapshot failed",
      };
    }

    if (!snap.headSha || !SHA40_RE.test(snap.headSha)) {
      return {
        ok: false,
        kind: "integrity",
        code: "quarantine-tip-mismatch",
        message: "pullSnapshot returned invalid headSha",
      };
    }

    const quarantineRef = formatQuarantineRef(input.taskKey, input.epoch);
    const branchInfo = formatRemoteEpochBranch(
      input.taskKey,
      input.threadId,
      input.delegationId,
      input.epoch,
    );

    const openedPullId = snap.hasBundle ? (snap.pullId || pullId) : null;
    let tmpBundlePath: string | null = null;
    let quarantineRefCreated = false;

    try {
      if (!snap.hasBundle) {
        const expectedTip = lastPulledSha ?? input.baseSha;
        if (snap.headSha !== expectedTip) {
          return {
            ok: false,
            kind: "integrity",
            code: "quarantine-tip-mismatch",
            message: `no-bundle snapshot headSha ${snap.headSha} !== expected ${expectedTip}`,
          };
        }

        let commits = 0;
        if (expectedTip !== countAnchor) {
          const cnt = await runGitAsync(input.repoPath, [
            "rev-list",
            "--count",
            `${countAnchor}..${expectedTip}`,
          ]);
          const n = Number(cnt.stdout.trim());
          commits = cnt.exitCode === 0 && Number.isFinite(n) ? n : 0;
        }

        if (input.final) {
          if (input.isSpecOnly && commits > 0) {
            const codePaths = await collectSpecCodePathsInRange(
              input.repoPath,
              countAnchor,
              expectedTip,
            );
            if (codePaths.length > 0) {
              return {
                ok: false,
                kind: "spec-code-violation",
                code: "spec-code-violation",
                message: `spec round touched code paths: ${codePaths.slice(0, 5).join(", ")}`,
                codePaths,
              };
            }
          }
          const finalBranch = epochRow.promoted_branch ?? null;
          const committed = input.store.commitRemotePromotion({
            taskKey: input.taskKey,
            delegationId: input.delegationId,
            epoch: input.epoch,
            quarantineTip: expectedTip,
            promotedBranch: finalBranch,
            commits,
            dirty: Boolean(snap.dirty),
            writeRoundResult: true,
            requirePromotingMatch: false,
          });
          if (!committed.ok) {
            emitStale("final-no-bundle-cas-mismatch");
            return {
              ok: false,
              kind: "stale-epoch",
              code: "stale-epoch",
              message: `epoch a${input.epoch} lost CAS on final no-bundle commit`,
            };
          }
          return {
            ok: true,
            hasBundle: false,
            headSha: expectedTip,
            promotedBranch: finalBranch,
            commits,
            dirty: Boolean(snap.dirty),
            dirtyFiles: snap.dirtyFiles ?? [],
            dirtyTruncated: Boolean(snap.dirtyTruncated),
            sandboxBootId: snap.sandboxBootId,
          };
        }

        // Non-final checkpoint with no new commits: re-verify epoch still active
        const freshEpoch = input.store.getRemoteEpoch(input.taskKey);
        if (
          !freshEpoch ||
          freshEpoch.active_epoch !== input.epoch ||
          freshEpoch.active_delegation_id !== input.delegationId
        ) {
          emitStale("checkpoint-no-bundle-epoch-mismatch");
          return {
            ok: false,
            kind: "stale-epoch",
            code: "stale-epoch",
            message: `epoch a${input.epoch} is no longer active`,
          };
        }
        return {
          ok: true,
          hasBundle: false,
          headSha: expectedTip,
          promotedBranch: freshEpoch.promoted_branch,
          commits,
          dirty: Boolean(snap.dirty),
          dirtyFiles: snap.dirtyFiles ?? [],
          dirtyTruncated: Boolean(snap.dirtyTruncated),
          sandboxBootId: snap.sandboxBootId,
        };
      }

      // ── Bundle pull path (`snap.hasBundle === true`) ──
      const bundleRef = snap.bundleRef ?? "HEAD";
      if (!isAllowedBundleRef(bundleRef)) {
        return {
          ok: false,
          kind: "integrity",
          code: "quarantine-fsck-failed",
          message: `disallowed bundleRef: ${bundleRef}`,
        };
      }
      if (
        typeof snap.totalBytes !== "number" ||
        !Number.isInteger(snap.totalBytes) ||
        snap.totalBytes < 0
      ) {
        return {
          ok: false,
          kind: "integrity",
          code: "pull-checksum-mismatch",
          message: "pullSnapshot missing valid totalBytes",
        };
      }
      if (snap.totalBytes > input.bundleMaxBytes) {
        return {
          ok: false,
          kind: "integrity",
          code: "bundle-too-large",
          message: `snapshot totalBytes ${snap.totalBytes} exceeds ${input.bundleMaxBytes}`,
        };
      }
      if (!snap.totalSha256 || !SHA64_RE.test(snap.totalSha256)) {
        return {
          ok: false,
          kind: "integrity",
          code: "pull-checksum-mismatch",
          message: "pullSnapshot missing valid totalSha256",
        };
      }

      const workTmpDir = input.tempDir ?? tmpdir();
      await fsp.mkdir(workTmpDir, { recursive: true });
      tmpBundlePath = join(
        workTmpDir,
        `bb-pull-${input.delegationId}-a${input.epoch}-${randomUUID().slice(0, 8)}.bundle`,
      );
      let fh: fsp.FileHandle | null = null;
      let receivedBytes = 0;
      const sha = createHash("sha256");

      try {
        fh = await fsp.open(tmpBundlePath, "w", 0o600);
        let offset = 0;
        for (;;) {
          let chunk: {
            protocolVersion: number;
            ok: boolean;
            offset: number;
            dataBase64: string;
            eof: boolean;
            errorCode?: string;
            errorMessage?: string;
          };
          try {
            chunk = await input.hostClient.call(
              "worker-pool.pullBundleChunk",
              {
                pullId: openedPullId!,
                offset,
                maxBytes: BUNDLE_CHUNK_BYTES,
              },
              {
                hostId: input.hostId,
                timeoutMs: WORKER_POOL_RPC_TIMEOUTS.pullBundleChunkMs,
                ...(input.signal ? { signal: input.signal } : {}),
              },
            );
          } catch (e) {
            return {
              ok: false,
              kind: "transport",
              code: "pull-chunk-transport-error",
              message: e instanceof Error ? e.message : String(e),
            };
          }

          if (chunk.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
            return {
              ok: false,
              kind: "transport",
              code: "protocol-version-mismatch",
              message: `pullBundleChunk protocolVersion ${chunk.protocolVersion} !== ${WORKER_POOL_PROTOCOL_VERSION}`,
            };
          }
          if (!chunk.ok) {
            return {
              ok: false,
              kind: "transport",
              code: chunk.errorCode || "pull-chunk-failed",
              message: chunk.errorMessage || "pullBundleChunk failed",
            };
          }

          const buf = Buffer.from(chunk.dataBase64, "base64");
          if (buf.length > BUNDLE_CHUNK_BYTES) {
            return {
              ok: false,
              kind: "integrity",
              code: "bundle-too-large",
              message: `chunk ${buf.length} exceeds ${BUNDLE_CHUNK_BYTES} bytes`,
            };
          }
          receivedBytes += buf.length;
          if (receivedBytes > input.bundleMaxBytes) {
            return {
              ok: false,
              kind: "integrity",
              code: "bundle-too-large",
              message: `received ${receivedBytes} exceeds bundleMaxBytes ${input.bundleMaxBytes}`,
            };
          }
          if (buf.length > 0) {
            sha.update(buf);
            await fh.write(buf);
            offset += buf.length;
          }
          if (chunk.eof) break;
          if (buf.length === 0) {
            return {
              ok: false,
              kind: "transport",
              code: "pull-chunk-stalled",
              message: "worker returned empty chunk with eof=false",
            };
          }
        }
      } finally {
        if (fh) await fh.close().catch(() => {});
      }

      const actualSha256 = sha.digest("hex");
      if (receivedBytes !== snap.totalBytes || actualSha256 !== snap.totalSha256) {
        return {
          ok: false,
          kind: "integrity",
          code: "pull-checksum-mismatch",
          message: `checksum/size mismatch: got ${receivedBytes}B/${actualSha256}, expected ${snap.totalBytes}B/${snap.totalSha256}`,
        };
      }

      const st = await fsp.stat(tmpBundlePath);
      if (st.size > input.bundleMaxBytes) {
        return {
          ok: false,
          kind: "integrity",
          code: "bundle-too-large",
          message: `bundle file ${st.size} exceeds ${input.bundleMaxBytes}`,
        };
      }

      // Step 1 (§6.2 п.3): Fetch strictly into quarantine ref with fsckObjects=true
      const fetchRes = await runGitAsync(input.repoPath, [
        "-c",
        "transfer.fsckObjects=true",
        "-c",
        "fetch.fsckObjects=true",
        "-c",
        "core.hooksPath=/dev/null",
        "fetch",
        "--no-tags",
        "--force",
        tmpBundlePath,
        `${bundleRef}:${quarantineRef}`,
      ]);
      if (fetchRes.exitCode !== 0) {
        return {
          ok: false,
          kind: "integrity",
          code: "quarantine-fsck-failed",
          message: fetchRes.stderr.trim() || "quarantine git fetch failed",
        };
      }
      quarantineRefCreated = true;

      // Step 2 (§6.2 п.4): Verify tip match, baseSha ancestry, strict fast-forward
      const tipRes = await runGitAsync(input.repoPath, [
        "rev-parse",
        "--verify",
        `${quarantineRef}^{commit}`,
      ]);
      const quarantineTip = tipRes.stdout.trim();
      if (tipRes.exitCode !== 0 || quarantineTip !== snap.headSha) {
        return {
          ok: false,
          kind: "integrity",
          code: "quarantine-tip-mismatch",
          message: `quarantine tip ${quarantineTip} !== snapshot headSha ${snap.headSha}`,
        };
      }

      const baseAnc = await runGitAsync(input.repoPath, [
        "merge-base",
        "--is-ancestor",
        input.baseSha,
        quarantineTip,
      ]);
      if (baseAnc.exitCode !== 0) {
        return {
          ok: false,
          kind: "integrity",
          code: "quarantine-not-descendant-of-base",
          message: `quarantine tip ${quarantineTip} is not a descendant of baseSha ${input.baseSha}`,
        };
      }

      if (lastPulledSha) {
        const ffAnc = await runGitAsync(input.repoPath, [
          "merge-base",
          "--is-ancestor",
          lastPulledSha,
          quarantineTip,
        ]);
        if (ffAnc.exitCode !== 0) {
          return {
            ok: false,
            kind: "integrity",
            code: "checkpoint-non-fast-forward",
            message: `quarantine tip ${quarantineTip} is not a fast-forward descendant of ${lastPulledSha}`,
          };
        }
      }

      const countRes = await runGitAsync(input.repoPath, [
        "rev-list",
        "--count",
        `${countAnchor}..${quarantineTip}`,
      ]);
      const parsedCount = Number(countRes.stdout.trim());
      const commits =
        countRes.exitCode === 0 && Number.isFinite(parsedCount) ? parsedCount : 0;

      // Step 2b (§6.2 п.4, Б2): specRoundCodePaths BEFORE promotion on both checkpoints and final
      if (input.isSpecOnly) {
        const codePaths = await collectSpecCodePathsInRange(
          input.repoPath,
          countAnchor,
          quarantineTip,
        );
        if (codePaths.length > 0) {
          return {
            ok: false,
            kind: "spec-code-violation",
            code: "spec-code-violation",
            message: `spec round touched code paths: ${codePaths.slice(0, 5).join(", ")}`,
            codePaths,
          };
        }
      }

      // Step 3 (§6.3): Two-phase CAS in SQLite `BEGIN IMMEDIATE` + async 3-arg `git update-ref`
      const reserved = input.store.reserveRemotePromotion({
        taskKey: input.taskKey,
        delegationId: input.delegationId,
        epoch: input.epoch,
        quarantineTip,
        expectedPrevSha: lastPulledSha,
      });
      if (!reserved.ok) {
        if (reserved.reason === "stale-epoch") {
          emitStale("phase1-reserve-stale-epoch");
          return {
            ok: false,
            kind: "stale-epoch",
            code: "stale-epoch",
            message: `epoch a${input.epoch} rejected at Phase 1 reserve`,
          };
        }
        return {
          ok: false,
          kind: "transport",
          code: "concurrent-drift",
          message: "concurrent last_pulled_sha drift during Phase 1 reserve",
        };
      }

      const expectedOldRefSha =
        reserved.row.promoted_branch && lastPulledSha ? lastPulledSha : ZERO_SHA;
      const updateRes = await runGitAsync(input.repoPath, [
        "update-ref",
        branchInfo.ref,
        quarantineTip,
        expectedOldRefSha,
      ]);
      if (updateRes.exitCode !== 0) {
        input.store.abortRemotePromotion({
          taskKey: input.taskKey,
          delegationId: input.delegationId,
          epoch: input.epoch,
          quarantineTip,
        });
        return {
          ok: false,
          kind: "integrity",
          code: "update-ref-cas-failed",
          message: updateRes.stderr.trim() || "git update-ref CAS failed",
        };
      }

      if (input.onBeforeCommitCas) {
        await input.onBeforeCommitCas();
      }

      // §6.3 п.3: spec-level intermediate checkpoints NEVER write result_* until final passes
      const writeRoundResult = !input.isSpecOnly || input.final;
      const committed = input.store.commitRemotePromotion({
        taskKey: input.taskKey,
        delegationId: input.delegationId,
        epoch: input.epoch,
        quarantineTip,
        promotedBranch: branchInfo.shortBranch,
        commits,
        dirty: Boolean(snap.dirty),
        writeRoundResult,
        requirePromotingMatch: true,
      });
      if (!committed.ok) {
        // Best-effort revert of newly created stale ref
        if (expectedOldRefSha === ZERO_SHA) {
          await runGitAsync(input.repoPath, [
            "update-ref",
            "-d",
            branchInfo.ref,
            quarantineTip,
          ]).catch(() => {});
        }
        emitStale("phase3-commit-stale-epoch");
        return {
          ok: false,
          kind: "stale-epoch",
          code: "stale-epoch",
          message: `epoch a${input.epoch} rejected at Phase 3 commit`,
        };
      }

      return {
        ok: true,
        hasBundle: true,
        headSha: quarantineTip,
        promotedBranch: branchInfo.shortBranch,
        commits,
        dirty: Boolean(snap.dirty),
        dirtyFiles: snap.dirtyFiles ?? [],
        dirtyTruncated: Boolean(snap.dirtyTruncated),
        sandboxBootId: snap.sandboxBootId,
      };
    } finally {
      if (openedPullId) {
        await input.hostClient
          .call(
            "worker-pool.pullBundleClose",
            { pullId: openedPullId },
            {
              hostId: input.hostId,
              timeoutMs: WORKER_POOL_RPC_TIMEOUTS.pullBundleCloseMs,
            },
          )
          .catch(() => {});
      }
      if (tmpBundlePath) {
        await fsp.rm(tmpBundlePath, { force: true }).catch(() => {});
      }
      if (quarantineRefCreated) {
        await runGitAsync(input.repoPath, [
          "update-ref",
          "-d",
          quarantineRef,
        ]).catch(() => {});
      }
    }
  });
}

export interface DelegationCheckpointLoopOptions {
  intervalMs?: number;
  /** Bypass 30–60 s production clamp (for deterministic unit tests only). */
  allowUnclampedIntervalForTest?: boolean;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  runPull: () => Promise<PullRemoteDelegationResult>;
  onResult?: (res: PullRemoteDelegationResult) => void;
  onError?: (err: unknown) => void;
}

export interface DelegationCheckpointHandle {
  stopAndWait(): Promise<void>;
  triggerNow(): Promise<PullRemoteDelegationResult | null>;
  isRunning(): boolean;
}

/**
 * Periodic checkpoint loop (`30–60 s`, default `45 s`) with strict `inFlight = 1`
 * per delegation and awaitable `stopAndWait()` so final pull never races a live
 * checkpoint (§6.2 п.1, §6.4 п.3).
 */
export function startDelegationCheckpointLoop(
  opts: DelegationCheckpointLoopOptions,
): DelegationCheckpointHandle {
  const rawInterval = opts.intervalMs ?? DELEGATION_CHECKPOINT_INTERVAL_MS;
  const intervalMs = opts.allowUnclampedIntervalForTest
    ? Math.max(1, rawInterval)
    : Math.min(
        MAX_DELEGATION_CHECKPOINT_INTERVAL_MS,
        Math.max(MIN_DELEGATION_CHECKPOINT_INTERVAL_MS, Math.trunc(rawInterval)),
      );
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const clearIntervalFn = opts.clearIntervalFn ?? clearInterval;

  let stopped = false;
  let inFlight: Promise<PullRemoteDelegationResult | null> | null = null;

  const tick = (): Promise<PullRemoteDelegationResult | null> => {
    if (stopped) return Promise.resolve(null);
    if (inFlight) return inFlight;
    const p = (async () => {
      try {
        const res = await opts.runPull();
        opts.onResult?.(res);
        if (!res.ok && res.kind === "stale-epoch") {
          stopped = true;
          if (timer) {
            clearIntervalFn(timer);
            timer = null;
          }
        }
        return res;
      } catch (err) {
        opts.onError?.(err);
        return null;
      } finally {
        inFlight = null;
      }
    })();
    inFlight = p;
    return p;
  };

  let timer: ReturnType<typeof setInterval> | null = setIntervalFn(() => {
    void tick();
  }, intervalMs);
  (timer as { unref?: () => void })?.unref?.();

  return {
    async stopAndWait(): Promise<void> {
      stopped = true;
      if (timer) {
        clearIntervalFn(timer);
        timer = null;
      }
      if (inFlight) {
        await inFlight.catch(() => null);
      }
    },
    triggerNow(): Promise<PullRemoteDelegationResult | null> {
      return tick();
    },
    isRunning(): boolean {
      return !stopped;
    },
  };
}

export interface ReportRemoteDelegationToTrackerInput {
  store: DelegationStore;
  bbCli: BbCli;
  row: DelegationRow;
  agentOutput: string | null;
  promotedBranch: string | null;
  headSha: string | null;
  commits: number | null;
  dirty: boolean;
  isAuditor: boolean;
  hasBlocker?: boolean;
  log?: { warn?: (msg: string) => void };
}

export interface ReportRemoteDelegationToTrackerResult {
  commented: boolean;
  statusUpdated: boolean;
  alreadyReported: boolean;
}

/**
 * Idempotent primary-server tracker bridge for remote delegations when `/api/v1/*`
 * is closed behind the worker's network gate (§6.4 п.3).
 *
 * Uses setup_error marker `remote-tracker-reported` so repeated watchdog passes
 * never duplicate comments or status transitions.
 */
export async function reportRemoteDelegationToTracker(
  input: ReportRemoteDelegationToTrackerInput,
): Promise<ReportRemoteDelegationToTrackerResult> {
  const current = input.store.get(input.row.id) ?? input.row;
  if (input.store.findSetupError(current, "remote-tracker-reported")) {
    return { commented: false, statusUpdated: false, alreadyReported: true };
  }

  const sha7 = input.headSha ? input.headSha.slice(0, 7) : "—";
  const branchText = input.promotedBranch ?? "—";
  const commitsText = input.commits === null ? "?" : String(input.commits);
  const dirtySuffix = input.dirty ? " (dirty)" : "";
  const header = `Remote worker result (#${current.id}, epoch a${current.remote_epoch ?? "?"}): branch ${branchText}, HEAD ${sha7}, commits ${commitsText}${dirtySuffix}`;
  const trimmedOutput = (input.agentOutput ?? "").trim();
  const redactedOutput = trimmedOutput
    ? createDlpEngine({ knownSecrets: extractSecretCandidates(trimmedOutput) })
        .redactSecretsOnly(trimmedOutput)
        .slice(0, MAX_TRACKER_REPORT_BODY_CHARS)
    : "";
  const body = redactedOutput ? `${header}\n\n${redactedOutput}` : header;

  let commented = false;
  let statusUpdated = false;

  const commentRes = await input.bbCli
    .run(["tasks", "comment", current.task_key, "--body", body])
    .catch((e) => ({
      exitCode: 1,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
    }));
  if (commentRes.exitCode === 0) {
    commented = true;
    input.store.addSetupError(current.id, "remote-tracker-reported", "ok");
  } else {
    input.log?.warn?.(
      `orchestrator: remote tracker comment ${current.task_key} #${current.id}: ${commentRes.stderr.trim()}`,
    );
    return { commented: false, statusUpdated: false, alreadyReported: false };
  }

  const hasSpecViolation = Boolean(
    input.store.findSetupError(current, "spec-code-violation"),
  );
  if (
    current.status === "done" &&
    !input.isAuditor &&
    !hasSpecViolation &&
    !input.hasBlocker
  ) {
    const showRes = await input.bbCli
      .run(["tasks", "show", current.task_key, "--json"])
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    let taskStatus: string | null = null;
    if (showRes.exitCode === 0) {
      try {
        const parsed = JSON.parse(showRes.stdout) as {
          task?: { status?: string };
          status?: string;
        };
        taskStatus = parsed.task?.status ?? parsed.status ?? null;
      } catch {
        taskStatus = null;
      }
    }
    if (taskStatus === "in_progress") {
      const updRes = await input.bbCli
        .run(["tasks", "update", current.task_key, "--status", "in_review"])
        .catch((e) => ({
          exitCode: 1,
          stdout: "",
          stderr: e instanceof Error ? e.message : String(e),
        }));
      if (updRes.exitCode === 0) {
        statusUpdated = true;
      } else {
        input.log?.warn?.(
          `orchestrator: remote tracker status update ${current.task_key} #${current.id}: ${updRes.stderr.trim()}`,
        );
      }
    }
  }

  return { commented, statusUpdated, alreadyReported: false };
}

/**
 * Best-effort workspace cleanup on a remote worker (§6.1 п.5, §6.4 п.3;
 * persistent offline cleanup queue `remote_cleanup_queue` is Phase 3B PLUG-487).
 */
export async function cleanupRemoteDelegationBestEffort(
  hostClient: WorkerPoolHostClient | null | undefined,
  opts: {
    hostId: string;
    delegationId: number;
    epoch: number;
    cacheRoot?: string;
    log?: { warn?: (msg: string) => void };
  },
): Promise<boolean> {
  if (!hostClient) return false;
  try {
    const res = await hostClient.call(
      "worker-pool.cleanupDelegation",
      {
        delegationId: opts.delegationId,
        epoch: opts.epoch,
        ...(opts.cacheRoot ? { cacheRoot: opts.cacheRoot } : {}),
      },
      {
        hostId: opts.hostId,
        timeoutMs: WORKER_POOL_RPC_TIMEOUTS.cleanupDelegationMs,
      },
    );
    return res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION && res.removed;
  } catch (e) {
    opts.log?.warn?.(
      `orchestrator: best-effort cleanupDelegation #${opts.delegationId}-a${opts.epoch} on ${opts.hostId}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

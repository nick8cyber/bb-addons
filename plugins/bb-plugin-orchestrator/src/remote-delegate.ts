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
import type { DelegationRow, DelegationStore, RolePackRevisionRow } from "./store.js";
import {
  checkRolePackPin,
  verifyRolePackPathsRange,
  type RolePackGateDeps,
  type RolePackViolation,
} from "./role-pack-gate.js";
import {
  BUNDLE_CHUNK_BYTES,
  DELEGATION_CHECKPOINT_INTERVAL_MS,
  LEASE_RENEW_INTERVAL_MS,
  MAX_DELEGATION_CHECKPOINT_INTERVAL_MS,
  MIN_DELEGATION_CHECKPOINT_INTERVAL_MS,
  QUARANTINE_TASK_KEY_RE,
  REMOTE_CLEANUP_BACKOFF_BASE_MS,
  REMOTE_CLEANUP_BACKOFF_MAX_MS,
  SERVER_LEASE_EXPIRE_MS,
  SHA40_RE,
  SHA64_RE,
  WORKER_LEASE_KILL_MS,
  WORKER_POOL_PROTOCOL_VERSION,
  formatDelegationLeaseId,
  formatQuarantineRef,
  isSafeBranchName,
  type WorkerPoolNodeConfig,
} from "./worker-pool-contract.js";
export { formatDelegationLeaseId };
import {
  WORKER_POOL_RPC_TIMEOUTS,
  streamGitBundle,
  type WorkerPoolHealth,
  type WorkerPoolHostClient,
} from "./worker-pool.js";
import { resultContainsBase, specRoundOwnCode } from "./round-base.js";
import { attachContinueBase, withContinueBase } from "./zero-leak-gate.js";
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

export interface RunGitAsyncOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export function runGitAsync(
  repoPath: string,
  args: readonly string[],
  opts?: RunGitAsyncOptions,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["-C", repoPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (res: { exitCode: number | null; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(res);
    };
    if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {}
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          exitCode: 124,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr:
            Buffer.concat(err).toString("utf8") ||
            `git timed out after ${opts.timeoutMs}ms`,
        });
      }, opts.timeoutMs);
      timer.unref?.();
    }
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    child.once("error", (e) => {
      finish({ exitCode: 127, stdout: "", stderr: e.message });
    });
    child.once("close", (code) => {
      finish({
        exitCode: timedOut ? 124 : code,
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
  /** §50.1 п.2: pin the resolved base in `attach` when the row has none;
   * `false` for reviews — they have no result to check. */
  recordContinueBase?: boolean;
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
    if (input.recordContinueBase !== false) {
      const attach = input.store.get(input.delegationId)?.attach;
      if (attach !== undefined && !attachContinueBase(attach)) {
        input.store.setAttach(input.delegationId, withContinueBase(attach, sha));
      }
    }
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
    const leaseId = formatDelegationLeaseId(input.delegationId, epoch);

    // Step 5: materialize persistent workspace in `dataDir` (§6.1 п.4, §7.1 п.3)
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
          leaseId,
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
  /** §50.2 п.7: the round has a base, but its SHA is not determined. */
  continueBaseUnresolved?: boolean;
  bundleMaxBytes: number;
  cacheRoot?: string;
  final: boolean;
  isSpecOnly: boolean;
  /** §56.3 п.2 (PLUG-579): target branch without `origin/`; empty/omitted → `"main"`. */
  targetBranch?: string;
  /** §56.3 п.2 (PLUG-579): optional logger for spec-round reconciliation notices. */
  log?: { info?(message: string): void; warn?(message: string): void };
  recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  signal?: AbortSignal;
  tempDir?: string;
  /** Test seam invoked right after Phase 2 `git update-ref` and before Phase 3 CAS commit. */
  onBeforeCommitCas?: () => Promise<void> | void;
  /** custom-roles §10.3 п.8 (PLUG-539): the round's pinned role pack —
   * the gate runs before any promotion; `anchor` replaces continue_from. */
  rolePack?: {
    revId: number;
    rev: RolePackRevisionRow | undefined;
    anchor: string;
    targetUrl: string | null;
    targetBranch: string | null;
  } | null;
  /** Test seam / journal for the role-pack gate. */
  rolePackGateDeps?: RolePackGateDeps;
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
      kind:
        | "integrity"
        | "transport"
        | "stale-epoch"
        | "spec-code-violation"
        | "role-path-violation"
        | "result-base-unknown";
      code: string;
      message: string;
      codePaths?: string[];
      /** custom-roles §10.3: present for `role-path-violation`. */
      violations?: RolePackViolation[];
    }
  | {
      /** §50.2 п.7 (PLUG-608): the tip does not contain the round's base. */
      ok: false;
      kind: "result-base-missing";
      code: "result-base-missing";
      message: string;
      baseSha: string;
      headSha: string;
      branchName: string | null;
      dirty: boolean;
    };

/** §50.2 п.7: git on the PRIMARY server did not answer — not a node fault. */
const resultBaseUnknown = (
  message: string,
): Extract<PullRemoteDelegationResult, { ok: false }> => ({
  ok: false,
  kind: "result-base-unknown",
  code: "result-base-unknown",
  message,
});

const rolePathViolation = (
  violations: RolePackViolation[],
): Extract<PullRemoteDelegationResult, { ok: false }> => ({
  ok: false,
  kind: "role-path-violation",
  code: "role-path-violation",
  message: `role pack path violation: ${violations
    .slice(0, 5)
    .map((v) => `${v.path || v.commit} (${v.reason})`)
    .join(", ")}`,
  violations,
});

async function collectSpecCodePathsInRange(
  repoPath: string,
  countAnchor: string,
  tipSha: string,
  opts?: {
    targetBranch?: string;
    log?: { info?(message: string): void; warn?(message: string): void };
    delegationId?: number;
  },
): Promise<string[]> {
  if (countAnchor === tipSha) return [];
  const targetBranch =
    (opts?.targetBranch?.trim() || "main").replace(/^origin\//, "").trim() || "main";
  const refspec = `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`;
  const res = await specRoundOwnCode({
    run: (args) => runGitAsync(repoPath, args),
    start: countAnchor,
    head: tipSha,
    targetBranch,
    fetchTarget: () =>
      runGitAsync(repoPath, ["fetch", "--no-tags", "origin", refspec], {
        timeoutMs: 30_000,
        env: { GIT_TERMINAL_PROMPT: "0" },
      }),
    log: opts?.log,
    delegationId: opts?.delegationId,
  });
  return res.codePaths;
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
    const rolePack = input.rolePack ?? null;
    if (!rolePack && input.continueBaseUnresolved) {
      return resultBaseUnknown("the round's base did not resolve to a commit");
    }
    // custom-roles §2 п.1: the pinned anchor is the ONLY count/base anchor
    // of a role-pack round — continue_from is never re-resolved.
    const countAnchor = rolePack
      ? rolePack.anchor
      : input.continueFromSha && SHA40_RE.test(input.continueFromSha)
        ? input.continueFromSha
        : input.baseSha;
    const runGit = (args: string[]) => runGitAsync(input.repoPath, args);
    /** §50.2 п.7: null — accepted (or the round has no base to check). */
    const refuseWithoutBase = async (
      tip: string,
      branchName: string | null,
      dirty: boolean,
    ): Promise<Extract<PullRemoteDelegationResult, { ok: false }> | null> => {
      const base = input.continueFromSha;
      if (rolePack || !base || !SHA40_RE.test(base)) return null;
      const state = await resultContainsBase(runGit, base, tip);
      if (state === "contained") return null;
      if (state === "unknown") {
        return resultBaseUnknown(`git could not check base ${base} against ${tip}`);
      }
      return {
        ok: false,
        kind: "result-base-missing",
        code: "result-base-missing",
        message: `tip ${tip} does not contain base ${base}`,
        baseSha: base,
        headSha: tip,
        branchName,
        dirty,
      };
    };
    const pinRow = rolePack ? input.store.get(input.delegationId) : undefined;
    const pinOf = () => ({
      role_pack_rev: pinRow?.role_pack_rev ?? null,
      role_pack_base_sha: pinRow?.role_pack_base_sha ?? null,
      role_pack_target_url: pinRow?.role_pack_target_url ?? null,
      role_pack_target_branch: pinRow?.role_pack_target_branch ?? null,
      remote_base_sha: pinRow?.remote_base_sha ?? null,
    });
    if (rolePack) {
      // custom-roles §10.3 п.8: the pin is re-checked on entry, BEFORE the
      // snapshot is requested — a missing revision never passes.
      const unverifiable = rolePathViolation([
        { commit: rolePack.anchor ?? "", path: "", reason: "unverifiable" },
      ]);
      if (
        !pinRow ||
        rolePack.rev === undefined ||
        rolePack.revId !== pinRow.role_pack_rev ||
        rolePack.anchor !== pinRow.role_pack_base_sha ||
        pinRow.remote_base_sha !== rolePack.anchor
      ) {
        return unverifiable;
      }
      const pin = await checkRolePackPin(
        { repoPath: input.repoPath, row: pinOf(), rev: rolePack.rev, remote: true },
        input.rolePackGateDeps,
      );
      if (!pin.ok) return rolePathViolation(pin.violations);
    }
    const pullId = `pull-${input.delegationId}-a${input.epoch}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const closePullBundle = async (openedPullId: string): Promise<void> => {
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
    };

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

    // custom-roles §10.3 п.8: the MEASURED head decides before the error
    // classification — commits the server never received are never counted.
    if (rolePack && typeof snap.headSha === "string" && SHA40_RE.test(snap.headSha)) {
      const measuredViolation =
        rolePack.rev?.git_mode === "none" && snap.headSha !== rolePack.anchor
          ? rolePathViolation([{ commit: snap.headSha, path: "", reason: "commit-forbidden" }])
          : rolePack.rev?.git_mode !== "none" &&
              !snap.ok &&
              snap.headSha !== (lastPulledSha ?? rolePack.anchor)
            ? rolePathViolation([{ commit: snap.headSha, path: "", reason: "unverifiable" }])
            : null;
      if (measuredViolation) {
        // custom-roles §10.3 п.8: the measured head may refuse a snapshot
        // whose bundle session is already open — close it exactly as the
        // regular refusal path does.
        if (snap.hasBundle) await closePullBundle(snap.pullId || pullId);
        return measuredViolation;
      }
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
      // custom-roles §10.3 п.8: `git: none` — check only, no pull: a pass
      // needs no bundle and the head on the anchor; nothing is promoted
      // and no result is written.
      if (rolePack && rolePack.rev?.git_mode === "none") {
        if (snap.hasBundle || snap.headSha !== rolePack.anchor) {
          return rolePathViolation([
            { commit: snap.headSha, path: "", reason: "commit-forbidden" },
          ]);
        }
        return {
          ok: true,
          hasBundle: false,
          headSha: rolePack.anchor,
          promotedBranch: null,
          commits: 0,
          dirty: Boolean(snap.dirty),
          dirtyFiles: snap.dirtyFiles ?? [],
          dirtyTruncated: Boolean(snap.dirtyTruncated),
          sandboxBootId: snap.sandboxBootId,
        };
      }
      if (!snap.hasBundle) {
        const expectedTip = lastPulledSha ?? input.baseSha;
        if (!rolePack && input.continueFromSha) {
          // The base is checked only against a tip this repository has: a
          // head the node never delivered stays an integrity refusal below.
          const known = await runGit([
            "rev-parse",
            "--verify",
            "--quiet",
            `${snap.headSha}^{commit}`,
          ]);
          if (known.exitCode === 0) {
            const refusal = await refuseWithoutBase(
              snap.headSha,
              snap.branchName ?? null,
              Boolean(snap.dirty),
            );
            if (refusal) return refusal;
          } else if (known.exitCode === 1) {
            return {
              ok: false,
              kind: "integrity",
              code: "quarantine-tip-mismatch",
              message: `no-bundle snapshot headSha ${snap.headSha} is unknown to the primary repository`,
            };
          } else {
            return resultBaseUnknown(`git could not look up snapshot headSha ${snap.headSha}`);
          }
        }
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
              {
                targetBranch: input.targetBranch,
                log: input.log,
                delegationId: input.delegationId,
              },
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
          // custom-roles §10.3 п.8 (б): a final without a new bundle is
          // gated on anchor..expectedTip before anything is committed.
          if (rolePack) {
            const gate = await verifyRolePackPathsRange(
              {
                repoPath: input.repoPath,
                row: pinOf(),
                rev: rolePack.rev,
                resultSha: expectedTip,
                remote: true,
              },
              input.rolePackGateDeps,
            );
            if (!gate.ok) return rolePathViolation(gate.violations);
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

      // §50.2 п.7: before the remote base and fast-forward checks — a tip
      // without the round's base may fail those too, and their refusal is
      // final, with no reissue.
      const baseRefusal = await refuseWithoutBase(
        quarantineTip,
        snap.branchName ?? null,
        Boolean(snap.dirty),
      );
      if (baseRefusal) return baseRefusal;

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
          {
            targetBranch: input.targetBranch,
            log: input.log,
            delegationId: input.delegationId,
          },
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

      // custom-roles §10.3 п.8 (а): checkpoints and the final with a new
      // bundle are gated on anchor..quarantineTip before reservation.
      if (rolePack) {
        const gate = await verifyRolePackPathsRange(
          {
            repoPath: input.repoPath,
            row: pinOf(),
            rev: rolePack.rev,
            resultSha: quarantineTip,
            remote: true,
          },
          input.rolePackGateDeps,
        );
        if (!gate.ok) return rolePathViolation(gate.violations);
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
        await closePullBundle(openedPullId);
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
    return (
      res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION &&
      !res.errorMessage &&
      (res.removed || res.alreadyGone === true)
    );
  } catch (e) {
    opts.log?.warn?.(
      `orchestrator: best-effort cleanupDelegation #${opts.delegationId}-a${opts.epoch} on ${opts.hostId}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

// ── Phase 3B: Monotonic delegation lease loop, 60 s quarantine, and offline cleanup queue (§7.3, §8.2, PLUG-487) ──

const DEFAULT_WORKER_KILL_GRACE_MS = 5_000;

export interface RenewDelegationLeaseResponse {
  protocolVersion: number;
  sandboxBootId: string;
  alive: boolean;
  fenced: boolean;
  processesAlive: boolean;
  activeProcesses: number;
  errorCode?: string;
}

export interface DelegationLeaseLossInfo {
  reason: string;
  fenced: boolean;
  bootChanged: boolean;
  newBootId?: string | null;
  lastConfirmedLeaseMonoMs: number;
}

export interface DelegationLeaseLoopOptions {
  delegationId: number;
  epoch: number;
  hostId: string;
  nodeId: string;
  expectedBootId?: string | null;
  cacheRoot?: string;
  leaseId?: string;
  workerPoolHealth: WorkerPoolHealth;
  initialConfirmedMonoMs?: number;
  intervalMs?: number;
  serverLeaseExpireMs?: number;
  workerLeaseKillMs?: number;
  killGraceMs?: number;
  renewTimeoutMs?: number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onRenewed?: (info: {
    renewAckMonoMs: number;
    response: RenewDelegationLeaseResponse;
  }) => void;
  onLeaseLost?: (info: DelegationLeaseLossInfo) => void;
}

export type DelegationLeaseQuarantineMode = "none" | "lease-only" | "failover";

export interface DelegationLeaseHandle {
  stopAndWait(): Promise<void>;
  triggerNow(): Promise<RenewDelegationLeaseResponse | null>;
  isRunning(): boolean;
  hasFreshLease(): boolean;
  getLastConfirmedMonoMs(): number;
  getExpectedBootId(): string | null;
  setQuarantineMode(mode: DelegationLeaseQuarantineMode): void;
  getQuarantineMode(): DelegationLeaseQuarantineMode;
}

/**
 * Non-blocking primary-server lease renewal loop (`10 s` default, `inFlight = 1`)
 * using strictly monotonic clocks and `renewAckMonoMs` arrival timestamps
 * (§7.3 п.1–п.3, PLUG-487, ADR-0071).
 */
export function startDelegationLeaseLoop(
  opts: DelegationLeaseLoopOptions,
): DelegationLeaseHandle {
  const intervalMs = Math.max(1, opts.intervalMs ?? LEASE_RENEW_INTERVAL_MS);
  const serverLeaseExpireMs = opts.serverLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
  const workerLeaseKillMs = opts.workerLeaseKillMs ?? WORKER_LEASE_KILL_MS;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_WORKER_KILL_GRACE_MS;
  const renewTimeoutMs =
    opts.renewTimeoutMs ?? WORKER_POOL_RPC_TIMEOUTS.renewDelegationLeaseMs;
  const setIntervalFn = opts.setIntervalFn ?? setInterval;
  const clearIntervalFn = opts.clearIntervalFn ?? clearInterval;
  const monotonicNowMs = () => opts.workerPoolHealth.getMonotonicNowMs();
  const leaseId =
    opts.leaseId ?? formatDelegationLeaseId(opts.delegationId, opts.epoch);

  let stopped = false;
  let inFlight: Promise<RenewDelegationLeaseResponse | null> | null = null;
  let lastConfirmedLeaseMonoMs =
    opts.initialConfirmedMonoMs ?? monotonicNowMs();
  let expectedBootId: string | null = opts.expectedBootId?.trim() || null;
  let lastGoodResponse: RenewDelegationLeaseResponse | null = null;
  let quarantineMode: DelegationLeaseQuarantineMode = "none";
  let bootChangeReported = false;

  const unsubscribeBoot = opts.workerPoolHealth.onNodeBootChanged(
    opts.nodeId,
    (newBootId) => {
      if (stopped || bootChangeReported) return;
      if (newBootId !== null && (!expectedBootId || newBootId !== expectedBootId)) {
        bootChangeReported = true;
        if (quarantineMode === "none") {
          quarantineMode = "lease-only";
        }
        opts.onLeaseLost?.({
          reason: "sandbox-boot-id-changed",
          fenced: false,
          bootChanged: true,
          newBootId,
          lastConfirmedLeaseMonoMs,
        });
      }
    },
  );

  const tick = (): Promise<RenewDelegationLeaseResponse | null> => {
    if (stopped) return Promise.resolve(null);
    if (quarantineMode === "failover") return Promise.resolve(null);
    if (inFlight) return inFlight;

    if (quarantineMode === "lease-only") {
      // §7.3 п.3 (Б2): stop sending renewals once a timed-out in-flight request
      // could push worker kill past `lastConfirmedLeaseMonoMs + SERVER_LEASE_EXPIRE_MS`.
      const nowMono = monotonicNowMs();
      const safeWindowCeiling =
        lastConfirmedLeaseMonoMs +
        Math.max(0, serverLeaseExpireMs - workerLeaseKillMs - killGraceMs);
      if (nowMono + renewTimeoutMs > safeWindowCeiling) {
        return Promise.resolve(null);
      }
    }

    const hostClient = opts.workerPoolHealth.getHostClient();
    if (!hostClient) {
      if (quarantineMode === "none") {
        quarantineMode = "lease-only";
      }
      opts.onLeaseLost?.({
        reason: "bb-host-transport-unavailable",
        fenced: false,
        bootChanged: false,
        lastConfirmedLeaseMonoMs,
      });
      return Promise.resolve(null);
    }

    const p = (async (): Promise<RenewDelegationLeaseResponse | null> => {
      try {
        const res = await hostClient.call(
          "worker-pool.renewDelegationLease",
          {
            delegationId: opts.delegationId,
            epoch: opts.epoch,
            leaseId,
            ...(opts.cacheRoot ? { cacheRoot: opts.cacheRoot } : {}),
          },
          {
            hostId: opts.hostId,
            timeoutMs: renewTimeoutMs,
          },
        );
        if (stopped) return null;
        // §7.3 п.1 (Б2): record confirmed lease strictly at response arrival time
        // (`t_worker_received <= t_server_ack = renewAckMonoMs`).
        const renewAckMonoMs = monotonicNowMs();

        if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
          if (quarantineMode === "none") {
            quarantineMode = "lease-only";
          }
          opts.onLeaseLost?.({
            reason: `protocol-version-mismatch: got ${res.protocolVersion}, expected ${WORKER_POOL_PROTOCOL_VERSION}`,
            fenced: false,
            bootChanged: false,
            lastConfirmedLeaseMonoMs,
          });
          return res;
        }
        if (expectedBootId && res.sandboxBootId !== expectedBootId) {
          bootChangeReported = true;
          if (quarantineMode === "none") {
            quarantineMode = "lease-only";
          }
          opts.onLeaseLost?.({
            reason: "sandbox-boot-id-changed",
            fenced: false,
            bootChanged: true,
            newBootId: res.sandboxBootId,
            lastConfirmedLeaseMonoMs,
          });
          return res;
        }
        if (res.fenced) {
          if (quarantineMode === "none") {
            quarantineMode = "lease-only";
          }
          opts.onLeaseLost?.({
            reason: res.errorCode || "epoch-fenced",
            fenced: true,
            bootChanged: false,
            lastConfirmedLeaseMonoMs,
          });
          return res;
        }
        if (!res.alive) {
          if (quarantineMode === "none") {
            quarantineMode = "lease-only";
          }
          opts.onLeaseLost?.({
            reason: res.errorCode || "lease-not-alive",
            fenced: false,
            bootChanged: false,
            lastConfirmedLeaseMonoMs,
          });
          return res;
        }

        lastConfirmedLeaseMonoMs = renewAckMonoMs;
        lastGoodResponse = res;
        if (!expectedBootId && res.sandboxBootId) {
          expectedBootId = res.sandboxBootId;
        }
        // Only lift `"lease-only"` quarantine on successful renew; never
        // overwrite an active `"failover"` quarantine (PLUG-487 Б2).
        if (quarantineMode === "lease-only") {
          quarantineMode = "none";
        }
        opts.onRenewed?.({ renewAckMonoMs, response: res });
        return res;
      } catch (err) {
        if (stopped) return null;
        if (quarantineMode === "none") {
          quarantineMode = "lease-only";
        }
        opts.onLeaseLost?.({
          reason: `renew-rpc-failed: ${err instanceof Error ? err.message : String(err)}`,
          fenced: false,
          bootChanged: false,
          lastConfirmedLeaseMonoMs,
        });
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
      unsubscribeBoot();
      if (inFlight) {
        await inFlight.catch(() => null);
      }
    },
    triggerNow(): Promise<RenewDelegationLeaseResponse | null> {
      return tick();
    },
    isRunning(): boolean {
      return !stopped;
    },
    hasFreshLease(): boolean {
      if (stopped || quarantineMode !== "none" || !lastGoodResponse) return false;
      const elapsed = monotonicNowMs() - lastConfirmedLeaseMonoMs;
      if (elapsed >= serverLeaseExpireMs) return false;
      if (lastGoodResponse.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
        return false;
      }
      if (expectedBootId && lastGoodResponse.sandboxBootId !== expectedBootId) {
        return false;
      }
      return (
        lastGoodResponse.alive === true &&
        lastGoodResponse.fenced === false &&
        lastGoodResponse.processesAlive === true
      );
    },
    getLastConfirmedMonoMs(): number {
      return lastConfirmedLeaseMonoMs;
    },
    getExpectedBootId(): string | null {
      return expectedBootId;
    },
    setQuarantineMode(mode: DelegationLeaseQuarantineMode): void {
      quarantineMode = mode;
    },
    getQuarantineMode(): DelegationLeaseQuarantineMode {
      return quarantineMode;
    },
  };
}

export type LeaseQuarantineReadyReason =
  | "barrier-elapsed"
  | "fenced"
  | "boot-changed";

interface QuarantineEntry {
  delegationId: number;
  lastConfirmedLeaseMonoMs: number;
  expireMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  onReady: (reason: LeaseQuarantineReadyReason) => void | Promise<void>;
}

/**
 * Non-blocking 60 s split-brain barrier manager (§7.3 п.3, PLUG-487).
 * Holds remote failover reissues until `elapsed >= SERVER_LEASE_EXPIRE_MS`,
 * unless cancelled (lease recovered in safe window) or released early via
 * proven `sandboxBootId` change or `fenced: true`.
 */
export class LeaseFailoverQuarantine {
  private readonly monotonicNowMs: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly entries = new Map<number, QuarantineEntry>();

  constructor(
    opts: {
      monotonicNowMs?: () => number;
      setTimeoutFn?: typeof setTimeout;
      clearTimeoutFn?: typeof clearTimeout;
    } = {},
  ) {
    this.monotonicNowMs =
      opts.monotonicNowMs ?? (() => Number(process.hrtime.bigint() / 1_000_000n));
    this.setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
  }

  schedule(input: {
    delegationId: number;
    lastConfirmedLeaseMonoMs: number;
    serverLeaseExpireMs?: number;
    onReady: (reason: LeaseQuarantineReadyReason) => void | Promise<void>;
  }): { remainingMs: number; immediate: boolean } {
    this.cancel(input.delegationId);
    const expireMs = input.serverLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
    const elapsed = Math.max(0, this.monotonicNowMs() - input.lastConfirmedLeaseMonoMs);
    const remainingMs = Math.max(0, expireMs - elapsed);
    if (remainingMs <= 0) {
      void Promise.resolve(input.onReady("barrier-elapsed")).catch(() => {});
      return { remainingMs: 0, immediate: true };
    }
    const entry: QuarantineEntry = {
      delegationId: input.delegationId,
      lastConfirmedLeaseMonoMs: input.lastConfirmedLeaseMonoMs,
      expireMs,
      timer: null,
      onReady: input.onReady,
    };
    entry.timer = this.setTimeoutFn(() => {
      if (this.entries.get(input.delegationId) !== entry) return;
      this.entries.delete(input.delegationId);
      void Promise.resolve(entry.onReady("barrier-elapsed")).catch(() => {});
    }, remainingMs);
    (entry.timer as { unref?: () => void })?.unref?.();
    this.entries.set(input.delegationId, entry);
    return { remainingMs, immediate: false };
  }

  completeEarly(
    delegationId: number,
    reason: "fenced" | "boot-changed",
  ): boolean {
    const entry = this.entries.get(delegationId);
    if (!entry) return false;
    this.entries.delete(delegationId);
    if (entry.timer) {
      this.clearTimeoutFn(entry.timer);
      entry.timer = null;
    }
    void Promise.resolve(entry.onReady(reason)).catch(() => {});
    return true;
  }

  cancel(delegationId: number): boolean {
    const entry = this.entries.get(delegationId);
    if (!entry) return false;
    this.entries.delete(delegationId);
    if (entry.timer) {
      this.clearTimeoutFn(entry.timer);
      entry.timer = null;
    }
    return true;
  }

  has(delegationId: number): boolean {
    return this.entries.has(delegationId);
  }

  remainingMs(delegationId: number): number {
    const entry = this.entries.get(delegationId);
    if (!entry) return 0;
    const elapsed = Math.max(0, this.monotonicNowMs() - entry.lastConfirmedLeaseMonoMs);
    return Math.max(0, entry.expireMs - elapsed);
  }

  stopAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        this.clearTimeoutFn(entry.timer);
        entry.timer = null;
      }
    }
    this.entries.clear();
  }
}

export interface FenceRemoteDelegationOutcome {
  ok: boolean;
  fenced: boolean;
  protocolMismatch: boolean;
  sandboxBootId: string | null;
  killedPids: number[];
  error?: string;
}

/**
 * Call `worker-pool.fenceDelegation` with explicit timeout (`15 s`, non-retryable).
 */
export async function fenceRemoteDelegationBestEffort(
  hostClient: WorkerPoolHostClient | null | undefined,
  opts: {
    hostId: string;
    delegationId: number;
    epoch: number;
    leaseId?: string;
    reason?: string;
    cacheRoot?: string;
    log?: { warn?: (msg: string) => void };
  },
): Promise<FenceRemoteDelegationOutcome> {
  if (!hostClient) {
    return {
      ok: false,
      fenced: false,
      protocolMismatch: false,
      sandboxBootId: null,
      killedPids: [],
      error: "bb-host-transport-unavailable",
    };
  }
  try {
    const res = await hostClient.call(
      "worker-pool.fenceDelegation",
      {
        delegationId: opts.delegationId,
        epoch: opts.epoch,
        leaseId: opts.leaseId ?? formatDelegationLeaseId(opts.delegationId, opts.epoch),
        ...(opts.reason ? { reason: opts.reason.slice(0, 256) } : {}),
        ...(opts.cacheRoot ? { cacheRoot: opts.cacheRoot } : {}),
      },
      {
        hostId: opts.hostId,
        timeoutMs: WORKER_POOL_RPC_TIMEOUTS.fenceDelegationMs,
      },
    );
    if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
      return {
        ok: false,
        fenced: false,
        protocolMismatch: true,
        sandboxBootId: res.sandboxBootId || null,
        killedPids: [],
        error: `protocol-version-mismatch: got ${res.protocolVersion}, expected ${WORKER_POOL_PROTOCOL_VERSION}`,
      };
    }
    return {
      ok: res.fenced === true,
      fenced: res.fenced === true,
      protocolMismatch: false,
      sandboxBootId: res.sandboxBootId || null,
      killedPids: res.killedPids ?? [],
      ...(res.errorMessage ? { error: res.errorMessage } : {}),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    opts.log?.warn?.(
      `orchestrator: fenceDelegation #${opts.delegationId}-a${opts.epoch} on ${opts.hostId}: ${msg}`,
    );
    return {
      ok: false,
      fenced: false,
      protocolMismatch: false,
      sandboxBootId: null,
      killedPids: [],
      error: msg,
    };
  }
}

/**
 * Exponential backoff for `remote_cleanup_queue` (§8.2 п.3, PLUG-487):
 * `30 s → 60 s → 2 min → 4 min …`, capped at `REMOTE_CLEANUP_BACKOFF_MAX_MS` (`1 h`).
 */
export function computeRemoteCleanupBackoffMs(nextAttempts: number): number {
  const step = Math.max(0, Math.trunc(nextAttempts) - 1);
  const raw = REMOTE_CLEANUP_BACKOFF_BASE_MS * 2 ** Math.min(step, 16);
  return Math.min(REMOTE_CLEANUP_BACKOFF_MAX_MS, raw);
}

export interface CleanupRemoteDelegationOrEnqueueInput {
  store: DelegationStore;
  workerPoolHealth?: WorkerPoolHealth | null;
  hostId: string;
  nodeId?: string | null;
  repoKey: string;
  delegationId: number;
  epoch: number;
  worktreePath: string;
  branch?: string | null;
  cacheRoot?: string | null;
  now?: number;
  recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  log?: { warn?: (msg: string) => void };
}

export interface CleanupRemoteDelegationOrEnqueueResult {
  cleaned: boolean;
  enqueued: boolean;
  alreadyGone?: boolean;
  error?: string;
}

/**
 * Try synchronous `worker-pool.cleanupDelegation` when the node is `healthy`/`busy`;
 * on any failure/offline/cooldown/protocol mismatch/errorMessage, idempotently
 * UPSERT into `remote_cleanup_queue` (§8.2 п.1, PLUG-487).
 */
export async function cleanupRemoteDelegationOrEnqueue(
  input: CleanupRemoteDelegationOrEnqueueInput,
): Promise<CleanupRemoteDelegationOrEnqueueResult> {
  const at = input.now ?? Date.now();
  const hostClient = input.workerPoolHealth?.getHostClient() ?? null;
  const nodeLookup = input.workerPoolHealth?.getNodeByHostId(input.hostId) ?? null;
  const effectiveCacheRoot =
    input.cacheRoot ?? nodeLookup?.node.cacheRoot ?? null;
  const effectiveNodeId = input.nodeId ?? nodeLookup?.node.id ?? null;

  let errorReason: string | null = null;
  if (
    hostClient &&
    nodeLookup &&
    (nodeLookup.state === "healthy" || nodeLookup.state === "busy")
  ) {
    try {
      const res = await hostClient.call(
        "worker-pool.cleanupDelegation",
        {
          delegationId: input.delegationId,
          epoch: input.epoch,
          ...(effectiveCacheRoot ? { cacheRoot: effectiveCacheRoot } : {}),
        },
        {
          hostId: input.hostId,
          timeoutMs: WORKER_POOL_RPC_TIMEOUTS.cleanupDelegationMs,
        },
      );
      if (
        res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION &&
        !res.errorMessage &&
        (res.removed || res.alreadyGone === true)
      ) {
        return {
          cleaned: true,
          enqueued: false,
          alreadyGone: res.alreadyGone === true,
        };
      }
      if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
        errorReason = `protocol-version-mismatch: got ${res.protocolVersion}`;
        input.workerPoolHealth?.reportNodeFailure(
          nodeLookup.node.id,
          errorReason,
        );
      } else {
        errorReason = res.errorMessage || "cleanup-not-confirmed";
      }
    } catch (e) {
      errorReason = e instanceof Error ? e.message : String(e);
      input.log?.warn?.(
        `orchestrator: cleanupDelegation #${input.delegationId}-a${input.epoch} on ${input.hostId}: ${errorReason}`,
      );
    }
  } else if (!hostClient) {
    errorReason = "bb-host-transport-unavailable";
  } else if (!nodeLookup) {
    errorReason = "worker-node-not-found";
  } else {
    errorReason = `worker-node-${nodeLookup.state}`;
  }

  input.store.enqueueRemoteCleanup({
    hostId: input.hostId,
    nodeId: effectiveNodeId,
    repoKey: input.repoKey,
    delegationId: input.delegationId,
    epoch: input.epoch,
    worktreePath: input.worktreePath,
    branch: input.branch ?? null,
    cacheRoot: effectiveCacheRoot,
    lastError: errorReason,
    nextRetryAt: at,
    now: at,
  });
  input.recordEvent?.("worker-pool.remote-cleanup-enqueued", {
    hostId: input.hostId,
    nodeId: effectiveNodeId,
    repoKey: input.repoKey,
    delegationId: input.delegationId,
    epoch: input.epoch,
    reason: errorReason,
  });
  return {
    cleaned: false,
    enqueued: true,
    error: errorReason ?? undefined,
  };
}

// Per-hostId serialization guard so concurrent `onNodeHealthy` and `janitor.run()`
// never double-drain the same host's queue entries (§8.2 п.3).
const drainInFlightByHost = new Map<string, Promise<void>>();

async function withHostDrainGuard<T>(
  hostId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = drainInFlightByHost.get(hostId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  drainInFlightByHost.set(hostId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (drainInFlightByHost.get(hostId) === tail) {
      drainInFlightByHost.delete(hostId);
    }
  }
}

export interface DrainRemoteCleanupQueueInput {
  store: DelegationStore;
  workerPoolHealth: WorkerPoolHealth;
  hostId?: string;
  now?: number;
  limit?: number;
  recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  log?: { warn?: (msg: string) => void };
}

export interface DrainRemoteCleanupQueueResult {
  processed: number;
  drained: number;
  failed: number;
  skipped: number;
}

/**
 * Drain due entries (`next_retry_at <= now`) from `remote_cleanup_queue` for
 * available (`healthy` / `busy`) nodes with per-host serialization and
 * exponential backoff on error (§8.2 п.3, PLUG-487).
 */
export async function drainRemoteCleanupQueue(
  input: DrainRemoteCleanupQueueInput,
): Promise<DrainRemoteCleanupQueueResult> {
  const at = input.now ?? Date.now();
  const due = input.store.listDueRemoteCleanups(at, {
    ...(input.hostId ? { hostId: input.hostId } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  const result: DrainRemoteCleanupQueueResult = {
    processed: 0,
    drained: 0,
    failed: 0,
    skipped: 0,
  };
  if (due.length === 0) return result;

  const hostIds = [...new Set(due.map((r) => r.host_id))];

  for (const hostId of hostIds) {
    await withHostDrainGuard(hostId, async () => {
      const hostClient = input.workerPoolHealth.getHostClient();
      const nodeLookup = input.workerPoolHealth.getNodeByHostId(hostId);
      const rows = input.store.listDueRemoteCleanups(at, {
        hostId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      if (rows.length === 0) return;
      if (
        !hostClient ||
        !nodeLookup ||
        (nodeLookup.state !== "healthy" && nodeLookup.state !== "busy")
      ) {
        result.skipped += rows.length;
        return;
      }

      for (const row of rows) {
        // Re-check node availability and row existence before each RPC
        const curLookup = input.workerPoolHealth.getNodeByHostId(hostId);
        if (
          !curLookup ||
          (curLookup.state !== "healthy" && curLookup.state !== "busy")
        ) {
          result.skipped += 1;
          continue;
        }
        result.processed += 1;
        const effectiveCacheRoot = row.cache_root ?? curLookup.node.cacheRoot;
        let errText: string | null = null;
        try {
          const res = await hostClient.call(
            "worker-pool.cleanupDelegation",
            {
              delegationId: row.delegation_id,
              epoch: row.epoch,
              ...(effectiveCacheRoot ? { cacheRoot: effectiveCacheRoot } : {}),
            },
            {
              hostId,
              timeoutMs: WORKER_POOL_RPC_TIMEOUTS.cleanupDelegationMs,
            },
          );
          if (
            res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION &&
            !res.errorMessage &&
            (res.removed || res.alreadyGone === true)
          ) {
            input.store.deleteRemoteCleanup(row.id);
            result.drained += 1;
            input.recordEvent?.("worker-pool.remote-cleanup-drained", {
              id: row.id,
              hostId,
              delegationId: row.delegation_id,
              epoch: row.epoch,
              removed: res.removed,
              alreadyGone: res.alreadyGone === true,
            });
            continue;
          }
          if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
            errText = `protocol-version-mismatch: got ${res.protocolVersion}`;
            input.workerPoolHealth.reportNodeFailure(curLookup.node.id, errText);
          } else {
            errText = res.errorMessage || "cleanup-not-confirmed";
          }
        } catch (e) {
          errText = e instanceof Error ? e.message : String(e);
          input.log?.warn?.(
            `orchestrator: drainRemoteCleanupQueue #${row.delegation_id}-a${row.epoch} on ${hostId}: ${errText}`,
          );
        }

        const nextAttempts = row.attempts + 1;
        const delayMs = computeRemoteCleanupBackoffMs(nextAttempts);
        const sanitizedError = (errText ?? "cleanup-failed").slice(0, 500);
        input.store.recordRemoteCleanupFailure(row.id, sanitizedError, at + delayMs);
        result.failed += 1;
      }
    });
  }

  return result;
}

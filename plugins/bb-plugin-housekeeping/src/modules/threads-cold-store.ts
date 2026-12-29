import { execFile } from "node:child_process";
import type {
  BackupCheckResult,
  HousekeepingConfig,
  ModuleExecutionResult,
  VetoCheckInput,
} from "../types.js";
import type { JournalStore } from "../db.js";
import { performBackupCheck } from "../backup-check.js";
import {
  emptyProtectionSnapshot,
  type ThreadProtectionProvider,
  type ThreadProtectionSnapshot,
} from "../protection.js";
import { evaluateArchivedNodeEligibility, evaluateThreadVeto } from "../veto.js";
import { yieldEventLoop } from "../thread-utils.js";
import {
  BLOCKED_BY_RETAINED_DEPENDENT,
  DEPENDENCY_CYCLE_REASON,
  buildThreadGraph,
  listAllNonDeletedThreads,
  traverseArchivedGraphBottomUp,
} from "../thread-graph.js";
import {
  STORAGE_RETENTION_PLUGIN_ID,
  storageRetentionColdThreadsOutputSchema,
  storageRetentionDeleteColdThreadOutputSchema,
  storageRetentionStateOutputSchema,
  type StorageRetentionColdThreadRow,
  type StorageRetentionColdThreadsPage,
  type StorageRetentionRpcApi,
} from "./storage-native.js";
import {
  resolveNodeThresholdDays,
  toArchivedVetoInput,
  type SdkThreadsApi,
} from "./threads-delete-archived.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const COLD_STORE_CLI_TIMEOUT_MS = 30_000;
const COLD_THREADS_PAGE_LIMIT = 200;

export interface ColdStoreCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type ColdStoreCliRunner = (
  bin: string,
  args: string[],
  options: { timeout: number },
) => Promise<ColdStoreCliResult>;

export interface ThreadsColdStoreDeps {
  sdkThreads: SdkThreadsApi;
  pluginsApi?: StorageRetentionRpcApi;
  journal: JournalStore;
  nowMs?: () => number;
  dataDir?: string;
  protectionProvider?: ThreadProtectionProvider;
  mockBackupCheck?: () => BackupCheckResult | Promise<BackupCheckResult>;
  cliRunner?: ColdStoreCliRunner;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

/**
 * Asynchronous CLI execution for `bb storage cold-store --thread <id> --yes`.
 * Never uses synchronous child_process APIs because the command talks back to
 * this same BB server process (§8).
 */
export function defaultColdStoreCliRunner(
  bin: string,
  args: string[],
  options: { timeout: number },
): Promise<ColdStoreCliResult> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: options.timeout, encoding: "utf8", maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({
            exitCode: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            timedOut: false,
          });
          return;
        }
        const e = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
          code?: number | string;
        };
        const timedOut = Boolean(e.killed) || e.code === "ETIMEDOUT";
        const exitCode = typeof e.code === "number" ? e.code : 1;
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? "") || String(err.message ?? err),
          timedOut,
        });
      },
    );
  });
}

function countSkip(result: ModuleExecutionResult, reason: string): void {
  result.skippedReasons![reason] = (result.skippedReasons![reason] ?? 0) + 1;
}

function skipPass(result: ModuleExecutionResult, reason: string): ModuleExecutionResult {
  result.status = "skipped";
  result.error = reason;
  countSkip(result, reason);
  return result;
}

function extractNativePolicy(state: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!state) return null;
  const policy = state.policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  return policy as Record<string, unknown>;
}

function toColdFileVetoInput(
  row: StorageRetentionColdThreadRow,
  protection: ThreadProtectionSnapshot,
  protectConfig: HousekeepingConfig["protect"],
): VetoCheckInput {
  return {
    threadId: row.threadId,
    projectId: row.projectId ?? null,
    archivedAt: row.storedAt ?? 1,
    isAutomationTarget: protection.automationTargets.has(row.threadId),
    // §6.8 step 3: dutyThreads protection is gated by protect.automationTargets.
    isDutyThread: protectConfig.automationTargets && protection.dutyThreads.has(row.threadId),
    hasOrchestratorRescue: protection.orchestratorRescues.has(row.threadId),
    orchestratorRescueRecordedAt: protection.orchestratorRescueRecordedAt?.get(row.threadId) ?? null,
  };
}

function evaluateColdFileDeletionVeto(
  row: StorageRetentionColdThreadRow,
  protection: ThreadProtectionSnapshot,
  protectConfig: HousekeepingConfig["protect"],
  nowMs: number,
) {
  return evaluateThreadVeto(
    toColdFileVetoInput(row, protection, protectConfig),
    protectConfig,
    { action: "delete", nowMs },
  );
}

function isValidColdStoreStdout(stdout: string, expectedThreadId: string): boolean {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    return obj.threadId === expectedThreadId && obj.state === "moving";
  } catch {
    return false;
  }
}

export async function runThreadsColdStore(
  config: HousekeepingConfig,
  deps: ThreadsColdStoreDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["threads.coldStore"];
  const mode = modeOverride ?? modConfig.mode;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const maxPerRun = modConfig.maxPerRun || 200;
  const maxMoving = modConfig.maxMoving || 30;
  const cliRunner = deps.cliRunner ?? defaultColdStoreCliRunner;

  const result: ModuleExecutionResult = {
    module: "threads.coldStore",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    skippedReasons: {},
  };

  // Precondition 1 (§6.8): backupCheck in apply mode only.
  if (mode === "apply") {
    const backupCheck = deps.mockBackupCheck
      ? await deps.mockBackupCheck()
      : await performBackupCheck(config.backupCheck, { dataDir: deps.dataDir });
    if (!backupCheck.ok) {
      const reason = backupCheck.reasons.join("; ");
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "skip",
        targetId: "backup-precondition",
        targetType: "thread",
        status: "skipped",
        reason,
      });
      result.status = "skipped";
      result.error = reason;
      countSkip(result, "Backup precondition failed");
      return result;
    }
  }

  // Precondition 2 (§6.8): bb--storage-retention state reachable & all 3 native auto-rules are null.
  if (!deps.pluginsApi) {
    return skipPass(result, "SDK plugins API not available; threads.coldStore skipped");
  }

  let stateResp: Record<string, unknown>;
  try {
    const rawState = await deps.pluginsApi.callRpc({
      pluginId: STORAGE_RETENTION_PLUGIN_ID,
      method: "state",
      input: null,
      outputSchema: storageRetentionStateOutputSchema,
    });
    stateResp = storageRetentionStateOutputSchema.parse(rawState) as Record<string, unknown>;
  } catch (err) {
    return skipPass(result, `bb--storage-retention state unavailable: ${String(err)}`);
  }

  const nativePolicy = extractNativePolicy(stateResp);
  if (!nativePolicy) {
    return skipPass(result, "bb--storage-retention state response is missing policy");
  }

  const activeNativeRules: string[] = [];
  if (nativePolicy.archiveAfterDays !== null) {
    activeNativeRules.push(`archiveAfterDays=${String(nativePolicy.archiveAfterDays)}`);
  }
  if (nativePolicy.coldStoreAfterDays !== null) {
    activeNativeRules.push(`coldStoreAfterDays=${String(nativePolicy.coldStoreAfterDays)}`);
  }
  if (nativePolicy.deleteAfterDays !== null) {
    activeNativeRules.push(`deleteAfterDays=${String(nativePolicy.deleteAfterDays)}`);
  }
  if (activeNativeRules.length > 0) {
    return skipPass(
      result,
      `bb--storage-retention native auto-rules must all be null (got ${activeNativeRules.join(", ")})`,
    );
  }

  // Precondition 3 (§6.8): coldThreads reachable and movingCount < maxMoving.
  const checkColdThreadsStatus = async (): Promise<StorageRetentionColdThreadsPage> => {
    const raw = await deps.pluginsApi!.callRpc({
      pluginId: STORAGE_RETENTION_PLUGIN_ID,
      method: "coldThreads",
      input: { projectId: null, search: null, limit: 1, after: null },
      outputSchema: storageRetentionColdThreadsOutputSchema,
    });
    return storageRetentionColdThreadsOutputSchema.parse(raw);
  };

  try {
    const initialColdPage = await checkColdThreadsStatus();
    if (initialColdPage.movingCount >= maxMoving) {
      return skipPass(
        result,
        `bb--storage-retention movingCount (${initialColdPage.movingCount}) >= maxMoving (${maxMoving})`,
      );
    }
  } catch (err) {
    return skipPass(result, `bb--storage-retention coldThreads unavailable: ${String(err)}`);
  }

  // List all non-deleted threads (live + archived) and build unified dependency graph.
  let allThreads: Array<Record<string, unknown>>;
  try {
    allThreads = await listAllNonDeletedThreads(deps.sdkThreads);
  } catch (err) {
    const reason = `Failed to list non-deleted threads: ${String(err)}`;
    deps.log?.error(`[housekeeping] ${reason}`);
    result.status = "error";
    result.error = reason;
    return result;
  }

  const graph = buildThreadGraph(allThreads);
  result.itemsExamined = graph.archivedNodes.size;

  // Precondition 4 (§6.8 / §8): query protection provider on every pass (even
  // when archived list is empty -> threadIds: []), unless both checks are off.
  let protection = emptyProtectionSnapshot();
  const needsProtection = config.protect.automationTargets || config.protect.orchestratorRescue;
  if (needsProtection) {
    if (!deps.protectionProvider) {
      return skipPass(result, "Runtime protection data provider is unavailable; refusing pass");
    }
    try {
      protection = await deps.protectionProvider(Array.from(graph.archivedNodes.keys()), {
        checkAutomationTargets: config.protect.automationTargets,
        checkOrchestratorRescue: config.protect.orchestratorRescue,
      });
    } catch (err) {
      return skipPass(result, `Runtime protection data unavailable: ${String(err)}`);
    }
    if (protection.unavailable.length > 0) {
      return skipPass(
        result,
        `Runtime protection data unavailable: ${protection.unavailable.join("; ")}`,
      );
    }
  }

  // Phase 1: bottom-up cold-store of archived threads.
  let cliAttempts = 0;
  let stoppedEarly = false;

  await traverseArchivedGraphBottomUp(graph, async (ctx) => {
    await yieldEventLoop();

    if (ctx.inCycle) {
      countSkip(result, DEPENDENCY_CYCLE_REASON);
      return "retained";
    }

    if (ctx.excludedNonRoot) {
      countSkip(result, "Excluded non-root archived thread");
      return "retained";
    }

    const thresholdDays = resolveNodeThresholdDays(ctx.thread, modConfig, 3);
    const ownCheck = evaluateArchivedNodeEligibility(
      toArchivedVetoInput(ctx.thread, protection),
      config.protect,
      thresholdDays,
      nowMs,
      { action: "cold-store" },
    );
    if (!ownCheck.eligible) {
      countSkip(result, ownCheck.reason ?? "Vetoed");
      return "retained";
    }

    if (ctx.hasRetainedDependent) {
      countSkip(result, BLOCKED_BY_RETAINED_DEPENDENT);
      return "retained";
    }

    if (cliAttempts >= maxPerRun) {
      countSkip(result, `maxPerRun cap reached (${maxPerRun})`);
      return "retained";
    }

    if (mode === "report") {
      cliAttempts++;
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "report",
        action: "cold-store",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "ok",
        reason: `Eligible for cold storage (archived > ${thresholdDays}d)`,
      });
      return "removed";
    }

    // Apply step 1 (§6.8): re-check movingCount before each transfer.
    try {
      const liveColdPage = await checkColdThreadsStatus();
      if (liveColdPage.movingCount >= maxMoving) {
        stoppedEarly = true;
        countSkip(
          result,
          `Stopped mid-pass: movingCount (${liveColdPage.movingCount}) >= maxMoving (${maxMoving})`,
        );
        return "stop";
      }
    } catch (err) {
      stoppedEarly = true;
      countSkip(result, `Stopped mid-pass: coldThreads check failed (${String(err)})`);
      return "stop";
    }

    // Apply step 2 (§5.10 / §6.8): re-read thread and protection data; re-check VETO & threshold.
    let preCheckSkipReason: string | null = null;
    try {
      const freshThread = await deps.sdkThreads.get({ threadId: ctx.threadId });
      if (!freshThread || typeof freshThread !== "object") {
        preCheckSkipReason = "Thread not found during pre-cold-store check";
      } else {
        let freshProtection = protection;
        if (needsProtection && deps.protectionProvider) {
          freshProtection = await deps.protectionProvider([ctx.threadId], {
            checkAutomationTargets: config.protect.automationTargets,
            checkOrchestratorRescue: config.protect.orchestratorRescue,
          });
          if (freshProtection.unavailable.length > 0) {
            preCheckSkipReason = `Protection data unavailable: ${freshProtection.unavailable.join("; ")}`;
          }
        }
        if (!preCheckSkipReason) {
          const freshThresholdDays = resolveNodeThresholdDays(freshThread, modConfig, 3);
          const freshCheck = evaluateArchivedNodeEligibility(
            toArchivedVetoInput(freshThread, freshProtection),
            config.protect,
            freshThresholdDays,
            nowMs,
            { action: "cold-store" },
          );
          if (!freshCheck.eligible) {
            preCheckSkipReason = freshCheck.reason ?? "Pre-cold-store re-verification failed";
          }
        }
      }
    } catch (err) {
      preCheckSkipReason = `Pre-cold-store re-verification failed: ${String(err)}`;
    }

    if (preCheckSkipReason) {
      countSkip(result, preCheckSkipReason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "skip",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "skipped",
        reason: `Pre-cold-store re-verification failed: ${preCheckSkipReason}`,
      });
      return "retained";
    }

    // Apply step 3 (§6.8 / §8): launch async CLI `bb storage cold-store --thread <id> --yes`.
    cliAttempts++;
    const bin = process.env.BB_CLI || "bb";
    const cliRes = await cliRunner(
      bin,
      ["storage", "cold-store", "--thread", ctx.threadId, "--yes"],
      { timeout: COLD_STORE_CLI_TIMEOUT_MS },
    );

    if (cliRes.timedOut) {
      stoppedEarly = true;
      const reason = `cold-store CLI timed out after ${COLD_STORE_CLI_TIMEOUT_MS}ms for ${ctx.threadId}`;
      result.status = "error";
      result.error = reason;
      countSkip(result, reason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "cold-store",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "failed",
        reason,
      });
      return "stop";
    }

    if (cliRes.exitCode !== 0) {
      const detail = (cliRes.stderr || cliRes.stdout).trim();
      const reason = `cold-store CLI exited with code ${cliRes.exitCode}${detail ? `: ${detail}` : ""}`;
      countSkip(result, reason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "cold-store",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "failed",
        reason,
      });
      return "retained";
    }

    if (!isValidColdStoreStdout(cliRes.stdout, ctx.threadId)) {
      const reason = `cold-store CLI returned invalid response for ${ctx.threadId}`;
      countSkip(result, reason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "cold-store",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "failed",
        reason,
      });
      return "retained";
    }

    result.itemsActioned++;
    deps.journal.record({
      timestamp: new Date(nowMs).toISOString(),
      module: "threads.coldStore",
      mode: "apply",
      action: "cold-store",
      targetId: ctx.threadId,
      targetType: "thread",
      status: "ok",
      reason: "Accepted for cold storage (state: moving)",
    });
    return "removed";
  });

  // Phase 2 (§6.8): optional deletion of expired cold `.jsonl.zst` files.
  if (stoppedEarly || modConfig.coldDeleteAfterDays === null || modConfig.coldDeleteAfterDays === undefined) {
    return result;
  }

  // Step 1: read ALL pages of coldThreads before deleting anything.
  const allColdRows: StorageRetentionColdThreadRow[] = [];
  let cursor: { storedAt: number; threadId: string } | null = null;
  while (true) {
    let page: StorageRetentionColdThreadsPage;
    try {
      const rawPage = await deps.pluginsApi.callRpc({
        pluginId: STORAGE_RETENTION_PLUGIN_ID,
        method: "coldThreads",
        input: {
          projectId: null,
          search: null,
          limit: COLD_THREADS_PAGE_LIMIT,
          after: cursor,
        },
        outputSchema: storageRetentionColdThreadsOutputSchema,
      });
      page = storageRetentionColdThreadsOutputSchema.parse(rawPage);
    } catch (err) {
      result.status = "error";
      result.error = `Failed to list coldThreads page: ${String(err)}`;
      return result;
    }

    if (page.hasMore && page.threads.length === 0) {
      result.status = "error";
      result.error = "coldThreads returned an empty page with hasMore: true";
      return result;
    }

    allColdRows.push(...page.threads);
    if (!page.hasMore) break;

    const last = page.threads[page.threads.length - 1];
    if (typeof last.storedAt !== "number" || !Number.isFinite(last.storedAt)) {
      result.status = "error";
      result.error = `coldThreads pagination cursor missing numeric storedAt for ${last.threadId}`;
      return result;
    }
    cursor = { storedAt: last.storedAt, threadId: last.threadId };
    await yieldEventLoop();
  }

  // Step 2: filter `state === "stored"` and age >= coldDeleteAfterDays.
  const coldDeleteThresholdMs = modConfig.coldDeleteAfterDays * DAY_MS;
  const oldStoredRows: StorageRetentionColdThreadRow[] = [];
  for (const row of allColdRows) {
    if (row.state !== "stored") {
      countSkip(result, "Cold thread is still moving");
      continue;
    }
    if (typeof row.storedAt !== "number" || !Number.isFinite(row.storedAt)) {
      countSkip(result, "Cold thread has invalid storedAt");
      continue;
    }
    if (nowMs - row.storedAt < coldDeleteThresholdMs) {
      countSkip(result, `Cold file too recent (< ${modConfig.coldDeleteAfterDays}d)`);
      continue;
    }
    oldStoredRows.push(row);
  }

  if (oldStoredRows.length === 0) {
    return result;
  }

  // Step 3: full deletion VETO (no orchestratorRescue grace period).
  let coldProtection = emptyProtectionSnapshot();
  if (needsProtection) {
    if (!deps.protectionProvider) {
      result.status = "error";
      result.error = "Runtime protection data provider unavailable for cold file deletion";
      return result;
    }
    try {
      coldProtection = await deps.protectionProvider(
        oldStoredRows.map((row) => row.threadId),
        {
          checkAutomationTargets: config.protect.automationTargets,
          checkOrchestratorRescue: config.protect.orchestratorRescue,
        },
      );
    } catch (err) {
      result.status = "error";
      result.error = `Runtime protection data unavailable for cold file deletion: ${String(err)}`;
      return result;
    }
    if (coldProtection.unavailable.length > 0) {
      result.status = "error";
      result.error = `Runtime protection data unavailable for cold file deletion: ${coldProtection.unavailable.join("; ")}`;
      return result;
    }
  }

  const eligibleColdRows: StorageRetentionColdThreadRow[] = [];
  for (const row of oldStoredRows) {
    const veto = evaluateColdFileDeletionVeto(row, coldProtection, config.protect, nowMs);
    if (!veto.allowed) {
      countSkip(result, veto.vetoReason ?? "Cold file vetoed");
      continue;
    }
    eligibleColdRows.push(row);
  }

  // Step 4: sort oldest first (`storedAt` ascending, then `threadId` ascending).
  eligibleColdRows.sort((a, b) => {
    const diff = (a.storedAt as number) - (b.storedAt as number);
    if (diff !== 0) return diff;
    return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
  });

  // Step 5: delete up to maxPerRun (separate counter from Phase 1).
  let coldDeleteAttempts = 0;
  for (const row of eligibleColdRows) {
    if (coldDeleteAttempts >= maxPerRun) {
      countSkip(result, `maxPerRun cap reached (${maxPerRun})`);
      continue;
    }

    if (mode === "report") {
      coldDeleteAttempts++;
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "report",
        action: "cold-delete",
        targetId: row.threadId,
        targetType: "thread",
        status: "ok",
        reason: `Eligible expired cold file (stored > ${modConfig.coldDeleteAfterDays}d)`,
      });
      continue;
    }

    await yieldEventLoop();

    // Re-check VETO immediately before deleteColdThread (§5.10 / §6.8).
    let preDeleteSkipReason: string | null = null;
    try {
      let freshColdProt = coldProtection;
      if (needsProtection && deps.protectionProvider) {
        freshColdProt = await deps.protectionProvider([row.threadId], {
          checkAutomationTargets: config.protect.automationTargets,
          checkOrchestratorRescue: config.protect.orchestratorRescue,
        });
        if (freshColdProt.unavailable.length > 0) {
          preDeleteSkipReason = `Protection data unavailable: ${freshColdProt.unavailable.join("; ")}`;
        }
      }
      if (!preDeleteSkipReason) {
        const freshVeto = evaluateColdFileDeletionVeto(row, freshColdProt, config.protect, nowMs);
        if (!freshVeto.allowed) {
          preDeleteSkipReason = freshVeto.vetoReason ?? "Pre-cold-delete VETO failed";
        }
      }
    } catch (err) {
      preDeleteSkipReason = `Pre-cold-delete re-verification failed: ${String(err)}`;
    }

    if (preDeleteSkipReason) {
      countSkip(result, preDeleteSkipReason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "skip",
        targetId: row.threadId,
        targetType: "thread",
        status: "skipped",
        reason: `Pre-cold-delete re-verification failed: ${preDeleteSkipReason}`,
      });
      continue;
    }

    coldDeleteAttempts++;
    try {
      await deps.pluginsApi.callRpc({
        pluginId: STORAGE_RETENTION_PLUGIN_ID,
        method: "deleteColdThread",
        input: { threadId: row.threadId },
        outputSchema: storageRetentionDeleteColdThreadOutputSchema,
      });
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "cold-delete",
        targetId: row.threadId,
        targetType: "thread",
        status: "ok",
        reason: `Deleted expired cold file (stored > ${modConfig.coldDeleteAfterDays}d)`,
      });
    } catch (err) {
      const reason = `deleteColdThread failed: ${String(err)}`;
      countSkip(result, reason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.coldStore",
        mode: "apply",
        action: "cold-delete",
        targetId: row.threadId,
        targetType: "thread",
        status: "failed",
        reason,
      });
    }
  }

  return result;
}

import type {
  HousekeepingConfig,
  ModuleExecutionResult,
  VetoCheckInput,
  BackupCheckResult,
} from "../types.js";
import { evaluateArchivedNodeEligibility } from "../veto.js";
import { performBackupCheck } from "../backup-check.js";
import type { JournalStore } from "../db.js";
import { emptyProtectionSnapshot, type ThreadProtectionProvider, type ThreadProtectionSnapshot } from "../protection.js";
import { threadIdOf, yieldEventLoop } from "../thread-utils.js";
import {
  BLOCKED_BY_RETAINED_DEPENDENT,
  DEPENDENCY_CYCLE_REASON,
  buildThreadGraph,
  listAllNonDeletedThreads,
  traverseArchivedGraphBottomUp,
} from "../thread-graph.js";
import type { SdkThreadEventsLike } from "../thread-events.js";

export interface SdkThreadsApi {
  list(args?: {
    archived?: boolean;
    includeHidden?: boolean;
    limit?: number;
    offset?: number;
    threadIds?: string[];
    parentThreadId?: string;
  }): Promise<Array<Record<string, unknown>>>;
  get(args: { threadId: string }): Promise<Record<string, unknown>>;
  delete(args: { threadId: string; childThreadsConfirmed?: boolean }): Promise<unknown>;
  experimental_listDescendants?(args: {
    threadIds: string[];
    includeArchived?: boolean;
    includeHidden?: boolean;
  }): Promise<unknown>;
  events?: SdkThreadEventsLike;
}

export interface DeleteArchivedDeps {
  sdkThreads: SdkThreadsApi;
  journal: JournalStore;
  nowMs?: () => number;
  dataDir?: string;
  protectionProvider?: ThreadProtectionProvider;
  mockBackupCheck?: () => BackupCheckResult | Promise<BackupCheckResult>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

export const SUPERSEDED_BY_COLD_STORE = "Superseded by threads.coldStore";

export function toArchivedVetoInput(
  thread: Record<string, unknown>,
  protection: ThreadProtectionSnapshot,
): VetoCheckInput {
  const threadId = threadIdOf(thread);
  return {
    threadId,
    projectId: (thread.projectId as string | null | undefined) ?? null,
    status: (thread.status as string | null | undefined) ?? null,
    visibility: (thread.visibility as string | null | undefined) ?? null,
    lifecycleOwnerThreadId: (thread.lifecycleOwnerThreadId as string | null | undefined) ?? null,
    pinnedAt: (thread.pinnedAt as string | number | null | undefined) ?? null,
    pinned: thread.pinnedAt != null || Boolean(thread.pinned),
    archivedAt: (thread.archivedAt as string | number | null | undefined) ?? null,
    deletedAt: (thread.deletedAt as string | number | null | undefined) ?? null,
    updatedAt: (thread.updatedAt as string | number | null | undefined) ?? null,
    parentThreadId: (thread.parentThreadId as string | null | undefined) ?? null,
    eventCount: 0,
    originPluginId: (thread.originPluginId as string | null | undefined) ?? null,
    isAutomationTarget: protection.automationTargets.has(threadId),
    isDutyThread: protection.dutyThreads.has(threadId),
    hasOrchestratorRescue: protection.orchestratorRescues.has(threadId),
    orchestratorRescueRecordedAt: protection.orchestratorRescueRecordedAt?.get(threadId) ?? null,
  };
}

export function resolveNodeThresholdDays(
  node: Record<string, unknown>,
  modConfig: { afterDays: number; hiddenAfterDays?: number; perProject: Record<string, number> },
  defaultAfterDays: number,
): number {
  if (node.visibility === "hidden" && modConfig.hiddenAfterDays !== undefined) {
    return modConfig.hiddenAfterDays;
  }
  const projectId = typeof node.projectId === "string" ? node.projectId : null;
  if (projectId && modConfig.perProject && modConfig.perProject[projectId] !== undefined) {
    return modConfig.perProject[projectId];
  }
  return modConfig.afterDays || defaultAfterDays;
}

function countSkip(result: ModuleExecutionResult, reason: string): void {
  result.skippedReasons![reason] = (result.skippedReasons![reason] ?? 0) + 1;
}

function journalSkip(journal: JournalStore, nowMs: number, targetId: string, reason: string): void {
  journal.record({
    timestamp: new Date(nowMs).toISOString(),
    module: "threads.deleteArchived",
    mode: "apply",
    action: "skip",
    targetId,
    targetType: "thread",
    status: "skipped",
    reason,
  });
}

export async function runThreadsDeleteArchived(
  config: HousekeepingConfig,
  deps: DeleteArchivedDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["threads.deleteArchived"];
  const mode = modeOverride ?? modConfig.mode;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();

  const result: ModuleExecutionResult = {
    module: "threads.deleteArchived",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    skippedReasons: {},
  };

  // §6.1: yield to threads.coldStore whenever coldStore is enabled in apply mode.
  const coldStoreConfig = config.modules["threads.coldStore"];
  if (coldStoreConfig?.enabled && coldStoreConfig.mode === "apply") {
    result.status = "skipped";
    result.error = SUPERSEDED_BY_COLD_STORE;
    countSkip(result, SUPERSEDED_BY_COLD_STORE);
    return result;
  }

  if (mode === "apply") {
    const backupCheck = deps.mockBackupCheck
      ? await deps.mockBackupCheck()
      : await performBackupCheck(config.backupCheck, { dataDir: deps.dataDir });
    if (!backupCheck.ok) {
      result.status = "skipped";
      result.error = backupCheck.reasons.join("; ");
      countSkip(result, "Backup precondition failed");
      journalSkip(deps.journal, nowMs, "backup-precondition", result.error);
      return result;
    }
  }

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
  if (graph.archivedNodes.size === 0) return result;

  let protection = emptyProtectionSnapshot();
  const needsProtection = config.protect.automationTargets || config.protect.orchestratorRescue;
  if (needsProtection) {
    if (!deps.protectionProvider) {
      result.status = "skipped";
      result.error = "Runtime protection data provider is unavailable; refusing pass";
      countSkip(result, result.error);
      return result;
    }
    try {
      protection = await deps.protectionProvider(Array.from(graph.archivedNodes.keys()), {
        checkAutomationTargets: config.protect.automationTargets,
        checkOrchestratorRescue: config.protect.orchestratorRescue,
      });
    } catch (err) {
      result.status = "skipped";
      result.error = `Runtime protection data unavailable: ${String(err)}`;
      countSkip(result, result.error);
      return result;
    }
    if (protection.unavailable.length > 0) {
      result.status = "skipped";
      result.error = `Runtime protection data unavailable: ${protection.unavailable.join("; ")}`;
      countSkip(result, result.error);
      return result;
    }
  }

  const maxPerRun = modConfig.maxPerRun || 50;
  let deleteAttempts = 0;

  await traverseArchivedGraphBottomUp(graph, async (ctx) => {
    await yieldEventLoop();

    // Priority order (§6.1 item 6): cycle -> VETO -> not archived / too recent ->
    // retained dependent -> maxPerRun.
    if (ctx.inCycle) {
      countSkip(result, DEPENDENCY_CYCLE_REASON);
      return "retained";
    }

    if (ctx.excludedNonRoot) {
      countSkip(result, "Excluded non-root archived thread");
      return "retained";
    }

    const thresholdDays = resolveNodeThresholdDays(ctx.thread, modConfig, 14);
    const ownCheck = evaluateArchivedNodeEligibility(
      toArchivedVetoInput(ctx.thread, protection),
      config.protect,
      thresholdDays,
      nowMs,
      { action: "delete" },
    );
    if (!ownCheck.eligible) {
      countSkip(result, ownCheck.reason ?? "Vetoed");
      return "retained";
    }

    if (ctx.hasRetainedDependent) {
      countSkip(result, BLOCKED_BY_RETAINED_DEPENDENT);
      return "retained";
    }

    if (deleteAttempts >= maxPerRun) {
      countSkip(result, `maxPerRun cap reached (${maxPerRun})`);
      return "retained";
    }

    if (mode === "report") {
      deleteAttempts++;
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.deleteArchived",
        mode: "report",
        action: "report",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "ok",
        reason: `Eligible archived thread (archived > ${thresholdDays}d)`,
      });
      return "removed";
    }

    // §5.10 / §6.1: re-read the full non-deleted thread list, rebuild the graph,
    // verify zero dependents across all 3 reference fields, and re-check VETO + threshold.
    let preCheckSkipReason: string | null = null;
    try {
      const freshThreads = await listAllNonDeletedThreads(deps.sdkThreads);
      const freshGraph = buildThreadGraph(freshThreads);
      const freshNode = freshGraph.archivedNodes.get(ctx.threadId);
      if (!freshNode) {
        preCheckSkipReason = freshGraph.liveNodes.has(ctx.threadId)
          ? "Thread is not archived (archivedAt is null)"
          : "Thread no longer exists";
      } else {
        const hasFreshDependent =
          (freshGraph.liveDependents.get(ctx.threadId)?.size ?? 0) > 0 ||
          (freshGraph.archivedDependents.get(ctx.threadId)?.size ?? 0) > 0;
        if (hasFreshDependent) {
          preCheckSkipReason = BLOCKED_BY_RETAINED_DEPENDENT;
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
            const freshThresholdDays = resolveNodeThresholdDays(freshNode, modConfig, 14);
            const freshCheck = evaluateArchivedNodeEligibility(
              toArchivedVetoInput(freshNode, freshProtection),
              config.protect,
              freshThresholdDays,
              nowMs,
              { action: "delete" },
            );
            if (!freshCheck.eligible) {
              preCheckSkipReason = freshCheck.reason ?? "Pre-delete re-verification failed";
            }
          }
        }
      }
    } catch (err) {
      preCheckSkipReason = `Pre-delete re-verification failed: ${String(err)}`;
    }

    if (preCheckSkipReason) {
      countSkip(result, preCheckSkipReason);
      journalSkip(
        deps.journal,
        nowMs,
        ctx.threadId,
        `Pre-delete re-verification failed: ${preCheckSkipReason}`,
      );
      return "retained";
    }

    deleteAttempts++;
    try {
      await deps.sdkThreads.delete({ threadId: ctx.threadId, childThreadsConfirmed: false });
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.deleteArchived",
        mode: "apply",
        action: "delete",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "ok",
        reason: "Deleted archived thread after re-verification",
      });
      return "removed";
    } catch (err) {
      const reason = `Delete failed: ${String(err)}`;
      countSkip(result, reason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.deleteArchived",
        mode: "apply",
        action: "delete",
        targetId: ctx.threadId,
        targetType: "thread",
        status: "failed",
        reason,
      });
      return "retained";
    }
  });

  return result;
}

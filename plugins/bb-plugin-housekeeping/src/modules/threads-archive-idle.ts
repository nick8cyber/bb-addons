import type { HousekeepingConfig, ModuleExecutionResult, VetoCheckInput } from "../types.js";
import { evaluateThreadVeto } from "../veto.js";
import type { JournalStore } from "../db.js";
import { emptyProtectionSnapshot, type ThreadProtectionProvider } from "../protection.js";
import { listAllThreads, threadIdOf } from "../thread-utils.js";

export interface ArchiveIdleDeps {
  sdkThreads: {
    list(args?: {
      archived?: boolean;
      includeHidden?: boolean;
      limit?: number;
      offset?: number;
      threadIds?: string[];
      parentThreadId?: string;
    }): Promise<Array<Record<string, unknown>>>;
    archive(args: { threadId: string }): Promise<unknown>;
    get?(args: { threadId: string }): Promise<Record<string, unknown>>;
    experimental_listDescendants?(args: {
      threadIds: string[];
      includeArchived?: boolean;
      includeHidden?: boolean;
    }): Promise<unknown>;
  };
  journal: JournalStore;
  nowMs?: () => number;
  protectionProvider?: ThreadProtectionProvider;
  checkWorktreeClean?: (threadId: string, thread: Record<string, unknown>) => Promise<boolean>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

export async function runThreadsArchiveIdle(
  config: HousekeepingConfig,
  deps: ArchiveIdleDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["threads.archiveIdle"];
  const mode = modeOverride ?? modConfig.mode ?? "report";
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const rootThresholdDays = modConfig.afterDays || 30;
  const rootThresholdMs = rootThresholdDays * 24 * 60 * 60 * 1000;

  const subagentsCfg = modConfig.archiveHiddenSubagents;
  const subagentsEnabled = Boolean(subagentsCfg?.enabled);
  const subagentThresholdDays = subagentsCfg?.afterDays || 2;
  const subagentThresholdMs = subagentThresholdDays * 24 * 60 * 60 * 1000;
  const subagentOrigins = new Set(
    subagentsCfg?.origins ?? ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
  );

  const result: ModuleExecutionResult = {
    module: "threads.archiveIdle",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    skippedReasons: {},
  };

  const recordSkipReason = (reason: string) => {
    result.skippedReasons![reason] = (result.skippedReasons![reason] ?? 0) + 1;
  };

  let activeThreads: Array<Record<string, unknown>>;
  try {
    activeThreads = await listAllThreads(deps.sdkThreads, { archived: false, includeHidden: true });
  } catch (err) {
    const reason = `Failed to list active threads: ${String(err)}`;
    deps.log?.error(`[housekeeping] ${reason}`);
    result.status = "error";
    result.error = reason;
    return result;
  }

  // Identify candidates:
  // 1. Root candidates (!parentThreadId)
  // 2. Hidden subagents if enabled (visibility === 'hidden', status === 'idle' | 'error', origin !== 'orchestrator')
  const candidates: Array<{ thread: Record<string, unknown>; kind: "root" | "subagent"; thresholdMs: number; thresholdDays: number }> = [];

  for (const t of activeThreads) {
    const threadId = threadIdOf(t);
    if (!threadId) continue;

    const isHidden = t.visibility === "hidden";
    const origin = typeof t.originPluginId === "string" ? t.originPluginId : "";
    const isSubagent =
      subagentsEnabled &&
      isHidden &&
      (t.status === "idle" || t.status === "error") &&
      origin !== "orchestrator" &&
      (subagentOrigins.size === 0 || subagentOrigins.has(origin));

    if (!t.parentThreadId) {
      candidates.push({
        thread: t,
        kind: "root",
        thresholdMs: rootThresholdMs,
        thresholdDays: rootThresholdDays,
      });
    } else if (isSubagent) {
      candidates.push({
        thread: t,
        kind: "subagent",
        thresholdMs: subagentThresholdMs,
        thresholdDays: subagentThresholdDays,
      });
    }
  }

  let protection = emptyProtectionSnapshot();
  const needsProtection = config.protect.automationTargets || config.protect.orchestratorRescue;
  if (needsProtection) {
    if (!deps.protectionProvider) {
      result.status = "skipped";
      result.error = "Runtime protection data provider is unavailable; refusing archive pass";
      recordSkipReason(result.error);
      return result;
    }
    try {
      protection = await deps.protectionProvider(
        candidates.map((c) => threadIdOf(c.thread)).filter(Boolean),
      );
    } catch (err) {
      result.status = "skipped";
      result.error = `Runtime protection data unavailable: ${String(err)}`;
      recordSkipReason(result.error);
      return result;
    }
    if (protection.unavailable.length > 0) {
      result.status = "skipped";
      result.error = `Runtime protection data unavailable: ${protection.unavailable.join("; ")}`;
      recordSkipReason(result.error);
      return result;
    }
  }

  for (const t of activeThreads) {
    result.itemsExamined++;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const threadId = threadIdOf(t);
    if (!threadId) continue;

    const isHidden = t.visibility === "hidden";
    const origin = typeof t.originPluginId === "string" ? t.originPluginId : "";
    const isSubagent =
      subagentsEnabled &&
      isHidden &&
      (t.status === "idle" || t.status === "error") &&
      origin !== "orchestrator" &&
      (subagentOrigins.size === 0 || subagentOrigins.has(origin));

    if (t.parentThreadId && !isSubagent) {
      recordSkipReason("Has parent thread (owned by orchestrator or hide-dispatched)");
      continue;
    }

    const thresholdDays = isSubagent ? subagentThresholdDays : rootThresholdDays;
    const thresholdMs = isSubagent ? subagentThresholdMs : rootThresholdMs;

    const vetoInput: VetoCheckInput = {
      threadId,
      projectId: (t.projectId as string | null | undefined) ?? null,
      status: (t.status as string | null | undefined) ?? null,
      visibility: (t.visibility as string | null | undefined) ?? null,
      pinned: Boolean(t.pinned),
      archivedAt: null,
      parentThreadId: (t.parentThreadId as string | null | undefined) ?? null,
      eventCount: typeof t.eventCount === "number" ? t.eventCount : 0,
      originPluginId: (t.originPluginId as string | null | undefined) ?? null,
      isAutomationTarget: protection.automationTargets.has(threadId),
      isDutyThread: protection.dutyThreads.has(threadId),
      hasOrchestratorRescue: protection.orchestratorRescues.has(threadId),
    };

    const veto = evaluateThreadVeto(vetoInput, config.protect);
    if (!veto.allowed) {
      recordSkipReason(veto.vetoReason ?? "Vetoed");
      continue;
    }

    // Check idle duration
    const updatedAt = t.updatedAt ?? t.lastActivityAt ?? t.createdAt;
    const updatedMs = typeof updatedAt === "number" ? updatedAt : updatedAt ? new Date(String(updatedAt)).getTime() : 0;
    if (!updatedMs || nowMs - updatedMs < thresholdMs) {
      recordSkipReason(`Activity too recent (< ${thresholdDays}d)`);
      continue;
    }

    // Worktree cleanliness check before archive (never destroy a dirty worktree)
    if (deps.checkWorktreeClean) {
      try {
        const isClean = await deps.checkWorktreeClean(threadId, t);
        if (!isClean) {
          recordSkipReason(`Worktree has uncommitted changes: ${threadId}`);
          continue;
        }
      } catch (err) {
        recordSkipReason(`Worktree cleanliness check failed: ${String(err)}`);
        continue;
      }
    }

    const reasonDesc = isSubagent
      ? `Eligible hidden subagent idle > ${thresholdDays}d (origin: ${origin})`
      : `Eligible root thread idle > ${thresholdDays}d`;

    if (mode === "report") {
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.archiveIdle",
        mode: "report",
        action: "report",
        targetId: threadId,
        targetType: "thread",
        status: "ok",
        reason: reasonDesc,
      });
    } else {
      try {
        // Pre-archive re-verification (status, pinned, archivedAt, eventCount, updatedAt)
        if (deps.sdkThreads.get) {
          const fresh = await deps.sdkThreads.get({ threadId });
          const freshInput: VetoCheckInput = {
            ...vetoInput,
            status: (fresh.status as string | null | undefined) ?? null,
            pinned: Boolean(fresh.pinned),
            archivedAt: (fresh.archivedAt as string | number | null | undefined) ?? null,
            eventCount: typeof fresh.eventCount === "number" ? fresh.eventCount : vetoInput.eventCount,
            updatedAt: (fresh.updatedAt as string | number | null | undefined) ?? null,
          };
          const freshVeto = evaluateThreadVeto(freshInput, config.protect);
          if (!freshVeto.allowed) {
            recordSkipReason(`Pre-archive re-verification failed: ${freshVeto.vetoReason ?? "vetoed"}`);
            continue;
          }

          // Re-check idle duration on fresh metadata
          const freshUpdated = fresh.updatedAt ?? fresh.lastActivityAt ?? fresh.createdAt;
          const freshUpdatedMs =
            typeof freshUpdated === "number"
              ? freshUpdated
              : freshUpdated
                ? new Date(String(freshUpdated)).getTime()
                : 0;
          if (freshUpdatedMs && nowMs - freshUpdatedMs < thresholdMs) {
            recordSkipReason(`Activity too recent on re-check (< ${thresholdDays}d)`);
            continue;
          }
        }

        // Re-check worktree cleanliness immediately before archive
        if (deps.checkWorktreeClean) {
          const isClean = await deps.checkWorktreeClean(threadId, t);
          if (!isClean) {
            recordSkipReason(`Worktree is dirty during pre-archive check: ${threadId}`);
            continue;
          }
        }

        await deps.sdkThreads.archive({ threadId });
        result.itemsActioned++;
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "threads.archiveIdle",
          mode: "apply",
          action: "archive",
          targetId: threadId,
          targetType: "thread",
          status: "ok",
          reason: isSubagent
            ? `Archived idle hidden subagent (${origin}, idle > ${thresholdDays}d)`
            : `Archived root thread idle > ${thresholdDays}d`,
        });
      } catch (err) {
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "threads.archiveIdle",
          mode: "apply",
          action: "archive",
          targetId: threadId,
          targetType: "thread",
          status: "failed",
          reason: String(err),
        });
      }
    }
  }

  return result;
}

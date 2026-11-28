import type { HousekeepingConfig, ModuleExecutionResult, VetoCheckInput } from "../types.js";
import { evaluateThreadVeto } from "../veto.js";
import type { JournalStore } from "../db.js";
import { emptyProtectionSnapshot, type ThreadProtectionProvider } from "../protection.js";

export interface ArchiveIdleDeps {
  sdkThreads: {
    list(args?: { archived?: boolean; limit?: number }): Promise<Array<Record<string, unknown>>>;
    archive(args: { threadId: string }): Promise<unknown>;
    get?(args: { threadId: string }): Promise<Record<string, unknown>>;
  };
  journal: JournalStore;
  nowMs?: () => number;
  protectionProvider?: ThreadProtectionProvider;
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
  const thresholdDays = modConfig.afterDays || 30;
  const thresholdMs = thresholdDays * 24 * 60 * 60 * 1000;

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
    activeThreads = await deps.sdkThreads.list({ archived: false, limit: 500 });
  } catch (err) {
    const reason = `Failed to list active threads: ${String(err)}`;
    deps.log?.error(`[housekeeping] ${reason}`);
    result.status = "error";
    result.error = reason;
    return result;
  }

  const rootCandidates = activeThreads.filter((t) => !t.parentThreadId);
  let protection = emptyProtectionSnapshot();
  if (config.protect.automationTargets || config.protect.orchestratorRescue) {
    if (!deps.protectionProvider) {
      result.status = "skipped";
      result.error = "Runtime protection data provider is unavailable; refusing archive pass";
      recordSkipReason(result.error);
      return result;
    }
    try {
      protection = await deps.protectionProvider(
        rootCandidates.map((t) => String(t.id ?? t.threadId ?? "")).filter(Boolean),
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

    // §6.2: root threads only! Threads with a parent are skipped.
    if (t.parentThreadId) {
      recordSkipReason("Has parent thread (owned by orchestrator or hide-dispatched)");
      continue;
    }

    const threadId = String(t.id ?? t.threadId);
    const vetoInput: VetoCheckInput = {
      threadId,
      projectId: t.projectId as string | undefined,
      status: t.status as string,
      pinned: Boolean(t.pinned),
      archivedAt: null,
      parentThreadId: null,
      eventCount: typeof t.eventCount === "number" ? t.eventCount : 0,
      originPluginId: t.originPluginId as string | undefined,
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
        reason: `Eligible for idle archive (idle > ${thresholdDays}d)`,
      });
    } else {
      try {
        if (deps.sdkThreads.get) {
          const fresh = await deps.sdkThreads.get({ threadId });
          const freshInput: VetoCheckInput = {
            ...vetoInput,
            status: fresh.status as string,
            pinned: Boolean(fresh.pinned),
            archivedAt: (fresh.archivedAt as string | number | null | undefined) ?? null,
          };
          const freshVeto = evaluateThreadVeto(freshInput, config.protect);
          if (!freshVeto.allowed) {
            recordSkipReason(`Pre-archive re-verification failed: ${freshVeto.vetoReason ?? "vetoed"}`);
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
          reason: `Archived root thread idle > ${thresholdDays}d`,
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

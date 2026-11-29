import type { ProtectConfig, VetoCheckInput, VetoEvaluation, TreeEvaluation } from "./types.js";

const GIANT_THREAD_EVENT_THRESHOLD = 25000;
const NON_QUIESCENT_STATUSES = new Set([
  "active",
  "running",
  "working",
  "starting",
  "stopping",
  "pending",
]);

export function evaluateThreadVeto(thread: VetoCheckInput, protect: ProtectConfig): VetoEvaluation {
  // 1. Active or running thread
  if (thread.status && NON_QUIESCENT_STATUSES.has(thread.status)) {
    return {
      allowed: false,
      vetoReason: `Thread is currently active or running (status: ${thread.status})`,
      matchedRule: "active_or_running",
    };
  }

  // 2. Pinned thread
  if (thread.pinnedAt != null || thread.pinned) {
    return {
      allowed: false,
      vetoReason: "Thread is pinned",
      matchedRule: "pinned",
    };
  }

  // 3. protect.threads
  if (protect.threads.includes(thread.threadId)) {
    return {
      allowed: false,
      vetoReason: "Thread is listed in protect.threads",
      matchedRule: "protect.threads",
    };
  }

  // 4. protect.projects
  if (thread.projectId && protect.projects.includes(thread.projectId)) {
    return {
      allowed: false,
      vetoReason: `Project ${thread.projectId} is listed in protect.projects`,
      matchedRule: "protect.projects",
    };
  }

  // 5. Automation target
  if (protect.automationTargets && thread.isAutomationTarget) {
    return {
      allowed: false,
      vetoReason: "Thread is referenced as an automation target",
      matchedRule: "protect.automationTargets",
    };
  }

  // 6. Duty thread
  if (thread.isDutyThread) {
    return {
      allowed: false,
      vetoReason: "Thread is a registered duty/operational thread",
      matchedRule: "duty_thread",
    };
  }

  // 7. Orchestrator rescue
  if (protect.orchestratorRescue && thread.hasOrchestratorRescue) {
    return {
      allowed: false,
      vetoReason: "Thread has undelivered orchestrator rescue work",
      matchedRule: "protect.orchestratorRescue",
    };
  }

  // 8. Live giant thread invariant (Section 12.5)
  if (!thread.archivedAt && (thread.eventCount ?? 0) >= GIANT_THREAD_EVENT_THRESHOLD) {
    return {
      allowed: false,
      vetoReason: `Live giant thread with ${thread.eventCount} events cannot be automatically touched`,
      matchedRule: "giant_thread_protection",
    };
  }

  return { allowed: true };
}

export function evaluateTreeForDeletion(
  rootThread: VetoCheckInput,
  descendants: VetoCheckInput[],
  protect: ProtectConfig,
  thresholdDays: number,
  nowMs: number = Date.now(),
  hiddenAfterDays?: number,
): TreeEvaluation {
  const allNodes = [rootThread, ...descendants];
  const allIds = allNodes.map((n) => n.threadId);
  const vetoReasons: Array<{ threadId: string; reason: string }> = [];

  let oldestArchivedAt: number | undefined;
  let newestArchivedAt: number | undefined;

  for (const node of allNodes) {
    // 1. Check thread-level vetoes
    const veto = evaluateThreadVeto(node, protect);
    if (!veto.allowed) {
      vetoReasons.push({ threadId: node.threadId, reason: veto.vetoReason ?? "Vetoed" });
    }

    // 2. Must be archived
    if (!node.archivedAt) {
      vetoReasons.push({
        threadId: node.threadId,
        reason: "Thread is not archived (archivedAt is null)",
      });
      continue;
    }

    const archivedMs =
      typeof node.archivedAt === "number" ? node.archivedAt : new Date(node.archivedAt).getTime();

    if (isNaN(archivedMs)) {
      vetoReasons.push({
        threadId: node.threadId,
        reason: `Invalid archivedAt timestamp: ${node.archivedAt}`,
      });
      continue;
    }

    if (oldestArchivedAt === undefined || archivedMs < oldestArchivedAt) {
      oldestArchivedAt = archivedMs;
    }
    if (newestArchivedAt === undefined || archivedMs > newestArchivedAt) {
      newestArchivedAt = archivedMs;
    }

    // 3. Must be older than thresholdDays (or hiddenAfterDays for hidden threads)
    const effectiveDays =
      node.visibility === "hidden" && hiddenAfterDays !== undefined
        ? hiddenAfterDays
        : thresholdDays;
    const thresholdMs = effectiveDays * 24 * 60 * 60 * 1000;

    const ageMs = nowMs - archivedMs;
    if (ageMs < thresholdMs) {
      const remainingHours = Math.ceil((thresholdMs - ageMs) / (60 * 60 * 1000));
      vetoReasons.push({
        threadId: node.threadId,
        reason: `Archived too recently (${Math.floor(ageMs / (24 * 3600 * 1000))}d < ${effectiveDays}d threshold, ${remainingHours}h remaining)`,
      });
    }
  }

  return {
    rootThreadId: rootThread.threadId,
    threadIds: allIds,
    eligibleForDeletion: vetoReasons.length === 0,
    vetoReasons,
    oldestArchivedAt,
    newestArchivedAt,
    thresholdDays,
    hiddenThresholdDays: hiddenAfterDays,
  };
}

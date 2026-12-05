import type { HousekeepingConfig, ModuleExecutionResult, VetoCheckInput } from "../types.js";
import { evaluateThreadVeto } from "../veto.js";
import type { JournalStore } from "../db.js";
import { emptyProtectionSnapshot, type ThreadProtectionProvider, type ThreadProtectionSnapshot } from "../protection.js";
import type { ThreadEventReader } from "../thread-events.js";
import {
  listAllThreads,
  listThreadsByIds,
  parseDescendantsResponse,
  threadIdOf,
  yieldEventLoop,
  type SdkThreadsApiLike,
} from "../thread-utils.js";

export const VISIBLE_THREAD_PROTECTED =
  "Visible sidebar thread is protected (archiveRootThreads: false)";

export interface ArchiveIdleDeps {
  sdkThreads: SdkThreadsApiLike;
  journal: JournalStore;
  nowMs?: () => number;
  protectionProvider?: ThreadProtectionProvider;
  eventReader?: ThreadEventReader;
  checkWorktreeClean?: (threadId: string, thread: Record<string, unknown>) => Promise<boolean>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

function toVetoInput(
  thread: Record<string, unknown>,
  protection: ThreadProtectionSnapshot,
  eventCount?: number,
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
    eventCount: typeof eventCount === "number" ? eventCount : (typeof thread.eventCount === "number" ? thread.eventCount : 0),
    originPluginId: (thread.originPluginId as string | null | undefined) ?? null,
    isAutomationTarget: protection.automationTargets.has(threadId),
    isDutyThread: protection.dutyThreads.has(threadId),
    hasOrchestratorRescue: protection.orchestratorRescues.has(threadId),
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
  const rootThresholdDays = modConfig.idleDays || 30;
  const rootThresholdMs = rootThresholdDays * 24 * 60 * 60 * 1000;

  const subagentsCfg = modConfig.archiveHiddenSubagents;
  const subagentsEnabled = Boolean(subagentsCfg?.enabled);
  const subagentThresholdDays = subagentsCfg?.afterDays || 2;
  const subagentThresholdMs = subagentThresholdDays * 24 * 60 * 60 * 1000;
  const subagentOrigins = new Set(
    subagentsCfg?.origins ?? ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
  );
  // Owner invariant (§6.2): unless `archiveRootThreads` is explicitly `true`, the
  // module never selects or archives a live thread that is not `visibility: "hidden"`.
  const archiveRootThreads = modConfig.archiveRootThreads === true;

  const originOf = (t: Record<string, unknown>): string =>
    typeof t.originPluginId === "string" ? t.originPluginId : "";

  const isEligibleSubagent = (t: Record<string, unknown>): boolean => {
    const origin = originOf(t);
    return (
      subagentsEnabled &&
      t.visibility === "hidden" &&
      (t.status === "idle" || t.status === "error") &&
      origin !== "orchestrator" &&
      (subagentOrigins.size === 0 || subagentOrigins.has(origin))
    );
  };

  /** Single source of truth for candidate selection; used by the snapshot and the main pass. */
  const classify = (
    t: Record<string, unknown>,
  ): { kind: "root" | "subagent"; skipReason?: undefined } | { kind: null; skipReason: string } => {
    if (archiveRootThreads && !t.parentThreadId) return { kind: "root" };
    if (isEligibleSubagent(t)) return { kind: "subagent" };
    if (!archiveRootThreads && t.visibility !== "hidden") {
      return { kind: null, skipReason: VISIBLE_THREAD_PROTECTED };
    }
    if (!t.parentThreadId) {
      return { kind: null, skipReason: "Hidden root thread is not an eligible subagent" };
    }
    return { kind: null, skipReason: "Has parent thread (owned by orchestrator or hide-dispatched)" };
  };

  /** A live (not archived) visible thread inside a subtree blocks archiving it. */
  const isProtectedVisibleDescendant = (d: Record<string, unknown>): boolean =>
    !archiveRootThreads && !(d.archived || d.archivedAt) && d.visibility !== "hidden";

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

  // Fail-closed check: experimental_listDescendants is required to prove subtree completeness
  if (!deps.sdkThreads.experimental_listDescendants) {
    result.status = "skipped";
    result.error = "threads.experimental_listDescendants is unavailable; refusing archive pass";
    recordSkipReason(result.error);
    return result;
  }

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

  // Identify candidates (see classify): hidden subagents when archiveHiddenSubagents is
  // enabled, and root threads only when archiveRootThreads is explicitly true.
  const candidates: Array<{ thread: Record<string, unknown>; kind: "root" | "subagent" }> = [];

  for (const t of activeThreads) {
    const threadId = threadIdOf(t);
    if (!threadId) continue;
    const { kind } = classify(t);
    if (kind) candidates.push({ thread: t, kind });
  }

  const candidateRootIds = candidates.map((c) => threadIdOf(c.thread)).filter(Boolean);

  // Enumerate complete descendant subtrees for all candidate roots in chunks of <= 200
  const descendantsMap = new Map<string, string[]>();
  try {
    for (let start = 0; start < candidateRootIds.length; start += 200) {
      const chunk = candidateRootIds.slice(start, start + 200);
      const raw = await deps.sdkThreads.experimental_listDescendants({
        threadIds: chunk,
        includeArchived: true,
        includeHidden: true,
      });
      const parsed = parseDescendantsResponse(raw);
      for (const [id, descIds] of parsed) {
        descendantsMap.set(id, descIds);
      }
      await yieldEventLoop();
    }
  } catch (err) {
    const reason = `Failed to enumerate complete descendant trees: ${String(err)}`;
    result.status = "error";
    result.error = reason;
    recordSkipReason("Tree enumeration unavailable");
    return result;
  }

  // Collect all unique descendant IDs across all candidates
  const allDescendantIds: string[] = [];
  for (const descIds of descendantsMap.values()) {
    for (const id of descIds) {
      allDescendantIds.push(id);
    }
  }
  const uniqueDescendantIds = Array.from(new Set(allDescendantIds.filter(Boolean)));

  // Load all descendant threads
  let descendantThreadsMap: Map<string, Record<string, unknown>>;
  try {
    descendantThreadsMap = await listThreadsByIds(deps.sdkThreads, uniqueDescendantIds);
  } catch (err) {
    const reason = `Failed to load descendant threads: ${String(err)}`;
    result.status = "error";
    result.error = reason;
    recordSkipReason("Descendant thread loading failed");
    return result;
  }

  // Runtime protection check covering candidates AND all descendants
  let protection = emptyProtectionSnapshot();
  const needsProtection = config.protect.automationTargets || config.protect.orchestratorRescue;
  if (needsProtection) {
    if (!deps.protectionProvider) {
      result.status = "skipped";
      result.error = "Runtime protection data provider is unavailable; refusing archive pass";
      recordSkipReason(result.error);
      return result;
    }
    const allIdsForProtection = Array.from(new Set([...candidateRootIds, ...uniqueDescendantIds]));
    try {
      protection = await deps.protectionProvider(allIdsForProtection, {
        checkAutomationTargets: config.protect.automationTargets,
        checkOrchestratorRescue: config.protect.orchestratorRescue,
      });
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

  let eventCounts = new Map<string, number>();
  if (deps.eventReader) {
    const allIdsForEvents = Array.from(new Set([...candidateRootIds, ...uniqueDescendantIds]));
    try {
      eventCounts = await deps.eventReader.getEventCounts(allIdsForEvents);
    } catch (err) {
      result.status = "error";
      result.error = `Thread event count reader failed: ${String(err)}`;
      recordSkipReason("Event count query unavailable");
      return result;
    }
  }

  for (const t of activeThreads) {
    result.itemsExamined++;
    await yieldEventLoop();

    const threadId = threadIdOf(t);
    if (!threadId) continue;

    const classified = classify(t);
    if (!classified.kind) {
      recordSkipReason(classified.skipReason);
      continue;
    }
    const isSubagent = classified.kind === "subagent";
    const origin = originOf(t);

    const thresholdDays = isSubagent ? subagentThresholdDays : rootThresholdDays;
    const thresholdMs = isSubagent ? subagentThresholdMs : rootThresholdMs;

    // 1. Candidate's own VETO
    const vetoInput: VetoCheckInput = toVetoInput(t, protection, eventCounts.get(threadId));
    const veto = evaluateThreadVeto(vetoInput, config.protect);
    if (!veto.allowed) {
      recordSkipReason(veto.vetoReason ?? "Vetoed");
      continue;
    }

    // 2. Candidate's own idle duration
    const updatedAt = t.updatedAt ?? t.lastActivityAt;
    const updatedMs = typeof updatedAt === "number" ? updatedAt : updatedAt ? new Date(String(updatedAt)).getTime() : 0;
    if (!updatedMs || isNaN(updatedMs)) {
      recordSkipReason("Cannot verify root freshness: updatedAt is empty or invalid");
      continue;
    }
    if (nowMs - updatedMs < thresholdMs) {
      recordSkipReason(`Activity too recent (< ${thresholdDays}d)`);
      continue;
    }

    // 3. Subtree completeness and descendants VETO/inactivity/freshness verification
    if (!descendantsMap.has(threadId)) {
      recordSkipReason(`Descendants response incomplete for ${threadId}`);
      continue;
    }
    const descIds = descendantsMap.get(threadId) ?? [];
    let subtreeBlocked = false;

    for (const dId of descIds) {
      const dThread = descendantThreadsMap.get(dId);
      if (!dThread) {
        recordSkipReason(`Descendant thread metadata missing: ${dId}`);
        subtreeBlocked = true;
        break;
      }

      // VETO check on descendant (pinned, automation target, duty thread, orchestrator rescue, in protect.threads/projects, giant thread)
      const dVetoInput = toVetoInput(dThread, protection, eventCounts.get(dId));
      const dVeto = evaluateThreadVeto(dVetoInput, config.protect);
      if (!dVeto.allowed) {
        recordSkipReason(`Descendant vetoed (${dId}): ${dVeto.vetoReason ?? "vetoed"}`);
        subtreeBlocked = true;
        break;
      }

      if (isProtectedVisibleDescendant(dThread)) {
        recordSkipReason(`Descendant is a visible sidebar thread (${dId}); ${VISIBLE_THREAD_PROTECTED}`);
        subtreeBlocked = true;
        break;
      }

      // Descendant activity and freshness check for live nodes
      const isArchived = Boolean(dThread.archived || dThread.archivedAt);
      if (!isArchived) {
        // Status must be quiescent / idle / error
        const dStatus = (dThread.status as string | null | undefined) ?? null;
        if (dStatus && dStatus !== "idle" && dStatus !== "error") {
          recordSkipReason(`Descendant is active (${dId}, status: ${dStatus})`);
          subtreeBlocked = true;
          break;
        }

        // Descendant activity must be older than threshold
        const dUpdatedAt = dThread.updatedAt ?? dThread.lastActivityAt;
        const dUpdatedMs = typeof dUpdatedAt === "number" ? dUpdatedAt : dUpdatedAt ? new Date(String(dUpdatedAt)).getTime() : 0;
        if (!dUpdatedMs || isNaN(dUpdatedMs)) {
          recordSkipReason(`Cannot verify descendant freshness (${dId}): updatedAt is empty or invalid`);
          subtreeBlocked = true;
          break;
        }
        const isDescSubagent = subagentsEnabled && dThread.visibility === "hidden";
        const dThresholdMs = isDescSubagent ? subagentThresholdMs : thresholdMs;
        const dThresholdDays = isDescSubagent ? subagentThresholdDays : thresholdDays;
        if (nowMs - dUpdatedMs < dThresholdMs) {
          recordSkipReason(`Descendant activity too recent (${dId}, < ${dThresholdDays}d)`);
          subtreeBlocked = true;
          break;
        }
      }
    }
    if (subtreeBlocked) continue;

    // 4. Worktree cleanliness check before archive (never destroy a dirty worktree)
    if (deps.checkWorktreeClean) {
      try {
        const isClean = await deps.checkWorktreeClean(threadId, t);
        if (!isClean) {
          recordSkipReason(`Worktree has uncommitted changes: ${threadId}`);
          continue;
        }
        let descWorktreeDirty = false;
        for (const dId of descIds) {
          const dThread = descendantThreadsMap.get(dId);
          if (dThread) {
            const isDescClean = await deps.checkWorktreeClean(dId, dThread);
            if (!isDescClean) {
              recordSkipReason(`Descendant worktree has uncommitted changes: ${dId}`);
              descWorktreeDirty = true;
              break;
            }
          }
        }
        if (descWorktreeDirty) continue;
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
        let preCheckPassed = true;

        // Fail-closed: threads.get is required for pre-archive re-verification
        if (!deps.sdkThreads.get) {
          recordSkipReason("threads.get is unavailable for pre-archive re-check");
          continue;
        }

        // Fresh descendant snapshot right before archive
        let freshDescIds: string[] = [];
        try {
          const freshRaw = await deps.sdkThreads.experimental_listDescendants!({
            threadIds: [threadId],
            includeArchived: true,
            includeHidden: true,
          });
          const freshMap = parseDescendantsResponse(freshRaw);
          if (!freshMap.has(threadId)) {
            recordSkipReason(`Pre-archive descendants response incomplete for ${threadId}`);
            continue;
          }
          freshDescIds = freshMap.get(threadId) ?? [];
        } catch (err) {
          recordSkipReason(`Pre-archive experimental_listDescendants failed: ${String(err)}`);
          continue;
        }

        // Pre-archive re-verification of runtime protection for tree
        let freshProtection = protection;
        if (needsProtection && deps.protectionProvider) {
          try {
            freshProtection = await deps.protectionProvider([threadId, ...freshDescIds], {
              checkAutomationTargets: config.protect.automationTargets,
              checkOrchestratorRescue: config.protect.orchestratorRescue,
            });
            if (freshProtection.unavailable.length > 0) {
              recordSkipReason(`Pre-archive protection data unavailable: ${freshProtection.unavailable.join("; ")}`);
              continue;
            }
          } catch (err) {
            recordSkipReason(`Pre-archive protection check failed: ${String(err)}`);
            continue;
          }
        }

        // Re-check root thread
        const freshRoot = await deps.sdkThreads.get({ threadId });
        let freshRootEvents = 0;
        if (deps.eventReader) {
          try {
            freshRootEvents = await deps.eventReader.getEventCount(threadId, { bypassCache: true });
          } catch (err) {
            recordSkipReason(`Pre-archive event count failed: ${String(err)}`);
            continue;
          }
        }
        const freshVetoInput: VetoCheckInput = {
          ...toVetoInput(freshRoot, freshProtection, freshRootEvents),
          threadId,
          status: (freshRoot.status as string | null | undefined) ?? null,
          pinnedAt: (freshRoot.pinnedAt as string | number | null | undefined) ?? null,
          pinned: freshRoot.pinnedAt != null || Boolean(freshRoot.pinned),
          archivedAt: (freshRoot.archivedAt as string | number | null | undefined) ?? null,
          eventCount: freshRootEvents,
          updatedAt: (freshRoot.updatedAt as string | number | null | undefined) ?? null,
        };
        if (!archiveRootThreads && freshRoot.visibility !== "hidden") {
          recordSkipReason(`Pre-archive re-check: ${VISIBLE_THREAD_PROTECTED}`);
          continue;
        }
        const freshRootVeto = evaluateThreadVeto(freshVetoInput, config.protect);
        if (!freshRootVeto.allowed) {
          recordSkipReason(`Pre-archive re-verification failed: ${freshRootVeto.vetoReason ?? "vetoed"}`);
          continue;
        }

        const freshUpdated = freshRoot.updatedAt ?? freshRoot.lastActivityAt;
        const freshUpdatedMs =
          typeof freshUpdated === "number"
            ? freshUpdated
            : freshUpdated
              ? new Date(String(freshUpdated)).getTime()
              : 0;
        if (!freshUpdatedMs || isNaN(freshUpdatedMs)) {
          recordSkipReason("Cannot verify root freshness: updatedAt is empty or invalid");
          continue;
        }
        if (nowMs - freshUpdatedMs < thresholdMs) {
          recordSkipReason(`Activity too recent on re-check (< ${thresholdDays}d)`);
          continue;
        }

        // Re-check all descendants
        for (const dId of freshDescIds) {
          const freshDesc = await deps.sdkThreads.get({ threadId: dId });
          let freshDescEvents = 0;
          if (deps.eventReader) {
            try {
              freshDescEvents = await deps.eventReader.getEventCount(dId, { bypassCache: true });
            } catch (err) {
              recordSkipReason(`Pre-archive descendant event count failed (${dId}): ${String(err)}`);
              preCheckPassed = false;
              break;
            }
          }
          const freshDescVetoInput: VetoCheckInput = {
            ...toVetoInput(freshDesc, freshProtection, freshDescEvents),
            threadId: dId,
            status: (freshDesc.status as string | null | undefined) ?? null,
            pinnedAt: (freshDesc.pinnedAt as string | number | null | undefined) ?? null,
            pinned: freshDesc.pinnedAt != null || Boolean(freshDesc.pinned),
            archivedAt: (freshDesc.archivedAt as string | number | null | undefined) ?? null,
            eventCount: freshDescEvents,
            updatedAt: (freshDesc.updatedAt as string | number | null | undefined) ?? null,
          };
          const freshDescVeto = evaluateThreadVeto(freshDescVetoInput, config.protect);
          if (!freshDescVeto.allowed) {
            recordSkipReason(`Pre-archive descendant re-verification failed (${dId}): ${freshDescVeto.vetoReason ?? "vetoed"}`);
            preCheckPassed = false;
            break;
          }

          if (isProtectedVisibleDescendant(freshDesc)) {
            recordSkipReason(`Pre-archive descendant is a visible sidebar thread (${dId}); ${VISIBLE_THREAD_PROTECTED}`);
            preCheckPassed = false;
            break;
          }

          const isArchived = Boolean(freshDesc.archived || freshDesc.archivedAt);
          if (!isArchived) {
            const dStatus = (freshDesc.status as string | null | undefined) ?? null;
            if (dStatus && dStatus !== "idle" && dStatus !== "error") {
              recordSkipReason(`Pre-archive descendant active (${dId}, status: ${dStatus})`);
              preCheckPassed = false;
              break;
            }
            const freshDUpdated = freshDesc.updatedAt ?? freshDesc.lastActivityAt;
            const freshDUpdatedMs =
              typeof freshDUpdated === "number"
                ? freshDUpdated
                : freshDUpdated
                  ? new Date(String(freshDUpdated)).getTime()
                  : 0;
            if (!freshDUpdatedMs || isNaN(freshDUpdatedMs)) {
              recordSkipReason(`Cannot verify descendant freshness (${dId}): updatedAt is empty or invalid`);
              preCheckPassed = false;
              break;
            }
            const isDescSubagent = subagentsEnabled && freshDesc.visibility === "hidden";
            const dThresholdMs = isDescSubagent ? subagentThresholdMs : thresholdMs;
            const dThresholdDays = isDescSubagent ? subagentThresholdDays : thresholdDays;
            if (nowMs - freshDUpdatedMs < dThresholdMs) {
              recordSkipReason(`Pre-archive descendant activity too recent (${dId}, < ${dThresholdDays}d)`);
              preCheckPassed = false;
              break;
            }
          }
        }
        if (!preCheckPassed) continue;

        // Re-check worktree cleanliness immediately before archive
        if (deps.checkWorktreeClean) {
          const isClean = await deps.checkWorktreeClean(threadId, freshRoot);
          if (!isClean) {
            recordSkipReason(`Worktree is dirty during pre-archive check: ${threadId}`);
            continue;
          }
          let descWorktreeDirty = false;
          for (const dId of freshDescIds) {
            const freshDesc = await deps.sdkThreads.get({ threadId: dId });
            const isDescClean = await deps.checkWorktreeClean(dId, freshDesc);
            if (!isDescClean) {
              recordSkipReason(`Descendant worktree is dirty during pre-archive check: ${dId}`);
              descWorktreeDirty = true;
              break;
            }
          }
          if (descWorktreeDirty) continue;
        }

        if (!deps.sdkThreads.archive) {
          recordSkipReason("threads.archive is unavailable");
          continue;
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

import type {
  CandidatePreviewEntry,
  CandidateReport,
  HousekeepingConfig,
  ModuleExecutionResult,
  ProtectionReport,
  VetoCheckInput,
} from "../types.js";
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

/**
 * Skip reason for a live thread whose visibility is not `"hidden"` (visible,
 * missing or unknown). Absolute owner invariant (§6.2): such a thread is never
 * a candidate, at any configuration value including `archiveRootThreads: true`.
 */
export const VISIBLE_THREAD_PROTECTED = "Visible sidebar thread is protected";

/** Upper bound of `candidateReport.preview` (§9). */
export const CANDIDATE_PREVIEW_LIMIT = 100;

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

type CandidateKind = "root" | "subagent";
type Classification = { kind: CandidateKind; skipReason?: undefined } | { kind: null; skipReason: string };

const isHidden = (t: Record<string, unknown>): boolean => t.visibility === "hidden";
const hasParent = (t: Record<string, unknown>): boolean =>
  typeof t.parentThreadId === "string" && t.parentThreadId.trim().length > 0;
const isArchivedThread = (t: Record<string, unknown>): boolean => Boolean(t.archived || t.archivedAt);

function visibilityBucket(t: Record<string, unknown>): "hidden" | "visible" | "unknown" {
  if (t.visibility === "hidden") return "hidden";
  if (t.visibility === "visible") return "visible";
  return "unknown";
}

function timestampMs(value: unknown): number {
  if (typeof value === "number") return value;
  if (!value) return 0;
  const ms = new Date(String(value)).getTime();
  return Number.isNaN(ms) ? 0 : ms;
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

function emptyCandidateReport(): CandidateReport {
  return { total: 0, byVisibility: { hidden: 0, visible: 0, unknown: 0 }, nonHidden: 0, preview: [] };
}

function emptyProtectionReport(): ProtectionReport {
  return { checked: { automations: false, orchestrator: false }, unavailable: [], warnings: [] };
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
  // `true` only adds hidden root threads; it never unlocks visible ones (§6.2).
  const archiveRootThreads = modConfig.archiveRootThreads === true;
  const needsProtection = config.protect.automationTargets || config.protect.orchestratorRescue;

  const originOf = (t: Record<string, unknown>): string =>
    typeof t.originPluginId === "string" ? t.originPluginId : "";

  /** Hidden subagent = `visibility === "hidden"` and a non-empty `parentThreadId` (§6.2). */
  const isEligibleSubagent = (t: Record<string, unknown>): boolean => {
    const origin = originOf(t);
    return (
      subagentsEnabled &&
      isHidden(t) &&
      hasParent(t) &&
      (t.status === "idle" || t.status === "error") &&
      origin !== "orchestrator" &&
      (subagentOrigins.size === 0 || subagentOrigins.has(origin))
    );
  };

  /** Single source of truth for candidate selection: snapshot, main pass and pre-archive re-check. */
  const classify = (t: Record<string, unknown>): Classification => {
    if (isArchivedThread(t)) return { kind: null, skipReason: "Thread is already archived" };
    // Absolute invariant: anything that is not explicitly hidden is protected.
    if (!isHidden(t)) return { kind: null, skipReason: VISIBLE_THREAD_PROTECTED };
    if (hasParent(t)) {
      if (isEligibleSubagent(t)) return { kind: "subagent" };
      return { kind: null, skipReason: "Has parent thread (owned by orchestrator or hide-dispatched)" };
    }
    if (archiveRootThreads) return { kind: "root" };
    return { kind: null, skipReason: "Hidden root thread is not an eligible subagent" };
  };

  /** A live (not archived) descendant that is not hidden blocks archiving the whole subtree. */
  const isProtectedVisibleDescendant = (d: Record<string, unknown>): boolean =>
    !isArchivedThread(d) && !isHidden(d);

  const protectionReport = emptyProtectionReport();
  const candidateReport = emptyCandidateReport();
  const result: ModuleExecutionResult = {
    module: "threads.archiveIdle",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    skippedReasons: {},
    protection: protectionReport,
    candidateReport,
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
  const listDescendants = deps.sdkThreads.experimental_listDescendants.bind(deps.sdkThreads);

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

  // itemsExamined = every live (archivedAt == null) thread seen in this pass, not candidates (§9).
  activeThreads = activeThreads.filter((t) => !isArchivedThread(t));
  result.itemsExamined = activeThreads.length;

  const candidates: Array<{ thread: Record<string, unknown>; kind: CandidateKind }> = [];
  for (const t of activeThreads) {
    const threadId = threadIdOf(t);
    if (!threadId) continue;
    const { kind } = classify(t);
    if (kind) candidates.push({ thread: t, kind });
  }

  // Authoritative counters over all candidates; by construction every candidate
  // is hidden, the non-hidden counters prove it in the live report (§9, §10).
  for (const { thread, kind } of candidates) {
    candidateReport.total++;
    candidateReport.byVisibility[visibilityBucket(thread)]++;
    if (candidateReport.preview.length < CANDIDATE_PREVIEW_LIMIT) {
      const entry: CandidatePreviewEntry = {
        threadId: threadIdOf(thread),
        visibility: typeof thread.visibility === "string" ? thread.visibility : null,
        archivedAt: (thread.archivedAt as string | number | null | undefined) ?? null,
        kind,
      };
      candidateReport.preview.push(entry);
    }
  }
  candidateReport.nonHidden = candidateReport.byVisibility.visible + candidateReport.byVisibility.unknown;

  const candidateRootIds = candidates.map((c) => threadIdOf(c.thread));

  // Enumerate complete descendant subtrees for all candidate roots in chunks of <= 200
  const descendantsMap = new Map<string, string[]>();
  try {
    for (let start = 0; start < candidateRootIds.length; start += 200) {
      const chunk = candidateRootIds.slice(start, start + 200);
      const raw = await listDescendants({ threadIds: chunk, includeArchived: true, includeHidden: true });
      for (const [id, descIds] of parseDescendantsResponse(raw)) descendantsMap.set(id, descIds);
      await yieldEventLoop();
    }
  } catch (err) {
    result.status = "error";
    result.error = `Failed to enumerate complete descendant trees: ${String(err)}`;
    recordSkipReason("Tree enumeration unavailable");
    return result;
  }

  const uniqueDescendantIds = Array.from(
    new Set(Array.from(descendantsMap.values()).flat().filter(Boolean)),
  );

  let descendantThreadsMap: Map<string, Record<string, unknown>>;
  try {
    descendantThreadsMap = await listThreadsByIds(deps.sdkThreads, uniqueDescendantIds);
  } catch (err) {
    result.status = "error";
    result.error = `Failed to load descendant threads: ${String(err)}`;
    recordSkipReason("Descendant thread loading failed");
    return result;
  }

  const queryProtection = async (ids: string[]): Promise<ThreadProtectionSnapshot> => {
    if (!deps.protectionProvider) {
      const snapshot = emptyProtectionSnapshot();
      snapshot.unavailable.push("Runtime protection data provider is unavailable");
      return snapshot;
    }
    try {
      return await deps.protectionProvider(ids, {
        checkAutomationTargets: config.protect.automationTargets,
        checkOrchestratorRescue: config.protect.orchestratorRescue,
      });
    } catch (err) {
      const snapshot = emptyProtectionSnapshot();
      snapshot.unavailable.push(`Runtime protection data unavailable: ${String(err)}`);
      return snapshot;
    }
  };

  // Mandatory protection polling in every pass, even with zero candidates (§8):
  // the provider calls `housekeepingProtection` with `threadIds: []` and
  // `automations_overview` once, so a broken call is visible in the report.
  let protection = emptyProtectionSnapshot();
  if (needsProtection) {
    protection = await queryProtection([...candidateRootIds, ...uniqueDescendantIds]);
    protectionReport.checked = { ...protection.checked };
    protectionReport.unavailable.push(...protection.unavailable);
    protectionReport.warnings.push(...protection.warnings);
    if (protection.unavailable.length > 0) {
      result.status = "skipped";
      result.error = `Runtime protection data unavailable: ${protection.unavailable.join("; ")}`;
      recordSkipReason(result.error);
      return result;
    }
  }

  let eventCounts = new Map<string, number>();
  if (deps.eventReader && candidates.length > 0) {
    try {
      eventCounts = await deps.eventReader.getEventCounts(
        Array.from(new Set([...candidateRootIds, ...uniqueDescendantIds])),
      );
    } catch (err) {
      result.status = "error";
      result.error = `Thread event count reader failed: ${String(err)}`;
      recordSkipReason("Event count query unavailable");
      return result;
    }
  }

  /** Candidate's own checks (selection, VETO, idle). Returns a skip reason or null. */
  const rootBlockReason = (
    t: Record<string, unknown>,
    expectedKind: CandidateKind,
    prot: ThreadProtectionSnapshot,
    eventCount: number | undefined,
    thresholdMs: number,
    thresholdDays: number,
    prefix: string,
  ): string | null => {
    const classified = classify(t);
    if (!classified.kind) return `${prefix}${classified.skipReason}`;
    if (classified.kind !== expectedKind) return `${prefix}candidate kind changed (${expectedKind} -> ${classified.kind})`;
    const veto = evaluateThreadVeto(toVetoInput(t, prot, eventCount), config.protect);
    if (!veto.allowed) return `${prefix}${veto.vetoReason ?? "Vetoed"}`;
    const updatedMs = timestampMs(t.updatedAt ?? t.lastActivityAt);
    if (!updatedMs) return `${prefix}Cannot verify root freshness: updatedAt is empty or invalid`;
    if (nowMs - updatedMs < thresholdMs) return `${prefix}Activity too recent (< ${thresholdDays}d)`;
    return null;
  };

  /** Descendant checks (VETO, visibility, status, idle). Returns a skip reason or null. */
  const descendantBlockReason = (
    dId: string,
    d: Record<string, unknown>,
    prot: ThreadProtectionSnapshot,
    eventCount: number | undefined,
    thresholdMs: number,
    thresholdDays: number,
    preArchive: boolean,
  ): string | null => {
    const D = preArchive ? "Pre-archive descendant" : "Descendant";
    const dVeto = evaluateThreadVeto(toVetoInput(d, prot, eventCount), config.protect);
    if (!dVeto.allowed) {
      return preArchive
        ? `Pre-archive descendant re-verification failed (${dId}): ${dVeto.vetoReason ?? "vetoed"}`
        : `Descendant vetoed (${dId}): ${dVeto.vetoReason ?? "vetoed"}`;
    }
    if (isProtectedVisibleDescendant(d)) {
      return `${D} is a visible sidebar thread (${dId}); ${VISIBLE_THREAD_PROTECTED}`;
    }
    if (isArchivedThread(d)) return null;
    const dStatus = (d.status as string | null | undefined) ?? null;
    if (dStatus && dStatus !== "idle" && dStatus !== "error") {
      return preArchive
        ? `Pre-archive descendant active (${dId}, status: ${dStatus})`
        : `Descendant is active (${dId}, status: ${dStatus})`;
    }
    const dUpdatedMs = timestampMs(d.updatedAt ?? d.lastActivityAt);
    if (!dUpdatedMs) return `Cannot verify descendant freshness (${dId}): updatedAt is empty or invalid`;
    const isDescSubagent = subagentsEnabled && isHidden(d);
    const dThresholdMs = isDescSubagent ? subagentThresholdMs : thresholdMs;
    const dThresholdDays = isDescSubagent ? subagentThresholdDays : thresholdDays;
    if (nowMs - dUpdatedMs < dThresholdMs) {
      return `${D} activity too recent (${dId}, < ${dThresholdDays}d)`;
    }
    return null;
  };

  const worktreeBlockReason = async (
    threadId: string,
    root: Record<string, unknown>,
    descendants: Array<[string, Record<string, unknown>]>,
    prefix: string,
  ): Promise<string | null> => {
    if (!deps.checkWorktreeClean) return null;
    try {
      if (!(await deps.checkWorktreeClean(threadId, root))) {
        return prefix ? `Worktree is dirty during pre-archive check: ${threadId}` : `Worktree has uncommitted changes: ${threadId}`;
      }
      for (const [dId, d] of descendants) {
        if (!(await deps.checkWorktreeClean(dId, d))) {
          return prefix
            ? `Descendant worktree is dirty during pre-archive check: ${dId}`
            : `Descendant worktree has uncommitted changes: ${dId}`;
        }
      }
    } catch (err) {
      return `${prefix}Worktree cleanliness check failed: ${String(err)}`;
    }
    return null;
  };

  /**
   * Pre-archive re-verification (§6.2): re-read the thread, re-enumerate its
   * descendants with a fresh `experimental_listDescendants`, re-read every
   * descendant from that fresh list and repeat all selection conditions. Any
   * error is a skip of this candidate, never an archive.
   */
  const preArchiveBlockReason = async (
    threadId: string,
    kind: CandidateKind,
    thresholdMs: number,
    thresholdDays: number,
  ): Promise<string | null> => {
    const P = "Pre-archive re-check: ";
    if (!deps.sdkThreads.get) return "threads.get is unavailable for pre-archive re-check";
    const get = deps.sdkThreads.get.bind(deps.sdkThreads);

    let freshRoot: Record<string, unknown>;
    try {
      const raw = await get({ threadId });
      if (!raw || typeof raw !== "object") return `${P}thread ${threadId} not found`;
      freshRoot = raw;
    } catch (err) {
      return `${P}failed to re-read ${threadId}: ${String(err)}`;
    }

    let freshDescIds: string[];
    try {
      const freshMap = parseDescendantsResponse(
        await listDescendants({ threadIds: [threadId], includeArchived: true, includeHidden: true }),
      );
      if (!freshMap.has(threadId)) return `Pre-archive descendants response incomplete for ${threadId}`;
      freshDescIds = freshMap.get(threadId) ?? [];
    } catch (err) {
      return `Pre-archive experimental_listDescendants failed: ${String(err)}`;
    }

    const freshDescendants: Array<[string, Record<string, unknown>]> = [];
    for (const dId of freshDescIds) {
      try {
        const raw = await get({ threadId: dId });
        if (!raw || typeof raw !== "object") return `${P}descendant ${dId} not found`;
        freshDescendants.push([dId, raw]);
      } catch (err) {
        return `${P}failed to re-read descendant ${dId}: ${String(err)}`;
      }
    }

    let freshProtection = protection;
    if (needsProtection) {
      freshProtection = await queryProtection([threadId, ...freshDescIds]);
      if (freshProtection.unavailable.length > 0) {
        return `Pre-archive protection data unavailable: ${freshProtection.unavailable.join("; ")}`;
      }
    }

    const freshEvents = new Map<string, number>();
    if (deps.eventReader) {
      for (const id of [threadId, ...freshDescIds]) {
        try {
          freshEvents.set(id, await deps.eventReader.getEventCount(id, { bypassCache: true }));
        } catch (err) {
          return `Pre-archive event count failed (${id}): ${String(err)}`;
        }
      }
    }

    const rootReason = rootBlockReason(
      freshRoot,
      kind,
      freshProtection,
      freshEvents.get(threadId) ?? 0,
      thresholdMs,
      thresholdDays,
      P,
    );
    if (rootReason) return rootReason;

    for (const [dId, d] of freshDescendants) {
      const reason = descendantBlockReason(
        dId,
        d,
        freshProtection,
        freshEvents.get(dId) ?? 0,
        thresholdMs,
        thresholdDays,
        true,
      );
      if (reason) return reason;
    }

    return worktreeBlockReason(threadId, freshRoot, freshDescendants, P);
  };

  for (const t of activeThreads) {
    await yieldEventLoop();

    const threadId = threadIdOf(t);
    if (!threadId) continue;

    const classified = classify(t);
    if (!classified.kind) {
      recordSkipReason(classified.skipReason);
      continue;
    }
    const kind = classified.kind;
    const isSubagent = kind === "subagent";
    const origin = originOf(t);
    const thresholdDays = isSubagent ? subagentThresholdDays : rootThresholdDays;
    const thresholdMs = isSubagent ? subagentThresholdMs : rootThresholdMs;

    // 1-2. Candidate's own VETO and idle duration
    const ownReason = rootBlockReason(t, kind, protection, eventCounts.get(threadId), thresholdMs, thresholdDays, "");
    if (ownReason) {
      recordSkipReason(ownReason);
      continue;
    }

    // 3. Subtree completeness and descendants VETO/visibility/inactivity
    if (!descendantsMap.has(threadId)) {
      recordSkipReason(`Descendants response incomplete for ${threadId}`);
      continue;
    }
    const descendants: Array<[string, Record<string, unknown>]> = [];
    let subtreeReason: string | null = null;
    for (const dId of descendantsMap.get(threadId) ?? []) {
      const dThread = descendantThreadsMap.get(dId);
      if (!dThread) {
        subtreeReason = `Descendant thread metadata missing: ${dId}`;
        break;
      }
      subtreeReason = descendantBlockReason(dId, dThread, protection, eventCounts.get(dId), thresholdMs, thresholdDays, false);
      if (subtreeReason) break;
      descendants.push([dId, dThread]);
    }
    if (subtreeReason) {
      recordSkipReason(subtreeReason);
      continue;
    }

    // 4. Worktree cleanliness (never destroy a dirty worktree)
    const worktreeReason = await worktreeBlockReason(threadId, t, descendants, "");
    if (worktreeReason) {
      recordSkipReason(worktreeReason);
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
        reason: isSubagent
          ? `Eligible hidden subagent idle > ${thresholdDays}d (origin: ${origin})`
          : `Eligible hidden root thread idle > ${thresholdDays}d`,
      });
      continue;
    }

    const preReason = await preArchiveBlockReason(threadId, kind, thresholdMs, thresholdDays);
    if (preReason) {
      recordSkipReason(preReason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.archiveIdle",
        mode: "apply",
        action: "skip",
        targetId: threadId,
        targetType: "thread",
        status: "skipped",
        reason: preReason,
      });
      continue;
    }

    if (!deps.sdkThreads.archive) {
      recordSkipReason("threads.archive is unavailable");
      continue;
    }
    try {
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
          : `Archived hidden root thread idle > ${thresholdDays}d`,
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

  return result;
}

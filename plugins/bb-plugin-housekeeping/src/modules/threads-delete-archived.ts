import type {
  HousekeepingConfig,
  ModuleExecutionResult,
  VetoCheckInput,
  TreeEvaluation,
  BackupCheckResult,
} from "../types.js";
import { evaluateTreeForDeletion } from "../veto.js";
import { performBackupCheck } from "../backup-check.js";
import type { JournalStore } from "../db.js";
import { emptyProtectionSnapshot, type ThreadProtectionProvider, type ThreadProtectionSnapshot } from "../protection.js";
import { asThreadArray, listAllThreads, threadIdOf, yieldEventLoop } from "../thread-utils.js";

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

function toVetoInput(thread: Record<string, unknown>, protection: ThreadProtectionSnapshot): VetoCheckInput {
  const threadId = threadIdOf(thread);
  return {
    threadId,
    projectId: (thread.projectId as string | null | undefined) ?? null,
    status: (thread.status as string | null | undefined) ?? null,
    visibility: (thread.visibility as string | null | undefined) ?? null,
    lifecycleOwnerThreadId: (thread.lifecycleOwnerThreadId as string | null | undefined) ?? null,
    pinned: Boolean(thread.pinned),
    archivedAt: (thread.archivedAt as string | number | null | undefined) ?? null,
    deletedAt: (thread.deletedAt as string | number | null | undefined) ?? null,
    updatedAt: (thread.updatedAt as string | number | null | undefined) ?? null,
    parentThreadId: (thread.parentThreadId as string | null | undefined) ?? null,
    eventCount: typeof thread.eventCount === "number" ? thread.eventCount : 0,
    originPluginId: (thread.originPluginId as string | null | undefined) ?? null,
    isAutomationTarget: protection.automationTargets.has(threadId),
    isDutyThread: protection.dutyThreads.has(threadId),
    hasOrchestratorRescue: protection.orchestratorRescues.has(threadId),
  };
}

function parseDescendantsResponse(raw: unknown): Map<string, string[]> {
  const result = new Map<string, string[]>();

  // Current SDK shape: { threads: [{ threadId, descendantIds }] }.
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.threads)) {
      for (const item of obj.threads) {
        if (!item || typeof item !== "object") throw new Error("Malformed descendants response item");
        const row = item as Record<string, unknown>;
        if (typeof row.threadId !== "string" || !Array.isArray(row.descendantIds) || row.descendantIds.some((id) => typeof id !== "string")) {
          throw new Error("Malformed descendants response row");
        }
        result.set(row.threadId, row.descendantIds as string[]);
      }
      return result;
    }

    // Older/test shape: Record<rootId, descendantIds[]>.
    const values = Object.values(obj);
    if (values.every((v) => Array.isArray(v) && v.every((id) => typeof id === "string"))) {
      for (const [key, value] of Object.entries(obj)) result.set(key, value as string[]);
      return result;
    }
  }

  throw new Error("Malformed descendants response");
}

async function listThreadsByIds(sdkThreads: SdkThreadsApi, ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const found = new Map<string, Record<string, unknown>>();
  for (let start = 0; start < ids.length; start += 200) {
    const chunk = ids.slice(start, start + 200);
    // `archived` is a filter, not an inclusion flag. Query both sides so live
    // descendants are visible instead of silently omitted.
    for (const archived of [true, false]) {
      const rows = asThreadArray(await sdkThreads.list({ threadIds: chunk, archived, includeHidden: true, limit: 200 }));
      for (const row of rows) {
        const id = threadIdOf(row);
        if (id) found.set(id, row);
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  }
  return found;
}

async function loadTree(
  sdkThreads: SdkThreadsApi,
  root: Record<string, unknown>,
  descendantsMap: Map<string, string[]>,
): Promise<{ rootId: string; nodes: Record<string, unknown>[]; descendantIds: string[] }> {
  if (!sdkThreads.experimental_listDescendants) {
    throw new Error("threads.experimental_listDescendants is unavailable; tree completeness cannot be proven");
  }
  const rootId = threadIdOf(root);
  if (!rootId) throw new Error("Archived thread row has no thread id");
  const descendantIds = descendantsMap.get(rootId);
  if (!descendantIds) {
    // Missing rows are ambiguous in older SDKs. Do not guess for a destructive operation.
    throw new Error(`Descendants response is incomplete for ${rootId}`);
  }
  const ids = [rootId, ...descendantIds];
  const threads = await listThreadsByIds(sdkThreads, ids);
  const missing = ids.filter((id) => !threads.has(id));
  if (missing.length > 0) {
    throw new Error(`Could not reload all tree threads for ${rootId}: missing ${missing.join(", ")}`);
  }
  return { rootId, descendantIds, nodes: ids.map((id) => threads.get(id)!) };
}

function findCandidateRoots(archivedThreads: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const archivedIdSet = new Set<string>();
  for (const thread of archivedThreads) {
    const id = threadIdOf(thread);
    if (id) archivedIdSet.add(id);
  }

  const seen = new Set<string>();
  const roots: Array<Record<string, unknown>> = [];
  for (const thread of archivedThreads) {
    const id = threadIdOf(thread);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    // If it has a lifecycle owner thread, it belongs to that owner's lifecycle
    if (thread.lifecycleOwnerThreadId) continue;

    const parentId = thread.parentThreadId ? String(thread.parentThreadId) : null;
    // Candidate root if:
    // 1) top-level thread (!parentId), OR
    // 2) its parent is NOT in archivedIdSet (e.g. parent is a live coordinator)
    if (!parentId || !archivedIdSet.has(parentId)) {
      roots.push(thread);
    }
  }
  return roots;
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
    targetType: "thread_tree",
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

  if (!deps.sdkThreads.experimental_listDescendants) {
    result.status = "skipped";
    result.error = "threads.experimental_listDescendants is unavailable; refusing destructive pass";
    countSkip(result, result.error);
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

  let archivedThreads: Array<Record<string, unknown>>;
  try {
    archivedThreads = await listAllThreads(deps.sdkThreads, { archived: true, includeHidden: true });
  } catch (err) {
    const reason = `Failed to list archived threads: ${String(err)}`;
    deps.log?.error(`[housekeeping] ${reason}`);
    result.status = "error";
    result.error = reason;
    return result;
  }

  const roots = findCandidateRoots(archivedThreads);
  if (roots.length === 0) return result;

  let descendantsMap: Map<string, string[]>;
  try {
    descendantsMap = new Map<string, string[]>();
    const rootIds = roots.map((root) => threadIdOf(root)).filter(Boolean);
    for (let start = 0; start < rootIds.length; start += 200) {
      const raw = await deps.sdkThreads.experimental_listDescendants({
        threadIds: rootIds.slice(start, start + 200),
        includeArchived: true,
        includeHidden: true,
      });
      const chunk = parseDescendantsResponse(raw);
      for (const [threadId, descendantIds] of chunk) descendantsMap.set(threadId, descendantIds);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    }
  } catch (err) {
    const reason = `Failed to enumerate complete descendant trees: ${String(err)}`;
    result.status = "error";
    result.error = reason;
    countSkip(result, "Tree enumeration unavailable");
    return result;
  }

  // Load complete trees before asking protection sources. A live child at any
  // depth is therefore part of the VETO input rather than invisible data.
  const trees: Array<{ rootId: string; nodes: Record<string, unknown>[]; descendantIds: string[] }> = [];
  for (const root of roots) {
    result.itemsExamined++;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    try {
      trees.push(await loadTree(deps.sdkThreads, root, descendantsMap));
    } catch (err) {
      countSkip(result, `Incomplete tree data: ${String(err)}`);
    }
  }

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
      protection = await deps.protectionProvider(Array.from(new Set(trees.flatMap((tree) => tree.nodes.map(threadIdOf).filter(Boolean)))));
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
  for (const tree of trees) {
    if (result.itemsActioned >= maxPerRun) {
      countSkip(result, `maxPerRun cap reached (${maxPerRun})`);
      continue;
    }

    const inputs = tree.nodes.map((node) => toVetoInput(node, protection));
    const rootInput = inputs[0];
    const thresholdDays =
      (rootInput.projectId && modConfig.perProject?.[rootInput.projectId]) || modConfig.afterDays || 14;
    const evaluation: TreeEvaluation = evaluateTreeForDeletion(
      rootInput,
      inputs.slice(1),
      config.protect,
      thresholdDays,
      nowMs,
      modConfig.hiddenAfterDays,
    );

    if (!evaluation.eligibleForDeletion) {
      for (const veto of evaluation.vetoReasons) countSkip(result, veto.reason);
      continue;
    }

    if (mode === "report") {
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.deleteArchived",
        mode: "report",
        action: "report",
        targetId: tree.rootId,
        targetType: "thread_tree",
        status: "ok",
        details: JSON.stringify({ threadIds: evaluation.threadIds }),
        reason: `Eligible archived tree (${evaluation.threadIds.length} threads, archived > ${thresholdDays}d)`,
      });
      continue;
    }

    // §5.10: immediately before delete, reload the complete tree and evaluate
    // every invariant again. Any new/live/pinned/changed node fails closed.
    try {
      const freshRaw = await deps.sdkThreads.experimental_listDescendants({
        threadIds: [tree.rootId],
        includeArchived: true,
        includeHidden: true,
      });
      const freshMap = parseDescendantsResponse(freshRaw);
      const freshTree = await loadTree(deps.sdkThreads, tree.nodes[0], freshMap);
      const previousIds = new Set(tree.nodes.map(threadIdOf));
      const freshIds = freshTree.nodes.map(threadIdOf);
      if (freshIds.length !== previousIds.size || freshIds.some((id) => !previousIds.has(id))) {
        countSkip(result, "Tree changed during deletion pre-check");
        journalSkip(deps.journal, nowMs, tree.rootId, "Tree changed during deletion pre-check");
        continue;
      }

      let freshProtection = protection;
      if (needsProtection && deps.protectionProvider) {
        freshProtection = await deps.protectionProvider(freshIds);
        if (freshProtection.unavailable.length > 0) throw new Error(freshProtection.unavailable.join("; "));
      }
      const freshInputs = freshTree.nodes.map((node) => toVetoInput(node, freshProtection));
      const freshEvaluation = evaluateTreeForDeletion(
        freshInputs[0],
        freshInputs.slice(1),
        config.protect,
        thresholdDays,
        nowMs,
        modConfig.hiddenAfterDays,
      );
      if (!freshEvaluation.eligibleForDeletion) {
        const reason = freshEvaluation.vetoReasons[0]?.reason ?? "Pre-delete re-verification failed";
        countSkip(result, reason);
        journalSkip(deps.journal, nowMs, tree.rootId, `Pre-delete re-verification failed: ${reason}`);
        continue;
      }

      await deps.sdkThreads.delete({ threadId: tree.rootId, childThreadsConfirmed: true });
      result.itemsActioned++;
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.deleteArchived",
        mode: "apply",
        action: "delete",
        targetId: tree.rootId,
        targetType: "thread_tree",
        status: "ok",
        details: JSON.stringify({ threadIds: evaluation.threadIds }),
        reason: `Deleted archived tree after re-verification (${evaluation.threadIds.length} threads)`,
      });
    } catch (err) {
      const reason = `Pre-delete verification or delete failed: ${String(err)}`;
      countSkip(result, reason);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "threads.deleteArchived",
        mode: "apply",
        action: "delete",
        targetId: tree.rootId,
        targetType: "thread_tree",
        status: "failed",
        reason,
      });
    }
  }

  return result;
}

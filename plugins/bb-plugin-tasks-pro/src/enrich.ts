/**
 * Incremental RPC enrichment and persistent KV cache for Tasks Pro (ADR-0086).
 *
 * Derives `completedAt`, `lastStatusChangeAt`, `commentCount`, `threadCount`,
 * `activeThreads`, and (for subtasks) `attachmentCount` strictly via the
 * builtin `tasks` plugin's read-only RPCs, persisted in `bb.storage.kv` with
 * transparent <= 200 KiB chunking.
 */
import { z } from "zod";
import {
  taskStatusSchema,
  taskThreadSchema,
  type Task,
  type TaskCardMeta,
  type TaskComment,
  type TaskStatus,
  type TaskThread,
  type ThreadLiveStatus,
} from "./tasks-contract";

export const ENRICH_KV_KEY = "enrichment_v1";
export const ENRICH_KV_CHUNK_MAX_BYTES = 200 * 1024;
export const ENRICH_KV_FLUSH_BATCH = 25;
export const OPEN_ENRICH_TTL_MS = 30_000;
export const CLOSED_ENRICH_TTL_MS = 6 * 3600_000;
export const RECENT_CLOSED_WINDOW_MS = 24 * 3600_000;
export const ENRICH_CONCURRENCY = 6;
export const ENRICH_RPC_TIMEOUT_MS = 5_000;
export const SYNC_BUDGET_MS = 4_000;

export interface TaskEnrichment {
  completedAt: string | null;
  lastStatusChangeAt: string | null;
  commentCount: number;
  /** Every attached thread (any liveStatus). */
  threadCount: number;
  /** Attached threads whose liveStatus is starting|working, newest first. */
  activeThreads: TaskThread[];
  /** Task-level attachments (comment attachments excluded, like cardMeta). */
  attachmentCount: number;
}

export interface CachedTaskEnrichment {
  updatedAt: string;
  status: TaskStatus;
  fetchedAt: number;
  data: TaskEnrichment;
}

export type CardMetaLike = Pick<TaskCardMeta, "attachmentCount" | "activeThreads">;

/** Comment bodies end the status transition, e.g. "by agent (thr_…)" or "· dispatched to swe2". */
const STATUS_CHANGE_PREFIX = "Status changed to ";
const STATUS_CHANGE_RE = /^Status changed to (.+?)(?:\s(?:by|·)\s|$)/;
const COMPLETED_TARGETS = new Set(["Done", "Canceled"]);
const ACTIVE_LIVE_STATUSES = new Set<ThreadLiveStatus>(["starting", "working"]);
const LIVE_STATUS: ReadonlySet<string> = new Set([
  "starting",
  "working",
  "idle",
  "completed",
  "failed",
]);

const taskEnrichmentSchema = z.object({
  completedAt: z.string().nullable(),
  lastStatusChangeAt: z.string().nullable(),
  commentCount: z.number().int().nonnegative(),
  threadCount: z.number().int().nonnegative(),
  activeThreads: z.array(taskThreadSchema),
  attachmentCount: z.number().int().nonnegative(),
});

const cachedTaskEnrichmentSchema = z.object({
  updatedAt: z.string(),
  status: taskStatusSchema,
  fetchedAt: z.number().finite(),
  data: taskEnrichmentSchema,
});

/**
 * The target status of a system "Status changed to X" comment, or null when
 * the body is not a status change.
 */
export function parseStatusTarget(body: string): string | null {
  const match = STATUS_CHANGE_RE.exec(body);
  return match ? match[1] : null;
}

/** True for system comments that moved the task to Done or Canceled. */
export function isCompletionBody(body: string): boolean {
  const target = parseStatusTarget(body);
  return target !== null && COMPLETED_TARGETS.has(target);
}

/**
 * Pure comment enrichment: counts comments and extracts the latest status
 * change and completion timestamps (lexicographic max on ISO `createdAt`).
 */
export function deriveCommentEnrichment(
  comments: readonly Pick<TaskComment, "body" | "createdAt">[],
): Pick<TaskEnrichment, "completedAt" | "lastStatusChangeAt" | "commentCount"> {
  let completedAt: string | null = null;
  let lastStatusChangeAt: string | null = null;
  for (const comment of comments) {
    if (comment.body.startsWith(STATUS_CHANGE_PREFIX)) {
      if (lastStatusChangeAt === null || comment.createdAt > lastStatusChangeAt) {
        lastStatusChangeAt = comment.createdAt;
      }
      if (isCompletionBody(comment.body)) {
        if (completedAt === null || comment.createdAt > completedAt) {
          completedAt = comment.createdAt;
        }
      }
    }
  }
  return {
    completedAt,
    lastStatusChangeAt,
    commentCount: comments.length,
  };
}

function cmpStrDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

/**
 * Pure thread enrichment: keeps threads with a valid `liveStatus`, sorts
 * deterministically by `attachedAt DESC, id DESC` (code-unit order), counts
 * all valid threads, and returns the `starting|working` subset in that order.
 */
export function deriveThreadEnrichment(
  taskThreads: readonly (Omit<TaskThread, "liveStatus"> & { liveStatus: string })[],
): Pick<TaskEnrichment, "threadCount" | "activeThreads"> {
  const valid: TaskThread[] = [];
  for (const thread of taskThreads) {
    if (!LIVE_STATUS.has(thread.liveStatus)) continue;
    valid.push({
      id: thread.id,
      taskId: thread.taskId,
      threadId: thread.threadId,
      presetName: thread.presetName,
      title: thread.title,
      liveStatus: thread.liveStatus as ThreadLiveStatus,
      attachedAt: thread.attachedAt,
      updatedAt: thread.updatedAt,
    });
  }
  valid.sort(
    (a, b) => cmpStrDesc(a.attachedAt, b.attachedAt) || cmpStrDesc(a.id, b.id),
  );
  const activeThreads = valid.filter((t) =>
    ACTIVE_LIVE_STATUSES.has(t.liveStatus),
  );
  return {
    threadCount: valid.length,
    activeThreads,
  };
}

export interface StaleCheckOptions {
  now?: number;
  refresh?: boolean;
  cardMeta?: Pick<TaskCardMeta, "activeThreads"> | undefined;
  openTtlMs?: number;
  closedTtlMs?: number;
  recentClosedWindowMs?: number;
}

/**
 * Determines whether a task's cached enrichment must be (re)fetched via RPC.
 */
export function isEnrichmentStale(
  task: Pick<Task, "id" | "updatedAt" | "status">,
  cached: CachedTaskEnrichment | undefined,
  opts: StaleCheckOptions = {},
): boolean {
  if (cached === undefined) return true;
  if (cached.updatedAt !== task.updatedAt || cached.status !== task.status) {
    return true;
  }
  const now = opts.now ?? Date.now();
  const openTtlMs = opts.openTtlMs ?? OPEN_ENRICH_TTL_MS;
  const closedTtlMs = opts.closedTtlMs ?? CLOSED_ENRICH_TTL_MS;
  const recentWindowMs = opts.recentClosedWindowMs ?? RECENT_CLOSED_WINDOW_MS;
  const updatedMs = Date.parse(task.updatedAt);
  const isHot =
    (task.status !== "done" && task.status !== "canceled") ||
    (opts.cardMeta?.activeThreads.length ?? 0) > 0 ||
    cached.data.activeThreads.length > 0 ||
    Number.isNaN(updatedMs) ||
    now - updatedMs < recentWindowMs;

  if (isHot) {
    if (opts.refresh === true) return true;
    return now - cached.fetchedAt >= openTtlMs;
  }
  return now - cached.fetchedAt >= closedTtlMs;
}

export interface EnrichmentRpcClient {
  listComments(taskId: string, signal: AbortSignal): Promise<TaskComment[]>;
  listTaskThreads(taskId: string, signal: AbortSignal): Promise<TaskThread[]>;
  listAttachments(
    taskId: string,
    signal: AbortSignal,
  ): Promise<Array<{ id: string }>>;
}

export interface EnrichmentKvStorage {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

export interface EnrichmentLogger {
  warn(message: string): void;
}

export interface RpcEnrichmentStoreOptions {
  rpc: EnrichmentRpcClient;
  kv: EnrichmentKvStorage;
  log?: EnrichmentLogger;
  now?: () => number;
  kvKey?: string;
  chunkMaxBytes?: number;
  flushBatch?: number;
  concurrency?: number;
  rpcTimeoutMs?: number;
  syncBudgetMs?: number;
  openTtlMs?: number;
  closedTtlMs?: number;
  recentClosedWindowMs?: number;
}

export interface RpcEnrichmentStore {
  /**
   * Synchronizes cache for a full `listAllTasks` snapshot: prunes deleted
   * tasks, enqueues stale tasks in `updatedAt DESC, id DESC` order onto a
   * single-flight background worker pool, and waits up to `budgetMs`
   * (default `SYNC_BUDGET_MS`).
   */
  syncTasks(
    tasks: readonly Task[],
    cardByTaskId: ReadonlyMap<string, CardMetaLike>,
    opts?: { refresh?: boolean; budgetMs?: number },
  ): Promise<Map<string, TaskEnrichment>>;

  /**
   * Immediately records enrichment for a task fetched by `getTaskDetail`
   * without re-fetching `listComments` / `listTaskThreads` and without
   * pruning other tasks. Fetches `listAttachments` only for subtasks.
   */
  recordTaskDetail(
    task: Task,
    comments: readonly TaskComment[],
    taskThreads: readonly TaskThread[],
    cardMeta: CardMetaLike | undefined,
  ): Promise<TaskEnrichment | undefined>;

  /**
   * Enriches a targeted list of tasks (such as `subtasks` in `getTaskDetail`)
   * without waiting for the global background catalog pass and without
   * pruning other tasks.
   */
  enrichTargeted(
    tasks: readonly Task[],
    cardByTaskId: ReadonlyMap<string, CardMetaLike>,
    opts?: { refresh?: boolean },
  ): Promise<Map<string, TaskEnrichment>>;

  /** Stops the background loop and prevents further KV writes. */
  dispose(): void;

  /** Resolves once the active background pass and KV flush settle. */
  whenIdle(): Promise<void>;
}

interface QueueItem {
  task: Task;
  cardMeta: CardMetaLike | undefined;
}

const CHUNK_ENVELOPE_BYTES = Buffer.byteLength('{"version":1,"entries":{}}', "utf8");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cmpTaskUpdatedDesc(a: Pick<Task, "updatedAt" | "id">, b: Pick<Task, "updatedAt" | "id">): number {
  return cmpStrDesc(a.updatedAt, b.updatedAt) || cmpStrDesc(a.id, b.id);
}

function waitWithBudget(promise: Promise<void>, budgetMs: number): Promise<void> {
  if (budgetMs <= 0) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, budgetMs);
    promise.then(finish, finish);
  });
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function activeThreadsEqual(
  a: readonly TaskThread[],
  b: readonly TaskThread[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.taskId !== y.taskId ||
      x.threadId !== y.threadId ||
      x.presetName !== y.presetName ||
      x.title !== y.title ||
      x.liveStatus !== y.liveStatus ||
      x.attachedAt !== y.attachedAt ||
      x.updatedAt !== y.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

function taskEnrichmentEqual(a: TaskEnrichment, b: TaskEnrichment): boolean {
  return (
    a.completedAt === b.completedAt &&
    a.lastStatusChangeAt === b.lastStatusChangeAt &&
    a.commentCount === b.commentCount &&
    a.threadCount === b.threadCount &&
    a.attachmentCount === b.attachmentCount &&
    activeThreadsEqual(a.activeThreads, b.activeThreads)
  );
}

export function createRpcEnrichmentStore(
  options: RpcEnrichmentStoreOptions,
): RpcEnrichmentStore {
  const {
    rpc,
    kv,
    log,
    now = () => Date.now(),
    kvKey = ENRICH_KV_KEY,
    chunkMaxBytes = ENRICH_KV_CHUNK_MAX_BYTES,
    flushBatch = ENRICH_KV_FLUSH_BATCH,
    concurrency = ENRICH_CONCURRENCY,
    rpcTimeoutMs = ENRICH_RPC_TIMEOUT_MS,
    syncBudgetMs = SYNC_BUDGET_MS,
    openTtlMs = OPEN_ENRICH_TTL_MS,
    closedTtlMs = CLOSED_ENRICH_TTL_MS,
    recentClosedWindowMs = RECENT_CLOSED_WINDOW_MS,
  } = options;

  const chunkPrefix = `${kvKey}:chunk:`;
  const effectiveConcurrency = Math.max(1, Math.floor(concurrency));
  const effectiveFlushBatch = Math.max(1, Math.floor(flushBatch));

  const cache = new Map<string, CachedTaskEnrichment>();
  let loaded = false;
  let loadPromise: Promise<void> | null = null;
  let disposed = false;
  const disposeController = new AbortController();

  // Serialized KV persistence state
  let dirty = false;
  let updatesSinceFlush = 0;
  let flushPromise: Promise<void> | null = null;

  // Shared store-wide concurrency semaphore: bounds background syncTasks,
  // enrichTargeted, and subtask recordTaskDetail to effectiveConcurrency.
  let activeSlots = 0;
  const highWaiters: Array<(acquired: boolean) => void> = [];

  // Single-flight background catalog enrichment state
  const pendingById = new Map<string, QueueItem>();
  let pendingOrder: string[] = [];
  const inFlightPromises = new Map<string, Promise<void>>();
  const inFlightRevisions = new Map<
    string,
    { updatedAt: string; status: TaskStatus }
  >();
  const activeBackgroundOps = new Set<Promise<unknown>>();
  let activeWorkers = 0;
  let activeRunPromise: Promise<void> | null = null;
  let resolveActiveRun: (() => void) | null = null;
  let finishingRun = false;

  function acquireHighSlot(): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    if (activeSlots < effectiveConcurrency) {
      activeSlots += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      highWaiters.push(resolve);
    });
  }

  function releaseSlot(): void {
    if (!disposed && highWaiters.length > 0) {
      const next = highWaiters.shift()!;
      // Transfer slot directly to waiting targeted/detail work.
      next(true);
      return;
    }
    activeSlots = Math.max(0, activeSlots - 1);
    if (!disposed) {
      spawnWorkers();
    }
  }

  function trackOp<T>(promise: Promise<T>): Promise<T> {
    activeBackgroundOps.add(promise);
    const cleanup = () => {
      activeBackgroundOps.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  function makeRpcSignal(): AbortSignal {
    return AbortSignal.any([
      disposeController.signal,
      AbortSignal.timeout(rpcTimeoutMs),
    ]);
  }

  function ingestEntries(rawEntries: unknown): void {
    if (!isPlainRecord(rawEntries)) return;
    for (const [taskId, rawValue] of Object.entries(rawEntries)) {
      if (cache.has(taskId)) continue;
      const parsed = cachedTaskEnrichmentSchema.safeParse(rawValue);
      if (parsed.success) {
        cache.set(taskId, parsed.data);
      }
    }
  }

  async function loadFromKv(): Promise<void> {
    try {
      const root = await kv.get<unknown>(kvKey);
      if (!isPlainRecord(root) || root.version !== 1) return;
      if ("entries" in root && isPlainRecord(root.entries)) {
        ingestEntries(root.entries);
        return;
      }
      if (
        "chunkCount" in root &&
        typeof root.chunkCount === "number" &&
        Number.isInteger(root.chunkCount) &&
        root.chunkCount >= 0
      ) {
        for (let i = 0; i < root.chunkCount; i++) {
          if (disposed) return;
          try {
            const chunk = await kv.get<unknown>(`${chunkPrefix}${i}`);
            if (isPlainRecord(chunk) && chunk.version === 1) {
              ingestEntries(chunk.entries);
            }
          } catch (error) {
            log?.warn(
              `tasks-pro KV chunk ${i} read failed: ${formatError(error)}`,
            );
          }
        }
      }
    } catch (error) {
      log?.warn(`tasks-pro KV load failed: ${formatError(error)}`);
    } finally {
      loaded = true;
    }
  }

  function ensureLoaded(): Promise<void> {
    if (loaded || disposed) return Promise.resolve();
    if (loadPromise === null) {
      loadPromise = loadFromKv().finally(() => {
        loadPromise = null;
      });
    }
    return loadPromise;
  }

  async function persistToKv(): Promise<void> {
    if (disposed) return;
    try {
      const sortedEntries = [...cache.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const fullPayload = {
        version: 1,
        entries: Object.fromEntries(sortedEntries),
      };
      const fullBytes = Buffer.byteLength(JSON.stringify(fullPayload), "utf8");

      if (fullBytes <= chunkMaxBytes) {
        // Single-key mode: write ENRICH_KV_KEY first, then delete stale chunks.
        if (disposed) return;
        await kv.set(kvKey, fullPayload);
        if (disposed) return;
        const existingChunks = await kv.list(chunkPrefix);
        for (const key of existingChunks) {
          if (disposed) return;
          await kv.delete(key);
        }
        return;
      }

      // Chunked mode: partition deterministically into chunks <= chunkMaxBytes.
      const chunks: Array<Record<string, CachedTaskEnrichment>> = [];
      let currentChunk: Record<string, CachedTaskEnrichment> = {};
      let currentBytes = CHUNK_ENVELOPE_BYTES;
      let currentCount = 0;

      for (const [taskId, entry] of sortedEntries) {
        const entryBytes =
          Buffer.byteLength(JSON.stringify(taskId), "utf8") +
          1 +
          Buffer.byteLength(JSON.stringify(entry), "utf8");
        if (CHUNK_ENVELOPE_BYTES + entryBytes > chunkMaxBytes) {
          log?.warn(
            `tasks-pro skipping oversized enrichment cache entry for task ${taskId} (${entryBytes} bytes)`,
          );
          continue;
        }
        const addedBytes = entryBytes + (currentCount > 0 ? 1 : 0);
        if (currentCount > 0 && currentBytes + addedBytes > chunkMaxBytes) {
          chunks.push(currentChunk);
          currentChunk = {};
          currentBytes = CHUNK_ENVELOPE_BYTES;
          currentCount = 0;
        }
        currentChunk[taskId] = entry;
        currentBytes += entryBytes + (currentCount > 0 ? 1 : 0);
        currentCount += 1;
      }
      if (currentCount > 0 || chunks.length === 0) {
        chunks.push(currentChunk);
      }

      // Strict order: 1) write all new chunks 0..N-1
      for (let i = 0; i < chunks.length; i++) {
        if (disposed) return;
        await kv.set(`${chunkPrefix}${i}`, { version: 1, entries: chunks[i] });
      }
      // 2) write manifest to ENRICH_KV_KEY
      if (disposed) return;
      await kv.set(kvKey, { version: 1, chunkCount: chunks.length });
      // 3) delete leftover chunks >= N (or malformed keys under chunkPrefix)
      if (disposed) return;
      const existingChunks = await kv.list(chunkPrefix);
      for (const key of existingChunks) {
        if (disposed) return;
        const suffix = key.slice(chunkPrefix.length);
        const idx = /^\d+$/.test(suffix) ? Number(suffix) : -1;
        if (idx < 0 || idx >= chunks.length) {
          await kv.delete(key);
        }
      }
    } catch (error) {
      log?.warn(`tasks-pro KV persist failed: ${formatError(error)}`);
    }
  }

  function scheduleFlush(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (flushPromise !== null) return flushPromise;
    if (!dirty) return Promise.resolve();
    flushPromise = (async () => {
      try {
        while (dirty && !disposed) {
          dirty = false;
          await persistToKv();
        }
      } finally {
        flushPromise = null;
      }
    })();
    return flushPromise;
  }

  function writeCacheEntry(
    task: Pick<Task, "id" | "updatedAt" | "status">,
    data: TaskEnrichment,
    startedAt: number,
    allowBatchFlush: boolean,
  ): void {
    if (disposed) return;
    const current = cache.get(task.id);
    if (current !== undefined && current.fetchedAt > startedAt) {
      return;
    }
    const fetchedAt = now();
    const unchangedContent =
      current !== undefined &&
      current.updatedAt === task.updatedAt &&
      current.status === task.status &&
      taskEnrichmentEqual(current.data, data);
    const updatedMs = Date.parse(task.updatedAt);
    const isHotEntry =
      (task.status !== "done" && task.status !== "canceled") ||
      data.activeThreads.length > 0 ||
      Number.isNaN(updatedMs) ||
      fetchedAt - updatedMs < recentClosedWindowMs;
    cache.set(task.id, {
      updatedAt: task.updatedAt,
      status: task.status,
      fetchedAt,
      data,
    });
    if (!(unchangedContent && isHotEntry)) {
      dirty = true;
      if (allowBatchFlush) {
        updatesSinceFlush += 1;
        if (updatesSinceFlush >= effectiveFlushBatch) {
          updatesSinceFlush = 0;
          void scheduleFlush();
        }
      }
    }
  }

  async function enrichSingleTask(
    task: Task,
    cardMeta: CardMetaLike | undefined,
    allowBatchFlush: boolean,
  ): Promise<void> {
    if (disposed) return;
    const startedAt = now();
    const runPromise = (async () => {
      try {
        let comments: TaskComment[];
        let taskThreads: TaskThread[];
        let attachmentCount: number;
        if (task.parentTaskId === null) {
          [comments, taskThreads] = await Promise.all([
            rpc.listComments(task.id, makeRpcSignal()),
            rpc.listTaskThreads(task.id, makeRpcSignal()),
          ]);
          attachmentCount = cardMeta?.attachmentCount ?? 0;
        } else {
          let attachments: Array<{ id: string }>;
          [comments, taskThreads, attachments] = await Promise.all([
            rpc.listComments(task.id, makeRpcSignal()),
            rpc.listTaskThreads(task.id, makeRpcSignal()),
            rpc.listAttachments(task.id, makeRpcSignal()),
          ]);
          attachmentCount = attachments.length;
        }
        if (disposed) return;
        const commentEnrich = deriveCommentEnrichment(comments);
        const threadEnrich = deriveThreadEnrichment(taskThreads);
        writeCacheEntry(
          task,
          {
            completedAt: commentEnrich.completedAt,
            lastStatusChangeAt: commentEnrich.lastStatusChangeAt,
            commentCount: commentEnrich.commentCount,
            threadCount: threadEnrich.threadCount,
            activeThreads: threadEnrich.activeThreads,
            attachmentCount,
          },
          startedAt,
          allowBatchFlush,
        );
      } catch (error) {
        if (!disposed) {
          log?.warn(
            `tasks-pro enrichment failed for task ${task.id}: ${formatError(error)}`,
          );
        }
      }
    })();

    inFlightPromises.set(task.id, runPromise);
    inFlightRevisions.set(task.id, {
      updatedAt: task.updatedAt,
      status: task.status,
    });
    try {
      await runPromise;
    } finally {
      if (inFlightPromises.get(task.id) === runPromise) {
        inFlightPromises.delete(task.id);
        inFlightRevisions.delete(task.id);
      }
    }
  }

  function rebuildPendingOrder(): void {
    pendingOrder = [...pendingById.values()]
      .sort((a, b) => cmpTaskUpdatedDesc(a.task, b.task))
      .map((item) => item.task.id);
  }

  function takeNextPending(): QueueItem | undefined {
    for (let i = 0; i < pendingOrder.length; i++) {
      const id = pendingOrder[i];
      if (inFlightPromises.has(id)) continue;
      const item = pendingById.get(id);
      pendingOrder.splice(i, 1);
      if (item !== undefined) {
        pendingById.delete(id);
        return item;
      }
      i -= 1;
    }
    return undefined;
  }

  function maybeCompleteActiveRun(): void {
    if (activeRunPromise === null || finishingRun) return;
    if (activeWorkers > 0) return;
    if (!disposed && pendingById.size > 0) {
      // Only items currently in-flight elsewhere might remain, or all shared
      // slots may currently be held by targeted/detail work.
      const anyEligible = pendingOrder.some((id) => !inFlightPromises.has(id));
      if (anyEligible) {
        if (activeSlots < effectiveConcurrency && highWaiters.length === 0) {
          spawnWorkers();
        }
        return;
      }
      const blockers = pendingOrder
        .map((id) => inFlightPromises.get(id))
        .filter((p): p is Promise<void> => p !== undefined);
      if (blockers.length > 0) {
        void Promise.race(blockers).then(() => {
          if (!disposed) spawnWorkers();
          maybeCompleteActiveRun();
        });
        return;
      }
    }

    finishingRun = true;
    const finalize = async () => {
      try {
        if (!disposed) {
          updatesSinceFlush = 0;
          await scheduleFlush();
        }
      } finally {
        finishingRun = false;
        if (!disposed && (pendingById.size > 0 || activeWorkers > 0 || dirty)) {
          if (pendingById.size > 0) {
            spawnWorkers();
          } else if (activeWorkers === 0) {
            maybeCompleteActiveRun();
          }
          return;
        }
        const resolve = resolveActiveRun;
        activeRunPromise = null;
        resolveActiveRun = null;
        resolve?.();
      }
    };
    void finalize();
  }

  function spawnWorkers(): void {
    if (disposed) return;
    if (activeRunPromise === null && (pendingById.size > 0 || activeWorkers > 0)) {
      activeRunPromise = new Promise<void>((resolve) => {
        resolveActiveRun = resolve;
      });
    }
    while (
      !disposed &&
      activeSlots < effectiveConcurrency &&
      highWaiters.length === 0
    ) {
      const next = takeNextPending();
      if (next === undefined) break;
      activeSlots += 1;
      activeWorkers += 1;
      void (async () => {
        try {
          await enrichSingleTask(next.task, next.cardMeta, true);
        } finally {
          activeWorkers -= 1;
          releaseSlot();
          maybeCompleteActiveRun();
        }
      })();
    }
    maybeCompleteActiveRun();
  }

  function snapshotFor(tasks: readonly Task[]): Map<string, TaskEnrichment> {
    const result = new Map<string, TaskEnrichment>();
    for (const task of tasks) {
      const entry = cache.get(task.id);
      if (
        entry !== undefined &&
        entry.updatedAt === task.updatedAt &&
        entry.status === task.status
      ) {
        result.set(task.id, entry.data);
      }
    }
    return result;
  }

  return {
    async syncTasks(tasks, cardByTaskId, opts) {
      if (disposed) return snapshotFor(tasks);
      await ensureLoaded();
      if (disposed) return snapshotFor(tasks);

      const refresh = opts?.refresh === true;
      const budgetMs = opts?.budgetMs ?? syncBudgetMs;

      // Prune deleted tasks from cache and pending queue.
      const presentIds = new Set(tasks.map((t) => t.id));
      for (const taskId of [...cache.keys()]) {
        if (!presentIds.has(taskId)) {
          cache.delete(taskId);
          dirty = true;
        }
      }
      let queueChanged = false;
      for (const taskId of [...pendingById.keys()]) {
        if (!presentIds.has(taskId)) {
          pendingById.delete(taskId);
          queueChanged = true;
        }
      }

      const currentTime = now();
      const staleItems: QueueItem[] = [];
      for (const task of tasks) {
        const cardMeta = cardByTaskId.get(task.id);
        if (
          isEnrichmentStale(task, cache.get(task.id), {
            now: currentTime,
            refresh,
            cardMeta,
            openTtlMs,
            closedTtlMs,
            recentClosedWindowMs,
          })
        ) {
          staleItems.push({ task, cardMeta });
        }
      }

      if (staleItems.length > 0) {
        staleItems.sort((a, b) => cmpTaskUpdatedDesc(a.task, b.task));
        const reusedInFlight: Array<Promise<void>> = [];
        let hasWorkToWait = false;
        for (const item of staleItems) {
          const inFlight = inFlightPromises.get(item.task.id);
          const inFlightRev = inFlightRevisions.get(item.task.id);
          if (
            inFlight !== undefined &&
            inFlightRev !== undefined &&
            inFlightRev.updatedAt === item.task.updatedAt &&
            inFlightRev.status === item.task.status
          ) {
            reusedInFlight.push(inFlight);
            hasWorkToWait = true;
            continue;
          }
          pendingById.set(item.task.id, item);
          queueChanged = true;
          hasWorkToWait = true;
        }
        if (queueChanged) {
          rebuildPendingOrder();
        }
        if (pendingById.size > 0) {
          spawnWorkers();
        }
        if (hasWorkToWait) {
          const waitTargets: Array<Promise<void>> = [];
          if (activeRunPromise !== null) {
            waitTargets.push(activeRunPromise);
          }
          for (const p of reusedInFlight) {
            waitTargets.push(p);
          }
          if (waitTargets.length > 0) {
            const waitTarget =
              waitTargets.length === 1
                ? waitTargets[0]
                : Promise.all(waitTargets).then(() => undefined);
            await waitWithBudget(waitTarget, budgetMs);
          }
        }
      } else {
        if (queueChanged) {
          rebuildPendingOrder();
        }
        if (dirty) {
          await scheduleFlush();
        }
      }

      return snapshotFor(tasks);
    },

    recordTaskDetail(task, comments, taskThreads, cardMeta) {
      return trackOp(
        (async () => {
          if (disposed) return undefined;
          await ensureLoaded();
          if (disposed) return undefined;

          const startedAt = now();
          let attachmentCount: number;
          if (task.parentTaskId === null) {
            attachmentCount = cardMeta?.attachmentCount ?? 0;
          } else {
            const acquired = await acquireHighSlot();
            if (!acquired) return undefined;
            try {
              if (disposed) return undefined;
              const attachments = await rpc.listAttachments(
                task.id,
                makeRpcSignal(),
              );
              attachmentCount = attachments.length;
            } catch (error) {
              if (!disposed) {
                log?.warn(
                  `tasks-pro detail attachment enrichment failed for task ${task.id}: ${formatError(error)}`,
                );
              }
              const existing = cache.get(task.id);
              if (
                existing !== undefined &&
                existing.updatedAt === task.updatedAt &&
                existing.status === task.status
              ) {
                return existing.data;
              }
              return undefined;
            } finally {
              releaseSlot();
            }
          }
          if (disposed) return undefined;

          const commentEnrich = deriveCommentEnrichment(comments);
          const threadEnrich = deriveThreadEnrichment(taskThreads);
          const data: TaskEnrichment = {
            completedAt: commentEnrich.completedAt,
            lastStatusChangeAt: commentEnrich.lastStatusChangeAt,
            commentCount: commentEnrich.commentCount,
            threadCount: threadEnrich.threadCount,
            activeThreads: threadEnrich.activeThreads,
            attachmentCount,
          };
          // Remove from pending queue if queued for the same revision.
          let removedPending = false;
          const queued = pendingById.get(task.id);
          if (
            queued !== undefined &&
            queued.task.updatedAt === task.updatedAt &&
            queued.task.status === task.status
          ) {
            pendingById.delete(task.id);
            rebuildPendingOrder();
            removedPending = true;
          }
          writeCacheEntry(task, data, startedAt, false);
          if (removedPending) {
            maybeCompleteActiveRun();
          }
          void scheduleFlush();
          return data;
        })(),
      );
    },

    enrichTargeted(tasks, cardByTaskId, opts) {
      return trackOp(
        (async () => {
          if (disposed || tasks.length === 0) return snapshotFor(tasks);
          await ensureLoaded();
          if (disposed) return snapshotFor(tasks);

          const refresh = opts?.refresh === true;
          const currentTime = now();
          const seenIds = new Set<string>();
          const stale: Array<{
            task: Task;
            prevEntry: CachedTaskEnrichment | undefined;
          }> = [];
          for (const task of tasks) {
            if (seenIds.has(task.id)) continue;
            seenIds.add(task.id);
            const cached = cache.get(task.id);
            if (
              isEnrichmentStale(task, cached, {
                now: currentTime,
                refresh,
                cardMeta: cardByTaskId.get(task.id),
                openTtlMs,
                closedTtlMs,
                recentClosedWindowMs,
              })
            ) {
              stale.push({ task, prevEntry: cached });
            }
          }
          stale.sort((a, b) => cmpTaskUpdatedDesc(a.task, b.task));

          if (stale.length === 0) {
            return snapshotFor(tasks);
          }

          let cursor = 0;
          const workerCount = Math.min(effectiveConcurrency, stale.length);
          const workers: Array<Promise<void>> = [];
          for (let w = 0; w < workerCount; w++) {
            workers.push(
              (async () => {
                while (!disposed) {
                  const idx = cursor;
                  cursor += 1;
                  if (idx >= stale.length) break;
                  const { task, prevEntry } = stale[idx];
                  const cardMeta = cardByTaskId.get(task.id);

                  while (!disposed) {
                    // Reuse an identical in-flight RPC without consuming a slot.
                    const existingInFlight = inFlightPromises.get(task.id);
                    const existingRev = inFlightRevisions.get(task.id);
                    if (existingInFlight !== undefined) {
                      if (
                        existingRev !== undefined &&
                        existingRev.updatedAt === task.updatedAt &&
                        existingRev.status === task.status
                      ) {
                        await existingInFlight;
                        break;
                      }
                      await existingInFlight;
                      continue;
                    }

                    // Skip if another concurrent call already updated this task.
                    const latestCached = cache.get(task.id);
                    if (
                      latestCached !== prevEntry &&
                      latestCached !== undefined &&
                      latestCached.updatedAt === task.updatedAt &&
                      latestCached.status === task.status
                    ) {
                      break;
                    }

                    const acquired = await acquireHighSlot();
                    if (!acquired) break;
                    let completedEnrich = false;
                    try {
                      if (disposed) break;
                      // Re-check after acquiring the slot to avoid duplicate RPCs.
                      if (inFlightPromises.has(task.id)) {
                        continue;
                      }
                      const afterSlotCached = cache.get(task.id);
                      if (
                        afterSlotCached !== prevEntry &&
                        afterSlotCached !== undefined &&
                        afterSlotCached.updatedAt === task.updatedAt &&
                        afterSlotCached.status === task.status
                      ) {
                        break;
                      }
                      if (pendingById.delete(task.id)) {
                        rebuildPendingOrder();
                      }
                      await enrichSingleTask(task, cardMeta, false);
                      completedEnrich = true;
                      break;
                    } finally {
                      releaseSlot();
                      if (completedEnrich) {
                        maybeCompleteActiveRun();
                      }
                    }
                  }
                }
              })(),
            );
          }
          await Promise.all(workers);
          if (!disposed && dirty) {
            void scheduleFlush();
          }
          return snapshotFor(tasks);
        })(),
      );
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      disposeController.abort(new Error("enrichment store disposed"));
      while (highWaiters.length > 0) {
        const waiter = highWaiters.shift()!;
        waiter(false);
      }
      pendingById.clear();
      pendingOrder = [];
      const resolve = resolveActiveRun;
      activeRunPromise = null;
      resolveActiveRun = null;
      resolve?.();
    },

    async whenIdle() {
      while (
        loadPromise !== null ||
        activeRunPromise !== null ||
        inFlightPromises.size > 0 ||
        activeBackgroundOps.size > 0 ||
        flushPromise !== null
      ) {
        if (loadPromise !== null) {
          await loadPromise;
        }
        if (activeRunPromise !== null) {
          await activeRunPromise;
        }
        if (inFlightPromises.size > 0) {
          await Promise.all([...inFlightPromises.values()]);
        }
        if (activeBackgroundOps.size > 0) {
          await Promise.allSettled([...activeBackgroundOps.values()]);
        }
        if (flushPromise !== null) {
          await flushPromise;
        }
      }
    },
  };
}

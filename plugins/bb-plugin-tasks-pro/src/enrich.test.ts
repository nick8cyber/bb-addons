import { describe, expect, it, vi } from "vitest";
import {
  CLOSED_ENRICH_TTL_MS,
  createRpcEnrichmentStore,
  deriveCommentEnrichment,
  deriveThreadEnrichment,
  ENRICH_CONCURRENCY,
  ENRICH_KV_CHUNK_MAX_BYTES,
  ENRICH_KV_KEY,
  isCompletionBody,
  isEnrichmentStale,
  OPEN_ENRICH_TTL_MS,
  parseStatusTarget,
  RECENT_CLOSED_WINDOW_MS,
  type CachedTaskEnrichment,
  type CardMetaLike,
  type EnrichmentKvStorage,
  type EnrichmentRpcClient,
  type TaskEnrichment,
} from "./enrich";
import type { Task, TaskComment, TaskThread } from "./tasks-contract";

const BASE_NOW = Date.parse("2026-12-18T12:00:00.000Z");

function makeTask(overrides: Partial<Task> = {}): Task {
  const id = overrides.id ?? "task_1";
  return {
    id,
    projectId: "proj_1",
    number: 1,
    key: "TST-1",
    title: "Test task",
    description: "",
    status: "in_progress",
    priority: "medium",
    dueDate: null,
    parentTaskId: null,
    position: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-18T11:00:00.000Z",
    labelIds: [],
    ...overrides,
  };
}

function makeComment(overrides: Partial<TaskComment> = {}): TaskComment {
  return {
    id: overrides.id ?? "c_1",
    taskId: overrides.taskId ?? "task_1",
    kind: "system",
    authorName: "system",
    presetName: null,
    threadId: null,
    body: "Status changed to Done",
    notifiedCount: 0,
    createdAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

function makeThread(
  overrides: Partial<Omit<TaskThread, "liveStatus">> & { liveStatus?: string } = {},
): Omit<TaskThread, "liveStatus"> & { liveStatus: string } {
  return {
    id: overrides.id ?? "tt_1",
    taskId: overrides.taskId ?? "task_1",
    threadId: overrides.threadId ?? "thr_mock_1",
    presetName: "default",
    title: "Worker",
    liveStatus: "working",
    attachedAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

interface KvOp {
  op: "get" | "set" | "delete" | "list";
  key: string;
}

class FakeKv implements EnrichmentKvStorage {
  readonly data = new Map<string, unknown>();
  readonly ops: KvOp[] = [];
  readonly maxBytes: number;
  failGet = false;
  failSet = false;
  onSet?: (key: string, value: unknown) => Promise<void> | void;

  constructor(maxBytes = 256 * 1024) {
    this.maxBytes = maxBytes;
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.ops.push({ op: "get", key });
    if (this.failGet) throw new Error("kv get failure");
    const val = this.data.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.ops.push({ op: "set", key });
    if (this.onSet) {
      await this.onSet(key, value);
    }
    if (this.failSet) throw new Error("kv set failure");
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (bytes > this.maxBytes) {
      throw new Error(`KV value too large: ${bytes} > ${this.maxBytes}`);
    }
    this.data.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.ops.push({ op: "delete", key });
    this.data.delete(key);
  }

  async list(prefix = ""): Promise<string[]> {
    this.ops.push({ op: "list", key: prefix });
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// T2: Pure enrichment functions

describe("T2 pure enrichment functions", () => {
  it("parseStatusTarget and isCompletionBody match status transition comments", () => {
    expect(parseStatusTarget("Status changed to Done by agent (thr_a)")).toBe("Done");
    expect(parseStatusTarget("Status changed to Canceled")).toBe("Canceled");
    expect(parseStatusTarget("Status changed to In Progress · dispatched to worker")).toBe(
      "In Progress",
    );
    expect(parseStatusTarget("Regular comment")).toBeNull();

    expect(isCompletionBody("Status changed to Done by agent (thr_a)")).toBe(true);
    expect(isCompletionBody("Status changed to Canceled by user")).toBe(true);
    expect(isCompletionBody("Status changed to In Review by agent (thr_a)")).toBe(false);
    expect(isCompletionBody("Not a status change")).toBe(false);
  });

  it("deriveCommentEnrichment handles empty, mixed, reopening after Done, and Canceled", () => {
    expect(deriveCommentEnrichment([])).toEqual({
      completedAt: null,
      lastStatusChangeAt: null,
      commentCount: 0,
    });

    const reopened = deriveCommentEnrichment([
      makeComment({
        id: "c1",
        body: "Status changed to In Progress by agent (thr_a)",
        createdAt: "2026-10-01T10:00:00Z",
      }),
      makeComment({
        id: "c2",
        kind: "user",
        body: "looks good",
        createdAt: "2026-10-02T10:00:00Z",
      }),
      makeComment({
        id: "c3",
        body: "Status changed to Done by agent (thr_b)",
        createdAt: "2026-10-05T10:00:00Z",
      }),
      makeComment({
        id: "c4",
        body: "Status changed to In Review by agent (thr_c)",
        createdAt: "2026-10-06T10:00:00Z",
      }),
    ]);
    expect(reopened).toEqual({
      completedAt: "2026-10-05T10:00:00Z",
      lastStatusChangeAt: "2026-10-06T10:00:00Z",
      commentCount: 4,
    });

    const canceled = deriveCommentEnrichment([
      makeComment({
        id: "c5",
        body: "Status changed to Canceled by agent (thr_d)",
        createdAt: "2026-10-03T10:00:00Z",
      }),
      makeComment({
        id: "c6",
        kind: "agent",
        body: "closing out",
        createdAt: "2026-10-04T10:00:00Z",
      }),
    ]);
    expect(canceled).toEqual({
      completedAt: "2026-10-03T10:00:00Z",
      lastStatusChangeAt: "2026-10-03T10:00:00Z",
      commentCount: 2,
    });
  });

  it("deriveThreadEnrichment filters invalid liveStatus and sorts attachedAt DESC, id DESC", () => {
    const result = deriveThreadEnrichment([
      makeThread({ id: "tt_a", liveStatus: "working", attachedAt: "2026-12-10T10:00:00Z" }),
      makeThread({ id: "tt_b", liveStatus: "starting", attachedAt: "2026-12-10T10:00:00Z" }),
      makeThread({ id: "tt_c", liveStatus: "completed", attachedAt: "2026-12-12T10:00:00Z" }),
      makeThread({ id: "tt_d", liveStatus: "working", attachedAt: "2026-12-11T10:00:00Z" }),
      makeThread({ id: "tt_bad", liveStatus: "unknown_state", attachedAt: "2026-12-18T10:00:00Z" }),
      makeThread({ id: "tt_e", liveStatus: "failed", attachedAt: "2026-12-09T10:00:00Z" }),
    ]);

    expect(result.threadCount).toBe(5);
    // Active subset preserves attachedAt DESC, id DESC order
    expect(result.activeThreads.map((t) => t.id)).toEqual(["tt_d", "tt_b", "tt_a"]);
  });

  it("uses cardMeta attachmentCount for top-level tasks (0 listAttachments RPCs) and listAttachments for subtasks", async () => {
    const kv = new FakeKv();
    const listAttachments = vi.fn(async (taskId: string) =>
      taskId === "sub_1" ? [{ id: "att_1" }, { id: "att_2" }] : [],
    );
    const rpc: EnrichmentRpcClient = {
      listComments: vi.fn(async () => []),
      listTaskThreads: vi.fn(async () => []),
      listAttachments,
    };
    const store = createRpcEnrichmentStore({ rpc, kv, now: () => BASE_NOW });
    const top = makeTask({ id: "top_1", parentTaskId: null });
    const sub = makeTask({ id: "sub_1", parentTaskId: "top_1" });
    const cards = new Map<string, CardMetaLike>([
      ["top_1", { attachmentCount: 4, activeThreads: [] }],
    ]);

    const enriched = await store.syncTasks([top, sub], cards);

    expect(enriched.get("top_1")?.attachmentCount).toBe(4);
    expect(enriched.get("sub_1")?.attachmentCount).toBe(2);
    expect(listAttachments).toHaveBeenCalledTimes(1);
    expect(listAttachments).toHaveBeenCalledWith("sub_1", expect.any(AbortSignal));
  });
});

// ---------------------------------------------------------------------------
// T3: Freshness rules & bb.storage.kv persistence / chunking

describe("T3 freshness rules (isEnrichmentStale)", () => {
  const emptyData: TaskEnrichment = {
    completedAt: null,
    lastStatusChangeAt: null,
    commentCount: 0,
    threadCount: 0,
    activeThreads: [],
    attachmentCount: 0,
  };

  function cached(overrides: Partial<CachedTaskEnrichment> = {}): CachedTaskEnrichment {
    return {
      updatedAt: "2026-12-10T10:00:00.000Z",
      status: "done",
      fetchedAt: BASE_NOW - 10_000,
      data: emptyData,
      ...overrides,
    };
  }

  it("marks missing, updatedAt-changed, or status-changed tasks stale regardless of TTL/refresh", () => {
    const t = makeTask({
      status: "done",
      updatedAt: "2026-12-10T10:00:00.000Z",
    });
    expect(isEnrichmentStale(t, undefined, { now: BASE_NOW })).toBe(true);
    expect(
      isEnrichmentStale(
        t,
        cached({ updatedAt: "2026-12-09T10:00:00.000Z", fetchedAt: BASE_NOW }),
        { now: BASE_NOW, refresh: false },
      ),
    ).toBe(true);
    expect(
      isEnrichmentStale(
        t,
        cached({ status: "in_progress", fetchedAt: BASE_NOW }),
        { now: BASE_NOW, refresh: false },
      ),
    ).toBe(true);
  });

  it("applies 30s TTL and immediate refresh to open, recently updated, invalid-date, and active-thread tasks", () => {
    const open = makeTask({ status: "in_progress", updatedAt: "2026-12-01T10:00:00.000Z" });
    const openCached = cached({ status: "in_progress", updatedAt: open.updatedAt, fetchedAt: BASE_NOW - 10_000 });
    expect(isEnrichmentStale(open, openCached, { now: BASE_NOW })).toBe(false);
    expect(isEnrichmentStale(open, openCached, { now: BASE_NOW, refresh: true })).toBe(true);
    expect(
      isEnrichmentStale(
        open,
        { ...openCached, fetchedAt: BASE_NOW - OPEN_ENRICH_TTL_MS },
        { now: BASE_NOW },
      ),
    ).toBe(true);

    // Closed task updated within 24h is hot
    const recentClosed = makeTask({
      status: "done",
      updatedAt: new Date(BASE_NOW - RECENT_CLOSED_WINDOW_MS + 60_000).toISOString(),
    });
    const recentCached = cached({
      status: "done",
      updatedAt: recentClosed.updatedAt,
      fetchedAt: BASE_NOW - 10_000,
    });
    expect(isEnrichmentStale(recentClosed, recentCached, { now: BASE_NOW })).toBe(false);
    expect(isEnrichmentStale(recentClosed, recentCached, { now: BASE_NOW, refresh: true })).toBe(true);

    // Unparseable updatedAt is treated as hot
    const badDate = makeTask({ status: "done", updatedAt: "invalid-date" });
    expect(
      isEnrichmentStale(
        badDate,
        cached({ status: "done", updatedAt: "invalid-date", fetchedAt: BASE_NOW - 10_000 }),
        { now: BASE_NOW, refresh: true },
      ),
    ).toBe(true);

    // Old closed task with active thread in cardMeta or in cache is hot
    const oldClosed = makeTask({ status: "done", updatedAt: "2026-12-01T10:00:00.000Z" });
    const oldCached = cached({
      status: "done",
      updatedAt: oldClosed.updatedAt,
      fetchedAt: BASE_NOW - 10_000,
    });
    const active = makeThread({ liveStatus: "working" }) as TaskThread;
    expect(
      isEnrichmentStale(oldClosed, oldCached, {
        now: BASE_NOW,
        refresh: true,
        cardMeta: { activeThreads: [active] },
      }),
    ).toBe(true);
    expect(
      isEnrichmentStale(
        oldClosed,
        { ...oldCached, data: { ...emptyData, activeThreads: [active] } },
        { now: BASE_NOW, refresh: true },
      ),
    ).toBe(true);
  });

  it("applies 6h TTL to old closed tasks and ignores refresh: true before 6h", () => {
    const oldClosed = makeTask({
      status: "canceled",
      updatedAt: new Date(BASE_NOW - RECENT_CLOSED_WINDOW_MS - 1_000).toISOString(),
    });
    const entry = cached({
      status: "canceled",
      updatedAt: oldClosed.updatedAt,
      fetchedAt: BASE_NOW - CLOSED_ENRICH_TTL_MS + 1_000,
    });
    expect(isEnrichmentStale(oldClosed, entry, { now: BASE_NOW, refresh: false })).toBe(false);
    expect(isEnrichmentStale(oldClosed, entry, { now: BASE_NOW, refresh: true })).toBe(false);
    expect(
      isEnrichmentStale(
        oldClosed,
        { ...entry, fetchedAt: BASE_NOW - CLOSED_ENRICH_TTL_MS },
        { now: BASE_NOW, refresh: false },
      ),
    ).toBe(true);
  });
});

describe("T3 KV persistence, pruning, chunking, and resilience", () => {
  it("persists to enrichment_v1, reloads lazily single-flight across restarts, and prunes deleted tasks", async () => {
    let clock = BASE_NOW;
    const kv = new FakeKv();
    const listComments = vi.fn(async (taskId: string) => [
      makeComment({ taskId, body: "Status changed to Done", createdAt: "2026-12-01T10:00:00Z" }),
    ]);
    const rpc: EnrichmentRpcClient = {
      listComments,
      listTaskThreads: vi.fn(async () => []),
      listAttachments: vi.fn(async () => []),
    };

    const t1 = makeTask({ id: "t1", status: "done", updatedAt: "2026-12-01T10:00:00Z" });
    const t2 = makeTask({ id: "t2", status: "done", updatedAt: "2026-12-02T10:00:00Z" });
    const store1 = createRpcEnrichmentStore({ rpc, kv, now: () => clock });
    const res1 = await store1.syncTasks([t1, t2], new Map());
    expect(res1.get("t1")?.completedAt).toBe("2026-12-01T10:00:00Z");
    expect(listComments).toHaveBeenCalledTimes(2);
    expect(kv.data.has(ENRICH_KV_KEY)).toBe(true);

    // Restart with a brand-new store instance; concurrent calls load KV once and issue 0 RPCs
    listComments.mockClear();
    kv.ops.length = 0;
    const store2 = createRpcEnrichmentStore({ rpc, kv, now: () => clock });
    const [a, b] = await Promise.all([
      store2.syncTasks([t1, t2], new Map()),
      store2.syncTasks([t1, t2], new Map()),
    ]);
    expect(a.get("t1")?.commentCount).toBe(1);
    expect(b.get("t2")?.commentCount).toBe(1);
    expect(listComments).toHaveBeenCalledTimes(0);
    expect(kv.ops.filter((o) => o.op === "get" && o.key === ENRICH_KV_KEY)).toHaveLength(1);

    // Pruning: t2 removed from listAllTasks is deleted from KV
    await store2.syncTasks([t1], new Map());
    const stored = kv.data.get(ENRICH_KV_KEY) as {
      version: number;
      entries: Record<string, CachedTaskEnrichment>;
    };
    expect(Object.keys(stored.entries)).toEqual(["t1"]);
  });

  it("chunks deterministically under chunkMaxBytes with strict write order (chunks -> manifest -> delete) and collapses cleanly back to single-key", async () => {
    const kv = new FakeKv(256 * 1024);
    const rpc: EnrichmentRpcClient = {
      listComments: vi.fn(async () => []),
      listTaskThreads: vi.fn(async () => []),
      listAttachments: vi.fn(async () => []),
    };

    // Use a small chunkMaxBytes so 6 tasks split into >= 3 chunks
    const chunkMaxBytes = 550;
    const tasks = Array.from({ length: 6 }, (_, i) =>
      makeTask({
        id: `task_${String(i).padStart(2, "0")}`,
        status: "done",
        updatedAt: `2026-12-0${i + 1}T10:00:00.000Z`,
      }),
    );

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      chunkMaxBytes,
      flushBatch: 100, // flush once at pass end to inspect clean op sequence
    });

    await store.syncTasks(tasks, new Map());

    const manifest = kv.data.get(ENRICH_KV_KEY) as { version: number; chunkCount: number };
    expect(manifest.version).toBe(1);
    expect(manifest.chunkCount).toBeGreaterThanOrEqual(3);

    // Every chunk strictly <= chunkMaxBytes UTF-8
    for (let i = 0; i < manifest.chunkCount; i++) {
      const chunkKey = `${ENRICH_KV_KEY}:chunk:${i}`;
      const chunkVal = kv.data.get(chunkKey);
      expect(chunkVal).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(chunkVal), "utf8")).toBeLessThanOrEqual(
        chunkMaxBytes,
      );
    }

    // Verify strict write order: all chunk sets precede manifest set
    const writeOps = kv.ops.filter((o) => o.op === "set" || o.op === "delete");
    const manifestIdx = writeOps.findIndex(
      (o) => o.op === "set" && o.key === ENRICH_KV_KEY,
    );
    expect(manifestIdx).toBe(manifest.chunkCount);
    for (let i = 0; i < manifest.chunkCount; i++) {
      expect(writeOps[i]).toEqual({ op: "set", key: `${ENRICH_KV_KEY}:chunk:${i}` });
    }

    // Reload from chunks in a fresh store (0 RPCs)
    const listCommentsSpy = rpc.listComments as ReturnType<typeof vi.fn>;
    listCommentsSpy.mockClear();
    const restarted = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      chunkMaxBytes,
    });
    const reloaded = await restarted.syncTasks(tasks, new Map());
    expect(reloaded.size).toBe(6);
    expect(listCommentsSpy).toHaveBeenCalledTimes(0);

    // Shrink from >=3 chunks to fewer chunks: verify chunks -> manifest -> delete stale chunks
    kv.ops.length = 0;
    await restarted.syncTasks(tasks.slice(0, 4), new Map());
    const shrinkManifest = kv.data.get(ENRICH_KV_KEY) as { version: number; chunkCount: number };
    expect(shrinkManifest.chunkCount).toBeLessThan(manifest.chunkCount);
    const shrinkOps = kv.ops.filter((o) => o.op === "set" || o.op === "delete");
    const shrinkManifestIdx = shrinkOps.findIndex(
      (o) => o.op === "set" && o.key === ENRICH_KV_KEY,
    );
    const firstDeleteIdx = shrinkOps.findIndex((o) => o.op === "delete");
    expect(shrinkManifestIdx).toBeGreaterThan(0);
    expect(firstDeleteIdx).toBeGreaterThan(shrinkManifestIdx);

    // Shrink further to single-key mode: verify ENRICH_KV_KEY written BEFORE old chunks deleted
    kv.ops.length = 0;
    await restarted.syncTasks(tasks.slice(0, 1), new Map());
    const singleOps = kv.ops.filter((o) => o.op === "set" || o.op === "delete");
    expect(singleOps[0]).toEqual({ op: "set", key: ENRICH_KV_KEY });
    expect(singleOps.slice(1).every((o) => o.op === "delete")).toBe(true);
    expect([...kv.data.keys()].filter((k) => k.startsWith(`${ENRICH_KV_KEY}:chunk:`))).toEqual([]);
  });

  it("enforces the real 200 KiB threshold against a 256 KiB KV host cap", async () => {
    const kv = new FakeKv(256 * 1024);
    const activeThread = makeThread({
      title: "x".repeat(300),
      liveStatus: "working",
    }) as TaskThread;
    const rpc: EnrichmentRpcClient = {
      listComments: vi.fn(async () => []),
      listTaskThreads: vi.fn(async () => [activeThread]),
      listAttachments: vi.fn(async () => []),
    };
    // ~450 tasks * ~550 bytes > 200 KiB -> forces chunking without exceeding 256 KiB per key
    const tasks = Array.from({ length: 450 }, (_, i) =>
      makeTask({
        id: `task_large_${String(i).padStart(4, "0")}`,
        status: "done",
        updatedAt: "2026-12-01T10:00:00.000Z",
      }),
    );
    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      concurrency: 50,
      flushBatch: 500,
    });
    await store.syncTasks(tasks, new Map());
    const root = kv.data.get(ENRICH_KV_KEY) as { version: number; chunkCount: number };
    expect(root.chunkCount).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < root.chunkCount; i++) {
      const bytes = Buffer.byteLength(
        JSON.stringify(kv.data.get(`${ENRICH_KV_KEY}:chunk:${i}`)),
        "utf8",
      );
      expect(bytes).toBeLessThanOrEqual(ENRICH_KV_CHUNK_MAX_BYTES);
    }
  });

  it("survives missing/corrupt chunks, invalid entries, and KV errors without throwing", async () => {
    const kv = new FakeKv();
    kv.data.set(ENRICH_KV_KEY, { version: 1, chunkCount: 3 });
    kv.data.set(`${ENRICH_KV_KEY}:chunk:0`, {
      version: 1,
      entries: {
        t_good: {
          updatedAt: "2026-12-01T10:00:00.000Z",
          status: "done",
          fetchedAt: BASE_NOW,
          data: {
            completedAt: "2026-12-01T10:00:00.000Z",
            lastStatusChangeAt: "2026-12-01T10:00:00.000Z",
            commentCount: 2,
            threadCount: 1,
            activeThreads: [],
            attachmentCount: 0,
          },
        },
        t_corrupt: { broken: true },
      },
    });
    // chunk:1 is missing, chunk:2 is malformed
    kv.data.set(`${ENRICH_KV_KEY}:chunk:2`, "not-an-object");

    const warn = vi.fn();
    const listComments = vi.fn(async () => []);
    const rpc: EnrichmentRpcClient = {
      listComments,
      listTaskThreads: vi.fn(async () => []),
      listAttachments: vi.fn(async () => []),
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      log: { warn },
      now: () => BASE_NOW,
    });

    const tGood = makeTask({ id: "t_good", status: "done", updatedAt: "2026-12-01T10:00:00.000Z" });
    const tBad = makeTask({ id: "t_corrupt", status: "done", updatedAt: "2026-12-01T10:00:00.000Z" });
    const res = await store.syncTasks([tGood, tBad], new Map());
    expect(res.get("t_good")?.commentCount).toBe(2);
    expect(res.get("t_corrupt")?.commentCount).toBe(0);
    // Only t_corrupt had to be re-fetched
    expect(listComments).toHaveBeenCalledTimes(1);

    // KV write failure logs warn and keeps in-memory cache working
    kv.failSet = true;
    const tNew = makeTask({ id: "t_new", status: "todo", updatedAt: "2026-12-18T11:00:00.000Z" });
    const res2 = await store.syncTasks([tGood, tBad, tNew], new Map());
    expect(res2.has("t_new")).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  it("flushes in batches every flushBatch updates during a pass", async () => {
    const kv = new FakeKv();
    const rpc: EnrichmentRpcClient = {
      listComments: vi.fn(async () => []),
      listTaskThreads: vi.fn(async () => []),
      listAttachments: vi.fn(async () => []),
    };
    const tasks = Array.from({ length: 7 }, (_, i) =>
      makeTask({ id: `t_${i}`, updatedAt: `2026-12-0${i + 1}T10:00:00.000Z` }),
    );
    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      concurrency: 1,
      flushBatch: 3,
    });
    await store.syncTasks(tasks, new Map());
    const rootWrites = kv.ops.filter((o) => o.op === "set" && o.key === ENRICH_KV_KEY);
    // Batch at 3, batch at 6, final flush at 7
    expect(rootWrites.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// T4: Storm protection, ordering, timeout, SYNC_BUDGET_MS, dispose, degradation

describe("T4 storm protection, ordering, timeout, budget, and dispose", () => {
  it("traverses stale tasks strictly in updatedAt DESC, id DESC order with peak concurrency <= 6", async () => {
    const kv = new FakeKv();
    const startOrder: string[] = [];
    let inFlight = 0;
    let peak = 0;

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId) => {
        startOrder.push(taskId);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 8));
        inFlight -= 1;
        return [];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const tasks: Task[] = [
      makeTask({ id: "t_old", updatedAt: "2026-12-01T10:00:00.000Z" }),
      makeTask({ id: "t_tie_a", updatedAt: "2026-12-15T10:00:00.000Z" }),
      makeTask({ id: "t_tie_z", updatedAt: "2026-12-15T10:00:00.000Z" }),
      makeTask({ id: "t_newest", updatedAt: "2026-12-18T11:59:00.000Z" }),
      ...Array.from({ length: 14 }, (_, i) =>
        makeTask({
          id: `t_mid_${String(i).padStart(2, "0")}`,
          updatedAt: `2026-12-10T${String(i).padStart(2, "0")}:00:00.000Z`,
        }),
      ),
    ];

    const store = createRpcEnrichmentStore({ rpc, kv, now: () => BASE_NOW });
    const res = await store.syncTasks(tasks, new Map());

    expect(res.size).toBe(tasks.length);
    expect(peak).toBeLessThanOrEqual(ENRICH_CONCURRENCY);
    expect(peak).toBe(ENRICH_CONCURRENCY);
    expect(startOrder.slice(0, 3)).toEqual(["t_newest", "t_tie_z", "t_tie_a"]);
    expect(startOrder[startOrder.length - 1]).toBe("t_old");
  });

  it("aborts hanging RPC via AbortSignal timeout, logs warn, continues queue, and preserves prior valid cache", async () => {
    let clock = BASE_NOW;
    const kv = new FakeKv();
    const warn = vi.fn();
    let failT1 = false;
    let sawAbortedSignal = false;

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId, signal) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        if (taskId === "t_hang") {
          return new Promise<TaskComment[]>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              sawAbortedSignal = true;
              reject(signal.reason ?? new Error("aborted"));
            });
          });
        }
        if (taskId === "t_cached" && failT1) {
          throw new Error("transient rpc failure");
        }
        return [makeComment({ taskId, body: "Status changed to In Progress" })];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      log: { warn },
      now: () => clock,
      rpcTimeoutMs: 40,
      syncBudgetMs: 2_000,
    });

    const tCached = makeTask({ id: "t_cached", status: "in_progress" });
    const tHang = makeTask({ id: "t_hang", status: "in_progress" });
    const tOk = makeTask({ id: "t_ok", status: "in_progress" });

    // Initial pass: t_cached and t_ok succeed; t_hang times out and degrades (no partial entry)
    const first = await store.syncTasks([tCached, tHang, tOk], new Map());
    expect(sawAbortedSignal).toBe(true);
    expect(first.get("t_cached")?.commentCount).toBe(1);
    expect(first.get("t_ok")?.commentCount).toBe(1);
    expect(first.has("t_hang")).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("t_hang"));

    // Second pass after open TTL expires: t_cached RPC fails, but prior valid cache entry is preserved
    clock += OPEN_ENRICH_TTL_MS + 1_000;
    failT1 = true;
    const second = await store.syncTasks([tCached, tOk], new Map());
    expect(second.get("t_cached")?.commentCount).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("t_cached"));
  });

  it("shares a single-flight background pass across concurrent syncTasks calls and returns within syncBudgetMs while warming tail in background", async () => {
    const kv = new FakeKv();
    const slowGate = deferred<void>();
    const callsByTask = new Map<string, number>();

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId) => {
        callsByTask.set(taskId, (callsByTask.get(taskId) ?? 0) + 1);
        if (taskId === "t_archive") {
          await slowGate.promise;
        }
        return [
          makeComment({
            taskId,
            body: "Status changed to Done",
            createdAt: "2026-12-17T10:00:00.000Z",
          }),
        ];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      syncBudgetMs: 60,
    });

    const tFresh = makeTask({ id: "t_fresh", updatedAt: "2026-12-18T11:00:00.000Z" });
    const tArchive = makeTask({ id: "t_archive", updatedAt: "2026-11-01T10:00:00.000Z" });

    // Two concurrent calls share single-flight pass and both return within budget
    const start = Date.now();
    const [r1, r2] = await Promise.all([
      store.syncTasks([tFresh, tArchive], new Map()),
      store.syncTasks([tFresh, tArchive], new Map()),
    ]);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(500);
    expect(r1.get("t_fresh")?.completedAt).toBe("2026-12-17T10:00:00.000Z");
    expect(r2.get("t_fresh")?.completedAt).toBe("2026-12-17T10:00:00.000Z");
    expect(r1.has("t_archive")).toBe(false);
    expect(callsByTask.get("t_fresh")).toBe(1);
    expect(callsByTask.get("t_archive")).toBe(1);

    // Let background worker finish archival task and persist to KV
    slowGate.resolve();
    await store.whenIdle();

    const r3 = await store.syncTasks([tFresh, tArchive], new Map());
    expect(r3.get("t_archive")?.completedAt).toBe("2026-12-17T10:00:00.000Z");
    expect(callsByTask.get("t_archive")).toBe(1); // served from cache
    const persisted = kv.data.get(ENRICH_KV_KEY) as {
      entries: Record<string, CachedTaskEnrichment>;
    };
    expect(persisted.entries.t_archive).toBeDefined();
  });

  it("dispose() aborts in-flight RPCs, stops pending queue, and prevents KV writes", async () => {
    const kv = new FakeKv();
    const started = deferred<void>();
    let aborted = false;

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId, signal) => {
        if (taskId === "t_1") {
          started.resolve();
          return new Promise<TaskComment[]>((_res, rej) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              rej(new Error("aborted"));
            });
          });
        }
        return [];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      concurrency: 1,
      syncBudgetMs: 5_000,
    });

    const t1 = makeTask({ id: "t_1", updatedAt: "2026-12-18T11:00:00.000Z" });
    const t2 = makeTask({ id: "t_2", updatedAt: "2026-12-17T11:00:00.000Z" });

    const syncPromise = store.syncTasks([t1, t2], new Map());
    await started.promise;
    store.dispose();
    await syncPromise;
    await store.whenIdle();

    expect(aborted).toBe(true);
    expect(kv.ops.filter((o) => o.op === "set" || o.op === "delete")).toEqual([]);
  });

  it("waits for and flushes new tasks that start while finalize() is flushing KV", async () => {
    const kv = new FakeKv();
    const firstFlushStarted = deferred<void>();
    const firstFlushRelease = deferred<void>();
    const t2Started = deferred<void>();
    const t2Release = deferred<void>();
    let kvSetCount = 0;

    kv.onSet = async (key) => {
      if (key === ENRICH_KV_KEY) {
        kvSetCount += 1;
        if (kvSetCount === 1) {
          firstFlushStarted.resolve();
          await firstFlushRelease.promise;
        }
      }
    };

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId) => {
        if (taskId === "t_2") {
          t2Started.resolve();
          await t2Release.promise;
          return [
            makeComment({
              taskId,
              body: "Status changed to Done",
              createdAt: "2026-12-18T11:30:00.000Z",
            }),
          ];
        }
        return [
          makeComment({
            taskId,
            body: "Status changed to In Progress",
            createdAt: "2026-12-18T10:30:00.000Z",
          }),
        ];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      concurrency: 2,
      syncBudgetMs: 5_000,
    });

    const t1 = makeTask({ id: "t_1", updatedAt: "2026-12-18T10:00:00.000Z" });
    const t2 = makeTask({
      id: "t_2",
      status: "done",
      updatedAt: "2026-12-18T11:30:00.000Z",
    });

    // Run 1 reaches finalize() and pauses inside kv.set
    const sync1Promise = store.syncTasks([t1], new Map());
    await firstFlushStarted.promise;

    // Run 2 arrives during finalize(); t_2 is popped into activeWorkers
    let sync2Resolved = false;
    const sync2Promise = store.syncTasks([t1, t2], new Map()).then((res) => {
      sync2Resolved = true;
      return res;
    });
    await t2Started.promise;

    // Releasing run 1's kv.set must NOT prematurely resolve activeRunPromise while t_2 is active
    firstFlushRelease.resolve();
    await new Promise((r) => setTimeout(r, 25));
    expect(sync2Resolved).toBe(false);

    // Once t_2 finishes, sync2 gets enriched t_2 and final KV flush persists both tasks
    t2Release.resolve();
    const [, sync2Result] = await Promise.all([sync1Promise, sync2Promise]);
    expect(sync2Result.get("t_2")?.commentCount).toBe(1);
    expect(sync2Result.get("t_2")?.completedAt).toBe("2026-12-18T11:30:00.000Z");

    const persisted = kv.data.get(ENRICH_KV_KEY) as {
      entries: Record<string, CachedTaskEnrichment>;
    };
    expect(persisted.entries.t_1).toBeDefined();
    expect(persisted.entries.t_2).toBeDefined();
    expect(persisted.entries.t_2.data.completedAt).toBe(
      "2026-12-18T11:30:00.000Z",
    );
  });

  it("syncTasks waits for both queued workers and reused in-flight enrichTargeted tasks within budget", async () => {
    const kv = new FakeKv();
    const subStarted = deferred<void>();
    const subRelease = deferred<void>();
    const rootDone = deferred<void>();
    const commentCalls = new Map<string, number>();

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId) => {
        commentCalls.set(taskId, (commentCalls.get(taskId) ?? 0) + 1);
        if (taskId === "t_sub") {
          subStarted.resolve();
          await subRelease.promise;
          return [makeComment({ taskId, body: "Subtask comment" })];
        }
        rootDone.resolve();
        return [makeComment({ taskId, body: "Root comment" })];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [{ id: "att_1" }],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      concurrency: 2,
      syncBudgetMs: 5_000,
    });

    const tRoot = makeTask({
      id: "t_root",
      parentTaskId: null,
      updatedAt: "2026-12-18T11:00:00.000Z",
    });
    const tSub = makeTask({
      id: "t_sub",
      parentTaskId: "t_root",
      updatedAt: "2026-12-18T11:05:00.000Z",
    });

    const targetedPromise = store.enrichTargeted([tSub], new Map());
    await subStarted.promise;

    let syncResolved = false;
    const syncPromise = store.syncTasks([tRoot, tSub], new Map()).then((res) => {
      syncResolved = true;
      return res;
    });
    await rootDone.promise;
    await new Promise((r) => setTimeout(r, 25));

    // t_root finished, but t_sub is still in-flight from enrichTargeted: syncTasks must wait
    expect(syncResolved).toBe(false);

    subRelease.resolve();
    const [syncResult] = await Promise.all([syncPromise, targetedPromise]);
    expect(syncResult.get("t_root")?.commentCount).toBe(1);
    expect(syncResult.get("t_sub")?.commentCount).toBe(1);
    expect(syncResult.get("t_sub")?.attachmentCount).toBe(1);
    expect(commentCalls.get("t_sub")).toBe(1);
  });

  it("whenIdle() loops until targeted enrichment and its trailing KV flush both settle", async () => {
    const kv = new FakeKv();
    const rpcStarted = deferred<void>();
    const rpcRelease = deferred<void>();
    const flushStarted = deferred<void>();
    const flushRelease = deferred<void>();

    kv.onSet = async (key) => {
      if (key === ENRICH_KV_KEY) {
        flushStarted.resolve();
        await flushRelease.promise;
      }
    };

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId) => {
        rpcStarted.resolve();
        await rpcRelease.promise;
        return [makeComment({ taskId, body: "Targeted" })];
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
    });

    const tSub = makeTask({
      id: "t_sub",
      parentTaskId: "t_root",
      updatedAt: "2026-12-18T11:00:00.000Z",
    });

    const targetedPromise = store.enrichTargeted([tSub], new Map());
    await rpcStarted.promise;

    let idleResolved = false;
    const idlePromise = store.whenIdle().then(() => {
      idleResolved = true;
    });

    // Release RPC: inFlightPromises clears, then enrichTargeted triggers scheduleFlush()
    rpcRelease.resolve();
    await flushStarted.promise;
    await new Promise((r) => setTimeout(r, 25));
    expect(idleResolved).toBe(false);

    flushRelease.resolve();
    await Promise.all([idlePromise, targetedPromise]);
    expect(idleResolved).toBe(true);
    const persisted = kv.data.get(ENRICH_KV_KEY) as {
      entries: Record<string, CachedTaskEnrichment>;
    };
    expect(persisted.entries.t_sub?.data.commentCount).toBe(1);
  });

  it("caps peak concurrent RPC tasks at <= 6 across simultaneous syncTasks, two enrichTargeted calls, and subtask recordTaskDetail, prioritizing targeted work", async () => {
    const kv = new FakeKv();
    const activeTasks = new Set<string>();
    let peak = 0;
    const startedOrder: string[] = [];

    const enterTask = (taskId: string) => {
      if (!activeTasks.has(taskId)) {
        startedOrder.push(taskId);
      }
      activeTasks.add(taskId);
      peak = Math.max(peak, activeTasks.size);
    };
    const leaveTask = (taskId: string) => {
      activeTasks.delete(taskId);
    };

    const rpc: EnrichmentRpcClient = {
      listComments: async (taskId) => {
        enterTask(taskId);
        await new Promise((r) => setTimeout(r, 15));
        leaveTask(taskId);
        return [makeComment({ taskId, body: "Status changed to In Progress" })];
      },
      listTaskThreads: async () => [],
      listAttachments: async (taskId) => {
        // Subtask recordTaskDetail only calls listAttachments (no listComments).
        if (taskId.startsWith("detail_sub_")) {
          enterTask(taskId);
          await new Promise((r) => setTimeout(r, 15));
          leaveTask(taskId);
        }
        return [{ id: `att_${taskId}` }];
      },
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      syncBudgetMs: 5_000,
    });

    const bgTasks = Array.from({ length: 12 }, (_, i) =>
      makeTask({
        id: `bg_${String(i).padStart(2, "0")}`,
        updatedAt: `2026-12-10T${String(12 - i).padStart(2, "0")}:00:00.000Z`,
      }),
    );
    const targetedA = Array.from({ length: 6 }, (_, i) =>
      makeTask({
        id: `tgt_a_${i}`,
        parentTaskId: "parent_a",
        updatedAt: `2026-12-18T10:0${i}:00.000Z`,
      }),
    );
    const targetedB = Array.from({ length: 6 }, (_, i) =>
      makeTask({
        id: `tgt_b_${i}`,
        parentTaskId: "parent_b",
        updatedAt: `2026-12-18T11:0${i}:00.000Z`,
      }),
    );
    const detailSub1 = makeTask({
      id: "detail_sub_1",
      parentTaskId: "parent_c",
      updatedAt: "2026-12-18T11:30:00.000Z",
    });
    const detailSub2 = makeTask({
      id: "detail_sub_2",
      parentTaskId: "parent_c",
      updatedAt: "2026-12-18T11:31:00.000Z",
    });

    const [bgRes, tgtARes, tgtBRes, detail1, detail2] = await Promise.all([
      store.syncTasks(bgTasks, new Map()),
      store.enrichTargeted(targetedA, new Map()),
      store.enrichTargeted(targetedB, new Map()),
      store.recordTaskDetail(detailSub1, [], [], undefined),
      store.recordTaskDetail(detailSub2, [], [], undefined),
    ]);
    await store.whenIdle();

    expect(peak).toBeLessThanOrEqual(ENRICH_CONCURRENCY);
    expect(peak).toBe(ENRICH_CONCURRENCY);
    expect(bgRes.size).toBe(12);
    expect(tgtARes.size).toBe(6);
    expect(tgtBRes.size).toBe(6);
    expect(detail1?.attachmentCount).toBe(1);
    expect(detail2?.attachmentCount).toBe(1);

    // Targeted/detail tasks must run ahead of queued tail background tasks (bg_06..bg_11).
    const lastTargetedIdx = Math.max(
      ...targetedA.map((t) => startedOrder.indexOf(t.id)),
      ...targetedB.map((t) => startedOrder.indexOf(t.id)),
      startedOrder.indexOf(detailSub1.id),
      startedOrder.indexOf(detailSub2.id),
    );
    const firstTailBgIdx = Math.min(
      ...bgTasks.slice(6).map((t) => startedOrder.indexOf(t.id)),
    );
    expect(lastTargetedIdx).toBeLessThan(firstTailBgIdx);
  });

  it("recordTaskDetail and enrichTargeted return without waiting on slow KV flush, while whenIdle waits for KV", async () => {
    const kv = new FakeKv();
    const flushStarted = deferred<void>();
    const flushRelease = deferred<void>();
    kv.onSet = async (key) => {
      if (key === ENRICH_KV_KEY) {
        flushStarted.resolve();
        await flushRelease.promise;
      }
    };

    const rpc: EnrichmentRpcClient = {
      listComments: vi.fn(async (taskId) => [
        makeComment({ taskId, body: "Subtask comment" }),
      ]),
      listTaskThreads: vi.fn(async () => []),
      listAttachments: vi.fn(async () => [{ id: "att_1" }]),
    };

    const store = createRpcEnrichmentStore({ rpc, kv, now: () => BASE_NOW });
    const rootTask = makeTask({ id: "t_root", parentTaskId: null });
    const subTask = makeTask({ id: "t_sub", parentTaskId: "t_root" });

    const detailResult = await store.recordTaskDetail(
      rootTask,
      [makeComment({ taskId: "t_root", body: "Detail comment" })],
      [],
      { attachmentCount: 2, activeThreads: [] },
    );
    const targetedResult = await store.enrichTargeted([subTask], new Map());

    // Both resolved immediately while KV flush is still paused
    await flushStarted.promise;
    expect(detailResult?.commentCount).toBe(1);
    expect(detailResult?.attachmentCount).toBe(2);
    expect(targetedResult.get("t_sub")?.commentCount).toBe(1);
    expect(targetedResult.get("t_sub")?.attachmentCount).toBe(1);

    let idleDone = false;
    const idlePromise = store.whenIdle().then(() => {
      idleDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(idleDone).toBe(false);

    flushRelease.resolve();
    await idlePromise;
    expect(idleDone).toBe(true);
    const persisted = kv.data.get(ENRICH_KV_KEY) as {
      entries: Record<string, CachedTaskEnrichment>;
    };
    expect(persisted.entries.t_root?.data.commentCount).toBe(1);
    expect(persisted.entries.t_sub?.data.attachmentCount).toBe(1);
  });

  it("skips redundant KV rewrites when re-fetching an unchanged hot task, and writes once content changes", async () => {
    let clock = BASE_NOW;
    const kv = new FakeKv();
    let comments: TaskComment[] = [
      makeComment({ taskId: "t_open", body: "Initial comment" }),
    ];
    const listComments = vi.fn(async () => comments);
    const rpc: EnrichmentRpcClient = {
      listComments,
      listTaskThreads: vi.fn(async () => []),
      listAttachments: vi.fn(async () => []),
    };

    const store = createRpcEnrichmentStore({ rpc, kv, now: () => clock });
    const openTask = makeTask({
      id: "t_open",
      status: "in_progress",
      updatedAt: "2026-12-18T11:00:00.000Z",
    });

    await store.syncTasks([openTask], new Map());
    expect(listComments).toHaveBeenCalledTimes(1);
    expect(kv.ops.filter((o) => o.op === "set")).toHaveLength(1);

    // After 30s TTL with unchanged data: RPC runs and refreshes memory fetchedAt, 0 extra KV writes
    clock += OPEN_ENRICH_TTL_MS + 1_000;
    await store.syncTasks([openTask], new Map());
    expect(listComments).toHaveBeenCalledTimes(2);
    expect(kv.ops.filter((o) => o.op === "set")).toHaveLength(1);

    // Immediate subsequent call uses refreshed in-memory fetchedAt (0 extra RPCs)
    await store.syncTasks([openTask], new Map());
    expect(listComments).toHaveBeenCalledTimes(2);

    // Once content actually changes, KV write happens
    clock += OPEN_ENRICH_TTL_MS + 1_000;
    comments = [
      ...comments,
      makeComment({ id: "c_2", taskId: "t_open", body: "Second comment" }),
    ];
    const updated = await store.syncTasks([openTask], new Map());
    expect(updated.get("t_open")?.commentCount).toBe(2);
    expect(kv.ops.filter((o) => o.op === "set")).toHaveLength(2);
  });

  it("dispose() cleanly unblocks targeted and detail callers waiting on the shared semaphore", async () => {
    const kv = new FakeKv();
    let startedCount = 0;
    const allSlotsFilled = deferred<void>();

    const rpc: EnrichmentRpcClient = {
      listComments: async (_taskId, signal) => {
        startedCount += 1;
        if (startedCount === 2) {
          allSlotsFilled.resolve();
        }
        return new Promise<TaskComment[]>((_res, rej) => {
          signal.addEventListener("abort", () => rej(new Error("aborted")));
        });
      },
      listTaskThreads: async () => [],
      listAttachments: async () => [],
    };

    const store = createRpcEnrichmentStore({
      rpc,
      kv,
      now: () => BASE_NOW,
      concurrency: 2,
      syncBudgetMs: 5_000,
    });

    const bg = [
      makeTask({ id: "bg_1", updatedAt: "2026-12-18T11:00:00.000Z" }),
      makeTask({ id: "bg_2", updatedAt: "2026-12-18T10:00:00.000Z" }),
    ];
    const sub = makeTask({ id: "sub_wait", parentTaskId: "bg_1" });
    const detailSub = makeTask({ id: "detail_wait", parentTaskId: "bg_1" });

    const syncP = store.syncTasks(bg, new Map());
    await allSlotsFilled.promise;

    const targetedP = store.enrichTargeted([sub], new Map());
    const detailP = store.recordTaskDetail(detailSub, [], [], undefined);

    store.dispose();
    const [, targetedRes, detailRes] = await Promise.all([
      syncP,
      targetedP,
      detailP,
    ]);
    await store.whenIdle();

    expect(targetedRes.size).toBe(0);
    expect(detailRes).toBeUndefined();
    expect(kv.ops.filter((o) => o.op === "set" || o.op === "delete")).toEqual([]);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server";
import { ENRICH_KV_KEY } from "./enrich";
import type {
  Folder,
  Label,
  Project,
  Task,
  TaskCardMeta,
  TaskComment,
  TaskThread,
} from "./tasks-contract";

interface FakeTasksBackend {
  projects: Project[];
  folders: Folder[];
  labelsByProject: Record<string, Label[]>;
  tasks: Task[];
  cards: TaskCardMeta[];
  commentsByTask: Record<string, TaskComment[]>;
  threadsByTask: Record<string, TaskThread[]>;
  attachmentsByTask: Record<string, Array<{ id: string; fileName?: string }>>;
  unavailable?: boolean;
  onCall?: (method: string, input: unknown, signal?: AbortSignal) => Promise<void> | void;
}

function createHarness(backend: FakeTasksBackend) {
  const kvData = new Map<string, unknown>();
  const handlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  const disposeHooks: Array<() => void | Promise<void>> = [];
  const callCounts = new Map<string, number>();
  const warnings: string[] = [];

  const bb = {
    log: {
      info: vi.fn(),
      warn: vi.fn((msg: string) => warnings.push(msg)),
      error: vi.fn(),
      debug: vi.fn(),
    },
    storage: {
      kv: {
        async get<T>(key: string): Promise<T | undefined> {
          const val = kvData.get(key);
          return val === undefined ? undefined : (structuredClone(val) as T);
        },
        async set(key: string, value: unknown): Promise<void> {
          kvData.set(key, structuredClone(value));
        },
        async delete(key: string): Promise<void> {
          kvData.delete(key);
        },
        async list(prefix = ""): Promise<string[]> {
          return [...kvData.keys()].filter((k) => k.startsWith(prefix)).sort();
        },
      },
    },
    rpc: {
      register(_contract: unknown, impl: Record<string, (input: unknown) => Promise<unknown>>) {
        Object.assign(handlers, impl);
      },
    },
    onDispose(hook: () => void | Promise<void>) {
      disposeHooks.push(hook);
    },
    sdk: {
      plugins: {
        async callRpc<T>(args: {
          pluginId?: string;
          method: string;
          input?: unknown;
          outputSchema: { parse: (val: unknown) => T };
          signal?: AbortSignal;
        }): Promise<T> {
          callCounts.set(args.method, (callCounts.get(args.method) ?? 0) + 1);
          if (backend.unavailable) {
            throw new Error("plugin tasks disabled");
          }
          await backend.onCall?.(args.method, args.input, args.signal);
          const input = (args.input ?? {}) as Record<string, unknown>;
          let raw: unknown;
          switch (args.method) {
            case "listProjects":
              raw = { projects: backend.projects };
              break;
            case "listFolders":
              raw = { folders: backend.folders };
              break;
            case "labelsByProject":
              raw = backend.labelsByProject;
              break;
            case "listAllTasks": {
              const parentTaskId = input.parentTaskId as string | undefined;
              raw = {
                tasks:
                  parentTaskId !== undefined
                    ? backend.tasks.filter((t) => t.parentTaskId === parentTaskId)
                    : backend.tasks,
              };
              break;
            }
            case "listTaskCardMeta":
              raw = { cards: backend.cards };
              break;
            case "getTask": {
              const taskId = String(input.taskId);
              raw = { task: backend.tasks.find((t) => t.id === taskId) ?? null };
              break;
            }
            case "listComments": {
              const taskId = String(input.taskId);
              raw = { comments: backend.commentsByTask[taskId] ?? [] };
              break;
            }
            case "listTaskThreads": {
              const taskId = String(input.taskId);
              raw = { taskThreads: backend.threadsByTask[taskId] ?? [] };
              break;
            }
            case "listTaskPullRequests":
              raw = { pullRequests: [], unavailableThreadIds: [] };
              break;
            case "listAttachments": {
              const taskId = String(input.taskId);
              raw = { attachments: backend.attachmentsByTask[taskId] ?? [] };
              break;
            }
            default:
              throw new Error(`unexpected RPC method: ${args.method}`);
          }
          return args.outputSchema.parse(raw);
        },
      },
    },
  } as unknown as BbPluginApi;

  return {
    bb,
    kvData,
    handlers,
    disposeHooks,
    callCounts,
    warnings,
    async init() {
      await plugin(bb);
    },
    async dispose() {
      for (const hook of disposeHooks) {
        await hook();
      }
    },
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? "t_1",
    projectId: "proj_1",
    number: 1,
    key: "TST-1",
    title: "Task",
    description: "",
    status: "in_progress",
    priority: "medium",
    dueDate: null,
    parentTaskId: null,
    position: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: new Date().toISOString(),
    labelIds: [],
    ...overrides,
  };
}

function makeBackend(): FakeTasksBackend {
  const nowIso = new Date().toISOString();
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
  const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 3600_000).toISOString();

  const rootDone = makeTask({
    id: "t_done_recent",
    key: "TST-1",
    number: 1,
    title: "Done this week",
    status: "done",
    updatedAt: twoDaysAgo,
  });
  const rootOldDone = makeTask({
    id: "t_done_old",
    key: "TST-2",
    number: 2,
    title: "Done long ago",
    status: "done",
    updatedAt: fortyDaysAgo,
  });
  const subActive = makeTask({
    id: "sub_1",
    key: "TST-3",
    number: 3,
    title: "Active subtask",
    status: "in_progress",
    parentTaskId: "t_done_recent",
    updatedAt: nowIso,
  });

  const activeThread: TaskThread = {
    id: "tt_sub_1",
    taskId: "sub_1",
    threadId: "thr_sub_1",
    presetName: "worker",
    title: "Subtask run",
    liveStatus: "working",
    attachedAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    projects: [
      {
        id: "proj_1",
        name: "Demo",
        prefix: "TST",
        nextTaskNumber: 4,
        color: "#00f",
        folderId: "fold_1",
        linkedBbProjectId: null,
        createdAt: fortyDaysAgo,
      },
    ],
    folders: [
      { id: "fold_1", name: "Main", parentFolderId: null, createdAt: fortyDaysAgo },
    ],
    labelsByProject: { proj_1: [] },
    tasks: [rootDone, rootOldDone, subActive],
    cards: [
      { taskId: "t_done_recent", attachmentCount: 3, activeThreads: [] },
      { taskId: "t_done_old", attachmentCount: 0, activeThreads: [] },
    ],
    commentsByTask: {
      t_done_recent: [
        {
          id: "c_1",
          taskId: "t_done_recent",
          kind: "system",
          authorName: "sys",
          presetName: null,
          threadId: null,
          body: "Status changed to Done by agent (thr_a)",
          notifiedCount: 0,
          createdAt: twoDaysAgo,
        },
      ],
      t_done_old: [
        {
          id: "c_2",
          taskId: "t_done_old",
          kind: "system",
          authorName: "sys",
          presetName: null,
          threadId: null,
          body: "Status changed to Done by agent (thr_b)",
          notifiedCount: 0,
          createdAt: fortyDaysAgo,
        },
      ],
      sub_1: [],
    },
    threadsByTask: {
      t_done_recent: [],
      t_done_old: [],
      sub_1: [activeThread],
    },
    attachmentsByTask: {
      sub_1: [{ id: "att_sub_1", fileName: "spec.txt" }],
    },
  };
}

describe("T5 server integration (queryTasks, getTaskDetail, degradation, onDispose)", () => {
  it("queryTasks returns accurate completed: last7d and subtask filters and persists KV cache", async () => {
    const backend = makeBackend();
    const h = createHarness(backend);
    await h.init();

    const doneWeek = (await h.handlers.queryTasks({
      completed: { kind: "last7d" },
    })) as { available: boolean; tasks: Array<{ id: string; completedAt: string | null; attachmentCount: number }>; total: number };
    expect(doneWeek.available).toBe(true);
    expect(doneWeek.total).toBe(3);
    expect(doneWeek.tasks.map((t) => t.id)).toEqual(["t_done_recent"]);
    expect(doneWeek.tasks[0].completedAt).not.toBeNull();
    expect(doneWeek.tasks[0].attachmentCount).toBe(3);

    // Subtask filters work via RPC enrichment (threads + attachments)
    const subFiltered = (await h.handlers.queryTasks({
      depth: "subtasks",
      threads: "active",
      attachments: true,
    })) as { available: boolean; tasks: Array<{ id: string; attachmentCount: number; threadCount: number | null }> };
    expect(subFiltered.available).toBe(true);
    expect(subFiltered.tasks.map((t) => t.id)).toEqual(["sub_1"]);
    expect(subFiltered.tasks[0].attachmentCount).toBe(1);
    expect(subFiltered.tasks[0].threadCount).toBe(1);

    // listAttachments was called ONLY for subtask sub_1 (never for root tasks)
    expect(h.callCounts.get("listAttachments")).toBe(1);
    expect(h.kvData.has(ENRICH_KV_KEY)).toBe(true);
    await h.dispose();
  });

  it("getTaskDetail updates cache without duplicate listComments/listTaskThreads and enriches subtasks without waiting for global pass", async () => {
    const backend = makeBackend();
    // Add an unrelated archival task whose listComments blocks indefinitely during global pass
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((res) => {
      releaseBlocker = res;
    });
    const blockedTask = makeTask({
      id: "t_blocked",
      key: "TST-99",
      number: 99,
      status: "done",
      updatedAt: "2020-01-01T00:00:00.000Z",
    });
    backend.tasks.push(blockedTask);
    backend.onCall = async (method, input, signal) => {
      const taskId = (input as { taskId?: string } | undefined)?.taskId;
      if (method === "listComments" && taskId === "t_blocked") {
        await new Promise<void>((res, rej) => {
          signal?.addEventListener("abort", () => rej(new Error("aborted")));
          blocker.then(res);
        });
      }
    };

    const h = createHarness(backend);
    await h.init();

    // Start a global queryTasks pass whose archival task t_blocked stays pending
    // in the background; do not wait for it before opening getTaskDetail.
    const queryPromise = h.handlers.queryTasks({});
    // Give the background pass a tick to enqueue t_blocked
    await new Promise((r) => setTimeout(r, 15));

    // Open drawer for root task t_done_recent while global pass is blocked on t_blocked:
    // must complete immediately without waiting for t_blocked.
    const detailStart = Date.now();
    const detail = (await h.handlers.getTaskDetail({
      taskId: "t_done_recent",
    })) as {
      available: boolean;
      task: { id: string; completedAt: string | null; attachmentCount: number; commentCount: number | null };
      subtasks: Array<{ id: string; attachmentCount: number; threadCount: number | null }>;
    };
    expect(Date.now() - detailStart).toBeLessThan(500);
    expect(detail.available).toBe(true);
    expect(detail.task.id).toBe("t_done_recent");
    expect(detail.task.completedAt).not.toBeNull();
    expect(detail.task.commentCount).toBe(1);
    expect(detail.task.attachmentCount).toBe(3);
    expect(detail.subtasks).toHaveLength(1);
    expect(detail.subtasks[0].id).toBe("sub_1");
    expect(detail.subtasks[0].attachmentCount).toBe(1);
    expect(detail.subtasks[0].threadCount).toBe(1);

    // Let global pass finish cleanly before asserting direct detail call counts
    releaseBlocker();
    await queryPromise;

    // Fresh getTaskDetail on root task t_done_recent: 1 listComments + 1 listTaskThreads
    // for the task itself, 0 extra enrichment listComments/listTaskThreads, 0 listAttachments.
    h.callCounts.clear();
    await h.handlers.getTaskDetail({ taskId: "t_done_recent" });
    expect(h.callCounts.get("listComments")).toBe(1);
    expect(h.callCounts.get("listTaskThreads")).toBe(1);
    expect(h.callCounts.get("listAttachments") ?? 0).toBe(0);

    // Opening drawer for subtask sub_1 directly uses listAttachments for sub_1, 0 duplicate comments/threads
    h.callCounts.clear();
    const subDetail = (await h.handlers.getTaskDetail({ taskId: "sub_1" })) as {
      available: boolean;
      task: { id: string; attachmentCount: number; threadCount: number | null };
    };
    expect(subDetail.available).toBe(true);
    expect(subDetail.task.id).toBe("sub_1");
    expect(subDetail.task.attachmentCount).toBe(1);
    expect(subDetail.task.threadCount).toBe(1);
    expect(h.callCounts.get("listComments")).toBe(1);
    expect(h.callCounts.get("listTaskThreads")).toBe(1);
    expect(h.callCounts.get("listAttachments")).toBe(1);

    await h.dispose();
    expect(h.disposeHooks.length).toBe(1);
  });

  it("returns available: false across getCatalog, queryTasks, and getTaskDetail when builtin tasks is unavailable", async () => {
    const backend = makeBackend();
    backend.unavailable = true;
    const h = createHarness(backend);
    await h.init();

    expect(await h.handlers.getCatalog({})).toEqual({
      available: false,
      projects: [],
      folders: [],
      labelsByProject: {},
    });
    expect(await h.handlers.queryTasks({})).toEqual({
      available: false,
      tasks: [],
      total: 0,
    });
    expect(await h.handlers.getTaskDetail({ taskId: "t_1" })).toEqual({
      available: false,
      task: null,
      subtasks: [],
      comments: [],
      threads: [],
      pullRequests: [],
      unavailableThreadIds: [],
    });
    await h.dispose();
  });
});

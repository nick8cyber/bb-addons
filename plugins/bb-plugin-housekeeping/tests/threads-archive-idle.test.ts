import assert from "node:assert/strict";
import test from "node:test";
import { runThreadsArchiveIdle, VISIBLE_THREAD_PROTECTED } from "../src/modules/threads-archive-idle.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { emptyProtectionSnapshot } from "../src/protection.js";

/**
 * Legacy root-archiving scenarios run with the explicit opt-in
 * `archiveRootThreads: true`; the default (`false`) is covered by the
 * "owner invariant" tests at the end of this file.
 */
const ROOT_ARCHIVE_CONFIG = {
  ...DEFAULT_CONFIG,
  enabled: true,
  modules: {
    ...DEFAULT_CONFIG.modules,
    "threads.archiveIdle": {
      ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
      archiveRootThreads: true,
    },
  },
};

function makeJournal() {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();
  return journal;
}

test("blocker 2: archiveIdle uses runtime automation protection data", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];
  const protection = emptyProtectionSnapshot();
  protection.automationTargets.add("thr-duty");

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [
          { id: "thr-duty", visibility: "hidden", status: "idle", updatedAt: now - 60 * 86400000 },
        ],
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => protection,
    },
    "apply",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((reason) => reason.includes("automation target")));
});

test("blocker 2: archiveIdle fails closed when protection data is unavailable", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [{ id: "thr-root", visibility: "hidden", status: "idle", updatedAt: now - 60 * 86400000 }],
        archive: async () => {},
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
    },
    "report",
  );

  assert.equal(res.status, "skipped");
  assert.equal(res.itemsActioned, 0);
});

test("fail-closed: archiveIdle fails closed when experimental_listDescendants is unavailable", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [{ id: "thr-root", visibility: "hidden", status: "idle", updatedAt: now - 60 * 86400000 }],
        archive: async () => {},
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "report",
  );

  assert.equal(res.status, "skipped");
  assert.ok(res.error?.includes("experimental_listDescendants is unavailable"));
  assert.equal(res.itemsActioned, 0);
});

test("§6.2: archiveIdle honors the configured idleDays threshold", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];
  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };

  const res = await runThreadsArchiveIdle(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.archiveIdle": {
          ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
          archiveRootThreads: true,
          idleDays: 60,
        },
      },
    },
    {
      sdkThreads: {
        list: async () => [rootThread],
        get: async () => rootThread,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.deepEqual(archived, []);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((reason) => reason.includes("< 60d")));
});

test("owner requirement 3: archiveHiddenSubagents archives idle hidden subagents if clean, skips orchestrator and dirty worktrees", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const threads = [
    // 1. Task subagent with clean worktree, 4 days idle -> should be archived
    {
      id: "thr-tasks-clean",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 4 * 86400000,
    },
    // 2. Advisor subagent with dirty worktree, 4 days idle -> should NOT be archived
    {
      id: "thr-advisor-dirty",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "advisor",
      updatedAt: now - 4 * 86400000,
    },
    // 3. Orchestrator subagent -> should NOT be touched (owned by janitor)
    {
      id: "thr-orchestrator",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "orchestrator",
      updatedAt: now - 4 * 86400000,
    },
  ];

  const res = await runThreadsArchiveIdle(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.archiveIdle": {
          enabled: true,
          idleDays: 30,
          schedule: "0 2 * * *",
          archiveHiddenSubagents: {
            enabled: true,
            afterDays: 2,
            origins: ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
          },
        },
      },
    },
    {
      sdkThreads: {
        list: async () => threads,
        get: async ({ threadId }) => threads.find((t) => t.id === threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      checkWorktreeClean: async (threadId) => {
        return threadId === "thr-tasks-clean";
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(archived, ["thr-tasks-clean"]);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((k) => k.includes("uncommitted changes")));
});

test("review #2952: archiveIdle blocks archiving when descendant is active", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000, // 40 days idle (> 30d)
  };
  const childThread = {
    id: "thr-child-active",
    visibility: "hidden",
    parentThreadId: "thr-root",
    status: "running", // active!
    updatedAt: now - 40 * 86400000,
  };

  const allThreadsMap = new Map<string, Record<string, unknown>>([
    ["thr-root", rootThread],
    ["thr-child-active", childThread],
  ]);

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async (args) => {
          if (args?.threadIds) {
            return args.threadIds.map((id) => allThreadsMap.get(id)).filter(Boolean) as Array<Record<string, unknown>>;
          }
          return [rootThread, childThread];
        },
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({
            threadId: id,
            descendantIds: id === "thr-root" ? ["thr-child-active"] : [],
          })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Descendant is active") || r.includes("running")),
    `Expected skip reason for active descendant, got: ${JSON.stringify(res.skippedReasons)}`,
  );
});

test("review #2952: archiveIdle blocks archiving when descendant is fresh", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000, // 40 days idle (> 30d)
  };
  const childThread = {
    id: "thr-child-fresh",
    visibility: "hidden",
    parentThreadId: "thr-root",
    status: "idle",
    updatedAt: now - 5 * 86400000, // only 5 days idle (< 30d threshold) -> fresh!
  };

  const allThreadsMap = new Map<string, Record<string, unknown>>([
    ["thr-root", rootThread],
    ["thr-child-fresh", childThread],
  ]);

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async (args) => {
          if (args?.threadIds) {
            return args.threadIds.map((id) => allThreadsMap.get(id)).filter(Boolean) as Array<Record<string, unknown>>;
          }
          return [rootThread, childThread];
        },
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({
            threadId: id,
            descendantIds: id === "thr-root" ? ["thr-child-fresh"] : [],
          })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Descendant activity too recent")),
    `Expected skip reason for fresh descendant, got: ${JSON.stringify(res.skippedReasons)}`,
  );
});

test("review #2952: archiveIdle blocks archiving when descendant is protected (pinned or automation target)", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const childThread = {
    id: "thr-child-pinned",
    visibility: "hidden",
    parentThreadId: "thr-root",
    status: "idle",
    pinnedAt: now - 40 * 86400000, // protected by pinnedAt!
    updatedAt: now - 40 * 86400000,
  };

  const allThreadsMap = new Map<string, Record<string, unknown>>([
    ["thr-root", rootThread],
    ["thr-child-pinned", childThread],
  ]);

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async (args) => {
          if (args?.threadIds) {
            return args.threadIds.map((id) => allThreadsMap.get(id)).filter(Boolean) as Array<Record<string, unknown>>;
          }
          return [rootThread, childThread];
        },
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({
            threadId: id,
            descendantIds: id === "thr-root" ? ["thr-child-pinned"] : [],
          })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Thread is pinned") || r.includes("Descendant vetoed")),
    `Expected skip reason for pinned descendant, got: ${JSON.stringify(res.skippedReasons)}`,
  );
});

test("review #2952: pre-archive re-check blocks archiving if descendant becomes active before archive call", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const childThread = {
    id: "thr-child",
    visibility: "hidden",
    parentThreadId: "thr-root",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };

  const allThreadsMap = new Map<string, Record<string, unknown>>([
    ["thr-root", rootThread],
    ["thr-child", childThread],
  ]);

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async (args) => {
          if (args?.threadIds) {
            return args.threadIds.map((id) => allThreadsMap.get(id)).filter(Boolean) as Array<Record<string, unknown>>;
          }
          return [rootThread, childThread];
        },
        get: async ({ threadId }) => {
          if (threadId === "thr-child") {
            // Descendant became active right before archive!
            return { ...childThread, status: "working" };
          }
          return allThreadsMap.get(threadId)!;
        },
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({
            threadId: id,
            descendantIds: id === "thr-root" ? ["thr-child"] : [],
          })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Pre-archive descendant active") || r.includes("Pre-archive descendant re-verification failed")),
    `Expected skip reason on re-check, got: ${JSON.stringify(res.skippedReasons)}`,
  );
});

test("review #2952: archiveIdle succeeds when root and descendant are both idle, old, and quiescent", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const childThread = {
    id: "thr-child",
    visibility: "hidden",
    parentThreadId: "thr-root",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };

  const allThreadsMap = new Map<string, Record<string, unknown>>([
    ["thr-root", rootThread],
    ["thr-child", childThread],
  ]);

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async (args) => {
          if (args?.threadIds) {
            return args.threadIds.map((id) => allThreadsMap.get(id)).filter(Boolean) as Array<Record<string, unknown>>;
          }
          return [rootThread, childThread];
        },
        get: async ({ threadId }) => allThreadsMap.get(threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({
            threadId: id,
            descendantIds: id === "thr-root" ? ["thr-child"] : [],
          })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(archived, ["thr-root"]);
});

test("review #2980: pre-archive re-check discovers newly spawned descendant and blocks archiving", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const newlySpawnedDescendant = {
    id: "thr-child-new",
    visibility: "hidden",
    parentThreadId: "thr-root",
    status: "active", // newly spawned active child!
    updatedAt: now,
  };

  let listDescendantsCalls = 0;
  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [rootThread],
        get: async ({ threadId }) => (threadId === "thr-root" ? rootThread : newlySpawnedDescendant),
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => {
          listDescendantsCalls++;
          // First call in candidate phase: no descendants
          // Second call in pre-archive re-check: new descendant discovered!
          return {
            threads: threadIds.map((id) => ({
              threadId: id,
              descendantIds: id === "thr-root" && listDescendantsCalls > 1 ? ["thr-child-new"] : [],
            })),
          };
        },
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some(
      (r) =>
        r.includes("Pre-archive descendant active") ||
        r.includes("Pre-archive descendant re-verification failed"),
    ),
    `Expected skip reason for newly discovered active descendant, got: ${JSON.stringify(res.skippedReasons)}`,
  );
});

test("review #2980: missing sdkThreads.get skips thread (fail-closed)", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [rootThread],
        // sdkThreads.get is missing!
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async () => ({
          threads: [{ threadId: "thr-root", descendantIds: [] }],
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("threads.get is unavailable")),
  );
});

test("review #2980 & #3012: empty or missing updatedAt on root or descendant skips thread fail-closed (even with old createdAt)", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  // Root with missing updatedAt, but old createdAt (>30d)
  const rootThreadNoDate = {
    id: "thr-root-nodate",
    visibility: "hidden",
    status: "idle",
    createdAt: now - 40 * 86_400_000,
  };

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [rootThreadNoDate],
        get: async () => rootThreadNoDate,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async () => ({
          threads: [{ threadId: "thr-root-nodate", descendantIds: [] }],
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("updatedAt is empty or invalid")),
  );
});

test("review #3012: pre-archive experimental_listDescendants missing threadId key skips fail-closed", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  const rootThread = {
    id: "thr-root-incomplete-desc",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86_400_000,
  };

  let listDescendantsCount = 0;
  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [rootThread],
        get: async () => rootThread,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async () => {
          listDescendantsCount++;
          if (listDescendantsCount === 1) {
            // initial scan has the key
            return { threads: [{ threadId: "thr-root-incomplete-desc", descendantIds: [] }] };
          }
          // pre-archive re-check omits the key (incomplete response)
          return { threads: [] };
        },
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Pre-archive descendants response incomplete")),
  );
});

test("review #3012: pre-archive worktree re-check uses freshRoot snapshot", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const archived: string[] = [];

  // initial snapshot appears clean (no environment)
  const initialRoot = {
    id: "thr-root-wt-check",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86_400_000,
  };

  // fresh snapshot right before archive gained an environment
  const freshRoot = {
    id: "thr-root-wt-check",
    visibility: "hidden",
    status: "idle",
    updatedAt: now - 40 * 86_400_000,
    environmentId: "env-dirty",
  };

  let cleanCheckCount = 0;
  const checkedSnapshots: unknown[] = [];

  const res = await runThreadsArchiveIdle(
    ROOT_ARCHIVE_CONFIG,
    {
      sdkThreads: {
        list: async () => [initialRoot],
        get: async () => freshRoot,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async () => ({
          threads: [{ threadId: "thr-root-wt-check", descendantIds: [] }],
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
      checkWorktreeClean: async (id, snapshot) => {
        cleanCheckCount++;
        checkedSnapshots.push(snapshot);
        // initial check (count 1) passes, re-check (count 2) sees freshRoot and fails because dirty
        if (cleanCheckCount > 1 && snapshot === freshRoot) {
          return false;
        }
        return true;
      },
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.equal(archived.length, 0);
  // Verify freshRoot was indeed passed on re-check
  assert.equal(checkedSnapshots[1], freshRoot);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Worktree is dirty during pre-archive check")),
  );
});

// ---------------------------------------------------------------------------
// Owner invariant (§6.2): with the default `archiveRootThreads: false` a live
// thread that is not `visibility: "hidden"` is never a candidate and is never
// archived, however long it has been idle.
// ---------------------------------------------------------------------------

function hiddenSubagentConfig(overrides: Record<string, unknown> = {}) {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": {
        ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
        enabled: true,
        archiveHiddenSubagents: {
          enabled: true,
          afterDays: 2,
          origins: ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
        },
        ...overrides,
      },
    },
  };
}

function invariantThreads(now: number) {
  const day = 86400000;
  return [
    // Visible root idle for a year: must never be touched.
    { id: "thr-visible-root", visibility: "visible", status: "idle", updatedAt: now - 365 * day },
    // Visible child of a coordinator: must never be touched.
    {
      id: "thr-visible-child",
      parentThreadId: "thr-visible-root",
      visibility: "visible",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 365 * day,
    },
    // Unknown visibility is treated as visible (fail-closed).
    { id: "thr-unknown-visibility", status: "idle", originPluginId: "tasks", updatedAt: now - 365 * day },
    // Hidden finished subagent: the only eligible thread.
    {
      id: "thr-hidden-subagent",
      parentThreadId: "thr-visible-root",
      visibility: "hidden",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 5 * day,
    },
  ];
}

test("owner invariant: default config has archiveRootThreads false", () => {
  assert.equal(DEFAULT_CONFIG.modules["threads.archiveIdle"].archiveRootThreads, false);
});

test("owner invariant: report mode lists no visible threads as candidates with archiveRootThreads false", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const threads = invariantThreads(now);

  const res = await runThreadsArchiveIdle(
    hiddenSubagentConfig(),
    {
      sdkThreads: {
        list: async () => threads,
        get: async ({ threadId }) => threads.find((t) => t.id === threadId)!,
        archive: async () => {
          throw new Error("archive must not be called in report mode");
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "report",
  );

  assert.equal(res.status, "ok");
  const candidates = journal.list({ module: "threads.archiveIdle" }).map((e) => e.targetId);
  assert.deepEqual(candidates, ["thr-hidden-subagent"]);
  assert.equal(res.itemsActioned, 1);
  assert.equal(res.skippedReasons?.[VISIBLE_THREAD_PROTECTED], 3);
});

test("owner invariant: apply never archives visible threads with archiveRootThreads false", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const threads = invariantThreads(now);
  const archived: string[] = [];

  const res = await runThreadsArchiveIdle(
    hiddenSubagentConfig(),
    {
      sdkThreads: {
        list: async () => threads,
        get: async ({ threadId }) => threads.find((t) => t.id === threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.deepEqual(archived, ["thr-hidden-subagent"]);
});

test("owner invariant: with archiveHiddenSubagents disabled the default config touches nothing", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const threads = invariantThreads(now);
  const archived: string[] = [];
  const listedDescendantsFor: string[] = [];

  const res = await runThreadsArchiveIdle(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async () => threads,
        get: async ({ threadId }) => threads.find((t) => t.id === threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => {
          listedDescendantsFor.push(...threadIds);
          return { threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })) };
        },
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.deepEqual(archived, []);
  assert.deepEqual(listedDescendantsFor, []);
});

test("owner invariant: hidden subagent with a live visible descendant is not archived", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const day = 86400000;
  const threads = [
    {
      id: "thr-hidden-parent",
      parentThreadId: "thr-coord",
      visibility: "hidden",
      status: "idle",
      originPluginId: "tasks",
      updatedAt: now - 10 * day,
    },
  ];
  const visibleDescendant = {
    id: "thr-visible-grandchild",
    parentThreadId: "thr-hidden-parent",
    visibility: "visible",
    status: "idle",
    updatedAt: now - 100 * day,
  };
  const archived: string[] = [];

  const res = await runThreadsArchiveIdle(
    hiddenSubagentConfig(),
    {
      sdkThreads: {
        list: async (args?: { threadIds?: string[] }) =>
          args?.threadIds ? [visibleDescendant].filter((t) => args.threadIds!.includes(t.id)) : threads,
        get: async ({ threadId }) => [...threads, visibleDescendant].find((t) => t.id === threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({
            threadId: id,
            descendantIds: id === "thr-hidden-parent" ? ["thr-visible-grandchild"] : [],
          })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.deepEqual(archived, []);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((k) => k.includes("visible sidebar thread")),
    JSON.stringify(res.skippedReasons),
  );
});

test("owner invariant: thread made visible before archive is not archived (pre-archive re-check)", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const snapshotThread = {
    id: "thr-unhidden",
    parentThreadId: "thr-coord",
    visibility: "hidden",
    status: "idle",
    originPluginId: "tasks",
    updatedAt: now - 10 * 86400000,
  };
  const archived: string[] = [];

  const res = await runThreadsArchiveIdle(
    hiddenSubagentConfig(),
    {
      sdkThreads: {
        list: async () => [snapshotThread],
        // The owner un-hid the thread after the snapshot was taken.
        get: async () => ({ ...snapshotThread, visibility: "visible" }),
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.deepEqual(archived, []);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((k) => k.startsWith("Pre-archive re-check")));
});

// ---------------------------------------------------------------------------
// Spec r12 (§6.2, §8, §9, §11 п.13–17)
// ---------------------------------------------------------------------------

const R12_DAY = 86400000;

function descendantsOf(tree: Record<string, string[]>) {
  return async ({ threadIds }: { threadIds: string[] }) => ({
    threads: threadIds.map((id) => ({ threadId: id, descendantIds: tree[id] ?? [] })),
  });
}

function archiveIdleConfig(overrides: Record<string, unknown>) {
  return {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": { ...DEFAULT_CONFIG.modules["threads.archiveIdle"], enabled: true, ...overrides },
    },
  };
}

const SUBAGENTS_ON = {
  archiveHiddenSubagents: { enabled: true, afterDays: 2, origins: ["tasks"] },
};

test("§11.13: archiveRootThreads=true never selects visible or unknown-visibility roots; hidden root is archived", async () => {
  const now = Date.now();
  const old = now - 400 * R12_DAY;
  const threads = [
    { id: "thr-visible", visibility: "visible", status: "idle", updatedAt: old },
    { id: "thr-novis", status: "idle", updatedAt: old },
    { id: "thr-emptyvis", visibility: "", status: "idle", updatedAt: old },
    { id: "thr-weird", visibility: "sidebar", status: "idle", updatedAt: old },
    { id: "thr-hidden-root", visibility: "hidden", status: "idle", updatedAt: old },
  ];
  const archived: string[] = [];
  const res = await runThreadsArchiveIdle(
    archiveIdleConfig({ archiveRootThreads: true }),
    {
      sdkThreads: {
        list: async () => threads,
        get: async ({ threadId }) => threads.find((t) => t.id === threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: descendantsOf({}),
      },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.deepEqual(archived, ["thr-hidden-root"]);
  assert.equal(res.skippedReasons?.[VISIBLE_THREAD_PROTECTED], 4);
  assert.deepEqual(res.candidateReport, {
    total: 1,
    byVisibility: { hidden: 1, visible: 0, unknown: 0 },
    nonHidden: 0,
    preview: [{ threadId: "thr-hidden-root", visibility: "hidden", archivedAt: null, kind: "root" }],
  });
});

test("§6.2: hidden root is not a subagent; empty parentThreadId does not make one", async () => {
  const now = Date.now();
  const old = now - 400 * R12_DAY;
  const threads = [
    { id: "thr-hidden-root", visibility: "hidden", status: "idle", originPluginId: "tasks", updatedAt: old },
    { id: "thr-empty-parent", parentThreadId: "", visibility: "hidden", status: "idle", originPluginId: "tasks", updatedAt: old },
    { id: "thr-sub", parentThreadId: "thr-coord", visibility: "hidden", status: "idle", originPluginId: "tasks", updatedAt: old },
  ];
  const archived: string[] = [];
  const res = await runThreadsArchiveIdle(
    archiveIdleConfig(SUBAGENTS_ON),
    {
      sdkThreads: {
        list: async () => threads,
        get: async ({ threadId }) => threads.find((t) => t.id === threadId)!,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: descendantsOf({}),
      },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "apply",
  );
  assert.deepEqual(archived, ["thr-sub"]);
  assert.equal(res.skippedReasons?.["Hidden root thread is not an eligible subagent"], 2);
  assert.equal(res.candidateReport?.total, 1);
  assert.equal(res.candidateReport?.preview[0].kind, "subagent");
});

test("§11.17: default config with no candidates still polls protection once with an empty list; itemsExamined counts live threads", async () => {
  const now = Date.now();
  const threads = [
    { id: "thr-v1", visibility: "visible", status: "idle", updatedAt: now - 400 * R12_DAY },
    { id: "thr-v2", status: "idle", updatedAt: now - 400 * R12_DAY },
    { id: "thr-h", parentThreadId: "thr-v1", visibility: "hidden", status: "idle", originPluginId: "tasks", updatedAt: now },
    // An archived row leaking into the live listing is not counted.
    { id: "thr-a", visibility: "visible", status: "idle", archivedAt: now - R12_DAY, updatedAt: now - R12_DAY },
  ];
  const providerCalls: Array<{ ids: string[]; options: unknown }> = [];
  const res = await runThreadsArchiveIdle(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async () => threads,
        archive: async () => assert.fail("must not archive"),
        experimental_listDescendants: async () => assert.fail("no candidates, nothing to enumerate"),
      },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: async (ids, options) => {
        providerCalls.push({ ids, options });
        const snapshot = emptyProtectionSnapshot();
        snapshot.checked = { automations: true, orchestrator: true };
        return snapshot;
      },
    },
    "report",
  );

  assert.equal(res.status, "ok");
  assert.equal(providerCalls.length, 1);
  assert.deepEqual(providerCalls[0].ids, []);
  assert.deepEqual(providerCalls[0].options, { checkAutomationTargets: true, checkOrchestratorRescue: true });
  assert.equal(res.itemsExamined, 3);
  assert.equal(res.itemsActioned, 0);
  assert.deepEqual(res.protection, { checked: { automations: true, orchestrator: true }, unavailable: [], warnings: [] });
  assert.deepEqual(res.candidateReport, {
    total: 0,
    byVisibility: { hidden: 0, visible: 0, unknown: 0 },
    nonHidden: 0,
    preview: [],
  });
});

test("§11.17: real RPC provider — no candidates => housekeepingProtection once with threadIds [] and automations_overview once", async () => {
  const { createRpcThreadProtectionProvider } = await import("../src/protection.js");
  const now = Date.now();
  const calls: Array<{ method: string; input: unknown }> = [];
  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: async (args) => {
        calls.push({ method: args.method, input: args.input });
        const raw = args.method === "housekeepingProtection" ? { undeliveredRescueThreadIds: [] } : { automations: [] };
        return args.outputSchema.parse(raw);
      },
    },
  });
  const res = await runThreadsArchiveIdle(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async () => [{ id: "thr-v", visibility: "visible", status: "idle", updatedAt: now - 400 * R12_DAY }],
        experimental_listDescendants: descendantsOf({}),
      },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: provider,
    },
    "report",
  );
  assert.equal(res.status, "ok");
  assert.deepEqual(calls, [
    { method: "automations_overview", input: null },
    { method: "housekeepingProtection", input: { threadIds: [] } },
  ]);
  assert.deepEqual(res.protection?.checked, { automations: true, orchestrator: true });
  assert.deepEqual(res.protection?.unavailable, []);
});

test("§11.17: a failing protection poll without candidates lands in protection.unavailable and skips the pass", async () => {
  const { createRpcThreadProtectionProvider } = await import("../src/protection.js");
  const now = Date.now();
  const provider = createRpcThreadProtectionProvider({
    pluginsApi: {
      callRpc: async (args) => {
        if (args.method === "housekeepingProtection") throw new TypeError("Cannot read properties of undefined (reading 'parse')");
        return args.outputSchema.parse({ automations: [] });
      },
    },
  });
  const res = await runThreadsArchiveIdle(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: { list: async () => [], experimental_listDescendants: descendantsOf({}) },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: provider,
    },
    "report",
  );
  assert.equal(res.status, "skipped");
  assert.deepEqual(res.protection?.checked, { automations: true, orchestrator: true });
  assert.equal(res.protection?.unavailable.length, 1);
  assert.match(res.protection!.unavailable[0], /^Orchestrator rescue data is unavailable/);
});

test("§11.15 / §8: unreadable body of an active script automation fails the archiveIdle pass closed", async () => {
  const { createRpcThreadProtectionProvider } = await import("../src/protection.js");
  const now = Date.now();
  const sub = { id: "thr-sub", parentThreadId: "thr-coord", visibility: "hidden", status: "idle", originPluginId: "tasks", updatedAt: now - 10 * R12_DAY };
  const archived: string[] = [];
  const provider = createRpcThreadProtectionProvider({
    checkOrchestratorRescue: false,
    readScriptFile: async () => null,
    pluginsApi: {
      callRpc: async (args) =>
        args.outputSchema.parse({
          automations: [
            {
              automation: {
                id: "auto-1",
                enabled: true,
                trigger: { triggerType: "schedule", cron: "* * * * *" },
                execution: { mode: "script", scriptFile: "run.sh", storedScriptPath: "/nowhere/run.sh" },
              },
            },
          ],
        }),
    },
  });
  const res = await runThreadsArchiveIdle(
    archiveIdleConfig({ ...SUBAGENTS_ON }),
    {
      sdkThreads: {
        list: async () => [sub],
        get: async () => sub,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: descendantsOf({}),
      },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: (ids) => provider(ids, { checkAutomationTargets: true, checkOrchestratorRescue: false }),
    },
    "apply",
  );
  assert.equal(res.status, "skipped");
  assert.deepEqual(archived, []);
  assert.deepEqual(res.protection?.unavailable, ["Automation auto-1: script body is unreadable"]);
  assert.match(res.error ?? "", /script body is unreadable/);
});

function freshRecheckScenario(opts: {
  freshTree: Record<string, string[]>;
  get: (threadId: string) => Promise<Record<string, unknown>>;
}) {
  const now = Date.now();
  const sub = { id: "thr-sub", parentThreadId: "thr-coord", visibility: "hidden", status: "idle", originPluginId: "tasks", updatedAt: now - 10 * R12_DAY };
  const archived: string[] = [];
  let listCalls = 0;
  return {
    archived,
    run: () =>
      runThreadsArchiveIdle(
        archiveIdleConfig(SUBAGENTS_ON),
        {
          sdkThreads: {
            list: async (args) => (args?.threadIds ? [] : [sub]),
            get: ({ threadId }) => opts.get(threadId),
            archive: async ({ threadId }) => {
              archived.push(threadId);
            },
            // Snapshot: no descendants; pre-archive: the fresh tree.
            experimental_listDescendants: async (args) => {
              listCalls++;
              return descendantsOf(listCalls === 1 ? {} : opts.freshTree)(args);
            },
          },
          journal: makeJournal(),
          nowMs: () => now,
          protectionProvider: async () => emptyProtectionSnapshot(),
        },
        "apply",
      ),
    sub,
    now,
  };
}

test("§6.2 / §11.13: descendant appearing after the snapshot is read and a visible one blocks archiving", async () => {
  const s = freshRecheckScenario({
    freshTree: { "thr-sub": ["thr-new"] },
    get: async (id) =>
      id === "thr-sub"
        ? s.sub
        : { id, parentThreadId: "thr-sub", visibility: "visible", status: "idle", updatedAt: s.now - 30 * R12_DAY },
  });
  const res = await s.run();
  assert.deepEqual(s.archived, []);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.startsWith("Pre-archive descendant is a visible sidebar thread (thr-new)")),
    JSON.stringify(res.skippedReasons),
  );
});

test("§6.2: failing to re-read a fresh descendant skips the candidate without archiving", async () => {
  const s = freshRecheckScenario({
    freshTree: { "thr-sub": ["thr-new"] },
    get: async (id) => {
      if (id === "thr-sub") return s.sub;
      throw new Error("BB did not answer");
    },
  });
  const res = await s.run();
  assert.deepEqual(s.archived, []);
  assert.ok(
    Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("failed to re-read descendant thr-new")),
    JSON.stringify(res.skippedReasons),
  );
});

test("§6.2: failing to re-read the candidate itself skips it without archiving", async () => {
  const s = freshRecheckScenario({
    freshTree: {},
    get: async () => {
      throw new Error("not found");
    },
  });
  const res = await s.run();
  assert.deepEqual(s.archived, []);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("failed to re-read thr-sub")));
});

test("§6.2: candidate that lost its parent before archive (now a hidden root) is skipped", async () => {
  const s = freshRecheckScenario({
    freshTree: {},
    get: async () => ({ ...s.sub, parentThreadId: null }),
  });
  const res = await s.run();
  assert.deepEqual(s.archived, []);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.startsWith("Pre-archive re-check: Hidden root thread")));
});

test("§9: candidateReport.preview is capped at 100 while counters cover all candidates", async () => {
  const now = Date.now();
  const threads = Array.from({ length: 130 }, (_, i) => ({
    id: `thr-sub-${i}`,
    parentThreadId: "thr-coord",
    visibility: "hidden",
    status: "idle",
    originPluginId: "tasks",
    updatedAt: now - 10 * R12_DAY,
  }));
  const res = await runThreadsArchiveIdle(
    archiveIdleConfig(SUBAGENTS_ON),
    {
      sdkThreads: { list: async () => threads, experimental_listDescendants: descendantsOf({}) },
      journal: makeJournal(),
      nowMs: () => now,
      protectionProvider: async () => emptyProtectionSnapshot(),
    },
    "report",
  );
  assert.equal(res.candidateReport?.total, 130);
  assert.equal(res.candidateReport?.byVisibility.hidden, 130);
  assert.equal(res.candidateReport?.preview.length, 100);
  assert.equal(res.itemsExamined, 130);
});

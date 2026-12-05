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
          { id: "thr-duty", status: "idle", updatedAt: now - 60 * 86400000 },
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
        list: async () => [{ id: "thr-root", status: "idle", updatedAt: now - 60 * 86400000 }],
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
        list: async () => [{ id: "thr-root", status: "idle", updatedAt: now - 60 * 86400000 }],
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
    status: "idle",
    updatedAt: now - 40 * 86400000, // 40 days idle (> 30d)
  };
  const childThread = {
    id: "thr-child-active",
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
    status: "idle",
    updatedAt: now - 40 * 86400000, // 40 days idle (> 30d)
  };
  const childThread = {
    id: "thr-child-fresh",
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
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const childThread = {
    id: "thr-child-pinned",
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
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const childThread = {
    id: "thr-child",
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
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const childThread = {
    id: "thr-child",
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
    status: "idle",
    updatedAt: now - 40 * 86400000,
  };
  const newlySpawnedDescendant = {
    id: "thr-child-new",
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
    status: "idle",
    updatedAt: now - 40 * 86_400_000,
  };

  // fresh snapshot right before archive gained an environment
  const freshRoot = {
    id: "thr-root-wt-check",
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

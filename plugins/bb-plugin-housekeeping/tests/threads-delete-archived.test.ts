import assert from "node:assert/strict";
import test from "node:test";
import { runThreadsDeleteArchived, type SdkThreadsApi } from "../src/modules/threads-delete-archived.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { emptyProtectionSnapshot } from "../src/protection.js";

const dayMs = 24 * 3600 * 1000;

function makeJournal() {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();
  return journal;
}

function makeSdk(
  rows: Array<Record<string, unknown>>,
  descendants: Record<string, string[]>,
  deletedIds: string[] = [],
): SdkThreadsApi {
  return {
    list: async (args) => {
      let out = rows;
      if (args?.threadIds) out = out.filter((row) => args.threadIds!.includes(String(row.id ?? row.threadId)));
      if (args?.archived !== undefined) {
        out = out.filter((row) => Boolean(row.archivedAt) === args.archived);
      }
      return out;
    },
    get: async ({ threadId }) => {
      const row = rows.find((r) => String(r.id ?? r.threadId) === threadId);
      if (!row) throw new Error(`unknown thread ${threadId}`);
      return row;
    },
    delete: async ({ threadId }) => {
      deletedIds.push(threadId);
    },
    experimental_listDescendants: async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        descendantIds: descendants[threadId] ?? [],
      })),
    }),
  };
}

const emptyProtection = async () => emptyProtectionSnapshot();

test("§11.8: threads.deleteArchived in report mode identifies candidates without deletion", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedIds: string[] = [];
  const sdkThreads = makeSdk(
    [
      { id: "thr-old-root", archivedAt: now - 20 * dayMs, status: "idle" },
      { id: "thr-old-child", parentThreadId: "thr-old-root", archivedAt: now - 18 * dayMs, status: "idle" },
      { id: "thr-recent-root", archivedAt: now - 3 * dayMs, status: "idle" },
    ],
    { "thr-old-root": ["thr-old-child"], "thr-recent-root": [] },
    deletedIds,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads, journal, nowMs: () => now, protectionProvider: emptyProtection },
    "report",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 1);
  assert.equal(deletedIds.length, 0);
  const entries = journal.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].action, "report");
  assert.equal(entries[0].targetId, "thr-old-root");
});

test("§11.8 / §11.9: apply deletes eligible trees and respects maxPerRun", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedIds: string[] = [];
  const sdkThreads = makeSdk(
    [
      { id: "thr-tree1", archivedAt: now - 20 * dayMs, status: "idle" },
      { id: "thr-tree2", archivedAt: now - 25 * dayMs, status: "idle" },
      { id: "thr-tree3", archivedAt: now - 30 * dayMs, status: "idle" },
    ],
    { "thr-tree1": [], "thr-tree2": [], "thr-tree3": [] },
    deletedIds,
  );

  const configWithCap = {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.deleteArchived": {
        ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
        maxPerRun: 2,
      },
    },
  };

  const res = await runThreadsDeleteArchived(
    configWithCap,
    {
      sdkThreads,
      journal,
      nowMs: () => now,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: true, reasons: [] }),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 2);
  assert.deepEqual(deletedIds, ["thr-tree1", "thr-tree2"]);
  const entries = journal.list();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].action, "delete");
});

test("§12.2: apply skips deletion if backupCheck fails", async () => {
  const journal = makeJournal();
  const deletedIds: string[] = [];
  const sdkThreads = makeSdk(
    [{ id: "thr-tree1", archivedAt: Date.now() - 20 * dayMs, status: "idle" }],
    { "thr-tree1": [] },
    deletedIds,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads,
      journal,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: false, reasons: ["Backup is stale: 35 hours old"] }),
    },
    "apply",
  );

  assert.equal(res.status, "skipped");
  assert.equal(deletedIds.length, 0);
  const entries = journal.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "skipped");
  assert.ok(entries[0].reason?.includes("Backup is stale"));
});

test("blocker 1: live grandchild at depth 2 vetoes deletion of the whole archived tree", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedIds: string[] = [];
  const sdkThreads = makeSdk(
    [
      { id: "thr-root", archivedAt: now - 20 * dayMs, status: "idle" },
      { id: "thr-child", parentThreadId: "thr-root", archivedAt: now - 19 * dayMs, status: "idle" },
      { id: "thr-grandchild", parentThreadId: "thr-child", archivedAt: null, status: "idle" },
    ],
    { "thr-root": ["thr-child", "thr-grandchild"] },
    deletedIds,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads, journal, nowMs: () => now, protectionProvider: emptyProtection },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(deletedIds.length, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("not archived")));
});

test("blocker 2: runtime automation target data vetoes deletion", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const sdkThreads = makeSdk(
    [{ id: "thr-root", archivedAt: now - 20 * dayMs, status: "idle" }],
    { "thr-root": [] },
  );
  const protectionProvider = async () => {
    const snapshot = emptyProtectionSnapshot();
    snapshot.automationTargets.add("thr-root");
    return snapshot;
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads, journal, nowMs: () => now, protectionProvider },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("automation target")));
});

test("blocker 2: unavailable protection data fails the pass closed", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const sdkThreads = makeSdk(
    [{ id: "thr-root", archivedAt: now - 20 * dayMs, status: "idle" }],
    { "thr-root": [] },
  );
  const protectionProvider = async () => {
    const snapshot = emptyProtectionSnapshot();
    snapshot.unavailable.push("Automations RPC unavailable");
    return snapshot;
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads, journal, nowMs: () => now, protectionProvider },
    "report",
  );

  assert.equal(res.status, "skipped");
  assert.equal(res.itemsActioned, 0);
});

test("blocker 3: pinned state is re-checked immediately before delete", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedIds: string[] = [];
  const root = { id: "thr-root", archivedAt: now - 20 * dayMs, status: "idle", pinnedAt: null as number | null };
  const sdkThreads = makeSdk([root], { "thr-root": [] }, deletedIds);
  let descendantCalls = 0;
  const originalListDescendants = sdkThreads.experimental_listDescendants!;
  sdkThreads.experimental_listDescendants = async (args) => {
    descendantCalls++;
    if (descendantCalls > 1) root.pinnedAt = Date.now();
    return originalListDescendants(args);
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads,
      journal,
      nowMs: () => now,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: true, reasons: [] }),
    },
    "apply",
  );

  assert.equal(deletedIds.length, 0);
  assert.equal(res.itemsActioned, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("pinned")));
});

test("owner requirement 1: archived subtree under live coordinator is recognized as candidate root and deleted", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedActions: Array<{ threadId: string; childThreadsConfirmed?: boolean }> = [];
  const sdkThreads: SdkThreadsApi = {
    list: async (args) => {
      let out = [
        { id: "thr-coordinator", status: "working", archivedAt: null, parentThreadId: null },
        { id: "thr-sub1", parentThreadId: "thr-coordinator", archivedAt: now - 20 * dayMs, status: "idle" },
        { id: "thr-sub1-child", parentThreadId: "thr-sub1", archivedAt: now - 18 * dayMs, status: "idle" },
      ];
      if (args?.threadIds) out = out.filter((row) => args.threadIds!.includes(String(row.id)));
      if (args?.archived !== undefined) {
        out = out.filter((row) => Boolean(row.archivedAt) === args.archived);
      }
      return out;
    },
    get: async ({ threadId }) => {
      const all = [
        { id: "thr-coordinator", status: "working", archivedAt: null, parentThreadId: null },
        { id: "thr-sub1", parentThreadId: "thr-coordinator", archivedAt: now - 20 * dayMs, status: "idle" },
        { id: "thr-sub1-child", parentThreadId: "thr-sub1", archivedAt: now - 18 * dayMs, status: "idle" },
      ];
      const r = all.find((x) => x.id === threadId);
      if (!r) throw new Error("not found");
      return r;
    },
    delete: async (args) => {
      deletedActions.push(args);
    },
    experimental_listDescendants: async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        descendantIds: threadId === "thr-sub1" ? ["thr-sub1-child"] : [],
      })),
    }),
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads,
      journal,
      nowMs: () => now,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: true, reasons: [] }),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 1);
  assert.equal(deletedActions.length, 1);
  assert.equal(deletedActions[0].threadId, "thr-sub1");
  assert.equal(deletedActions[0].childThreadsConfirmed, true);
});

test("owner requirement 2 & blocker 4: pagination retrieves threads beyond first 500 limit", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedActions: Array<{ threadId: string; childThreadsConfirmed?: boolean }> = [];

  // Generate 700 archived threads: first 550 are fresh (1d old), remaining 150 are old (20d old)
  const allArchivedRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 550; i++) {
    allArchivedRows.push({ id: `thr-fresh-${i}`, archivedAt: now - 1 * dayMs, status: "idle" });
  }
  for (let i = 0; i < 150; i++) {
    allArchivedRows.push({ id: `thr-old-${i}`, archivedAt: now - 20 * dayMs, status: "idle" });
  }

  const sdkThreads: SdkThreadsApi = {
    list: async (args) => {
      if (args?.threadIds) {
        return allArchivedRows.filter((r) => args.threadIds!.includes(String(r.id)));
      }
      let filtered = allArchivedRows;
      if (args?.archived !== undefined) {
        filtered = filtered.filter((r) => Boolean(r.archivedAt) === args.archived);
      }
      const offset = args?.offset ?? 0;
      const limit = args?.limit ?? 500;
      return filtered.slice(offset, offset + limit);
    },
    get: async ({ threadId }) => {
      const r = allArchivedRows.find((x) => x.id === threadId);
      if (!r) throw new Error("not found");
      return r;
    },
    delete: async (args) => {
      deletedActions.push(args);
    },
    experimental_listDescendants: async ({ threadIds }) => ({
      threads: threadIds.map((threadId) => ({
        threadId,
        descendantIds: [],
      })),
    }),
  };

  const res = await runThreadsDeleteArchived(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.deleteArchived": {
          ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
          maxPerRun: 50,
        },
      },
    },
    {
      sdkThreads,
      journal,
      nowMs: () => now,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: true, reasons: [] }),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 50);
  assert.equal(deletedActions.length, 50);
  assert.ok(deletedActions[0].threadId.startsWith("thr-old-"));
});

test("owner requirement 4: hiddenAfterDays applies lower threshold to visibility: hidden threads", async () => {
  const journal = makeJournal();
  const now = Date.now();
  const deletedActions: Array<{ threadId: string; childThreadsConfirmed?: boolean }> = [];

  const rows = [
    // 5 days old, visible: should NOT be deleted (needs 14 days)
    { id: "thr-vis-5d", visibility: "visible", archivedAt: now - 5 * dayMs, status: "idle" },
    // 5 days old, hidden: SHOULD be deleted (needs hiddenAfterDays: 3 days)
    { id: "thr-hid-5d", visibility: "hidden", archivedAt: now - 5 * dayMs, status: "idle" },
  ];

  const sdkThreads: SdkThreadsApi = {
    list: async (args) => {
      let filtered = rows;
      if (args?.threadIds) filtered = filtered.filter((r) => args.threadIds!.includes(String(r.id)));
      if (args?.archived !== undefined) filtered = filtered.filter((r) => Boolean(r.archivedAt) === args.archived);
      return filtered;
    },
    get: async ({ threadId }) => rows.find((x) => x.id === threadId)!,
    delete: async (args) => { deletedActions.push(args); },
    experimental_listDescendants: async ({ threadIds }) => ({
      threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
    }),
  };

  const res = await runThreadsDeleteArchived(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.deleteArchived": {
          ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
          afterDays: 14,
          hiddenAfterDays: 3,
        },
      },
    },
    {
      sdkThreads,
      journal,
      nowMs: () => now,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: true, reasons: [] }),
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(deletedActions.map((a) => a.threadId), ["thr-hid-5d"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  SUPERSEDED_BY_COLD_STORE,
  runThreadsDeleteArchived,
  type SdkThreadsApi,
} from "../src/modules/threads-delete-archived.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { emptyProtectionSnapshot } from "../src/protection.js";
import {
  BLOCKED_BY_RETAINED_DEPENDENT,
  DEPENDENCY_CYCLE_REASON,
} from "../src/thread-graph.js";

const dayMs = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);

function makeJournal() {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();
  return journal;
}

interface DeleteCall {
  threadId: string;
  childThreadsConfirmed?: boolean;
}

function makeSdk(
  initialRows: Array<Record<string, unknown>>,
  deletedCalls: DeleteCall[] = [],
  options?: {
    includeExperimentalDescendants?: boolean;
    onExperimentalDescendants?: () => void;
    failDeleteIds?: Set<string>;
  },
): { sdk: SdkThreadsApi; rows: Array<Record<string, unknown>> } {
  const rows = initialRows.map((r) => ({ ...r }));
  const sdk: SdkThreadsApi = {
    list: async (args) => {
      let out = rows;
      if (args?.threadIds) {
        out = out.filter((row) => args.threadIds!.includes(String(row.id ?? row.threadId)));
      }
      if (args?.archived !== undefined) {
        out = out.filter((row) => Boolean(row.archivedAt) === args.archived);
      }
      const offset = args?.offset ?? 0;
      const limit = args?.limit ?? 500;
      return out.slice(offset, offset + limit);
    },
    get: async ({ threadId }) => {
      const row = rows.find((r) => String(r.id ?? r.threadId) === threadId);
      if (!row) throw new Error(`unknown thread ${threadId}`);
      return row;
    },
    delete: async (args) => {
      deletedCalls.push(args);
      if (options?.failDeleteIds?.has(args.threadId)) {
        throw new Error(`delete failed for ${args.threadId}`);
      }
      const idx = rows.findIndex((r) => String(r.id ?? r.threadId) === args.threadId);
      if (idx >= 0) rows.splice(idx, 1);
    },
  };

  if (options?.includeExperimentalDescendants) {
    sdk.experimental_listDescendants = async () => {
      options.onExperimentalDescendants?.();
      return { threads: [] };
    };
  }

  return { sdk, rows };
}

const emptyProtection = async () => emptyProtectionSnapshot();
const okBackup = () => ({ ok: true, reasons: [] });

test("A1: archived thread with live lifecycleOwnerThreadId is a root and is deleted", async () => {
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "t-root", archivedAt: null, status: "working" },
      { id: "t-leaf-1", lifecycleOwnerThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle" },
    ],
    deleted,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsExamined, 1);
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(deleted, [{ threadId: "t-leaf-1", childThreadsConfirmed: false }]);
});

test("A3 / §11.3: pruning deletes clean leaf with childThreadsConfirmed: false, keeps vetoed sibling and ancestor", async () => {
  const tree = [
    { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
    { id: "t-leaf-1", parentThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle" },
    { id: "t-veto", parentThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle", pinnedAt: NOW - 25 * dayMs },
  ];

  const rep = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: makeSdk(tree).sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection },
    "report",
  );
  assert.equal(rep.status, "ok");
  assert.equal(rep.itemsExamined, 3);
  assert.equal(rep.itemsActioned, 1);
  assert.equal(rep.skippedReasons?.["Thread is pinned"], 1);
  assert.equal(rep.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);

  const deleted: DeleteCall[] = [];
  const journal = makeJournal();
  const { sdk } = makeSdk(tree, deleted);

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsExamined, 3);
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(deleted, [{ threadId: "t-leaf-1", childThreadsConfirmed: false }]);
  assert.equal(res.skippedReasons?.["Thread is pinned"], 1);
  assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
});

for (const field of ["parentThreadId", "sourceThreadId", "lifecycleOwnerThreadId"] as const) {
  test(`A4: live dependent referencing archived t-root via ${field} blocks deletion of t-root`, async () => {
    const deleted: DeleteCall[] = [];
    const { sdk } = makeSdk(
      [
        { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
        { id: "t-live", [field]: "t-root", archivedAt: null, status: "idle" },
      ],
      deleted,
    );

    const res = await runThreadsDeleteArchived(
      { ...DEFAULT_CONFIG, enabled: true },
      { sdkThreads: sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
      "apply",
    );

    assert.equal(res.status, "ok");
    assert.equal(res.itemsActioned, 0);
    assert.deepEqual(deleted, []);
    assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
  });
}

test("A5: chain t-root <- t-mid <- t-veto (too recent) retains all 3 with derived skip reason on t-mid and t-root", async () => {
  const chain = [
    { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
    { id: "t-mid", parentThreadId: "t-root", archivedAt: NOW - 25 * dayMs, status: "idle" },
    { id: "t-veto", parentThreadId: "t-mid", archivedAt: NOW - 2 * dayMs, status: "idle" },
  ];

  const rep = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: makeSdk(chain).sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection },
    "report",
  );
  assert.equal(rep.itemsExamined, 3);
  assert.equal(rep.itemsActioned, 0);
  assert.equal(rep.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 2);

  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(chain, deleted);

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsExamined, 3);
  assert.equal(res.itemsActioned, 0);
  assert.deepEqual(deleted, []);
  assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 2);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("Archived too recently")));
});

test("A6: cycle t-a <-> t-b with t-b -> t-root deletes only clean t-leaf-1 and terminates", async () => {
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
      { id: "t-a", parentThreadId: "t-b", archivedAt: NOW - 25 * dayMs, status: "idle" },
      { id: "t-b", parentThreadId: "t-a", sourceThreadId: "t-root", archivedAt: NOW - 24 * dayMs, status: "idle" },
      { id: "t-leaf-1", archivedAt: NOW - 20 * dayMs, status: "idle" },
    ],
    deleted,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsExamined, 4);
  assert.equal(res.itemsActioned, 1);
  assert.deepEqual(deleted, [{ threadId: "t-leaf-1", childThreadsConfirmed: false }]);
  assert.equal(res.skippedReasons?.[DEPENDENCY_CYCLE_REASON], 2);
  assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
});

test("A7: node with two archived parents (parentThreadId + sourceThreadId) is deleted once before both", async () => {
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
      { id: "t-src", archivedAt: NOW - 29 * dayMs, status: "idle" },
      { id: "t-leaf-1", parentThreadId: "t-root", sourceThreadId: "t-src", archivedAt: NOW - 20 * dayMs, status: "idle" },
    ],
    deleted,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 3);
  assert.deepEqual(
    deleted.map((d) => d.threadId),
    ["t-leaf-1", "t-root", "t-src"],
  );
  assert.ok(deleted.every((d) => d.childThreadsConfirmed === false));
});

for (const field of ["parentThreadId", "sourceThreadId", "lifecycleOwnerThreadId"] as const) {
  test(`A8: clean chain via ${field} makes 3 bottom-up delete calls with childThreadsConfirmed: false`, async () => {
    const deleted: DeleteCall[] = [];
    const { sdk } = makeSdk(
      [
        { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
        { id: "t-mid", [field]: "t-root", archivedAt: NOW - 25 * dayMs, status: "idle" },
        { id: "t-leaf-1", [field]: "t-mid", archivedAt: NOW - 20 * dayMs, status: "idle" },
      ],
      deleted,
    );

    const res = await runThreadsDeleteArchived(
      { ...DEFAULT_CONFIG, enabled: true },
      { sdkThreads: sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
      "apply",
    );

    assert.equal(res.status, "ok");
    assert.equal(res.itemsActioned, 3);
    assert.deepEqual(deleted, [
      { threadId: "t-leaf-1", childThreadsConfirmed: false },
      { threadId: "t-mid", childThreadsConfirmed: false },
      { threadId: "t-root", childThreadsConfirmed: false },
    ]);
  });
}

test("A9: race condition — live thread with lifecycleOwnerThreadId appearing after snapshot blocks delete", async () => {
  const deleted: DeleteCall[] = [];
  const { sdk, rows } = makeSdk(
    [{ id: "t-leaf-1", archivedAt: NOW - 20 * dayMs, status: "idle" }],
    deleted,
  );

  let listCalls = 0;
  const origList = sdk.list.bind(sdk);
  sdk.list = async (args) => {
    listCalls++;
    // Snapshot does 2 calls (archived: true, archived: false); inject live dependent on re-check
    if (listCalls === 3) {
      rows.push({ id: "t-new-live", lifecycleOwnerThreadId: "t-leaf-1", archivedAt: null, status: "working" });
    }
    return origList(args);
  };

  const journal = makeJournal();
  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.deepEqual(deleted, []);
  assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
  const entries = journal.list({ module: "threads.deleteArchived" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].action, "skip");
  assert.equal(entries[0].targetType, "thread");
});

test("A10: per-node threshold (hiddenAfterDays on child vs visible parent; perProject across projects)", async () => {
  // Part 1: hidden child older than hiddenAfterDays, visible parent younger than afterDays
  const deleted1: DeleteCall[] = [];
  const { sdk: sdk1 } = makeSdk(
    [
      { id: "t-root", visibility: "visible", archivedAt: NOW - 5 * dayMs, status: "idle" },
      { id: "t-leaf-1", parentThreadId: "t-root", visibility: "hidden", archivedAt: NOW - 5 * dayMs, status: "idle" },
    ],
    deleted1,
  );

  const res1 = await runThreadsDeleteArchived(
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
    { sdkThreads: sdk1, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res1.status, "ok");
  assert.deepEqual(
    deleted1.map((d) => d.threadId),
    ["t-leaf-1"],
  );

  // Part 2: nodes in different projects with perProject overrides
  const deleted2: DeleteCall[] = [];
  const { sdk: sdk2 } = makeSdk(
    [
      { id: "t-root", projectId: "proj_slow", archivedAt: NOW - 10 * dayMs, status: "idle" },
      { id: "t-leaf-1", parentThreadId: "t-root", projectId: "proj_fast", archivedAt: NOW - 10 * dayMs, status: "idle" },
    ],
    deleted2,
  );

  const res2 = await runThreadsDeleteArchived(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.deleteArchived": {
          ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
          afterDays: 14,
          perProject: { proj_fast: 5, proj_slow: 30 },
        },
      },
    },
    { sdkThreads: sdk2, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res2.status, "ok");
  assert.deepEqual(
    deleted2.map((d) => d.threadId),
    ["t-leaf-1"],
  );
});

test("A11: superseded when threads.coldStore is enabled in apply, runs normally in report or disabled", async () => {
  const row = [{ id: "t-leaf-1", archivedAt: NOW - 20 * dayMs, status: "idle" }];

  // 1) coldStore enabled + apply -> skipped, 0 deletions
  const delApply: DeleteCall[] = [];
  const resSuperseded = await runThreadsDeleteArchived(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], enabled: true, mode: "apply" },
      },
    },
    { sdkThreads: makeSdk(row, delApply).sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  assert.equal(resSuperseded.status, "skipped");
  assert.equal(resSuperseded.error, SUPERSEDED_BY_COLD_STORE);
  assert.deepEqual(delApply, []);

  // 2) coldStore enabled + report -> runs normally
  const delReport: DeleteCall[] = [];
  const resColdReport = await runThreadsDeleteArchived(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], enabled: true, mode: "report" },
      },
    },
    { sdkThreads: makeSdk(row, delReport).sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  assert.equal(resColdReport.status, "ok");
  assert.equal(delReport.length, 1);

  // 3) coldStore disabled (even if mode is apply) -> runs normally
  const delOff: DeleteCall[] = [];
  const resColdOff = await runThreadsDeleteArchived(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], enabled: false, mode: "apply" },
      },
    },
    { sdkThreads: makeSdk(row, delOff).sdk, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  assert.equal(resColdOff.status, "ok");
  assert.equal(delOff.length, 1);
});

test("A12: accounting and maxPerRun=1 on chain match identically in report and apply", async () => {
  const chain = [
    { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
    { id: "t-mid", parentThreadId: "t-root", archivedAt: NOW - 25 * dayMs, status: "idle" },
    { id: "t-leaf-1", parentThreadId: "t-mid", archivedAt: NOW - 20 * dayMs, status: "idle" },
  ];
  const cfg = {
    ...DEFAULT_CONFIG,
    enabled: true,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.deleteArchived": {
        ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
        maxPerRun: 1,
      },
    },
  };

  const jRep = makeJournal();
  const rRep = await runThreadsDeleteArchived(
    cfg,
    { sdkThreads: makeSdk(chain).sdk, journal: jRep, nowMs: () => NOW, protectionProvider: emptyProtection },
    "report",
  );
  assert.equal(rRep.itemsExamined, 3);
  assert.equal(rRep.itemsActioned, 1);
  assert.equal(rRep.skippedReasons?.["maxPerRun cap reached (1)"], 1);
  assert.equal(rRep.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
  assert.deepEqual(
    jRep.list({ module: "threads.deleteArchived" }).map((e) => e.targetId),
    ["t-leaf-1"],
  );

  const deleted: DeleteCall[] = [];
  const jApp = makeJournal();
  const rApp = await runThreadsDeleteArchived(
    cfg,
    { sdkThreads: makeSdk(chain, deleted).sdk, journal: jApp, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  assert.equal(rApp.itemsExamined, 3);
  assert.equal(rApp.itemsActioned, 1);
  assert.equal(rApp.skippedReasons?.["maxPerRun cap reached (1)"], 1);
  assert.equal(rApp.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 1);
  assert.deepEqual(deleted, [{ threadId: "t-leaf-1", childThreadsConfirmed: false }]);
});

test("A13: journal records targetType='thread', omits selection skips, records skip on pre-check failure and failed on delete error", async () => {
  const tree = [
    { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
    { id: "t-leaf-1", parentThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle" },
    { id: "t-veto", parentThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle", pinnedAt: NOW - 25 * dayMs },
  ];

  // Report mode
  const jRep = makeJournal();
  await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: makeSdk(tree).sdk, journal: jRep, nowMs: () => NOW, protectionProvider: emptyProtection },
    "report",
  );
  const repEntries = jRep.list({ module: "threads.deleteArchived" });
  assert.equal(repEntries.length, 1);
  assert.equal(repEntries[0].targetType, "thread");
  assert.equal(repEntries[0].targetId, "t-leaf-1");
  assert.equal(repEntries[0].action, "report");
  assert.equal(repEntries[0].status, "ok");

  // Apply mode
  const jApp = makeJournal();
  await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: makeSdk(tree).sdk, journal: jApp, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  const appEntries = jApp.list({ module: "threads.deleteArchived" });
  assert.equal(appEntries.length, 1);
  assert.equal(appEntries[0].targetType, "thread");
  assert.equal(appEntries[0].targetId, "t-leaf-1");
  assert.equal(appEntries[0].action, "delete");
  assert.equal(appEntries[0].status, "ok");

  // Delete failure
  const jFail = makeJournal();
  const { sdk: sdkFail } = makeSdk(
    [{ id: "t-leaf-1", archivedAt: NOW - 20 * dayMs, status: "idle" }],
    [],
    { failDeleteIds: new Set(["t-leaf-1"]) },
  );
  await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdkFail, journal: jFail, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  const failEntries = jFail.list({ module: "threads.deleteArchived" });
  assert.equal(failEntries.length, 1);
  assert.equal(failEntries[0].targetType, "thread");
  assert.equal(failEntries[0].action, "delete");
  assert.equal(failEntries[0].status, "failed");
});

test("A14: works without experimental_listDescendants, and never calls it when present", async () => {
  const tree = [
    { id: "t-root", archivedAt: NOW - 30 * dayMs, status: "idle" },
    { id: "t-leaf-1", parentThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle" },
    { id: "t-veto", parentThreadId: "t-root", archivedAt: NOW - 20 * dayMs, status: "idle", pinnedAt: NOW - 25 * dayMs },
  ];

  // Without method
  const del1: DeleteCall[] = [];
  const { sdk: sdkNoMethod } = makeSdk(tree, del1);
  assert.equal(sdkNoMethod.experimental_listDescendants, undefined);
  const r1 = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdkNoMethod, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  assert.equal(r1.status, "ok");
  assert.deepEqual(del1, [{ threadId: "t-leaf-1", childThreadsConfirmed: false }]);

  // With method present -> never called
  let descCalls = 0;
  const del2: DeleteCall[] = [];
  const { sdk: sdkWithMethod } = makeSdk(tree, del2, {
    includeExperimentalDescendants: true,
    onExperimentalDescendants: () => {
      descCalls++;
    },
  });
  const r2 = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdkWithMethod, journal: makeJournal(), nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );
  assert.equal(r2.status, "ok");
  assert.equal(descCalls, 0);
  assert.deepEqual(del2, [{ threadId: "t-leaf-1", childThreadsConfirmed: false }]);
});

test("§11.8: threads.deleteArchived in report mode identifies eligible nodes without deletion", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "thr-old-root", archivedAt: NOW - 20 * dayMs, status: "idle" },
      { id: "thr-old-child", parentThreadId: "thr-old-root", archivedAt: NOW - 18 * dayMs, status: "idle" },
      { id: "thr-recent-root", archivedAt: NOW - 3 * dayMs, status: "idle" },
    ],
    deleted,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection },
    "report",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsExamined, 3);
  assert.equal(res.itemsActioned, 2);
  assert.equal(deleted.length, 0);
  const entries = journal.list();
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.action === "report" && e.targetType === "thread"));
  assert.deepEqual(
    entries.map((e) => e.targetId).reverse(),
    ["thr-old-child", "thr-old-root"],
  );
});

test("§11.8 / §11.9: apply deletes oldest archived threads first and respects maxPerRun", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "thr-tree1", archivedAt: NOW - 20 * dayMs, status: "idle" },
      { id: "thr-tree2", archivedAt: NOW - 25 * dayMs, status: "idle" },
      { id: "thr-tree3", archivedAt: NOW - 30 * dayMs, status: "idle" },
    ],
    deleted,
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
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 2);
  assert.deepEqual(
    deleted.map((d) => d.threadId),
    ["thr-tree3", "thr-tree2"],
  );
  const entries = journal.list();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].action, "delete");
});

test("§12.2: apply skips deletion if backupCheck fails", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk([{ id: "thr-tree1", archivedAt: NOW - 20 * dayMs, status: "idle" }], deleted);

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: sdk,
      journal,
      nowMs: () => NOW,
      protectionProvider: emptyProtection,
      mockBackupCheck: () => ({ ok: false, reasons: ["Backup is stale: 35 hours old"] }),
    },
    "apply",
  );

  assert.equal(res.status, "skipped");
  assert.equal(deleted.length, 0);
  const entries = journal.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "skipped");
  assert.ok(entries[0].reason?.includes("Backup is stale"));
});

test("blocker 1: live grandchild at depth 2 retains archived parent and root", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "thr-root", archivedAt: NOW - 20 * dayMs, status: "idle" },
      { id: "thr-child", parentThreadId: "thr-root", archivedAt: NOW - 19 * dayMs, status: "idle" },
      { id: "thr-grandchild", parentThreadId: "thr-child", archivedAt: null, status: "idle" },
    ],
    deleted,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.equal(deleted.length, 0);
  assert.equal(res.skippedReasons?.[BLOCKED_BY_RETAINED_DEPENDENT], 2);
});

test("blocker 2: runtime automation target data vetoes deletion", async () => {
  const journal = makeJournal();
  const { sdk } = makeSdk([{ id: "thr-root", archivedAt: NOW - 20 * dayMs, status: "idle" }]);
  const protectionProvider = async () => {
    const snapshot = emptyProtectionSnapshot();
    snapshot.automationTargets.add("thr-root");
    return snapshot;
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider },
    "report",
  );

  assert.equal(res.itemsActioned, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("automation target")));
});

test("blocker 2: unavailable protection data fails the pass closed", async () => {
  const journal = makeJournal();
  const { sdk } = makeSdk([{ id: "thr-root", archivedAt: NOW - 20 * dayMs, status: "idle" }]);
  const protectionProvider = async () => {
    const snapshot = emptyProtectionSnapshot();
    snapshot.unavailable.push("Automations RPC unavailable");
    return snapshot;
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider },
    "report",
  );

  assert.equal(res.status, "skipped");
  assert.equal(res.itemsActioned, 0);
});

test("blocker 3: pinned state is re-checked immediately before delete", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];
  const { sdk, rows } = makeSdk(
    [{ id: "thr-root", archivedAt: NOW - 20 * dayMs, status: "idle", pinnedAt: null }],
    deleted,
  );

  let listCalls = 0;
  const origList = sdk.list.bind(sdk);
  sdk.list = async (args) => {
    listCalls++;
    if (listCalls === 3) {
      rows[0].pinnedAt = NOW;
    }
    return origList(args);
  };

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(deleted.length, 0);
  assert.equal(res.itemsActioned, 0);
  assert.ok(Object.keys(res.skippedReasons ?? {}).some((r) => r.includes("pinned")));
});

test("owner requirement 1: archived subtree under live coordinator is deleted bottom-up with childThreadsConfirmed: false", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];
  const { sdk } = makeSdk(
    [
      { id: "thr-coordinator", status: "working", archivedAt: null, parentThreadId: null },
      { id: "thr-sub1", parentThreadId: "thr-coordinator", archivedAt: NOW - 20 * dayMs, status: "idle" },
      { id: "thr-sub1-child", parentThreadId: "thr-sub1", archivedAt: NOW - 18 * dayMs, status: "idle" },
    ],
    deleted,
  );

  const res = await runThreadsDeleteArchived(
    { ...DEFAULT_CONFIG, enabled: true },
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 2);
  assert.deepEqual(deleted, [
    { threadId: "thr-sub1-child", childThreadsConfirmed: false },
    { threadId: "thr-sub1", childThreadsConfirmed: false },
  ]);
});

test("owner requirement 2 & blocker 4: pagination retrieves threads beyond first 500 limit", async () => {
  const journal = makeJournal();
  const deleted: DeleteCall[] = [];

  const allArchivedRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 550; i++) {
    allArchivedRows.push({ id: `thr-fresh-${i}`, archivedAt: NOW - 1 * dayMs, status: "idle" });
  }
  for (let i = 0; i < 150; i++) {
    allArchivedRows.push({ id: `thr-old-${i}`, archivedAt: NOW - 20 * dayMs, status: "idle" });
  }

  const { sdk } = makeSdk(allArchivedRows, deleted);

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
    { sdkThreads: sdk, journal, nowMs: () => NOW, protectionProvider: emptyProtection, mockBackupCheck: okBackup },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 50);
  assert.equal(deleted.length, 50);
  assert.ok(deleted[0].threadId.startsWith("thr-old-"));
});

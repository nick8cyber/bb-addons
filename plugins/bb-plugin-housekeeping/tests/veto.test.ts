import assert from "node:assert/strict";
import test from "node:test";
import { evaluateThreadVeto, evaluateTreeForDeletion } from "../src/veto.js";
import { runThreadsArchiveIdle } from "../src/modules/threads-archive-idle.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { emptyProtectionSnapshot } from "../src/protection.js";
import { MockThreadEventReader } from "../src/thread-events.js";
import type { ProtectConfig, VetoCheckInput } from "../src/types.js";

const DEFAULT_PROTECT: ProtectConfig = {
  threads: ["thr-veto-1"],
  projects: ["proj-protected"],
  automationTargets: true,
  orchestratorRescue: true,
};

test("§11.2: Active and running threads are strictly vetoed", () => {
  const activeThread: VetoCheckInput = { threadId: "thr-1", status: "active" };
  const runningThread: VetoCheckInput = { threadId: "thr-2", status: "running" };
  const idleThread: VetoCheckInput = { threadId: "thr-3", status: "idle" };

  assert.equal(evaluateThreadVeto(activeThread, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(runningThread, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(idleThread, DEFAULT_PROTECT).allowed, true);
});

test("§11.2: Pinned threads are strictly vetoed", () => {
  const pinned: VetoCheckInput = { threadId: "thr-pin", pinnedAt: Date.now() };
  const unpinned: VetoCheckInput = { threadId: "thr-unpin", pinnedAt: null };

  assert.equal(evaluateThreadVeto(pinned, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(unpinned, DEFAULT_PROTECT).allowed, true);
});

test("§11.2: Threads in protect.threads and projects in protect.projects are vetoed", () => {
  const protThread: VetoCheckInput = { threadId: "thr-veto-1" };
  const normalThread: VetoCheckInput = { threadId: "thr-ok" };
  const protProject: VetoCheckInput = { threadId: "thr-p1", projectId: "proj-protected" };
  const normalProject: VetoCheckInput = { threadId: "thr-p2", projectId: "proj-other" };

  assert.equal(evaluateThreadVeto(protThread, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(normalThread, DEFAULT_PROTECT).allowed, true);
  assert.equal(evaluateThreadVeto(protProject, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(normalProject, DEFAULT_PROTECT).allowed, true);
});

test("§11.2: Automation targets and duty threads are vetoed", () => {
  const autoTarget: VetoCheckInput = { threadId: "thr-auto", isAutomationTarget: true };
  const dutyThread: VetoCheckInput = { threadId: "thr-duty", isDutyThread: true };

  assert.equal(evaluateThreadVeto(autoTarget, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(dutyThread, DEFAULT_PROTECT).allowed, false);

  // If automationTargets is false, it is not vetoed by that rule
  assert.equal(
    evaluateThreadVeto(autoTarget, { ...DEFAULT_PROTECT, automationTargets: false }).allowed,
    true,
  );
});

test("§11.2: Threads with undelivered orchestrator rescue work are vetoed", () => {
  const rescueThread: VetoCheckInput = { threadId: "thr-rescue", hasOrchestratorRescue: true };

  assert.equal(evaluateThreadVeto(rescueThread, DEFAULT_PROTECT).allowed, false);
  assert.equal(
    evaluateThreadVeto(rescueThread, { ...DEFAULT_PROTECT, orchestratorRescue: false }).allowed,
    true,
  );
});

test("§12.5: Live giant threads (>25000 events) are strictly vetoed from deletion/archiving", () => {
  const liveGiant: VetoCheckInput = { threadId: "thr-giant", eventCount: 26000, archivedAt: null };
  const normalThread: VetoCheckInput = { threadId: "thr-norm", eventCount: 1500, archivedAt: null };

  assert.equal(evaluateThreadVeto(liveGiant, DEFAULT_PROTECT).allowed, false);
  assert.equal(evaluateThreadVeto(normalThread, DEFAULT_PROTECT).allowed, true);
});

test("§11.3: Tree deletion requires ALL nodes in tree to be archived longer than threshold", () => {
  const now = Date.now();
  const dayMs = 24 * 3600 * 1000;
  const thresholdDays = 14;

  const oldArchiveDate = now - 20 * dayMs; // 20 days ago (> 14)
  const recentArchiveDate = now - 5 * dayMs; // 5 days ago (< 14)

  // Case 1: Root and child both archived 20 days ago -> ELIGIBLE
  const rootOld: VetoCheckInput = { threadId: "thr-root", archivedAt: oldArchiveDate };
  const childOld: VetoCheckInput = { threadId: "thr-child", archivedAt: oldArchiveDate };

  const eval1 = evaluateTreeForDeletion(rootOld, [childOld], DEFAULT_PROTECT, thresholdDays, now);
  assert.equal(eval1.eligibleForDeletion, true);
  assert.equal(eval1.vetoReasons.length, 0);

  // Case 2: Root archived 20d ago, child archived 5d ago -> REJECTED
  const childRecent: VetoCheckInput = { threadId: "thr-child-recent", archivedAt: recentArchiveDate };
  const eval2 = evaluateTreeForDeletion(rootOld, [childRecent], DEFAULT_PROTECT, thresholdDays, now);
  assert.equal(eval2.eligibleForDeletion, false);
  assert.ok(eval2.vetoReasons.some((r) => r.reason.includes("Archived too recently")));

  // Case 3: Root archived 20d ago, child NOT archived (archivedAt null) -> REJECTED
  const childActive: VetoCheckInput = { threadId: "thr-child-active", archivedAt: null };
  const eval3 = evaluateTreeForDeletion(rootOld, [childActive], DEFAULT_PROTECT, thresholdDays, now);
  assert.equal(eval3.eligibleForDeletion, false);
  assert.ok(eval3.vetoReasons.some((r) => r.reason.includes("Thread is not archived")));

  // Case 4: Child is pinned -> REJECTED
  const childPinned: VetoCheckInput = { threadId: "thr-child-pinned", archivedAt: oldArchiveDate, pinnedAt: oldArchiveDate };
  const eval4 = evaluateTreeForDeletion(rootOld, [childPinned], DEFAULT_PROTECT, thresholdDays, now);
  assert.equal(eval4.eligibleForDeletion, false);
  assert.ok(eval4.vetoReasons.some((r) => r.reason.includes("Thread is pinned")));
});

test("C1: orchestratorRescue is an unconditional VETO for delete regardless of record age", () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const dayMs = 24 * 3600 * 1000;
  const protect: ProtectConfig = { ...DEFAULT_PROTECT, orchestratorRescueColdStoreGraceDays: 7 };

  for (const ageDays of [1, 100]) {
    const thread: VetoCheckInput = {
      threadId: `t-veto-${ageDays}`,
      hasOrchestratorRescue: true,
      orchestratorRescueRecordedAt: now - ageDays * dayMs,
    };
    const res = evaluateThreadVeto(thread, protect, { action: "delete", nowMs: now });
    assert.equal(res.allowed, false, `delete must veto rescue age ${ageDays}d`);
  }
});

test("C2: orchestratorRescue for cold-store holds at 7d - 1ms and allows at exactly 7d", () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const dayMs = 24 * 3600 * 1000;
  const protect: ProtectConfig = { ...DEFAULT_PROTECT, orchestratorRescueColdStoreGraceDays: 7 };

  const justUnder: VetoCheckInput = {
    threadId: "t-veto-under",
    hasOrchestratorRescue: true,
    orchestratorRescueRecordedAt: now - (7 * dayMs - 1),
  };
  assert.equal(
    evaluateThreadVeto(justUnder, protect, { action: "cold-store", nowMs: now }).allowed,
    false,
  );

  const exactGrace: VetoCheckInput = {
    threadId: "t-veto-exact",
    hasOrchestratorRescue: true,
    orchestratorRescueRecordedAt: now - 7 * dayMs,
  };
  assert.equal(
    evaluateThreadVeto(exactGrace, protect, { action: "cold-store", nowMs: now }).allowed,
    true,
  );
});

test("C3: orchestratorRescue for cold-store fails closed when timestamp is missing, NaN, 0, or in the future", () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const protect: ProtectConfig = { ...DEFAULT_PROTECT, orchestratorRescueColdStoreGraceDays: 7 };

  for (const badTs of [undefined, null, Number.NaN, 0, -100, now + 1000]) {
    const thread: VetoCheckInput = {
      threadId: "t-veto-bad-ts",
      hasOrchestratorRescue: true,
      orchestratorRescueRecordedAt: badTs as number | null | undefined,
    };
    assert.equal(
      evaluateThreadVeto(thread, protect, { action: "cold-store", nowMs: now }).allowed,
      false,
      `expected fail-closed for timestamp=${String(badTs)}`,
    );
  }
});

test("C5: threads.archiveIdle vetoes orchestratorRescue regardless of rescue record age", async () => {
  const now = Date.UTC(2026, 11, 29, 12, 0, 0);
  const dayMs = 24 * 3600 * 1000;
  const journal = new JournalStore(createTestDb());
  journal.init();
  const archived: string[] = [];

  const sub = {
    id: "t-veto-sub",
    parentThreadId: "t-root",
    visibility: "hidden",
    status: "idle",
    originPluginId: "tasks",
    updatedAt: now - 10 * dayMs,
    archivedAt: null,
  };

  const res = await runThreadsArchiveIdle(
    {
      ...DEFAULT_CONFIG,
      enabled: true,
      modules: {
        ...DEFAULT_CONFIG.modules,
        "threads.archiveIdle": {
          ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
          enabled: true,
          mode: "apply",
          archiveHiddenSubagents: { enabled: true, afterDays: 2, origins: ["tasks"] },
        },
      },
    },
    {
      sdkThreads: {
        list: async () => [sub],
        get: async () => sub,
        archive: async ({ threadId }) => {
          archived.push(threadId);
        },
        experimental_listDescendants: async ({ threadIds }) => ({
          threads: threadIds.map((id) => ({ threadId: id, descendantIds: [] })),
        }),
      },
      journal,
      nowMs: () => now,
      eventReader: new MockThreadEventReader({ "t-veto-sub": 5 }),
      protectionProvider: async () => {
        const snap = emptyProtectionSnapshot();
        snap.orchestratorRescues.add("t-veto-sub");
        snap.orchestratorRescueRecordedAt!.set("t-veto-sub", now - 100 * dayMs);
        snap.checked = { automations: true, orchestrator: true };
        return snap;
      },
    },
    "apply",
  );

  assert.equal(res.status, "ok");
  assert.equal(res.itemsActioned, 0);
  assert.deepEqual(archived, []);
});

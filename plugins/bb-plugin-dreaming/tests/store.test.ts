import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { undoProposal } from "../src/apply.js";
import type { MemoryClient } from "../src/memory-client.js";
import { resolveKnowledgeRoots } from "../src/settings.js";
import {
  DREAM_MIGRATIONS,
  DREAMS_EXPORT_MARKER,
  appendDiary,
  commitRunProposalsAndThemes,
  exportDreamsMd,
  insertBackupStep,
  listBackupsForProposal,
  listDiaryRows,
  pruneDiary,
  rotateBackups,
  tryAcquireRunLock,
  updateProposalRow,
  updateRun,
} from "../src/store.js";

function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of DREAM_MIGRATIONS) {
    db.exec(sql);
  }
  return db;
}

test("D6 store: backup rotation keeps 50 applied/auto_applied proposals and 20 runs", async () => {
  const db = createTestDb();
  try {
    // 1. Test 50-proposal cap across 2 runs (30 applied + 30 auto_applied = 60)
    const lock1 = tryAcquireRunLock(db, { projectId: "proj_demo", trigger: "manual", mode: "full", applyMode: "smart-auto", startedAt: 1000 });
    assert.equal(lock1.ok, true);
    updateRun(db, lock1.runId, { status: "succeeded", finished_at: 2000 });

    const lock2 = tryAcquireRunLock(db, { projectId: "proj_demo", trigger: "manual", mode: "full", applyMode: "smart-auto", startedAt: 3000 });
    assert.equal(lock2.ok, true);
    updateRun(db, lock2.runId, { status: "succeeded", finished_at: 4000 });

    const createdIds: number[] = [];
    for (let i = 1; i <= 60; i++) {
      const runId = i <= 30 ? lock1.runId : lock2.runId;
      const committed = commitRunProposalsAndThemes(db, {
        runId,
        themesJson: "[]",
        proposals: [
          {
            runId,
            projectId: "proj_demo",
            kind: "memory.update",
            semanticTitle: `Update #${i}`,
            themeId: "t1",
            rationale: "reason",
            payloadJson: "{}",
            beforeJson: "{}",
            afterJson: "{}",
            beforeText: "a",
            afterText: "b",
            signalsJson: "{}",
            score: 80,
            evidenceRefsJson: "[]",
            fingerprint: `fp-${i}`,
            createdAt: 1000 + i,
          },
        ],
        initialDroppedCount: 0,
        now: 1000 + i,
      });
      const pid = committed.insertedIds[0];
      createdIds.push(pid);
      updateProposalRow(db, pid, {
        status: i <= 30 ? "applied" : "auto_applied",
        decided_at: 5000 + i,
      });
      insertBackupStep(db, {
        proposalId: pid,
        runId,
        step: 1,
        targetKind: "memory",
        targetRef: `mem_${i}`,
        op: "update",
        createdAt: 5000 + i,
      });
    }

    rotateBackups(db);
    // First 10 oldest proposals should have backups expired, newest 50 preserved
    assert.equal(listBackupsForProposal(db, createdIds[0]).length, 0);
    assert.equal(listBackupsForProposal(db, createdIds[9]).length, 0);
    assert.equal(listBackupsForProposal(db, createdIds[10]).length, 1);
    assert.equal(listBackupsForProposal(db, createdIds[59]).length, 1);

    // Undoing an expired proposal returns backup-expired
    const dummyMemoryClient: MemoryClient = {
      listMemories: async () => [],
      updateMemory: async () => {
        throw new Error("not called");
      },
      deleteMemory: async () => {
        throw new Error("not called");
      },
      createMemory: async () => {
        throw new Error("not called");
      },
    };
    const expiredUndo = await undoProposal(createdIds[0], {
      db,
      memoryClient: dummyMemoryClient,
      getAcceptedRoots: async () => [],
      getDreamsExportPath: async () => "",
    });
    assert.equal(expiredUndo.outcome, "backup-expired");

    // 2. Test 20-run cap on a fresh DB
    const db2 = createTestDb();
    const runProposalIds: number[] = [];
    for (let r = 1; r <= 22; r++) {
      const lk = tryAcquireRunLock(db2, {
        projectId: "proj_demo",
        trigger: "manual",
        mode: "full",
        applyMode: "smart-auto",
        startedAt: r * 1000,
      });
      assert.equal(lk.ok, true);
      updateRun(db2, lk.runId, { status: "succeeded", finished_at: r * 1000 + 500 });
      const c = commitRunProposalsAndThemes(db2, {
        runId: lk.runId,
        themesJson: "[]",
        proposals: [
          {
            runId: lk.runId,
            projectId: "proj_demo",
            kind: "memory.update",
            semanticTitle: `Run ${r}`,
            themeId: "t1",
            rationale: "r",
            payloadJson: "{}",
            beforeJson: "{}",
            afterJson: "{}",
            beforeText: "a",
            afterText: "b",
            signalsJson: "{}",
            score: 80,
            evidenceRefsJson: "[]",
            fingerprint: `rfp-${r}`,
            createdAt: r * 1000,
          },
        ],
        initialDroppedCount: 0,
        now: r * 1000,
      });
      const pid = c.insertedIds[0];
      runProposalIds.push(pid);
      updateProposalRow(db2, pid, { status: "applied", decided_at: r * 1000 + 600 });
      insertBackupStep(db2, {
        proposalId: pid,
        runId: lk.runId,
        step: 1,
        targetKind: "memory",
        targetRef: `mem_${r}`,
        op: "update",
        createdAt: r * 1000 + 600,
      });
    }
    rotateBackups(db2);
    assert.equal(listBackupsForProposal(db2, runProposalIds[0]).length, 0);
    assert.equal(listBackupsForProposal(db2, runProposalIds[1]).length, 0);
    assert.equal(listBackupsForProposal(db2, runProposalIds[2]).length, 1);
    assert.equal(listBackupsForProposal(db2, runProposalIds[21]).length, 1);

    // 3. Undone/failed runs do NOT displace the 20 applied runs and their old backups are purged
    const undoneIds: number[] = [];
    for (let u = 1; u <= 3; u++) {
      const lk = tryAcquireRunLock(db2, {
        projectId: "proj_demo",
        trigger: "manual",
        mode: "full",
        applyMode: "smart-auto",
        startedAt: (22 + u) * 1000,
      });
      assert.equal(lk.ok, true);
      updateRun(db2, lk.runId, { status: "succeeded", finished_at: (22 + u) * 1000 + 500 });
      const c = commitRunProposalsAndThemes(db2, {
        runId: lk.runId,
        themesJson: "[]",
        proposals: [
          {
            runId: lk.runId,
            projectId: "proj_demo",
            kind: "memory.update",
            semanticTitle: `Undone Run ${u}`,
            themeId: "t1",
            rationale: "r",
            payloadJson: "{}",
            beforeJson: "{}",
            afterJson: "{}",
            beforeText: "a",
            afterText: "b",
            signalsJson: "{}",
            score: 80,
            evidenceRefsJson: "[]",
            fingerprint: `ufp-${u}`,
            createdAt: (22 + u) * 1000,
          },
        ],
        initialDroppedCount: 0,
        now: (22 + u) * 1000,
      });
      const pid = c.insertedIds[0];
      undoneIds.push(pid);
      updateProposalRow(db2, pid, { status: u === 3 ? "failed" : "undone", decided_at: (22 + u) * 1000 + 600 });
      insertBackupStep(db2, {
        proposalId: pid,
        runId: lk.runId,
        step: 1,
        targetKind: "memory",
        targetRef: `mem_u_${u}`,
        op: "update",
        createdAt: (22 + u) * 1000 + 600,
      });
    }
    rotateBackups(db2);
    // All 20 applied runs (indices 2..21) must still be preserved; undone/failed backups purged
    assert.equal(listBackupsForProposal(db2, runProposalIds[2]).length, 1);
    assert.equal(listBackupsForProposal(db2, runProposalIds[21]).length, 1);
    for (const uid of undoneIds) {
      assert.equal(listBackupsForProposal(db2, uid).length, 0);
    }
    db2.close();
  } finally {
    db.close();
  }
});

test("D6 store: DREAMS.md export anti-wipe refuses foreign file and >50% shrink", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-export-"));
  const db = createTestDb();
  try {
    const { accepted } = await resolveKnowledgeRoots([tmp]);
    const exportPath = path.join(accepted[0], "DREAMS.md");

    // Foreign file without marker -> refused
    await writeFile(exportPath, "# User handwritten notes\nDo not touch.\n", "utf8");
    const foreignRes = await exportDreamsMd(db, {
      dreamsExportPath: exportPath,
      acceptedRoots: accepted,
      now: 10_000,
    });
    assert.deepEqual(foreignRes, { ok: false, reason: "export-foreign-file" });
    assert.equal(await readFile(exportPath, "utf8"), "# User handwritten notes\nDo not touch.\n");

    // Existing marked file > 1 KiB that would shrink by >50% -> refused
    const largeContent = `${DREAMS_EXPORT_MARKER}\n\n${"x".repeat(2500)}\n`;
    await writeFile(exportPath, largeContent, "utf8");
    const shrinkRes = await exportDreamsMd(db, {
      dreamsExportPath: exportPath,
      acceptedRoots: accepted,
      now: 20_000,
    });
    assert.deepEqual(shrinkRes, { ok: false, reason: "export-would-wipe" });
    assert.equal(await readFile(exportPath, "utf8"), largeContent);

    // Clean export to fresh path -> succeeds with marker
    await rm(exportPath);
    const okRes = await exportDreamsMd(db, {
      dreamsExportPath: exportPath,
      acceptedRoots: accepted,
      now: 30_000,
    });
    assert.deepEqual(okRes, { ok: true, written: true });
    const written = await readFile(exportPath, "utf8");
    assert.ok(written.startsWith(DREAMS_EXPORT_MARKER));

    // Diary pruning removes old entries (>90d)
    const now = Date.now();
    appendDiary(db, { event: "run-started", level: "info", message: "old", createdAt: now - 100 * 86_400_000 });
    pruneDiary(db, now);
    assert.ok(listDiaryRows(db, 100).every((r) => r.message !== "old"));
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  applyAll,
  applyProposal,
  rejectProposal,
  undoProposal,
  type ApplyDeps,
} from "../src/apply.js";
import { createMemoryClient, type MemoryRecord, type PluginsRpcLike } from "../src/memory-client.js";
import { resolveKnowledgeRoots } from "../src/settings.js";
import {
  DREAM_MIGRATIONS,
  commitRunProposalsAndThemes,
  getProposalRow,
  listBackupsForProposal,
  tryAcquireRunLock,
  type ProposalKind,
} from "../src/store.js";

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function createFakeMemoryEnv(initial: MemoryRecord[]) {
  const store = new Map(initial.map((m) => [m.id, { ...m, tags: [...m.tags] }]));
  let nextSeq = 100;
  let failNextDeleteId: string | null = null;
  const execCalls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];

  const plugins: PluginsRpcLike = {
    async callRpc<TOutput>(args: { pluginId: string; method: string; input?: unknown }) {
      assert.equal(args.pluginId, "memory");
      if (args.method === "listMemories") {
        return { memories: [...store.values()].map((m) => ({ ...m, tags: [...m.tags] })) } as TOutput;
      }
      if (args.method === "updateMemory") {
        const inp = args.input as {
          id: string;
          expectedVersion: number;
          summary: string;
          details: string;
          kind: MemoryRecord["kind"];
          tags: string[];
          importance: number;
          pinned: boolean;
        };
        const cur = store.get(inp.id);
        if (!cur) throw new Error("not found");
        if (cur.version !== inp.expectedVersion) throw new Error("version conflict");
        const updated: MemoryRecord = {
          ...cur,
          summary: inp.summary,
          details: inp.details,
          kind: inp.kind,
          tags: [...inp.tags],
          importance: inp.importance,
          pinned: inp.pinned,
          version: cur.version + 1,
          updatedAt: cur.updatedAt + 1000,
        };
        store.set(updated.id, updated);
        return { memory: { ...updated, tags: [...updated.tags] } } as TOutput;
      }
      if (args.method === "deleteMemory") {
        const inp = args.input as { id: string; expectedVersion: number };
        if (failNextDeleteId === inp.id) {
          failNextDeleteId = null;
          throw new Error("simulated rpc transport failure");
        }
        const cur = store.get(inp.id);
        if (!cur) throw new Error("not found");
        if (cur.version !== inp.expectedVersion) throw new Error("version conflict");
        store.delete(inp.id);
        return { deleted: { id: cur.id, version: cur.version + 1 } } as TOutput;
      }
      throw new Error(`unexpected rpc method ${args.method}`);
    },
  };

  const memoryClient = createMemoryClient({
    plugins,
    baseEnv: { PATH: "/usr/bin", BB_PROJECT_ID: "should-be-stripped-for-global" },
    execFile: async (file, args, options) => {
      execCalls.push({ file, args: [...args], env: options.env });
      // Parse `bb memory add ...` arguments
      const getFlag = (name: string): string | undefined => {
        const idx = args.indexOf(name);
        return idx >= 0 ? args[idx + 1] : undefined;
      };
      const scope = (getFlag("--scope") ?? "project") as "global" | "project";
      const name = getFlag("--name")!;
      const summary = getFlag("--summary")!;
      const details = getFlag("--details")!;
      const reason = getFlag("--reason") ?? "";
      const kind = (getFlag("--kind") ?? "fact") as MemoryRecord["kind"];
      const tagsRaw = getFlag("--tag");
      const tags = tagsRaw ? tagsRaw.split(",").filter(Boolean) : [];
      const importance = Number(getFlag("--importance") ?? "50");
      const pinned = args.includes("--pinned");
      const projectId = scope === "project" ? options.env?.BB_PROJECT_ID ?? null : null;

      const id = `mem_created_${nextSeq++}`;
      const rec: MemoryRecord = {
        id,
        scope,
        projectId,
        name,
        summary,
        details,
        kind,
        tags,
        importance,
        pinned,
        sourceThreadId: null,
        writeReason: reason,
        version: 1,
        createdAt: Date.now() + nextSeq,
        updatedAt: Date.now() + nextSeq,
      };
      store.set(id, rec);
      return { stdout: JSON.stringify(rec), stderr: "" };
    },
  });

  return {
    store,
    memoryClient,
    execCalls,
    setFailNextDelete(id: string) {
      failNextDeleteId = id;
    },
  };
}

function createDbWithRun(): { db: Database.Database; runId: number } {
  const db = new Database(":memory:");
  for (const sql of DREAM_MIGRATIONS) {
    db.exec(sql);
  }
  const lock = tryAcquireRunLock(db, {
    projectId: "proj_demo",
    trigger: "manual",
    mode: "full",
    applyMode: "manual",
    startedAt: 1000,
  });
  assert.equal(lock.ok, true);
  return { db, runId: lock.runId };
}

function insertProposal(
  db: Database.Database,
  runId: number,
  kind: ProposalKind,
  payload: unknown,
  fp: string,
  extra?: { beforeJson?: string; afterJson?: string },
): number {
  const res = commitRunProposalsAndThemes(db, {
    runId,
    themesJson: "[]",
    proposals: [
      {
        runId,
        projectId: "proj_demo",
        kind,
        semanticTitle: `Title ${fp}`,
        themeId: "t1",
        rationale: "rationale",
        payloadJson: JSON.stringify(payload),
        beforeJson: extra?.beforeJson ?? "{}",
        afterJson: extra?.afterJson ?? "{}",
        beforeText: "before",
        afterText: "after",
        signalsJson: "{}",
        score: 80,
        evidenceRefsJson: "[]",
        fingerprint: fp,
        createdAt: 2000,
      },
    ],
    initialDroppedCount: 0,
    now: 2000,
  });
  return res.insertedIds[0];
}

function makeRec(overrides: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "mem_example01",
    scope: "project",
    projectId: "proj_demo",
    name: "rule-one",
    summary: "Original summary",
    details: "Original details",
    kind: "fact",
    tags: ["ops"],
    importance: 60,
    pinned: false,
    sourceThreadId: null,
    writeReason: "seed",
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("D6 apply & undo: all 7 proposal types apply and cleanly roll back", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-apply-"));
  const { db, runId } = createDbWithRun();
  try {
    const { accepted } = await resolveKnowledgeRoots([tmp]);
    const rootReal = accepted[0];
    const kbFile = path.join(rootReal, "note.md");
    const kbOriginal = "# Title\nOld content\n";
    const kbUpdated = "# Title\nNew content\n";
    await writeFile(kbFile, kbOriginal, "utf8");

    const mKeep = makeRec({ id: "mem_keep", name: "keep-note" });
    const mMerge = makeRec({ id: "mem_merge", name: "dup-note", scope: "global", projectId: null });
    const mUpd = makeRec({ id: "mem_upd", name: "upd-note" });
    const mPrune = makeRec({ id: "mem_prune", name: "prune-note" });
    const mPinned = makeRec({ id: "mem_pinned", name: "pinned-note", pinned: true });

    const env = createFakeMemoryEnv([mKeep, mMerge, mUpd, mPrune, mPinned]);
    const deps: ApplyDeps = {
      db,
      memoryClient: env.memoryClient,
      getAcceptedRoots: async () => accepted,
      getDreamsExportPath: async () => "",
    };

    // 1. memory.merge
    const pMerge = insertProposal(
      db,
      runId,
      "memory.merge",
      {
        keepId: "mem_keep",
        keepExpectedVersion: 1,
        mergeIds: ["mem_merge"],
        mergeExpectedVersions: { mem_merge: 1 },
        summary: "Merged summary",
        details: "Merged details",
        tags: ["ops", "merged"],
        kind: "fact",
        importance: 75,
      },
      "fp-merge",
    );
    assert.equal((await applyProposal(pMerge, {}, deps)).outcome, "applied");
    assert.equal(env.store.get("mem_keep")?.summary, "Merged summary");
    assert.equal(env.store.has("mem_merge"), false);
    assert.equal((await undoProposal(pMerge, deps)).outcome, "undone");
    assert.equal(env.store.get("mem_keep")?.summary, "Original summary");
    const mergeBackups = listBackupsForProposal(db, pMerge);
    const delBackup = mergeBackups.find((b) => b.op === "delete");
    assert.ok(delBackup?.restored_ref, "Deleted memory restored_ref must record new ID");
    assert.equal(env.store.has(delBackup!.restored_ref!), true);
    // Global memory restore must NOT pass BB_PROJECT_ID
    const lastGlobalAdd = env.execCalls[env.execCalls.length - 1];
    assert.equal(lastGlobalAdd.env?.BB_PROJECT_ID, undefined);

    // 2. memory.update
    const pUpd = insertProposal(
      db,
      runId,
      "memory.update",
      { memoryId: "mem_upd", expectedVersion: 1, summary: "Updated summary" },
      "fp-upd",
    );
    assert.equal((await applyProposal(pUpd, {}, deps)).outcome, "applied");
    assert.equal(env.store.get("mem_upd")?.summary, "Updated summary");
    assert.equal((await undoProposal(pUpd, deps)).outcome, "undone");
    assert.equal(env.store.get("mem_upd")?.summary, "Original summary");

    // 3. memory.prune
    const pPrune = insertProposal(
      db,
      runId,
      "memory.prune",
      { memoryId: "mem_prune", expectedVersion: 1 },
      "fp-prune",
    );
    assert.equal((await applyProposal(pPrune, {}, deps)).outcome, "applied");
    assert.equal(env.store.has("mem_prune"), false);
    assert.equal((await undoProposal(pPrune, deps)).outcome, "undone");
    const pruneBackup = listBackupsForProposal(db, pPrune)[0];
    assert.ok(pruneBackup.restored_ref);
    assert.equal(env.store.get(pruneBackup.restored_ref!)?.name, "prune-note");
    // Project memory restore MUST pass BB_PROJECT_ID
    const lastProjAdd = env.execCalls[env.execCalls.length - 1];
    assert.equal(lastProjAdd.env?.BB_PROJECT_ID, "proj_demo");

    // 4. memory.promote
    const pPromote = insertProposal(
      db,
      runId,
      "memory.promote",
      {
        scope: "project",
        projectId: "proj_demo",
        name: "promoted-rule",
        summary: "Promoted summary",
        details: "Promoted details",
        kind: "decision",
        tags: ["arch"],
        importance: 80,
        reason: "confirmed across threads",
      },
      "fp-promote",
    );
    assert.equal((await applyProposal(pPromote, {}, deps)).outcome, "applied");
    const promoted = [...env.store.values()].find((m) => m.name === "promoted-rule");
    assert.ok(promoted);
    assert.equal((await undoProposal(pPromote, deps)).outcome, "undone");
    assert.equal([...env.store.values()].some((m) => m.name === "promoted-rule"), false);

    // 5. kb.patch (edit)
    const pKb = insertProposal(
      db,
      runId,
      "kb.patch",
      {
        rootPath: rootReal,
        relPath: "note.md",
        mode: "edit",
        beforeSha256: sha256(kbOriginal),
        afterSha256: sha256(kbUpdated),
        content: kbUpdated,
      },
      "fp-kb",
    );
    assert.equal((await applyProposal(pKb, {}, deps)).outcome, "applied");
    assert.equal(await readFile(kbFile, "utf8"), kbUpdated);
    // No temp files left behind
    const dirEntries = await readdir(rootReal);
    assert.equal(dirEntries.some((f) => f.endsWith(".tmp")), false);
    assert.equal((await undoProposal(pKb, deps)).outcome, "undone");
    assert.equal(await readFile(kbFile, "utf8"), kbOriginal);

    // 6. pinned.conflict (requires allowPinned, preserves pinned: true)
    const pPin = insertProposal(
      db,
      runId,
      "pinned.conflict",
      {
        memoryId: "mem_pinned",
        expectedVersion: 1,
        conflictType: "contract-contradiction",
        suggested: { summary: "Fixed pinned summary" },
      },
      "fp-pin",
    );
    assert.equal((await applyProposal(pPin, { allowPinned: false }, deps)).outcome, "pinned-confirmation-required");
    assert.equal((await applyProposal(pPin, { allowPinned: true }, deps)).outcome, "applied");
    assert.equal(env.store.get("mem_pinned")?.summary, "Fixed pinned summary");
    assert.equal(env.store.get("mem_pinned")?.pinned, true);
    assert.equal((await undoProposal(pPin, deps)).outcome, "undone");
    assert.equal(env.store.get("mem_pinned")?.summary, "Original summary");
    assert.equal(env.store.get("mem_pinned")?.pinned, true);

    // 7. role_pack.checklist_hint (fixture card)
    const pHint = insertProposal(
      db,
      runId,
      "role_pack.checklist_hint",
      {
        packId: "reviewer",
        scope: "project",
        activeRev: 2,
        hint: "Always verify migration order",
        occurrences: 4,
        taskKeys: ["T-1", "T-2", "T-3"],
        delegationIds: [10, 11, 12],
      },
      "fp-hint",
    );
    assert.equal((await applyProposal(pHint, {}, deps)).outcome, "applied");
    const createdHint = [...env.store.values()].find((m) => m.tags.includes("role-pack"));
    assert.ok(createdHint);
    assert.equal(createdHint!.kind, "procedure");
    assert.equal((await undoProposal(pHint, deps)).outcome, "undone");
    assert.equal([...env.store.values()].some((m) => m.id === createdHint!.id), false);
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("D5/D6 apply edge cases: stale version, stale sha256, symlink swap before apply, undo-conflict, partial failure rollback, applyAll skips pinned", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-apply-edge-"));
  const { db, runId } = createDbWithRun();
  try {
    const { accepted } = await resolveKnowledgeRoots([tmp]);
    const rootReal = accepted[0];
    const kbFile = path.join(rootReal, "doc.md");
    const kbSymFile = path.join(rootReal, "swapped.md");
    const outsideFile = path.join(os.tmpdir(), `dreaming-outside-${Date.now()}.md`);
    await writeFile(kbFile, "v1\n", "utf8");
    await writeFile(kbSymFile, "orig\n", "utf8");
    await writeFile(outsideFile, "outside\n", "utf8");

    const m1 = makeRec({ id: "mem_1", name: "one", version: 2 });
    const m2 = makeRec({ id: "mem_2", name: "two", version: 1 });
    const m3 = makeRec({ id: "mem_3", name: "three", version: 1 });
    const mPin = makeRec({ id: "mem_pin", name: "pin", pinned: true, version: 1 });

    const env = createFakeMemoryEnv([m1, m2, m3, mPin]);
    const deps: ApplyDeps = {
      db,
      memoryClient: env.memoryClient,
      getAcceptedRoots: async () => accepted,
      getDreamsExportPath: async () => "",
    };

    // Stale expectedVersion -> stale, no mutation
    const pStaleMem = insertProposal(
      db,
      runId,
      "memory.update",
      { memoryId: "mem_1", expectedVersion: 1, summary: "Nope" },
      "fp-stale-mem",
    );
    assert.equal((await applyProposal(pStaleMem, {}, deps)).outcome, "stale");
    assert.equal(getProposalRow(db, pStaleMem)?.status, "stale");
    assert.equal(env.store.get("mem_1")?.summary, "Original summary");

    // Stale sha256 -> stale
    const pStaleKb = insertProposal(
      db,
      runId,
      "kb.patch",
      {
        rootPath: rootReal,
        relPath: "doc.md",
        mode: "edit",
        beforeSha256: sha256("v0\n"),
        afterSha256: sha256("v2\n"),
        content: "v2\n",
      },
      "fp-stale-kb",
    );
    assert.equal((await applyProposal(pStaleKb, {}, deps)).outcome, "stale");
    assert.equal(await readFile(kbFile, "utf8"), "v1\n");

    // File replaced by symlink after proposal creation -> Path Guard rejects on apply
    const pSymSwap = insertProposal(
      db,
      runId,
      "kb.patch",
      {
        rootPath: rootReal,
        relPath: "swapped.md",
        mode: "edit",
        beforeSha256: sha256("orig\n"),
        afterSha256: sha256("hacked\n"),
        content: "hacked\n",
      },
      "fp-sym-swap",
    );
    await rm(kbSymFile);
    await symlink(outsideFile, kbSymFile);
    const symRes = await applyProposal(pSymSwap, {}, deps);
    assert.equal(symRes.outcome, "failed");
    assert.equal(symRes.error, "path-guard:symlink");
    assert.equal(await readFile(outsideFile, "utf8"), "outside\n");
    await rm(outsideFile, { force: true });

    // Partial failure on step 2 of memory.merge -> rolls back step 1 -> failed
    env.setFailNextDelete("mem_3");
    const pPartial = insertProposal(
      db,
      runId,
      "memory.merge",
      {
        keepId: "mem_2",
        keepExpectedVersion: 1,
        mergeIds: ["mem_3"],
        mergeExpectedVersions: { mem_3: 1 },
        summary: "Changed before failure",
        details: "Changed",
        tags: ["ops"],
        kind: "fact",
        importance: 70,
      },
      "fp-partial-merge",
    );
    const partRes = await applyProposal(pPartial, {}, deps);
    assert.equal(partRes.outcome, "failed");
    assert.equal(env.store.get("mem_2")?.summary, "Original summary", "Step 1 must be rolled back");
    assert.equal(env.store.has("mem_3"), true);
    // Step 2 (failed deleteMemory) must NOT leave an orphan dream_backups row with after_json = NULL
    const partialBackups = listBackupsForProposal(db, pPartial);
    assert.equal(
      partialBackups.some((b) => b.step === 2),
      false,
      "Failed delete step must not leave an orphan backup row",
    );
    assert.equal(partialBackups.length, 1);
    assert.notEqual(partialBackups[0].restored_at, null);

    // kb.patch mode: "create" inside a nonexistent nested subdirectory creates parent dirs & undoes cleanly
    const nestedContent = "# Nested Guide\n\nCreated inside a new directory.\n";
    const pNestedCreate = insertProposal(
      db,
      runId,
      "kb.patch",
      {
        rootPath: accepted[0],
        relPath: "nested/deep/new-note.md",
        mode: "create",
        beforeSha256: null,
        afterSha256: sha256(nestedContent),
        content: nestedContent,
      },
      "fp-nested-kb-create",
    );
    const nestedApply = await applyProposal(pNestedCreate, {}, deps);
    assert.equal(nestedApply.outcome, "applied");
    const nestedPath = path.join(accepted[0], "nested", "deep", "new-note.md");
    assert.equal(await readFile(nestedPath, "utf8"), nestedContent);
    const nestedUndo = await undoProposal(pNestedCreate, deps);
    assert.equal(nestedUndo.outcome, "undone");
    await assert.rejects(() => readFile(nestedPath, "utf8"));

    // Post-apply edit -> undo-conflict without modifying state
    const pConflict = insertProposal(
      db,
      runId,
      "memory.update",
      { memoryId: "mem_3", expectedVersion: 1, summary: "First edit" },
      "fp-undo-conflict",
    );
    assert.equal((await applyProposal(pConflict, {}, deps)).outcome, "applied");
    // Simulate external edit incrementing version
    const curM3 = env.store.get("mem_3")!;
    await env.memoryClient.updateMemory({
      id: curM3.id,
      expectedVersion: curM3.version,
      summary: "External edit",
      details: curM3.details,
      kind: curM3.kind,
      tags: curM3.tags,
      importance: curM3.importance,
      pinned: curM3.pinned,
    });
    const undoRes = await undoProposal(pConflict, deps);
    assert.equal(undoRes.outcome, "undo-conflict");
    assert.equal(env.store.get("mem_3")?.summary, "External edit");

    // applyAll skips pinned.conflict while applying normal pending card
    const pPin = insertProposal(
      db,
      runId,
      "pinned.conflict",
      { memoryId: "mem_pin", expectedVersion: 1, conflictType: "broken-path", suggested: {} },
      "fp-pin-skip",
    );
    assert.equal((await applyProposal(pPin, { allowPinned: true }, deps)).outcome, "nothing-to-apply");
    const batch = await applyAll(deps);
    assert.ok(batch.results.some((r) => r.id === pPin && r.outcome === "skipped:pinned"));
    assert.equal(getProposalRow(db, pPin)?.status, "pending");

    // rejectProposal works on pending
    assert.equal((await rejectProposal(pPin, deps)).outcome, "rejected");
    assert.equal(getProposalRow(db, pPin)?.status, "rejected");

    // Restoring a deleted pinned memory via backup passes --pinned to `bb memory add`
    const deletedPinnedRec = makeRec({ id: "mem_del_pin", name: "del-pin-note", pinned: true });
    const pRestoredPin = insertProposal(
      db,
      runId,
      "memory.prune",
      { memoryId: "mem_del_pin", expectedVersion: 1 },
      "fp-restore-pinned",
    );
    db.prepare(`UPDATE dream_proposals SET status = 'applied', decided_at = 3000 WHERE id = ?`).run(pRestoredPin);
    db.prepare(
      `INSERT INTO dream_backups (proposal_id, run_id, step, target_kind, target_ref, op, before_json, after_json, created_at)
       VALUES (?, ?, 1, 'memory', 'mem_del_pin', 'delete', ?, NULL, 3000)`,
    ).run(pRestoredPin, runId, JSON.stringify(deletedPinnedRec));
    const undoPinnedDel = await undoProposal(pRestoredPin, deps);
    assert.equal(undoPinnedDel.outcome, "undone");
    const lastPinnedAdd = env.execCalls[env.execCalls.length - 1];
    assert.ok(lastPinnedAdd.args.includes("--pinned"));
    assert.equal(lastPinnedAdd.env?.BB_PROJECT_ID, "proj_demo");
  } finally {
    db.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

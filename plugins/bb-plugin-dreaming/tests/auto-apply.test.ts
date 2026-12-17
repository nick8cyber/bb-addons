import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import {
  autoApplyRun,
  undoProposal,
  undoRun,
  type ApplyDeps,
} from "../src/apply.js";
import { createMemoryClient, type MemoryRecord, type PluginsRpcLike } from "../src/memory-client.js";
import { resolveKnowledgeRoots, type ApplyMode } from "../src/settings.js";
import {
  DREAM_MIGRATIONS,
  commitRunProposalsAndThemes,
  getPendingCounts,
  getProposalRow,
  getRunRow,
  listDiaryRows,
  tryAcquireRunLock,
  updateProposalRow,
  type ProposalKind,
} from "../src/store.js";

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function makeRec(overrides: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "mem_example01",
    scope: "project",
    projectId: "proj_demo",
    name: "note-a",
    summary: "Original",
    details: "Details",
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

function createMemoryFixture(initial: MemoryRecord[]) {
  const store = new Map(initial.map((m) => [m.id, { ...m, tags: [...m.tags] }]));
  const callLog: string[] = [];
  let seq = 1;

  const plugins: PluginsRpcLike = {
    async callRpc<TOutput>(args: { pluginId: string; method: string; input?: unknown }) {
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
        callLog.push(`update:${inp.id}`);
        const cur = store.get(inp.id);
        if (!cur || cur.version !== inp.expectedVersion) throw new Error("version conflict");
        const next: MemoryRecord = {
          ...cur,
          summary: inp.summary,
          details: inp.details,
          kind: inp.kind,
          tags: [...inp.tags],
          importance: inp.importance,
          pinned: inp.pinned,
          version: cur.version + 1,
        };
        store.set(next.id, next);
        return { memory: { ...next, tags: [...next.tags] } } as TOutput;
      }
      if (args.method === "deleteMemory") {
        const inp = args.input as { id: string; expectedVersion: number };
        callLog.push(`delete:${inp.id}`);
        const cur = store.get(inp.id);
        if (!cur || cur.version !== inp.expectedVersion) throw new Error("version conflict");
        store.delete(inp.id);
        return { deleted: { id: cur.id, version: cur.version + 1 } } as TOutput;
      }
      throw new Error(`unexpected method ${args.method}`);
    },
  };

  const memoryClient = createMemoryClient({
    plugins,
    execFile: async (_file, args, options) => {
      const getFlag = (flag: string) => {
        const i = args.indexOf(flag);
        return i >= 0 ? args[i + 1] : undefined;
      };
      const scope = (getFlag("--scope") ?? "project") as "project" | "global";
      const name = getFlag("--name")!;
      callLog.push(`create:${name}`);
      const id = `mem_new_${seq++}`;
      store.set(id, {
        id,
        scope,
        projectId: scope === "project" ? options.env?.BB_PROJECT_ID ?? null : null,
        name,
        summary: getFlag("--summary") ?? "",
        details: getFlag("--details") ?? "",
        kind: (getFlag("--kind") ?? "fact") as MemoryRecord["kind"],
        tags: (getFlag("--tag") ?? "").split(",").filter(Boolean),
        importance: Number(getFlag("--importance") ?? "50"),
        pinned: args.includes("--pinned"),
        sourceThreadId: null,
        writeReason: getFlag("--reason") ?? "",
        version: 1,
        createdAt: 5000 + seq,
        updatedAt: 5000 + seq,
      });
      return { stdout: "{}", stderr: "" };
    },
  });

  return { store, memoryClient, callLog };
}

async function seedAllSevenTypesFixture(applyMode: ApplyMode) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-auto-"));
  const { accepted } = await resolveKnowledgeRoots([tmp]);
  const rootReal = accepted[0];
  const kbFile = path.join(rootReal, "kb.md");
  await writeFile(kbFile, "kb before\n", "utf8");

  const db = new Database(":memory:");
  for (const sql of DREAM_MIGRATIONS) db.exec(sql);
  const lock = tryAcquireRunLock(db, {
    projectId: "proj_demo",
    trigger: "manual",
    mode: "full",
    applyMode,
    startedAt: 1000,
  });
  assert.equal(lock.ok, true);
  const runId = lock.runId;

  const mKeep = makeRec({ id: "mem_keep", name: "keep" });
  const mDup = makeRec({ id: "mem_dup", name: "dup" });
  const mPinKeep = makeRec({ id: "mem_pin_keep", name: "pin-keep", pinned: true });
  const mDup2 = makeRec({ id: "mem_dup2", name: "dup2" });
  const mUpd = makeRec({ id: "mem_upd", name: "upd" });
  const mPrune = makeRec({ id: "mem_prune", name: "prune" });
  const mPinConflict = makeRec({ id: "mem_pin_conf", name: "pin-conf", pinned: true });

  const fixture = createMemoryFixture([mKeep, mDup, mPinKeep, mDup2, mUpd, mPrune, mPinConflict]);

  const proposals: Array<{
    key: string;
    kind: ProposalKind;
    score: number;
    payload: unknown;
    beforeObj: unknown;
    evidenceRefs?: Array<{ type: "thread" | "memory" | "file" | "signal"; ref: string }>;
  }> = [
    {
      key: "mergeNormal",
      kind: "memory.merge",
      score: 70,
      payload: {
        keepId: "mem_keep",
        keepExpectedVersion: 1,
        mergeIds: ["mem_dup"],
        mergeExpectedVersions: { mem_dup: 1 },
        summary: "Merged",
        details: "Merged",
        tags: ["ops"],
        kind: "fact",
        importance: 70,
      },
      beforeObj: { keep: mKeep, merge: [mDup] },
    },
    {
      key: "mergePinnedKeep",
      kind: "memory.merge",
      score: 80,
      payload: {
        keepId: "mem_pin_keep",
        keepExpectedVersion: 1,
        mergeIds: ["mem_dup2"],
        mergeExpectedVersions: { mem_dup2: 1 },
        summary: "Merged into pinned",
        details: "Details",
        tags: ["ops"],
        kind: "fact",
        importance: 70,
      },
      beforeObj: { keep: mPinKeep, merge: [mDup2] },
    },
    {
      key: "updateNormal",
      kind: "memory.update",
      score: 65,
      payload: { memoryId: "mem_upd", expectedVersion: 1, summary: "Updated" },
      beforeObj: mUpd,
    },
    {
      key: "pruneNormal",
      kind: "memory.prune",
      score: 65,
      payload: { memoryId: "mem_prune", expectedVersion: 1 },
      beforeObj: mPrune,
    },
    {
      key: "promoteHigh",
      kind: "memory.promote",
      score: 75,
      payload: {
        scope: "project",
        projectId: "proj_demo",
        name: "promo-high",
        summary: "High confidence rule",
        details: "Details",
        kind: "decision",
        tags: ["arch"],
        importance: 80,
        reason: "two threads",
      },
      beforeObj: null,
      evidenceRefs: [
        { type: "thread", ref: "thr_demo1" },
        { type: "thread", ref: "thr_demo2" },
      ],
    },
    {
      key: "promote74",
      kind: "memory.promote",
      score: 74,
      payload: {
        scope: "project",
        projectId: "proj_demo",
        name: "promo-74",
        summary: "Below 75 threshold",
        details: "Details",
        kind: "decision",
        tags: ["arch"],
        importance: 80,
        reason: "two threads",
      },
      beforeObj: null,
      evidenceRefs: [
        { type: "thread", ref: "thr_demo1" },
        { type: "thread", ref: "thr_demo2" },
      ],
    },
    {
      key: "kbPatch",
      kind: "kb.patch",
      score: 80,
      payload: {
        rootPath: rootReal,
        relPath: "kb.md",
        mode: "edit",
        beforeSha256: sha256("kb before\n"),
        afterSha256: sha256("kb after\n"),
        content: "kb after\n",
      },
      beforeObj: { path: kbFile, sha256: sha256("kb before\n"), content: "kb before\n" },
    },
    {
      key: "pinnedConflict",
      kind: "pinned.conflict",
      score: 90,
      payload: {
        memoryId: "mem_pin_conf",
        expectedVersion: 1,
        conflictType: "contract-contradiction",
        suggested: { summary: "New pinned" },
      },
      beforeObj: mPinConflict,
    },
    {
      key: "rolePackHint",
      kind: "role_pack.checklist_hint",
      score: 80,
      payload: {
        packId: "reviewer",
        scope: "project",
        activeRev: 1,
        hint: "Check tests",
        occurrences: 3,
        taskKeys: ["T-1", "T-2", "T-3"],
        delegationIds: [1, 2, 3],
      },
      beforeObj: null,
    },
  ];

  const committed = commitRunProposalsAndThemes(db, {
    runId,
    themesJson: "[]",
    proposals: proposals.map((p, idx) => ({
      runId,
      projectId: "proj_demo",
      kind: p.kind,
      semanticTitle: p.key,
      themeId: "t1",
      rationale: "rationale",
      payloadJson: JSON.stringify(p.payload),
      beforeJson: JSON.stringify(p.beforeObj),
      afterJson: "{}",
      beforeText: "before",
      afterText: "after",
      signalsJson: "{}",
      score: p.score,
      evidenceRefsJson: JSON.stringify(p.evidenceRefs ?? []),
      fingerprint: `fp-${p.key}`,
      createdAt: 2000 + idx,
    })),
    initialDroppedCount: 0,
    now: 2000,
  });

  const ids: Record<string, number> = {};
  proposals.forEach((p, idx) => {
    ids[p.key] = committed.insertedIds[idx];
  });

  let tick = 10_000;
  const deps: ApplyDeps = {
    db,
    memoryClient: fixture.memoryClient,
    getAcceptedRoots: async () => accepted,
    getDreamsExportPath: async () => "",
    nowFn: () => (tick += 100),
  };

  return {
    tmp,
    db,
    runId,
    ids,
    kbFile,
    fixture,
    deps,
    cleanup: async () => {
      db.close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

test("D6 auto-apply: smart-auto, full-auto, and manual modes across all 7 types", async () => {
  // 1. smart-auto (default)
  {
    const f = await seedAllSevenTypesFixture("smart-auto");
    try {
      const res = await autoApplyRun(f.runId, f.deps);
      assert.equal(res.autoAppliedCount, 4);
      assert.equal(getRunRow(f.db, f.runId)?.auto_applied_count, 4);

      assert.equal(getProposalRow(f.db, f.ids.mergeNormal)?.status, "auto_applied");
      assert.equal(getProposalRow(f.db, f.ids.updateNormal)?.status, "auto_applied");
      assert.equal(getProposalRow(f.db, f.ids.pruneNormal)?.status, "auto_applied");
      assert.equal(getProposalRow(f.db, f.ids.promoteHigh)?.status, "auto_applied");

      assert.equal(getProposalRow(f.db, f.ids.mergePinnedKeep)?.status, "pending");
      assert.equal(getProposalRow(f.db, f.ids.promote74)?.status, "pending");
      assert.equal(getProposalRow(f.db, f.ids.kbPatch)?.status, "pending");
      assert.equal(getProposalRow(f.db, f.ids.pinnedConflict)?.status, "pending");
      assert.equal(getProposalRow(f.db, f.ids.rolePackHint)?.status, "pending");

      // pendingCount excludes auto_applied
      assert.deepEqual(getPendingCounts(f.db), { pending: 5, pinnedConflicts: 1 });
    } finally {
      await f.cleanup();
    }
  }

  // 2. full-auto also applies kb.patch
  {
    const f = await seedAllSevenTypesFixture("full-auto");
    try {
      const res = await autoApplyRun(f.runId, f.deps);
      assert.equal(res.autoAppliedCount, 5);
      assert.equal(getProposalRow(f.db, f.ids.kbPatch)?.status, "auto_applied");
      assert.equal(await readFile(f.kbFile, "utf8"), "kb after\n");
      assert.equal(getProposalRow(f.db, f.ids.pinnedConflict)?.status, "pending");
      assert.equal(getProposalRow(f.db, f.ids.rolePackHint)?.status, "pending");
    } finally {
      await f.cleanup();
    }
  }

  // 3. full-auto with stale kb.patch -> stale
  {
    const f = await seedAllSevenTypesFixture("full-auto");
    try {
      await writeFile(f.kbFile, "changed externally\n", "utf8");
      await autoApplyRun(f.runId, f.deps);
      assert.equal(getProposalRow(f.db, f.ids.kbPatch)?.status, "stale");
    } finally {
      await f.cleanup();
    }
  }

  // 4. manual leaves everything pending
  {
    const f = await seedAllSevenTypesFixture("manual");
    try {
      const res = await autoApplyRun(f.runId, f.deps);
      assert.equal(res.autoAppliedCount, 0);
      assert.equal(getPendingCounts(f.db).pending, 9);
    } finally {
      await f.cleanup();
    }
  }
});

test("D6 auto-apply guards & undoRun: newly pinned skipped, previously reverted skipped, reverse-order undoRun & partial conflict", async () => {
  const f = await seedAllSevenTypesFixture("smart-auto");
  try {
    // 1. Mark mem_upd as pinned right before auto-apply -> skipped as pending with auto-apply-skipped
    f.fixture.store.get("mem_upd")!.pinned = true;

    // 2. Insert a past rejected proposal with same fingerprint as pruneNormal -> previously-reverted
    const prevRun = tryAcquireRunLock(f.db, {
      projectId: "proj_demo",
      trigger: "manual",
      mode: "full",
      applyMode: "manual",
      startedAt: 100,
    });
    // Wait: lock is held by f.runId (status running), so insert historical proposal on f.runId?
    // Actually mark f.runId finished? No, autoApplyRun runs while run is running; insert historical run directly as succeeded
    assert.equal(prevRun.ok, false); // single-flight active
    const histRunId = Number(
      f.db
        .prepare(
          `INSERT INTO dream_runs (project_id, run_trigger, mode, status, apply_mode, started_at, finished_at)
           VALUES ('proj_demo', 'manual', 'full', 'succeeded', 'manual', 100, 200)`,
        )
        .run().lastInsertRowid,
    );
    const histPropId = Number(
      f.db
        .prepare(
          `INSERT INTO dream_proposals (
            run_id, project_id, kind, status, semantic_title, theme_id, rationale,
            payload_json, before_json, after_json, before_text, after_text,
            signals_json, score, evidence_refs_json, fingerprint, created_at
          ) VALUES (?, 'proj_demo', 'memory.prune', 'rejected', 'old', 't1', 'r', '{}', '{}', '{}', '', '', '{}', 60, '[]', 'fp-pruneNormal', 150)`,
        )
        .run(histRunId).lastInsertRowid,
    );
    assert.ok(histPropId > 0);

    const autoRes = await autoApplyRun(f.runId, f.deps);
    assert.equal(autoRes.autoAppliedCount, 2); // mergeNormal + promoteHigh
    assert.equal(getProposalRow(f.db, f.ids.updateNormal)?.status, "pending");
    assert.equal(getProposalRow(f.db, f.ids.pruneNormal)?.status, "pending");

    const diary = listDiaryRows(f.db, 50);
    assert.ok(diary.some((d) => d.event === "auto-apply-skipped" && d.data_json.includes("pinned")));
    assert.ok(
      diary.some((d) => d.event === "auto-apply-skipped" && d.data_json.includes("previously-reverted")),
    );

    // 3. Individual undo works on auto_applied; re-test undoRun in reverse order
    f.fixture.callLog.length = 0;
    const undoAll = await undoRun(f.runId, f.deps);
    assert.equal(undoAll.outcome, "undone");
    // promoteHigh was applied AFTER mergeNormal, so promoteHigh must be undone FIRST!
    assert.deepEqual(
      undoAll.results.map((r) => r.id),
      [f.ids.promoteHigh, f.ids.mergeNormal],
    );
    // Verify RPC call order: delete promoted first, then recreate dup & restore keep
    assert.ok(f.fixture.callLog[0].startsWith("delete:mem_new_"));
    assert.equal(f.fixture.callLog[1], "create:dup");
    assert.equal(f.fixture.callLog[2], "update:mem_keep");
    // Pending proposals untouched
    assert.equal(getProposalRow(f.db, f.ids.kbPatch)?.status, "pending");

    // 4. Calling undoRun again returns nothing-to-undo
    const nothing = await undoRun(f.runId, f.deps);
    assert.equal(nothing.outcome, "nothing-to-undo");

    // 5. Partial undoRun: create a new run with 2 applied updates, mutate one externally -> partial + run-undo-partial
    const f2 = await seedAllSevenTypesFixture("smart-auto");
    try {
      await autoApplyRun(f2.runId, f2.deps);
      // External mutation on mem_upd creates undo-conflict for updateNormal
      const curUpd = f2.fixture.store.get("mem_upd")!;
      curUpd.version += 5;

      const partialRes = await undoRun(f2.runId, f2.deps);
      assert.equal(partialRes.outcome, "partial");
      assert.ok(
        partialRes.results.some((r) => r.id === f2.ids.updateNormal && r.outcome === "undo-conflict"),
      );
      assert.ok(
        partialRes.results.some((r) => r.id === f2.ids.promoteHigh && r.outcome === "undone"),
      );
      assert.ok(listDiaryRows(f2.db, 50).some((d) => d.event === "run-undo-partial"));

      // Undo single applied/auto_applied also works directly
      updateProposalRow(f2.db, f2.ids.kbPatch, { status: "pending" });
      assert.equal((await undoProposal(f2.ids.kbPatch, f2.deps)).outcome, "not-applied");
    } finally {
      await f2.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test("D6 integration: --scan-only creates 0 proposals and applies nothing even in full-auto, and autoApplyRun uses dream_runs.apply_mode", async () => {
  const db = new Database(":memory:");
  type CliHandler = {
    run: (argv: string[], ctx: { projectId?: string }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  };
  type RpcHandlers = Record<string, (input: unknown, ctx: unknown) => Promise<unknown>>;
  const registered: { cli: CliHandler | null; rpcHandlers: RpcHandlers | null } = {
    cli: null,
    rpcHandlers: null,
  };
  let currentApplyMode: ApplyMode = "full-auto";
  let spawnCalls = 0;

  const fakeBb = {
    settings: {
      define() {
        return {
          async get() {
            return { applyMode: currentApplyMode, scheduleEnabled: false };
          },
          async experimental_set() {
            return { applyMode: currentApplyMode, scheduleEnabled: false };
          },
          onChange() {},
        };
      },
    },
    storage: {
      database: () => db,
      migrate: (d: Database.Database, stmts: string[]) => {
        for (const s of stmts) d.exec(s);
      },
    },
    background: {
      schedule() {},
    },
    rpc: {
      register(_contract: unknown, handlers: RpcHandlers) {
        registered.rpcHandlers = handlers;
      },
      experimental_invalidate() {},
    },
    cli: {
      register(reg: CliHandler) {
        registered.cli = reg;
      },
    },
    log: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    sdk: {
      projects: {
        list: async () => [{ id: "proj_demo" }],
        get: async () => ({ id: "proj_demo", sources: [] }),
      },
      threads: {
        list: async () => [],
        listRunning: async () => [],
        spawn: async () => {
          spawnCalls++;
          return { id: "thr_s0" };
        },
        wait: async () => ({}),
        get: async () => ({ status: "idle" }),
        output: async () => ({ output: null }),
        stop: async () => ({}),
        archive: async () => ({}),
      },
      providers: {
        models: async () => ({ providers: [] }),
      },
      plugins: {
        callRpc: async () => ({
          memories: [
            makeRec({
              id: "mem_stale",
              summary: "Updated yesterday",
              updatedAt: 1000,
            }),
          ],
        }),
      },
    },
  } as unknown as BbPluginApi;

  try {
    await plugin(fakeBb);
    assert.ok(registered.cli !== null);
    assert.ok(registered.rpcHandlers !== null);

    // Run --scan-only in full-auto mode -> 0 proposals created, 0 LLM spawn calls, nothing applied
    const scanOut = await registered.cli.run(
      ["run", "--project", "proj_demo", "--scan-only", "--json"],
      {},
    );
    assert.equal(scanOut.exitCode, 0);
    const parsed = JSON.parse(scanOut.stdout ?? "{}") as {
      ok: boolean;
      runId: number;
      status: string;
      signals: Array<{ code: string }>;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, "succeeded");
    assert.ok(parsed.signals.some((s) => s.code === "memory.stale-relative-date"));
    assert.equal(spawnCalls, 0);
    assert.equal(getPendingCounts(db).pending, 0);
    assert.equal(getRunRow(db, parsed.runId)?.auto_applied_count, 0);

    // Verify RPC caller guard blocks plugin callers on mutating RPC
    await assert.rejects(
      () =>
        registered.rpcHandlers!.startRun(
          { projectId: "proj_demo", scanOnly: true },
          { experimental_caller: { kind: "plugin", pluginId: "other" } },
        ),
      /forbidden-caller/,
    );

    // Verify autoApplyRun reads dream_runs.apply_mode ("manual"), even though live setting is "full-auto"
    currentApplyMode = "full-auto";
    const manualRunId = Number(
      db
        .prepare(
          `INSERT INTO dream_runs (project_id, run_trigger, mode, status, apply_mode, started_at)
           VALUES ('proj_demo', 'manual', 'full', 'running', 'manual', 5000)`,
        )
        .run().lastInsertRowid,
    );
    const mUpd = makeRec({ id: "mem_live_check", name: "live-check" });
    const fix = createMemoryFixture([mUpd]);
    const c = commitRunProposalsAndThemes(db, {
      runId: manualRunId,
      themesJson: "[]",
      proposals: [
        {
          runId: manualRunId,
          projectId: "proj_demo",
          kind: "memory.update",
          semanticTitle: "Should stay pending under run apply_mode=manual",
          themeId: "t1",
          rationale: "r",
          payloadJson: JSON.stringify({ memoryId: "mem_live_check", expectedVersion: 1, summary: "Changed" }),
          beforeJson: JSON.stringify(mUpd),
          afterJson: "{}",
          beforeText: "a",
          afterText: "b",
          signalsJson: "{}",
          score: 85,
          evidenceRefsJson: "[]",
          fingerprint: "fp-manual-override",
          createdAt: 5001,
        },
      ],
      initialDroppedCount: 0,
      now: 5001,
    });
    const res = await autoApplyRun(manualRunId, {
      db,
      memoryClient: fix.memoryClient,
      getAcceptedRoots: async () => [],
      getDreamsExportPath: async () => "",
    });
    assert.equal(res.autoAppliedCount, 0);
    assert.equal(getProposalRow(db, c.insertedIds[0])?.status, "pending");
  } finally {
    db.close();
  }
});

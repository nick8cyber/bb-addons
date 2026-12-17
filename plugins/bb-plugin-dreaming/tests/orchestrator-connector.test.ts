import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";
import {
  ORCH_REVIEW_OUTPUT_READS_MAX,
  buildWorkerEnv,
  collectOrchestratorReviewHints,
  extractChangesBullets,
  normalizeReviewFindingText,
  orchestratorWorkerOutputSchema,
  resolveOrchestratorDataDir,
  runOrchestratorPhaseA,
  type ExecFileLike,
} from "../src/orchestrator-connector.js";
import {
  DREAM_MIGRATIONS,
  listProposalRows,
  listRunRows,
} from "../src/store.js";

function initOrchestratorSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE delegations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_key TEXT NOT NULL,
      level TEXT NOT NULL,
      status TEXT NOT NULL,
      project_id TEXT,
      thread_id TEXT,
      role_pack TEXT,
      role_pack_rev INTEGER
    );
    CREATE INDEX delegations_task_id_idx ON delegations(task_key, id DESC);
    CREATE TABLE role_pack_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      name TEXT NOT NULL,
      extends TEXT NOT NULL,
      body_markdown TEXT NOT NULL
    );
    CREATE TABLE role_packs (
      scope TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      active_rev INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (scope, pack_id)
    );
  `);
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

function createDreamDb(): Database.Database {
  return new Database(":memory:");
}

test("D9 path resolution & Electron env & lstat missing without spawning child", async () => {
  // 1. Resolution chain: bb.server.experimental_dataDir -> BB_DATA_DIR -> ~/.bb
  assert.equal(
    resolveOrchestratorDataDir(
      { experimental_dataDir: "/srv/data-from-server" },
      { BB_DATA_DIR: "/srv/data-from-env" },
    ),
    "/srv/data-from-server",
  );
  assert.equal(
    resolveOrchestratorDataDir(
      { experimental_dataDir: "" },
      { BB_DATA_DIR: "/srv/data-from-env" },
    ),
    "/srv/data-from-env",
  );
  assert.equal(resolveOrchestratorDataDir(undefined, {}), path.join(homedir(), ".bb"));

  // 2. ELECTRON_RUN_AS_NODE=1 when process.versions.electron is present
  const electronEnv = buildWorkerEnv({ PATH: "/usr/bin" }, { electron: "35.0.0" } as Partial<NodeJS.ProcessVersions>);
  assert.equal(electronEnv.ELECTRON_RUN_AS_NODE, "1");
  const nodeEnv = buildWorkerEnv({ PATH: "/usr/bin" }, {} as Partial<NodeJS.ProcessVersions>);
  assert.equal(nodeEnv.ELECTRON_RUN_AS_NODE, undefined);

  // 3. Missing file or symlink returns orchestrator-db-missing without spawning child
  const tmp = await mkdtemp(path.join(tmpdir(), "dreaming-orch-missing-"));
  try {
    let spawnCalled = false;
    const execSpy: ExecFileLike = async () => {
      spawnCalled = true;
      return { stdout: "{}", stderr: "" };
    };
    const missingRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: Date.now() - 86_400_000,
      execFileFn: execSpy,
    });
    assert.deepEqual(missingRes, { available: false, reason: "orchestrator-db-missing" });
    assert.equal(spawnCalled, false);

    // Symlink to a file is rejected by lstat().isFile()
    const realTarget = path.join(tmp, "real.db");
    await writeFile(realTarget, "");
    const orchDir = path.join(tmp, "plugins", "orchestrator");
    await mkdir(orchDir, { recursive: true });
    await symlink(realTarget, path.join(orchDir, "data.db"));

    const symRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: Date.now() - 86_400_000,
      execFileFn: execSpy,
    });
    assert.deepEqual(symRes, { available: false, reason: "orchestrator-db-missing" });
    assert.equal(spawnCalled, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("D9 10,000-delegation fixture: Phase A <= 1000ms, non-blocking event loop, 0 writes, delegationId verified", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "dreaming-orch-10k-"));
  const now = Date.now();
  try {
    const orchDir = path.join(tmp, "plugins", "orchestrator");
    await mkdir(orchDir, { recursive: true });
    const dbPath = path.join(orchDir, "data.db");

    const db = new Database(dbPath);
    initOrchestratorSchema(db);

    const revActive = Number(
      db
        .prepare(
          `INSERT INTO role_pack_revisions (scope, pack_id, name, extends, body_markdown)
           VALUES ('project:proj_demo', 'pack-demo', 'Demo Pack', 'executor', '# Demo Pack\nAlways run lint.')`,
        )
        .run().lastInsertRowid,
    );
    const revInactive = Number(
      db
        .prepare(
          `INSERT INTO role_pack_revisions (scope, pack_id, name, extends, body_markdown)
           VALUES ('project:proj_demo', 'pack-retired', 'Retired Pack', 'executor', '# Retired')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO role_packs (scope, pack_id, active_rev, active) VALUES ('project:proj_demo', 'pack-demo', ?, 1)`,
    ).run(revActive);
    db.prepare(
      `INSERT INTO role_packs (scope, pack_id, active_rev, active) VALUES ('project:proj_demo', 'pack-retired', ?, 0)`,
    ).run(revInactive);

    const insertDeleg = db.prepare(
      `INSERT INTO delegations (task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)
       VALUES (?, ?, 'done', ?, ?, ?, ?)`,
    );
    const insertEvent = db.prepare(
      `INSERT INTO events (kind, payload, created_at) VALUES (?, ?, ?)`,
    );

    const expectedReviewDelegIds: number[] = [];

    const seedTx = db.transaction(() => {
      // Seed 10,000 delegations across background noise tasks
      for (let i = 1; i <= 9990; i++) {
        insertDeleg.run(
          `PLUG-${1000 + (i % 2500)}`,
          i % 3 === 0 ? "review" : "medium",
          i % 5 === 0 ? "proj_other" : "proj_demo",
          `thr_bg_${i}`,
          i % 3 === 0 ? null : "pack-demo",
          i % 3 === 0 ? null : revActive,
        );
      }

      // Seed 3 REJECT review verdicts for pack-demo across PLUG-901..903
      for (let i = 1; i <= 3; i++) {
        const taskKey = `PLUG-90${i}`;
        insertDeleg.run(taskKey, "medium", "proj_demo", `thr_exec_${i}`, "pack-demo", revActive);
        const revDelegId = Number(
          insertDeleg.run(taskKey, "review", "proj_demo", `thr_demo${i}`, null, null).lastInsertRowid,
        );
        expectedReviewDelegIds.push(revDelegId);
        insertEvent.run(
          "review.verdict",
          JSON.stringify({
            task: taskKey,
            project: "proj_demo",
            coordinatorThreadId: "thr_coord",
            delegationId: revDelegId,
            level: "review",
            route: "demo",
            threadId: `thr_demo${i}`,
            verdict: "REJECT",
            blockers: null,
            findings: [
              {
                category: "security",
                file: `src/mod-${i}.ts`,
                line: i * 10,
                problem: `Unchecked user path in src/mod-${i}.ts for PLUG-90${i}`,
                fix: "Validate through Path Guard before file access",
              },
            ],
          }),
          now - (4 - i) * 3_600_000,
        );
      }

      // Seed noise events (OK, other project, bad JSON, inactive pack)
      insertEvent.run("review.verdict", "{not-json", now - 1000);
      insertEvent.run(
        "review.verdict",
        JSON.stringify({ project: "proj_other", verdict: "REJECT", delegationId: 1 }),
        now - 1000,
      );
      insertEvent.run(
        "review.verdict",
        JSON.stringify({ project: "proj_demo", verdict: "OK", delegationId: 1 }),
        now - 1000,
      );
      insertDeleg.run("PLUG-999", "medium", "proj_demo", "thr_ret_exec", "pack-retired", revInactive);
      const retiredRevId = Number(
        insertDeleg.run("PLUG-999", "review", "proj_demo", "thr_ret_rev", null, null).lastInsertRowid,
      );
      insertEvent.run(
        "review.verdict",
        JSON.stringify({
          task: "PLUG-999",
          project: "proj_demo",
          delegationId: retiredRevId,
          verdict: "REJECT",
          blockers: null,
          threadId: "thr_ret_rev",
          findings: [{ problem: "Retired pack finding" }],
        }),
        now - 1000,
      );
    });
    seedTx();
    const totalDelegations = (db.prepare("SELECT COUNT(*) AS cnt FROM delegations").get() as { cnt: number }).cnt;
    assert.ok(totalDelegations >= 9998, `Expected ~10,000 delegations, got ${totalDelegations}`);
    db.close();

    const hashBefore = await sha256File(dbPath);
    const bytesBefore = await readFile(dbPath);

    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks++;
    }, 5);

    const t0 = performance.now();
    const phaseA = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 30 * 86_400_000,
    });
    const elapsedMs = performance.now() - t0;
    clearInterval(timer);

    assert.equal(phaseA.available, true, `Expected Phase A available, got ${JSON.stringify(phaseA)}`);
    assert.ok(elapsedMs <= 1000, `Phase A exceeded 1000ms budget: ${elapsedMs.toFixed(1)}ms`);
    assert.ok(timerTicks >= 1, `Parent event loop must tick asynchronously during Phase A (ticks=${timerTicks})`);

    // Validate output strictly against orchestratorWorkerOutputSchema
    const checked = orchestratorWorkerOutputSchema.safeParse(phaseA.data);
    assert.equal(checked.success, true);

    assert.equal(phaseA.data.verdicts.length, 3);
    assert.deepEqual(
      phaseA.data.verdicts.map((v) => v.delegationId).sort((a, b) => a - b),
      expectedReviewDelegIds.sort((a, b) => a - b),
    );
    assert.equal(phaseA.data.skipped.badJson, 1);
    assert.equal(phaseA.data.skipped.otherProject, 1);
    assert.equal(phaseA.data.skipped.verdict, 1);
    assert.equal(phaseA.data.skipped.noPack, 1);

    // Zero writes to orchestrator DB
    const hashAfter = await sha256File(dbPath);
    const bytesAfter = await readFile(dbPath);
    assert.equal(hashAfter, hashBefore, "Orchestrator DB hash must not change");
    assert.ok(bytesAfter.equals(bytesBefore), "Orchestrator DB bytes must not change");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("D9 failure modes: schema-unsupported, worker exit, timeout, invalid stdout, maxBuffer", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "dreaming-orch-fail-"));
  const now = Date.now();
  try {
    const orchDir = path.join(tmp, "plugins", "orchestrator");
    await mkdir(orchDir, { recursive: true });
    const dbPath = path.join(orchDir, "data.db");

    // 1. Incompatible schema (missing role_pack_rev on delegations)
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT, payload TEXT, created_at INTEGER);
      CREATE TABLE delegations (id INTEGER PRIMARY KEY, task_key TEXT);
    `);
    db.close();

    const schemaRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 86_400_000,
    });
    assert.deepEqual(schemaRes, {
      available: false,
      reason: "orchestrator-schema-unsupported",
    });

    // 2. Non-zero exit -> orchestrator-worker-failed (exit)
    const exitRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 86_400_000,
      execFileFn: async () => {
        throw Object.assign(new Error("Command failed"), { code: 1 });
      },
    });
    assert.deepEqual(exitRes, {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "exit",
    });

    // 3. Timeout (SIGTERM / killed) -> orchestrator-worker-failed (timeout)
    const timeoutRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 86_400_000,
      execFileFn: async () => {
        throw Object.assign(new Error("Timeout"), { killed: true, signal: "SIGTERM" });
      },
    });
    assert.deepEqual(timeoutRes, {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "timeout",
    });

    // 4. maxBuffer -> orchestrator-worker-failed (output)
    const bufRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 86_400_000,
      execFileFn: async () => {
        throw Object.assign(new Error("stdout maxBuffer length exceeded"), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        });
      },
    });
    assert.deepEqual(bufRes, {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "output",
    });

    // 5. Malformed JSON & schema-invalid stdout (missing delegationId) -> orchestrator-worker-failed (output)
    const badJsonRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 86_400_000,
      execFileFn: async () => ({ stdout: "not-json", stderr: "" }),
    });
    assert.deepEqual(badJsonRes, {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "output",
    });

    const missingDelegIdRes = await runOrchestratorPhaseA({
      dataDir: tmp,
      projectId: "proj_demo",
      sinceMs: now - 86_400_000,
      execFileFn: async () => ({
        stdout: JSON.stringify({
          available: true,
          maxEventId: 1,
          skipped: { otherProject: 0, verdict: 0, badJson: 0, noExecutor: 0, noPack: 0 },
          verdicts: [
            {
              eventId: 1,
              // delegationId intentionally omitted
              createdAt: now,
              task: "PLUG-901",
              verdict: "REJECT",
              blockers: null,
              threadId: "thr_demo1",
              findings: [],
              scope: "project:proj_demo",
              packId: "pack-demo",
            },
          ],
          packs: [],
        }),
        stderr: "",
      }),
    });
    assert.deepEqual(missingDelegIdRes, {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "output",
    });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("D9 Phase B: REJECT + CHANGES (after child exit, <= 30 reads, soft skip, dedup against body_markdown, threshold >= 3 tasks)", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "dreaming-orch-phaseb-"));
  const now = Date.now();
  try {
    const orchDir = path.join(tmp, "plugins", "orchestrator");
    await mkdir(orchDir, { recursive: true });
    const dbPath = path.join(orchDir, "data.db");

    const db = new Database(dbPath);
    initOrchestratorSchema(db);

    const revId = Number(
      db
        .prepare(
          `INSERT INTO role_pack_revisions (scope, pack_id, name, extends, body_markdown)
           VALUES ('project:proj_demo', 'pack-demo', 'Demo Pack', 'executor',
             '# Demo Pack\n- Always run typecheck before commit\n')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO role_packs (scope, pack_id, active_rev, active)
       VALUES ('project:proj_demo', 'pack-demo', ?, 1)`,
    ).run(revId);

    const insertDeleg = db.prepare(
      `INSERT INTO delegations (task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)
       VALUES (?, ?, 'done', 'proj_demo', ?, ?, ?)`,
    );
    const insertEvent = db.prepare(
      `INSERT INTO events (kind, payload, created_at) VALUES ('review.verdict', ?, ?)`,
    );

    const rejectDelegIds: number[] = [];
    // 3 REJECT verdicts across PLUG-901..903:
    //  - finding 1: already in body_markdown -> must be deduplicated!
    //  - finding 2: recurring new finding -> must produce a proposal!
    for (let i = 1; i <= 3; i++) {
      const taskKey = `PLUG-90${i}`;
      insertDeleg.run(taskKey, "medium", `thr_exec_r${i}`, "pack-demo", revId);
      const revDelegId = Number(
        insertDeleg.run(taskKey, "review", `thr_demo${i}`, null, null).lastInsertRowid,
      );
      rejectDelegIds.push(revDelegId);
      insertEvent.run(
        JSON.stringify({
          task: taskKey,
          project: "proj_demo",
          delegationId: revDelegId,
          threadId: `thr_demo${i}`,
          verdict: "REJECT",
          blockers: null,
          findings: [
            {
              problem: "Always run typecheck before commit",
            },
            {
              category: "migrations",
              file: `src/db-${i}.ts`,
              line: 20 + i,
              problem: `Forgot transaction wrapper in src/db-${i}.ts commit a1b2c3d`,
              fix: "Wrap multi-row writes in db.transaction",
            },
          ],
        }),
        now - (10 - i) * 60_000,
      );
    }

    // 35 CHANGES verdicts with blockers > 0 -> must read at most ORCH_REVIEW_OUTPUT_READS_MAX (30), newest first!
    const changesThreadsByRecency: string[] = [];
    for (let i = 1; i <= 35; i++) {
      const taskKey = `PLUG-${910 + i}`;
      const threadId = `thr_changes_${i}`;
      insertDeleg.run(taskKey, "medium", `thr_exec_c${i}`, "pack-demo", revId);
      const revDelegId = Number(
        insertDeleg.run(taskKey, "review", threadId, null, null).lastInsertRowid,
      );
      insertEvent.run(
        JSON.stringify({
          task: taskKey,
          project: "proj_demo",
          delegationId: revDelegId,
          threadId,
          verdict: "CHANGES",
          blockers: 1,
        }),
        now - (40 - i) * 60_000, // i=35 is newest
      );
      changesThreadsByRecency.push(threadId);
    }
    db.close();

    let phaseAExited = false;
    let outputReadDuringPhaseA = false;
    const readOrder: string[] = [];

    const result = await collectOrchestratorReviewHints({
      projectId: "proj_demo",
      dataDir: tmp,
      now,
      execFileFn: async (file, args, options) => {
        const { execFileAsync } = await import("../src/orchestrator-connector.js");
        const out = await execFileAsync(file, [...args], { ...options, encoding: "utf8" });
        phaseAExited = true;
        return out;
      },
      threads: {
        async output({ threadId }) {
          if (!phaseAExited) outputReadDuringPhaseA = true;
          readOrder.push(threadId);
          if (threadId === "thr_changes_35") {
            throw new Error("thread-deleted");
          }
          if (threadId === "thr_changes_34") {
            return { output: null };
          }
          if (
            threadId === "thr_changes_33" ||
            threadId === "thr_changes_32" ||
            threadId === "thr_changes_31"
          ) {
            return {
              output: [
                "Review notes:",
                `- Missing schema validation for input payload in src/handler-${threadId.slice(-2)}.ts`,
                '- {"verdict":"CHANGES","blockers":1}',
                '{"verdict":"CHANGES","blockers":1}',
              ].join("\n"),
            };
          }
          return { output: "- Short" }; // < 12 chars, ignored
        },
      },
    });

    assert.equal(outputReadDuringPhaseA, false, "threads.output must only run strictly after child exits");
    assert.equal(readOrder.length, ORCH_REVIEW_OUTPUT_READS_MAX, `Expected cap at ${ORCH_REVIEW_OUTPUT_READS_MAX} reads`);
    assert.equal(readOrder[0], "thr_changes_35", "Must read newest CHANGES candidate first");
    assert.equal(readOrder[29], "thr_changes_6", "Oldest 5 candidates beyond 30 must not be read");
    assert.equal(result.available, true);
    assert.equal(result.summary.changesReadErrors, 1);
    assert.equal(result.summary.changesReadEmpty, 1);

    // Should produce 2 proposals: 1 from REJECT (migrations) and 1 from CHANGES (schema validation);
    // the "Always run typecheck before commit" finding was deduplicated against body_markdown!
    assert.equal(result.proposals.length, 2, `Expected 2 proposals, got ${result.proposals.length}`);
    assert.ok(result.theme);
    assert.equal(result.theme.themeId, "role-pack-review-hints");

    const rejectProp = result.proposals.find((p) =>
      String(p.payload.hint).includes("Wrap multi-row writes"),
    );
    assert.ok(rejectProp, "Expected REJECT proposal");
    assert.equal(rejectProp.kind, "role_pack.checklist_hint");
    assert.deepEqual(rejectProp.payload.taskKeys, ["PLUG-901", "PLUG-902", "PLUG-903"]);
    assert.deepEqual(
      rejectProp.payload.delegationIds,
      rejectDelegIds.sort((a, b) => a - b),
    );
    assert.equal(rejectProp.signals.relevance, 70);
    assert.equal(rejectProp.signals.consolidation, 60);
    assert.equal(rejectProp.signals.richness, 40);

    const changesProp = result.proposals.find((p) =>
      String(p.payload.hint).includes("Missing schema validation"),
    );
    assert.ok(changesProp, "Expected CHANGES proposal");
    assert.deepEqual(changesProp.payload.taskKeys, ["PLUG-941", "PLUG-942", "PLUG-943"]);
    assert.equal((changesProp.payload.delegationIds as number[]).length, 3);

    // Helper checks: normalization and bullet extraction
    assert.equal(
      normalizeReviewFindingText("Error in src/foo/bar.ts on PLUG-901 commit a1b2c3d4 line 42"),
      "error in <path> on <task> commit <sha> line <num>",
    );
    const extracted = extractChangesBullets(
      '- Valid bullet item over twelve chars\n- too short\n- {"verdict":"CHANGES","blockers":1}\n{"verdict":"CHANGES","blockers":1}\n1. Second valid numbered item here',
    );
    assert.deepEqual(extracted, [
      "Valid bullet item over twelve chars",
      "Second valid numbered item here",
    ]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("D9 server.ts integration: --scan-only skips connector, no-signals succeeds without LLM, Stage 2 merges theme first & fails atomically, never auto-applied", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "dreaming-orch-server-"));
  const now = Date.now();
  try {
    const orchDir = path.join(tmp, "plugins", "orchestrator");
    await mkdir(orchDir, { recursive: true });
    const dbPath = path.join(orchDir, "data.db");

    const orchDb = new Database(dbPath);
    initOrchestratorSchema(orchDb);
    const revId = Number(
      orchDb
        .prepare(
          `INSERT INTO role_pack_revisions (scope, pack_id, name, extends, body_markdown)
           VALUES ('project:proj_demo', 'pack-demo', 'Demo Pack', 'executor', '# Demo Pack')`,
        )
        .run().lastInsertRowid,
    );
    orchDb
      .prepare(`INSERT INTO role_packs (scope, pack_id, active_rev, active) VALUES ('project:proj_demo', 'pack-demo', ?, 1)`)
      .run(revId);

    for (let i = 1; i <= 3; i++) {
      const taskKey = `PLUG-90${i}`;
      orchDb
        .prepare(
          `INSERT INTO delegations (task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)
           VALUES (?, 'medium', 'done', 'proj_demo', ?, 'pack-demo', ?)`,
        )
        .run(taskKey, `thr_exec_${i}`, revId);
      const revDelegId = Number(
        orchDb
          .prepare(
            `INSERT INTO delegations (task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)
             VALUES (?, 'review', 'done', 'proj_demo', ?, NULL, NULL)`,
          )
          .run(taskKey, `thr_demo${i}`).lastInsertRowid,
      );
      orchDb
        .prepare(`INSERT INTO events (kind, payload, created_at) VALUES ('review.verdict', ?, ?)`)
        .run(
          JSON.stringify({
            task: taskKey,
            project: "proj_demo",
            delegationId: revDelegId,
            threadId: `thr_demo${i}`,
            verdict: "REJECT",
            blockers: null,
            findings: [{ category: "hygiene", problem: "Check dist build matches fresh output" }],
          }),
          now - (5 - i) * 3_600_000,
        );
    }
    orchDb.close();

    // Helper to boot server.ts with controllable Stage 2 output and settings
    async function bootServer(opts: {
      applyMode?: "smart-auto" | "full-auto" | "manual";
      synthOutput: string | null;
      threadsList?: Array<{ id: string; title: string; createdAt: number; updatedAt: number; parentThreadId: string | null; originPluginId: string | null }>;
    }) {
      const db = createDreamDb();
      let scheduledHandler: (() => Promise<void>) | null = null;
      let rpcHandlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>> = {};
      let spawnCalls = 0;

      const currentSettings: Record<string, unknown> = {
        scheduleEnabled: true,
        applyMode: opts.applyMode ?? "full-auto",
        projectIds: "proj_demo",
        knowledgeRoots: "",
        dreamsExportPath: "",
        synthProviderId: "agy",
        synthModel: "gemini-4-neon",
        synthReasoningLevel: "high",
        synthServiceTier: "default",
        synthTimeoutMinutes: 30,
        promptBudgetTokens: 900000,
        minScore: 55,
        timeGateHours: 0,
        activityMinThreads: 0,
        activityMinDays: 0,
        quietMinutes: 0,
        windowStart: "00:00",
        windowEnd: "23:59",
        scanClaudeMemory: false,
        claudeMemoryRoots: "",
      };

      const mockBb = {
        server: {
          experimental_dataDir: tmp,
        },
        settings: {
          define() {
            return {
              async get() {
                return currentSettings;
              },
              onChange() {},
              async experimental_set() {},
            };
          },
        },
        storage: {
          database: () => db,
          migrate(targetDb: Database.Database, migrations: readonly string[]) {
            for (const sql of migrations) targetDb.exec(sql);
          },
        },
        background: {
          schedule(_name: string, _cron: string, fn: () => Promise<void>) {
            scheduledHandler = fn;
          },
        },
        rpc: {
          register(_contract: unknown, handlers: Record<string, (input: unknown, ctx: unknown) => Promise<unknown>>) {
            rpcHandlers = handlers;
          },
          experimental_invalidate() {},
        },
        cli: { register() {} },
        log: { info() {}, warn() {}, error() {} },
        sdk: {
          projects: {
            async list() {
              return [{ id: "proj_demo", sources: [] }];
            },
            async get() {
              return { id: "proj_demo", sources: [] };
            },
          },
          plugins: {
            async callRpc() {
              return { memories: [] };
            },
          },
          providers: {
            async models() {
              return {
                providers: [
                  { id: "agy", available: true, capabilities: { permissionModes: ["accept-edits"] } },
                ],
              };
            },
          },
          threads: {
            async list(args: { archived?: boolean }) {
              if (args.archived) return [];
              return opts.threadsList ?? [];
            },
            async listRunning() {
              return [];
            },
            async spawn() {
              spawnCalls++;
              return { id: `thr_synth_${spawnCalls}` };
            },
            async wait() {
              return { matched: true };
            },
            async get() {
              return { status: "idle" };
            },
            async output({ threadId }: { threadId: string }) {
              if (threadId.startsWith("thr_synth_")) {
                return { output: opts.synthOutput };
              }
              return { output: "thread summary text" };
            },
            async stop() {},
            async archive() {},
          },
        },
      } as unknown as BbPluginApi;

      await plugin(mockBb);
      return {
        db,
        getSpawnCalls: () => spawnCalls,
        runTick: () => (scheduledHandler as () => Promise<void>)(),
        rpcHandlers,
      };
    }

    // Case 1: --scan-only does NOT run connector -> themes_json === "[]", 0 proposals
    {
      const srv = await bootServer({ synthOutput: null });
      try {
        const res = (await srv.rpcHandlers.startRun(
          { projectId: "proj_demo", scanOnly: true },
          { experimental_caller: { kind: "client" } },
        )) as { runId: number; status: string };
        assert.equal(res.status, "succeeded");
        const runs = listRunRows(srv.db, 10);
        assert.equal(runs[0].themes_json, "[]");
        assert.equal(listProposalRows(srv.db).length, 0);
        assert.equal(srv.getSpawnCalls(), 0);
      } finally {
        srv.db.close();
      }
    }

    // Case 2: Scheduled full run with 0 signals & 0 new threads + connector cards -> succeeds without LLM, never auto-applied even in full-auto
    {
      const srv = await bootServer({ applyMode: "full-auto", synthOutput: null, threadsList: [] });
      try {
        await srv.runTick();
        assert.equal(srv.getSpawnCalls(), 0, "LLM must NOT be spawned when Stage 2 is skipped");
        const runs = listRunRows(srv.db, 10);
        assert.equal(runs.length, 1);
        assert.equal(runs[0].status, "succeeded");
        const themes = JSON.parse(runs[0].themes_json) as Array<{ themeId: string }>;
        assert.equal(themes.length, 1);
        assert.equal(themes[0].themeId, "role-pack-review-hints");
        const proposals = listProposalRows(srv.db);
        assert.equal(proposals.length, 1);
        assert.equal(proposals[0].kind, "role_pack.checklist_hint");
        assert.equal(proposals[0].status, "pending", "role_pack.checklist_hint must never be auto-applied");
      } finally {
        srv.db.close();
      }
    }

    // Case 3: Full run where Stage 2 succeeds -> connector theme is FIRST in themes_json, both committed
    {
      const validStage2Output = JSON.stringify({
        version: 1,
        themes: [
          {
            themeId: "memory-hygiene",
            title: "Ревизия памяти",
            meaningSummary: "Проверили свежие треды, всё актуально.",
            sourceThreadIds: ["thr_demo7"],
            sourceDocPaths: [],
          },
        ],
        proposals: [],
      });
      const srv = await bootServer({
        applyMode: "full-auto",
        synthOutput: validStage2Output,
        threadsList: [
          {
            id: "thr_demo7",
            title: "Recent discussion",
            createdAt: now - 3_600_000,
            updatedAt: now - 3_600_000,
            parentThreadId: null,
            originPluginId: null,
          },
        ],
      });
      try {
        await srv.runTick();
        assert.equal(srv.getSpawnCalls(), 1);
        const runs = listRunRows(srv.db, 10);
        assert.equal(runs[0].status, "succeeded");
        const themes = JSON.parse(runs[0].themes_json) as Array<{ themeId: string }>;
        assert.deepEqual(
          themes.map((t) => t.themeId),
          ["role-pack-review-hints", "memory-hygiene"],
        );
        const proposals = listProposalRows(srv.db);
        assert.equal(proposals.length, 1);
        assert.equal(proposals[0].status, "pending");
      } finally {
        srv.db.close();
      }
    }

    // Case 4: Full run where Stage 2 FAILS -> atomic failure, 0 proposals written (neither Stage 2 nor connector)
    {
      const srv = await bootServer({
        applyMode: "smart-auto",
        synthOutput: "NOT VALID JSON AT ALL",
        threadsList: [
          {
            id: "thr_demo8",
            title: "Recent discussion",
            createdAt: now - 3_600_000,
            updatedAt: now - 3_600_000,
            parentThreadId: null,
            originPluginId: null,
          },
        ],
      });
      try {
        await srv.runTick();
        assert.equal(srv.getSpawnCalls(), 1);
        const runs = listRunRows(srv.db, 10);
        assert.equal(runs[0].status, "failed");
        assert.equal(listProposalRows(srv.db).length, 0, "No proposals may be written when Stage 2 fails");
      } finally {
        srv.db.close();
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

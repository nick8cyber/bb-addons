import { randomBytes } from "node:crypto";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { checkKbPath } from "./path-guard.js";
import type { ApplyMode } from "./settings.js";

export const DREAM_MIGRATIONS: string[] = [
  // DREAM_MIGRATIONS[0]
  `CREATE TABLE dream_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  run_trigger TEXT NOT NULL CHECK (run_trigger IN ('schedule','manual')),
  mode TEXT NOT NULL CHECK (mode IN ('scan-only','full')),
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','skipped','failed')),
  skip_reason TEXT,
  apply_mode TEXT NOT NULL CHECK (apply_mode IN ('smart-auto','full-auto','manual')),
  gates_json TEXT NOT NULL DEFAULT '{}',
  signals_json TEXT NOT NULL DEFAULT '[]',
  themes_json TEXT NOT NULL DEFAULT '[]',
  signal_count INTEGER NOT NULL DEFAULT 0,
  new_thread_count INTEGER NOT NULL DEFAULT 0,
  synth_thread_id TEXT,
  synth_provider_id TEXT,
  synth_model TEXT,
  synth_permission_mode TEXT,
  prompt_tokens_est INTEGER,
  proposal_count INTEGER NOT NULL DEFAULT 0,
  auto_applied_count INTEGER NOT NULL DEFAULT 0,
  dropped_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
)`,
  // DREAM_MIGRATIONS[1]
  `CREATE INDEX dream_runs_project_started_idx ON dream_runs(project_id, started_at DESC)`,
  // DREAM_MIGRATIONS[2]
  `CREATE UNIQUE INDEX dream_runs_running_idx ON dream_runs(status) WHERE status = 'running'`,
  // DREAM_MIGRATIONS[3]
  `CREATE TABLE dream_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES dream_runs(id),
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('memory.merge','memory.update','memory.prune',
    'memory.promote','kb.patch','pinned.conflict','role_pack.checklist_hint')),
  status TEXT NOT NULL CHECK (status IN ('pending','auto_applied','applied','rejected',
    'undone','stale','failed')),
  semantic_title TEXT NOT NULL,
  theme_id TEXT NOT NULL,
  rationale TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  before_text TEXT NOT NULL,
  after_text TEXT NOT NULL,
  signals_json TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  undone_at INTEGER
)`,
  // DREAM_MIGRATIONS[4]
  `CREATE INDEX dream_proposals_status_idx ON dream_proposals(status, created_at DESC)`,
  // DREAM_MIGRATIONS[5]
  `CREATE UNIQUE INDEX dream_proposals_pending_fp_idx ON dream_proposals(fingerprint) WHERE status = 'pending'`,
  // DREAM_MIGRATIONS[6]
  `CREATE TABLE dream_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id INTEGER NOT NULL REFERENCES dream_proposals(id),
  run_id INTEGER NOT NULL REFERENCES dream_runs(id),
  step INTEGER NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('memory','file')),
  target_ref TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('update','delete','create')),
  before_json TEXT,
  after_json TEXT,
  before_content TEXT,
  before_sha256 TEXT,
  after_sha256 TEXT,
  restored_ref TEXT,
  created_at INTEGER NOT NULL,
  restored_at INTEGER
)`,
  // DREAM_MIGRATIONS[7]
  `CREATE INDEX dream_backups_proposal_idx ON dream_backups(proposal_id, step)`,
  // DREAM_MIGRATIONS[8]
  `CREATE TABLE dream_diary (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES dream_runs(id),
  proposal_id INTEGER REFERENCES dream_proposals(id),
  event TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info','warn','error')),
  message TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
)`,
  // DREAM_MIGRATIONS[9]
  `CREATE INDEX dream_diary_created_idx ON dream_diary(created_at DESC)`,
  // DREAM_MIGRATIONS[10]
  `CREATE INDEX dream_proposals_run_idx ON dream_proposals(run_id, id)`,
];

export type RunTrigger = "schedule" | "manual";
export type RunMode = "scan-only" | "full";
export type RunStatus = "running" | "succeeded" | "skipped" | "failed";
export type SkipReason = "gates-closed" | "locked" | "no-signals" | "disabled";

export type ProposalKind =
  | "memory.merge"
  | "memory.update"
  | "memory.prune"
  | "memory.promote"
  | "kb.patch"
  | "pinned.conflict"
  | "role_pack.checklist_hint";

export type ProposalStatus =
  | "pending"
  | "auto_applied"
  | "applied"
  | "rejected"
  | "undone"
  | "stale"
  | "failed";

export type DiaryEvent =
  | "run-started"
  | "run-skipped"
  | "run-finished"
  | "run-failed"
  | "scan-finished"
  | "synth-spawned"
  | "synth-finished"
  | "synth-cleanup-failed"
  | "proposal-created"
  | "proposal-dropped"
  | "proposal-applied"
  | "proposal-auto-applied"
  | "auto-apply-skipped"
  | "proposal-stale"
  | "proposal-failed"
  | "proposal-rejected"
  | "proposal-undone"
  | "undo-failed"
  | "run-undone"
  | "run-undo-partial"
  | "theme-source-dropped"
  | "export-written"
  | "export-refused"
  | "settings-invalid"
  | "knowledge-root-rejected"
  | "synth-workspace-changed";

export type DiaryLevel = "info" | "warn" | "error";

export interface DreamRunRow {
  id: number;
  project_id: string;
  run_trigger: RunTrigger;
  mode: RunMode;
  status: RunStatus;
  skip_reason: SkipReason | null;
  apply_mode: ApplyMode;
  gates_json: string;
  signals_json: string;
  themes_json: string;
  signal_count: number;
  new_thread_count: number;
  synth_thread_id: string | null;
  synth_provider_id: string | null;
  synth_model: string | null;
  synth_permission_mode: string | null;
  prompt_tokens_est: number | null;
  proposal_count: number;
  auto_applied_count: number;
  dropped_count: number;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface DreamProposalRow {
  id: number;
  run_id: number;
  project_id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  semantic_title: string;
  theme_id: string;
  rationale: string;
  payload_json: string;
  before_json: string;
  after_json: string;
  before_text: string;
  after_text: string;
  signals_json: string;
  score: number;
  evidence_refs_json: string;
  fingerprint: string;
  error: string | null;
  created_at: number;
  decided_at: number | null;
  undone_at: number | null;
}

export interface DreamBackupRow {
  id: number;
  proposal_id: number;
  run_id: number;
  step: number;
  target_kind: "memory" | "file";
  target_ref: string;
  op: "update" | "delete" | "create";
  before_json: string | null;
  after_json: string | null;
  before_content: string | null;
  before_sha256: string | null;
  after_sha256: string | null;
  restored_ref: string | null;
  created_at: number;
  restored_at: number | null;
}

export interface DreamDiaryRow {
  id: number;
  run_id: number | null;
  proposal_id: number | null;
  event: string;
  level: DiaryLevel;
  message: string;
  data_json: string;
  created_at: number;
}

export interface InsertProposalInput {
  runId: number;
  projectId: string;
  kind: ProposalKind;
  semanticTitle: string;
  themeId: string;
  rationale: string;
  payloadJson: string;
  beforeJson: string;
  afterJson: string;
  beforeText: string;
  afterText: string;
  signalsJson: string;
  score: number;
  evidenceRefsJson: string;
  fingerprint: string;
  createdAt: number;
}

export const BACKUP_MAX_PROPOSALS = 50;
export const BACKUP_MAX_RUNS = 20;
export const DIARY_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const DIARY_MAX_ROWS = 5000;
export const DREAMS_EXPORT_MARKER = "<!-- bb-dreaming:export v1 -->";
export const MAX_STORED_SIGNALS = 2000;

export function isUniqueConstraintError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return code.startsWith("SQLITE_CONSTRAINT") || msg.includes("UNIQUE constraint failed");
}

export function tryAcquireRunLock(
  db: Database.Database,
  input: {
    projectId: string;
    trigger: RunTrigger;
    mode: RunMode;
    applyMode: ApplyMode;
    gatesJson?: string;
    startedAt?: number;
  },
): { ok: true; runId: number } | { ok: false; reason: "locked" } {
  const startedAt = input.startedAt ?? Date.now();
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO dream_runs (
          project_id, run_trigger, mode, status, apply_mode, gates_json, started_at
        ) VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(
        input.projectId,
        input.trigger,
        input.mode,
        input.applyMode,
        input.gatesJson ?? "{}",
        startedAt,
      );
    return Number(info.lastInsertRowid);
  });

  try {
    const runId = tx();
    return { ok: true, runId };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return { ok: false, reason: "locked" };
    }
    throw err;
  }
}

export function insertSkippedRun(
  db: Database.Database,
  input: {
    projectId: string;
    trigger: RunTrigger;
    mode: RunMode;
    applyMode: ApplyMode;
    skipReason: SkipReason;
    gatesJson?: string;
    now?: number;
  },
): number {
  const now = input.now ?? Date.now();
  const info = db
    .prepare(
      `INSERT INTO dream_runs (
        project_id, run_trigger, mode, status, skip_reason, apply_mode, gates_json, started_at, finished_at
      ) VALUES (?, ?, ?, 'skipped', ?, ?, ?, ?, ?)`,
    )
    .run(
      input.projectId,
      input.trigger,
      input.mode,
      input.skipReason,
      input.applyMode,
      input.gatesJson ?? "{}",
      now,
      now,
    );
  return Number(info.lastInsertRowid);
}

export function updateRun(
  db: Database.Database,
  runId: number,
  patch: Partial<{
    status: RunStatus;
    skip_reason: SkipReason | null;
    gates_json: string;
    signals_json: string;
    themes_json: string;
    signal_count: number;
    new_thread_count: number;
    synth_thread_id: string | null;
    synth_provider_id: string | null;
    synth_model: string | null;
    synth_permission_mode: string | null;
    prompt_tokens_est: number | null;
    proposal_count: number;
    auto_applied_count: number;
    dropped_count: number;
    error: string | null;
    finished_at: number | null;
  }>,
): void {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  const setSql = entries.map(([k]) => `${k} = ?`).join(", ");
  const values = entries.map(([, v]) => v);
  db.prepare(`UPDATE dream_runs SET ${setSql} WHERE id = ?`).run(...values, runId);
}

export function getRunRow(db: Database.Database, runId: number): DreamRunRow | null {
  const row = db.prepare(`SELECT * FROM dream_runs WHERE id = ?`).get(runId) as DreamRunRow | undefined;
  return row ?? null;
}

export function listRunRows(db: Database.Database, limit = 50): DreamRunRow[] {
  return db
    .prepare(`SELECT * FROM dream_runs ORDER BY started_at DESC, id DESC LIMIT ?`)
    .all(limit) as DreamRunRow[];
}

export function getLatestRunRow(db: Database.Database): DreamRunRow | null {
  const row = db
    .prepare(`SELECT * FROM dream_runs ORDER BY started_at DESC, id DESC LIMIT 1`)
    .get() as DreamRunRow | undefined;
  return row ?? null;
}

export function getRunningRunRow(db: Database.Database): DreamRunRow | null {
  const row = db
    .prepare(`SELECT * FROM dream_runs WHERE status = 'running' LIMIT 1`)
    .get() as DreamRunRow | undefined;
  return row ?? null;
}

export function getLastSuccessfulFullRun(db: Database.Database, projectId: string): DreamRunRow | null {
  const row = db
    .prepare(
      `SELECT * FROM dream_runs
       WHERE project_id = ? AND status = 'succeeded' AND mode = 'full' AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 1`,
    )
    .get(projectId) as DreamRunRow | undefined;
  return row ?? null;
}

export function listSynthThreadIds(db: Database.Database): Set<string> {
  const rows = db
    .prepare(`SELECT synth_thread_id FROM dream_runs WHERE synth_thread_id IS NOT NULL`)
    .all() as Array<{ synth_thread_id: string }>;
  return new Set(rows.map((r) => r.synth_thread_id));
}

export function recoverStaleLocks(
  db: Database.Database,
  maxAgeMs: number,
  now = Date.now(),
): Array<{ runId: number; synthThreadId: string | null }> {
  const cutoff = now - maxAgeMs;
  const stale = db
    .prepare(
      `SELECT id, synth_thread_id FROM dream_runs
       WHERE status = 'running' AND started_at < ?`,
    )
    .all(cutoff) as Array<{ id: number; synth_thread_id: string | null }>;

  if (stale.length === 0) return [];

  const tx = db.transaction(() => {
    for (const row of stale) {
      db.prepare(
        `UPDATE dream_runs SET status = 'failed', error = 'stale-lock', finished_at = ?
         WHERE id = ? AND status = 'running'`,
      ).run(now, row.id);
      appendDiary(db, {
        runId: row.id,
        event: "run-failed",
        level: "warn",
        message: `Recovered stale running lock for run #${row.id}`,
        data: { error: "stale-lock", synthThreadId: row.synth_thread_id },
        createdAt: now,
      });
    }
  });
  tx();

  return stale.map((r) => ({ runId: r.id, synthThreadId: r.synth_thread_id }));
}

export function commitRunProposalsAndThemes(
  db: Database.Database,
  input: {
    runId: number;
    themesJson: string;
    proposals: readonly InsertProposalInput[];
    initialDroppedCount: number;
    now?: number;
  },
): { insertedIds: number[]; duplicateCount: number; totalDroppedCount: number } {
  const now = input.now ?? Date.now();
  const tx = db.transaction(() => {
    const insertedIds: number[] = [];
    let duplicateCount = 0;

    const insertStmt = db.prepare(
      `INSERT INTO dream_proposals (
        run_id, project_id, kind, status, semantic_title, theme_id, rationale,
        payload_json, before_json, after_json, before_text, after_text,
        signals_json, score, evidence_refs_json, fingerprint, created_at
      ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const p of input.proposals) {
      try {
        const info = insertStmt.run(
          p.runId,
          p.projectId,
          p.kind,
          p.semanticTitle,
          p.themeId,
          p.rationale,
          p.payloadJson,
          p.beforeJson,
          p.afterJson,
          p.beforeText,
          p.afterText,
          p.signalsJson,
          p.score,
          p.evidenceRefsJson,
          p.fingerprint,
          p.createdAt,
        );
        const proposalId = Number(info.lastInsertRowid);
        insertedIds.push(proposalId);
        appendDiary(db, {
          runId: input.runId,
          proposalId,
          event: "proposal-created",
          level: "info",
          message: `Created ${p.kind} proposal #${proposalId}`,
          data: { kind: p.kind, themeId: p.themeId, score: p.score },
          createdAt: now,
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          duplicateCount++;
          appendDiary(db, {
            runId: input.runId,
            event: "proposal-dropped",
            level: "info",
            message: `Dropped duplicate pending proposal (${p.kind})`,
            data: { reason: "duplicate", kind: p.kind, fingerprint: p.fingerprint },
            createdAt: now,
          });
        } else {
          throw err;
        }
      }
    }

    const totalDroppedCount = input.initialDroppedCount + duplicateCount;
    db.prepare(
      `UPDATE dream_runs
       SET themes_json = ?, proposal_count = ?, dropped_count = ?
       WHERE id = ?`,
    ).run(input.themesJson, insertedIds.length, totalDroppedCount, input.runId);

    return { insertedIds, duplicateCount, totalDroppedCount };
  });

  return tx();
}

export function getProposalRow(db: Database.Database, id: number): DreamProposalRow | null {
  const row = db
    .prepare(`SELECT * FROM dream_proposals WHERE id = ?`)
    .get(id) as DreamProposalRow | undefined;
  return row ?? null;
}

export function listProposalRows(
  db: Database.Database,
  filter?: {
    status?: ProposalStatus;
    kind?: ProposalKind;
    runId?: number;
    limit?: number;
    orderAsc?: boolean;
  },
): DreamProposalRow[] {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filter?.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter?.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter?.runId !== undefined) {
    clauses.push("run_id = ?");
    params.push(filter.runId);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const order = filter?.orderAsc ? "ORDER BY created_at ASC, id ASC" : "ORDER BY created_at DESC, id DESC";
  const limit = filter?.limit ?? 200;
  return db
    .prepare(`SELECT * FROM dream_proposals ${where} ${order} LIMIT ?`)
    .all(...params, limit) as DreamProposalRow[];
}

export function listRunProposalsOrdered(db: Database.Database, runId: number): DreamProposalRow[] {
  return db
    .prepare(`SELECT * FROM dream_proposals WHERE run_id = ? ORDER BY id ASC`)
    .all(runId) as DreamProposalRow[];
}

export function listAppliedRunProposalsForUndo(db: Database.Database, runId: number): DreamProposalRow[] {
  return db
    .prepare(
      `SELECT * FROM dream_proposals
       WHERE run_id = ? AND status IN ('applied', 'auto_applied')
       ORDER BY decided_at DESC, id DESC`,
    )
    .all(runId) as DreamProposalRow[];
}

export function updateProposalRow(
  db: Database.Database,
  id: number,
  patch: Partial<{
    status: ProposalStatus;
    error: string | null;
    decided_at: number | null;
    undone_at: number | null;
  }>,
): void {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  const setSql = entries.map(([k]) => `${k} = ?`).join(", ");
  const values = entries.map(([, v]) => v);
  db.prepare(`UPDATE dream_proposals SET ${setSql} WHERE id = ?`).run(...values, id);
}

export function getProposalStatusCounts(db: Database.Database): Record<ProposalStatus, number> {
  const counts: Record<ProposalStatus, number> = {
    pending: 0,
    auto_applied: 0,
    applied: 0,
    rejected: 0,
    undone: 0,
    stale: 0,
    failed: 0,
  };
  const rows = db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM dream_proposals GROUP BY status`)
    .all() as Array<{ status: ProposalStatus; cnt: number }>;
  for (const row of rows) {
    if (row.status in counts) {
      counts[row.status] = Number(row.cnt);
    }
  }
  return counts;
}

export function getPendingCounts(db: Database.Database): { pending: number; pinnedConflicts: number } {
  const row = db
    .prepare(
      `SELECT
        COUNT(*) AS pending,
        SUM(CASE WHEN kind = 'pinned.conflict' THEN 1 ELSE 0 END) AS pinned_conflicts
       FROM dream_proposals
       WHERE status = 'pending'`,
    )
    .get() as { pending: number; pinned_conflicts: number | null };
  return {
    pending: Number(row.pending ?? 0),
    pinnedConflicts: Number(row.pinned_conflicts ?? 0),
  };
}

export function hasPreviouslyRevertedFingerprint(
  db: Database.Database,
  fingerprint: string,
  excludeProposalId?: number,
): boolean {
  const row =
    excludeProposalId !== undefined
      ? db
          .prepare(
            `SELECT 1 AS found FROM dream_proposals
             WHERE fingerprint = ? AND status IN ('rejected', 'undone') AND id != ?
             LIMIT 1`,
          )
          .get(fingerprint, excludeProposalId)
      : db
          .prepare(
            `SELECT 1 AS found FROM dream_proposals
             WHERE fingerprint = ? AND status IN ('rejected', 'undone')
             LIMIT 1`,
          )
          .get(fingerprint);
  return row !== undefined;
}

export function insertBackupStep(
  db: Database.Database,
  input: {
    proposalId: number;
    runId: number;
    step: number;
    targetKind: "memory" | "file";
    targetRef: string;
    op: "update" | "delete" | "create";
    beforeJson?: string | null;
    beforeContent?: string | null;
    beforeSha256?: string | null;
    createdAt?: number;
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO dream_backups (
        proposal_id, run_id, step, target_kind, target_ref, op,
        before_json, before_content, before_sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.proposalId,
      input.runId,
      input.step,
      input.targetKind,
      input.targetRef,
      input.op,
      input.beforeJson ?? null,
      input.beforeContent ?? null,
      input.beforeSha256 ?? null,
      input.createdAt ?? Date.now(),
    );
  return Number(info.lastInsertRowid);
}

export function completeBackupStep(
  db: Database.Database,
  backupId: number,
  patch: {
    targetRef?: string;
    afterJson?: string | null;
    afterSha256?: string | null;
  },
): void {
  const fields: string[] = [];
  const params: unknown[] = [];
  if (patch.targetRef !== undefined) {
    fields.push("target_ref = ?");
    params.push(patch.targetRef);
  }
  if (patch.afterJson !== undefined) {
    fields.push("after_json = ?");
    params.push(patch.afterJson);
  }
  if (patch.afterSha256 !== undefined) {
    fields.push("after_sha256 = ?");
    params.push(patch.afterSha256);
  }
  if (fields.length === 0) return;
  db.prepare(`UPDATE dream_backups SET ${fields.join(", ")} WHERE id = ?`).run(...params, backupId);
}

export function markBackupStepRestored(
  db: Database.Database,
  backupId: number,
  restoredAt: number,
  restoredRef?: string | null,
): void {
  db.prepare(
    `UPDATE dream_backups SET restored_at = ?, restored_ref = COALESCE(?, restored_ref) WHERE id = ?`,
  ).run(restoredAt, restoredRef ?? null, backupId);
}

export function listBackupsForProposal(db: Database.Database, proposalId: number): DreamBackupRow[] {
  return db
    .prepare(`SELECT * FROM dream_backups WHERE proposal_id = ? ORDER BY step ASC, id ASC`)
    .all(proposalId) as DreamBackupRow[];
}

export function listRecentBackups(db: Database.Database, limit = 200): DreamBackupRow[] {
  return db
    .prepare(`SELECT * FROM dream_backups ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(limit) as DreamBackupRow[];
}

/**
 * Rotates dream_backups (§3.4):
 * keeps at most 50 most recently applied/auto_applied proposals AND only from the
 * 20 most recent runs that have backups. Removes entire proposal backup sets.
 */
export function rotateBackups(db: Database.Database): number {
  const tx = db.transaction(() => {
    // Keep last 20 distinct runs that have backups (ordered by latest backup created_at / run_id DESC)
    const keptRunRows = db
      .prepare(
        `SELECT b.run_id
         FROM dream_backups b
         GROUP BY b.run_id
         ORDER BY MAX(b.created_at) DESC, b.run_id DESC
         LIMIT ?`,
      )
      .all(BACKUP_MAX_RUNS) as Array<{ run_id: number }>;
    const keptRuns = new Set(keptRunRows.map((r) => r.run_id));

    // Keep last 50 applied/auto_applied proposals that have backups
    const keptProposalRows = db
      .prepare(
        `SELECT p.id AS proposal_id, p.run_id
         FROM dream_proposals p
         WHERE p.status IN ('applied', 'auto_applied')
           AND EXISTS (SELECT 1 FROM dream_backups b WHERE b.proposal_id = p.id)
         ORDER BY COALESCE(p.decided_at, p.created_at) DESC, p.id DESC
         LIMIT ?`,
      )
      .all(BACKUP_MAX_PROPOSALS) as Array<{ proposal_id: number; run_id: number }>;

    const keptProposals = new Set<number>();
    for (const row of keptProposalRows) {
      if (keptRuns.has(row.run_id)) {
        keptProposals.add(row.proposal_id);
      }
    }

    // Delete all backup rows whose proposal_id is NOT in keptProposals AND
    // (proposal is applied/auto_applied OR its run is outside keptRuns)
    const allBackupProposals = db
      .prepare(
        `SELECT DISTINCT b.proposal_id, b.run_id, p.status
         FROM dream_backups b
         LEFT JOIN dream_proposals p ON p.id = b.proposal_id`,
      )
      .all() as Array<{ proposal_id: number; run_id: number; status: ProposalStatus | null }>;

    let deletedRows = 0;
    const delStmt = db.prepare(`DELETE FROM dream_backups WHERE proposal_id = ?`);
    for (const entry of allBackupProposals) {
      const keep =
        entry.status === "applied" || entry.status === "auto_applied"
          ? keptProposals.has(entry.proposal_id)
          : keptRuns.has(entry.run_id) && keptProposals.size < BACKUP_MAX_PROPOSALS;
      // For undone/failed proposals, also keep within run/proposal cap or drop if exceeding 50 proposals overall
      if (!keep) {
        const res = delStmt.run(entry.proposal_id);
        deletedRows += res.changes;
      }
    }
    return deletedRows;
  });

  return tx();
}

export function appendDiary(
  db: Database.Database,
  input: {
    runId?: number | null;
    proposalId?: number | null;
    event: DiaryEvent;
    level: DiaryLevel;
    message: string;
    data?: Record<string, unknown>;
    createdAt?: number;
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO dream_diary (run_id, proposal_id, event, level, message, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.runId ?? null,
      input.proposalId ?? null,
      input.event,
      input.level,
      input.message,
      JSON.stringify(input.data ?? {}),
      input.createdAt ?? Date.now(),
    );
  return Number(info.lastInsertRowid);
}

export function listDiaryRows(db: Database.Database, limit = 50): DreamDiaryRow[] {
  return db
    .prepare(`SELECT * FROM dream_diary ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(limit) as DreamDiaryRow[];
}

export function pruneDiary(db: Database.Database, now = Date.now()): number {
  const cutoff = now - DIARY_MAX_AGE_MS;
  const tx = db.transaction(() => {
    const resAge = db.prepare(`DELETE FROM dream_diary WHERE created_at < ?`).run(cutoff);
    const resCount = db
      .prepare(
        `DELETE FROM dream_diary
         WHERE id NOT IN (
           SELECT id FROM dream_diary ORDER BY created_at DESC, id DESC LIMIT ?
         )`,
      )
      .run(DIARY_MAX_ROWS);
    return resAge.changes + resCount.changes;
  });
  return tx();
}

export interface ExportDreamsResult {
  ok: boolean;
  written?: boolean;
  reason?: "disabled" | "export-path-rejected" | "export-foreign-file" | "export-would-wipe";
}

function buildDreamsMarkdown(db: Database.Database, now: number): string {
  const runs = listRunRows(db, 20);
  const cutoff30d = now - 30 * 24 * 60 * 60 * 1000;
  const proposals = db
    .prepare(
      `SELECT id, status, kind, semantic_title, score, created_at
       FROM dream_proposals
       WHERE created_at >= ?
       ORDER BY created_at DESC, id DESC
       LIMIT 500`,
    )
    .all(cutoff30d) as Array<{
    id: number;
    status: ProposalStatus;
    kind: ProposalKind;
    semantic_title: string;
    score: number;
    created_at: number;
  }>;

  const lines: string[] = [
    DREAMS_EXPORT_MARKER,
    "",
    "# BB Dreaming Summary",
    "",
    `Updated: ${new Date(now).toISOString()}`,
    "",
    "## Recent Runs (up to 20)",
    "",
  ];

  if (runs.length === 0) {
    lines.push("_No runs recorded yet._", "");
  } else {
    lines.push("| Run | Date | Project | Status | Mode | Signals | Proposals | Auto-Applied | Themes |");
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const run of runs) {
      let themeTitles = "-";
      try {
        const parsed = JSON.parse(run.themes_json) as Array<{ title?: string }>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          themeTitles = parsed
            .map((t) => String(t.title ?? "").replace(/\|/g, "/"))
            .filter(Boolean)
            .join("; ");
        }
      } catch {
        themeTitles = "-";
      }
      const dateStr = new Date(run.started_at).toISOString();
      lines.push(
        `| #${run.id} | ${dateStr} | ${run.project_id} | ${run.status} | ${run.apply_mode} | ${run.signal_count} | ${run.proposal_count} | ${run.auto_applied_count} | ${themeTitles || "-"} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Proposals (last 30 days)", "");
  if (proposals.length === 0) {
    lines.push("_No proposals in the last 30 days._", "");
  } else {
    lines.push("| ID | Status | Kind | Score | Title |");
    lines.push("|---|---|---|---|---|");
    for (const p of proposals) {
      const safeTitle = p.semantic_title.replace(/\|/g, "/").replace(/\r?\n/g, " ");
      lines.push(`| #${p.id} | ${p.status} | ${p.kind} | ${p.score} | ${safeTitle} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Exports DREAMS.md with anti-wipe protection (§3.6).
 */
export async function exportDreamsMd(
  db: Database.Database,
  opts: {
    dreamsExportPath: string;
    acceptedRoots: readonly string[];
    now?: number;
  },
): Promise<ExportDreamsResult> {
  const now = opts.now ?? Date.now();
  const exportPath = opts.dreamsExportPath.trim();
  if (!exportPath) {
    return { ok: true, written: false, reason: "disabled" };
  }

  // 1. Absolute, basename === DREAMS.md, inside one of acceptedRoots, passes Path Guard §10 p.1-4
  if (!path.isAbsolute(exportPath) || path.basename(exportPath) !== "DREAMS.md") {
    appendDiary(db, {
      event: "export-refused",
      level: "warn",
      message: "Refused DREAMS.md export: invalid path or filename",
      data: { reason: "export-path-rejected", path: exportPath },
      createdAt: now,
    });
    return { ok: false, reason: "export-path-rejected" };
  }

  let matchedRoot: string | null = null;
  let relPath: string | null = null;
  for (const root of opts.acceptedRoots) {
    const rel = path.relative(root, exportPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      matchedRoot = root;
      relPath = rel.split(path.sep).join("/");
      break;
    }
  }

  if (!matchedRoot || !relPath) {
    appendDiary(db, {
      event: "export-refused",
      level: "warn",
      message: "Refused DREAMS.md export: path outside accepted knowledge roots",
      data: { reason: "export-path-rejected", path: exportPath },
      createdAt: now,
    });
    return { ok: false, reason: "export-path-rejected" };
  }

  const guard = await checkKbPath({
    roots: opts.acceptedRoots,
    rootPath: matchedRoot,
    relPath,
    mode: "create",
    allowExportFile: true,
  });

  if (!guard.ok) {
    appendDiary(db, {
      event: "export-refused",
      level: "warn",
      message: `Refused DREAMS.md export: path guard rejected (${guard.reason})`,
      data: { reason: "export-path-rejected", guardReason: guard.reason },
      createdAt: now,
    });
    return { ok: false, reason: "export-path-rejected" };
  }

  const targetPath = guard.canonicalPath;
  const content = buildDreamsMarkdown(db, now);
  const newSize = Buffer.byteLength(content, "utf8");

  // 2 & 3. Anti-wipe checks on existing file
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      appendDiary(db, {
        event: "export-refused",
        level: "warn",
        message: "Refused DREAMS.md export: target is not a regular file",
        data: { reason: "export-path-rejected", path: targetPath },
        createdAt: now,
      });
      return { ok: false, reason: "export-path-rejected" };
    }

    const existing = await readFile(targetPath, "utf8");
    const firstLine = existing.split(/\r?\n/, 1)[0];
    if (firstLine !== DREAMS_EXPORT_MARKER) {
      appendDiary(db, {
        event: "export-refused",
        level: "warn",
        message: "Refused DREAMS.md export: existing file lacks bb-dreaming marker",
        data: { reason: "export-foreign-file", path: targetPath },
        createdAt: now,
      });
      return { ok: false, reason: "export-foreign-file" };
    }

    const existingSize = Buffer.byteLength(existing, "utf8");
    if (existingSize > 1024 && newSize < existingSize / 2) {
      appendDiary(db, {
        event: "export-refused",
        level: "warn",
        message: "Refused DREAMS.md export: new content would shrink file by more than half",
        data: { reason: "export-would-wipe", existingSize, newSize },
        createdAt: now,
      });
      return { ok: false, reason: "export-would-wipe" };
    }
  } catch (err) {
    const isMissing =
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT";
    if (!isMissing) {
      appendDiary(db, {
        event: "export-refused",
        level: "warn",
        message: "Refused DREAMS.md export: could not inspect existing file",
        data: { reason: "export-path-rejected" },
        createdAt: now,
      });
      return { ok: false, reason: "export-path-rejected" };
    }
  }

  // 4. Atomic temp write + rename
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.DREAMS.md.dreaming-${randomBytes(6).toString("hex")}.tmp`);
  let renamed = false;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
    renamed = true;
    appendDiary(db, {
      event: "export-written",
      level: "info",
      message: "Exported DREAMS.md",
      data: { path: targetPath, bytes: newSize },
      createdAt: now,
    });
    return { ok: true, written: true };
  } finally {
    if (!renamed) {
      await unlink(tmpPath).catch(() => {});
    }
  }
}

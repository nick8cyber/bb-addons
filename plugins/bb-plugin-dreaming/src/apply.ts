import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  isVersionOrNotFoundError,
  memoryRecordSchema,
  type MemoryClient,
  type MemoryRecord,
} from "./memory-client.js";
import { checkKbPath } from "./path-guard.js";
import {
  AUTO_PROMOTE_MIN_SCORE,
  evidenceRefSchema,
  proposalPayloadSchemas,
  type ThreadDigestMeta,
} from "./proposals.js";
import type { ApplyMode } from "./settings.js";
import {
  appendDiary,
  completeBackupStep,
  exportDreamsMd,
  getProposalRow,
  getRunRow,
  hasPreviouslyRevertedFingerprint,
  insertBackupStep,
  listAppliedRunProposalsForUndo,
  listBackupsForProposal,
  listProposalRows,
  listRunProposalsOrdered,
  markBackupStepRestored,
  rotateBackups,
  updateProposalRow,
  updateRun,
  type DreamBackupRow,
  type DreamProposalRow,
} from "./store.js";

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.chain;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export const applyMutex = new AsyncMutex();

export type ApplyActor = "owner" | "auto";

export interface ApplyDeps {
  db: Database.Database;
  memoryClient: MemoryClient;
  getAcceptedRoots: () => Promise<string[]>;
  getDreamsExportPath: () => Promise<string>;
  invalidateTags?: (tags: readonly string[]) => void;
  nowFn?: () => number;
}

export interface ApplyProposalResult {
  id: number;
  outcome:
    | "applied"
    | "auto_applied"
    | "stale"
    | "failed"
    | "not-pending"
    | "pinned-confirmation-required"
    | "nothing-to-apply"
    | "skipped";
  error?: string;
}

export interface UndoProposalResult {
  id: number;
  outcome: "undone" | "not-applied" | "backup-expired" | "undo-conflict" | "failed";
  error?: string;
}

export interface RejectProposalResult {
  id: number;
  outcome: "rejected" | "not-pending";
  error?: string;
}

export interface UndoRunResult {
  runId: number;
  outcome: "undone" | "partial" | "nothing-to-undo";
  results: UndoProposalResult[];
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function proposalInvalidationTags(proposalId: number, runId: number): string[] {
  return [
    "dreaming:proposals",
    `dreaming:proposal:${proposalId}`,
    `dreaming:run:${runId}`,
    "dreaming:runs",
    "dreaming:diary",
    "dreaming:backups",
  ];
}

function makeRestoredName(originalName: string, backupId: number): string {
  const suffix = `-r${backupId}`;
  const baseMax = Math.max(1, 80 - suffix.length);
  const trimmed = originalName.slice(0, baseMax).replace(/[^a-z0-9._-]/g, "-");
  return `${trimmed}${suffix}`;
}

function makeRolePackHintMemoryName(packId: string, proposalId: number): string {
  const sanitized = packId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const suffix = `-hint-${proposalId}`;
  const prefix = `role-pack-${sanitized || "pack"}`;
  const maxBase = Math.max(1, 80 - suffix.length);
  return `${prefix.slice(0, maxBase)}${suffix}`;
}

async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.dreaming-${randomBytes(6).toString("hex")}.tmp`);
  let renamed = false;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await unlink(tmpPath).catch(() => {});
    }
  }
}

async function rollbackSteps(
  steps: readonly DreamBackupRow[],
  deps: ApplyDeps,
  now: number,
  proposalId: number,
  runId: number,
  opts: { allowBestEffort: boolean },
): Promise<{ ok: boolean; unrecoveredSteps: Array<{ backupId: number; step: number; error: string }> }> {
  const reversed = [...steps].sort((a, b) => b.step - a.step);
  const unrecoveredSteps: Array<{ backupId: number; step: number; error: string }> = [];

  for (const step of reversed) {
    try {
      if (step.target_kind === "memory") {
        const fresh = await deps.memoryClient.listMemories();
        const byId = new Map(fresh.map((m) => [m.id, m]));

        if (step.op === "update") {
          const before = memoryRecordSchema.parse(JSON.parse(step.before_json ?? "null"));
          const current = byId.get(before.id);
          if (!current) {
            throw new Error(`memory ${before.id} not found during rollback`);
          }
          await deps.memoryClient.updateMemory({
            id: before.id,
            expectedVersion: current.version,
            summary: before.summary,
            details: before.details,
            kind: before.kind,
            tags: before.tags,
            importance: before.importance,
            pinned: before.pinned,
          });
          markBackupStepRestored(deps.db, step.id, now, null);
        } else if (step.op === "delete") {
          const before = memoryRecordSchema.parse(JSON.parse(step.before_json ?? "null"));
          const targetProjectId = before.scope === "project" ? before.projectId : null;
          let restoreName = before.name;
          const collision = fresh.some(
            (m) => m.scope === before.scope && m.projectId === targetProjectId && m.name === restoreName,
          );
          if (collision) {
            restoreName = makeRestoredName(before.name, step.id);
            appendDiary(deps.db, {
              runId,
              proposalId,
              event: "proposal-undone",
              level: "warn",
              message: `Name collision restoring deleted memory; renamed to ${restoreName}`,
              data: { originalName: before.name, restoredName: restoreName, backupId: step.id },
              createdAt: now,
            });
          }
          const created = await deps.memoryClient.createMemory({
            scope: before.scope,
            projectId: targetProjectId,
            name: restoreName,
            summary: before.summary,
            details: before.details,
            kind: before.kind,
            tags: before.tags,
            importance: before.importance,
            reason: `BB Dreaming undo #${proposalId}`,
            pinned: before.pinned,
          });
          markBackupStepRestored(deps.db, step.id, now, created.id);
        } else if (step.op === "create") {
          const after = step.after_json ? memoryRecordSchema.parse(JSON.parse(step.after_json)) : null;
          const targetId = after?.id ?? step.target_ref;
          const current = byId.get(targetId);
          if (current) {
            await deps.memoryClient.deleteMemory(current.id, current.version);
          }
          markBackupStepRestored(deps.db, step.id, now, null);
        }
      } else {
        // file
        if (step.op === "update") {
          if (step.before_content === null) {
            throw new Error("missing before_content for file update rollback");
          }
          await atomicWriteFile(step.target_ref, step.before_content);
          markBackupStepRestored(deps.db, step.id, now, null);
        } else if (step.op === "create") {
          const current = await readFile(step.target_ref, "utf8");
          if (step.after_sha256 && sha256Hex(current) !== step.after_sha256) {
            throw new Error("undo-conflict");
          }
          await unlink(step.target_ref);
          markBackupStepRestored(deps.db, step.id, now, null);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      unrecoveredSteps.push({ backupId: step.id, step: step.step, error: msg });
      if (!opts.allowBestEffort) {
        break;
      }
    }
  }

  return { ok: unrecoveredSteps.length === 0, unrecoveredSteps };
}

/**
 * Applies a single pending proposal (§9.1–§9.4).
 */
export async function applyProposal(
  id: number,
  options: { allowPinned?: boolean; actor?: ApplyActor },
  deps: ApplyDeps,
): Promise<ApplyProposalResult> {
  const allowPinned = options.allowPinned === true;
  const actor: ApplyActor = options.actor ?? "owner";
  const now = (deps.nowFn ?? Date.now)();

  return applyMutex.runExclusive(async () => {
    const row = getProposalRow(deps.db, id);
    if (!row || row.status !== "pending") {
      return { id, outcome: "not-pending", error: "not-pending" };
    }

    const schema = proposalPayloadSchemas[row.kind];
    let parsedPayload: unknown;
    try {
      const rawJson = JSON.parse(row.payload_json);
      const res = schema.safeParse(rawJson);
      if (!res.success) {
        throw new Error(res.error.issues.map((i) => i.message).join("; "));
      }
      parsedPayload = res.data;
    } catch {
      updateProposalRow(deps.db, id, { status: "failed", error: "corrupt-row", decided_at: now });
      appendDiary(deps.db, {
        runId: row.run_id,
        proposalId: id,
        event: "proposal-failed",
        level: "error",
        message: `Proposal #${id} has corrupt payload`,
        data: { error: "corrupt-row" },
        createdAt: now,
      });
      deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
      return { id, outcome: "failed", error: "corrupt-row" };
    }

    // Special checks for pinned.conflict
    if (row.kind === "pinned.conflict") {
      if (!allowPinned) {
        return {
          id,
          outcome: "pinned-confirmation-required",
          error: "pinned-confirmation-required",
        };
      }
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["pinned.conflict"]["parse"]>;
      const hasSuggested =
        p.suggested.summary !== undefined ||
        p.suggested.details !== undefined ||
        p.suggested.kind !== undefined ||
        p.suggested.tags !== undefined ||
        p.suggested.importance !== undefined;
      if (!hasSuggested) {
        return { id, outcome: "nothing-to-apply", error: "nothing-to-apply" };
      }
    }

    const markStale = (detail: string): ApplyProposalResult => {
      updateProposalRow(deps.db, id, { status: "stale", error: detail, decided_at: now });
      appendDiary(deps.db, {
        runId: row.run_id,
        proposalId: id,
        event: "proposal-stale",
        level: "warn",
        message: `Proposal #${id} became stale: ${detail}`,
        data: { kind: row.kind, detail },
        createdAt: now,
      });
      deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
      return { id, outcome: "stale", error: "stale" };
    };

    const markFailed = (errorCode: string, detail?: string): ApplyProposalResult => {
      updateProposalRow(deps.db, id, { status: "failed", error: errorCode, decided_at: now });
      appendDiary(deps.db, {
        runId: row.run_id,
        proposalId: id,
        event: "proposal-failed",
        level: "error",
        message: `Proposal #${id} failed: ${errorCode}`,
        data: { kind: row.kind, error: errorCode, detail },
        createdAt: now,
      });
      deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
      return { id, outcome: "failed", error: errorCode };
    };

    const finalizeSuccess = async (): Promise<ApplyProposalResult> => {
      const nextStatus = actor === "auto" ? "auto_applied" : "applied";
      updateProposalRow(deps.db, id, { status: nextStatus, error: null, decided_at: now });
      appendDiary(deps.db, {
        runId: row.run_id,
        proposalId: id,
        event: actor === "auto" ? "proposal-auto-applied" : "proposal-applied",
        level: "info",
        message: `Proposal #${id} (${row.kind}) ${nextStatus}`,
        data: { kind: row.kind, actor },
        createdAt: now,
      });
      rotateBackups(deps.db);
      const exportPath = await deps.getDreamsExportPath();
      if (exportPath) {
        const roots = await deps.getAcceptedRoots();
        await exportDreamsMd(deps.db, {
          dreamsExportPath: exportPath,
          acceptedRoots: roots,
          now,
        });
      }
      deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
      return { id, outcome: nextStatus };
    };

    const insertedBackupIds: number[] = [];
    const completedBackupIds: number[] = [];

    const recordBackupStep = (input: Parameters<typeof insertBackupStep>[1]): number => {
      const bid = insertBackupStep(deps.db, input);
      insertedBackupIds.push(bid);
      return bid;
    };

    const compensateAfterFailure = async (err: unknown): Promise<ApplyProposalResult> => {
      const msg = err instanceof Error ? err.message : String(err);
      for (const bid of insertedBackupIds) {
        if (!completedBackupIds.includes(bid)) {
          deps.db.prepare(`DELETE FROM dream_backups WHERE id = ?`).run(bid);
        }
      }
      if (completedBackupIds.length === 0 && isVersionOrNotFoundError(err)) {
        return markStale(msg);
      }
      if (completedBackupIds.length > 0) {
        const allForProp = listBackupsForProposal(deps.db, id).filter((b) =>
          completedBackupIds.includes(b.id),
        );
        const comp = await rollbackSteps(allForProp, deps, now, id, row.run_id, {
          allowBestEffort: true,
        });
        if (!comp.ok) {
          appendDiary(deps.db, {
            runId: row.run_id,
            proposalId: id,
            event: "undo-failed",
            level: "error",
            message: `Compensation rollback failed for proposal #${id}`,
            data: { unrecoveredSteps: comp.unrecoveredSteps },
            createdAt: now,
          });
        }
      }
      return markFailed(msg);
    };

    // Handle kb.patch separately (§9.2)
    if (row.kind === "kb.patch") {
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["kb.patch"]["parse"]>;
      const acceptedRoots = await deps.getAcceptedRoots();
      const dreamsExportPath = await deps.getDreamsExportPath();
      const guard = await checkKbPath({
        roots: acceptedRoots,
        rootPath: p.rootPath,
        relPath: p.relPath,
        mode: p.mode,
        dreamsExportPath,
      });
      if (!guard.ok) {
        return markFailed(`path-guard:${guard.reason}`);
      }

      if (p.mode === "edit") {
        let currentContent: string;
        try {
          const st = await lstat(guard.canonicalPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            return markFailed("path-guard:symlink");
          }
          currentContent = await readFile(guard.canonicalPath, "utf8");
        } catch {
          return markStale("file-missing");
        }

        const currentHash = sha256Hex(currentContent);
        if (currentHash !== p.beforeSha256) {
          return markStale("sha256-mismatch");
        }

        const backupId = recordBackupStep({
          proposalId: id,
          runId: row.run_id,
          step: 1,
          targetKind: "file",
          targetRef: guard.canonicalPath,
          op: "update",
          beforeContent: currentContent,
          beforeSha256: currentHash,
          createdAt: now,
        });

        try {
          await atomicWriteFile(guard.canonicalPath, p.content);
          const written = await readFile(guard.canonicalPath, "utf8");
          const actualHash = sha256Hex(written);
          if (actualHash !== p.afterSha256) {
            throw new Error("after-sha256-mismatch");
          }
          completeBackupStep(deps.db, backupId, { afterSha256: actualHash });
          completedBackupIds.push(backupId);
        } catch (err) {
          return compensateAfterFailure(err);
        }

        return finalizeSuccess();
      } else {
        // create
        const backupId = insertBackupStep(deps.db, {
          proposalId: id,
          runId: row.run_id,
          step: 1,
          targetKind: "file",
          targetRef: guard.canonicalPath,
          op: "create",
          beforeContent: null,
          beforeSha256: null,
          createdAt: now,
        });

        try {
          await mkdir(path.dirname(guard.canonicalPath), { recursive: true });
          await writeFile(guard.canonicalPath, p.content, { flag: "wx", encoding: "utf8" });
          completeBackupStep(deps.db, backupId, { afterSha256: p.afterSha256 });
          completedBackupIds.push(backupId);
        } catch (err) {
          const isExists =
            typeof err === "object" &&
            err !== null &&
            "code" in err &&
            (err as { code?: unknown }).code === "EEXIST";
          deps.db.prepare(`DELETE FROM dream_backups WHERE id = ?`).run(backupId);
          if (isExists) {
            return markStale("create-exists");
          }
          return markFailed(err instanceof Error ? err.message : String(err));
        }

        return finalizeSuccess();
      }
    }

    // Memory-backed proposals: fetch fresh listMemories first (§9.1 p.3)
    let freshMemories: MemoryRecord[];
    try {
      freshMemories = await deps.memoryClient.listMemories();
    } catch (err) {
      return markFailed(err instanceof Error ? err.message : String(err));
    }
    const byId = new Map(freshMemories.map((m) => [m.id, m]));

    if (row.kind === "memory.merge") {
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["memory.merge"]["parse"]>;
      const keep = byId.get(p.keepId);
      if (!keep || keep.version !== p.keepExpectedVersion) {
        return markStale("version-mismatch");
      }
      const mergeRecs: MemoryRecord[] = [];
      for (const mid of p.mergeIds) {
        const rec = byId.get(mid);
        if (!rec || rec.version !== p.mergeExpectedVersions[mid]) {
          return markStale("version-mismatch");
        }
        if (rec.pinned) {
          if (actor === "auto") {
            appendDiary(deps.db, {
              runId: row.run_id,
              proposalId: id,
              event: "auto-apply-skipped",
              level: "info",
              message: `Skipped auto-apply for proposal #${id}: record became pinned`,
              data: { reason: "pinned", memoryId: mid },
              createdAt: now,
            });
            return { id, outcome: "skipped", error: "pinned" };
          }
          return markFailed("pinned-protected");
        }
        mergeRecs.push(rec);
      }

      if (actor === "auto" && keep.pinned) {
        appendDiary(deps.db, {
          runId: row.run_id,
          proposalId: id,
          event: "auto-apply-skipped",
          level: "info",
          message: `Skipped auto-apply for proposal #${id}: keep record is pinned`,
          data: { reason: "pinned", memoryId: keep.id },
          createdAt: now,
        });
        return { id, outcome: "skipped", error: "pinned" };
      }

      try {
        const bKeep = recordBackupStep({
          proposalId: id,
          runId: row.run_id,
          step: 1,
          targetKind: "memory",
          targetRef: keep.id,
          op: "update",
          beforeJson: JSON.stringify(keep),
          createdAt: now,
        });
        const updatedKeep = await deps.memoryClient.updateMemory({
          id: keep.id,
          expectedVersion: keep.version,
          summary: p.summary,
          details: p.details,
          kind: p.kind,
          tags: p.tags,
          importance: p.importance,
          pinned: keep.pinned,
        });
        completeBackupStep(deps.db, bKeep, { afterJson: JSON.stringify(updatedKeep) });
        completedBackupIds.push(bKeep);

        let stepNum = 2;
        for (const rec of mergeRecs) {
          const bDel = recordBackupStep({
            proposalId: id,
            runId: row.run_id,
            step: stepNum++,
            targetKind: "memory",
            targetRef: rec.id,
            op: "delete",
            beforeJson: JSON.stringify(rec),
            createdAt: now,
          });
          await deps.memoryClient.deleteMemory(rec.id, rec.version);
          completeBackupStep(deps.db, bDel, { afterJson: null });
          completedBackupIds.push(bDel);
        }
      } catch (err) {
        return compensateAfterFailure(err);
      }

      return finalizeSuccess();
    }

    if (row.kind === "memory.update") {
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["memory.update"]["parse"]>;
      const mem = byId.get(p.memoryId);
      if (!mem || mem.version !== p.expectedVersion) {
        return markStale("version-mismatch");
      }
      if (actor === "auto" && mem.pinned) {
        appendDiary(deps.db, {
          runId: row.run_id,
          proposalId: id,
          event: "auto-apply-skipped",
          level: "info",
          message: `Skipped auto-apply for proposal #${id}: record became pinned`,
          data: { reason: "pinned", memoryId: mem.id },
          createdAt: now,
        });
        return { id, outcome: "skipped", error: "pinned" };
      }

      try {
        const backupId = recordBackupStep({
          proposalId: id,
          runId: row.run_id,
          step: 1,
          targetKind: "memory",
          targetRef: mem.id,
          op: "update",
          beforeJson: JSON.stringify(mem),
          createdAt: now,
        });
        const updated = await deps.memoryClient.updateMemory({
          id: mem.id,
          expectedVersion: mem.version,
          summary: p.summary ?? mem.summary,
          details: p.details ?? mem.details,
          kind: p.kind ?? mem.kind,
          tags: p.tags ?? mem.tags,
          importance: p.importance ?? mem.importance,
          pinned: mem.pinned,
        });
        completeBackupStep(deps.db, backupId, { afterJson: JSON.stringify(updated) });
        completedBackupIds.push(backupId);
      } catch (err) {
        return compensateAfterFailure(err);
      }

      return finalizeSuccess();
    }

    if (row.kind === "memory.prune") {
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["memory.prune"]["parse"]>;
      const mem = byId.get(p.memoryId);
      if (!mem || mem.version !== p.expectedVersion) {
        return markStale("version-mismatch");
      }
      if (mem.pinned) {
        if (actor === "auto") {
          appendDiary(deps.db, {
            runId: row.run_id,
            proposalId: id,
            event: "auto-apply-skipped",
            level: "info",
            message: `Skipped auto-apply for proposal #${id}: record became pinned`,
            data: { reason: "pinned", memoryId: mem.id },
            createdAt: now,
          });
          return { id, outcome: "skipped", error: "pinned" };
        }
        return markFailed("pinned-protected");
      }

      try {
        const backupId = recordBackupStep({
          proposalId: id,
          runId: row.run_id,
          step: 1,
          targetKind: "memory",
          targetRef: mem.id,
          op: "delete",
          beforeJson: JSON.stringify(mem),
          createdAt: now,
        });
        await deps.memoryClient.deleteMemory(mem.id, mem.version);
        completeBackupStep(deps.db, backupId, { afterJson: null });
        completedBackupIds.push(backupId);
      } catch (err) {
        return compensateAfterFailure(err);
      }

      return finalizeSuccess();
    }

    if (row.kind === "memory.promote") {
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["memory.promote"]["parse"]>;
      const targetProjectId = p.scope === "project" ? p.projectId ?? row.project_id : null;
      const taken = freshMemories.some(
        (m) => m.scope === p.scope && m.projectId === targetProjectId && m.name === p.name,
      );
      if (taken) {
        return markStale("name-taken");
      }

      const backupId = insertBackupStep(deps.db, {
        proposalId: id,
        runId: row.run_id,
        step: 1,
        targetKind: "memory",
        targetRef: p.name,
        op: "create",
        beforeJson: null,
        createdAt: now,
      });

      try {
        const created = await deps.memoryClient.createMemory({
          scope: p.scope,
          projectId: targetProjectId,
          name: p.name,
          summary: p.summary,
          details: p.details,
          kind: p.kind,
          tags: p.tags,
          importance: p.importance,
          reason: p.reason,
          pinned: false,
        });
        completeBackupStep(deps.db, backupId, {
          targetRef: created.id,
          afterJson: JSON.stringify(created),
        });
        completedBackupIds.push(backupId);
      } catch (err) {
        deps.db.prepare(`DELETE FROM dream_backups WHERE id = ?`).run(backupId);
        return markFailed(err instanceof Error ? err.message : String(err));
      }

      return finalizeSuccess();
    }

    if (row.kind === "pinned.conflict") {
      const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["pinned.conflict"]["parse"]>;
      const mem = byId.get(p.memoryId);
      if (!mem || mem.version !== p.expectedVersion) {
        return markStale("version-mismatch");
      }

      try {
        const backupId = recordBackupStep({
          proposalId: id,
          runId: row.run_id,
          step: 1,
          targetKind: "memory",
          targetRef: mem.id,
          op: "update",
          beforeJson: JSON.stringify(mem),
          createdAt: now,
        });
        const updated = await deps.memoryClient.updateMemory({
          id: mem.id,
          expectedVersion: mem.version,
          summary: p.suggested.summary ?? mem.summary,
          details: p.suggested.details ?? mem.details,
          kind: p.suggested.kind ?? mem.kind,
          tags: p.suggested.tags ?? mem.tags,
          importance: p.suggested.importance ?? mem.importance,
          pinned: true,
        });
        completeBackupStep(deps.db, backupId, { afterJson: JSON.stringify(updated) });
        completedBackupIds.push(backupId);
      } catch (err) {
        return compensateAfterFailure(err);
      }

      return finalizeSuccess();
    }

    // role_pack.checklist_hint (§8)
    const p = parsedPayload as ReturnType<(typeof proposalPayloadSchemas)["role_pack.checklist_hint"]["parse"]>;
    const memName = makeRolePackHintMemoryName(p.packId, id);
    const taken = freshMemories.some(
      (m) => m.scope === "project" && m.projectId === row.project_id && m.name === memName,
    );
    if (taken) {
      return markStale("name-taken");
    }

    const backupId = insertBackupStep(deps.db, {
      proposalId: id,
      runId: row.run_id,
      step: 1,
      targetKind: "memory",
      targetRef: memName,
      op: "create",
      beforeJson: null,
      createdAt: now,
    });

    try {
      const summary = row.semantic_title.slice(0, 400);
      const details = [
        `Role pack: ${p.packId} (scope: ${p.scope}, rev: ${p.activeRev})`,
        `Occurrences: ${p.occurrences}`,
        `Tasks: ${p.taskKeys.join(", ")}`,
        "",
        p.hint,
      ].join("\n");
      const created = await deps.memoryClient.createMemory({
        scope: "project",
        projectId: row.project_id,
        name: memName,
        summary,
        details,
        kind: "procedure",
        tags: ["role-pack"],
        importance: 70,
        reason: `BB Dreaming checklist hint for role pack ${p.packId}`,
        pinned: false,
      });
      completeBackupStep(deps.db, backupId, {
        targetRef: created.id,
        afterJson: JSON.stringify(created),
      });
      completedBackupIds.push(backupId);
    } catch (err) {
      deps.db.prepare(`DELETE FROM dream_backups WHERE id = ?`).run(backupId);
      return markFailed(err instanceof Error ? err.message : String(err));
    }

    return finalizeSuccess();
  });
}

/**
 * Rejects a pending proposal (§3.3).
 */
export async function rejectProposal(
  id: number,
  deps: Pick<ApplyDeps, "db" | "invalidateTags" | "nowFn">,
): Promise<RejectProposalResult> {
  const now = (deps.nowFn ?? Date.now)();
  return applyMutex.runExclusive(async () => {
    const row = getProposalRow(deps.db, id);
    if (!row || row.status !== "pending") {
      return { id, outcome: "not-pending", error: "not-pending" };
    }
    updateProposalRow(deps.db, id, { status: "rejected", decided_at: now });
    appendDiary(deps.db, {
      runId: row.run_id,
      proposalId: id,
      event: "proposal-rejected",
      level: "info",
      message: `Proposal #${id} (${row.kind}) rejected`,
      data: { kind: row.kind },
      createdAt: now,
    });
    deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
    return { id, outcome: "rejected" };
  });
}

/**
 * Undoes a single applied or auto_applied proposal (§9.3).
 */
export async function undoProposal(id: number, deps: ApplyDeps): Promise<UndoProposalResult> {
  const now = (deps.nowFn ?? Date.now)();
  return applyMutex.runExclusive(async () => {
    const row = getProposalRow(deps.db, id);
    if (!row || (row.status !== "applied" && row.status !== "auto_applied")) {
      return { id, outcome: "not-applied", error: "not-applied" };
    }

    const backups = listBackupsForProposal(deps.db, id);
    if (backups.length === 0) {
      return { id, outcome: "backup-expired", error: "backup-expired" };
    }

    // 2. Verify "After" state BEFORE any rollback mutation (§9.3 p.2)
    const hasMemorySteps = backups.some((b) => b.target_kind === "memory");
    let byId = new Map<string, MemoryRecord>();
    if (hasMemorySteps) {
      try {
        const fresh = await deps.memoryClient.listMemories();
        byId = new Map(fresh.map((m) => [m.id, m]));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendDiary(deps.db, {
          runId: row.run_id,
          proposalId: id,
          event: "undo-failed",
          level: "error",
          message: `Undo failed for proposal #${id}: ${msg}`,
          data: { error: msg },
          createdAt: now,
        });
        return { id, outcome: "failed", error: msg };
      }
    }

    for (const step of backups) {
      if (step.target_kind === "memory") {
        if (step.op === "update" || step.op === "create") {
          if (!step.after_json) {
            return { id, outcome: "undo-conflict", error: "undo-conflict" };
          }
          const after = memoryRecordSchema.parse(JSON.parse(step.after_json));
          const current = byId.get(after.id);
          if (!current || current.version !== after.version) {
            return { id, outcome: "undo-conflict", error: "undo-conflict" };
          }
        }
      } else {
        // file: re-verify Path Guard (§10) + sha256 (§9.3 p.2)
        const acceptedRoots = await deps.getAcceptedRoots();
        const dreamsExportPath = await deps.getDreamsExportPath();
        const parsed = proposalPayloadSchemas["kb.patch"].safeParse(JSON.parse(row.payload_json));
        if (!parsed.success) {
          return { id, outcome: "failed", error: "corrupt-row" };
        }
        const guard = await checkKbPath({
          roots: acceptedRoots,
          rootPath: parsed.data.rootPath,
          relPath: parsed.data.relPath,
          mode: "edit",
          dreamsExportPath,
        });
        if (!guard.ok) {
          return { id, outcome: "failed", error: `path-guard:${guard.reason}` };
        }

        try {
          const st = await lstat(step.target_ref);
          if (st.isSymbolicLink() || !st.isFile()) {
            return { id, outcome: "undo-conflict", error: "undo-conflict" };
          }
          const current = await readFile(step.target_ref, "utf8");
          if (sha256Hex(current) !== step.after_sha256) {
            return { id, outcome: "undo-conflict", error: "undo-conflict" };
          }
        } catch {
          return { id, outcome: "undo-conflict", error: "undo-conflict" };
        }
      }
    }

    // 3. Rollback steps in reverse order
    const rollback = await rollbackSteps(backups, deps, now, id, row.run_id, {
      allowBestEffort: false,
    });
    if (!rollback.ok) {
      const firstErr = rollback.unrecoveredSteps[0]?.error ?? "undo-failed";
      appendDiary(deps.db, {
        runId: row.run_id,
        proposalId: id,
        event: "undo-failed",
        level: "error",
        message: `Undo failed for proposal #${id}: ${firstErr}`,
        data: { unrecoveredSteps: rollback.unrecoveredSteps },
        createdAt: now,
      });
      deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
      return { id, outcome: "failed", error: firstErr };
    }

    // 4. Mark undone, log, export, invalidate
    updateProposalRow(deps.db, id, { status: "undone", undone_at: now });
    appendDiary(deps.db, {
      runId: row.run_id,
      proposalId: id,
      event: "proposal-undone",
      level: "info",
      message: `Proposal #${id} (${row.kind}) undone`,
      data: { kind: row.kind },
      createdAt: now,
    });

    const exportPath = await deps.getDreamsExportPath();
    if (exportPath) {
      const roots = await deps.getAcceptedRoots();
      await exportDreamsMd(deps.db, {
        dreamsExportPath: exportPath,
        acceptedRoots: roots,
        now,
      });
    }

    deps.invalidateTags?.(proposalInvalidationTags(id, row.run_id));
    return { id, outcome: "undone" };
  });
}

/**
 * Batch applies all pending proposals ascending by created_at; always skips pinned.conflict (§9.5).
 */
export async function applyAll(
  deps: ApplyDeps,
): Promise<{ results: Array<{ id: number; outcome: string; error?: string }> }> {
  const pending = listProposalRows(deps.db, { status: "pending", limit: 1000, orderAsc: true });
  const results: Array<{ id: number; outcome: string; error?: string }> = [];

  for (const row of pending) {
    if (row.kind === "pinned.conflict") {
      results.push({ id: row.id, outcome: "skipped:pinned" });
      continue;
    }
    const res = await applyProposal(row.id, { allowPinned: false, actor: "owner" }, deps);
    results.push({ id: res.id, outcome: res.outcome, ...(res.error ? { error: res.error } : {}) });
  }

  return { results };
}

/**
 * Determines whether a proposal card is eligible for automatic application under `mode` (§9.6).
 */
export function isAutoApplicable(
  card: Pick<DreamProposalRow, "kind" | "score" | "before_json" | "evidence_refs_json">,
  mode: ApplyMode,
  opts?: { digestThreads?: ReadonlyMap<string, ThreadDigestMeta>; synthThreadId?: string | null },
): boolean {
  if (mode === "manual") return false;
  if (card.kind === "pinned.conflict" || card.kind === "role_pack.checklist_hint") {
    return false;
  }
  if (card.kind === "kb.patch") {
    return mode === "full-auto";
  }

  if (card.kind === "memory.merge" || card.kind === "memory.update" || card.kind === "memory.prune") {
    try {
      const before = JSON.parse(card.before_json) as unknown;
      if (card.kind === "memory.merge") {
        const obj = before as { keep?: { pinned?: boolean }; merge?: Array<{ pinned?: boolean }> };
        if (!obj?.keep || obj.keep.pinned !== false) return false;
        if (!Array.isArray(obj.merge) || obj.merge.some((m) => m.pinned !== false)) return false;
        return true;
      }
      const rec = before as { pinned?: boolean };
      return rec?.pinned === false;
    } catch {
      return false;
    }
  }

  if (card.kind === "memory.promote") {
    if (card.score < AUTO_PROMOTE_MIN_SCORE) return false;
    try {
      const refsRaw = JSON.parse(card.evidence_refs_json) as unknown;
      const refs = evidenceRefSchema.array().parse(refsRaw);
      const threadIds = [...new Set(refs.filter((r) => r.type === "thread").map((r) => r.ref))];
      if (threadIds.length < 2) return false;

      if (opts?.digestThreads) {
        const valid = threadIds.filter(
          (tid) => tid !== opts.synthThreadId && opts.digestThreads!.has(tid),
        );
        if (valid.length < 2) return false;
        for (let i = 0; i < valid.length; i++) {
          const a = opts.digestThreads.get(valid[i])!;
          for (let j = i + 1; j < valid.length; j++) {
            const b = opts.digestThreads.get(valid[j])!;
            if (a.parentThreadId !== b.id && b.parentThreadId !== a.id) {
              return true;
            }
          }
        }
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Automatically applies eligible proposals at the end of a full run (§9.6).
 * Uses `dream_runs.apply_mode`, NOT the live settings value.
 */
export async function autoApplyRun(
  runId: number,
  deps: ApplyDeps,
  opts?: { digestThreads?: ReadonlyMap<string, ThreadDigestMeta>; synthThreadId?: string | null },
): Promise<{ autoAppliedCount: number; results: ApplyProposalResult[] }> {
  const run = getRunRow(deps.db, runId);
  if (!run) {
    return { autoAppliedCount: 0, results: [] };
  }
  const mode = run.apply_mode;
  const now = (deps.nowFn ?? Date.now)();
  if (mode === "manual") {
    return { autoAppliedCount: 0, results: [] };
  }

  const proposals = listRunProposalsOrdered(deps.db, runId).filter((p) => p.status === "pending");
  const results: ApplyProposalResult[] = [];
  let autoAppliedCount = 0;

  for (const row of proposals) {
    if (!isAutoApplicable(row, mode, opts)) {
      continue;
    }

    if (hasPreviouslyRevertedFingerprint(deps.db, row.fingerprint, row.id)) {
      appendDiary(deps.db, {
        runId,
        proposalId: row.id,
        event: "auto-apply-skipped",
        level: "info",
        message: `Skipped auto-apply for proposal #${row.id}: previously rejected or undone`,
        data: { reason: "previously-reverted", fingerprint: row.fingerprint },
        createdAt: now,
      });
      results.push({ id: row.id, outcome: "skipped", error: "previously-reverted" });
      continue;
    }

    const res = await applyProposal(row.id, { allowPinned: false, actor: "auto" }, deps);
    results.push(res);
    if (res.outcome === "auto_applied") {
      autoAppliedCount++;
    }
  }

  updateRun(deps.db, runId, { auto_applied_count: autoAppliedCount });
  return { autoAppliedCount, results };
}

/**
 * Undoes all applied and auto_applied proposals of a run in reverse decision order (§9.7).
 */
export async function undoRun(runId: number, deps: ApplyDeps): Promise<UndoRunResult> {
  const now = (deps.nowFn ?? Date.now)();
  const targets = listAppliedRunProposalsForUndo(deps.db, runId);
  if (targets.length === 0) {
    return { runId, outcome: "nothing-to-undo", results: [] };
  }

  const results: UndoProposalResult[] = [];
  for (const row of targets) {
    const res = await undoProposal(row.id, deps);
    results.push(res);
  }

  const allUndone = results.every((r) => r.outcome === "undone");
  const outcome: "undone" | "partial" = allUndone ? "undone" : "partial";

  appendDiary(deps.db, {
    runId,
    event: allUndone ? "run-undone" : "run-undo-partial",
    level: allUndone ? "info" : "warn",
    message: allUndone
      ? `Undid all ${results.length} proposals of run #${runId}`
      : `Partially undid run #${runId}`,
    data: { runId, results },
    createdAt: now,
  });

  deps.invalidateTags?.([
    "dreaming:proposals",
    `dreaming:run:${runId}`,
    "dreaming:runs",
    "dreaming:diary",
    "dreaming:backups",
  ]);

  return { runId, outcome, results };
}

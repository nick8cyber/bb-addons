import type { ExperimentalBadge, PluginRpcResult } from "@get-bb/plugin-sdk/app";
import type { dreamingRpc } from "../rpc.js";
import type { DreamTheme, EvidenceRef } from "../schemas.js";

export type DreamingContract = typeof dreamingRpc;
export type StatusData = PluginRpcResult<DreamingContract["getStatus"]>;
export type GateSnapshotData = PluginRpcResult<DreamingContract["getGates"]>;
export type RunSummary = PluginRpcResult<DreamingContract["listRuns"]>["runs"][number];
export type RunDetailData = PluginRpcResult<DreamingContract["getRun"]>;
export type ProposalSummary = RunDetailData["proposals"][number];
export type ProposalDetail = NonNullable<PluginRpcResult<DreamingContract["getProposal"]>["proposal"]>;
export type PendingCountData = PluginRpcResult<DreamingContract["pendingCount"]>;
export type ApplyAllResult = PluginRpcResult<DreamingContract["applyAll"]>;
export type UndoResult = PluginRpcResult<DreamingContract["undo"]>;
export type DiaryEntry = PluginRpcResult<DreamingContract["listDiary"]>["entries"][number];
export type BackupSummary = PluginRpcResult<DreamingContract["listBackups"]>["backups"][number];
export type ProposalStatus = ProposalSummary["status"];

export interface ProjectInfo {
  id: string;
  name: string;
  defaultSourcePath?: string | null;
  defaultHostId?: string | null;
}

export const UNTHEMED_GROUP_ID = "__unthemed__";

export const PROPOSAL_STATUS_LABEL: Record<ProposalStatus, string> = {
  pending: "ждёт решения",
  auto_applied: "применено автоматически",
  applied: "применено",
  rejected: "отклонено",
  undone: "отменено",
  stale: "устарело",
  failed: "ошибка",
};

export const PROPOSAL_STATUS_STYLE: Record<ProposalStatus, string> = {
  pending: "border-warning/40 bg-warning/10 text-warning-text",
  auto_applied: "border-success/40 bg-success/10 text-success-foreground",
  applied: "border-success/40 bg-success/10 text-success-foreground",
  rejected: "border-border bg-surface-recessed text-muted-foreground",
  undone: "border-border bg-surface-recessed text-muted-foreground",
  stale: "border-warning/30 bg-surface-recessed text-muted-foreground",
  failed: "border-surface-destructive-border bg-surface-destructive text-destructive-text",
};

export const RUN_STATUS_LABEL: Record<RunSummary["status"], string> = {
  running: "выполняется",
  succeeded: "завершён",
  skipped: "пропущен",
  failed: "ошибка",
};

export const APPLY_MODE_LABEL: Record<RunSummary["applyMode"], string> = {
  "smart-auto": "Умный автопилот",
  "full-auto": "Полный автопилот",
  manual: "Ручной",
};

export const SIGNAL_ORDER = [
  "relevance",
  "frequency",
  "diversity",
  "recency",
  "consolidation",
  "richness",
] as const;

export const SIGNAL_LABELS: Record<(typeof SIGNAL_ORDER)[number], string> = {
  relevance: "Релевантность",
  frequency: "Частота",
  diversity: "Разнообразие",
  recency: "Свежесть",
  consolidation: "Консолидация",
  richness: "Полнота",
};

export const FAILURE_REASON_LABEL: Record<string, string> = {
  "undo-conflict": "Конфликт отката: цель была изменена после применения (undo-conflict)",
  "backup-expired": "Бэкап ушёл в ротацию: откат невозможен (backup-expired)",
  "not-applied": "Карточка не находится в применённом состоянии (not-applied)",
  "not-pending": "Карточка уже обработана (not-pending)",
  "pinned-confirmation-required": "Требуется отдельное подтверждение для закреплённой записи",
  "nothing-to-apply": "Нет предложенных изменений для применения — карточку можно только отклонить",
  locked: "Другой прогон уже выполняется (locked)",
};

export function formatFailureMessage(codeOrMsg: string): string {
  return FAILURE_REASON_LABEL[codeOrMsg] ?? codeOrMsg;
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

/**
 * Computes navigation badge strictly from `pending` count (§14.1 p.1):
 * `auto_applied` and other statuses never light up the badge.
 */
export function buildBadgeFromPendingCount(
  data: PendingCountData | undefined,
): ExperimentalBadge | null {
  if (!data || data.pending <= 0) return null;
  return {
    count: data.pending,
    tone: data.pinnedConflicts > 0 ? "warning" : "neutral",
    label: `${data.pending} предложений Dreaming`,
  };
}

export interface ThemeGroup {
  themeId: string;
  title: string;
  meaningSummary: string | null;
  sourceThreadIds: string[];
  sourceDocPaths: string[];
  proposals: ProposalSummary[];
  confirmedUnchanged: boolean;
  isUnthemed: boolean;
}

/**
 * Groups run proposals by `themes_json` (§14.1 p.2):
 * - Preserves theme order; themes without any proposals are marked
 *   `confirmedUnchanged: true` ("подтверждено без изменений").
 * - Proposals whose `themeId` is absent from `themes` go to "Без темы".
 */
export function groupProposalsByTheme(
  themes: readonly DreamTheme[],
  proposals: readonly ProposalSummary[],
  options?: { pendingOnly?: boolean },
): ThemeGroup[] {
  const pendingOnly = options?.pendingOnly === true;
  const themeIds = new Set(themes.map((t) => t.themeId));
  const byTheme = new Map<string, ProposalSummary[]>();
  const unthemed: ProposalSummary[] = [];

  for (const t of themes) {
    byTheme.set(t.themeId, []);
  }

  for (const p of proposals) {
    if (pendingOnly && p.status !== "pending") continue;
    if (themeIds.has(p.themeId)) {
      byTheme.get(p.themeId)!.push(p);
    } else {
      unthemed.push(p);
    }
  }

  const groups: ThemeGroup[] = [];
  for (const t of themes) {
    const items = byTheme.get(t.themeId) ?? [];
    if (pendingOnly && items.length === 0) continue;
    groups.push({
      themeId: t.themeId,
      title: t.title,
      meaningSummary: t.meaningSummary,
      sourceThreadIds: [...t.sourceThreadIds],
      sourceDocPaths: [...t.sourceDocPaths],
      proposals: items,
      confirmedUnchanged: !pendingOnly && items.length === 0,
      isUnthemed: false,
    });
  }

  if (unthemed.length > 0) {
    groups.push({
      themeId: UNTHEMED_GROUP_ID,
      title: "Без темы",
      meaningSummary: null,
      sourceThreadIds: [],
      sourceDocPaths: [],
      proposals: unthemed,
      confirmedUnchanged: false,
      isUnthemed: true,
    });
  }

  return groups;
}

export function countProposalsByStatus(
  proposals: readonly ProposalSummary[],
): Record<ProposalStatus, number> {
  const counts: Record<ProposalStatus, number> = {
    pending: 0,
    auto_applied: 0,
    applied: 0,
    rejected: 0,
    undone: 0,
    stale: 0,
    failed: 0,
  };
  for (const p of proposals) {
    counts[p.status] = (counts[p.status] ?? 0) + 1;
  }
  return counts;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Resolves the `path` prop for `experimental_Diff` (§14.1 p.2):
 * `relPath` for `kb.patch`, or `memory/<name>.md` for memory proposals.
 */
export function resolveProposalDiffPath(detail: ProposalDetail): string {
  const payload = parseJsonObjectSafe(detail.payloadJson);
  if (detail.kind === "kb.patch" && typeof payload.relPath === "string" && payload.relPath.length > 0) {
    return payload.relPath;
  }
  if (typeof payload.name === "string" && payload.name.length > 0) {
    return `memory/${payload.name}.md`;
  }
  const before = parseJsonObjectSafe(detail.beforeJson);
  if (typeof before.name === "string" && before.name.length > 0) {
    return `memory/${before.name}.md`;
  }
  const keep = before.keep;
  if (keep && typeof keep === "object" && !Array.isArray(keep)) {
    const keepName = (keep as Record<string, unknown>).name;
    if (typeof keepName === "string" && keepName.length > 0) {
      return `memory/${keepName}.md`;
    }
  }
  const after = parseJsonObjectSafe(detail.afterJson);
  if (typeof after.name === "string" && after.name.length > 0) {
    return `memory/${after.name}.md`;
  }
  return `memory/proposal-${detail.id}.md`;
}

export interface PinnedConflictInfo {
  conflictType: string;
  contractRef: string | null;
  hasSuggested: boolean;
}

export function extractPinnedConflictInfo(detail: ProposalDetail | null): PinnedConflictInfo {
  if (!detail) {
    return { conflictType: "update-requested", contractRef: null, hasSuggested: false };
  }
  const payload = parseJsonObjectSafe(detail.payloadJson);
  const conflictType =
    typeof payload.conflictType === "string" ? payload.conflictType : "update-requested";
  const contractRef =
    typeof payload.contractRef === "string" && payload.contractRef.length > 0
      ? payload.contractRef
      : null;
  const suggested = payload.suggested;
  const hasSuggested =
    Boolean(suggested) &&
    typeof suggested === "object" &&
    !Array.isArray(suggested) &&
    Object.values(suggested as Record<string, unknown>).some((v) => v !== undefined);

  return { conflictType, contractRef, hasSuggested };
}

export function isUndoRunResult(res: UndoResult): res is Extract<UndoResult, { runId: number }> {
  return "runId" in res && Array.isArray(res.results);
}

export function formatDocSourceLabel(docRef: string): { kind: "kb" | "contract" | "other"; display: string; path: string } {
  if (docRef.startsWith("kb:")) {
    const absPath = docRef.slice("kb:".length);
    return { kind: "kb", display: `KB: ${absPath}`, path: absPath };
  }
  if (docRef.startsWith("contract:")) {
    const relPath = docRef.slice("contract:".length);
    return { kind: "contract", display: `Контракт: ${relPath}`, path: relPath };
  }
  return { kind: "other", display: docRef, path: docRef };
}

export function formatEvidenceLabel(ref: EvidenceRef): string {
  if (ref.type === "thread") return `Тред ${ref.ref}`;
  if (ref.type === "memory") return `Память ${ref.ref}`;
  if (ref.type === "signal") return `Сигнал ${ref.ref}`;
  return formatDocSourceLabel(ref.ref).display;
}

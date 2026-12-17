import { useCallback, useMemo, useState } from "react";
import {
  experimental_copyToClipboard,
  experimental_Diff,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useRpcRefresh,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { dreamingRpc } from "../rpc.js";
import {
  APPLY_MODE_LABEL,
  countProposalsByStatus,
  extractPinnedConflictInfo,
  formatDocSourceLabel,
  formatEvidenceLabel,
  formatFailureMessage,
  formatTimestamp,
  groupProposalsByTheme,
  isUndoRunResult,
  PROPOSAL_STATUS_LABEL,
  PROPOSAL_STATUS_STYLE,
  resolveProposalDiffPath,
  RUN_STATUS_LABEL,
  SIGNAL_LABELS,
  SIGNAL_ORDER,
  type ApplyAllResult,
  type ProjectInfo,
  type ProposalSummary,
  type RunSummary,
} from "./helpers.js";

const DiffView = experimental_Diff;

function openDocSource(
  docRef: string,
  project: ProjectInfo | undefined,
  navigate: ReturnType<typeof useBbNavigate>,
): void {
  const parsed = formatDocSourceLabel(docRef);
  if (parsed.kind === "kb") {
    if (project?.defaultHostId) {
      const ok = navigate.experimental_openFilePreview({
        target: { kind: "host", hostId: project.defaultHostId, path: parsed.path },
        location: null,
      });
      if (ok) return;
    }
    void experimental_copyToClipboard({ text: parsed.path });
    return;
  }
  if (parsed.kind === "contract") {
    if (project?.defaultHostId && project.defaultSourcePath) {
      const fullPath = `${project.defaultSourcePath.replace(/\/+$/, "")}/${parsed.path}`;
      const ok = navigate.experimental_openFilePreview({
        target: { kind: "host", hostId: project.defaultHostId, path: fullPath },
        location: null,
      });
      if (ok) return;
    }
    void experimental_copyToClipboard({ text: parsed.path });
    return;
  }
  void experimental_copyToClipboard({ text: parsed.path });
}

/**
 * Dedicated confirmation dialog for `pinned.conflict` proposals (§14.1 p.2):
 * displays the pinned record text, conflict type, rationale, and calls
 * `applyProposal({ id, allowPinned: true })` only after explicit confirmation.
 */
export function PinnedConflictDialog({
  proposal,
  onClose,
  onConfirmed,
  isPending,
}: {
  proposal: ProposalSummary;
  onClose: () => void;
  onConfirmed: (id: number) => Promise<void>;
  isPending: boolean;
}) {
  const detailQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "getProposal",
    input: { id: proposal.id },
  });

  const detail = detailQuery.data?.proposal ?? null;
  const info = extractPinnedConflictInfo(detail);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Подтверждение правки закреплённой записи (Pinned conflict)"
      data-testid={`pinned-conflict-dialog-${proposal.id}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 overflow-y-auto rounded-lg border border-warning/50 bg-card p-5 text-xs shadow-lg">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Pinned conflict — правка закреплённой записи
            </h3>
            <p className="mt-1 text-muted-foreground">
              Карточка #{proposal.id}: {proposal.semanticTitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            data-testid="pinned-dialog-close"
            className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover"
          >
            Закрыть
          </button>
        </div>

        <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-warning-text">
          <div>
            <strong>Тип конфликта:</strong> {info.conflictType}
            {info.contractRef ? ` · Контракт: ${info.contractRef}` : ""}
          </div>
          <div className="mt-1">
            <strong>Обоснование:</strong> {proposal.rationale}
          </div>
        </div>

        {detailQuery.isLoading ? (
          <div className="text-muted-foreground">Загрузка текста закреплённой записи…</div>
        ) : detail ? (
          <div className="flex flex-col gap-2">
            <div>
              <div className="mb-1 font-medium text-foreground">Текущая закреплённая запись:</div>
              <pre
                className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-surface-recessed p-2.5 font-mono text-[11px] text-foreground"
                data-testid="pinned-dialog-before-text"
              >
                {detail.beforeText}
              </pre>
            </div>
            {info.hasSuggested ? (
              <div>
                <div className="mb-1 font-medium text-foreground">Предлагаемая формулировка:</div>
                <pre
                  className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-surface-recessed p-2.5 font-mono text-[11px] text-foreground"
                  data-testid="pinned-dialog-after-text"
                >
                  {detail.afterText}
                </pre>
              </div>
            ) : (
              <div className="rounded border border-border bg-surface-recessed p-2.5 text-muted-foreground">
                Автоматическое исправление не предложено (nothing-to-apply). Закреплённую запись
                нужно отредактировать вручную или отклонить карточку.
              </div>
            )}
          </div>
        ) : null}

        <div className="mt-2 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            data-testid="pinned-dialog-cancel"
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground hover:bg-state-hover"
          >
            Отмена
          </button>
          <button
            type="button"
            disabled={isPending || !detail || !info.hasSuggested}
            onClick={() => void onConfirmed(proposal.id)}
            data-testid={`pinned-dialog-confirm-${proposal.id}`}
            className="rounded-md border border-warning/60 bg-warning/20 px-3 py-1.5 text-xs font-semibold text-warning-text hover:bg-warning/30 disabled:opacity-50"
          >
            Подтвердить правку закреплённой записи
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Confirmation dialog for rolling back an entire dreaming run (§14.1 p.2, §9.7).
 */
export function UndoRunConfirmDialog({
  runId,
  undoableCount,
  isPending,
  onCancel,
  onConfirm,
}: {
  runId: number;
  undoableCount: number;
  isPending: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Подтверждение отката сна #${runId}`}
      data-testid={`undo-run-dialog-${runId}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-border bg-card p-5 text-xs shadow-lg">
        <h3 className="text-sm font-semibold text-foreground">Откатить весь сон #{runId}?</h3>
        <p className="text-muted-foreground">
          Будет отменено {undoableCount} применённых/автоприменённых правок в обратном порядке.
          Карточки, ждущие решения (pending), затронуты не будут.
        </p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            data-testid="undo-run-cancel"
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground hover:bg-state-hover"
          >
            Отмена
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => void onConfirm()}
            data-testid={`undo-run-confirm-${runId}`}
            className="rounded-md border border-surface-destructive-border bg-surface-destructive px-3 py-1.5 text-xs font-semibold text-destructive-text hover:opacity-90 disabled:opacity-50"
          >
            Откатить весь сон
          </button>
        </div>
      </div>
    </div>
  );
}

function ProposalDiffSection({ proposalId }: { proposalId: number }) {
  const detailQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "getProposal",
    input: { id: proposalId },
  });

  if (detailQuery.isLoading) {
    return (
      <div className="rounded border border-border bg-surface-recessed p-3 text-xs text-muted-foreground">
        Загрузка диффа…
      </div>
    );
  }
  if (detailQuery.error) {
    return (
      <div className="rounded border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text">
        Ошибка загрузки карточки: {detailQuery.error.message}
      </div>
    );
  }
  const detail = detailQuery.data?.proposal;
  if (!detail) {
    return (
      <div className="rounded border border-border bg-surface-recessed p-3 text-xs text-muted-foreground">
        Карточка не найдена.
      </div>
    );
  }

  const diffPath = resolveProposalDiffPath(detail);

  return (
    <div className="flex flex-col gap-2" data-testid={`proposal-diff-${proposalId}`}>
      <div className="text-[11px] font-mono text-muted-foreground">{diffPath}</div>
      <DiffView patch={detail.unifiedPatch} path={diffPath} view="unified" />
    </div>
  );
}

function ProposalCard({
  proposal,
  project,
  defaultExpanded = false,
  onOpenPinnedDialog,
}: {
  proposal: ProposalSummary;
  project: ProjectInfo | undefined;
  defaultExpanded?: boolean;
  onOpenPinnedDialog: (proposal: ProposalSummary) => void;
}) {
  const navigate = useBbNavigate();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [cardError, setCardError] = useState<string | null>(null);
  const [cardNotice, setCardNotice] = useState<string | null>(null);

  const applyMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "applyProposal",
  });
  const rejectMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "rejectProposal",
  });
  const undoMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "undo",
  });

  const busy = applyMutation.isPending || rejectMutation.isPending || undoMutation.isPending;

  const handleApply = async () => {
    setCardError(null);
    setCardNotice(null);
    if (proposal.kind === "pinned.conflict") {
      onOpenPinnedDialog(proposal);
      return;
    }
    try {
      const res = await applyMutation.mutate({ id: proposal.id });
      if (res.error || (res.outcome !== "applied" && res.outcome !== "auto_applied")) {
        setCardError(formatFailureMessage(res.error ?? res.outcome));
      } else {
        setCardNotice("Применено");
      }
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReject = async () => {
    setCardError(null);
    setCardNotice(null);
    try {
      const res = await rejectMutation.mutate({ id: proposal.id });
      if (res.error || res.outcome !== "rejected") {
        setCardError(formatFailureMessage(res.error ?? res.outcome));
      } else {
        setCardNotice("Отклонено");
      }
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUndo = async () => {
    setCardError(null);
    setCardNotice(null);
    try {
      const res = await undoMutation.mutate({ proposalId: proposal.id });
      if (!isUndoRunResult(res)) {
        if (res.outcome !== "undone") {
          setCardError(formatFailureMessage(res.error ?? res.outcome));
        } else {
          setCardNotice("Откат выполнен");
        }
      }
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    }
  };

  const canUndo = proposal.status === "auto_applied" || proposal.status === "applied";
  const isPending = proposal.status === "pending";

  return (
    <article
      className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5 text-xs"
      data-testid={`proposal-card-${proposal.id}`}
      data-status={proposal.status}
      data-kind={proposal.kind}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-foreground">{proposal.semanticTitle}</h4>
            <span
              className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${PROPOSAL_STATUS_STYLE[proposal.status]}`}
              data-testid={`proposal-status-${proposal.id}`}
            >
              {PROPOSAL_STATUS_LABEL[proposal.status]}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className="font-mono">{proposal.kind}</span>
            <span>·</span>
            <span>#{proposal.id}</span>
            <span>·</span>
            <span className="font-semibold text-foreground" data-testid={`proposal-score-${proposal.id}`}>
              Оценка: {proposal.score}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            data-testid={`btn-toggle-diff-${proposal.id}`}
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:bg-state-hover"
          >
            {expanded ? "Скрыть дифф" : "Показать дифф"}
          </button>

          {isPending ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleApply()}
                data-testid={`btn-apply-${proposal.id}`}
                className="rounded-md border border-border bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {proposal.kind === "pinned.conflict" ? "Применить (Pinned)…" : "Применить"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReject()}
                data-testid={`btn-reject-${proposal.id}`}
                className="rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:bg-state-hover disabled:opacity-50"
              >
                Отклонить
              </button>
            </>
          ) : null}

          {canUndo ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleUndo()}
              data-testid={`btn-undo-${proposal.id}`}
              className="rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning-text hover:bg-warning/20 disabled:opacity-50"
            >
              Undo
            </button>
          ) : null}
        </div>
      </div>

      {/* Six signals (§7.6 p.6, §14.1 p.2) */}
      <div
        className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground"
        data-testid={`proposal-signals-${proposal.id}`}
      >
        {SIGNAL_ORDER.map((sig) => (
          <span
            key={sig}
            className="rounded border border-border bg-surface-recessed px-1.5 py-0.5 tabular-nums"
          >
            {SIGNAL_LABELS[sig]}: {proposal.signals[sig] ?? 0}
          </span>
        ))}
      </div>

      {/* Rationale */}
      <p className="text-xs leading-relaxed text-foreground" data-testid={`proposal-rationale-${proposal.id}`}>
        {proposal.rationale}
      </p>

      {/* Evidence refs with quotes */}
      {proposal.evidenceRefs.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid={`proposal-evidence-${proposal.id}`}>
          <span className="text-[11px] font-medium text-muted-foreground">Источники:</span>
          <ul className="flex flex-col gap-1">
            {proposal.evidenceRefs.map((ref, idx) => (
              <li key={`${ref.type}-${ref.ref}-${idx}`} className="flex flex-wrap items-baseline gap-1.5">
                {ref.type === "thread" ? (
                  <button
                    type="button"
                    onClick={() => navigate.toThread(ref.ref)}
                    data-testid={`evidence-thread-${proposal.id}-${ref.ref}`}
                    className="font-mono text-[11px] text-primary underline-offset-2 hover:underline"
                  >
                    {formatEvidenceLabel(ref)}
                  </button>
                ) : ref.type === "file" ? (
                  <button
                    type="button"
                    onClick={() => openDocSource(ref.ref, project, navigate)}
                    data-testid={`evidence-file-${proposal.id}-${idx}`}
                    className="font-mono text-[11px] text-primary underline-offset-2 hover:underline"
                  >
                    {formatEvidenceLabel(ref)}
                  </button>
                ) : (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {formatEvidenceLabel(ref)}
                  </span>
                )}
                {ref.quote ? (
                  <span className="text-[11px] italic text-muted-foreground">«{ref.quote}»</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {proposal.error ? (
        <div
          className="rounded border border-surface-destructive-border bg-surface-destructive px-2.5 py-1.5 text-[11px] text-destructive-text"
          data-testid={`proposal-stored-error-${proposal.id}`}
        >
          {formatFailureMessage(proposal.error)}
        </div>
      ) : null}

      {cardError ? (
        <div
          className="rounded border border-surface-destructive-border bg-surface-destructive px-2.5 py-1.5 text-[11px] text-destructive-text"
          data-testid={`proposal-action-error-${proposal.id}`}
        >
          {cardError}
        </div>
      ) : null}

      {cardNotice ? (
        <div
          className="text-[11px] text-success-foreground"
          data-testid={`proposal-action-notice-${proposal.id}`}
        >
          {cardNotice}
        </div>
      ) : null}

      {expanded ? <ProposalDiffSection proposalId={proposal.id} /> : null}
    </article>
  );
}

function RunInspectorBody({
  runSummary,
  project,
  pendingOnly,
  initialExpandedProposalIds,
  initialConfirmUndoRun,
  initialPinnedProposalId,
}: {
  runSummary: RunSummary;
  project: ProjectInfo | undefined;
  pendingOnly: boolean;
  initialExpandedProposalIds?: ReadonlySet<number>;
  initialConfirmUndoRun?: boolean;
  initialPinnedProposalId?: number | null;
}) {
  const navigate = useBbNavigate();
  const runQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "getRun",
    input: { runId: runSummary.id },
  });

  const undoRunMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "undo",
  });

  const applyPinnedMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "applyProposal",
  });

  const [confirmUndoRun, setConfirmUndoRun] = useState(Boolean(initialConfirmUndoRun));
  const [undoRunSummary, setUndoRunSummary] = useState<{
    outcome: string;
    results: Array<{ id: number; outcome: string; error?: string }>;
  } | null>(null);
  const [undoRunError, setUndoRunError] = useState<string | null>(null);

  const proposals = runQuery.data?.proposals ?? [];
  const run = runQuery.data?.run ?? runSummary;

  const [pinnedModalProposalId, setPinnedModalProposalId] = useState<number | null>(
    initialPinnedProposalId ?? null,
  );
  const [pinnedError, setPinnedError] = useState<string | null>(null);

  const pinnedModalProposal = useMemo(
    () =>
      pinnedModalProposalId !== null
        ? proposals.find((p) => p.id === pinnedModalProposalId) ?? null
        : null,
    [pinnedModalProposalId, proposals],
  );

  const statusCounts = useMemo(() => countProposalsByStatus(proposals), [proposals]);
  const undoableCount = statusCounts.applied + statusCounts.auto_applied;
  const otherStatusCount =
    statusCounts.rejected + statusCounts.undone + statusCounts.stale + statusCounts.failed;

  const themeGroups = useMemo(
    () => groupProposalsByTheme(run.themes, proposals, { pendingOnly }),
    [run.themes, proposals, pendingOnly],
  );

  const handleConfirmUndoRun = async () => {
    setUndoRunError(null);
    setUndoRunSummary(null);
    try {
      const res = await undoRunMutation.mutate({ runId: run.id });
      if (isUndoRunResult(res)) {
        setUndoRunSummary({ outcome: res.outcome, results: res.results });
      }
      setConfirmUndoRun(false);
    } catch (err) {
      setUndoRunError(err instanceof Error ? err.message : String(err));
      setConfirmUndoRun(false);
    }
  };

  const handleConfirmPinned = async (proposalId: number) => {
    setPinnedError(null);
    try {
      const res = await applyPinnedMutation.mutate({ id: proposalId, allowPinned: true });
      if (res.error || (res.outcome !== "applied" && res.outcome !== "auto_applied")) {
        setPinnedError(formatFailureMessage(res.error ?? res.outcome));
      } else {
        setPinnedModalProposalId(null);
      }
    } catch (err) {
      setPinnedError(err instanceof Error ? err.message : String(err));
    }
  };

  if (runQuery.isLoading && !runQuery.data) {
    return <div className="p-4 text-xs text-muted-foreground">Загрузка прогона #{runSummary.id}…</div>;
  }

  if (runQuery.error) {
    return (
      <div className="p-4 text-xs text-destructive-text">
        Ошибка загрузки прогона: {runQuery.error.message}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 border-t border-border p-4" data-testid={`run-body-${run.id}`}>
      {/* Run summary bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-surface-recessed p-3 text-xs">
        <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
          <span>
            Режим: <strong className="text-foreground">{APPLY_MODE_LABEL[run.applyMode]}</strong> ({run.applyMode})
          </span>
          <span>
            Сигналов: <strong className="text-foreground">{run.signalCount}</strong>
          </span>
          <span data-testid={`run-counts-${run.id}`}>
            Ждут: <strong className="text-foreground">{statusCounts.pending}</strong> · Авто:{" "}
            <strong className="text-foreground">{statusCounts.auto_applied}</strong> · Применено:{" "}
            <strong className="text-foreground">{statusCounts.applied}</strong> · Прочие:{" "}
            <strong className="text-foreground">{otherStatusCount}</strong> · Отброшено:{" "}
            <strong className="text-foreground">{run.droppedCount}</strong>
          </span>
        </div>

        {undoableCount > 0 ? (
          <button
            type="button"
            disabled={undoRunMutation.isPending}
            onClick={() => setConfirmUndoRun(true)}
            data-testid={`btn-undo-run-${run.id}`}
            className="rounded-md border border-surface-destructive-border bg-surface-destructive px-3 py-1.5 text-xs font-medium text-destructive-text hover:opacity-90 disabled:opacity-50"
          >
            Откатить весь сон ({undoableCount})
          </button>
        ) : null}
      </div>

      {undoRunError ? (
        <div
          className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text"
          data-testid={`undo-run-error-${run.id}`}
        >
          Ошибка отката сна: {undoRunError}
        </div>
      ) : null}

      {undoRunSummary ? (
        <div
          className="rounded-md border border-border bg-surface-recessed p-3 text-xs"
          data-testid={`undo-run-summary-${run.id}`}
        >
          <div className="font-semibold text-foreground">
            Итог отката сна #{run.id}: {undoRunSummary.outcome}
          </div>
          <ul className="mt-1 list-disc pl-4 text-muted-foreground">
            {undoRunSummary.results.map((r) => (
              <li key={r.id}>
                Карточка #{r.id}: {r.outcome}
                {r.error ? ` (${formatFailureMessage(r.error)})` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {pinnedError ? (
        <div
          className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text"
          data-testid="pinned-apply-error"
        >
          {pinnedError}
        </div>
      ) : null}

      {/* Themes & grouped cards */}
      {themeGroups.length === 0 ? (
        <div className="rounded-md border border-border bg-card p-4 text-xs text-muted-foreground">
          {pendingOnly
            ? "В этом прогоне нет карточек, ждущих решения."
            : "В этом прогоне тем и карточек нет."}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {themeGroups.map((group) => (
            <section
              key={group.themeId}
              className="flex flex-col gap-3 rounded-lg border border-border bg-surface-recessed/40 p-3.5"
              data-testid={`theme-group-${run.id}-${group.themeId}`}
            >
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{group.title}</h3>
                  {group.confirmedUnchanged ? (
                    <span
                      className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground"
                      data-testid={`theme-confirmed-unchanged-${group.themeId}`}
                    >
                      подтверждено без изменений
                    </span>
                  ) : null}
                </div>

                {group.meaningSummary ? (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {group.meaningSummary}
                  </p>
                ) : null}

                {group.sourceThreadIds.length > 0 || group.sourceDocPaths.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                    {group.sourceThreadIds.map((tid) => (
                      <button
                        key={tid}
                        type="button"
                        onClick={() => navigate.toThread(tid)}
                        data-testid={`theme-thread-${group.themeId}-${tid}`}
                        className="rounded border border-border bg-card px-2 py-0.5 font-mono text-primary hover:bg-state-hover"
                      >
                        Тред {tid}
                      </button>
                    ))}
                    {group.sourceDocPaths.map((doc, idx) => (
                      <button
                        key={`${doc}-${idx}`}
                        type="button"
                        onClick={() => openDocSource(doc, project, navigate)}
                        data-testid={`theme-doc-${group.themeId}-${idx}`}
                        className="rounded border border-border bg-card px-2 py-0.5 font-mono text-primary hover:bg-state-hover"
                      >
                        {formatDocSourceLabel(doc).display}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {group.proposals.length > 0 ? (
                <div className="flex flex-col gap-2.5">
                  {group.proposals.map((proposal) => (
                    <ProposalCard
                      key={proposal.id}
                      proposal={proposal}
                      project={project}
                      defaultExpanded={initialExpandedProposalIds?.has(proposal.id) ?? false}
                      onOpenPinnedDialog={(p) => {
                        setPinnedError(null);
                        setPinnedModalProposalId(p.id);
                      }}
                    />
                  ))}
                </div>
              ) : null}
            </section>
          ))}
        </div>
      )}

      {confirmUndoRun ? (
        <UndoRunConfirmDialog
          runId={run.id}
          undoableCount={undoableCount}
          isPending={undoRunMutation.isPending}
          onCancel={() => setConfirmUndoRun(false)}
          onConfirm={handleConfirmUndoRun}
        />
      ) : null}

      {pinnedModalProposal ? (
        <PinnedConflictDialog
          proposal={pinnedModalProposal}
          isPending={applyPinnedMutation.isPending}
          onClose={() => setPinnedModalProposalId(null)}
          onConfirmed={handleConfirmPinned}
        />
      ) : null}
    </div>
  );
}

/**
 * Semantic Dreams Inspector («Смысловой инспектор снов», §14.1 p.2).
 */
export function DreamingInspector({
  projects = [],
  initialExpandedRunId,
  initialExpandedProposalIds,
  initialPendingOnly = false,
  initialConfirmUndoRunId,
  initialPinnedProposalId,
}: {
  projects?: readonly ProjectInfo[];
  initialExpandedRunId?: number | null;
  initialExpandedProposalIds?: ReadonlySet<number>;
  initialPendingOnly?: boolean;
  initialConfirmUndoRunId?: number | null;
  initialPinnedProposalId?: number | null;
}) {
  const runsQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "listRuns",
    input: { limit: 50 },
  });

  const applyAllMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "applyAll",
  });

  const { refresh, isRefreshing } = experimental_useRpcRefresh();

  const [pendingOnly, setPendingOnly] = useState(initialPendingOnly);
  const [expandedRunIds, setExpandedRunIds] = useState<Set<number>>(() => {
    const s = new Set<number>();
    if (typeof initialExpandedRunId === "number") s.add(initialExpandedRunId);
    return s;
  });
  const [applyAllResult, setApplyAllResult] = useState<ApplyAllResult | null>(null);
  const [applyAllError, setApplyAllError] = useState<string | null>(null);

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectInfo>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const runs = runsQuery.data?.runs ?? [];

  const toggleRun = useCallback((runId: number) => {
    setExpandedRunIds((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }, []);

  const handleApplyAll = async () => {
    setApplyAllError(null);
    setApplyAllResult(null);
    try {
      const res = await applyAllMutation.mutate(null);
      setApplyAllResult(res);
    } catch (err) {
      setApplyAllError(err instanceof Error ? err.message : String(err));
    }
  };

  const skippedPinned = useMemo(
    () => (applyAllResult?.results ?? []).filter((r) => r.outcome === "skipped:pinned"),
    [applyAllResult],
  );

  return (
    <div className="flex flex-col gap-4" data-testid="dreaming-inspector">
      {/* Inspector toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3 text-xs">
        <label className="flex cursor-pointer items-center gap-2 text-foreground">
          <input
            type="checkbox"
            checked={pendingOnly}
            onChange={(e) => setPendingOnly(e.target.checked)}
            data-testid="toggle-pending-only"
          />
          <span>Только ждущие решения</span>
        </label>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isRefreshing}
            onClick={() => refresh()}
            data-testid="btn-refresh-inspector"
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground hover:bg-state-hover disabled:opacity-50"
          >
            {isRefreshing ? "Обновление…" : "Обновить"}
          </button>
          <button
            type="button"
            disabled={applyAllMutation.isPending}
            onClick={() => void handleApplyAll()}
            data-testid="btn-apply-all"
            className="rounded-md border border-border bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            Применить все
          </button>
        </div>
      </div>

      {applyAllError ? (
        <div
          className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text"
          data-testid="apply-all-error"
        >
          Ошибка пакетного применения: {applyAllError}
        </div>
      ) : null}

      {applyAllResult ? (
        <div
          className="rounded-md border border-border bg-surface-recessed p-3 text-xs"
          data-testid="apply-all-summary"
        >
          <div className="font-semibold text-foreground">
            Пакетное применение завершено (обработано: {applyAllResult.results.length})
          </div>
          {skippedPinned.length > 0 ? (
            <div className="mt-1 text-warning-text" data-testid="apply-all-skipped-pinned">
              Пропущено pinned.conflict (требуют отдельного подтверждения):{" "}
              {skippedPinned.map((r) => `#${r.id}`).join(", ")}
            </div>
          ) : null}
        </div>
      ) : null}

      {runsQuery.error ? (
        <div className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text">
          Ошибка загрузки прогонов: {runsQuery.error.message}
        </div>
      ) : runsQuery.isLoading && !runsQuery.data ? (
        <div className="rounded-md border border-border bg-card p-4 text-xs text-muted-foreground">
          Загрузка истории снов…
        </div>
      ) : runs.length === 0 ? (
        <div className="rounded-md border border-border bg-card p-6 text-center text-xs text-muted-foreground">
          Прогонов BB Dreaming ещё не было. Запустите скан или полный прогон на вкладке «Projects &
          Gates».
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {runs.map((run) => {
            const isExpanded = expandedRunIds.has(run.id);
            const proj = projectById.get(run.projectId);
            return (
              <div
                key={run.id}
                className="overflow-hidden rounded-lg border border-border bg-card"
                data-testid={`run-item-${run.id}`}
              >
                <button
                  type="button"
                  onClick={() => toggleRun(run.id)}
                  aria-expanded={isExpanded}
                  data-testid={`run-header-${run.id}`}
                  className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-xs hover:bg-state-hover"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-foreground">Сон #{run.id}</span>
                    <span className="text-muted-foreground">{formatTimestamp(run.startedAt)}</span>
                    <span className="rounded border border-border bg-surface-recessed px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {proj ? proj.name : run.projectId}
                    </span>
                    <span className="rounded border border-border bg-surface-recessed px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {run.applyMode}
                    </span>
                    <span className="rounded border border-border bg-surface-recessed px-1.5 py-0.5 text-[11px] text-foreground">
                      {RUN_STATUS_LABEL[run.status]}
                      {run.skipReason ? ` (${run.skipReason})` : ""}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <span>Тем: {run.themes.length}</span>
                    <span>·</span>
                    <span>Карточек: {run.proposalCount}</span>
                    <span>·</span>
                    <span>Авто: {run.autoAppliedCount}</span>
                    <span>·</span>
                    <span>{isExpanded ? "▾" : "▸"}</span>
                  </div>
                </button>

                {isExpanded ? (
                  <RunInspectorBody
                    runSummary={run}
                    project={proj}
                    pendingOnly={pendingOnly}
                    initialExpandedProposalIds={initialExpandedProposalIds}
                    initialConfirmUndoRun={initialConfirmUndoRunId === run.id}
                    initialPinnedProposalId={initialPinnedProposalId}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

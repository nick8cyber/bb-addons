import { experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { dreamingRpc } from "../rpc.js";
import { formatTimestamp } from "./helpers.js";

const LEVEL_STYLE: Record<"info" | "warn" | "error", string> = {
  info: "border-border bg-surface-recessed text-muted-foreground",
  warn: "border-warning/40 bg-warning/10 text-warning-text",
  error: "border-surface-destructive-border bg-surface-destructive text-destructive-text",
};

/**
 * Diary & Backups tab (§14.1 p.4): renders `listDiary` and `listBackups`
 * strictly via `experimental_useRpcQuery`.
 */
export function DiaryBackupsTab() {
  const diaryQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "listDiary",
    input: { limit: 100 },
  });

  const backupsQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "listBackups",
    input: { limit: 100 },
  });

  const diaryEntries = diaryQuery.data?.entries ?? [];
  const backups = backupsQuery.data?.backups ?? [];

  return (
    <div className="flex flex-col gap-6" data-testid="dreaming-diary-backups">
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">
            Дневник снов ({diaryEntries.length})
          </h2>
          {diaryQuery.isFetching ? (
            <span className="text-xs text-muted-foreground">Обновление…</span>
          ) : null}
        </div>

        {diaryQuery.error ? (
          <div className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text">
            Ошибка загрузки дневника: {diaryQuery.error.message}
          </div>
        ) : diaryEntries.length === 0 ? (
          <div className="rounded-md border border-border bg-card p-4 text-xs text-muted-foreground">
            Записей дневника пока нет.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border bg-card">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-border bg-surface-recessed text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Время</th>
                  <th className="px-3 py-2 font-medium">Уровень</th>
                  <th className="px-3 py-2 font-medium">Событие</th>
                  <th className="px-3 py-2 font-medium">Сообщение</th>
                  <th className="px-3 py-2 font-medium">Ссылки</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {diaryEntries.map((entry) => (
                  <tr key={entry.id} data-testid={`diary-row-${entry.id}`}>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatTimestamp(entry.createdAt)}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${LEVEL_STYLE[entry.level]}`}
                      >
                        {entry.level}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-foreground">
                      {entry.event}
                    </td>
                    <td className="px-3 py-2 text-foreground">{entry.message}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {entry.runId !== null ? `run #${entry.runId}` : ""}
                      {entry.runId !== null && entry.proposalId !== null ? " · " : ""}
                      {entry.proposalId !== null ? `card #${entry.proposalId}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">
            Бэкапы применений ({backups.length})
          </h2>
          {backupsQuery.isFetching ? (
            <span className="text-xs text-muted-foreground">Обновление…</span>
          ) : null}
        </div>

        {backupsQuery.error ? (
          <div className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text">
            Ошибка загрузки бэкапов: {backupsQuery.error.message}
          </div>
        ) : backups.length === 0 ? (
          <div className="rounded-md border border-border bg-card p-4 text-xs text-muted-foreground">
            Сохранённых бэкапов пока нет.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border bg-card">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-border bg-surface-recessed text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Карточка / Сон</th>
                  <th className="px-3 py-2 font-medium">Шаг</th>
                  <th className="px-3 py-2 font-medium">Цель</th>
                  <th className="px-3 py-2 font-medium">Операция</th>
                  <th className="px-3 py-2 font-medium">Хеш (до → после)</th>
                  <th className="px-3 py-2 font-medium">Состояние</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {backups.map((b) => (
                  <tr key={b.id} data-testid={`backup-row-${b.id}`}>
                    <td className="whitespace-nowrap px-3 py-2 text-foreground">
                      card #{b.proposalId} · run #{b.runId}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{b.step}</td>
                    <td className="px-3 py-2 font-mono text-foreground">
                      [{b.targetKind}] {b.targetRef}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">{b.op}</td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-muted-foreground">
                      {(b.beforeSha256 ? b.beforeSha256.slice(0, 8) : "—")} →{" "}
                      {(b.afterSha256 ? b.afterSha256.slice(0, 8) : "—")}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {b.restoredAt !== null
                        ? `откачен (${formatTimestamp(b.restoredAt)})`
                        : `активен (${formatTimestamp(b.createdAt)})`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

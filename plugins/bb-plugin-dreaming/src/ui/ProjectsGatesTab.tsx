import { useEffect, useMemo, useState } from "react";
import {
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { dreamingRpc } from "../rpc.js";
import {
  formatFailureMessage,
  formatTimestamp,
  RUN_STATUS_LABEL,
  type ProjectInfo,
  type RunSummary,
} from "./helpers.js";

function ProjectGateCard({
  project,
  latestRun,
}: {
  project: ProjectInfo;
  latestRun: RunSummary | null;
}) {
  const gatesQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "getGates",
    input: { projectId: project.id },
  });

  const startRunMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "startRun",
  });

  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleStart = async (scanOnly: boolean) => {
    setActionNotice(null);
    setActionError(null);
    try {
      const res = await startRunMutation.mutate({
        projectId: project.id,
        scanOnly,
      });
      if (res.error) {
        setActionError(formatFailureMessage(res.error));
      } else {
        setActionNotice(
          scanOnly
            ? `Сканирование #${res.runId ?? "?"} завершено (${res.status})`
            : `Прогон #${res.runId ?? "?"} запущен (${res.status})`,
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const gates = gatesQuery.data;

  return (
    <div
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-xs"
      data-testid={`project-gate-card-${project.id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-foreground">{project.name}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{project.id}</span>
            {gates ? (
              <span
                className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  gates.open
                    ? "border-success/40 bg-success/10 text-success-foreground"
                    : "border-border bg-surface-recessed text-muted-foreground"
                }`}
                data-testid={`project-gates-overall-${project.id}`}
              >
                {gates.open ? "Гейты открыты" : "Гейты закрыты"}
              </span>
            ) : null}
          </div>
          {latestRun ? (
            <div className="text-muted-foreground" data-testid={`project-latest-run-${project.id}`}>
              Последний прогон: #{latestRun.id} · {latestRun.mode} ·{" "}
              {RUN_STATUS_LABEL[latestRun.status]} · {formatTimestamp(latestRun.startedAt)} ·{" "}
              сигналов: {latestRun.signalCount}, карточек: {latestRun.proposalCount}
            </div>
          ) : (
            <div className="text-muted-foreground">Прогонов по проекту ещё не было</div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={startRunMutation.isPending}
            onClick={() => void handleStart(true)}
            data-testid={`btn-scan-${project.id}`}
            className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-50"
          >
            Сканировать
          </button>
          <button
            type="button"
            disabled={startRunMutation.isPending}
            onClick={() => void handleStart(false)}
            data-testid={`btn-run-${project.id}`}
            className="rounded-md border border-border bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            Запустить
          </button>
        </div>
      </div>

      {gatesQuery.error ? (
        <div className="text-destructive-text">
          Ошибка чтения гейтов: {gatesQuery.error.message}
        </div>
      ) : gates ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="rounded-md border border-border bg-surface-recessed p-2.5">
            <div className="font-medium text-foreground">
              Time Gate: {gates.time.open ? "открыт" : "закрыт"}
            </div>
            <div className="mt-1 text-muted-foreground">
              Прошло часов:{" "}
              {gates.time.hoursSince !== null ? gates.time.hoursSince.toFixed(1) : "нет прогонов"}
            </div>
            <div className="text-muted-foreground">
              Последний успех: {formatTimestamp(gates.time.lastSuccessAt)}
            </div>
          </div>

          <div className="rounded-md border border-border bg-surface-recessed p-2.5">
            <div className="font-medium text-foreground">
              Activity Gate: {gates.activity.open ? "открыт" : "закрыт"}
            </div>
            <div className="mt-1 text-muted-foreground">
              Новых тредов: {gates.activity.newThreads}
            </div>
            <div className="text-muted-foreground">
              Разных дней: {gates.activity.distinctDays}
            </div>
          </div>

          <div className="rounded-md border border-border bg-surface-recessed p-2.5">
            <div className="font-medium text-foreground">
              Quiet & Window Gate: {gates.quiet.open ? "открыт" : "закрыт"}
            </div>
            <div className="mt-1 text-muted-foreground">
              В окне: {gates.quiet.inWindow ? "да" : "нет"} · Активных тредов:{" "}
              {gates.quiet.runningThreads}
            </div>
            <div className="text-muted-foreground">
              Последняя активность: {formatTimestamp(gates.quiet.lastActivityAt)}
            </div>
          </div>
        </div>
      ) : (
        <div className="text-muted-foreground">Загрузка гейтов…</div>
      )}

      {actionNotice ? (
        <div className="text-success-foreground" data-testid={`project-action-notice-${project.id}`}>
          {actionNotice}
        </div>
      ) : null}
      {actionError ? (
        <div className="text-destructive-text" data-testid={`project-action-error-${project.id}`}>
          {actionError}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Projects & Gates tab (§14.1 p.3): lists BB projects via `useSdk().projects.list()`,
 * shows `getGates` snapshot and latest run for each, and triggers `startRun`
 * (`scanOnly: true` for «Сканировать», `scanOnly: false` for «Запустить»).
 */
export function ProjectsGatesTab({
  projects: providedProjects,
}: {
  projects?: readonly ProjectInfo[];
}) {
  const sdk = useSdk();
  const [loadedProjects, setLoadedProjects] = useState<ProjectInfo[]>(
    () => (providedProjects ? [...providedProjects] : []),
  );
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [loadingProjects, setLoadingProjects] = useState(!providedProjects);

  useEffect(() => {
    if (providedProjects) {
      setLoadedProjects([...providedProjects]);
      setLoadingProjects(false);
      return;
    }
    let cancelled = false;
    setLoadingProjects(true);
    void (async () => {
      try {
        const list = await sdk.projects.list();
        if (cancelled) return;
        const mapped: ProjectInfo[] = list.map((p) => {
          const defSrc = p.sources?.find((s) => s.isDefault) ?? p.sources?.[0];
          return {
            id: p.id,
            name: p.name || p.id,
            defaultSourcePath: defSrc?.path ?? null,
            defaultHostId: defSrc?.hostId ?? null,
          };
        });
        setLoadedProjects(mapped);
        setProjectsError(null);
      } catch (err) {
        if (cancelled) return;
        setProjectsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoadingProjects(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sdk, providedProjects]);

  const runsQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "listRuns",
    input: { limit: 100 },
  });

  const latestRunByProject = useMemo(() => {
    const map = new Map<string, RunSummary>();
    for (const run of runsQuery.data?.runs ?? []) {
      if (!map.has(run.projectId)) {
        map.set(run.projectId, run);
      }
    }
    return map;
  }, [runsQuery.data]);

  const projects = providedProjects ? [...providedProjects] : loadedProjects;

  return (
    <div className="flex flex-col gap-4" data-testid="dreaming-projects-gates">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-foreground">
          Проекты и 3-Gate Scheduler ({projects.length})
        </h2>
      </div>

      {projectsError ? (
        <div className="rounded-md border border-surface-destructive-border bg-surface-destructive p-3 text-xs text-destructive-text">
          Ошибка загрузки проектов: {projectsError}
        </div>
      ) : loadingProjects ? (
        <div className="rounded-md border border-border bg-card p-4 text-xs text-muted-foreground">
          Загрузка списка проектов…
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-md border border-border bg-card p-4 text-xs text-muted-foreground">
          Проекты BB не найдены.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {projects.map((project) => (
            <ProjectGateCard
              key={project.id}
              project={project}
              latestRun={latestRunByProject.get(project.id) ?? null}
            />
          ))}
        </div>
      )}
    </div>
  );
}

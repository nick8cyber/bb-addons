import { useEffect, useState } from "react";
import {
  experimental_useRpcQuery,
  experimental_useRpcRefresh,
  useSdk,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { dreamingRpc } from "../rpc.js";
import { DiaryBackupsTab } from "./DiaryBackupsTab.js";
import { DreamingInspector } from "./DreamingInspector.js";
import { APPLY_MODE_LABEL, type ProjectInfo } from "./helpers.js";
import { ProjectsGatesTab } from "./ProjectsGatesTab.js";

export type DreamingTabId = "inspector" | "projects" | "diary";

const TABS: ReadonlyArray<{ id: DreamingTabId; label: string }> = [
  { id: "inspector", label: "Смысловой инспектор снов" },
  { id: "projects", label: "Projects & Gates" },
  { id: "diary", label: "Diary & Backups" },
];

function resolveInitialTab(subPath: string): DreamingTabId {
  const clean = subPath.replace(/^\/+|\/+$/g, "");
  if (clean === "projects") return "projects";
  if (clean === "diary") return "diary";
  return "inspector";
}

/**
 * Main BB Dreaming navigation panel (§14.1).
 * Uses exclusively `experimental_useRpcQuery`, `experimental_useRpcMutation`,
 * `experimental_useRpcRefresh`, and `useSdk()`.
 */
export function DreamingPanel({ subPath }: PluginNavPanelProps) {
  const sdk = useSdk();
  const [activeTab, setActiveTab] = useState<DreamingTabId>(() => resolveInitialTab(subPath));
  const [projects, setProjects] = useState<ProjectInfo[]>([]);

  const statusQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "getStatus",
    input: null,
  });

  const { refresh, isRefreshing } = experimental_useRpcRefresh();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await sdk.projects.list();
        if (cancelled) return;
        setProjects(
          list.map((p) => {
            const defSrc = p.sources?.find((s) => s.isDefault) ?? p.sources?.[0];
            return {
              id: p.id,
              name: p.name || p.id,
              defaultSourcePath: defSrc?.path ?? null,
              defaultHostId: defSrc?.hostId ?? null,
            };
          }),
        );
      } catch {
        // projects list is best-effort for header labels; ProjectsGatesTab surfaces errors directly
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sdk]);

  const status = statusQuery.data;

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 sm:p-6" data-testid="dreaming-panel">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold text-foreground">BB Dreaming</h1>
          {status ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>
                Режим:{" "}
                <strong className="text-foreground">
                  {APPLY_MODE_LABEL[status.settings.applyMode]}
                </strong>
              </span>
              <span>·</span>
              <span>Расписание: {status.settings.scheduleEnabled ? "включено" : "выключено"}</span>
              <span>·</span>
              <span>Ждут решения: {status.counts.pending}</span>
              <span>·</span>
              <span>Автоприменено: {status.counts.auto_applied}</span>
              {status.running ? (
                <>
                  <span>·</span>
                  <span className="font-medium text-warning-text">
                    Идёт прогон #{status.runningRunId}
                  </span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        <button
          type="button"
          disabled={isRefreshing}
          onClick={() => refresh()}
          data-testid="btn-panel-refresh"
          className="rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground hover:bg-state-hover disabled:opacity-50"
        >
          {isRefreshing ? "Обновление…" : "Обновить"}
        </button>
      </header>

      <nav className="flex flex-wrap gap-1 border-b border-border pb-2" aria-label="Разделы BB Dreaming">
        {TABS.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              aria-current={selected ? "page" : undefined}
              data-testid={`tab-${tab.id}`}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                selected
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>

      {activeTab === "inspector" ? <DreamingInspector projects={projects} /> : null}
      {activeTab === "projects" ? <ProjectsGatesTab projects={projects.length > 0 ? projects : undefined} /> : null}
      {activeTab === "diary" ? <DiaryBackupsTab /> : null}
    </div>
  );
}

/**
 * bb-plugin-orchestrator — Frontend entry (spec §13.2 п.1 + §25 + §29.2):
 * - Unified «Роль» and interactive mode menu (RoleApprovalMenu)
 *   in the composer action row (§29.2, PLUG-359):
 *   * In task window (executor): toggles confirmation_mode ONLY for that task.
 *   * In coordinator window (orchestrator): toggles orchestrator.approvalMode for project.
 * - Owner gate interaction card (OwnerGateCard) via PluginInteractionRequest (§29.1, §29.2).
 */
import "./app.css";
import {
  definePluginApp,
  useComposer,
  useRpc,
  useSettings,
  type PluginPendingInteractionProps,
} from "@get-bb/plugin-sdk/app";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useEffect, useMemo, useRef, useState } from "react";
import type { rpcContract } from "./server";
import { createT, resolveLang } from "./src/i18n/index.js";
import {
  decideSettingCard,
  peekSettingCard,
  readSettingCardRef,
  type SettingCardAction,
  type SettingCardOutcome,
  type SettingCardRpc,
} from "./src/setting-card.js";
import {
  type WorkGraphMode,
  normalizeWorkGraphMode,
  parseWorkGraphProjects,
  computeEffectiveWorkGraphMode,
  shouldShowApprovalMenu,
} from "./src/workgraph-mode.js";

export {
  type WorkGraphMode,
  normalizeWorkGraphMode,
  parseWorkGraphProjects,
  computeEffectiveWorkGraphMode,
  shouldShowApprovalMenu,
};

type Contract = typeof rpcContract;

// §19.3 (r33) + §30 (r34): Available roles in composer select
const ROLE_OPTIONS = [
  { id: "none", labelKey: "app.roleNone" },
  { id: "orchestrator", labelKey: "app.roleOrchestrator" },
  { id: "executor", labelKey: "app.roleExecutor" },
  { id: "auditor", labelKey: "app.roleAuditor" },
  { id: "researcher", labelKey: "app.roleResearcher" },
  { id: "architect", labelKey: "app.roleArchitect" },
] as const;
type RoleId = (typeof ROLE_OPTIONS)[number]["id"];
const DEFAULT_ROLE: RoleId = "executor";
const PICKABLE = new Set<string>(ROLE_OPTIONS.map((o) => o.id));
const ROLE_LABEL_KEYS = new Map<string, (typeof ROLE_OPTIONS)[number]["labelKey"]>(
  ROLE_OPTIONS.map((o) => [o.id, o.labelKey]),
);
// custom-roles §7.2: a pack token selects a role pack in the menu.
const PACK_TOKEN_RE = /^pack:[a-z][a-z0-9-]{1,47}$/;

/** custom-roles §7.2 п.1: one entry of `availableRoles`. */
type RoleEntry = {
  token: string;
  kind: "builtin" | "pack";
  base: string;
  name?: string;
  description?: string;
  scope?: string;
  revId?: number;
  disabled?: boolean;
  pinned?: { rev: number; active: boolean };
};
const BUILTIN_ENTRIES: RoleEntry[] = ROLE_OPTIONS.map((o) => ({
  token: o.id,
  kind: "builtin",
  base: o.id,
}));

/** custom-roles §7.4 п.2: the thread's pack binding as `threadRole` reports it. */
type PackView = { rev: number | null; active: boolean | null; name: string | null };
const NO_PACK_VIEW: PackView = { rev: null, active: null, name: null };

/**
 * §29.2 (20.11 решение владельца, PLUG-359):
 * Единый компактный селектор роли и режима одобрения в строке поля ввода.
 * Вместо «подпись Роль + список + тумблер» — одна кнопка-меню.
 * По нажатию открывается меню из двух секций:
 * 1) «Роль»: список доступных ролей треда, галочкой отмечена активная роль;
 * 2) Разделитель и «Одобрение»: «✅ Авто» и «👤 Сам», галочкой отмечен текущий режим;
 *    секция отображается ТОЛЬКО если workGraph != off и роль orchestrator или executor.
 * Выбор в одной части не сбрасывает режим в другой, и наоборот.
 */
function RoleApprovalMenu() {
  const composer = useComposer();
  const rpc = useRpc<Contract>();
  const { values } = useSettings();
  const t = createT(resolveLang(values?.language));

  const scope = composer?.scope;
  const isThread = scope?.kind === "thread";
  const projectId = scope?.kind === "new-thread" ? scope.projectId : null;
  const threadId = scope?.kind === "thread" ? scope.threadId : null;

  const [role, setRole] = useState<string>(DEFAULT_ROLE);
  // custom-roles §7.4: the archetype of the current pick, the pack binding
  // of the thread, the role list and the last refusal text.
  const [base, setBase] = useState<string>(DEFAULT_ROLE);
  const [packView, setPackView] = useState<PackView>(NO_PACK_VIEW);
  const [entries, setEntries] = useState<RoleEntry[] | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [roleRefresh, setRoleRefresh] = useState(0);
  const [lockedLabel, setLockedLabel] = useState<string | null>(null);
  const [taskKey, setTaskKey] = useState<string | null>(null);
  const [mode, setMode] = useState<"auto" | "manual" | null>(null);
  const [serverWorkGraph, setServerWorkGraph] = useState<"off" | "shadow" | "strict" | null>(null);
  const [resolvedProjectId, setResolvedProjectId] = useState<string | null>(null);

  // Reset per-thread/scope state when threadId or projectId changes (§32.2)
  useEffect(() => {
    setRole(DEFAULT_ROLE);
    setBase(DEFAULT_ROLE);
    setPackView(NO_PACK_VIEW);
    setEntries(null);
    setRoleError(null);
    setLockedLabel(null);
    setTaskKey(null);
    setMode(null);
    setServerWorkGraph(null);
    setResolvedProjectId(null);
  }, [threadId, projectId]);

  const effectivePid = projectId || resolvedProjectId;
  const rawWorkGraph = values?.workGraph;
  const rawWorkGraphProjects = values?.workGraphProjects;
  const rawProjectConfigs = values?.projectConfigs;

  // Client project override directly derived from settings
  const projectOverride = useMemo(() => {
    if (!effectivePid || !rawWorkGraphProjects) return null;
    const map = parseWorkGraphProjects(rawWorkGraphProjects);
    return map[effectivePid] ?? null;
  }, [effectivePid, rawWorkGraphProjects]);

  // Reset serverWorkGraph when settings change so stale cache doesn't stick
  useEffect(() => {
    setServerWorkGraph(null);
  }, [rawWorkGraph, rawWorkGraphProjects, rawProjectConfigs]);

  const report = (entry: RoleEntry) => {
    // Keep the saved selection visible until the write succeeds.
    setRoleError(null);
    const reportError = (e: unknown) => {
      setRoleError(e instanceof Error ? e.message : String(e));
    };
    const save = isThread && threadId
      ? rpc.call("setThreadRole", { threadId, role: entry.token })
      : rpc.call("setPendingRole", { projectId, role: entry.token });
    void save
      .then(() => setRoleRefresh((current) => current + 1))
      .catch(reportError);
  };

  const switchMode = (nextMode: "auto" | "manual") => {
    setMode(nextMode);
    if (base === "orchestrator") {
      const targetPid = isThread ? undefined : (projectId ?? undefined);
      void rpc
        .call("setProjectApprovalMode", { projectId: effectivePid, mode: nextMode })
        .catch(() => {
          void rpc
            .call("projectApprovalMode", {
              projectId: targetPid,
              threadId: threadId ?? undefined,
            })
            .then((res) => {
              setMode(res?.mode ?? null);
              if (res?.workGraph) setServerWorkGraph(normalizeWorkGraphMode(res.workGraph));
              if (res?.projectId) setResolvedProjectId(res.projectId);
            })
            .catch(() => {});
        });
    } else if (base === "executor" && taskKey) {
      void rpc
        .call("setTaskConfirmationMode", { taskKey, mode: nextMode })
        .catch(() => {});
    }
  };

  useEffect(() => {
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    type RoleAnswer = {
      role?: string | null;
      base?: string | null;
      rolePackRev?: number | null;
      rolePackActive?: boolean | null;
      rolePackName?: string | null;
    } | null | undefined;
    const applyRole = (res: RoleAnswer, fallback: string) => {
      if (!alive) return;
      const next = res?.role ?? fallback;
      const nextBase = res?.base ?? next;
      if (PICKABLE.has(next) || (PACK_TOKEN_RE.test(next) && PICKABLE.has(nextBase))) {
        setRole(next);
        setBase(nextBase);
        setPackView(
          res?.rolePackRev !== undefined
            ? {
                rev: res?.rolePackRev ?? null,
                active: res?.rolePackActive ?? null,
                name: res?.rolePackName ?? null,
              }
            : NO_PACK_VIEW,
        );
        setLockedLabel(null);
      } else {
        setLockedLabel(next === "helper" ? t("app.roleHelper") : next);
      }
    };

    const loadRole = () =>
      isThread && threadId
        ? rpc
            .call("threadRole", { threadId })
            .then((res) => applyRole(res, "none"))
            .catch(() => {
              retryTimer = setTimeout(() => {
                if (!alive) return;
                void rpc
                  .call("threadRole", { threadId })
                  .then((res) => applyRole(res, "none"))
                  .catch(() => applyRole(null, "none"));
              }, 1000);
            })
        : rpc
            .call("pendingRole", { projectId })
            .then((res) => applyRole(res, DEFAULT_ROLE))
            .catch(() => {
              retryTimer = setTimeout(() => {
                if (!alive) return;
                void rpc
                  .call("pendingRole", { projectId })
                  .then((res) => applyRole(res, DEFAULT_ROLE))
                  .catch(() => applyRole(null, DEFAULT_ROLE));
              }, 1000);
            });

    void loadRole();
    // custom-roles §7.4 п.1: the list comes from `availableRoles`; a failed
    // read keeps the built-in list (the menu without packs).
    void rpc
      .call("availableRoles", { projectId, threadId })
      .then((res) => {
        if (alive && Array.isArray(res?.roles)) setEntries(res.roles as RoleEntry[]);
      })
      .catch(() => {});

    // Mode loading for current thread/project: inside thread, omit targetPid so thread's project resolves cleanly without stale state from previous thread
    const targetPid = isThread ? undefined : (projectId ?? undefined);
    if (base === "orchestrator") {
      void rpc
        .call("projectApprovalMode", { projectId: targetPid, threadId: threadId ?? undefined })
        .then((res) => {
          if (!alive) return;
          setMode(res?.mode ?? null);
          if (res?.workGraph) setServerWorkGraph(normalizeWorkGraphMode(res.workGraph));
          if (res?.projectId) setResolvedProjectId(res.projectId);
        })
        .catch(() => {});
    } else if (base === "executor") {
      void rpc
        .call("taskConfirmationMode", {
          threadId: threadId ?? undefined,
          projectId: targetPid,
        })
        .then((res) => {
          if (!alive) return;
          setTaskKey(res?.taskKey ?? null);
          if (res?.mode) setMode(res.mode);
          if (res?.workGraph) setServerWorkGraph(normalizeWorkGraphMode(res.workGraph));
          if (res?.projectId) setResolvedProjectId(res.projectId);
        })
        .catch(() => {});
    } else {
      // In composer with role="none": still query projectApprovalMode to prime workGraph mode
      if (threadId || targetPid) {
        void rpc
          .call("projectApprovalMode", { projectId: targetPid, threadId: threadId ?? undefined })
          .then((res) => {
            if (!alive) return;
            if (res?.workGraph) setServerWorkGraph(normalizeWorkGraphMode(res.workGraph));
            if (res?.projectId) setResolvedProjectId(res.projectId);
          })
          .catch(() => {});
      }
    }

    return () => {
      alive = false;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [projectId, threadId, isThread, role, base, roleRefresh, rawWorkGraph, rawWorkGraphProjects, rawProjectConfigs, effectivePid]);

  // Determine if workGraph is active: effective project mode (server is canonical source of truth; falls back to client project override and normalized global) (§29.2, §32.2)
  const workGraphVal = computeEffectiveWorkGraphMode(
    serverWorkGraph,
    projectOverride,
    rawWorkGraph,
  );
  // custom-roles §7.4 п.4: the approval section follows the archetype.
  const hasApproval =
    shouldShowApprovalMenu(workGraphVal, base) &&
    (base !== "executor" || !PACK_TOKEN_RE.test(role) || taskKey !== null);

  const currentMode =
    base === "orchestrator" ? mode : (mode ?? "auto");
  const modeGlyph = currentMode === "manual" ? "👤" : "✅";

  const list = entries ?? BUILTIN_ENTRIES;
  const archetypeLabel = (id: string) => {
    const key = ROLE_LABEL_KEYS.get(id);
    return key ? t(key) : id;
  };
  const entryLabel = (entry: RoleEntry) =>
    entry.kind === "pack" ? (entry.name ?? entry.token) : archetypeLabel(entry.token);
  // custom-roles §7.4 п.2: a pack binding matches by revision, never by token.
  const isCurrent = (entry: RoleEntry) =>
    packView.rev !== null ? entry.pinned?.rev === packView.rev : entry.token === role;
  const currentEntry = list.find(isCurrent);
  const inactivePack = packView.rev !== null && packView.active === false;
  const roleLabel =
    lockedLabel !== null
      ? lockedLabel
      : inactivePack
      ? (packView.name ?? role)
      : currentEntry
      ? entryLabel(currentEntry)
      : PACK_TOKEN_RE.test(role)
      ? (packView.name ?? role)
      : archetypeLabel(role);

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="orch-role-menu-trigger"
          title={
            hasApproval
              ? base === "orchestrator"
                ? `${roleLabel} (${t("app.approvalModeProject")}: ${
                    currentMode === "manual" ? t("app.modeManual") : t("app.modeAuto")
                  })`
                : `${roleLabel} (${t("app.approvalModeTask", { task: taskKey ?? "" })}: ${
                    currentMode === "manual" ? t("app.modeManual") : t("app.modeAuto")
                  })`
              : roleLabel
          }
        >
          <span>{roleLabel}</span>
          {hasApproval && <span>{modeGlyph}</span>}
          <span style={{ opacity: 0.6, fontSize: 10, marginLeft: 1 }}>▾</span>
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="orch-role-menu-content"
          sideOffset={5}
          align="start"
        >
          <DropdownMenu.Label className="orch-role-menu-label">
            {t("app.role")}
          </DropdownMenu.Label>
          {inactivePack && lockedLabel === null && (
            <DropdownMenu.Label className="orch-role-menu-label">
              <span>{packView.name ?? role}</span>{" "}
              <span style={{ opacity: 0.6 }}>
                {t("app.rolePackBadge", { base: archetypeLabel(base) })}
              </span>
              <div style={{ opacity: 0.6, fontWeight: 400 }}>{t("app.rolePackInactive")}</div>
            </DropdownMenu.Label>
          )}
          {roleError !== null && (
            <DropdownMenu.Label className="orch-role-menu-label" style={{ color: "#f87171" }}>
              {roleError}
            </DropdownMenu.Label>
          )}
          {lockedLabel !== null ? (
            <DropdownMenu.Item
              disabled
              className="orch-role-menu-item"
            >
              <span>{lockedLabel}</span>
              <span style={{ color: "#4ade80", fontWeight: 600 }}>✓</span>
            </DropdownMenu.Item>
          ) : (
            list.map((entry) => {
              const isSelected = isCurrent(entry);
              const disabled = entry.disabled === true;
              return (
                <DropdownMenu.Item
                  key={entry.token}
                  className="orch-role-menu-item"
                  disabled={disabled}
                  title={entry.description}
                  style={disabled ? { opacity: 0.45 } : undefined}
                  onSelect={() => {
                    if (!disabled) report(entry);
                  }}
                >
                  <span style={{ fontWeight: isSelected ? 600 : 400 }}>
                    {entryLabel(entry)}
                    {entry.kind === "pack" && (
                      <span style={{ opacity: 0.6, marginLeft: 6, fontSize: 11 }}>
                        {t("app.rolePackBadge", { base: archetypeLabel(entry.base) })}
                      </span>
                    )}
                  </span>
                  {isSelected && (
                    <span style={{ color: "#4ade80", fontWeight: 600 }}>✓</span>
                  )}
                </DropdownMenu.Item>
              );
            })
          )}

          {hasApproval && (
            <>
              <DropdownMenu.Separator className="orch-role-menu-separator" />
              <DropdownMenu.Label className="orch-role-menu-label">
                {t("app.approvalMode")}
              </DropdownMenu.Label>
              <DropdownMenu.Item
                className="orch-role-menu-item"
                onSelect={() => {
                  switchMode("auto");
                }}
              >
                <span style={{ fontWeight: currentMode === "auto" ? 600 : 400 }}>
                  ✅ {t("app.modeAuto")}
                </span>
                {currentMode === "auto" && (
                  <span style={{ color: "#4ade80", fontWeight: 600 }}>✓</span>
                )}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="orch-role-menu-item"
                onSelect={() => {
                  switchMode("manual");
                }}
              >
                <span style={{ fontWeight: currentMode === "manual" ? 600 : 400 }}>
                  👤 {t("app.modeManual")}
                </span>
                {currentMode === "manual" && (
                  <span style={{ color: "#4ade80", fontWeight: 600 }}>✓</span>
                )}
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * §29.1, §29.2: Owner gate interaction card (PluginInteractionRequest)
 * Renders in chat thread during waiting_approval at owner_gate.
 */
function OwnerGateCard(props: PluginPendingInteractionProps) {
  const { interaction, submit } = props;
  const rpc = useRpc<Contract>();
  const { values } = useSettings();
  const t = createT(resolveLang(values?.language));

  const payload = (interaction.payload || {}) as Record<string, unknown>;
  const taskKey = String(payload.taskKey || "");
  const gateStage = String(payload.gateStage || "pre_code");
  const route = String(payload.route || "");
  const level = String(payload.level || "");
  const acceptanceSha = payload.acceptanceSha
    ? String(payload.acceptanceSha).slice(0, 7)
    : null;
  const specSha = payload.specSha
    ? String(payload.specSha).slice(0, 7)
    : null;
  const resultSha = payload.resultSha
    ? String(payload.resultSha).slice(0, 7)
    : null;
  const specAmendDriftPaths = Array.isArray(payload.specAmendDriftPaths)
    ? payload.specAmendDriftPaths.map((x) => String(x)).filter(Boolean)
    : [];

  const [actionInProgress, setActionInProgress] = useState<string | null>(null);
  const [rejectMode, setRejectMode] = useState<boolean>(false);
  const [deferMode, setDeferMode] = useState<boolean>(false);
  const [reason, setReason] = useState<string>("");
  const defaultTarget =
    route === "docs"
      ? "spec"
      : gateStage === "pre_code"
        ? (route === "feature" ? "spec" : undefined)
        : "code";
  const [target, setTarget] = useState<string | undefined>(defaultTarget);

  const onApprove = async () => {
    setActionInProgress("approve");
    try {
      await rpc.call("ownerApprove", { taskKey });
      await submit({ action: "approved" });
    } catch {
      setActionInProgress(null);
    }
  };

  const onReject = async () => {
    if (!reason.trim()) return;
    setActionInProgress("reject");
    try {
      await rpc.call("ownerReject", {
        taskKey,
        reason: reason.trim(),
        target,
      });
      await submit({ action: "rejected" });
    } catch {
      setActionInProgress(null);
    }
  };

  const onDefer = async () => {
    if (!reason.trim()) return;
    setActionInProgress("defer");
    try {
      await rpc.call("ownerDefer", { taskKey, reason: reason.trim() });
      await submit({ action: "deferred" });
    } catch {
      setActionInProgress(null);
    }
  };

  return (
    <div
      style={{
        border: "1px solid rgba(234,179,8,.4)",
        borderRadius: 8,
        padding: 12,
        background: "rgba(234,179,8,.05)",
        fontSize: 12,
        lineHeight: 1.5,
        maxWidth: 520,
      }}
    >
      <div
        style={{
          fontWeight: 600,
          fontSize: 13,
          marginBottom: 6,
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        <span>🚪</span>
        <span>
          [{taskKey}]{" "}
          {gateStage === "pre_code"
            ? t("app.gatePreCode")
            : t("app.gatePreRelease")}
        </span>
      </div>

      <div
        style={{
          opacity: 0.85,
          marginBottom: 8,
          display: "grid",
          gridTemplateColumns: "auto 1fr",
          gap: "2px 8px",
        }}
      >
        <span>Маршрут:</span>{" "}
        <strong>
          {route} / {level}
        </strong>
        {acceptanceSha && (
          <>
            <span>Договор:</span> <code>{acceptanceSha}</code>
          </>
        )}
        {specSha && (
          <>
            <span>Спецификация:</span> <code>{specSha}</code>
          </>
        )}
        {resultSha && (
          <>
            <span>Результат:</span> <code>{resultSha}</code>
          </>
        )}
        {specAmendDriftPaths.length > 0 && (
          <>
            <span>Дрейф документов:</span>{" "}
            <span>{specAmendDriftPaths.join(", ")}</span>
          </>
        )}
      </div>

      {!rejectMode && !deferMode && (
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button
            type="button"
            disabled={actionInProgress !== null}
            onClick={onApprove}
            style={{
              background: "#15803d",
              color: "#fff",
              border: "none",
              borderRadius: 6,
              padding: "4px 10px",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: 12,
            }}
          >
            {actionInProgress === "approve" ? "..." : `✅ ${t("app.approve")}`}
          </button>
          <button
            type="button"
            disabled={actionInProgress !== null}
            onClick={() => setRejectMode(true)}
            style={{
              background: "#b91c1c",
              color: "#fff",
              border: "none",
              borderRadius: 6,
              padding: "4px 10px",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: 12,
            }}
          >
            ↩️ {t("app.reject")}
          </button>
          <button
            type="button"
            disabled={actionInProgress !== null}
            onClick={() => setDeferMode(true)}
            style={{
              background: "rgba(128,128,128,.2)",
              color: "inherit",
              border: "1px solid rgba(128,128,128,.4)",
              borderRadius: 6,
              padding: "4px 10px",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            ⏸️ {t("app.defer")}
          </button>
        </div>
      )}

      {rejectMode && (
        <div
          style={{
            marginTop: 8,
            borderTop: "1px solid rgba(128,128,128,.2)",
            paddingTop: 8,
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            ↩️ {t("app.reject")}:
          </div>
          {(() => {
            if (gateStage === "pre_code") {
              if (route === "feature") {
                return (
                  <div style={{ marginBottom: 6 }}>
                    <label style={{ marginRight: 6 }}>{t("app.target")}:</label>
                    <select
                      value={target ?? "spec"}
                      onChange={(e) => setTarget(e.target.value)}
                      style={{
                        background: "transparent",
                        color: "inherit",
                        border: "1px solid rgba(128,128,128,.4)",
                        borderRadius: 4,
                        padding: "2px 4px",
                      }}
                    >
                      <option value="spec">spec</option>
                      <option value="design">design</option>
                    </select>
                  </div>
                );
              }
              return null;
            }

            if (route === "docs") {
              return (
                <div style={{ marginBottom: 6 }}>
                  <label style={{ marginRight: 6 }}>{t("app.target")}:</label>
                  <select
                    value={target ?? "spec"}
                    onChange={(e) => setTarget(e.target.value)}
                    style={{
                      background: "transparent",
                      color: "inherit",
                      border: "1px solid rgba(128,128,128,.4)",
                      borderRadius: 4,
                      padding: "2px 4px",
                    }}
                  >
                    <option value="spec">spec</option>
                  </select>
                </div>
              );
            }

            if (route === "feature") {
              return (
                <div style={{ marginBottom: 6 }}>
                  <label style={{ marginRight: 6 }}>{t("app.target")}:</label>
                  <select
                    value={target ?? "code"}
                    onChange={(e) => setTarget(e.target.value)}
                    style={{
                      background: "transparent",
                      color: "inherit",
                      border: "1px solid rgba(128,128,128,.4)",
                      borderRadius: 4,
                      padding: "2px 4px",
                    }}
                  >
                    <option value="code">code</option>
                    <option value="spec">spec</option>
                    <option value="design">design</option>
                  </select>
                </div>
              );
            }

            return (
              <div style={{ marginBottom: 6 }}>
                <label style={{ marginRight: 6 }}>{t("app.target")}:</label>
                <select
                  value={target ?? "code"}
                  onChange={(e) => setTarget(e.target.value)}
                  style={{
                    background: "transparent",
                    color: "inherit",
                    border: "1px solid rgba(128,128,128,.4)",
                    borderRadius: 4,
                    padding: "2px 4px",
                  }}
                >
                  <option value="code">code</option>
                </select>
              </div>
            );
          })()}
          <input
            type="text"
            placeholder={t("app.reason")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            style={{
              width: "100%",
              background: "rgba(0,0,0,.2)",
              color: "inherit",
              border: "1px solid rgba(128,128,128,.4)",
              borderRadius: 4,
              padding: "4px 6px",
              marginBottom: 6,
              boxSizing: "border-box",
            }}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              disabled={!reason.trim() || actionInProgress !== null}
              onClick={onReject}
              style={{
                background: "#b91c1c",
                color: "#fff",
                border: "none",
                borderRadius: 4,
                padding: "3px 8px",
                cursor: "pointer",
              }}
            >
              {actionInProgress === "reject" ? "..." : t("app.reject")}
            </button>
            <button
              type="button"
              onClick={() => {
                setRejectMode(false);
                setReason("");
              }}
              style={{
                background: "transparent",
                color: "inherit",
                border: "1px solid rgba(128,128,128,.3)",
                borderRadius: 4,
                padding: "3px 8px",
                cursor: "pointer",
              }}
            >
              Отмена
            </button>
          </div>
        </div>
      )}

      {deferMode && (
        <div
          style={{
            marginTop: 8,
            borderTop: "1px solid rgba(128,128,128,.2)",
            paddingTop: 8,
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            ⏸️ {t("app.defer")}:
          </div>
          <input
            type="text"
            placeholder={t("app.reason")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            style={{
              width: "100%",
              background: "rgba(0,0,0,.2)",
              color: "inherit",
              border: "1px solid rgba(128,128,128,.4)",
              borderRadius: 4,
              padding: "4px 6px",
              marginBottom: 6,
              boxSizing: "border-box",
            }}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              disabled={!reason.trim() || actionInProgress !== null}
              onClick={onDefer}
              style={{
                background: "rgba(128,128,128,.4)",
                color: "inherit",
                border: "none",
                borderRadius: 4,
                padding: "3px 8px",
                cursor: "pointer",
              }}
            >
              {actionInProgress === "defer" ? "..." : t("app.defer")}
            </button>
            <button
              type="button"
              onClick={() => {
                setDeferMode(false);
                setReason("");
              }}
              style={{
                background: "transparent",
                color: "inherit",
                border: "1px solid rgba(128,128,128,.3)",
                borderRadius: 4,
                padding: "3px 8px",
                cursor: "pointer",
              }}
            >
              Отмена
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * §51.2 (PLUG-581): alert card for a setting changed outside the plugin menu.
 * The decision buttons use the RPC path of the settings window. The form answer
 * only closes the card: `closed` after an outcome, `later` without a decision.
 */
function CriticalSettingsAlertCard({ interaction, submit }: PluginPendingInteractionProps) {
  const rpc = useRpc<Contract>();
  const { values } = useSettings();
  const t = createT(resolveLang(values?.language));
  const payload = (interaction.payload ?? {}) as Record<string, unknown>;
  const ref = readSettingCardRef(payload);
  const cardRpc: SettingCardRpc = {
    list: (input) => rpc.call("listSettingConfirmations", input),
    confirm: (input) => rpc.call("confirmSettingChange", input),
  };
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [outcome, setOutcome] = useState<SettingCardOutcome | null>(null);
  const answered = useRef(false);

  const answer = async (action: "closed" | "later") => {
    if (answered.current) return;
    answered.current = true;
    setBusy(true);
    try {
      await submit({ action });
    } catch {
      // The form is still open and hides the composer, so keep a way out.
      answered.current = false;
      setFailed(true);
      setBusy(false);
    }
  };
  const finish = (result: SettingCardOutcome) => {
    setOutcome(result);
    return answer("closed");
  };

  useEffect(() => {
    let alive = true;
    void peekSettingCard(cardRpc, ref).then((result) => {
      if (alive && result !== "pending") void finish(result);
    }, () => {
      if (alive) setFailed(true);
    }).finally(() => {
      if (alive) setChecking(false);
    });
    return () => { alive = false; };
    // One check per card: the payload of an open card never changes.
  }, [interaction.id]);

  const decide = async (action: SettingCardAction) => {
    setBusy(true);
    setFailed(false);
    try {
      await finish(await decideSettingCard(cardRpc, ref, action));
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  const decision = (action: SettingCardAction, primary: boolean) => (
    <button
      type="button"
      className={primary ? "orch-btn orch-btn--primary" : "orch-btn"}
      disabled={busy || checking}
      onClick={() => void decide(action)}
    >{t(`keepalive.settingCard.${action}`)}</button>
  );

  return (
    <div style={{ border: "1px solid rgba(239, 68, 68, 0.4)", borderRadius: 8, padding: 12 }}>
      <strong>{interaction.title}</strong>
      {outcome ? (
        <p role="status">
          {t(`keepalive.settingCard.outcome.${outcome}`, { setting: String(payload.setting ?? "") })}
        </p>
      ) : (
        <>
          {payload.kind === "exec" ? <p>{t("keepalive.settingCard.execChanged")}</p> : (
            <SettingValues oldValue={String(payload.oldValue ?? "")} newValue={String(payload.newValue ?? "")} />
          )}
          <p>{t("keepalive.settingCard.cardHint")}</p>
        </>
      )}
      {failed && <p role="alert">{t("keepalive.settingCard.cardError")}</p>}
      {(!outcome || failed) && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
          {!outcome && (payload.kind === "exec" ? decision("accept", true) : (
            <>
              {decision("keep", true)}
              {decision("revert", false)}
            </>
          ))}
          <button type="button" className="orch-btn" disabled={busy} onClick={() => void answer("later")}>
            {t("keepalive.settingCard.later")}
          </button>
        </div>
      )}
    </div>
  );
}

function SettingValues({ oldValue, newValue }: { oldValue: string; newValue: string }) {
  const { values } = useSettings();
  const t = createT(resolveLang(values?.language));
  const truncate = (value: string) => value.length > 1200 ? value.slice(0, 1200) + "…" : value || "—";
  return (
    <div style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap", maxHeight: 160, overflowY: "auto" }}>
      <div><b>{t("keepalive.settingCard.old")}</b> <code>{truncate(oldValue)}</code></div>
      <div><b>{t("keepalive.settingCard.new")}</b> <code>{truncate(newValue)}</code></div>
    </div>
  );
}

type SettingConfirmationItem = {
  id: number;
  kind: "critical" | "exec";
  setting: string;
  oldDisplay: string;
  newDisplay: string;
  createdAt: number;
  confirmToken?: string;
};

function SettingConfirmationsSection() {
  const rpc = useRpc<Contract>();
  const { values } = useSettings();
  const lang = resolveLang(values?.language);
  const t = createT(lang);
  const [items, setItems] = useState<SettingConfirmationItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<"loadError" | "refused" | "stale" | null>(null);

  useEffect(() => {
    let alive = true;
    void rpc.call("listSettingConfirmations", {}).then((result) => {
      if (alive) setItems(result.items);
    }).catch(() => {
      if (alive) setError("loadError");
    }).finally(() => {
      if (alive) setBusy(false);
    });
    return () => { alive = false; };
  }, [rpc, refresh]);

  const decide = async (item: SettingConfirmationItem, action: "keep" | "revert" | "accept") => {
    setBusy(true);
    setError(null);
    try {
      const result = await rpc.call("confirmSettingChange", {
        id: item.id, action, confirmToken: item.confirmToken,
      });
      if (!result.ok) setError("stale");
    } catch {
      setError("refused");
    } finally {
      setRefresh((n) => n + 1);
    }
  };

  return (
    <section>
      <h3>{t("keepalive.settingCard.section")}</h3>
      <button type="button" className="orch-btn" disabled={busy} onClick={() => {
        setBusy(true);
        setError(null);
        setRefresh((n) => n + 1);
      }}>{t("keepalive.settingCard.refresh")}</button>
      {error && <p role="alert">{t(`keepalive.settingCard.${error}`)}</p>}
      {items?.length === 0 && <p>{t("keepalive.settingCard.empty")}</p>}
      {items?.map((item) => (
        <article key={item.id} style={{ borderBottom: "1px solid rgba(128, 128, 128, .35)", padding: "12px 0" }}>
          <strong style={{ overflowWrap: "anywhere" }}>{item.setting}</strong>{" · "}
          <time dateTime={new Date(item.createdAt).toISOString()}>
            {new Date(item.createdAt).toLocaleString(lang)}
          </time>
          {item.kind === "exec" ? (
            <p>{t("keepalive.settingCard.execChanged")}</p>
          ) : <SettingValues oldValue={item.oldDisplay} newValue={item.newDisplay} />}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
            {item.kind === "exec" ? (
              <button type="button" className="orch-btn orch-btn--primary" disabled={busy} onClick={() => void decide(item, "accept")}>
                {t("keepalive.settingCard.accept")}
              </button>
            ) : (
              <>
                <button type="button" className="orch-btn orch-btn--primary" disabled={busy} onClick={() => void decide(item, "keep")}>
                  {t("keepalive.settingCard.keep")}
                </button>
                <button type="button" className="orch-btn" disabled={busy} onClick={() => void decide(item, "revert")}>
                  {t("keepalive.settingCard.revert")}
                </button>
              </>
            )}
          </div>
        </article>
      ))}
    </section>
  );
}

/** §24.1 п.2 под §23: заявка live-checkout — применить или отклонить. */
function LiveCheckoutApprovalCard(props: PluginPendingInteractionProps) {
  const { interaction, submit } = props;
  const payload = (interaction.payload || {}) as Record<string, unknown>;
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (action: "approve" | "reject") => {
    setBusy(action);
    try {
      await submit({ action });
    } catch {
      setBusy(null);
    }
  };
  const btn = {
    background: "rgba(128,128,128,.2)",
    color: "inherit",
    border: "1px solid rgba(128,128,128,.4)",
    borderRadius: 4,
    padding: "4px 10px",
    cursor: "pointer",
  } as const;
  return (
    <div
      style={{
        border: "1px solid rgba(234, 179, 8, 0.4)",
        borderRadius: 8,
        padding: 12,
        margin: "8px 0",
        background: "rgba(234, 179, 8, 0.05)",
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 6 }}>
        {interaction.title ||
          `Перевести живые плагины на ${String(payload.liveDir ?? "")}?`}
      </div>
      <div style={{ fontSize: 12, opacity: 0.8 }}>
        заявка {String(payload.requestId ?? "")} · проект {String(payload.projectId ?? "")} · ветка{" "}
        {String(payload.targetBranch ?? "")}
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button type="button" disabled={busy !== null} onClick={() => act("approve")} style={btn}>
          {busy === "approve" ? "..." : "Применить"}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => act("reject")} style={btn}>
          {busy === "reject" ? "..." : "Отклонить"}
        </button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "orchestrator-role",
    scopes: ["new-thread", "thread"],
    actions: [
      { id: "role-menu", component: RoleApprovalMenu },
    ],
  });

  app.slots.pendingInteraction({
    id: "orchestrator-owner-gate",
    component: OwnerGateCard,
  });

  app.slots.settingsSection({
    id: "orchestrator-setting-confirmations",
    component: SettingConfirmationsSection,
  });
  app.slots.pendingInteraction({
    id: "orchestrator-settings-alert",
    component: CriticalSettingsAlertCard,
  });

  app.slots.pendingInteraction({
    id: "orchestrator-live-checkout",
    component: LiveCheckoutApprovalCard,
  });
});

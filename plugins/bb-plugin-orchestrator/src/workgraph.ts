/**
 * Orchestrator r34 task work graph (§27, §28, §32 and ADR-0032).
 * Slice 5a: task_queue, task_transitions, CAS transitions, workGraph modes,
 * queue CLI commands (enqueue, dequeue, defer, reject, resume, approve,
 * release-note, run-queue) and owner-only guards.
 */
import { createHash } from "node:crypto";
import fs, { existsSync, readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrchestratorError } from "./errors.js";
import {
  policyLoadRefusalError,
  type ProjectPolicyLoad,
} from "./project-config.js";
import type { CmdRunner } from "./cmd.js";
import { createBbCli, type BbCli } from "./bb-cli.js";
import type {
  ConfirmationMode,
  DelegationStore,
  DelegationRow,
  TaskLevel,
  TaskNode,
  TaskQueueRow,
  TaskRoute,
  TaskStatus,
  TaskTransitionRow,
} from "./store.js";
import {
  ACTIVE_ALARM_NODES,
  PASSIVE_ALARM_STATUSES,
  normalizeTaskKey,
} from "./store.js";
import { canonicalizeFuturePath, verdictDetailsInBody } from "./release.js";
import {
  verifySpecBeforeCodeGate,
  resolveExecutorBaseSha,
  resolvePresetBaseBranch,
  resolveSpecGateBase,
  presetForLevel,
  resolveTaskSpecContract,
  parseContractFromText,
  resolveEffectiveApprovalMode,
  inspectSpecReviewRange,
  resolveHasSpecPath,
  resolveSpecContractBaseline,
  computeSpecDriftPaths,
  isRealResultSha,
  findVerifiedCodeTip,
  collectSpecPostCodeEvidence,
  reviewedContractPaths,
  isDocOrSpecPath,
  splitDocPaths,
  isShaMatch,
  type SpecContract,
} from "./spec-gate.js";
import {
  checkRouteLimits,
  type RouteLimitsCheckResult,
} from "./route-limits.js";
import {
  verifySpecReferences,
  type SpecReferenceCheckResult,
} from "./spec-check.js";
import { readLinkedTaskProjectId, readPresetSnapshotForAdmission } from "./delegate.js";
import {
  canHealTaskProjectHistory,
  formatProjectMismatchWarning,
  healTaskProjectSafe,
  taskQueueProjectId,
  workingTaskProject,
  type ConfirmedTaskProject,
} from "./task-project.js";
import {
  isZeroLeakRefusal,
  matchesConfidentialPaths,
  parseZeroLeakPrivacy,
  type ZeroLeakExecutionMode,
  type ZeroLeakPrivacy,
} from "./zero-leak-gate.js";
import { sandboxAdmission } from "./zero-leak-sandbox.js";
import { resolveTouchesConfidentialPaths } from "./zero-leak-touch.js";
import { normalizeMergeBaseBranchName } from "./delegate-base.js";
import type { PluginCliContext } from "@get-bb/plugin-sdk";
import { T_RU, type T } from "./i18n/index.js";
import {
  DEFAULT_ACCEPTANCE_DIR,
  normalizeAcceptanceDir,
  type ResolvedProject,
} from "./release-config.js";
import {
  getNodeTimeoutSeconds,
  getNodeMaxRetries,
  pickVerifiedRoute,
  resolveMaxReviewRounds,
  type PolicyLoad,
  type Policy,
  type PolicyChecksConfig,
} from "./policy.js";
import {
  recoverSpecAmendState,
  specAmendNextStep,
} from "./spec-amend-recovery.js";
import {
  TRANSITION_TABLE,
  resolveTransition,
  extractCounters,
  type TransitionCounters,
  type TransitionEvent,
  type TransitionInput,
  type TransitionResolution,
  type TransitionRule,
} from "./transition-matrix.js";

export {
  recoverSpecAmendState,
  specAmendNextStep,
  TRANSITION_TABLE,
  resolveTransition,
  extractCounters,
  type TransitionCounters,
  type TransitionEvent,
  type TransitionInput,
  type TransitionResolution,
  type TransitionRule,
};

import {
  recordTaskNotEnqueued,
  recordClosedTaskAction,
  shadowFollow,
  isShadowAdopted,
  syncShadowTerminalStatuses,
  type TrackerStatusBatchFn,
  type TrackerStatusFn,
} from "./shadow-reconcile.js";
import {
  type WorkGraphMode,
  normalizeWorkGraphMode,
  parseWorkGraphProjects,
  resolveWorkGraphMode,
  computeEffectiveWorkGraphMode,
  shouldShowApprovalMenu,
} from "./workgraph-mode.js";

export {
  type WorkGraphMode,
  normalizeWorkGraphMode,
  parseWorkGraphProjects,
  resolveWorkGraphMode,
  computeEffectiveWorkGraphMode,
  shouldShowApprovalMenu,
};

/** §27.1: Computes deterministic branch name `bb/<KEY>-<slug>`. */
export function computeTaskBranch(
  taskKey: string,
  route: TaskRoute,
  title?: string,
): string | null {
  if (route === "research") return null;
  const keyLower = normalizeTaskKey(taskKey).toLowerCase();
  let slug = "";
  if (title) {
    slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (slug.length > 30) {
      slug = slug.slice(0, 30).replace(/-+$/, "");
    }
  }
  if (!slug) {
    slug = route;
  }
  return `bb/${keyLower}-${slug}`;
}

/** §29.3: Check if the caller is an owner (human), not an agent thread. */
export function isOwnerCalling(
  ctx?: PluginCliContext | { threadId?: string },
): boolean {
  if (ctx?.threadId && ctx.threadId.trim().length > 0) return false;
  if (process.env.BB_THREAD_ID && process.env.BB_THREAD_ID.trim().length > 0) {
    return false;
  }
  return true;
}

/** §29.3: Enforce owner-only execution. */
export function assertOwnerOnly(
  ctx?: PluginCliContext | { threadId?: string },
  message = "owner-only",
): void {
  if (!isOwnerCalling(ctx)) {
    throw new OrchestratorError("permission-denied", message);
  }
}

type WorkgraphProjectResolutionDeps = {
  project?: ResolvedProject | null;
  resolveProject?: (
    projectId: string,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
  resolveProjectForRepo?: (
    repoRoot: string,
    delegationProjectId?: string | null,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
};

async function resolveWorkgraphProject(
  task: Pick<TaskQueueRow, "project_id">,
  deps: WorkgraphProjectResolutionDeps,
  repoRoot?: string | null,
): Promise<ResolvedProject | null> {
  if (repoRoot && deps.resolveProjectForRepo) {
    try {
      return (
        (await Promise.resolve(
          deps.resolveProjectForRepo(repoRoot, task.project_id ?? null),
        )) ??
        deps.project ??
        null
      );
    } catch {
      return deps.project ?? null;
    }
  }
  if (task.project_id && deps.resolveProject) {
    try {
      return await Promise.resolve(deps.resolveProject(task.project_id));
    } catch {
      return null;
    }
  }
  return deps.project ?? null;
}

function resolveWorkgraphAcceptanceDir(
  project?: ResolvedProject | null,
  acceptanceDir?: string | null,
): string {
  return normalizeAcceptanceDir(
    acceptanceDir ?? project?.acceptanceDir ?? DEFAULT_ACCEPTANCE_DIR,
  );
}

/** Resolves the effective role for a level against policy or conventions (§2.3 / §27.3). */
export function resolveLevelRoleForWorkGraph(
  levelName: string | undefined,
  policy?: Policy | null,
): "executor" | "auditor" | "architect" | "researcher" | "spec" | "unknown" {
  if (!levelName) return "unknown";
  if (levelName === "architect") return "architect";
  if (levelName === "spec") return "spec";
  if (levelName === "research") return "researcher";

  if (policy) {
    const pLevel = policy.levels[levelName];
    if (pLevel?.role === "architect") return "architect";
    if (pLevel?.role === "auditor") return "auditor";
    if (pLevel?.role === "researcher") return "researcher";
    if (pLevel?.role === "executor") return "executor";

    if (policy.reviewByLevel) {
      if (Object.values(policy.reviewByLevel).includes(levelName)) {
        return "auditor";
      }
    }
  }

  // Fallback heuristics when policy level has no explicit role
  if (
    levelName === "review" ||
    levelName.startsWith("review-") ||
    levelName.endsWith("-review") ||
    levelName.includes("review")
  ) {
    return "auditor";
  }
  return "executor";
}

/** Matches task node against level and policy role (§27.3 / §32). */
export function matchesNodeLevel(
  node: TaskNode,
  levelName: string | undefined,
  policy?: Policy | null,
): boolean {
  if (!levelName) return false;
  const role = resolveLevelRoleForWorkGraph(levelName, policy);

  switch (node) {
    case "code":
      return (
        role === "executor" &&
        levelName !== "architect" &&
        levelName !== "spec" &&
        levelName !== "research"
      );
    case "review":
    case "spec_review":
      return role === "auditor";
    case "design":
    case "design_check":
      return levelName === "architect" || role === "architect";
    case "spec":
      return levelName === "spec";
    case "research":
      return levelName === "research" || role === "researcher";
    default:
      return false;
  }
}

export interface TaskTrackerResult {
  task?: {
    projectId?: string | null;
    project?: { id?: string | null; linkedBbProjectId?: string | null } | null;
    [key: string]: unknown;
  } | null;
  projectId?: string | null;
  project?: { id?: string | null; linkedBbProjectId?: string | null } | null;
  [key: string]: unknown;
}

export interface TaskTrackerLike {
  getTask(taskKey: string):
    | Promise<TaskTrackerResult | null>
    | TaskTrackerResult
    | null;
}

export type TaskTrackerOrOptions =
  | TaskTrackerLike
  | {
      tracker?: TaskTrackerLike | null;
      bbCli?: BbCli | null;
      cmd?: CmdRunner | null;
      onConflict?: "recover" | "refuse";
      heal?: boolean;
      log?: { warn?: (msg: string) => void };
    }
  | null;

function extractProjectIdFromRecord(res: any): string | null {
  if (!res || typeof res !== "object") return null;
  const taskObj = res.task ?? res;
  const projObj = res.project ?? taskObj.project;
  const pid =
    projObj?.linkedBbProjectId ??
    taskObj.projectId ??
    projObj?.id;
  if (typeof pid === "string" && pid.trim()) {
    return pid.trim();
  }
  return null;
}

/**
 * §32.2 п.2 (PLUG-395): Task Project Resolution:
 * 1) task_queue: project_id column (or payload.project_id);
 * 2) delegations: project_id column from active delegation in-flight;
 * 3) tracker: metadata query via tracker API bb tasks / tracker.getTask(taskKey) -> task.projectId;
 * 4) conflict resolution: if trackerPid !== donePid:
 *    - onConflict === "refuse" throws task-project-conflict;
 *    - onConflict === "recover" (default) logs warning; if heal === true, heals historical rows in delegations;
 * 5) delegations: historical completed delegation fallback if tracker unavailable.
 */
export async function resolveTaskProjectId(
  store: DelegationStore,
  taskKey: string,
  options?: TaskTrackerOrOptions,
): Promise<string | null> {
  const key = normalizeTaskKey(taskKey);

  // 1) task_queue: project_id column or payload.project_id
  const task = store.getTask(key);
  if (task) {
    if (task.project_id && task.project_id.trim()) {
      return task.project_id.trim();
    }
    const payload = parsePayload(task.payload);
    if (typeof payload.project_id === "string" && payload.project_id.trim()) {
      return payload.project_id.trim();
    }
  }

  // 2) delegations: active delegation in-flight strictly wins
  const active = store.activeByTaskKey?.(key);
  if (active?.project_id && active.project_id.trim()) {
    return active.project_id.trim();
  }

  // Check for historical non-active delegation across all terminal statuses
  const TERMINAL_STATUSES = new Set([
    "done",
    "failed",
    "cancelled",
    "reissued",
    "stalled",
    "quota",
  ]);
  const done = store.latestDoneResultByTask?.(key);
  let donePid = done?.project_id?.trim();
  if (!donePid) {
    const all = store.delegationsByTask?.(key);
    if (all && all.length > 0) {
      for (const d of all) {
        if (TERMINAL_STATUSES.has(d.status) && d.project_id && d.project_id.trim()) {
          donePid = d.project_id.trim();
          break;
        }
      }
    }
  }

  // 3) tracker: metadata via tracker API bb tasks / tracker.getTask(taskKey)
  let tracker: TaskTrackerLike | undefined | null;
  let bbCli: BbCli | undefined | null;
  let cmd: CmdRunner | undefined | null;
  let onConflict: "recover" | "refuse" | undefined;
  let heal: boolean | undefined;
  let log: { warn?: (msg: string) => void } | undefined;
  if (options) {
    if ("getTask" in options && typeof (options as any).getTask === "function") {
      tracker = options as TaskTrackerLike;
    } else {
      const opts = options as {
        tracker?: TaskTrackerLike | null;
        bbCli?: BbCli | null;
        cmd?: CmdRunner | null;
        onConflict?: "recover" | "refuse";
        heal?: boolean;
        log?: { warn?: (msg: string) => void };
      };
      tracker = opts.tracker;
      bbCli = opts.bbCli;
      cmd = opts.cmd;
      onConflict = opts.onConflict;
      heal = opts.heal;
      log = opts.log;
    }
  }

  let trackerPid: string | null = null;
  if (tracker) {
    try {
      const res = await tracker.getTask(key);
      trackerPid = extractProjectIdFromRecord(res);
    } catch {}
  } else if (bbCli) {
    try {
      const res = await bbCli.run(["tasks", "show", key, "--json"], { timeoutMs: 10_000 });
      if (res.exitCode === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        trackerPid = extractProjectIdFromRecord(parsed);
      }
    } catch {}
  } else if (cmd) {
    try {
      const res = await cmd.run("bb", ["tasks", "show", key, "--json"], { timeoutMs: 10_000 });
      if (res.exitCode === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        trackerPid = extractProjectIdFromRecord(parsed);
      }
    } catch {}
  } else if (typeof process !== "undefined" && process.env?.PATH) {
    try {
      const defaultCli = createBbCli();
      const res = await defaultCli.run(["tasks", "show", key, "--json"], { timeoutMs: 10_000 });
      if (res.exitCode === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        trackerPid = extractProjectIdFromRecord(parsed);
      }
    } catch {}
  }

  // Conflict handling: historical done delegation vs tracker
  if (trackerPid) {
    if (donePid && donePid !== trackerPid) {
      if (onConflict === "refuse") {
        throw new OrchestratorError(
          "task-project-conflict",
          `task-project-conflict: задача ${key} имеет проект ${donePid} в истории завершённых делегирований, но трекер задач указывает проект ${trackerPid}`,
          `Укажите проект задачи явно или поставьте задачу в очередь через bb orchestrator enqueue`,
        );
      }
      // Standard recovery: tracker is the authoritative system of record
      log?.warn?.(
        `orchestrator: task ${key} project conflict: historical delegation has ${donePid}, tracker has ${trackerPid}; recovering to tracker project ${trackerPid}`,
      );
      if (heal) {
        try {
          store.healTaskProject?.(key, trackerPid);
        } catch {}
      }
    }
    return trackerPid;
  }

  if (donePid) {
    return donePid;
  }

  return null;
}

export interface DirectActionOptions {
  command?: "delegate" | "merge" | "release";
  /** §32.5.1 (PLUG-398): проверка без действия (`merge --dry-run`) — в shadow ничего не пишет */
  dryRun?: boolean;
  /** id делегирования действия — в payload строки `closed-task-action` (§32.5.4 п. 3) */
  delegationId?: number | null;
  level?: string;
  route?: string;
  actor?: string;
  policy?: Policy | null;
  /** §41.7: optional sync per-project policy lookup for project-scoped spec/review rules. */
  policyForProject?: (projectId?: string | null) => Policy | null;
  projectId?: string | null;
  /** custom-roles §12.1 п.4: pre-resolved canonical task project. When the
   * key is present (even null), do not resolve the project again. */
  resolvedProjectId?: string | null;
  projectsMap?: Record<string, WorkGraphMode>;
  getWorkGraphMode?: (projectId?: string | null) => WorkGraphMode;
  tracker?: TaskTrackerLike | null;
  bbCli?: BbCli | null;
  cmd?: CmdRunner | null;
  log?: { warn?: (msg: string) => void; info?: (msg: string) => void };
}

/** §32 п.1 + §32.2 (PLUG-361): In strict mode, blocks direct delegate, merge, release. In shadow mode, logs mirror audit. In off mode, silent. */
export async function assertGraphAllowsDirectAction(
  store: DelegationStore,
  taskKey: string,
  mode: WorkGraphMode | ((projectId?: string | null) => WorkGraphMode),
  action?: DirectActionOptions,
): Promise<void> {
  const key = normalizeTaskKey(taskKey);

  // 1. Determine global mode
  const globalMode: WorkGraphMode =
    typeof mode === "function" ? mode(undefined) : normalizeWorkGraphMode(mode);

  // 2. Resolve task projectId using 3-step order — unless the caller
  // already resolved it from the canonical task key (custom-roles §12.1).
  const projectId = action && "resolvedProjectId" in action
    ? action.resolvedProjectId ?? null
    : await resolveTaskProjectId(store, key, {
        tracker: action?.tracker,
        bbCli: action?.bbCli,
        cmd: action?.cmd,
        log: action?.log,
      });

  let effectiveMode: WorkGraphMode;
  if (!projectId) {
    effectiveMode = globalMode;
    const warnMsg = `orchestrator: task ${key} project undetermined; falling back to global workGraph mode (${globalMode})`;
    if (action?.log?.warn) {
      action.log.warn(warnMsg);
    } else {
      console.warn(warnMsg);
    }
  } else {
    if (typeof mode === "function") {
      effectiveMode = mode(projectId);
    } else if (action?.getWorkGraphMode) {
      effectiveMode = action.getWorkGraphMode(projectId);
    } else if (action?.projectsMap) {
      effectiveMode = resolveWorkGraphMode(
        projectId,
        globalMode,
        action.projectsMap,
      );
    } else {
      effectiveMode = globalMode;
    }
  }

  // 3. Complete silence for 'off' mode: 0 transitions, 0 queue rows (§32.2 п. 3)
  if (effectiveMode === "off") {
    return;
  }

  // 4. §32.5.1 (PLUG-398): shadow. Приём и следование зеркала пишутся ПОСЛЕ
  // действия (shadowObserveDelegate/Merge/Release); здесь — только служебная
  // запись `task-not-enqueued` для действий, которые приём не покрывает:
  // ручные merge/release по задаче вне очереди и раздачи без определённого
  // проекта (§32.5.1 п. 6).
  if (effectiveMode === "shadow") {
    try {
      const command = action?.command ?? "delegate";
      // §32.5.1 п. 1: release-audit — полное молчание (0 строк, включая
      // task-not-enqueued), даже при неопределённом проекте.
      if (command === "delegate" && action?.level === "release-audit") return;
      // `merge --dry-run` — не действие: строки не пишутся.
      if (action?.dryRun) return;
      // Единственное место записи `task-not-enqueued` для merge/release вне
      // очереди: наблюдатель после действия её не дублирует.
      const task = store.getTask(key);
      if (!task && (command !== "delegate" || !projectId)) {
        recordTaskNotEnqueued(store, key, command, projectId);
      } else if (
        task &&
        command !== "delegate" &&
        (task.status === "done" || task.status === "cancelled")
      ) {
        // §32.5.4 п. 3: merge/release по закрытой записи её не переоткрывают
        // ни в каком случае — одна строка `closed-task-action` на действие;
        // раздачу решает наблюдатель после действия по статусу трекера.
        recordClosedTaskAction(store, key, command, {
          delegationId: action?.delegationId ?? null,
          projectId,
        });
      }
    } catch {
      // Silent isolation: shadow audit must never break manual coordinator actions
    }
    return;
  }

  // 5. In strict mode, block direct delegate, merge, release outside queue
  if (effectiveMode === "strict") {
    const task = store.getTask(key);
    if (!task) {
      throw new OrchestratorError(
        "graph-required",
        `задача ${key} не зарегистрирована в очереди графа; поставь задачу через bb orchestrator enqueue ${key}`,
      );
    }
    if (task.status === "done") {
      throw new OrchestratorError(
        "graph-managed",
        `задача ${key} завершена (done); для повторной доработки выполни bb orchestrator enqueue ${key}`,
      );
    }

    // §32.1 п.1, §31.9 п.5 (r34.18 / PLUG-441): исключение восстановления узла spec
    // Прямой delegate <KEY> --level spec в strict разрешён исключительно при одновременном выполнении условий:
    // task.node === 'spec', task.status === 'running' и нет активного делегирования (!store.hasActiveDelegation(key)).
    const command = action?.command ?? "delegate";
    if (
      command === "delegate" &&
      action?.level === "spec" &&
      task.node === "spec" &&
      task.status === "running" &&
      !store.hasActiveDelegation(key)
    ) {
      return;
    }

    throw new OrchestratorError(
      "graph-managed",
      `задача ${key} управляется графом (текущее состояние: node=${task.node}, status=${task.status}). Прямой вызов запрещён; продвижение выполняется конвейером run-queue`,
    );
  }
}

/** §32 п.2: Checks branch clean / merged state, or archives on force reset. */
export async function checkAndPrepareTaskBranch(
  cmd: CmdRunner,
  repoRoot: string,
  branch: string,
  taskKey: string,
  mergeBaseBranch: string,
  forceResetBranch: boolean,
  prNumber?: number,
): Promise<{ ok: boolean; action: string }> {
  const normKey = normalizeTaskKey(taskKey).toUpperCase();
  const localRes = await cmd.run(
    "git",
    ["rev-parse", "--verify", `refs/heads/${branch}`],
    { cwd: repoRoot },
  );
  const localExists = localRes.exitCode === 0;
  const localSha = localExists ? localRes.stdout.trim() : null;

  const lsRemote = await cmd.run(
    "git",
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    { cwd: repoRoot },
  );
  if (lsRemote.exitCode !== 0) {
    throw new OrchestratorError(
      "git-failed",
      `не удалось проверить удалённую ветку origin/${branch}: ${lsRemote.stderr}`,
    );
  }
  const remoteExists = lsRemote.stdout.trim().length > 0;
  let remoteSha: string | null = null;

  if (!localExists && !remoteExists) {
    return { ok: true, action: "clean" };
  }

  if (remoteExists) {
    const fetchRes = await cmd.run(
      "git",
      ["fetch", "origin", `refs/heads/${branch}`],
      { cwd: repoRoot },
    );
    if (fetchRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось выполнить fetch для ветки origin/${branch}: ${fetchRes.stderr}`,
      );
    }
    const revRemote = await cmd.run(
      "git",
      ["rev-parse", "--verify", `refs/remotes/origin/${branch}`],
      { cwd: repoRoot },
    );
    if (revRemote.exitCode === 0 && revRemote.stdout.trim()) {
      remoteSha = revRemote.stdout.trim();
    } else {
      remoteSha = lsRemote.stdout.trim().split(/\s+/)[0] ?? null;
    }
    if (!remoteSha) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось определить sha удалённой ветки origin/${branch}`,
      );
    }
  }

  // Check if tips are ancestors of origin/<mergeBaseBranch> or confirmed via PR (§32 п.2)
  const targetRef = `origin/${mergeBaseBranch}`;
  const targetCheck = await cmd.run(
    "git",
    ["rev-parse", "--verify", targetRef],
    { cwd: repoRoot },
  );
  if (targetCheck.exitCode !== 0) {
    throw new OrchestratorError(
      "git-failed",
      `базовая ветка ${targetRef} не найдена в репозитории`,
    );
  }

  const isShaMerged = async (sha: string): Promise<boolean> => {
    // Condition a: sha is an ancestor of origin/<mergeBaseBranch>
    const anc = await cmd.run(
      "git",
      ["merge-base", "--is-ancestor", sha, targetRef],
      { cwd: repoRoot },
    );
    if (anc.exitCode === 0) {
      return true;
    }

    // Condition b: found PR for this branch (by prNumber or head branch) with state === MERGED (§32 п.2)
    let prData: { state?: string; mergedAt?: string | null; headRefOid?: string } | null = null;
    if (prNumber) {
      const prRes = await cmd.run(
        "gh",
        ["pr", "view", String(prNumber), "--json", "state,mergedAt,headRefOid"],
        { cwd: repoRoot },
      );
      if (prRes.exitCode === 0) {
        try {
          prData = JSON.parse(prRes.stdout);
        } catch {}
      }
    }
    if (!prData) {
      const listRes = await cmd.run(
        "gh",
        [
          "pr",
          "list",
          "--head",
          branch,
          "--state",
          "all",
          "--limit",
          "1",
          "--json",
          "state,mergedAt,headRefOid",
        ],
        { cwd: repoRoot },
      );
      if (listRes.exitCode === 0) {
        try {
          const arr = JSON.parse(listRes.stdout);
          if (Array.isArray(arr) && arr.length > 0) {
            prData = arr[0];
          }
        } catch {}
      }
    }

    if (
      prData &&
      (prData.state?.toUpperCase() === "MERGED" || Boolean(prData.mergedAt))
    ) {
      const headOid = prData.headRefOid;
      if (headOid) {
        if (sha === headOid) return true;
        const prAnc = await cmd.run(
          "git",
          ["merge-base", "--is-ancestor", sha, headOid],
          { cwd: repoRoot },
        );
        if (prAnc.exitCode === 0) return true;
      }
    }

    return false;
  };

  let localMerged = true;
  if (localExists && localSha) {
    localMerged = await isShaMerged(localSha);
  }

  let remoteMerged = true;
  if (remoteExists && remoteSha) {
    remoteMerged = await isShaMerged(remoteSha);
  }

  if (localMerged && remoteMerged) {
    if (localExists) {
      const del = await cmd.run("git", ["branch", "-D", branch], { cwd: repoRoot });
      if (del.exitCode !== 0) {
        throw new OrchestratorError(
          "git-failed",
          `не удалось удалить локальную ветку ${branch}: ${del.stderr}`,
        );
      }
    }
    if (remoteExists) {
      const delRemote = await cmd.run(
        "git",
        ["push", "origin", "--delete", branch],
        { cwd: repoRoot },
      );
      if (delRemote.exitCode !== 0) {
        throw new OrchestratorError(
          "git-failed",
          `не удалось удалить ветку в origin: ${delRemote.stderr}`,
        );
      }
    }
    return { ok: true, action: "deleted-merged" };
  }

  if (!forceResetBranch) {
    throw new OrchestratorError(
      "unmerged-branch-exists",
      `прошлая ветка задачи ${branch} не влита в целевую ветку; укажи флаг --force-reset-branch для принудительного архивирования и пересоздания`,
    );
  }

  const ts = Date.now();
  if (localExists && localSha) {
    const tagRes = await cmd.run(
      "git",
      ["tag", `archive/${normKey}-force-reset-${ts}`, localSha],
      { cwd: repoRoot },
    );
    if (tagRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось создать архивный тег для ветки ${branch}: ${tagRes.stderr}`,
      );
    }
    const delRes = await cmd.run("git", ["branch", "-D", branch], { cwd: repoRoot });
    if (delRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось удалить локальную ветку ${branch}: ${delRes.stderr}`,
      );
    }
  }

  if (remoteExists && remoteSha) {
    const remoteDiffers =
      !localSha ||
      (
        await cmd.run(
          "git",
          ["merge-base", "--is-ancestor", remoteSha, localSha],
          { cwd: repoRoot },
        )
      ).exitCode !== 0;

    if (remoteDiffers) {
      const remTag = await cmd.run(
        "git",
        [
          "tag",
          `archive/${normKey}-remote-force-reset-${ts}`,
          remoteSha,
        ],
        { cwd: repoRoot },
      );
      if (remTag.exitCode !== 0) {
        throw new OrchestratorError(
          "git-failed",
          `не удалось создать архивный тег для удалённой ветки ${branch}: ${remTag.stderr}`,
        );
      }
    }
    const pushDel = await cmd.run(
      "git",
      ["push", "origin", "--delete", branch],
      { cwd: repoRoot },
    );
    if (pushDel.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось удалить удалённую ветку ${branch}: ${pushDel.stderr}`,
      );
    }
  }

  return { ok: true, action: "force-reset-archived" };
}

/** §28.1: Archives branch to tag and deletes it for dequeue. */
export async function archiveAndCleanupTaskBranch(
  cmd: CmdRunner,
  repoRoot: string,
  branch: string | null,
  taskKey: string,
  store?: DelegationStore,
): Promise<void> {
  if (!branch) return;
  const normKey = normalizeTaskKey(taskKey).toUpperCase();
  const ts = Date.now();

  const localRes = await cmd.run(
    "git",
    ["rev-parse", "--verify", `refs/heads/${branch}`],
    { cwd: repoRoot },
  );
  if (localRes.exitCode === 0) {
    const localSha = localRes.stdout.trim();
    const tagRes = await cmd.run(
      "git",
      ["tag", `archive/${normKey}-cancelled-${ts}`, localSha],
      { cwd: repoRoot },
    );
    if (tagRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось создать архивный тег для ветки ${branch}: ${tagRes.stderr}`,
      );
    }
    const delRes = await cmd.run("git", ["branch", "-D", branch], { cwd: repoRoot });
    if (delRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось удалить локальную ветку ${branch}: ${delRes.stderr}`,
      );
    }
  }

  const lsRemote = await cmd.run(
    "git",
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    { cwd: repoRoot },
  );
  if (lsRemote.exitCode !== 0) {
    throw new OrchestratorError(
      "git-failed",
      `не удалось проверить удалённую ветку origin/${branch}: ${lsRemote.stderr}`,
    );
  }
  if (lsRemote.stdout.trim().length > 0) {
    const fetchRes = await cmd.run(
      "git",
      ["fetch", "origin", `refs/heads/${branch}`],
      { cwd: repoRoot },
    );
    if (fetchRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `не удалось выполнить fetch для ветки origin/${branch}: ${fetchRes.stderr}`,
      );
    }
    const revRemote = await cmd.run(
      "git",
      ["rev-parse", "--verify", `refs/remotes/origin/${branch}`],
      { cwd: repoRoot },
    );
    const remoteSha =
      (revRemote.exitCode === 0 ? revRemote.stdout.trim() : null) ||
      lsRemote.stdout.trim().split(/\s+/)[0];
    if (remoteSha) {
      const remTag = await cmd.run(
        "git",
        [
          "tag",
          `archive/${normKey}-remote-cancelled-${ts}`,
          remoteSha,
        ],
        { cwd: repoRoot },
      );
      if (remTag.exitCode !== 0) {
        throw new OrchestratorError(
          "git-failed",
          `не удалось создать архивный тег для удалённой ветки ${branch}: ${remTag.stderr}`,
        );
      }
      const pushDel = await cmd.run(
        "git",
        ["push", "origin", "--delete", branch],
        { cwd: repoRoot },
      );
      if (pushDel.exitCode !== 0) {
        throw new OrchestratorError(
          "git-failed",
          `не удалось удалить удалённую ветку ${branch}: ${pushDel.stderr}`,
        );
      }
    }
  }

  const releaseWtPath = path.join(repoRoot, `wt/release/${taskKey}`);
  const canonicalReleaseWtPath = await canonicalizeFuturePath(releaseWtPath);
  if (
    !store?.hasRunningCheckForCwd(releaseWtPath, canonicalReleaseWtPath) &&
    !store?.hasPendingReleaseCopyRestore(canonicalReleaseWtPath)
  ) {
    await cmd
      .run("git", ["worktree", "remove", "--force", `wt/release/${taskKey}`], {
        cwd: repoRoot,
      })
      .catch(() => {});
  }
  await cmd
    .run("git", ["worktree", "remove", "--force", `wt/sync/${taskKey}`], {
      cwd: repoRoot,
    })
    .catch(() => {});
}

// ── Command Handlers ──────────────────────────────────────────────────

export interface EnqueueCommandInput {
  taskKey: string;
  priority?: number;
  mode?: string;
  route?: string;
  level?: string;
  acceptance?: string;
  releaseNote?: string;
  dependsOn?: string;
  forceResetBranch?: boolean;
  /** §33.0 п.3 / Zero-Leak §5.2: `--privacy <normal|strict>` → `payload.privacy`. */
  privacy?: string;
  /** Repo-relative task files (`--attach`) matched against `confidentialPaths`. */
  attach?: string[];
}

export async function runEnqueue(
  input: EnqueueCommandInput,
  deps: {
    store: DelegationStore;
    cmd?: CmdRunner;
    bbCli?: BbCli;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    /** §49.2 п.6: authoritative tracker project confirmation (`confirmed` or `unlinked`). */
    confirmedProject: ConfirmedTaskProject;
    repoRoot?: string;
    mergeBaseBranch?: string | null;
    now?: () => number;
    hasChecksCommands?: boolean;
    approvalMode?: "auto" | "manual" | null;
    policy?: Policy;
    loadPolicyForProject?: (
      projectId: string | null | undefined,
    ) => Promise<ProjectPolicyLoad>;
    project?: ResolvedProject | null;
    resolveProject?: (
      projectId: string,
    ) => Promise<ResolvedProject | null> | ResolvedProject | null;
    resolveProjectForRepo?: (
      repoRoot: string,
      delegationProjectId?: string | null,
    ) => Promise<ResolvedProject | null> | ResolvedProject | null;
    acceptanceDir?: string;
    log?: { warn?: (msg: string) => void };
    runTddCheck?: (
      task: TaskQueueRow,
      acceptanceSha: string | null,
    ) => Promise<TddVerificationResult>;
  },
): Promise<{ ok: boolean; task: TaskQueueRow; reissued?: boolean }> {
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  const isOwner = isOwnerCalling(deps.ctx);
  const now = deps.now ? deps.now() : Date.now();
  const rawInputKey = normalizeTaskKey(input.taskKey);
  if (!rawInputKey) {
    throw new OrchestratorError(
      "invalid-arguments",
      "укажи ключ задачи: bb orchestrator enqueue <KEY> ...",
    );
  }
  const taskKey = normalizeTaskKey(deps.confirmedProject.taskKey || rawInputKey);
  const existing = deps.store.getTask(taskKey);

  // §49.2 п.6–7 + §41.4 п.3: derive working project via `workingTaskProject`
  // (never `resolveTaskProjectId` or `ctx.projectId`). `enqueue` skips tracker
  // project IDs on `confirmed` only when choosing mode/policy/repo copy.
  const working = workingTaskProject(deps.store, taskKey, deps.confirmedProject, {
    taskRow: existing,
    skipTrackerIdsOnConfirmed: true,
  });
  const knownProjectId: string | null = working.projectId;
  if (deps.confirmedProject.status === "confirmed" && working.mismatched && knownProjectId) {
    deps.log?.warn?.(
      formatProjectMismatchWarning(taskKey, knownProjectId, deps.confirmedProject.projectId),
    );
  }

  if (deps.loadPolicyForProject) {
    const pLoad = await deps.loadPolicyForProject(knownProjectId);
    if (!pLoad.policy) {
      if (
        pLoad.source === "project" ||
        pLoad.errors[0]?.path.startsWith("projectConfigs")
      ) {
        throw policyLoadRefusalError(pLoad);
      }
    } else {
      deps = { ...deps, policy: pLoad.policy };
    }
  }

  // §29.2 п.1 + §29.4: flag --mode restricted to owner
  if (input.mode !== undefined) {
    if (input.mode !== "auto" && input.mode !== "manual") {
      throw new OrchestratorError(
        "invalid-arguments",
        "флаг --mode принимает только auto или manual",
      );
    }
    if (!isOwner) {
      throw new OrchestratorError(
        "permission-denied",
        "owner-only: --mode flag is restricted to owner",
      );
    }
  }

  // §29.3 + §29.4: --acceptance restricted to owner
  if (!isOwner && input.acceptance !== undefined) {
    throw new OrchestratorError("permission-denied", "owner-only");
  }

  // §33.0 п.3: `--privacy` and `--attach` are validated before any write.
  const privacy = parseZeroLeakPrivacy(input.privacy);
  const attachPaths = input.attach ?? [];
  for (const path of attachPaths) {
    if (
      typeof path !== "string" || !path || path.startsWith("/") ||
      path.includes("..") || path.includes("\u0000") || path.endsWith("/")
    ) {
      throw new OrchestratorError("invalid-arguments", `attach-invalid: ${path}`);
    }
  }

  const validRoutes = ["feature", "fix", "docs", "simple", "research"];
  const route = (input.route ?? "feature") as TaskRoute;
  if (!validRoutes.includes(route)) {
    throw new OrchestratorError(
      "invalid-arguments",
      `недопустимый маршрут: ${input.route} (разрешены: ${validRoutes.join(", ")})`,
    );
  }

  // Priority validation
  let priority = 100;
  if (input.priority !== undefined) {
    if (typeof input.priority !== "number" || isNaN(input.priority)) {
      throw new OrchestratorError(
        "invalid-arguments",
        `некорректный приоритет: ${input.priority} (должно быть число)`,
      );
    }
    priority = input.priority;
  }

  // Route & level validation (§27.2)
  let level = input.level as TaskLevel | undefined;
  if (!level) {
    if (route === "docs") level = "spec";
    else if (route === "research") level = "research";
    else level = "complex";
  }

  const validLevels = [
    "complex",
    "high",
    "medium",
    "simple",
    "spec",
    "research",
    "architect",
  ];
  if (!validLevels.includes(level)) {
    throw new OrchestratorError(
      "invalid-arguments",
      `недопустимый уровень: ${input.level} (разрешены: ${validLevels.join(", ")})`,
    );
  }

  if (["feature", "fix", "simple"].includes(route)) {
    if (level === "spec" || level === "architect" || level === "research") {
      throw new OrchestratorError(
        "invalid-level",
        "узел code требует уровня с инструментами написания кода (роль executor)",
      );
    }
  }

  if (
    route === "docs" &&
    (level === "complex" || level === "architect" || level === "research")
  ) {
    throw new OrchestratorError(
      "invalid-level",
      `маршрут docs не поддерживает уровень ${level}`,
    );
  }

  if (route === "research" && level !== "research") {
    throw new OrchestratorError(
      "invalid-level",
      "маршрут research поддерживает только уровень research",
    );
  }

  // §34.7 (ADR-0037): Canonical approvalMode name; confirmation_mode is deprecated
  if ((input as any).confirmation_mode !== undefined) {
    if (deps.log?.warn) {
      deps.log.warn(
        "[orchestrator] confirmation-mode-deprecated: use approvalMode (--mode) instead",
      );
    } else {
      console.warn(
        "[orchestrator] confirmation-mode-deprecated: use approvalMode (--mode) instead",
      );
    }
    if (
      !input.mode &&
      ((input as any).confirmation_mode === "auto" ||
        (input as any).confirmation_mode === "manual")
    ) {
      input.mode = (input as any).confirmation_mode;
    }
  }

  // §29.3: Confirmation mode resolution
  // 1) Explicit flag --mode auto|manual passed by human (owner)
  // 2) If orchestrator.approvalMode project setting is set (non-null 'auto' | 'manual'), apply to all tasks
  // 3) Fallback when approvalMode is null:
  //    - human without --mode: 'manual' for feature, 'auto' for fix/simple/docs/research
  //    - agent (BB_THREAD_ID present): 'manual' for feature, 'auto' for fix/simple/docs/research
  let confirmationMode: ConfirmationMode;
  if (isOwner && (input.mode === "auto" || input.mode === "manual")) {
    confirmationMode = input.mode;
  } else if (deps.approvalMode === "auto" || deps.approvalMode === "manual") {
    confirmationMode = deps.approvalMode;
  } else {
    confirmationMode = route === "feature" ? "manual" : "auto";
  }

  // §49.2 п.6: when the task has a known project (`confirmed`, or `unlinked`
  // with a prior queue row project), `runEnqueue` requires `deps.repoRoot`
  // and refuses `no-repo` before reading acceptance, running git, or writing.
  let repoRoot: string;
  if (knownProjectId) {
    if (!deps.repoRoot || !deps.repoRoot.trim()) {
      throw new OrchestratorError(
        "no-repo",
        `не найден репозиторий проекта ${knownProjectId}`,
      );
    }
    repoRoot = deps.repoRoot;
  } else {
    repoRoot = deps.repoRoot ?? deps.ctx?.cwd ?? process.cwd();
  }
  const acceptanceInputCwd = deps.ctx?.cwd ?? process.cwd();

  // Acceptance contract reading
  let acceptanceText: string | null = null;
  if (input.acceptance) {
    const raw = input.acceptance.trim();
    const looksLikePath =
      !raw.includes("\n") &&
      (raw.startsWith("./") ||
        raw.startsWith("../") ||
        raw.startsWith("/") ||
        raw.startsWith("~/") ||
        /\.(md|txt|markdown|rst)$/i.test(raw));

    const candidatePath = path.resolve(acceptanceInputCwd, raw);
    if (existsSync(candidatePath)) {
      try {
        acceptanceText = readFileSync(candidatePath, "utf8");
      } catch (err) {
        throw new OrchestratorError(
          "acceptance-missing",
          `не удалось прочитать файл договора приёмки ${raw}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (looksLikePath) {
      throw new OrchestratorError(
        "acceptance-missing",
        `файл договора приёмки не найден: ${raw}`,
      );
    } else {
      acceptanceText = input.acceptance;
    }
  }

  if (existing) {
    if (existing.status !== "done" && existing.status !== "cancelled") {
      let existingPayload: Record<string, unknown> = {};
      try {
        if (existing.payload) existingPayload = JSON.parse(existing.payload);
      } catch {}
      const gateStage = existingPayload.gate_stage;

      // §31.5: for feature route OR at owner_gate pre_release, acceptance contract is immutable
      if (acceptanceText) {
        if (existing.route === "feature" || gateStage === "pre_release") {
          throw new OrchestratorError(
            "acceptance-contract-immutable",
            existing.route === "feature"
              ? "для маршрута feature договор формируется и изменяется исключительно архитектором на узле design через reject --target design"
              : "договор приёмки неизменяем на этапе pre_release",
          );
        }
      }

      // Check exception for owner updating acceptance at owner_gate (§31.5, §32 п.2, §34.5)
      if (
        (existing.route === "fix" || existing.route === "simple") &&
        existing.node === "owner_gate" &&
        (existing.status === "waiting_approval" || existing.status === "deferred") &&
        gateStage !== "pre_release" &&
        acceptanceText
      ) {
        existingPayload.acceptance_text = acceptanceText;
        delete existingPayload.previous_status;

        const taskProject = await resolveWorkgraphProject(existing, deps, repoRoot);
        const acceptanceDir = resolveWorkgraphAcceptanceDir(
          taskProject,
          deps.acceptanceDir,
        );
        let accSha = existing.acceptance_sha;
        if (existing.branch && deps.cmd) {
          try {
            accSha = await commitAcceptanceContract(
              deps.cmd,
              repoRoot,
              existing.branch,
              taskKey,
              acceptanceText,
              acceptanceDir,
            );
            deps.store.updateTask(taskKey, {
              acceptance_sha: accSha,
              branch: existing.branch,
            });
          } catch (e: any) {
            throw new OrchestratorError(
              "git-failed",
              `не удалось закоммитить обновлённый договор приёмки: ${e?.message ?? e}`,
            );
          }
        }

        // §34.5 (ADR-0037): TDD fail-first verification on owner_gate upon enqueue --acceptance
        if (accSha) {
          const tdd = deps.runTddCheck
            ? await deps.runTddCheck(existing, accSha)
            : await runTddFailFirstVerification(
                { cmd: deps.cmd, repoRoot, acceptanceDir },
                { ...existing, acceptance_sha: accSha, payload: JSON.stringify(existingPayload) },
                accSha,
                DEFAULT_ALLOWED_RUNNERS,
                deps.policy?.checks,
              );

          if (tdd.notRun) {
            throw new OrchestratorError(
              "tdd-check-not-run",
              `проверка договора не смогла запуститься: ${tdd.output}`,
            );
          }

          if (!tdd.failedAsExpected) {
            const vacuousTr = resolveTransition({
              route: existing.route,
              node: "owner_gate",
              status: existing.status,
              event: {
                type: "acceptance_vacuous",
                reason:
                  "acceptance-contract-vacuous: договор приёмки уже полностью проходит на неизменённом коде",
              },
              mode: existing.confirmation_mode,
              counters: extractCounters(existing),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, existing),
            });
            if (vacuousTr.allowed) {
              delete (existingPayload as any).queued_stalled;
              delete (existingPayload as any).queued_stalled_alarm_at;
              const updates: Partial<TaskQueueRow> = {
                acceptance_sha: accSha,
                deferred_by: null,
                deferred_reason: null,
                payload: JSON.stringify({
                  ...existingPayload,
                  ...(vacuousTr.action?.setPayload ?? {}),
                }),
              };
              if (vacuousTr.counterUpdates) {
                Object.assign(updates, vacuousTr.counterUpdates);
              }
              const res = deps.store.transitionTask(
                {
                  taskKey,
                  expectedNode: "owner_gate",
                  expectedStatus: existing.status,
                  toNode: vacuousTr.toNode,
                  toStatus: vacuousTr.toStatus,
                  actor: "machine:checks",
                  reason: vacuousTr.reason,
                  updates,
                  now,
                },
                now,
              );
              if (!res.ok) {
                throw new OrchestratorError(
                  "transition-failed",
                  "не удалось обновить договор приёмки",
                );
              }
              return { ok: true, task: res.task! };
            }
          }

          // §34.5 / Reviewer Б1-в: Record TDD verification outcome in task payload
          existingPayload.tdd_outcome = tdd.outcome;
          if (tdd.newTestFiles && tdd.newTestFiles.length > 0) {
            existingPayload.tdd_new_tests = tdd.newTestFiles;
          }
          if (tdd.commands && tdd.commands.length > 0) {
            existingPayload.tdd_commands = tdd.commands;
          }
          existingPayload.tdd_output = tdd.output;
          const checksRun = ((existingPayload.checks_run as Record<string, unknown>) || {});
          checksRun.tdd = {
            outcome: tdd.outcome,
            new_tests: tdd.newTestFiles ?? [],
            commands: tdd.commands ?? [],
            output: tdd.output,
          };
          existingPayload.checks_run = checksRun;
        }

        delete existingPayload.vacuous_contract;

        const resolution = resolveTransition({
          route: existing.route,
          node: "owner_gate",
          status: existing.status,
          event: {
            type: "owner_enqueue_acceptance",
            isOwner: true,
            acceptanceText,
          },
          mode: existing.confirmation_mode,
          counters: extractCounters(existing),
          gateStage:
            gateStage === "pre_code" || gateStage === "pre_release"
              ? gateStage
              : undefined,
        });
        if (!resolution.allowed) {
          throw new OrchestratorError(
            resolution.errorCode ?? "transition-failed",
            resolution.errorMessage ?? resolution.reason,
          );
        }

        const res = deps.store.transitionTask(
          {
            taskKey,
            expectedNode: "owner_gate",
            expectedStatus: existing.status,
            toNode: resolution.toNode,
            toStatus: resolution.toStatus,
            actor: "owner",
            reason: resolution.reason,
            updates: {
              payload: JSON.stringify(existingPayload),
              acceptance_sha: accSha,
              deferred_by: null,
              deferred_reason: null,
            },
            now,
          },
          now,
        );
        if (!res.ok) {
          throw new OrchestratorError(
            "transition-failed",
            "не удалось обновить договор приёмки",
          );
        }
        return { ok: true, task: res.task! };
      }

      if (existing.route === "feature" && input.acceptance !== undefined) {
        throw new OrchestratorError(
          "acceptance-contract-immutable",
          "для маршрута feature договор формируется и изменяется исключительно архитектором на узле design через reject --target design",
        );
      }

      throw new OrchestratorError(
        "task-already-enqueued",
        `задача ${taskKey} уже находится в очереди (текущее состояние: node=${existing.node}, status=${existing.status}); повторная постановка допустима только после завершения (status=done) либо отмены (status=cancelled)`,
      );
    }
  }

  // §31: acceptance-missing check for fix/simple routes on both new and re-enqueued tasks
  if (
    ["fix", "simple"].includes(route) &&
    !acceptanceText &&
    !deps.hasChecksCommands
  ) {
    throw new OrchestratorError(
      "acceptance-missing",
      "укажи --acceptance или настрой checks.commands проекта",
    );
  }

  // Branch calculation & git check
  let branch: string | null = null;
  if (route !== "research") {
    if (existing?.branch) {
      branch = existing.branch;
    } else {
      let taskTitle: string | undefined;
      if (deps.bbCli) {
        try {
          const res = await deps.bbCli.run(["tasks", "show", taskKey, "--json"]);
          if (res.exitCode === 0) {
            const data = JSON.parse(res.stdout);
            taskTitle = data.task?.title ?? data.title;
          }
        } catch {}
      }
      branch = computeTaskBranch(taskKey, route, taskTitle);
    }

    if (branch) {
      let prNumber: number | undefined;
      if (existing?.payload) {
        try {
          const p = JSON.parse(existing.payload);
          if (typeof p.pr_number === "number") prNumber = p.pr_number;
        } catch {}
      }
      if (deps.cmd) {
        await checkAndPrepareTaskBranch(
          deps.cmd,
          repoRoot,
          branch,
          taskKey,
          deps.mergeBaseBranch ?? "main",
          Boolean(input.forceResetBranch),
          prNumber,
        );
      }
    }
  }

  const dependsOn = input.dependsOn
    ? input.dependsOn.split(",").map((s) => s.trim()).filter(Boolean)
    : null;

  const payloadObj: Record<string, unknown> = {};
  if (acceptanceText) payloadObj.acceptance_text = acceptanceText;
  // §33.0 п.3: the queue keeps the privacy and the task files, so every
  // run-queue admission re-checks them; normal privacy adds no key.
  if (privacy === "strict") payloadObj.privacy = privacy;
  if (attachPaths.length) payloadObj.attach_paths = attachPaths;
  const payload = Object.keys(payloadObj).length ? JSON.stringify(payloadObj) : null;

  const queueStallMinutes =
    deps.policy?.timing?.queueStallMinutes ?? 30;
  const initialNodeAlarmAt = now + queueStallMinutes * 60_000;

  // §49.2 п.6 (r34.76–r34.77): never overwrite an already recorded queue row
  // project (including a legacy tracker project ID or `payload.project_id`).
  // Confirmed project is written only when creating a new row or resetting a
  // closed row whose project is empty.
  if (existing) {
    const existingRowProject = taskQueueProjectId(existing);
    const projectIdToWrite =
      existingRowProject ??
      (deps.confirmedProject.status === "confirmed"
        ? deps.confirmedProject.projectId
        : existing.project_id);
    const shouldHeal =
      deps.confirmedProject.status === "confirmed" &&
      projectIdToWrite === deps.confirmedProject.projectId &&
      canHealTaskProjectHistory(
        deps.store,
        taskKey,
        deps.confirmedProject.projectId,
      );
    // Reissue / reset
    const task = deps.store.resetTaskForEnqueue(
      {
        taskKey,
        projectId: projectIdToWrite,
        route,
        level,
        priority,
        dependsOn,
        confirmationMode,
        branch,
        releaseNote: input.releaseNote ?? null,
        payload,
        actor: isOwner ? "owner" : "coordinator",
      },
      now,
    );
    if (shouldHeal && deps.confirmedProject.status === "confirmed") {
      healTaskProjectSafe(
        deps.store,
        taskKey,
        deps.confirmedProject.projectId,
        deps.log,
      );
    }
    deps.store.updateTask(taskKey, { node_alarm_at: initialNodeAlarmAt });
    task.node_alarm_at = initialNodeAlarmAt;
    return { ok: true, task, reissued: true };
  }

  // New task insert
  const projectIdToWrite =
    deps.confirmedProject.status === "confirmed"
      ? deps.confirmedProject.projectId
      : "";
  const shouldHeal =
    deps.confirmedProject.status === "confirmed" &&
    projectIdToWrite === deps.confirmedProject.projectId &&
    canHealTaskProjectHistory(
      deps.store,
      taskKey,
      deps.confirmedProject.projectId,
    );
  const task = deps.store.insertTask(
    {
      taskKey,
      projectId: projectIdToWrite,
      coordinatorThreadId: deps.ctx.threadId ?? "",
      route,
      level,
      priority,
      dependsOn,
      confirmationMode,
      branch,
      releaseNote: input.releaseNote ?? null,
      payload,
      actor: isOwner ? "owner" : "coordinator",
    },
    now,
  );
  if (shouldHeal && deps.confirmedProject.status === "confirmed") {
    healTaskProjectSafe(
      deps.store,
      taskKey,
      deps.confirmedProject.projectId,
      deps.log,
    );
  }
  deps.store.updateTask(taskKey, { node_alarm_at: initialNodeAlarmAt });
  task.node_alarm_at = initialNodeAlarmAt;
  return { ok: true, task };
}

export async function runDequeue(
  taskKey: string,
  reason: string | undefined,
  deps: {
    store: DelegationStore;
    cmd: CmdRunner;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    repoRoot: string;
    now?: () => number;
  },
): Promise<{ ok: boolean; task: TaskQueueRow }> {
  assertOwnerOnly(deps.ctx);
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  const key = normalizeTaskKey(taskKey);
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }
  const resolution = resolveTransition({
    route: task.route,
    node: task.node,
    status: task.status,
    event: { type: "dequeue", isOwner: isOwnerCalling(deps.ctx), reason },
    mode: task.confirmation_mode,
    counters: extractCounters(task),
  });
  if (!resolution.allowed) {
    throw new OrchestratorError(
      resolution.errorCode ?? "invalid-status",
      `задача ${key} уже завершена или отменена (status=${task.status})`,
    );
  }

  if (resolution.action?.archiveBranch) {
    await archiveAndCleanupTaskBranch(deps.cmd, deps.repoRoot, task.branch, key, deps.store);
  }

  let payloadObj: Record<string, unknown> = {};
  try {
    if (task.payload) payloadObj = JSON.parse(task.payload);
  } catch {}
  payloadObj.cancelled_reason = reason ?? "dequeue";

  const now = deps.now ? deps.now() : Date.now();
  const dequeueBefore = { ...payloadObj };
  const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
    store: deps.store,
    task,
    payload: payloadObj,
    resolution,
    now,
    actor: "owner",
    verifiedCodeTip: await verifiedCodeTipForSpecTransition(
      { store: deps.store, cmd: deps.cmd, repoRoot: deps.repoRoot },
      task,
      payloadObj,
      resolution,
    ),
  });
  payloadObj = transitionPayload;
  const res = deps.store.transitionTask(
    {
      taskKey: key,
      expectedNode: task.node,
      expectedStatus: task.status,
      toNode: resolution.toNode,
      toStatus: resolution.toStatus,
      actor: "owner",
      reason: resolution.reason,
      now,
      updates: { payload: JSON.stringify(payloadObj) },
    },
    now,
  );
  if (!res.ok) {
    throw new OrchestratorError(
      "transition-failed",
      `не удалось отменить задачу ${key}: конфликт CAS`,
    );
  }
  restoreSpecContractAfterAbort({
    store: deps.store, task, before: dequeueBefore, after: transitionPayload, resolution, now,
  });

  return { ok: true, task: deps.store.getTask(key) ?? res.task! };
}

/**
 * §29.9 (PLUG-426): Смена маршрута на месте (команда reroute, CAS в SQLite, без dequeue).
 * Повышает маршрут fix|simple → feature координатором своей задачи в auto до кода.
 */
export async function runReroute(
  taskKey: string,
  targetRoute: string,
  reason: string,
  callerThreadId: string | null | undefined,
  deps: {
    store: DelegationStore;
    workGraphMode: WorkGraphMode;
    now?: () => number;
    notifyOwner?: (line: string) => Promise<unknown> | unknown;
    log?: { warn: (msg: string) => void; info?: (msg: string) => void; error?: (msg: string) => void };
  },
): Promise<{ ok: boolean; task: TaskQueueRow; fromRoute: string }> {
  // До транзакции (§29.9 п. 1):
  // 1. Пустой --reason -> reason-required
  if (!reason || !reason.trim() || reason.startsWith("--")) {
    throw new OrchestratorError(
      "reason-required",
      "укажи причину смены маршрута: --reason <текст>",
    );
  }

  const key = normalizeTaskKey(taskKey);

  // 2. Нет записи task_queue -> task-not-found
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }

  // 3. Режим проекта off -> graph-disabled
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  const nowMs = deps.now ? deps.now() : Date.now();

  const res = deps.store.rerouteTask({
    taskKey: key,
    targetRoute,
    reason: reason.trim(),
    callerThreadId: callerThreadId ?? null,
    workGraphMode: deps.workGraphMode,
    now: nowMs,
  });

  // §29.9 п. 5: После фиксации — одна строка владельцу без кнопок.
  // «PLUG-414: маршрут fix → feature, координатор (§29.9): <причина>»
  // Сбой доставки пишется в лог и действие не откатывает.
  if (deps.notifyOwner) {
    try {
      await deps.notifyOwner(
        `${key}: маршрут ${res.fromRoute} → feature, координатор (§29.9): ${reason.trim()}`,
      );
    } catch (e) {
      deps.log?.warn?.(`orchestrator: сбой отправки строки владельцу при reroute: ${e}`);
    }
  }

  return { ok: true, task: res.task, fromRoute: res.fromRoute };
}

export async function runDefer(
  taskKey: string,
  reason: string | undefined,
  deps: {
    store: DelegationStore;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    now?: () => number;
  },
): Promise<{ ok: boolean; task: TaskQueueRow }> {
  assertOwnerOnly(deps.ctx);
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }
  if (!reason || reason.trim().length === 0) {
    throw new OrchestratorError(
      "invalid-arguments",
      "укажи причину: bb orchestrator defer <KEY> --reason <причина>",
    );
  }

  const key = normalizeTaskKey(taskKey);
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }
  const resolution = resolveTransition({
    route: task.route,
    node: task.node,
    status: task.status,
    event: { type: "owner_defer", isOwner: isOwnerCalling(deps.ctx), reason },
    mode: task.confirmation_mode,
    counters: extractCounters(task),
  });
  if (!resolution.allowed) {
    if (task.status === "deferred") {
      throw new OrchestratorError(
        "invalid-status",
        `задача ${key} уже отложена (status=deferred)`,
      );
    }
    throw new OrchestratorError(
      resolution.errorCode ?? "invalid-status",
      `задача ${key} уже завершена или отменена (status=${task.status})`,
    );
  }

  const now = deps.now ? deps.now() : Date.now();
  let existingPayload: Record<string, unknown> = {};
  try {
    if (task.payload) existingPayload = JSON.parse(task.payload);
  } catch {}
  existingPayload.previous_status = task.status;

  const res = deps.store.transitionTask(
    {
      taskKey: key,
      expectedNode: task.node,
      expectedStatus: task.status,
      toNode: resolution.toNode,
      toStatus: resolution.toStatus,
      actor: "owner",
      reason: resolution.reason,
      now,
      updates: {
        deferred_by: "owner",
        deferred_reason: reason,
        payload: JSON.stringify(existingPayload),
        interaction_id: null,
      },
    },
    now,
  );
  if (!res.ok) {
    throw new OrchestratorError(
      "transition-failed",
      `не удалось отложить задачу ${key}: конфликт CAS`,
    );
  }

  return { ok: true, task: res.task! };
}

export async function runReject(
  taskKey: string,
  target: string | undefined,
  reason: string | undefined,
  deps: {
    store: DelegationStore;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    now?: () => number;
    policy?: Policy | null;
    cmd?: CmdRunner;
    repoRoot?: string;
    /**
     * PLUG-480: verified repository of the task for the code-tip proof on a
     * transition into `spec`.  When supplied it is authoritative: `null`
     * fails closed with `git-error` and `repoRoot` is never used instead.
     */
    resolveTaskRepoContext?: SpecTransitionRepoResolver;
    dispatchNode?: (
      task: TaskQueueRow,
      node: TaskNode,
    ) => Promise<{ ok: boolean; delegationId?: number; error?: string } | void>;
  },
): Promise<{ ok: boolean; task: TaskQueueRow; nextCommand?: string; nextStep?: string }> {
  const out = await runRejectInner(taskKey, target, reason, deps);
  // §31.9 п.5 (заход 9): двухшаговое восстановление. Диспетчера узлов в production
  // нет — reject не запускает исполнителя, а выдаёт готовую команду шага 2.
  if (out.task && target === "spec" && out.task.node === "spec" && !deps.dispatchNode) {
    let preSha: string | undefined;
    try {
      const payload = out.task.payload ? JSON.parse(out.task.payload) : {};
      if (typeof payload.pre_spec_amend_sha === "string") preSha = payload.pre_spec_amend_sha;
    } catch {}
    const step = specRecoveryNextStep(out.task.task_key, reason, preSha);
    return { ...out, ...step };
  }
  return out;
}

/** Готовая команда шага 2 восстановления (§31.9 п.5): запуск узла spec координатором. */
export function specRecoveryNextStep(
  taskKey: string,
  reason: string | undefined,
  preSha?: string,
): { nextCommand: string; nextStep: string } {
  const nextCommand = `bb orchestrator delegate ${taskKey} --level spec${preSha ? ` --from ${preSha}` : ""}`;
  return {
    nextCommand,
    nextStep: `задача ${taskKey} возвращена в узел spec (причина: ${reason ?? "rejected"}); запусти спецификацию: ${nextCommand}`,
  };
}

async function runRejectInner(
  taskKey: string,
  target: string | undefined,
  reason: string | undefined,
  deps: Parameters<typeof runReject>[3],
): Promise<{ ok: boolean; task: TaskQueueRow }> {
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }
  if (!reason || reason.trim().length === 0) {
    throw new OrchestratorError(
      "missing-reason",
      "укажи причину отклонения: bb orchestrator reject <KEY> --reason <причина>",
    );
  }

  const key = normalizeTaskKey(taskKey);
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }

  if (task.status === "blocked" || task.status === "deferred") {
    throw new OrchestratorError(
      "invalid-status",
      "при статусе blocked или deferred вызов reject строго запрещён: вывод из blocked разрешён исключительно владельцу через команду resume",
    );
  }

  const now = deps.now ? deps.now() : Date.now();
  const isOwner = isOwnerCalling(deps.ctx);
  const callerThreadId = deps.ctx.threadId ?? process.env.BB_THREAD_ID ?? null;

  if (task.node === "owner_gate") {
    assertOwnerOnly(deps.ctx);
    let gateStage: "pre_code" | "pre_release" | undefined;
    try {
      if (task.payload) {
        const p = JSON.parse(task.payload);
        if (p.gate_stage === "pre_code" || p.gate_stage === "pre_release") {
          gateStage = p.gate_stage;
        }
      }
    } catch {}

    const tgt = target as TaskNode | undefined;
    const resolution = resolveTransition({
      route: task.route,
      node: "owner_gate",
      status: task.status,
      event: { type: "owner_reject", isOwner: true, target: tgt, reason: reason! },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
      maxRounds: resolveMaxReviewRounds(deps.policy),
      hasSpecPath: resolveHasSpecPath(deps.store, task),
      gateStage,
    });

    if (!resolution.allowed) {
      if (resolution.errorCode === "target-invalid") {
        throw new OrchestratorError("target-invalid", resolution.errorMessage!);
      }
      throw new OrchestratorError(
        resolution.errorCode ?? "invalid-status",
        resolution.errorMessage ?? "reject failed",
      );
    }

    let rejectPayload: Record<string, unknown> = {};
    try {
      if (task.payload) rejectPayload = JSON.parse(task.payload);
    } catch {}
    delete rejectPayload.previous_status;
    const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
      store: deps.store,
      task,
      payload: rejectPayload,
      resolution,
      now,
      actor: "owner",
      verifiedCodeTip: await verifiedCodeTipForSpecTransition(deps, task, rejectPayload, resolution),
    });

    const updates: Partial<TaskQueueRow> = {
      payload: JSON.stringify(transitionPayload),
      interaction_id: null,
    };
    applyRouteEscalationUpdate(updates, transitionPayload);
    if (resolution.toStatus === "deferred") {
      updates.deferred_by = "owner";
      updates.deferred_reason = reason ?? "rejected at owner_gate";
    }

    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: "owner_gate",
        expectedStatus: task.status,
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: "owner",
        reason: reason ?? "rejected",
        now,
        updates,
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось отклонить задачу ${key}: конфликт CAS`,
      );
    }
    if (resolution.toNode === "spec" || resolution.toNode === "design" || target === "spec" || target === "design") {
      deps.store.revokeSpecContractApproval(key, now);
    }
    return { ok: true, task: res.task! };
  }

  if (task.node === "spec_review") {
    if (task.status !== "running") {
      throw new OrchestratorError(
        "invalid-status",
        `возврат узла spec_review возможен только в статусе running (current: ${task.status})`,
      );
    }
    if (task.route !== "feature") {
      throw new OrchestratorError(
        "invalid-status",
        `возврат spec_review через reject --target spec поддержан только для feature (route: ${task.route})`,
      );
    }
    if (!isOwner && callerThreadId !== task.coordinator_thread_id) {
      throw new OrchestratorError(
        "permission-denied",
        "permission-denied: owner-or-coordinator-only",
      );
    }
    if (target !== "spec") {
      throw new OrchestratorError(
        "target-invalid",
        `недопустимая цель ${target ?? "undefined"} для узла spec_review; используй --target spec`,
      );
    }
    const resolution = resolveTransition({
      route: task.route,
      node: "spec_review",
      status: task.status,
      event: {
        type: "spec_review_reject",
        reason: reason!,
        target: "spec",
        isOwnerOrCoordinator: true,
      },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
      maxRounds: resolveMaxReviewRounds(deps.policy),
      hasSpecPath: resolveHasSpecPath(deps.store, task),
    });
    if (!resolution.allowed) {
      throw new OrchestratorError(
        resolution.errorCode ?? "invalid-status",
        resolution.errorMessage ?? "reject failed",
      );
    }

    let rejectPayload: Record<string, unknown> = {};
    try {
      if (task.payload) rejectPayload = JSON.parse(task.payload);
    } catch {}
    delete rejectPayload.spec_review_verdict;
    delete rejectPayload.spec_review_blockers;
    delete rejectPayload.spec_gate_error;
    delete rejectPayload.spec_gate_hint;
    const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
      store: deps.store,
      task,
      payload: rejectPayload,
      resolution,
      now,
      actor: isOwner ? "owner" : "coordinator",
      verifiedCodeTip: await verifiedCodeTipForSpecTransition(deps, task, rejectPayload, resolution),
    });

    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: "spec_review",
        expectedStatus: task.status,
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: isOwner ? "owner" : "coordinator",
        reason: reason ?? "rejected",
        now,
        updates: { payload: JSON.stringify(transitionPayload) },
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось отклонить задачу ${key}: конфликт CAS`,
      );
    }
    deps.store.revokeSpecContractApproval(key, now);
    if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
      await deps.dispatchNode(res.task, resolution.action.dispatchNode);
    }
    return { ok: true, task: res.task! };
  }

  if (task.node === "code") {
    if (task.status !== "running" && task.status !== "stalled") {
      throw new OrchestratorError(
        "invalid-status",
        `возврат узла code возможен только в статусе running или stalled (current: ${task.status})`,
      );
    }
    if (target && target !== "code" && target !== "spec") {
      throw new OrchestratorError(
        "target-invalid",
        `недопустимая цель ${target} для узла code`,
      );
    }
    if (target === "spec" && !isOwner && callerThreadId !== task.coordinator_thread_id) {
      throw new OrchestratorError(
        "permission-denied",
        "permission-denied: owner-or-coordinator-only",
      );
    }
    const active = deps.store.activeByTaskKey?.(key);
    if (target === "spec" && active && (active.status === "running" || active.status === "dispatching")) {
      throw new OrchestratorError(
        "task-busy",
        `task-busy: по задаче ${key} уже выполняется раздача #${active.id}; сначала отмени её: bb orchestrator cancel ${active.id}`,
      );
    }
    const resolution = resolveTransition({
      route: task.route,
      node: "code",
      status: task.status,
      event: { type: "code_reject", reason: reason!, target: target as TaskNode | undefined, isOwnerOrCoordinator: true },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
      maxRounds: resolveMaxReviewRounds(deps.policy),
      hasSpecPath: resolveHasSpecPath(deps.store, task),
    });
    if (!resolution.allowed) {
      throw new OrchestratorError(
        resolution.errorCode ?? "invalid-status",
        resolution.errorMessage ?? "reject failed",
      );
    }

    let rejectPayload: Record<string, unknown> = {};
    try {
      if (task.payload) rejectPayload = JSON.parse(task.payload);
    } catch {}
    if (resolution.toNode === "spec" || resolution.toNode === "design") {
      // §31.9 п.5 (заход 9): устаревший вердикт spec_review не должен пережить возврат.
      delete rejectPayload.spec_review_verdict;
      delete rejectPayload.spec_review_blockers;
      delete rejectPayload.spec_gate_error;
      delete rejectPayload.spec_gate_hint;
    }
    const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
      store: deps.store,
      task,
      payload: rejectPayload,
      resolution,
      now,
      actor: isOwner ? "owner" : "coordinator",
      verifiedCodeTip: await verifiedCodeTipForSpecTransition(deps, task, rejectPayload, resolution),
    });
    const updates: Partial<TaskQueueRow> = { payload: JSON.stringify(transitionPayload) };
    applyRouteEscalationUpdate(updates, transitionPayload);
    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: "code",
        expectedStatus: task.status,
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: isOwner ? "owner" : "coordinator",
        reason: reason ?? "rejected",
        now,
        updates,
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось отклонить задачу ${key}: конфликт CAS`,
      );
    }
    if (resolution.toNode === "spec" || resolution.toNode === "design") {
      deps.store.revokeSpecContractApproval(key, now);
    }
    if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
      await deps.dispatchNode(res.task, resolution.action.dispatchNode);
    }
    return { ok: true, task: res.task! };
  }

  if (task.node === "checks" || task.node === "review" || task.node === "design_check") {
    if (task.status !== "running" && task.status !== "stalled") {
      throw new OrchestratorError(
        "invalid-status",
        `возврат узла ${task.node} возможен только в статусе running или stalled (current: ${task.status})`,
      );
    }
    if (target !== "spec") {
      throw new OrchestratorError(
        "target-invalid",
        `недопустимая цель ${target ?? "undefined"} для узла ${task.node}; используй --target spec`,
      );
    }
    if (!isOwner && callerThreadId !== task.coordinator_thread_id) {
      throw new OrchestratorError(
        "permission-denied",
        "permission-denied: owner-or-coordinator-only",
      );
    }
    const active = deps.store.activeByTaskKey?.(key);
    if (active && (active.status === "running" || active.status === "dispatching")) {
      throw new OrchestratorError(
        "task-busy",
        `task-busy: по задаче ${key} уже выполняется раздача #${active.id}; сначала отмени её: bb orchestrator cancel ${active.id}`,
      );
    }
    const resolution = resolveTransition({
      route: task.route,
      node: task.node,
      status: task.status,
      event: {
        type: "post_code_reject",
        reason: reason!,
        target: "spec",
        isOwnerOrCoordinator: true,
      },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
      maxRounds: resolveMaxReviewRounds(deps.policy),
      hasSpecPath: resolveHasSpecPath(deps.store, task),
    });
    if (!resolution.allowed) {
      throw new OrchestratorError(
        resolution.errorCode ?? "invalid-status",
        resolution.errorMessage ?? "reject failed",
      );
    }

    let rejectPayload: Record<string, unknown> = {};
    try {
      if (task.payload) rejectPayload = JSON.parse(task.payload);
    } catch {}
    const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
      store: deps.store,
      task,
      payload: rejectPayload,
      resolution,
      now,
      actor: isOwner ? "owner" : "coordinator",
      verifiedCodeTip: await verifiedCodeTipForSpecTransition(deps, task, rejectPayload, resolution),
    });
    const updates: Partial<TaskQueueRow> = { payload: JSON.stringify(transitionPayload) };
    applyRouteEscalationUpdate(updates, transitionPayload);
    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: task.node,
        expectedStatus: task.status,
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: isOwner ? "owner" : "coordinator",
        reason: reason ?? "rejected",
        now,
        updates,
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось отклонить задачу ${key}: конфликт CAS`,
      );
    }
    if (resolution.toNode === "spec") {
      deps.store.revokeSpecContractApproval(key, now);
    }
    if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
      await deps.dispatchNode(res.task, resolution.action.dispatchNode);
    }
    return { ok: true, task: res.task! };
  }

  throw new OrchestratorError(
    "invalid-status",
    `команда reject недопустима для узла ${task.node} в статусе ${task.status}`,
  );
}

export async function runResume(
  taskKey: string,
  target: string | undefined,
  deps: {
    store: DelegationStore;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    now?: () => number;
    policy?: Policy | null;
    reopen?: boolean;
    cmd?: CmdRunner;
    repoRoot?: string;
    /**
     * PLUG-480: verified repository of the task for the code-tip proof on a
     * transition into `spec`.  When supplied it is authoritative: `null`
     * fails closed with `git-error` and `repoRoot` is never used instead.
     */
    resolveTaskRepoContext?: SpecTransitionRepoResolver;
    dispatchNode?: (
      task: TaskQueueRow,
      node: TaskNode,
    ) => Promise<{ ok: boolean; delegationId?: number; error?: string } | void>;
  },
): Promise<{ ok: boolean; task: TaskQueueRow }> {
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  const key = normalizeTaskKey(taskKey);
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }

  const now = deps.now ? deps.now() : Date.now();
  const isOwner = isOwnerCalling(deps.ctx);

  if (task.status === "stalled") {
    if (deps.reopen && deps.cmd && deps.repoRoot) {
      let prNum: number | undefined;
      if (task.payload) {
        try {
          const p = JSON.parse(task.payload);
          if (typeof p.pr_number === "number") prNum = p.pr_number;
        } catch {}
      }
      if (prNum) {
        await deps.cmd
          .run("gh", ["pr", "reopen", String(prNum)], { cwd: deps.repoRoot })
          .catch(() => {});
      }
    }

    if (target !== undefined) {
      assertOwnerOnly(deps.ctx);
      let isPrClosed = false;
      if (task.payload) {
        try {
          const p = JSON.parse(task.payload);
          isPrClosed = p.stalled_reason === "pr_closed";
        } catch {}
      }
      const resolution = resolveTransition({
        route: task.route,
        node: task.node,
        status: "stalled",
        event: {
          type: "resume",
          target: target as TaskNode,
          isOwner: true,
          prClosedReason: isPrClosed,
        },
        mode: task.confirmation_mode,
        counters: extractCounters(task),
        maxRounds: resolveMaxReviewRounds(deps.policy),
        hasSpecPath: resolveHasSpecPath(deps.store, task),
      });

      if (!resolution.allowed) {
        if (task.node !== "release") {
          throw new OrchestratorError(
            "target-invalid",
            `цель --target не поддерживается для узла ${task.node} в статусе stalled`,
          );
        }
        if (!isPrClosed) {
          throw new OrchestratorError(
            "target-invalid",
            `цель --target в release/stalled допустима только при причине стола pr_closed (§28.1 строки 56-57)`,
          );
        }
        throw new OrchestratorError(
          "target-invalid",
          task.route === "docs"
            ? `недопустимая цель ${target} для возобновления docs из release/stalled`
            : `недопустимая цель ${target} для возобновления из release/stalled`,
        );
      }

      const updates: Partial<TaskQueueRow> = {};
      if (resolution.counterUpdates) {
        Object.assign(updates, resolution.counterUpdates);
      }

      const res = deps.store.transitionTask(
        {
          taskKey: key,
          expectedNode: task.node,
          expectedStatus: "stalled",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "owner",
          reason: `resume-to-${target}`,
          now,
          updates: Object.keys(updates).length > 0 ? updates : undefined,
        },
        now,
      );
      if (!res.ok) {
        throw new OrchestratorError(
          "transition-failed",
          `не удалось возобновить задачу ${key}: конфликт CAS`,
        );
      }
      if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
        await deps.dispatchNode(res.task, resolution.action.dispatchNode);
      }
      return { ok: true, task: res.task! };
    }

    const resolution = resolveTransition({
      route: task.route,
      node: task.node,
      status: "stalled",
      event: { type: "resume" },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
        maxRounds: resolveMaxReviewRounds(deps.policy),
        hasSpecPath: resolveHasSpecPath(deps.store, task),
    });

    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: task.node,
        expectedStatus: "stalled",
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: isOwner ? "owner" : "coordinator",
        reason: "resume",
        now,
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось возобновить задачу ${key}: конфликт CAS`,
      );
    }
    if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
      await deps.dispatchNode(res.task, resolution.action.dispatchNode);
    }
    return { ok: true, task: res.task! };
  }

  if (task.status === "blocked") {
    assertOwnerOnly(deps.ctx);

    const hasSpecPath = resolveHasSpecPath(deps.store, task);
    const validTargetsByRoute: Record<string, string[]> = {
      feature: ["code", "spec", "design", "release"],
      fix: hasSpecPath ? ["code", "spec", "release"] : ["code", "release"],
      simple: ["code", "release"],
      docs: ["spec", "release"],
      research: ["research"],
    };

    let tgt: TaskNode;
    if (target) {
      const allowed = validTargetsByRoute[task.route] ?? [];
      if (!allowed.includes(target)) {
        throw new OrchestratorError(
          "target-invalid",
          `цель ${target} недопустима для маршрута ${task.route}`,
        );
      }
      tgt = target as TaskNode;
    } else {
      if (task.node === "checks" || task.node === "review" || task.node === "code") tgt = "code";
      else if (task.node === "spec_review" || task.node === "spec") tgt = "spec";
      else if (task.node === "design_check" || task.node === "design") tgt = "design";
      else if (task.node === "release") tgt = "release";
      else tgt = (validTargetsByRoute[task.route]?.[0] as TaskNode) ?? "code";
    }

    const resolution = resolveTransition({
      route: task.route,
      node: task.node,
      status: "blocked",
      event: {
        type: "resume",
        target: tgt,
        isOwner: true,
      },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
        maxRounds: resolveMaxReviewRounds(deps.policy),
        hasSpecPath,
    });

    if (!resolution.allowed) {
      throw new OrchestratorError(
        resolution.errorCode ?? "target-invalid",
        resolution.errorMessage ?? `цель ${tgt} недопустима для маршрута ${task.route}`,
      );
    }

    let blockedPayload: Record<string, unknown> = {};
    try {
      if (task.payload) blockedPayload = JSON.parse(task.payload);
    } catch {}
    const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
      store: deps.store,
      task,
      payload: blockedPayload,
      resolution,
      now,
      actor: "owner",
      verifiedCodeTip: await verifiedCodeTipForSpecTransition(deps, task, blockedPayload, resolution),
    });
    const updates: Partial<TaskQueueRow> = { payload: JSON.stringify(transitionPayload) };
    applyRouteEscalationUpdate(updates, transitionPayload);
    if (resolution.counterUpdates) {
      Object.assign(updates, resolution.counterUpdates);
    }

    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: task.node,
        expectedStatus: "blocked",
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: "owner",
        reason: "resume",
        now,
        updates,
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось возобновить задачу ${key}: конфликт CAS`,
      );
    }
    restoreSpecContractAfterAbort({
      store: deps.store, task, before: blockedPayload, after: transitionPayload, resolution, now,
    });
    if (resolution.toNode === "spec" && transitionPayload.pre_spec_amend_sha) {
      deps.store.revokeSpecContractApproval(key, now);
    }
    if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
      await deps.dispatchNode(res.task, resolution.action.dispatchNode);
    }
    return { ok: true, task: res.task! };
  }

  if (task.status === "deferred") {
    assertOwnerOnly(deps.ctx);
    let parsedPayload: Record<string, unknown> = {};
    let prevStatus = "";
    try {
      if (task.payload) {
        parsedPayload = JSON.parse(task.payload);
        if (typeof parsedPayload.previous_status === "string") {
          prevStatus = parsedPayload.previous_status;
        }
      }
    } catch {}
    delete parsedPayload.previous_status;

    const resolution = resolveTransition({
      route: task.route,
      node: task.node,
      status: "deferred",
      event: { type: "resume", isOwner: true, prevStatus },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
        maxRounds: resolveMaxReviewRounds(deps.policy),
        hasSpecPath: resolveHasSpecPath(deps.store, task),
    });

    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: task.node,
        expectedStatus: "deferred",
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: "owner",
        reason: "resume",
        now,
        updates: {
          deferred_by: null,
          deferred_reason: null,
          payload: JSON.stringify(parsedPayload),
          interaction_id: null,
        },
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось возобновить задачу ${key}: конфликт CAS`,
      );
    }
    if (res.task && resolution.action?.dispatchNode && deps.dispatchNode) {
      await deps.dispatchNode(res.task, resolution.action.dispatchNode);
    }
    return { ok: true, task: res.task! };
  }

  throw new OrchestratorError(
    "invalid-status",
    `задача ${key} не находится в состоянии stalled, blocked или deferred (current: status=${task.status})`,
  );
}

/**
 * §44.1 п.8.1 (r34.71, PLUG-576): поиск вложения последней завершённой раздачи `spec_review`
 * задачи с нужным `headSha` (и опциональным `baseSha`).
 */
function findLatestFinishedSpecReviewAttach(
  store: DelegationStore,
  taskKey: string,
  filter: { headSha: string; baseSha?: string },
): { baseSha: string; headSha: string; windowOutcome: string | null } | null {
  const delegations = store.delegationsByTask(taskKey);
  const wantHead = filter.headSha.trim();
  const wantBase = filter.baseSha?.trim();
  for (const d of delegations) {
    if (d.status !== "done" || !d.attach) continue;
    let att: any = null;
    try {
      att = JSON.parse(d.attach);
    } catch {
      continue;
    }
    if (
      !att ||
      att.kind !== "spec_review" ||
      typeof att.baseSha !== "string" ||
      typeof att.headSha !== "string"
    ) {
      continue;
    }
    if (!isShaMatch(att.headSha, wantHead)) continue;
    if (wantBase && !isShaMatch(att.baseSha, wantBase)) continue;
    const windowOutcome =
      typeof att.acceptedWindow?.outcome === "string"
        ? att.acceptedWindow.outcome
        : null;
    return {
      baseSha: att.baseSha.trim(),
      headSha: att.headSha.trim(),
      windowOutcome,
    };
  }
  return null;
}

/**
 * §44.1 п.8.1 А3 (1)–(2), (4)–(5) (r34.71, PLUG-576): вывод базы принятия спеки
 * из git (`merge-base` с вершиной `origin/<target>`) при одобрении владельцем
 * без завершённого ревью этой редакции.
 */
async function deriveAcceptedBaseForApprove(params: {
  cmd: CmdRunner;
  repoRoot: string;
  taskKey: string;
  specSha: string;
  contractPaths: string[];
  targetBranch: string;
}): Promise<
  | { kind: "derived"; baseSha: string }
  | { kind: "unknown" }
  | { kind: "git-error"; command: string; reason: string }
> {
  const { cmd, repoRoot, specSha, contractPaths, targetBranch } = params;
  const runGit = async (args: string[]) => {
    try {
      return await cmd.run("git", args, { cwd: repoRoot });
    } catch (err) {
      return {
        exitCode: 128,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      };
    }
  };

  // (1) Target branch tip without fetch
  const targetRef = `refs/remotes/origin/${targetBranch}^{commit}`;
  const targetRes = await runGit(["rev-parse", "--verify", "--quiet", targetRef]);
  if (targetRes.timedOut) {
    return { kind: "git-error", command: "git rev-parse", reason: "таймаут" };
  }
  const targetOut = targetRes.stdout.trim().toLowerCase();
  if (targetRes.exitCode === 1 && targetOut === "") {
    return { kind: "unknown" };
  }
  if (targetRes.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(targetOut)) {
    return {
      kind: "git-error",
      command: "git rev-parse",
      reason:
        targetRes.stderr.trim() ||
        `exitCode=${targetRes.exitCode}, некорректный вывод для ${targetRef}`,
    };
  }

  // Resolve full specSha if shortened
  let fullSpecSha = specSha.trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(fullSpecSha)) {
    const specRes = await runGit(["rev-parse", "--verify", "--quiet", `${specSha.trim()}^{commit}`]);
    if (specRes.timedOut) {
      return { kind: "git-error", command: "git rev-parse", reason: "таймаут" };
    }
    const specOut = specRes.stdout.trim().toLowerCase();
    if (specRes.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(specOut)) {
      return {
        kind: "git-error",
        command: "git rev-parse",
        reason: specRes.stderr.trim() || `не удалось разрешить ${specSha}`,
      };
    }
    fullSpecSha = specOut;
  }

  // (2) merge-base --all <specSha> <targetTip>
  const mbRes = await runGit(["merge-base", "--all", fullSpecSha, targetOut]);
  if (mbRes.timedOut) {
    return { kind: "git-error", command: "git merge-base", reason: "таймаут" };
  }
  const mbRaw = mbRes.stdout.trim();
  if (mbRes.exitCode === 1 && mbRaw === "") {
    return { kind: "unknown" };
  }
  if (mbRes.exitCode !== 0) {
    return {
      kind: "git-error",
      command: "git merge-base",
      reason: mbRes.stderr.trim() || `exitCode=${mbRes.exitCode}`,
    };
  }
  const bases = Array.from(
    new Set(
      mbRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  if (!bases.every((b) => /^[0-9a-f]{40,64}$/.test(b))) {
    return {
      kind: "git-error",
      command: "git merge-base",
      reason: "вывод не является полным SHA",
    };
  }
  if (bases.length !== 1) {
    return { kind: "unknown" };
  }
  const baseSha = bases[0]!;
  if (baseSha === fullSpecSha) {
    // Spec is already in target at approval time
    return { kind: "unknown" };
  }

  const uniquePaths = Array.from(new Set(contractPaths.filter(Boolean)));
  if (uniquePaths.length === 0) {
    return { kind: "unknown" };
  }

  const diffRes = await runGit([
    "diff",
    "--quiet",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    baseSha,
    fullSpecSha,
    "--",
    ...uniquePaths.map((p) => `:(literal)${p}`),
  ]);
  if (diffRes.timedOut) {
    return { kind: "git-error", command: "git diff", reason: "таймаут" };
  }
  if (diffRes.exitCode === 0) {
    return { kind: "unknown" };
  }
  if (diffRes.exitCode !== 1) {
    return {
      kind: "git-error",
      command: "git diff",
      reason: diffRes.stderr.trim() || `exitCode=${diffRes.exitCode}`,
    };
  }
  return { kind: "derived", baseSha };
}

async function resolveApproveContractForTask(params: {
  key: string;
  store: DelegationStore;
  payloadObj: Record<string, unknown>;
  task: TaskQueueRow;
  targetShaOverride?: string | null;
  deps: {
    ctx: PluginCliContext;
    cmd?: CmdRunner;
    project?: any;
    resolveProject?: (projectId: string) => Promise<any> | any;
  };
}): Promise<SpecContract | null> {
  const { key, store, payloadObj, task, deps } = params;
  let approvedContract = resolveTaskSpecContract(key, store, payloadObj, { task });
  if (
    !approvedContract ||
    !approvedContract.specPath ||
    approvedContract.specPath.includes("/acceptance/")
  ) {
    const targetSha = params.targetShaOverride ?? task.spec_sha;
    const proj = task.project_id && deps.resolveProject
      ? await Promise.resolve(deps.resolveProject(task.project_id)).catch(() => null)
      : deps.project ?? null;
    const repoRoot = deps.ctx?.cwd ?? proj?.repoPath ?? proj?.repoRoot ?? process.cwd();
    if (targetSha && !targetSha.startsWith("sha-") && repoRoot) {
      try {
        const cmdRunner = deps.cmd ?? {
          run: async (file: string, args: string[], opts?: any) => {
            // §24.1 п.7.1: только async execFile — sync-подпроцессы в
            // серверном рантайме запрещены.
            const { execFile } = await import("node:child_process");
            return await new Promise((resolvePromise) => {
              execFile(
                file,
                args,
                { cwd: opts?.cwd, encoding: "utf8", timeout: 30_000 },
                (error: any, stdout: any, stderr: any) => {
                  resolvePromise({
                    exitCode: error ? (error.code ?? 1) : 0,
                    stdout: String(stdout ?? ""),
                    stderr: String(stderr ?? "") + (error ? String(error.message ?? "") : ""),
                  });
                },
              );
            });
          },
        };
        const diffRes = await cmdRunner.run(
          "git",
          ["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", targetSha],
          { cwd: repoRoot },
        );
        if (diffRes.exitCode === 0) {
          const files = diffRes.stdout.split("\n").map((s: string) => s.trim()).filter(Boolean);
          const specFiles = files.filter(
            (f: string) => f.startsWith("docs/specs/") && f.endsWith(".md") && !f.includes("/acceptance/"),
          );
          if (specFiles.length === 0) {
            specFiles.push(...files.filter((f: string) => f.startsWith("docs/") && f.endsWith(".md") && !f.startsWith("docs/adr/")));
          }
          const adrFiles = files.filter((f: string) => f.startsWith("docs/adr/") && f.endsWith(".md"));
          const isArch = Boolean(adrFiles.length > 0 || approvedContract?.isArchitectural);
          if (specFiles.length > 0 || adrFiles.length > 0) {
            approvedContract = {
              ...(approvedContract ?? { kind: "behavior_change" }),
              specPath: specFiles.join(", ") || approvedContract?.specPath,
              specSha: targetSha,
              adrPath: adrFiles.join(", ") || approvedContract?.adrPath,
              isArchitectural: isArch,
            };
          }
        }
      } catch {}
    }
  }
  return approvedContract;
}

export async function runApprove(
  taskKey: string,
  comment: string | undefined,
  deps: {
    store: DelegationStore;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    now?: () => number;
    /** §32.5 (PLUG-398): роли уровней для следования зеркала */
    policy?: Policy | null;
    cmd?: CmdRunner;
    repoRoot?: string;
    project?: any;
    resolveProject?: (projectId: string) => Promise<any> | any;
    mergeBaseBranch?: string;
    log?: { info?(message: string): void; warn?(message: string): void };
    resolveTaskRepoContext?: (
      task: TaskQueueRow,
    ) => Promise<{ repoRoot: string } | null> | { repoRoot: string } | null;
  },
): Promise<{ ok: boolean; task: TaskQueueRow }> {
  assertOwnerOnly(deps.ctx);
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  const key = normalizeTaskKey(taskKey);
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }

  let gateStage: "pre_code" | "pre_release" | undefined;
  let payloadObj: Record<string, unknown> = {};
  try {
    if (task.payload) {
      payloadObj = JSON.parse(task.payload);
      if (payloadObj.gate_stage === "pre_code" || payloadObj.gate_stage === "pre_release") {
        gateStage = payloadObj.gate_stage as "pre_code" | "pre_release";
      }
    }
  } catch {}

  // §34.5 (ADR-0037): Reject approval if acceptance contract is vacuous
  if (gateStage === "pre_code" && payloadObj.vacuous_contract) {
    throw new OrchestratorError(
      "acceptance-contract-vacuous",
      "договор приёмки уже полностью проходит на неизменённом коде (acceptance-contract-vacuous); обновите договор через enqueue --acceptance перед одобрением",
    );
  }

  const now = deps.now ? deps.now() : Date.now();

  // PLUG-432 manual path: on owner_gate(pre_code) in a post-code amendment
  // cycle the contract must be provable before approve moves the task.  The
  // write itself happens below, before finishSpecAmend state is committed.
  let amendmentContract: SpecContract | null = null;
  let amendmentApprovalId: string | undefined;
  let amendPreSha =
    typeof payloadObj.pre_spec_amend_sha === "string" ? payloadObj.pre_spec_amend_sha : null;
  if (task.node === "owner_gate" && gateStage === "pre_code" && amendPreSha) {
    let baseline = resolveSpecContractBaseline(deps.store, key);
    let headSha = task.spec_sha ?? (typeof payloadObj.spec_sha === "string" ? payloadObj.spec_sha : null);
    if (!baseline || !headSha) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: правка спецификации задачи ${key} не имеет доказанной базы или вершины`,
      );
    }
    const hasScopedRepoResolver = typeof (deps as any).resolveTaskRepoContext === "function";
    const tRepo = hasScopedRepoResolver
      ? await Promise.resolve((deps as any).resolveTaskRepoContext(task)).catch(() => null)
      : null;
    const proj = task.project_id && (deps as any).resolveProject
      ? await Promise.resolve((deps as any).resolveProject(task.project_id)).catch(() => null)
      : (deps as any).project ?? null;
    const repoRoot = hasScopedRepoResolver
      ? (tRepo?.repoRoot ?? proj?.repoPath ?? proj?.repoRoot)
      : (proj?.repoPath ?? proj?.repoRoot ?? deps.repoRoot ?? deps.ctx?.cwd);
    const cmdRunner: CmdRunner | undefined = (deps as any).cmd ?? (deps.ctx as any)?.cmd;
    if (!cmdRunner || !repoRoot) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: git недоступен для проверки правки спецификации задачи ${key}`,
      );
    }
    // PLUG-480 §31.9 п.6.2: owner approval is an active consumer and repairs
    // a stuck amendment before drift is computed.  A refusal leaves both the
    // gate and the contract untouched.
    const recovery = await recoverSpecAmendState(
      {
        store: deps.store,
        cmd: cmdRunner,
        repoRoot,
        policy: deps.policy,
        mode: deps.workGraphMode,
        now: deps.now,
      },
      task,
      { actor: "approve:owner" },
    );
    if (!recovery.ok) {
      throw new OrchestratorError(
        recovery.reason,
        `${recovery.reason}: ${recovery.nextStep}`,
        recovery.nextCommand,
        recovery.candidates ? { candidates: recovery.candidates } : undefined,
      );
    }
    if (recovery.task !== task) {
      try {
        payloadObj = recovery.task.payload ? JSON.parse(recovery.task.payload) : {};
      } catch {
        payloadObj = {};
      }
      amendPreSha = typeof payloadObj.pre_spec_amend_sha === "string" ? payloadObj.pre_spec_amend_sha : null;
      headSha = recovery.task.spec_sha ?? (typeof payloadObj.spec_sha === "string" ? payloadObj.spec_sha : null);
      if (!amendPreSha) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: ошибочный цикл правки спецификации задачи ${key} был сброшен; повтори approve после штатного докодового порядка`,
          recovery.nextCommand,
        );
      }
    }
    baseline = resolveSpecContractBaseline(deps.store, key);
    if (!baseline || !headSha) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: правка спецификации задачи ${key} не имеет доказанной базы или вершины`,
      );
    }
    const drift = await computeSpecDriftPaths(cmdRunner, repoRoot, baseline.specSha, amendPreSha);
    if (!drift.ok) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: не удалось доказать дрейф спецификации ${baseline.specSha}..${amendPreSha} (${drift.reason})`,
      );
    }
    const amendDiff = await cmdRunner.run(
      "git", ["diff", "--name-only", "--no-renames", amendPreSha, headSha], { cwd: repoRoot },
    ).catch(() => null);
    if (!amendDiff || amendDiff.timedOut || amendDiff.exitCode !== 0) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: не удалось прочитать диапазон правки спецификации ${amendPreSha}..${headSha}`,
      );
    }
    const amendPaths = amendDiff.stdout
      .split("\n")
      .map((x) => x.trim())
      .filter((x) => x && isDocOrSpecPath(x));
    const contractRow = deps.store.getSpecContract(key);
    const baselineRow = {
      task_key: key,
      project_id: contractRow?.project_id ?? task.project_id ?? null,
      kind: contractRow?.kind ?? (task.route === "fix" ? "bugfix" : "behavior_change"),
      spec_path: baseline.specPath ?? contractRow?.spec_path ?? null,
      spec_sha: baseline.specSha,
      spec_section: contractRow?.spec_section ?? null,
      adr_path: baseline.adrPath ?? contractRow?.adr_path ?? null,
      is_architectural: contractRow?.is_architectural ?? 0,
      alters_contract: contractRow?.alters_contract ?? 0,
      mechanical_basis: contractRow?.mechanical_basis ?? null,
      approval_id: contractRow?.approval_id ?? null,
      prepared_base_sha: contractRow?.prepared_base_sha ?? null,
      created_at: contractRow?.created_at ?? 0,
      updated_at: contractRow?.updated_at ?? 0,
    };
    const reviewed = await reviewedContractPaths(
      [...new Set([...amendPaths, ...drift.paths])],
      cmdRunner,
      repoRoot,
      headSha,
      baselineRow,
      { baseSha: amendPreSha, contractBaseSha: baseline.specSha, driftPaths: drift.paths },
    );
    if (!reviewed.ok) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: правка спецификации задачи ${key} не прошла проверку документов (${reviewed.reason}: ${reviewed.paths.join(", ")})`,
      );
    }
    amendmentContract = {
      kind:
        payloadObj.route_escalated === "feature" && contractRow?.kind === "bugfix"
          ? "behavior_change"
          : (contractRow?.kind ?? (task.route === "fix" ? "bugfix" : "behavior_change")),
      projectId: task.project_id ?? undefined,
      specPath: reviewed.specPath,
      specSha: headSha,
      adrPath: reviewed.adrPath,
      isArchitectural: Boolean(reviewed.adrPath),
      preparedBaseSha: amendPreSha,
    };
  }

  let approvedTask: TaskQueueRow;
  let approvedRuleId: string | undefined;
  let preTransitionApproveData: {
    contract: SpecContract;
    specSha: string;
    a1Review: { baseSha: string; headSha: string; windowOutcome: string | null } | null;
    a3Result: { kind: "derived"; baseSha: string } | { kind: "unknown" } | null;
  } | null = null;

  if (
    deps.workGraphMode === "shadow" &&
    (task.status === "done" || task.status === "cancelled")
  ) {
    // §32.5.4 п. 3: закрытая запись зеркала не открывается заново — узел и
    // статус не трогаем, одна строка `closed-task-action`; штатное действие
    // (запись одобрения §31.9) ниже.
    recordClosedTaskAction(deps.store, key, "approve", {
      projectId: task.project_id,
      now,
    });
    approvedTask = task;
  } else if (deps.workGraphMode === "shadow" && task.node !== "owner_gate") {
    // §32.5.2 (PLUG-398): зеркало не входит в owner_gate — вид одобрения
    // определяется маршрутом и текущим узлом; узел двигает следование
    // зеркала, штатное действие (запись одобрения §31.9) сохраняется ниже.
    const fr = shadowFollow(
      deps.store,
      key,
      { command: "approve" },
      { policy: deps.policy ?? null, now },
    );
    if (!fr.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось одобрить задачу ${key}: конфликт CAS`,
      );
    }
    approvedTask = deps.store.getTask(key)!;
    // следование обновило payload.mirror — дальнейшие записи payload идут поверх
    payloadObj = parsePayload(approvedTask.payload);
  } else {
    const resolution = resolveTransition({
      route: task.route,
      node: task.node,
      status: task.status,
      event: { type: "owner_approve", isOwner: isOwnerCalling(deps.ctx), comment },
      mode: task.confirmation_mode,
      counters: extractCounters(task),
      maxRounds: resolveMaxReviewRounds(deps.policy),
      hasSpecPath: resolveHasSpecPath(deps.store, task),
      gateStage,
    });

    if (!resolution.allowed) {
      if (resolution.errorCode === "permission-denied") {
        throw new OrchestratorError("permission-denied", resolution.errorMessage ?? "owner-only");
      }
      throw new OrchestratorError(
        "invalid-status",
        `task is not waiting for approval (current: node=${task.node}, status=${task.status})`,
      );
    }
    approvedRuleId = resolution.ruleId;

    // §44.1 п.8.1 А3 п.(6) (r34.71, PLUG-576): в строгом режиме по пути «не правка»
    // перед переходом rule-24-owner-gate-approve-pre-code выводим базу принятия из git,
    // чтобы сбой git отклонял approve до перехода узла.
    if (
      !amendmentContract &&
      deps.workGraphMode === "strict" &&
      resolution.ruleId === "rule-24-owner-gate-approve-pre-code"
    ) {
      const preContract = await resolveApproveContractForTask({
        key,
        store: deps.store,
        payloadObj,
        task,
        deps,
      });
      if (preContract && preContract.kind === "behavior_change") {
        const tRepo = typeof deps.resolveTaskRepoContext === "function"
          ? await Promise.resolve(deps.resolveTaskRepoContext(task)).catch(() => null)
          : null;
        const proj = task.project_id && typeof deps.resolveProject === "function"
          ? await Promise.resolve(deps.resolveProject(task.project_id)).catch(() => null)
          : deps.project ?? null;
        const repoRoot =
          tRepo?.repoRoot ?? proj?.repoPath ?? proj?.repoRoot ?? deps.repoRoot ?? deps.ctx?.cwd;
        const cmdRunner: CmdRunner | undefined = deps.cmd ?? (deps.ctx as any)?.cmd;

        let preSpecSha: string | undefined = (task.spec_sha ||
          preContract.specSha ||
          (payloadObj?.spec_sha ?? payloadObj?.specSha) ||
          task.acceptance_sha) as string | undefined;
        if ((!preSpecSha || preSpecSha === "base") && cmdRunner && repoRoot) {
          try {
            const r = await cmdRunner.run("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
            if (r.exitCode === 0 && r.stdout.trim().length === 40) {
              preSpecSha = r.stdout.trim();
            }
          } catch {}
        }
        if (!preSpecSha || preSpecSha === "base") {
          if (!cmdRunner) {
            preSpecSha = `sha-${key.toLowerCase()}-${now}`;
          } else {
            throw new OrchestratorError(
              "spec-gate-violation",
              `spec-gate-violation: не удалось определить коммит спецификации (spec_sha) для задачи ${key}`,
            );
          }
        }

        const a1Review = findLatestFinishedSpecReviewAttach(deps.store, key, {
          headSha: preSpecSha,
        });
        let a3Result: { kind: "derived"; baseSha: string } | { kind: "unknown" } | null = null;
        if (!a1Review) {
          // п.(7): без git (нет cmd или repoRoot) или подставленный sha-... -> не считается, unknown.
          if (!cmdRunner || !repoRoot || preSpecSha.startsWith("sha-")) {
            a3Result = { kind: "unknown" };
          } else {
            const rawTarget =
              proj?.target?.branch ??
              proj?.mergeBaseBranch ??
              deps.mergeBaseBranch ??
              "main";
            const targetBranch =
              String(rawTarget)
                .trim()
                .replace(/^refs\/remotes\/origin\//, "")
                .replace(/^origin\//, "") || "main";
            const contractPaths = Array.from(
              new Set([
                ...splitDocPaths(preContract.specPath),
                ...splitDocPaths(preContract.adrPath),
              ]),
            );
            const derived = await deriveAcceptedBaseForApprove({
              cmd: cmdRunner,
              repoRoot,
              taskKey: key,
              specSha: preSpecSha,
              contractPaths,
              targetBranch,
            });
            if (derived.kind === "git-error") {
              throw new OrchestratorError(
                "spec-gate-violation",
                `spec-gate-violation: не удалось вывести базу принятия спеки задачи ${key} (${derived.command}: ${derived.reason}); повтори approve`,
              );
            }
            a3Result = derived;
          }
        }
        preTransitionApproveData = {
          contract: preContract,
          specSha: preSpecSha,
          a1Review,
          a3Result,
        };
      }
    }

    // PLUG-432 manual amendment: the replacement contract is written before
    // the rule-24 owner-gate transition.  finishSpecAmend below may then clear
    // the cycle only because the contract row already proves the approved SHA.
    if (amendmentContract && resolution.ruleId === "rule-24-owner-gate-approve-pre-code") {
      amendmentApprovalId = `appr:${task.project_id ?? "proj"}:${key}:${amendmentContract.specSha}:${now}`;
      deps.store.saveSpecContract(
        {
          ...amendmentContract,
          taskKey: key,
          projectId: task.project_id ?? undefined,
          approvalId: amendmentApprovalId,
        },
        now,
      );
    }

    const res = deps.store.transitionTask(
      {
        taskKey: key,
        expectedNode: task.node,
        expectedStatus: task.status,
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: "owner",
        reason: comment || "approved",
        now,
      },
      now,
    );
    if (!res.ok) {
      throw new OrchestratorError(
        "transition-failed",
        `не удалось одобрить задачу ${key}: конфликт CAS`,
      );
    }
    approvedTask = res.task!;
  }

  let approvedContract: SpecContract | null = preTransitionApproveData
    ? preTransitionApproveData.contract
    : await resolveApproveContractForTask({
        key,
        store: deps.store,
        payloadObj,
        task: approvedTask,
        targetShaOverride: approvedTask.spec_sha ?? task.spec_sha,
        deps,
      });

  if (amendmentContract) {
    approvedContract = amendmentContract;
  }

  if (approvedContract) {
    if (approvedContract.kind === "mechanical") {
      const approvalId = `appr:${task.project_id ?? "proj"}:${key}:mech:${now}`;
      deps.store.saveSpecContract(
        {
          ...approvedContract,
          taskKey: key,
          projectId: task.project_id ?? undefined,
          approvalId,
        },
        now,
      );
      payloadObj.approval_id = approvalId;
      deps.store.updateTask(key, { payload: JSON.stringify(payloadObj) });
    } else {
      let specSha: string | undefined = preTransitionApproveData?.specSha;
      if (!specSha) {
        specSha =
          (approvedTask.spec_sha ||
          task.spec_sha ||
          approvedContract.specSha ||
          (payloadObj?.spec_sha ?? payloadObj?.specSha) ||
          task.acceptance_sha) as string | undefined;
        if (!specSha || specSha === "base") {
          const tRepo = deps.resolveTaskRepoContext
            ? await Promise.resolve(deps.resolveTaskRepoContext(task)).catch(() => null)
            : null;
          const proj = task.project_id && deps.resolveProject
            ? await Promise.resolve(deps.resolveProject(task.project_id)).catch(() => null)
            : deps.project ?? null;
          const repoRoot = tRepo?.repoRoot ?? proj?.repoPath ?? proj?.repoRoot ?? deps.repoRoot ?? deps.ctx?.cwd;
          const cmdRunner = deps.cmd ?? (deps.ctx as any)?.cmd;
          if (cmdRunner && repoRoot) {
            try {
              const r = await cmdRunner.run("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
              if (r.exitCode === 0 && r.stdout.trim().length === 40) {
                specSha = r.stdout.trim();
              }
            } catch {}
          }
        }
        if (!specSha || specSha === "base") {
          const cmdRunner = deps.cmd ?? (deps.ctx as any)?.cmd;
          if (!cmdRunner || deps.workGraphMode === "shadow") {
            specSha = `sha-${key.toLowerCase()}-${now}`;
          } else {
            throw new OrchestratorError(
              "spec-gate-violation",
              `spec-gate-violation: не удалось определить коммит спецификации (spec_sha) для задачи ${key}`,
            );
          }
        }
      }
      const approvalId = amendmentContract && amendmentApprovalId
        ? amendmentApprovalId
        : `appr:${task.project_id ?? "proj"}:${key}:${specSha}:${now}`;
      if (!amendmentContract || !amendmentApprovalId) {
        deps.store.saveSpecContract(
          {
            ...approvedContract,
            taskKey: key,
            projectId: task.project_id ?? undefined,
            specSha,
            isArchitectural: approvedContract.isArchitectural,
            approvalId,
          },
          now,
        );
      }

      // §44.1 п.8.1 (r34.71, PLUG-576): запись принятого диапазона спеки (правка после кода, А1 или А3).
      if (approvedContract.kind === "behavior_change") {
        if (amendPreSha && amendmentContract) {
          const reviewMatch = findLatestFinishedSpecReviewAttach(deps.store, key, {
            headSha: specSha,
            baseSha: amendPreSha,
          });
          deps.store.addSpecAcceptedRange(
            {
              taskKey: key,
              baseSha: amendPreSha,
              specSha,
              windowOutcome: reviewMatch?.windowOutcome ?? null,
            },
            now,
          );
        } else if (
          approvedRuleId === "rule-24-owner-gate-approve-pre-code" ||
          deps.workGraphMode === "shadow"
        ) {
          const a1Review = preTransitionApproveData
            ? preTransitionApproveData.a1Review
            : findLatestFinishedSpecReviewAttach(deps.store, key, { headSha: specSha });
          if (a1Review) {
            deps.store.addSpecAcceptedRange(
              {
                taskKey: key,
                baseSha: a1Review.baseSha,
                specSha,
                windowOutcome: a1Review.windowOutcome,
              },
              now,
            );
          } else if (preTransitionApproveData?.a3Result?.kind === "derived") {
            deps.store.addSpecAcceptedRange(
              {
                taskKey: key,
                baseSha: preTransitionApproveData.a3Result.baseSha,
                specSha,
                windowOutcome: null,
              },
              now,
            );
            deps.log?.info?.(
              `orchestrator: spec-accepted-range ${key}: derived ${preTransitionApproveData.a3Result.baseSha}`,
            );
          } else {
            deps.log?.info?.(
              `orchestrator: spec-accepted-range ${key}: unknown (no review)`,
            );
          }
        }
      }

      payloadObj.approval_id = approvalId;
      payloadObj.spec_sha = specSha;
      if (amendPreSha && amendmentContract) {
        appendSpecAmendHistory(payloadObj, {
          pre_sha: amendPreSha,
          previous_spec_sha: payloadObj.previous_spec_sha ?? null,
          spec_sha: specSha,
          at: now,
          outcome: "accepted",
        });
        payloadObj.spec_amended_sha = specSha;
        clearSpecAmendCycleFields(payloadObj);
        delete payloadObj.spec_amend_aborted_base_sha;
      }
      if (approvedContract.specPath) {
        payloadObj.spec_path = approvedContract.specPath;
      }
      if (approvedContract.adrPath) {
        payloadObj.adr_path = approvedContract.adrPath;
      }
      payloadObj.is_architectural = approvedContract.isArchitectural;
      deps.store.updateTask(key, { payload: JSON.stringify(payloadObj) });
    }
  }

  return { ok: true, task: approvedTask };
}

export async function runReleaseNote(
  taskKey: string,
  note: string | undefined,
  deps: {
    store: DelegationStore;
    ctx: PluginCliContext;
    workGraphMode: WorkGraphMode;
    now?: () => number;
  },
): Promise<{ ok: boolean; task: TaskQueueRow }> {
  if (deps.workGraphMode === "off") {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  const key = normalizeTaskKey(taskKey);
  const task = deps.store.getTask(key);
  if (!task) {
    throw new OrchestratorError(
      "task-not-found",
      `задача ${key} не найдена в очереди`,
    );
  }

  if (!note || note.trim().length === 0) {
    throw new OrchestratorError(
      "invalid-arguments",
      "заметка релиза не может быть пустой",
    );
  }

  const resolution = resolveTransition({
    route: task.route,
    node: task.node,
    status: task.status,
    event: { type: "release_note_provided", note: note.trim() },
    mode: task.confirmation_mode,
    counters: extractCounters(task),
  });

  if (!resolution.allowed) {
    throw new OrchestratorError(
      "invalid-status",
      `task is not waiting for release note (current: node=${task.node}, status=${task.status})`,
    );
  }

  const now = deps.now ? deps.now() : Date.now();
  const isOwner = isOwnerCalling(deps.ctx);
  const res = deps.store.transitionTask(
    {
      taskKey: key,
      expectedNode: "release",
      expectedStatus: "waiting_release_note",
      toNode: resolution.toNode,
      toStatus: resolution.toStatus,
      actor: isOwner ? "owner" : "coordinator",
      reason: resolution.reason,
      now,
      updates: { release_note: note.trim() },
    },
    now,
  );
  if (!res.ok) {
    throw new OrchestratorError(
      "transition-failed",
      `не удалось сохранить release note для задачи ${key}: конфликт CAS`,
    );
  }

  return { ok: true, task: res.task! };
}

// ── §28 / §31 (r34, ADR-0032): run-queue auto-transitions & checks ─────────

export const DEFAULT_ALLOWED_RUNNERS: readonly string[] = [
  "npm test",
  "npm run test",
  "npm run test:*",
  "npm run lint",
  "pytest",
  "cargo test",
  "go test ./...",
];

export const BARE_CHECK_RUNNERS = new Set([
  "npm test",
  "npm run test",
  "npm run test:*",
  "npm run lint",
  "pytest",
  "cargo test",
  "go test",
  "go test ./...",
]);

export const TEST_FILTER_FLAGS = new Set([
  "-k",
  "-t",
  "--test-name-pattern",
  "--testNamePattern",
  "-run",
  "--run",
  "--test",
  "--filter",
  "--testPathPattern",
  "-g",
  "--grep",
]);

export const ALLOWED_CONTRACT_FLAGS = new Set([
  "--",
  "-k",
  "-t",
  "--test-name-pattern",
  "--testNamePattern",
  "-run",
  "--run",
  "--test",
  "--filter",
  "--testPathPattern",
  "-g",
  "--grep",
  "-v",
  "-q",
  "--silent",
  "--bail",
  "-s",
  "--nocapture",
  "--release",
  "--no-coverage",
]);

export const FLAGS_WITH_VALUES = new Set([
  "-n",
  "--maxfail",
  "--jobs",
  "-j",
  "-p",
  "-c",
  "-o",
  "--config",
  "--test-concurrency",
  "--timeout",
  "--target",
  "--workers",
  "--retries",
  "-k",
  "-t",
  "--test-name-pattern",
  "--testNamePattern",
  "-run",
  "--run",
  "--test",
  "--filter",
  "--testPathPattern",
  "-g",
  "--grep",
  "--tb",
  "--features",
  "--package",
  "--bin",
  "--example",
  "--bench",
  "--profile",
  "--override-ini",
]);

export function splitRunnerPrefix(parts: string[]): {
  binary: string;
  prefixArgs: string[];
  restArgs: string[];
} {
  if (parts.length === 0) {
    return { binary: "", prefixArgs: [], restArgs: [] };
  }

  // npm commands: npm test, npm run test, npm run test:*
  if (parts[0] === "npm") {
    const ddIdx = parts.indexOf("--");
    if (ddIdx !== -1) {
      return {
        binary: "npm",
        prefixArgs: parts.slice(1, ddIdx + 1),
        restArgs: parts.slice(ddIdx + 1),
      };
    }
    if (parts[1] === "run") {
      return {
        binary: "npm",
        prefixArgs: parts.slice(1, 3),
        restArgs: parts.slice(3),
      };
    }
    if (parts[1] === "test") {
      return {
        binary: "npm",
        prefixArgs: ["test"],
        restArgs: parts.slice(2),
      };
    }
  }

  // cargo test
  if (parts[0] === "cargo" && parts[1] === "test") {
    return {
      binary: "cargo",
      prefixArgs: ["test"],
      restArgs: parts.slice(2),
    };
  }

  // go test
  if (parts[0] === "go" && parts[1] === "test") {
    return {
      binary: "go",
      prefixArgs: ["test"],
      restArgs: parts.slice(2),
    };
  }

  // node --test
  if (parts[0] === "node" && parts[1] === "--test") {
    return {
      binary: "node",
      prefixArgs: ["--test"],
      restArgs: parts.slice(2),
    };
  }

  // python / python3 -m pytest
  if (
    (parts[0] === "python" || parts[0] === "python3") &&
    parts[1] === "-m" &&
    parts[2] === "pytest"
  ) {
    return {
      binary: parts[0],
      prefixArgs: ["-m", "pytest"],
      restArgs: parts.slice(3),
    };
  }

  // pytest
  if (parts[0] === "pytest") {
    return {
      binary: "pytest",
      prefixArgs: [],
      restArgs: parts.slice(1),
    };
  }

  return {
    binary: parts[0],
    prefixArgs: [],
    restArgs: parts.slice(1),
  };
}

export function reorderFilterFlagsForNode(tokens: string[]): string[] {
  const filterFlags: string[] = [];
  const otherTokens: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      otherTokens.push(...tokens.slice(i));
      break;
    }
    const flagName = tok.split("=")[0];
    if (TEST_FILTER_FLAGS.has(flagName)) {
      filterFlags.push(tok);
      if (
        !tok.includes("=") &&
        i + 1 < tokens.length &&
        !tokens[i + 1].startsWith("-")
      ) {
        filterFlags.push(tokens[++i]);
      }
    } else {
      otherTokens.push(tok);
    }
  }
  return [...filterFlags, ...otherTokens];
}

export const reorderFlagsBeforeFiles = reorderFilterFlagsForNode;

export function hasTestFilter(cmdStr: string): boolean {
  const parts = cmdStr.trim().split(/\s+/);
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part === "--") continue;
    const flagName = part.split("=")[0];
    if (TEST_FILTER_FLAGS.has(flagName)) return true;
    if (part.includes("::")) return true;
  }
  return false;
}

export function validateCheckCommand(
  rawCmd: string,
  allowedRunners: readonly string[] = DEFAULT_ALLOWED_RUNNERS,
): { valid: boolean; reason?: string; binary?: string; args?: string[] } {
  const trimmed = rawCmd.trim();
  if (!trimmed) {
    return { valid: false, reason: "empty-command" };
  }

  // §31.3: Shell metacharacters forbidden
  if (/[;&|`$()<>]/.test(trimmed)) {
    return {
      valid: false,
      reason:
        "checks-refused: forbidden-command (shell metacharacters not allowed)",
    };
  }

  // §31.3: Forbidden download/arbitrary execution utilities
  const forbiddenBinaries = [
    "npx",
    "npm exec",
    "npm x",
    "npm init",
    "npm install",
    "npm i",
    "go run",
    "go install",
    "go get",
    "cargo install",
    "curl",
    "wget",
    "bash",
    "sh",
  ];
  for (const fb of forbiddenBinaries) {
    if (trimmed === fb || trimmed.startsWith(fb + " ")) {
      return {
        valid: false,
        reason: `checks-refused: forbidden-command (${fb} is not allowed in checks)`,
      };
    }
  }

  // §31.3: Forbidden flags: -exec, --import, -o, --pdb, --run-command, --script-shell, etc.
  const forbiddenFlags = [
    "-exec",
    "--import",
    "-o",
    "--pdb",
    "--run-command",
    "--script-shell",
    "--shell",
    "--toolchain",
    "--wrapper",
  ];
  const parts = trimmed.split(/\s+/);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    for (const ff of forbiddenFlags) {
      if (p === ff || p.startsWith(ff + "=")) {
        return {
          valid: false,
          reason: `checks-refused: forbidden-flag (${p} is not allowed in checks)`,
        };
      }
    }
    // Specially check cargo dangerous config options (wrapper, runner, linker)
    if (p === "--config" || p.startsWith("--config=")) {
      const configVal = p.startsWith("--config=")
        ? p.slice("--config=".length)
        : (parts[i + 1] ?? "");
      if (
        /(?:rustc-wrapper|target\..*\.runner|target\..*\.linker|build\.rustflags)/i.test(
          configVal,
        )
      ) {
        return {
          valid: false,
          reason: `checks-refused: forbidden-flag (${p} is not allowed in checks)`,
        };
      }
    }
  }

  // Check prefix against allowedRunners
  const matchesRunner = allowedRunners.some((runner) => {
    if (runner.endsWith("*")) {
      const prefix = runner.slice(0, -1);
      return trimmed.startsWith(prefix);
    }
    return trimmed === runner || trimmed.startsWith(runner + " ");
  });

  if (!matchesRunner) {
    return {
      valid: false,
      reason: `checks-refused: forbidden-command (${trimmed} does not match allowed runners)`,
    };
  }

  const { binary, prefixArgs, restArgs } = splitRunnerPrefix(parts);
  let args: string[];
  const isNodeTest =
    (binary === "node" && prefixArgs.includes("--test")) ||
    (binary === "npm" && prefixArgs.includes("--"));

  if (isNodeTest) {
    const reordered = reorderFilterFlagsForNode(restArgs);
    args = [...prefixArgs, ...reordered];
  } else {
    args = parts.slice(1);
  }
  return { valid: true, binary, args };
}

export const DEFAULT_ALLOWED_ENV_VARS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SHELL",
  "TERM",
  "TMPDIR",
  "NODE_ENV",
  "CI",
];

export const FORBIDDEN_EXTRA_ENV_PATTERN =
  /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

export function buildChecksEnvironment(
  extraEnvVars: string[] = [],
  allowedEnvVars: readonly string[] = DEFAULT_ALLOWED_ENV_VARS,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  for (const k of [...allowedEnvVars, ...extraEnvVars]) {
    if (FORBIDDEN_EXTRA_ENV_PATTERN.test(k)) {
      throw new OrchestratorError(
        "checks-invalid-env",
        `checks environment variable contains forbidden secret keyword: "${k}"`,
      );
    }
  }
  const allowedSet = new Set([...allowedEnvVars, ...extraEnvVars]);
  const env: NodeJS.ProcessEnv = {};
  for (const k of allowedSet) {
    if (sourceEnv[k] !== undefined) {
      env[k] = sourceEnv[k];
    }
  }
  return env;
}

export async function executeChecks(
  deps: {
    cmd?: CmdRunner;
    repoRoot?: string;
    worktreeDir?: string;
    acceptanceDir?: string;
  },
  task: TaskQueueRow,
  allowedRunners: readonly string[] = DEFAULT_ALLOWED_RUNNERS,
  checksConfig?: PolicyChecksConfig,
  overrideCommands?: string[],
): Promise<{ ok: boolean; exitCode: number; output?: string; notRun?: boolean; acceptanceVerified?: boolean }> {
  let payloadObj: Record<string, unknown> = {};
  if (task.payload) {
    try {
      payloadObj = JSON.parse(task.payload);
    } catch {}
  }

  let commands: string[] = [];
  const isOverride = Array.isArray(overrideCommands) && overrideCommands.length > 0;
  if (isOverride) {
    commands = overrideCommands!;
  } else if (Array.isArray(payloadObj.checks_commands) && payloadObj.checks_commands.length > 0) {
    commands = [...(payloadObj.checks_commands as string[])];
  } else if (typeof payloadObj.test_command === "string") {
    commands = [payloadObj.test_command];
  } else if (Array.isArray(checksConfig?.commands) && checksConfig.commands.length > 0) {
    commands = [...checksConfig.commands];
  } else if (payloadObj.checks_fail) {
    return {
      ok: false,
      exitCode: 1,
      output: String(payloadObj.checks_fail_output ?? "test failed"),
    };
  } else if (payloadObj.checks_not_run) {
    return {
      ok: false,
      exitCode: 1,
      notRun: true,
      output: "checks-refused: command not run",
    };
  } else {
    commands = ["npm test"];
  }

  // §34.5 (ADR-0037, Reviewer Б1-в): Post-code checks must also verify acceptance contract commands!
  let contractCommands: string[] = [];
  if (!isOverride) {
    if (Array.isArray(payloadObj.tdd_commands) && payloadObj.tdd_commands.length > 0) {
      contractCommands = payloadObj.tdd_commands as string[];
    } else if (task.acceptance_sha && deps.cmd && deps.repoRoot) {
      try {
        const normKey = normalizeTaskKey(task.task_key).toUpperCase();
        const acceptanceDir = normalizeAcceptanceDir(
          deps.acceptanceDir ?? DEFAULT_ACCEPTANCE_DIR,
        );
        const showRes = await deps.cmd.run("git", [
          "-C",
          deps.repoRoot,
          "show",
          `${task.acceptance_sha}:${acceptanceDir}/${normKey}.md`,
        ]);
        if (showRes.exitCode === 0 && showRes.stdout) {
          contractCommands = extractAcceptanceCommands(showRes.stdout, allowedRunners);
        }
      } catch {}
    }
  }

  // §31.3 / §34.5 (Reviewer Б1-в-1 / Б8): Machine checks on code phase must run in an isolated worktree on result_sha
  const targetSha =
    (typeof payloadObj.result_sha === "string" ? payloadObj.result_sha : null) ||
    (task.branch ? `refs/heads/${task.branch}` : null);

  let tmpWorktree: string | null = null;
  let workRoot = deps.worktreeDir ?? deps.repoRoot ?? process.cwd();

  if (!deps.worktreeDir && targetSha && deps.cmd && deps.repoRoot) {
    try {
      const headRes = await deps.cmd.run("git", ["-C", deps.repoRoot, "rev-parse", "HEAD"]);
      const targetRes = await deps.cmd.run("git", ["-C", deps.repoRoot, "rev-parse", targetSha]);
      const currentHead = headRes.exitCode === 0 ? headRes.stdout.trim() : null;
      const targetCommit = targetRes.exitCode === 0 ? targetRes.stdout.trim() : targetSha;

      if (currentHead && targetCommit && currentHead !== targetCommit) {
        const tmp = fs.mkdtempSync(
          path.join(os.tmpdir(), `bb-chk-${normalizeTaskKey(task.task_key)}-`),
        );
        const addRes = await deps.cmd.run("git", [
          "-C",
          deps.repoRoot,
          "worktree",
          "add",
          "--detach",
          tmp,
          targetSha,
        ]);
        if (addRes.exitCode === 0) {
          tmpWorktree = tmp;
          workRoot = tmp;
          const nmRepo = path.join(deps.repoRoot, "node_modules");
          const nmTmp = path.join(tmp, "node_modules");
          if (fs.existsSync(nmRepo) && !fs.existsSync(nmTmp)) {
            try {
              fs.symlinkSync(nmRepo, nmTmp, "junction");
            } catch {}
          }
        } else {
          try {
            fs.rmSync(tmp, { recursive: true, force: true });
          } catch {}
          return {
            ok: false,
            exitCode: 1,
            notRun: true,
            output: `checks-not-run: failed to create isolated worktree for checks at ${targetSha}: ${addRes.stderr || addRes.stdout}`,
          };
        }
      }
    } catch (err: any) {
      return {
        ok: false,
        exitCode: 1,
        notRun: true,
        output: `checks-not-run: failed to setup isolated checks worktree: ${err?.message ?? err}`,
      };
    }
  }

  try {
    // Verify that all test files referenced in contractCommands exist in workRoot
    if (contractCommands.length > 0 && workRoot) {
      for (const cmdStr of contractCommands) {
        const tokens = cmdStr.split(/\s+/).slice(1);
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok === "--") continue;
          if (tok.startsWith("-")) {
            const flagName = tok.split("=")[0];
            if (
              !tok.includes("=") &&
              FLAGS_WITH_VALUES.has(flagName) &&
              i + 1 < tokens.length &&
              !tokens[i + 1].startsWith("-")
            ) {
              i++;
            }
            continue;
          }
          if (/^\d+$/.test(tok) || tok === "true" || tok === "false") continue;
          const cleanPath = tok.split("::")[0];
          if (
            cleanPath === "./..." ||
            cleanPath === "..." ||
            cleanPath === "." ||
            cleanPath.endsWith("/...") ||
            cleanPath.includes("*")
          ) {
            continue;
          }
          if (
            cleanPath.includes("/") ||
            /\.(?:[tj]sx?|py|go|rs|c|cpp|h)$/i.test(cleanPath)
          ) {
            const resolved = path.resolve(workRoot, cleanPath);
            if (!fs.existsSync(resolved)) {
              return {
                ok: false,
                exitCode: 1,
                output: `checks-failed: acceptance test file "${cleanPath}" was not created by executor`,
              };
            }
          }
        }
        if (!commands.includes(cmdStr)) {
          commands.push(cmdStr);
        }
      }
    }

    let timeoutSeconds = 600;
    if (typeof payloadObj.checks_timeout_seconds === "number") {
      timeoutSeconds = payloadObj.checks_timeout_seconds;
    } else if (checksConfig?.timeout_seconds !== undefined) {
      timeoutSeconds = checksConfig.timeout_seconds;
    }
    timeoutSeconds = Math.max(30, Math.min(3600, timeoutSeconds));

    const extraEnv = Array.isArray(payloadObj.checks_extra_env)
      ? (payloadObj.checks_extra_env as string[])
      : checksConfig?.extraEnvVars ?? [];
    const allowedEnv = checksConfig?.allowedEnvVars ?? DEFAULT_ALLOWED_ENV_VARS;
    let env: NodeJS.ProcessEnv;
    try {
      env = buildChecksEnvironment(extraEnv, allowedEnv);
    } catch (e: any) {
      return {
        ok: false,
        exitCode: 1,
        notRun: true,
        output: `checks-invalid-env: ${e?.message ?? e}`,
      };
    }

    let lastOutput = "";
    for (const cmdStr of commands) {
      const val = validateCheckCommand(cmdStr, allowedRunners);
      if (!val.valid) {
        return { ok: false, exitCode: 1, notRun: true, output: val.reason };
      }

      if (deps.cmd && workRoot) {
        const res = await deps.cmd.run(val.binary!, val.args!, {
          cwd: workRoot,
          timeoutMs: timeoutSeconds * 1000,
          env,
          cleanEnv: true,
        });
        lastOutput = (res.stdout || res.stderr).trim();
        if (res.exitCode !== 0) {
          return {
            ok: false,
            exitCode: res.exitCode,
            output:
              (res.stderr || res.stdout).trim() ||
              `test failed with exit code ${res.exitCode}`,
          };
        }

        // §34.5 (Reviewer Б1-в-2): For acceptance contract commands, 0 matching tests is a failure!
        if (contractCommands.includes(cmdStr)) {
          if (didFilterMatchZeroTests(lastOutput)) {
            return {
              ok: false,
              exitCode: 1,
              output: `checks-failed: acceptance test command "${cmdStr}" matched 0 tests (test was not created or executed)`,
            };
          }
        }
      }
    }

    return {
      ok: true,
      exitCode: 0,
      output: lastOutput || "checks passed",
      acceptanceVerified: contractCommands.length > 0,
    };
  } finally {
    if (tmpWorktree && deps.cmd && deps.repoRoot) {
      await deps.cmd
        .run("git", ["-C", deps.repoRoot, "worktree", "remove", "--force", tmpWorktree])
        .catch(() => {});
      try {
        fs.rmSync(tmpWorktree, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function validateContractCommand(
  cmdStr: string,
  allowedRunners: readonly string[] = DEFAULT_ALLOWED_RUNNERS,
): { valid: boolean; binary?: string; args?: string[]; reason?: string } {
  const baseVal = validateCheckCommand(cmdStr, allowedRunners);
  if (!baseVal.valid) {
    return baseVal;
  }

  const parts = cmdStr.trim().split(/\s+/);
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part === "--") continue;
    if (part.startsWith("-")) {
      const flagName = part.split("=")[0];
      if (!ALLOWED_CONTRACT_FLAGS.has(flagName)) {
        return {
          valid: false,
          reason: `contract-refused: forbidden-flag (${flagName} is not permitted in acceptance contract command)`,
        };
      }
    }
  }

  return baseVal;
}

export function isTestFilePath(name: string): boolean {
  const trimmed = name.trim();
  const clean = trimmed.replace(/\s+\([\d.]+m?s\)$/, "").trim();
  return (
    /[/\\]/.test(clean) &&
    /\.(?:[cm]?[jt]sx?|json)$/i.test(clean)
  );
}

export function hasPositiveTestPassCount(output?: string): boolean {
  if (!output) return false;

  // 1. Pytest / Jest / Vitest: "1 passed", "2 passed", etc. (where number > 0)
  if (/\b[1-9]\d*\s+passed\b/i.test(output)) return true;

  // 2. Cargo: "test result: ok. 1 passed"
  if (/test result:\s*ok\.\s*[1-9]\d*\s+passed/i.test(output)) return true;

  // 3. Go: "--- PASS: TestName" or "ok <pkg> <dur>" WITHOUT "[no tests to run]"
  if (/---\s*PASS:\s+\S+/i.test(output)) return true;
  const goOkLines = output.match(/^[ \t]*ok\s+\S+\s+[\d.]+s.*$/gm);
  if (goOkLines && goOkLines.some((line) => !line.includes("[no tests to run]"))) {
    return true;
  }

  // 4. Node / TAP: check for passed tests whose names are NOT test file path wrappers!
  // Spec reporter checkmarks: "✔ <test_name>"
  const checkMatches = output.match(/^[ \t]*[✔✓]\s+(.+)$/gm);
  if (checkMatches) {
    for (const m of checkMatches) {
      const rawName = m.replace(/^[ \t]*[✔✓]\s+/, "").replace(/\s+\([\d.]+m?s\)$/, "").trim();
      if (!isTestFilePath(rawName)) {
        return true;
      }
    }
  }

  // TAP reporter: "ok <N> - <test_name>"
  const tapMatches = output.match(/^[ \t]*ok\s+\d+\s+-\s+(.+?)(?:\s+#.*)?$/gm);
  if (tapMatches) {
    for (const m of tapMatches) {
      const rawName = m.replace(/^[ \t]*ok\s+\d+\s+-\s+/, "").replace(/\s+#.*$/, "").trim();
      if (!isTestFilePath(rawName)) {
        return true;
      }
    }
  }

  return false;
}

export function didFilterMatchZeroTests(output?: string): boolean {
  if (!output) return false;
  // If positive passed tests were detected, tests DID run!
  if (hasPositiveTestPassCount(output)) return false;

  // Node 22 spec reporter: checkmark lines exist, but ALL of them are file paths!
  const checkMatches = output.match(/^[ \t]*[✔✓]\s+(.+)$/gm);
  if (checkMatches && checkMatches.length > 0) {
    const allFilePaths = checkMatches.every((m) =>
      isTestFilePath(m.replace(/^[ \t]*[✔✓]\s+/, "")),
    );
    if (allFilePaths) return true;
  }

  // TAP 13: 1..0 plan
  if (/\b1\.\.0\b/.test(output)) return true;

  // Standard runner zero-match indicators
  if (/no tests found/i.test(output)) return true;
  if (/ran 0 test suites/i.test(output)) return true;
  if (/0\s+passed,\s*0\s+total/i.test(output)) return true;
  if (/\b0\s+tests?\s+passed\b.*\b0\s+total\b/i.test(output)) return true;
  if (/total:\s*0/i.test(output) && /passed:\s*0/i.test(output)) return true;
  if (/(?:#|ℹ)\s*tests\s+0\b/i.test(output)) return true;
  if (/(?:#|ℹ)\s*pass\s+0\b.*(?:#|ℹ)\s*fail\s+0\b/i.test(output)) return true;
  if (/collected 0 items/i.test(output)) return true;
  if (/no tests ran/i.test(output)) return true;
  if (/no tests collected/i.test(output)) return true;
  if (/running 0 tests/i.test(output)) return true;
  if (/0 passed;\s*0 failed;\s*0 ignored/i.test(output)) return true;
  if (/warning: no tests to run/i.test(output)) return true;
  if (/\[no tests to run\]/i.test(output)) return true;
  if (/\[no test files\]/i.test(output)) return true;

  return false;
}

export function isTargetedCheckCommand(
  cmdStr: string,
  allowedRunners: readonly string[] = DEFAULT_ALLOWED_RUNNERS,
): boolean {
  const trimmed = cmdStr.trim();
  if (!trimmed || trimmed.startsWith("#")) return false;

  // Lint is never an acceptance/TDD test runner
  if (/^npm\s+run\s+lint\b/.test(trimmed)) return false;

  let matchedPrefix = "";
  for (const runner of allowedRunners) {
    if (runner.endsWith("*")) {
      const p = runner.slice(0, -1);
      if (trimmed.startsWith(p)) {
        const nextSpace = trimmed.indexOf(" ", p.length);
        matchedPrefix = nextSpace === -1 ? trimmed : trimmed.slice(0, nextSpace);
        break;
      }
    } else {
      if (trimmed === runner || trimmed.startsWith(runner + " ")) {
        matchedPrefix = runner;
        break;
      }
    }
  }

  if (!matchedPrefix) {
    const firstWord = trimmed.split(/\s+/)[0];
    if (allowedRunners.includes(firstWord)) {
      matchedPrefix = firstWord;
    } else {
      return false;
    }
  }

  const remainder = trimmed.slice(matchedPrefix.length).trim();
  if (!remainder) {
    return false;
  }

  const tokens = remainder.split(/\s+/).filter(Boolean);
  let hasFilter = false;
  let hasPathOrTarget = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") continue;

    if (tok.startsWith("-")) {
      const flagName = tok.split("=")[0];
      if (TEST_FILTER_FLAGS.has(flagName)) {
        hasFilter = true;
        break;
      }
      if (!tok.includes("=") && FLAGS_WITH_VALUES.has(flagName)) {
        i++;
      }
      continue;
    }

    if (/^\d+$/.test(tok) || tok === "true" || tok === "false") {
      continue;
    }

    const clean = tok.split("::")[0];
    if (
      clean.includes("/") ||
      clean.includes("\\") ||
      tok.includes("::") ||
      /\.(?:[tj]sx?|py|go|rs)$/i.test(clean) ||
      /^(?:test_|.+_test)/i.test(clean) ||
      clean === "./..." ||
      clean === "..."
    ) {
      hasPathOrTarget = true;
      break;
    }
  }

  return hasFilter || hasPathOrTarget;
}

export function extractAcceptanceCommands(
  markdownText: string,
  allowedRunners: readonly string[] = DEFAULT_ALLOWED_RUNNERS,
): string[] {
  const commands: string[] = [];

  // 1. Check YAML frontmatter strictly for tdd_commands
  const frontmatterMatch = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (frontmatterMatch) {
    const fm = frontmatterMatch[1];
    const lines = fm.split("\n");
    let inTdd = false;
    for (const l of lines) {
      const trimmed = l.trim();
      const inlineMatch = trimmed.match(/^tdd_commands:\s*\[(.*)\]\s*$/);
      if (inlineMatch) {
        const items = inlineMatch[1].split(",");
        for (const item of items) {
          const cmdCandidate = item.trim().replace(/^["']|["']$/g, "").trim();
          if (cmdCandidate) {
            const val = validateContractCommand(cmdCandidate, allowedRunners);
            if (val.valid && isTargetedCheckCommand(cmdCandidate, allowedRunners) && !commands.includes(cmdCandidate)) {
              commands.push(cmdCandidate);
            }
          }
        }
        inTdd = false;
        continue;
      }

      if (/^tdd_commands:/.test(trimmed)) {
        inTdd = true;
        continue;
      }
      if (inTdd) {
        if (/^[a-zA-Z0-9_]+:/.test(trimmed)) {
          inTdd = false;
          continue;
        }
        if (trimmed.startsWith("-")) {
          const cmdCandidate = trimmed.replace(/^-\s*/, "").replace(/^["']|["']$/g, "").trim();
          if (cmdCandidate) {
            const val = validateContractCommand(cmdCandidate, allowedRunners);
            if (val.valid && isTargetedCheckCommand(cmdCandidate, allowedRunners) && !commands.includes(cmdCandidate)) {
              commands.push(cmdCandidate);
            }
          }
        }
      }
    }
  }

  // 2. Check dedicated sections with code blocks (bash / sh)
  const lines = markdownText.split("\n");
  let inDedicatedSection = false;
  let inCodeBlock = false;
  let codeBlockLang = "";

  for (const line of lines) {
    const trimmed = line.trim();

    // Strictly: ## Тесты договора приёмки | ## Acceptance Tests | ## Команды верификации
    if (/^##\s+(?:тест[ыа]\s+договора(?:\s+при[её]мки)?|acceptance\s+tests?|команд[ыа]\s+верификации)\s*$/i.test(trimmed)) {
      inDedicatedSection = true;
      continue;
    } else if (/^#{1,2}\s+/.test(trimmed) && inDedicatedSection) {
      // H1 or H2 closes the dedicated section; H3 (###) does NOT
      inDedicatedSection = false;
    }

    if (trimmed.startsWith("```")) {
      if (inCodeBlock) {
        inCodeBlock = false;
        codeBlockLang = "";
      } else {
        inCodeBlock = true;
        codeBlockLang = trimmed.slice(3).trim().toLowerCase();
      }
      continue;
    }

    if (inCodeBlock && inDedicatedSection) {
      const isAllowedScriptBlock = codeBlockLang === "bash" || codeBlockLang === "sh";
      if (isAllowedScriptBlock) {
        if (trimmed && !trimmed.startsWith("#")) {
          const val = validateContractCommand(trimmed, allowedRunners);
          if (val.valid && isTargetedCheckCommand(trimmed, allowedRunners) && !commands.includes(trimmed)) {
            commands.push(trimmed);
          }
        }
      }
    }
  }

  return commands;
}

export type TddVerificationOutcome =
  | "red_confirmed"
  | "skipped_new_test"
  | "skipped_no_commands"
  | "vacuous"
  | "not_run";

export interface TddVerificationResult {
  ok: boolean;
  failedAsExpected: boolean;
  outcome?: TddVerificationOutcome;
  notRun?: boolean;
  output?: string;
  newTestFiles?: string[];
  commands?: string[];
}

export async function runTddFailFirstVerification(
  deps: { cmd?: CmdRunner; repoRoot?: string; acceptanceDir?: string },
  task: TaskQueueRow,
  acceptanceSha: string | null,
  allowedRunners: readonly string[] = DEFAULT_ALLOWED_RUNNERS,
  checksConfig?: PolicyChecksConfig,
): Promise<TddVerificationResult> {
  // §34.5 / Reviewer Б2: without acceptance_sha, no verification
  if (!acceptanceSha) {
    return {
      ok: true,
      failedAsExpected: true,
      outcome: "skipped_no_commands",
      output: "tdd check skipped: no acceptance sha",
    };
  }

  let payloadObj: Record<string, unknown> = {};
  if (task.payload) {
    try {
      payloadObj = JSON.parse(task.payload);
    } catch {}
  }
  if (payloadObj.skip_tdd_check) {
    return {
      ok: true,
      failedAsExpected: true,
      outcome: "skipped_no_commands",
      output: "tdd check skipped by configuration",
    };
  }
  if (payloadObj.mock_acceptance_vacuous) {
    return {
      ok: true,
      failedAsExpected: false,
      outcome: "vacuous",
      output:
        "acceptance-contract-vacuous: договор приёмки уже полностью проходит на неизменённом коде",
    };
  }
  if (payloadObj.mock_acceptance_red) {
    return {
      ok: true,
      failedAsExpected: true,
      outcome: "red_confirmed",
      output: "tdd fail-first verified: tests failed on base commit as expected",
    };
  }

  // 1. Explicit commands from payload (prioritize tdd_commands)
  let commands: string[] | undefined =
    Array.isArray(payloadObj.tdd_commands) && payloadObj.tdd_commands.length > 0
      ? (payloadObj.tdd_commands as string[])
      : undefined;

  // 2. Extract from acceptance contract markdown on acceptanceSha
  if (!commands && deps.cmd && deps.repoRoot) {
    try {
      const normKey = normalizeTaskKey(task.task_key).toUpperCase();
      const acceptanceDir = normalizeAcceptanceDir(
        deps.acceptanceDir ?? DEFAULT_ACCEPTANCE_DIR,
      );
      const showRes = await deps.cmd.run("git", [
        "-C",
        deps.repoRoot,
        "show",
        `${acceptanceSha}:${acceptanceDir}/${normKey}.md`,
      ]);
      if (showRes.exitCode === 0 && showRes.stdout) {
        const extracted = extractAcceptanceCommands(showRes.stdout, allowedRunners);
        if (extracted.length > 0) {
          commands = extracted;
        }
      }
    } catch {}
  }

  // §34.5 / Reviewer Б1: if contract has no explicit test items in dedicated block, skip check.
  // Never run bare runners or entire project test suite on base code!
  if (!commands || commands.length === 0) {
    return {
      ok: true,
      failedAsExpected: true,
      outcome: "skipped_no_commands",
      output: "tdd check skipped: no explicit acceptance test commands configured",
    };
  }

  if (!deps.cmd || !deps.repoRoot) {
    return {
      ok: true,
      failedAsExpected: true,
      outcome: "skipped_no_commands",
      output: "tdd check skipped: no cmd runner",
    };
  }

  // §34.5 (ADR-0037): Run checks in an isolated worktree at acceptanceSha
  let tmpDir: string | null = null;
  try {
    try {
      tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `bb-tdd-${task.task_key}-`),
      );
    } catch (e: any) {
      return {
        ok: false,
        failedAsExpected: false,
        notRun: true,
        outcome: "not_run",
        commands,
        output: `mkdtemp failed: ${e?.message ?? e}`,
      };
    }

    const addRes = await deps.cmd.run("git", [
      "-C",
      deps.repoRoot,
      "worktree",
      "add",
      "--detach",
      tmpDir,
      acceptanceSha,
    ]);
    if (addRes.exitCode !== 0) {
      return {
        ok: false,
        failedAsExpected: false,
        notRun: true,
        outcome: "not_run",
        commands,
        output: `git worktree add failed: ${addRes.stderr}`,
      };
    }

    // Classify commands into runnable (targeting existing tests) vs new test files
    const runnableCommands: string[] = [];
    const newTestFiles: string[] = [];

    for (const cmdStr of commands) {
      const tokens = cmdStr.split(/\s+/).slice(1);
      const fileCandidates: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok === "--") continue;
        if (tok.startsWith("-")) {
          const flagName = tok.split("=")[0];
          if (!tok.includes("=") && FLAGS_WITH_VALUES.has(flagName) && i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) {
            i++;
          }
          continue;
        }
        if (/^\d+$/.test(tok) || tok === "true" || tok === "false") continue;
        const cleanPath = tok.split("::")[0];
        if (
          cleanPath === "./..." ||
          cleanPath === "..." ||
          cleanPath === "." ||
          cleanPath.endsWith("/...") ||
          cleanPath.includes("*")
        ) {
          continue;
        }
        if (
          cleanPath.includes("/") ||
          /\.(?:[tj]sx?|py|go|rs|c|cpp|h)$/i.test(cleanPath)
        ) {
          fileCandidates.push(cleanPath);
        }
      }

      if (fileCandidates.length > 0) {
        let allFilesNew = true;
        for (const fc of fileCandidates) {
          const resolvedPath = path.resolve(tmpDir, fc);
          if (fs.existsSync(resolvedPath)) {
            allFilesNew = false;
          } else {
            if (!newTestFiles.includes(fc)) {
              newTestFiles.push(fc);
            }
          }
        }
        if (allFilesNew) {
          // This command targets a new test file not yet created on acceptance_sha
          continue;
        }
      }

      runnableCommands.push(cmdStr);
    }

    // If all commands target new test files, skip verification with failedAsExpected: true
    if (runnableCommands.length === 0) {
      return {
        ok: true,
        failedAsExpected: true,
        outcome: "skipped_new_test",
        newTestFiles,
        commands,
        output: `tdd check skipped: new test file(s) to be created during code phase (${newTestFiles.join(", ")})`,
      };
    }

    const nmRepo = path.join(deps.repoRoot, "node_modules");
    const nmTmp = path.join(tmpDir, "node_modules");
    if (fs.existsSync(nmRepo) && !fs.existsSync(nmTmp)) {
      try {
        fs.symlinkSync(nmRepo, nmTmp, "junction");
      } catch {}
    }

    // Run each runnable command individually (Reviewer Б1-а-3)
    let confirmedRed = false;
    let skippedNewTest = false;
    let notRunFailure: {
      ok: false;
      failedAsExpected: false;
      notRun: true;
      outcome: "not_run";
      commands: string[];
      output: string;
    } | null = null;

    for (const cmdStr of runnableCommands) {
      const { binary } = splitRunnerPrefix(cmdStr.trim().split(/\s+/));
      const isPytest = binary === "pytest" || binary === "python" || binary === "python3";
      const singleRes = await executeChecks(
        {
          cmd: deps.cmd,
          repoRoot: tmpDir,
          worktreeDir: tmpDir,
          acceptanceDir: deps.acceptanceDir,
        },
        task,
        allowedRunners,
        checksConfig,
        [cmdStr],
      );

      if (singleRes.notRun) {
        notRunFailure = {
          ok: false,
          failedAsExpected: false,
          notRun: true,
          outcome: "not_run",
          commands,
          output: `tdd check not run: ${singleRes.output}`,
        };
        break;
      }

      const isPytestNoTests = isPytest && singleRes.exitCode === 5;
      const isZeroMatchingTests = didFilterMatchZeroTests(singleRes.output);

      // §34.5 (Reviewer Б3 / Б4):
      // If command failed (exitCode !== 0):
      //   - pytest exit code 5 means no tests collected -> skipped_new_test
      //   - other non-zero exit codes mean test failed on base commit as expected for TDD! -> confirmedRed = true
      // If command succeeded (exitCode === 0):
      //   - if zero matching tests confirmed (isZeroMatchingTests) -> skipped_new_test
      //   - otherwise, existing tests passed on base commit (do NOT mark skippedNewTest, contract may be vacuous)
      if (singleRes.exitCode !== 0) {
        if (isPytestNoTests) {
          skippedNewTest = true;
        } else {
          confirmedRed = true;
        }
      } else {
        if (isZeroMatchingTests) {
          skippedNewTest = true;
        }
      }
    }

    if (notRunFailure) {
      return notRunFailure;
    }

    if (confirmedRed) {
      return {
        ok: true,
        failedAsExpected: true,
        outcome: "red_confirmed",
        newTestFiles,
        commands,
        output: `tdd fail-first verified: tests failed on base commit as expected`,
      };
    }

    if (skippedNewTest || newTestFiles.length > 0) {
      const details =
        newTestFiles.length > 0
          ? `new test file(s) to be created during code phase (${newTestFiles.join(", ")})`
          : `new test case to be created during code phase (0 tests matched on base commit)`;
      return {
        ok: true,
        failedAsExpected: true,
        outcome: "skipped_new_test",
        newTestFiles,
        commands,
        output: `tdd check skipped: ${details}`,
      };
    }

    return {
      ok: true,
      failedAsExpected: false,
      outcome: "vacuous",
      commands,
      output:
        "acceptance-contract-vacuous: договор приёмки уже полностью проходит на неизменённом коде",
    };
  } finally {
    if (tmpDir) {
      try {
        await deps.cmd.run("git", [
          "-C",
          deps.repoRoot,
          "worktree",
          "remove",
          "--force",
          tmpDir,
        ]);
      } catch {}
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function formatDesignCheckPacket(params: {
  taskKey: string;
  acceptanceText: string;
  netDiff: string;
  checksRunJson?: string;
  reviewVerdict?: string;
  reviewComments?: string;
}): string {
  return [
    `# Входные материалы проверки архитектуры и договора приёмки (${params.taskKey})`,
    "",
    "## 1. Договор приёмки",
    params.acceptanceText,
    "",
    "## 2. Нетто-дифф реализации",
    "```diff",
    params.netDiff,
    "```",
    "",
    "## 3. Протокол машинных проверок",
    "```json",
    params.checksRunJson ?? "{}",
    "```",
    "",
    "## 4. Отчёт код-ревью",
    `Вердикт: ${params.reviewVerdict ?? "OK"}`,
    params.reviewComments ?? "Замечаний нет.",
    "",
    "---",
    'Верни вердикт строгим JSON последней строкой: {"verdict":"OK"|"CHANGES","blockers":N,"target":"code"|"design"|"spec"}',
  ].join("\n");
}

export async function checkAcceptanceTampered(
  deps: { cmd?: CmdRunner; repoRoot?: string; acceptanceDir?: string },
  task: TaskQueueRow,
  resultSha: string,
): Promise<boolean> {
  let payloadObj: Record<string, unknown> = {};
  if (task.payload) {
    try {
      payloadObj = JSON.parse(task.payload);
    } catch {}
  }
  if (payloadObj.acceptance_tampered === true) {
    return true;
  }
  if (!task.acceptance_sha) {
    return false;
  }
  if (deps.cmd && deps.repoRoot) {
    const normKey = normalizeTaskKey(task.task_key).toUpperCase();
    const acceptanceDir = normalizeAcceptanceDir(
      deps.acceptanceDir ?? DEFAULT_ACCEPTANCE_DIR,
    );
    const res = await deps.cmd.run(
      "git",
      [
        "diff",
        "--name-only",
        `${task.acceptance_sha}..${resultSha}`,
        "--",
        `${acceptanceDir}/${normKey}.md`,
      ],
      { cwd: deps.repoRoot },
    );
    if (res.exitCode !== 0) {
      // §31.4: git diff failure must not fail-open (tampered = true)
      return true;
    }
    if (res.stdout.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export async function commitAcceptanceContract(
  cmd: CmdRunner,
  repoRoot: string,
  branch: string,
  taskKey: string,
  content: string,
  acceptanceDir?: string,
): Promise<string> {
  const normKey = normalizeTaskKey(taskKey).toUpperCase();
  const effectiveAcceptanceDir = normalizeAcceptanceDir(
    acceptanceDir ?? DEFAULT_ACCEPTANCE_DIR,
  );
  const relPath = `${effectiveAcceptanceDir}/${normKey}.md`;

  const hashRes = await cmd.run("git", ["hash-object", "-w", "--stdin"], {
    cwd: repoRoot,
    stdin: content,
  });
  if (hashRes.exitCode !== 0) {
    throw new OrchestratorError(
      "git-failed",
      `git hash-object failed: ${hashRes.stderr}`,
    );
  }
  const blobSha = hashRes.stdout.trim();

  const parentRes = await cmd.run(
    "git",
    ["rev-parse", `refs/heads/${branch}`],
    { cwd: repoRoot },
  );
  if (parentRes.exitCode !== 0) {
    throw new OrchestratorError(
      "git-failed",
      `branch refs/heads/${branch} not found: ${parentRes.stderr}`,
    );
  }
  const parentSha = parentRes.stdout.trim();

  // §34.5 (Reviewer Non-blocker 5): If contract blob on parentSha is identical, reuse parentSha without creating duplicate commit
  const existingBlobRes = await cmd.run(
    "git",
    ["rev-parse", `${parentSha}:${relPath}`],
    { cwd: repoRoot },
  );
  if (
    existingBlobRes.exitCode === 0 &&
    existingBlobRes.stdout.trim() === blobSha
  ) {
    return parentSha;
  }

  const tempIndex = path.join(
    repoRoot,
    `.git/index_acc_${Date.now()}_${Math.random().toString(36).slice(2)}`,
  );
  try {
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    const readTreeRes = await cmd.run("git", ["read-tree", `${parentSha}^{tree}`], {
      cwd: repoRoot,
      env,
    });
    if (readTreeRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `git read-tree failed: ${readTreeRes.stderr || readTreeRes.stdout}`,
      );
    }
    const updateRes = await cmd.run(
      "git",
      ["update-index", "--add", "--cacheinfo", "100644", blobSha, relPath],
      { cwd: repoRoot, env },
    );
    if (updateRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `git update-index failed: ${updateRes.stderr}`,
      );
    }
    const writeTreeRes = await cmd.run("git", ["write-tree"], {
      cwd: repoRoot,
      env,
    });
    if (writeTreeRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `git write-tree failed: ${writeTreeRes.stderr}`,
      );
    }
    const treeSha = writeTreeRes.stdout.trim();

    const commitMsg = `docs: договор приёмки ${normKey} (§31)`;
    const commitRes = await cmd.run(
      "git",
      ["commit-tree", treeSha, "-p", parentSha, "-m", commitMsg],
      { cwd: repoRoot, env },
    );
    if (commitRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `git commit-tree failed: ${commitRes.stderr}`,
      );
    }
    const commitSha = commitRes.stdout.trim();

    const updateRefRes = await cmd.run(
      "git",
      ["update-ref", `refs/heads/${branch}`, commitSha, parentSha],
      { cwd: repoRoot, env },
    );
    if (updateRefRes.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `git update-ref failed: ${updateRefRes.stderr}`,
      );
    }

    return commitSha;
  } finally {
    try {
      if (existsSync(tempIndex)) unlinkSync(tempIndex);
    } catch {}
  }
}

function parsePayload(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function clearSpecAmendCycleFields(payload: Record<string, unknown>): void {
  for (const key of [
    "pre_spec_amend_sha", "previous_spec_sha", "spec_amend_origin",
    "spec_amend_from_node", "spec_amend_started_at", "spec_amend_design_pass",
  ]) delete payload[key];
}

function appendSpecAmendHistory(payload: Record<string, unknown>, entry: Record<string, unknown>): void {
  const old = Array.isArray(payload.spec_amend_history) ? payload.spec_amend_history : [];
  payload.spec_amend_history = [...old.slice(-9), entry];
}

/**
 * Nodes through which an open post-code amendment may travel without being
 * accepted or aborted.  owner_gate counts only while it is the pre-code gate.
 */
function isSpecAmendContinuationNode(node: TaskNode, payload: Record<string, unknown>): boolean {
  if (node === "spec" || node === "spec_review" || node === "design") return true;
  return node === "owner_gate" && payload.gate_stage === "pre_code";
}

function isSpecAmendAcceptanceRule(resolution: TransitionResolution): boolean {
  return resolution.toNode === "code" &&
    (resolution.ruleId === "rule-17-feature-spec-review-ok-auto" ||
      resolution.ruleId === "rule-24-owner-gate-approve-pre-code");
}

/** PLUG-432: refusal while an open amendment has no contract on its reviewed SHA. */
export function specAmendContractPendingError(
  taskKey: string,
  payload: Record<string, unknown>,
  taskMode: WorkGraphMode,
  task?: TaskQueueRow,
): OrchestratorError {
  const pre = typeof payload.pre_spec_amend_sha === "string" ? payload.pre_spec_amend_sha : "?";
  const candidate = [task?.spec_sha, payload.spec_sha, payload.specSha]
    .find((value): value is string =>
      typeof value === "string" &&
      /^[0-9a-f]{40}$/i.test(value) &&
      value !== pre,
    );
  const rangeEnd = candidate ?? "новой версии спецификации";
  const message = `spec-gate-violation: правка спецификации задачи ${taskKey} после кода (от ${pre}) ещё не принята: договор приёмки на проверенную версию спецификации не записан`;
  if (taskMode === "strict") {
    const statusCommand = `bb orchestrator status ${taskKey}`;
    const manualReturn =
      task?.route === "feature" && task.node === "spec_review" && task.status === "running"
        ? `; пока задача feature остаётся в spec_review/running, допустим ручной возврат: bb orchestrator reject ${taskKey} --target spec --reason spec-amend-pending`
        : "";
    return new OrchestratorError(
      "spec-gate-violation",
      message,
      `Задача ждёт в spec_review: правка спецификации ${pre}..${rangeEnd} ещё не принята, конвейер run-queue не переведёт её в code. Проверь состояние графа: ${statusCommand}${manualReturn}`,
    );
  }
  const hint = candidate
    ? `Задача ждёт в spec_review: прогони spec_review диапазона ${pre}..${candidate} (bb orchestrator delegate ${taskKey} --level review --kind spec_review --base-sha ${pre} --from ${candidate}) или верни её на правку спецификации`
    : `Задача ждёт в spec_review: сначала сдай чистый документационный коммит спецификации поверх ${pre}, затем прогони spec_review диапазона от ${pre} до нового коммита спецификации или верни её на правку спецификации`;
  return new OrchestratorError("spec-gate-violation", message, hint);
}

/** PLUG-432: open/update/close the post-code spec amendment cycle in payload. */
function applySpecAmendLifecycleToPayload(opts: {
  store?: DelegationStore;
  task: TaskQueueRow;
  payload: Record<string, unknown>;
  resolution: TransitionResolution;
  now: number;
  actor?: string;
  contractSpecSha?: string | null;
  verifiedCodeTip?: string | null;
}): void {
  const { task, payload, resolution, now, actor } = opts;
  if (resolution.action?.setPayload) Object.assign(payload, resolution.action.setPayload);
  const openingCodeTip = opts.verifiedCodeTip !== undefined
    ? opts.verifiedCodeTip
    : (isRealResultSha(task.result_sha) ? task.result_sha : null);
  if (resolution.toNode === "spec" && !payload.pre_spec_amend_sha && isRealResultSha(openingCodeTip)) {
    const previous = opts.contractSpecSha ?? opts.store?.getSpecContract(task.task_key)?.spec_sha ?? task.spec_sha ??
      (typeof payload.spec_sha === "string" ? payload.spec_sha : null);
    payload.pre_spec_amend_sha = openingCodeTip;
    if (previous) payload.previous_spec_sha = previous;
    payload.spec_amend_origin = (resolution.action?.setPayload?.spec_amend_origin as string | undefined) ?? payload.spec_amend_origin ?? "reject";
    payload.spec_amend_from_node = task.node;
    payload.spec_amend_started_at = now;
    payload.spec_amend_cycles = (Number(payload.spec_amend_cycles) || 0) + 1;
    for (const key of [
      "spec_review_verdict", "spec_review_blockers", "spec_gate_error", "spec_gate_hint",
      "review_verdict", "review_blockers", "design_check_verdict", "design_check_blockers",
      "design_check_target", "spec_done", "code_done", "spec_amend_aborted_base_sha",
    ]) delete payload[key];
  }
  if (!payload.pre_spec_amend_sha) return;
  if (resolution.toNode === "design") {
    payload.spec_amend_design_pass = true;
    return;
  }
  const contractRow = opts.store?.getSpecContract(task.task_key);
  const acceptedIntoCode = isSpecAmendAcceptanceRule(resolution) &&
    typeof task.spec_sha === "string" && task.spec_sha.length > 0 &&
    contractRow?.spec_sha === task.spec_sha &&
    Boolean(contractRow?.approval_id && contractRow.approval_id.trim());
  if (acceptedIntoCode) {
    appendSpecAmendHistory(payload, {
      pre_sha: payload.pre_spec_amend_sha,
      previous_spec_sha: payload.previous_spec_sha ?? null,
      spec_sha: task.spec_sha,
      at: now,
      outcome: "accepted",
    });
    payload.spec_amended_sha = task.spec_sha;
    clearSpecAmendCycleFields(payload);
    delete payload.spec_amend_aborted_base_sha;
    return;
  }
  // Rules 17/24 are the regular acceptance exits.  Without a contract on the
  // reviewed SHA they never abort the cycle: the caller refuses the
  // transition and the task waits in its node with the cycle still open.
  if (isSpecAmendAcceptanceRule(resolution)) return;
  // Dequeue keeps the same node while changing only the status; it is still
  // an external exit from the amendment cycle and must abort it.
  const dequeueAbort = resolution.ruleId === "rule-75-dequeue";
  const abortToCode = resolution.toNode === "code" &&
    !isSpecAmendContinuationNode(resolution.toNode, payload);
  const aborted = dequeueAbort || !isSpecAmendContinuationNode(resolution.toNode, payload);
  if (aborted) {
    if (abortToCode) payload.spec_amend_aborted_base_sha = payload.pre_spec_amend_sha;
    appendSpecAmendHistory(payload, {
      pre_sha: payload.pre_spec_amend_sha,
      previous_spec_sha: payload.previous_spec_sha ?? null,
      spec_sha: null,
      at: now,
      outcome: "aborted",
      actor: actor ?? "owner",
    });
    clearSpecAmendCycleFields(payload);
    delete payload.spec_amended_sha;
  }
}

/**
 * PLUG-432: an explicit owner exit (rule 75 dequeue, rule 76 resume) that
 * aborted an open amendment restores the contract the amendment revoked.
 * Called strictly after the successful CAS transition; acceptance exits
 * (rules 17/24) never reach here.
 */
function restoreSpecContractAfterAbort(opts: {
  store: DelegationStore;
  task: TaskQueueRow;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  resolution: TransitionResolution;
  now: number;
}): void {
  const { store, task, before, after, resolution, now } = opts;
  if (resolution.ruleId !== "rule-75-dequeue" && resolution.ruleId !== "rule-76-resume-blocked") return;
  if (typeof before.pre_spec_amend_sha !== "string" || typeof after.pre_spec_amend_sha === "string") return;
  const previous = typeof before.previous_spec_sha === "string" ? before.previous_spec_sha : null;
  if (!previous) return;
  const row = store.getSpecContract(task.task_key);
  const approvalId = `appr:${task.project_id ?? "proj"}:${task.task_key}:${previous}:${now}`;
  store.saveSpecContract(
    {
      taskKey: task.task_key,
      projectId: task.project_id,
      kind: row?.kind ?? (task.route === "fix" ? "bugfix" : "behavior_change"),
      specPath: row?.spec_path ?? (typeof before.spec_path === "string" ? before.spec_path : null),
      specSha: previous,
      specSection: row?.spec_section ?? null,
      adrPath: row?.adr_path ?? (typeof before.adr_path === "string" ? before.adr_path : null),
      isArchitectural: Boolean(row?.is_architectural),
      altersContract: Boolean(row?.alters_contract),
      mechanicalBasis: row?.mechanical_basis ?? null,
      approvalId,
      preparedBaseSha: row?.prepared_base_sha ?? null,
    },
    now,
  );
  try {
    const fresh = store.getTask(task.task_key);
    const freshPayload = parsePayload(fresh?.payload);
    freshPayload.approval_id = approvalId;
    freshPayload.spec_sha = previous;
    store.updateTask(task.task_key, { spec_sha: previous, payload: JSON.stringify(freshPayload) });
  } catch {}
}

function applyRouteEscalationUpdate(
  updates: Partial<TaskQueueRow>,
  payload: Record<string, unknown>,
): void {
  if (payload.route_escalated === "feature") updates.route = "feature";
}

export type SpecTransitionRepoResolver = (
  task: TaskQueueRow,
) => Promise<{ repoRoot: string } | null> | { repoRoot: string } | null;

async function verifiedCodeTipForSpecTransition(
  deps: {
    store: DelegationStore;
    cmd?: CmdRunner;
    repoRoot?: string;
    policy?: Policy | null;
    resolveTaskRepoContext?: SpecTransitionRepoResolver;
  },
  task: TaskQueueRow,
  payload: Record<string, unknown>,
  resolution: TransitionResolution,
): Promise<string | null | undefined> {
  if (resolution.ruleId === "rule-75-dequeue") return null;
  if (resolution.toNode !== "spec") return undefined;
  if (payload.pre_spec_amend_sha) return undefined;
  // PLUG-480 §31.9 п.3.1: production transitions fail closed when the git
  // evidence needed for findVerifiedCodeTip is unavailable.  The legacy
  // task.result_sha fallback exists only inside the pure lifecycle helper for
  // isolated unit tests, never as a production substitute.
  // A scoped resolver (owner RPC / CLI) is authoritative: an unconfirmed
  // repository is a git-error, never a silent fallback to process.cwd() or a
  // foreign caller cwd.
  let repoRoot = deps.repoRoot;
  if (typeof deps.resolveTaskRepoContext === "function") {
    // No candidate at all (same filters as findVerifiedCodeTip) → `sha: null`
    // without any git call; a return into spec before the first code result
    // needs no repository.
    const evidence = collectSpecPostCodeEvidence(deps.store, task.task_key, deps.policy, task);
    if (!evidence.executorEvidence && !evidence.taskEvidence) return null;
    const scoped = await Promise.resolve(deps.resolveTaskRepoContext(task)).catch(() => null);
    repoRoot = scoped?.repoRoot || undefined;
    if (!repoRoot) {
      throw new OrchestratorError(
        "git-error",
        `git-error: невозможно доказать кодовую вершину задачи ${task.task_key}: репозиторий задачи не подтверждён (рабочая копия координатора не найдена или текущий каталог принадлежит другому репозиторию)`,
        "Переход в spec не выполнен; повтори команду из рабочей копии репозитория задачи",
      );
    }
  }
  if (!deps.cmd || !repoRoot) {
    throw new OrchestratorError(
      "git-error",
      `git-error: невозможно доказать кодовую вершину задачи ${task.task_key}: git runner или корень репозитория недоступен`,
      "Переход в spec не выполнен; повтори команду из рабочей копии репозитория или восстанови контекст репозитория",
    );
  }
  const tip = await findVerifiedCodeTip(deps.store, deps.cmd, repoRoot, task, deps.policy);
  if (!tip.ok) {
    if (tip.reason === "git-error") {
      throw new OrchestratorError(
        "git-error",
        `git-error: не удалось доказать кодовую вершину задачи ${task.task_key}: ${tip.detail}`,
        "Повтори команду после восстановления git; переход не выполнен",
      );
    }
    const commands = tip.candidates
      .map((sha) => `bb orchestrator recover-spec-amend ${task.task_key} --code-tip ${sha}`)
      .join("; ");
    throw new OrchestratorError(
      "spec-amend-code-tip-ambiguous",
      `spec-amend-code-tip-ambiguous: у задачи ${task.task_key} расходящиеся завершённые кодовые вершины: ${tip.candidates.join(", ")}`,
      `Выбери доказанную вершину: ${commands}`,
      { candidates: tip.candidates },
    );
  }
  return tip.sha;
}

function transitionPayloadWithSpecAmendLifecycle(opts: {
  store: DelegationStore;
  task: TaskQueueRow;
  payload: Record<string, unknown>;
  resolution: TransitionResolution;
  now: number;
  actor?: string;
  verifiedCodeTip?: string | null;
}): Record<string, unknown> {
  const nextPayload = { ...opts.payload };
  applySpecAmendLifecycleToPayload({ ...opts, payload: nextPayload });
  return nextPayload;
}

export interface RunQueueDeps {
  store: DelegationStore;
  workGraphMode: WorkGraphMode;
  workGraphProjects?: Record<string, WorkGraphMode>;
  getWorkGraphMode?: (projectId?: string | null) => WorkGraphMode;
  autoAdvance?: boolean;
  maxActiveTasks?: number;
  /** §41.5 п.4: per-project `maxActiveTasks` ceiling from `projectConfigs`. */
  projectMaxActiveTasks?: (projectId: string | null | undefined) => number | undefined;
  /** §41.7: optional per-project policy loader; absent → `deps.policy`. */
  loadPolicyForProject?: (
    projectId: string | null | undefined,
  ) => Promise<ProjectPolicyLoad>;
  /** §41.4 п.3: server-scoped set of already-warned invalid projects for the
   * current `policy + projectConfigs` revision; cleared on settings change. */
  warnedInvalidProjects?: Set<string>;
  repoRoot?: string;
  mergeBaseBranch?: string | null;
  resolveTaskRepoContext?: (
    task: TaskQueueRow,
  ) =>
    | Promise<{ repoRoot: string; mergeBaseBranch?: string | null } | null>
    | { repoRoot: string; mergeBaseBranch?: string | null }
    | null;
  cmd?: CmdRunner;
  bbCli?: BbCli;
  t?: T;
  now?: () => number;
  policy?: Policy | null;
  routePolicy?: () => PolicyLoad;
  project?: ResolvedProject | null;
  resolveProject?: (
    projectId: string,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
  resolveProjectForRepo?: (
    repoRoot: string,
    delegationProjectId?: string | null,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
  approvalMode?: "auto" | "manual" | null;
  /** §41.9 п.2: per-project approvalMode resolver; absent → `deps.approvalMode`. */
  approvalModeForProject?: (
    projectId: string | null | undefined,
  ) => "auto" | "manual" | null;
  getThread?: (threadId: string) => Promise<{ status?: string } | null>;
  stopThread?: (threadId: string) => Promise<void>;
  dispatchNode?: (
    task: TaskQueueRow,
    node: TaskNode,
    launch?: WorkgraphLaunch,
  ) => Promise<{ ok: boolean; delegationId?: number; error?: string } | void>;
  runChecks?: (
    task: TaskQueueRow,
  ) => Promise<{ ok: boolean; exitCode: number; output?: string; notRun?: boolean; acceptanceVerified?: boolean }>;
  runTddCheck?: (
    task: TaskQueueRow,
    acceptanceSha: string | null,
  ) => Promise<TddVerificationResult>;
  log?: { warn?: (msg: string) => void; info?: (msg: string) => void };
  requestOwnerGateInteraction?: (
    task: TaskQueueRow,
    gateStage: "pre_code" | "pre_release",
  ) => Promise<string | void>;
  runReleaseStep?: (
    task: TaskQueueRow,
  ) => Promise<{
    status: "published" | "pr_open" | "failed" | "waiting_release_note" | "stalled";
    publishedSha?: string;
    error?: string;
  }>;
  checkAcceptanceTampered?: (
    task: TaskQueueRow,
    resultSha: string,
  ) => Promise<boolean>;
  checkRouteLimits?: (
    task: TaskQueueRow,
    resultSha: string,
  ) => Promise<RouteLimitsCheckResult>;
  verifySpecReferences?: (
    task: TaskQueueRow,
    specSha: string,
    mergeBaseBranch: string,
  ) => Promise<SpecReferenceCheckResult>;
  checkPrStatus?: (
    task: TaskQueueRow,
  ) => Promise<{
    state: "MERGED" | "CLOSED" | "CHANGES_REQUESTED" | "OPEN";
    mergeCommit?: string;
    error?: string;
  }>;
  /** §32.5.4 (PLUG-398): статус задачи в трекере для синхронизации shadow. */
  getTrackerStatus?: TrackerStatusFn;
  /** §32.5 п. 5 (PLUG-535): пакетное чтение статусов трекера. */
  getTrackerStatuses?: TrackerStatusBatchFn;
  /** §32.5.4: интервал между запросами трекера по одной задаче (такт сервиса). */
  trackerSyncMinIntervalMs?: number;
  trackerSyncLastChecked?: Map<string, number>;
  /** §32.5 п. 2 (PLUG-535): явный вызов CLI/RPC — полная оценка и запись shadow_eval без пропуска. */
  forceShadowEval?: boolean;
  /** §32.5 п. 4 (PLUG-535): память оценок shadow_eval (живёт в процессе сервиса). */
  shadowEvalMemo?: Map<string, ShadowEvalMemoEntry>;
  /** §32.5 п. 4 (PLUG-535): окно повторной оценки неизменной записи (по умолчанию 60_000 мс). */
  shadowEvalMinIntervalMs?: number;
}

export const DEFAULT_SHADOW_EVAL_MIN_INTERVAL_MS = 60_000;

/** §32.5 п. 4 (PLUG-535): запись памяти мемоизации shadow_eval. */
export interface ShadowEvalMemoEntry {
  stateKey: string;
  evaluatedAt: number;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) {
      sorted[k] = canonicalizeJsonValue(v);
    }
  }
  return sorted;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

/**
 * §32.5 п. 4 (PLUG-535): sha256 канонического JSON payload записи без ключа `shadow_eval`.
 */
export function mirrorStateHash(
  payload: Record<string, unknown> | string | null | undefined,
): string {
  const obj = typeof payload === "string" || payload == null ? parsePayload(payload) : payload;
  const withoutEval: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "shadow_eval") continue;
    if (v !== undefined) withoutEval[k] = v;
  }
  return createHash("sha256").update(canonicalJson(withoutEval)).digest("hex");
}

/**
 * §32.5 п. 4 (PLUG-535): детерминированный ключ состояния задачи для мемоизации `shadow_eval`.
 */
export function shadowEvalStateKey(
  task: TaskQueueRow,
  latestDel: DelegationRow | null | undefined,
  payload?: Record<string, unknown>,
): string {
  const counters = extractCounters(task);
  const hash = mirrorStateHash(payload ?? task.payload);
  return JSON.stringify([
    task.node ?? null,
    task.status ?? null,
    task.route ?? null,
    task.level ?? null,
    task.confirmation_mode ?? null,
    task.spec_sha ?? null,
    task.result_sha ?? null,
    task.branch ?? null,
    task.project_id ?? null,
    task.coordinator_thread_id ?? null,
    counters.spec_attempts,
    counters.spec_review_rounds,
    counters.code_attempts,
    counters.check_attempts,
    counters.code_review_rounds,
    counters.design_check_rounds,
    counters.release_attempts,
    latestDel?.id ?? null,
    latestDel?.status ?? null,
    latestDel?.result_sha ?? null,
    latestDel?.result_commits ?? null,
    hash,
  ]);
}

function canonicalShadowEvalWithoutAt(ev: Record<string, unknown>): string {
  const withoutAt: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ev)) {
    if (k === "evaluated_at") continue;
    if (v !== undefined) withoutAt[k] = v;
  }
  return canonicalJson(withoutAt);
}

export interface RunQueueResult {
  ok: boolean;
  activeCount: number;
  queuedCount: number;
  readyCount: number;
  advancedCount: number;
  tasks: TaskQueueRow[];
  transitions: TaskTransitionRow[];
}

async function advancePrOpenTask(
  task: TaskQueueRow,
  deps: RunQueueDeps,
  transitions: TaskTransitionRow[],
  now: number,
): Promise<boolean> {
  let prState: {
    state: "MERGED" | "CLOSED" | "CHANGES_REQUESTED" | "OPEN";
    mergeCommit?: string;
  } | null = null;

  if (deps.checkPrStatus) {
    prState = await deps.checkPrStatus(task);
  } else {
    const payload = parsePayload(task.payload);
    if (typeof payload.pr_status === "string") {
      const s = payload.pr_status.toUpperCase();
      prState = {
        state: (s === "MERGED" || s === "CLOSED" || s === "CHANGES_REQUESTED" ? s : "OPEN") as any,
        mergeCommit: typeof payload.pr_merge_sha === "string" ? payload.pr_merge_sha : undefined,
      };
    } else if (payload.pr_changes_requested === true) {
      prState = { state: "CHANGES_REQUESTED" };
    } else {
      const rel =
        deps.store.activeReleaseByTask(task.task_key) ??
        deps.store.latestReleaseByTask(task.task_key);
      if (rel) {
        if (rel.pr_state === "merged" || rel.pr_state === "merging") {
          prState = { state: "MERGED", mergeCommit: rel.pr_merge_sha ?? undefined };
        } else if (rel.pr_state === "closed" || rel.pr_state === "closed_final") {
          prState = { state: "CLOSED" };
        }
      }
    }
  }

  if (!prState || prState.state === "OPEN") {
    return false;
  }

  let event: TransitionEvent | null = null;
  if (prState.state === "MERGED") {
    event = { type: "pr_merged" };
  } else if (prState.state === "CHANGES_REQUESTED") {
    event = { type: "pr_changes_requested" };
  } else if (prState.state === "CLOSED") {
    event = { type: "pr_closed" };
  }

  if (!event) return false;

  const resolution = resolveTransition({
    route: task.route,
    node: "release",
    status: "pr_open",
    event,
    mode: task.confirmation_mode,
    counters: extractCounters(task),
  });

  if (!resolution.allowed) return false;

  const payload = parsePayload(task.payload);
  const updates: Partial<TaskQueueRow> = {};
  if (resolution.counterUpdates) {
    Object.assign(updates, resolution.counterUpdates);
  }
  if (prState.mergeCommit) {
    updates.result_sha = prState.mergeCommit;
  }
  if (prState.state === "CLOSED") {
    updates.payload = JSON.stringify({
      ...payload,
      stalled_reason: "pr_closed",
      pr_status: null,
    });
  } else if (prState.state === "CHANGES_REQUESTED") {
    updates.payload = JSON.stringify({
      ...payload,
      pr_changes_requested: false,
      pr_status: null,
      code_done: false,
      spec_done: false,
    });
  }

  const tr = deps.store.transitionTask(
    {
      taskKey: task.task_key,
      expectedNode: "release",
      expectedStatus: "pr_open",
      toNode: resolution.toNode,
      toStatus: resolution.toStatus,
      actor: "run-queue",
      reason: resolution.reason,
      updates: Object.keys(updates).length > 0 ? updates : undefined,
      timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
    },
    now,
  );

  if (tr.ok && tr.task) {
    const logged = deps.store.listTransitions(task.task_key).at(-1);
    if (logged) transitions.push(logged);
    if (resolution.toStatus === "done" && deps.bbCli) {
      try {
        await deps.bbCli.run(["tasks", "update", task.task_key, "--status", "done"]);
      } catch {}
    }
    if (resolution.action?.dispatchNode) {
      await deps.dispatchNode?.(tr.task, resolution.action.dispatchNode);
    }
    return true;
  }

  return false;
}

/**
 * §32.5.9 (r34.24, PLUG-447): Теневой проход только читает: гейт спеки без записи и база из ветки задачи.
 * Ref базы выбирает вызывающий код теневого прохода по порядку 1)–3) и передаёт в from.
 * Базовая ветка пресета/проекта по умолчанию (origin/main) не используется.
 */
async function evaluateShadowSpecGate(opts: {
  t: TaskQueueRow;
  wouldTransition: any;
  payload: any;
  defaultRepoRoot?: string | null;
  deps: RunQueueDeps;
  getTaskMode: (projectId?: string | null) => WorkGraphMode;
  now: number;
}): Promise<Record<string, unknown> | null> {
  const { t, wouldTransition, payload, defaultRepoRoot, deps, getTaskMode, now } = opts;
  try {
    const tRepo = deps.resolveTaskRepoContext
      ? await Promise.resolve(deps.resolveTaskRepoContext(t)).catch(() => null)
      : null;
    const effectiveRepo = tRepo?.repoRoot ?? defaultRepoRoot;
    const proj = await resolveWorkgraphProject(t, deps, effectiveRepo);

    if (!deps.cmd || !effectiveRepo) {
      return {
        command: "run-queue",
        evaluated_at: now,
        would_transition: wouldTransition,
        spec_gate: {
          outcome: "not_run",
          detail: "task-branch-unresolved",
        },
        note: "вычислено, но не подключено",
        current_node: t.node,
        current_status: t.status,
      };
    }

    // §32.5.9 п. 3: Ref базы выбирает вызывающий код теневого прохода
    let chosenRef: string | null = null;
    let chosenSource: "task-branch" | "merge-base-branch" | null = null;
    let chosenBaseBranchName: string | null = null;

    // §32.5.9 п. 3 случай 3): пустой t.branch (NULL или "") — без вычисления имени
    // ветки (computeTaskBranch не вызывается): ниже -> not_run / task-branch-unresolved.
    const b = typeof t.branch === "string" ? t.branch.trim() : "";
    if (b) {
      // 1) сначала локальный ref <branch>
      const localCheck = await deps.cmd
        .run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], { cwd: effectiveRepo })
        .catch(() => ({ exitCode: 1, stdout: "" }));
      if (localCheck.exitCode === 0 && localCheck.stdout.trim().length === 40) {
        chosenRef = b;
        chosenSource = "task-branch";
        chosenBaseBranchName = b;
      } else {
        // затем origin/<branch>
        const originCheck = await deps.cmd
          .run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`], { cwd: effectiveRepo })
          .catch(() => ({ exitCode: 1, stdout: "" }));
        if (originCheck.exitCode === 0 && originCheck.stdout.trim().length === 40) {
          chosenRef = `origin/${b}`;
          chosenSource = "task-branch";
          chosenBaseBranchName = b;
        }
      }
    }

    // 2) ветка задана, но ещё не создана, и запись на узле start -> origin/<mergeBaseBranch>.
    // mergeBaseBranch — только у проекта задачи (resolveTaskRepoContext по project_id);
    // без проекта, без контекста или без базовой ветки — не подставляем main/пресет/общую
    // базу прохода, ниже -> not_run / task-branch-unresolved.
    if (!chosenRef && b && t.node === "start") {
      const mergeBase = t.project_id
        ? (normalizeMergeBaseBranchName(tRepo?.mergeBaseBranch) ?? null)
        : null;
      if (mergeBase) {
        const mbOriginCheck = await deps.cmd
          .run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${mergeBase}`], { cwd: effectiveRepo })
          .catch(() => ({ exitCode: 1, stdout: "" }));
        if (mbOriginCheck.exitCode === 0 && mbOriginCheck.stdout.trim().length === 40) {
          chosenRef = `origin/${mergeBase}`;
          chosenSource = "merge-base-branch";
          chosenBaseBranchName = mergeBase;
        }
      }
    }

    // 3) иначе -> not_run (task-branch-unresolved)
    if (!chosenRef || !chosenSource || !chosenBaseBranchName) {
      return {
        command: "run-queue",
        evaluated_at: now,
        would_transition: wouldTransition,
        spec_gate: {
          outcome: "not_run",
          detail: "task-branch-unresolved",
        },
        note: "вычислено, но не подключено",
        current_node: t.node,
        current_status: t.status,
      };
    }

    // Без неявного отката: передаём from = chosenRef
    const gateBase = await resolveSpecGateBase({
      cmd: deps.cmd,
      repoRoot: effectiveRepo,
      from: chosenRef,
      presetName: presetForLevel(deps.policy, t.level) ?? deps.policy?.routes?.[t.route]?.preset,
      policy: deps.policy,
      project: (proj as any) ?? (tRepo?.mergeBaseBranch ? { baseBranch: tRepo.mergeBaseBranch } : null),
    });

    if (!gateBase.baseSha || gateBase.baseSha.length !== 40) {
      return {
        command: "run-queue",
        evaluated_at: now,
        would_transition: wouldTransition,
        spec_gate: {
          outcome: "not_run",
          detail: "base-unresolved",
        },
        note: "вычислено, но не подключено",
        current_node: t.node,
        current_status: t.status,
      };
    }

    // Вызываем verifySpecBeforeCodeGate с readOnly: true и baseBranchName выбранной базы
    try {
      const gateRes = await verifySpecBeforeCodeGate({
        taskKey: t.task_key,
        role: "executor",
        level: t.level,
        store: deps.store,
        cmd: deps.cmd,
        repoRoot: effectiveRepo,
        baseSha: gateBase.baseSha,
        preparedBaseSha: chosenRef,
        baseBranchName: chosenBaseBranchName,
        presetName: gateBase.presetName,
        workGraphMode: getTaskMode(t.project_id),
        policy: deps.policy,
        project: proj,
        approvalMode: deps.approvalMode,
        task: t,
        payload,
        readOnly: true,
      });

      return {
        command: "run-queue",
        evaluated_at: now,
        would_transition: wouldTransition,
        spec_gate: {
          outcome: "pass",
          base: {
            ref: chosenRef,
            sha: gateBase.baseSha,
            source: chosenSource,
          },
          ...(gateRes && (gateRes as any).wouldSaveContract
            ? { would_save_contract: (gateRes as any).wouldSaveContract }
            : {}),
        },
        note: "вычислено, но не подключено",
        current_node: t.node,
        current_status: t.status,
      };
    } catch (err: any) {
      if (err?.code === "spec-gate-violation") {
        const gateHint =
          typeof err.hint === "string" && err.hint.trim()
            ? err.hint.trim()
            : undefined;
        return {
          command: "run-queue",
          evaluated_at: now,
          would_transition: wouldTransition,
          would_reject: "spec-gate-violation",
          would_block: {
            reason: "spec-gate-violation",
            ...(gateHint ? { hint: gateHint } : {}),
          },
          spec_gate: {
            outcome: "reject",
            detail: "spec-gate-violation",
            base: {
              ref: chosenRef,
              sha: gateBase.baseSha,
              source: chosenSource,
            },
          },
          note: "вычислено, но не подключено",
          current_node: t.node,
          current_status: t.status,
        };
      }
      return {
        command: "run-queue",
        evaluated_at: now,
        would_transition: wouldTransition,
        spec_gate: {
          outcome: "not_run",
          detail: err?.message || "error",
        },
        note: "вычислено, но не подключено",
        current_node: t.node,
        current_status: t.status,
      };
    }
  } catch (e) {
    // Непредусмотренное исключение гейта: вызывающий код запишет базовую оценку (§32.5 п. 4)
    return null;
  }
}

export async function runRunQueue(
  deps: RunQueueDeps,
): Promise<RunQueueResult> {
  // §32.5 пп. 3–4 (PLUG-535): единые часы прохода для forceKeys, окна оценки,
  // evaluatedAt памяти и shadow_eval.evaluated_at.
  const passNow = deps.now?.() ?? Date.now();
  const shadowEvalMinIntervalMs =
    deps.shadowEvalMinIntervalMs ?? DEFAULT_SHADOW_EVAL_MIN_INTERVAL_MS;
  const shadowMemo = deps.shadowEvalMemo;
  const forceShadowEval = deps.forceShadowEval === true;

  const shouldSkipShadowEval = (taskKey: string, stateKey: string): boolean => {
    if (forceShadowEval || !shadowMemo) return false;
    const entry = shadowMemo.get(taskKey);
    if (!entry) return false;
    if (entry.stateKey !== stateKey) return false;
    return passNow - entry.evaluatedAt < shadowEvalMinIntervalMs;
  };

  if (deps.resolveProjectForRepo) {
    const resolveUncached = deps.resolveProjectForRepo;
    const cache = new Map<string, Promise<ResolvedProject | null>>();
    deps = {
      ...deps,
      resolveProjectForRepo: (repoRoot, delegationProjectId) => {
        const key = `${repoRoot}\0${delegationProjectId ?? ""}`;
        let cached = cache.get(key);
        if (!cached) {
          cached = Promise.resolve(
            resolveUncached(repoRoot, delegationProjectId),
          );
          cache.set(key, cached);
        }
        return cached;
      },
    };
  }

  const getTaskMode = (projectId?: string | null): WorkGraphMode => {
    if (deps.getWorkGraphMode) return deps.getWorkGraphMode(projectId);
    return resolveWorkGraphMode(
      projectId,
      deps.workGraphMode,
      deps.workGraphProjects,
    );
  };

  const hasActiveProject = Object.values(deps.workGraphProjects ?? {}).some(
    (m) => m === "shadow" || m === "strict",
  );
  if (deps.workGraphMode === "off" && !hasActiveProject) {
    throw new OrchestratorError(
      "graph-disabled",
      "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
    );
  }

  // §32.5.4 (PLUG-398) + §32.5 пп. 3, 5 (PLUG-535): закрытые в трекере задачи shadow-проектов
  // закрываются в очереди до любых вычислений — их не «берут заново».
  if (deps.getTrackerStatus || deps.getTrackerStatuses) {
    try {
      // В фоне forceKeys получают ровно те записи, которые на этом проходе получат
      // полную оценку (ключ изменился, записи нет в памяти или истекло окно оценки);
      // при forceShadowEval или без памяти — все shadow-записи queued/active, как раньше.
      const evaluatedKeys = new Set<string>();
      if (!deps.autoAdvance) {
        for (const t of [
          ...deps.store.listQueuedTasks(),
          ...deps.store.listActiveTasks(),
        ]) {
          if (getTaskMode(t.project_id) !== "shadow") continue;
          if (forceShadowEval || !shadowMemo) {
            evaluatedKeys.add(t.task_key);
          } else {
            const delegations = deps.store.delegationsByTask(t.task_key);
            const latestDel = getActiveDelegationForTask(t, delegations, deps.store);
            const stateKey = shadowEvalStateKey(t, latestDel);
            if (!shouldSkipShadowEval(t.task_key, stateKey)) {
              evaluatedKeys.add(t.task_key);
            }
          }
        }
      }
      await syncShadowTerminalStatuses(deps.store, {
        forceKeys: evaluatedKeys,
        getMode: getTaskMode,
        getTrackerStatus: deps.getTrackerStatus,
        getTrackerStatuses: deps.getTrackerStatuses,
        now: () => passNow,
        log: deps.log,
        minIntervalMs: deps.trackerSyncMinIntervalMs,
        lastChecked: deps.trackerSyncLastChecked,
      });
    } catch (e) {
      deps.log?.warn?.(`orchestrator: shadow-sync failed: ${String(e)}`);
    }
  }
  // §32.5.1 п. 3: принятая в shadow задача никогда не берётся конвейером.
  const skipForShadow = (t: TaskQueueRow, mode: WorkGraphMode): boolean =>
    mode === "shadow" && (!deps.autoAdvance || isShadowAdopted(t));

  const maxActiveTasks = Math.max(1, deps.maxActiveTasks ?? 1);
  const repoRoot = deps.repoRoot ?? process.cwd();
  const mergeBaseBranch = deps.mergeBaseBranch ?? "main";
  const transitions: TaskTransitionRow[] = [];
  let advancedCount = 0;

  // §41.4 п.3 + §41.7 + §41.9 п.2: per-project effective policy & approvalMode cache for this pass.
  const projectPolicyLoads = new Map<string, ProjectPolicyLoad>();
  const warnedInvalidProjects = deps.warnedInvalidProjects ?? new Set<string>();
  const applyProjectApprovalMode = (
    base: RunQueueDeps,
    pid: string | null | undefined,
  ): RunQueueDeps =>
    base.approvalModeForProject
      ? { ...base, approvalMode: base.approvalModeForProject(pid) }
      : base;
  const resolveTaskPolicyDeps = async (
    projectId: string | null | undefined,
  ): Promise<{ deps: RunQueueDeps; load?: ProjectPolicyLoad } | null> => {
    if (!deps.loadPolicyForProject) {
      return { deps: applyProjectApprovalMode(deps, projectId) };
    }
    const key = projectId?.trim() ?? "";
    let load = projectPolicyLoads.get(key);
    if (!load) {
      load = await deps.loadPolicyForProject(key || null);
      projectPolicyLoads.set(key, load);
    }
    if (!load.policy) {
      const isProjectPolicyErr =
        load.source === "project" ||
        Boolean(load.errors[0]?.path.startsWith("projectConfigs"));
      if (isProjectPolicyErr) {
        if (!warnedInvalidProjects.has(key)) {
          warnedInvalidProjects.add(key);
          const first = load.errors[0];
          deps.log?.warn?.(
            `orchestrator run-queue: skipping project ${key || "(none)"}: project-policy-invalid: ${first ? `${first.path}: ${first.message}` : "invalid"}`,
          );
        }
        return null;
      }
      return { load, deps: applyProjectApprovalMode(deps, projectId) };
    }
    return {
      load,
      deps: applyProjectApprovalMode(
        {
          ...deps,
          policy: load.policy,
          routePolicy: () => load!,
        },
        projectId,
      ),
    };
  };

  const shouldAdvance =
    deps.workGraphMode === "strict" ||
    deps.autoAdvance === true ||
    Object.values(deps.workGraphProjects ?? {}).some((m) => m === "strict");
  let progressed = true;
  let iterations = 0;

  if (shouldAdvance) {
    while (progressed && iterations < 25) {
      iterations++;
      progressed = false;
      const now = deps.now ? deps.now() : Date.now();

      // ── 1. Advance active running tasks ───────────────────────────────
      const activeTasks = deps.store.listActiveTasks();
      for (const task of activeTasks) {
        const taskMode = getTaskMode(task.project_id);
        if (taskMode === "off") continue;
        if (skipForShadow(task, taskMode)) continue;
        if (task.coordinator_thread_id && deps.store.isRoleDetached(task.coordinator_thread_id)) {
          continue;
        }
        const resolvedDeps = await resolveTaskPolicyDeps(task.project_id);
        if (!resolvedDeps) continue;
        try {
          const taskRepo = deps.resolveTaskRepoContext
            ? await deps.resolveTaskRepoContext(task)
            : { repoRoot, mergeBaseBranch };
          if (!taskRepo?.repoRoot) {
            const warnMsg = `orchestrator: task ${task.task_key} repo context unavailable for project ${task.project_id ?? "unknown"}; skipping git steps`;
            if (deps.log?.warn) deps.log.warn(warnMsg);
            else console.warn(warnMsg);
            continue;
          }
          const taskRepoRoot = taskRepo.repoRoot;
          const taskMergeBase = taskRepo.mergeBaseBranch ?? mergeBaseBranch;
          const advanced = await advanceActiveTask(
            task,
            resolvedDeps.deps,
            taskRepoRoot,
            taskMergeBase,
            transitions,
          );
          if (advanced) {
            progressed = true;
            advancedCount++;
          }
        } catch (e) {
          if ((e as any)?.code === "spec-amend-code-tip-ambiguous") {
            // PLUG-480 §31.9 п.6.2: strict run-queue records the ambiguity as
            // gate diagnostics and waits for an explicit recover --code-tip;
            // it must not perform the transition or crash the whole pass.
            const current = deps.store.getTask(task.task_key);
            if (current) {
              const diagnostics = parsePayload(current.payload);
              diagnostics.spec_gate_error = "spec-amend-code-tip-ambiguous";
              diagnostics.spec_gate_hint = (e as any).hint ?? (e as any).message;
              deps.store.updateTask(task.task_key, { payload: JSON.stringify(diagnostics) });
            }
          } else if ((e as any)?.code === "spec-gate-violation") {
            deps.log?.warn?.(`orchestrator: task ${task.task_key} failed spec-before-code gate: ${(e as any).message}`);
          } else if ((e as any)?.code === "git-error") {
            deps.log?.warn?.(`orchestrator: task ${task.task_key} failed verified code tip check: ${(e as any).message}`);
          }
        }
      }

      // ── 1b. Request interaction for tasks waiting at owner_gate ─────────
      if (deps.requestOwnerGateInteraction) {
        const waitingTasks = deps.store.listWaitingApprovalTasks();
        for (const task of waitingTasks) {
          const taskMode = getTaskMode(task.project_id);
          if (taskMode === "off") continue;
          if (skipForShadow(task, taskMode)) continue;
          if (task.coordinator_thread_id && deps.store.isRoleDetached(task.coordinator_thread_id)) {
            continue;
          }
          const resolvedDeps = await resolveTaskPolicyDeps(task.project_id);
          if (!resolvedDeps) continue;
          if (!task.interaction_id) {
            try {
              const payload = parsePayload(task.payload);
              const stage =
                (payload.gate_stage as "pre_code" | "pre_release") ||
                "pre_code";
              const interactionId = await deps.requestOwnerGateInteraction(
                task,
                stage,
              );
              if (interactionId) {
                deps.store.transitionTask(
                  {
                    taskKey: task.task_key,
                    expectedNode: "owner_gate",
                    expectedStatus: "waiting_approval",
                    toNode: "owner_gate",
                    toStatus: "waiting_approval",
                    actor: "run-queue",
                    reason: "interaction_requested",
                    updates: { interaction_id: interactionId },
                  },
                  deps.now ? deps.now() : Date.now(),
                );
              }
            } catch {}
          }
        }
      }

      // ── 1c. §34.4 (ADR-0037): Queue stall alarm for tasks stuck in queued ─────────
      const allQueued = deps.store.listQueuedTasks();
      for (const qt of allQueued) {
        const taskMode = getTaskMode(qt.project_id);
        if (taskMode === "off") continue;
        if (skipForShadow(qt, taskMode)) continue;
        if (qt.coordinator_thread_id && deps.store.isRoleDetached(qt.coordinator_thread_id)) {
          continue;
        }
        const resolvedDeps = await resolveTaskPolicyDeps(qt.project_id);
        if (!resolvedDeps) continue;
        const queueStallMinutes =
          resolvedDeps.deps.policy?.timing?.queueStallMinutes ?? 30;
        if (qt.node_alarm_at !== null && now >= qt.node_alarm_at) {
          const elapsedSeconds = Math.max(
            0,
            Math.round((now - (qt.entered_at ?? now)) / 1000),
          );
          deps.store.recordTaskEvent(
            "task.alarm_triggered",
            {
              task: qt.task_key,
              taskKey: qt.task_key,
              node: qt.node,
              reason: "queued-stalled",
              elapsedSeconds,
            },
            now,
          );
          const p = parsePayload(qt.payload);
          p.queued_stalled = true;
          const nextAlarm = now + queueStallMinutes * 60_000;
          deps.store.updateTask(qt.task_key, {
            node_alarm_at: nextAlarm,
            payload: JSON.stringify(p),
          });
          qt.node_alarm_at = nextAlarm;
          qt.payload = JSON.stringify(p);

          if (qt.coordinator_thread_id && deps.bbCli) {
            await deps.bbCli
              .run([
                "thread",
                "tell",
                qt.coordinator_thread_id,
                `Внимание: задача ${qt.task_key} ожидает запуска более ${queueStallMinutes} минут. Проверьте статус службы run-queue`,
              ])
              .catch(() => {});
          }
        }
      }

      // ── 1d. Advance tasks waiting in release (pr_open) ─────────
      const prOpenTasks = deps.store.listPrOpenTasks ? deps.store.listPrOpenTasks() : [];
      for (const pt of prOpenTasks) {
        const taskMode = getTaskMode(pt.project_id);
        if (taskMode === "off") continue;
        if (skipForShadow(pt, taskMode)) continue;
        if (pt.coordinator_thread_id && deps.store.isRoleDetached(pt.coordinator_thread_id)) {
          continue;
        }
        const resolvedDeps = await resolveTaskPolicyDeps(pt.project_id);
        if (!resolvedDeps) continue;
        try {
          const advanced = await advancePrOpenTask(
            pt,
            resolvedDeps.deps,
            transitions,
            now,
          );
          if (advanced) {
            progressed = true;
            advancedCount++;
          }
        } catch (e) {
          if ((e as any)?.code === "spec-gate-violation") {
            deps.log?.warn?.(`orchestrator: task ${pt.task_key} failed spec-before-code gate: ${(e as any).message}`);
          }
        }
      }

      // ── 2. Take queued tasks (§41.5 п.4: global + per-project maxActiveTasks) ──
      const activeForCap = deps.store.listActiveTasks().filter((t) => {
        const m = getTaskMode(t.project_id);
        return m === "strict" || (m === "shadow" && deps.autoAdvance);
      });
      const currentActive = activeForCap.length;
      const activeByProject = new Map<string, number>();
      for (const a of activeForCap) {
        if (a.project_id) {
          activeByProject.set(
            a.project_id,
            (activeByProject.get(a.project_id) ?? 0) + 1,
          );
        }
      }
      let availableSlots = maxActiveTasks - currentActive;

      if (availableSlots > 0) {
        const queuedTasks = deps.store.listQueuedTasks();
        for (const t of queuedTasks) {
          if (availableSlots <= 0) break;
          const taskMode = getTaskMode(t.project_id);
          if (taskMode === "off") continue;
          if (skipForShadow(t, taskMode)) continue;
          if (t.coordinator_thread_id && deps.store.isRoleDetached(t.coordinator_thread_id)) {
            continue;
          }
          const resolvedDeps = await resolveTaskPolicyDeps(t.project_id);
          if (!resolvedDeps) continue;

          if (t.project_id) {
            const projCap =
              deps.projectMaxActiveTasks?.(t.project_id) ??
              resolvedDeps.load?.maxActiveTasks;
            if (
              projCap !== undefined &&
              (activeByProject.get(t.project_id) ?? 0) >= projCap
            ) {
              continue;
            }
          }

          let depsSatisfied = true;
          if (t.depends_on) {
            try {
              const arr = JSON.parse(t.depends_on) as string[];
              for (const depKey of arr) {
                const depTask = deps.store.getTask(depKey);
                if (!depTask || depTask.status !== "done") {
                  depsSatisfied = false;
                  break;
                }
              }
            } catch {
              depsSatisfied = false;
            }
          }
          if (!depsSatisfied) continue;

          try {
            const taskRepo = deps.resolveTaskRepoContext
              ? await deps.resolveTaskRepoContext(t)
              : { repoRoot, mergeBaseBranch };
            if (!taskRepo?.repoRoot) {
              const warnMsg = `orchestrator: task ${t.task_key} repo context unavailable for project ${t.project_id ?? "unknown"}; skipping git steps`;
              if (deps.log?.warn) deps.log.warn(warnMsg);
              else console.warn(warnMsg);
              continue;
            }
            const taskRepoRoot = taskRepo.repoRoot;
            const taskMergeBase = taskRepo.mergeBaseBranch ?? mergeBaseBranch;
            const started = await startQueuedTask(
              t,
              resolvedDeps.deps,
              taskRepoRoot,
              taskMergeBase,
              transitions,
            );
            if (started) {
              progressed = true;
              advancedCount++;
              availableSlots--;
              if (t.project_id) {
                activeByProject.set(
                  t.project_id,
                  (activeByProject.get(t.project_id) ?? 0) + 1,
                );
              }
            }
          } catch (e) {
            if ((e as any)?.code === "spec-gate-violation") throw e;
          }
        }
      }
    }
  }

  const finalQueued = deps.store.listQueuedTasks();
  const finalActive = deps.store.listActiveTasks();

  const nonOffQueued = finalQueued.filter(
    (t) => getTaskMode(t.project_id) !== "off",
  );
  const nonOffActive = finalActive.filter(
    (t) => getTaskMode(t.project_id) !== "off",
  );

  let readyCount = 0;
  for (const t of nonOffQueued) {
    let depsSatisfied = true;
    if (t.depends_on) {
      try {
        const arr = JSON.parse(t.depends_on) as string[];
        for (const depKey of arr) {
          const depTask = deps.store.getTask(depKey);
          if (!depTask || depTask.status !== "done") {
            depsSatisfied = false;
            break;
          }
        }
      } catch {
        depsSatisfied = false;
      }
    }
    if (depsSatisfied) {
      readyCount++;
    }
  }

  // §32 (Б4 / 5в): In shadow mode without autoAdvance, record simulated evaluation
  const hasShadowTasks =
    deps.workGraphMode === "shadow" ||
    Object.values(deps.workGraphProjects ?? {}).some((m) => m === "shadow") ||
    finalQueued.some((t) => getTaskMode(t.project_id) === "shadow") ||
    finalActive.some((t) => getTaskMode(t.project_id) === "shadow");
  if (hasShadowTasks && !deps.autoAdvance) {
    // §32.5.2 (PLUG-398) + §32.5 п. 4 (PLUG-535): payload перечитывается в момент записи
    // (запоздалое следование зеркала не затирается), запись — не больше одного updateTask
    // на запись за проход; в фоне с памятью запись пропускается, если shadow_eval не
    // изменился помимо evaluated_at.
    const commitShadowEval = (
      taskKey: string,
      ev: Record<string, unknown>,
      stateKey: string,
    ) => {
      const fresh = deps.store.getTask(taskKey);
      if (!fresh) return;
      const freshPayload = parsePayload(fresh.payload);
      const prevRaw = freshPayload.shadow_eval;
      const prevShadowEval =
        prevRaw && typeof prevRaw === "object" && !Array.isArray(prevRaw)
          ? (prevRaw as Record<string, unknown>)
          : null;
      const shouldWrite =
        forceShadowEval ||
        !shadowMemo ||
        !prevShadowEval ||
        canonicalShadowEvalWithoutAt(ev) !== canonicalShadowEvalWithoutAt(prevShadowEval);
      if (shouldWrite) {
        deps.store.updateTask(
          taskKey,
          { payload: JSON.stringify({ ...freshPayload, shadow_eval: ev }) },
          passNow,
        );
      }
      if (shadowMemo) {
        shadowMemo.set(taskKey, { stateKey, evaluatedAt: passNow });
      }
    };

    // 1. Evaluate queued tasks: start -> <target_node>
    for (const t of finalQueued) {
      if (getTaskMode(t.project_id) !== "shadow") continue;
      const resolvedShadow = await resolveTaskPolicyDeps(t.project_id);
      if (!resolvedShadow) continue;
      const shadowDeps = resolvedShadow.deps;
      try {
        const payload = parsePayload(t.payload);
        const delegations = deps.store.delegationsByTask(t.task_key);
        const latestDel = getActiveDelegationForTask(t, delegations, deps.store);
        const stateKey = shadowEvalStateKey(t, latestDel, payload);
        if (shouldSkipShadowEval(t.task_key, stateKey)) continue;

        const res = resolveTransition({
          route: t.route,
          node: "start",
          status: "queued",
          event: { type: "queue_take" },
          mode: t.confirmation_mode,
          counters: extractCounters(t),
          maxRounds: resolveMaxReviewRounds(shadowDeps.policy),
          hasSpecPath: resolveHasSpecPath(deps.store, t),
        });
        const shadowEval: Record<string, unknown> = {
          command: "run-queue",
          evaluated_at: passNow,
          would_transition: res.allowed
            ? {
                from_node: "start",
                to_node: res.toNode,
                to_status: res.toStatus,
                event: "queue_take",
              }
            : undefined,
          note: "вычислено, но не подключено",
          current_node: t.node,
          current_status: t.status,
        };

        let finalEval: Record<string, unknown> = shadowEval;
        if (res.allowed && res.toNode === "code") {
          const gateEval = await evaluateShadowSpecGate({
            t,
            wouldTransition: shadowEval.would_transition,
            payload,
            defaultRepoRoot: repoRoot,
            deps: shadowDeps,
            getTaskMode,
            now: passNow,
          });
          if (gateEval) finalEval = gateEval;
        }
        commitShadowEval(t.task_key, finalEval, stateKey);
      } catch (e) {
        // Continue loop in shadow evaluation
      }
    }

    // 2. Evaluate active tasks: would advance based on completed delegations or state
    for (const t of finalActive) {
      if (getTaskMode(t.project_id) !== "shadow") continue;
      const resolvedShadow = await resolveTaskPolicyDeps(t.project_id);
      if (!resolvedShadow) continue;
      const shadowDeps = resolvedShadow.deps;
      try {
        const payload = parsePayload(t.payload);
        const delegations = deps.store.delegationsByTask(t.task_key);
        const latestDel = getActiveDelegationForTask(t, delegations, deps.store);
        const stateKey = shadowEvalStateKey(t, latestDel, payload);
        if (shouldSkipShadowEval(t.task_key, stateKey)) continue;

        let wouldTrans:
          | { from_node: string; to_node: string; to_status: string; event: string }
          | undefined;

        if (
          latestDel &&
          (latestDel.status === "stalled" ||
            latestDel.status === "failed" ||
            latestDel.status === "quota" ||
            latestDel.status === "cancelled")
        ) {
          const failEvent: TransitionEvent = {
            type: `${t.node}_failed` as any,
            exhausted: true,
            reason: latestDel.status,
          };
          const res = resolveTransition({
            route: t.route,
            node: t.node,
            status: "running",
            event: failEvent,
            mode: t.confirmation_mode,
            counters: extractCounters(t),
            maxRounds: resolveMaxReviewRounds(shadowDeps.policy),
            hasSpecPath: resolveHasSpecPath(deps.store, t),
          });
          if (res.allowed) {
            wouldTrans = {
              from_node: t.node,
              to_node: res.toNode,
              to_status: res.toStatus,
              event: `${t.node}_failed`,
            };
          }
        } else if (
          latestDel?.status === "done" ||
          payload[`${t.node}_done`] === true
        ) {
          let event: TransitionEvent | null = null;
          if (t.node === "code") {
            event = {
              type: "code_delivered",
              resultSha:
                latestDel?.result_sha ??
                (payload.result_sha as string) ??
                "sha-code",
              commits:
                typeof latestDel?.result_commits === "number"
                  ? latestDel.result_commits
                  : typeof payload.result_commits === "number"
                    ? payload.result_commits
                    : 1,
              noCode: false,
            };
          } else if (t.node === "spec") {
            event = {
              type: "spec_delivered",
              specSha:
                latestDel?.result_sha ??
                (payload.spec_sha as string) ??
                "sha-spec",
            };
          } else if (t.node === "design") {
            event = {
              type: "design_delivered",
              acceptanceText:
                (payload.acceptance_text as string) ?? "acceptance text",
            };
          } else if (t.node === "review") {
            event = {
              type: "review_verdict",
              verdict: "OK",
              blockers: 0,
            };
          } else if (t.node === "spec_review") {
            event = {
              type: "spec_review_verdict",
              verdict: "OK",
              blockers: 0,
            };
          } else if (t.node === "design_check") {
            event = {
              type: "design_check_verdict",
              verdict: "OK",
              blockers: 0,
            };
          } else if (t.node === "research") {
            event = {
              type: "research_delivered",
              report: (payload.research_report as string) ?? "done",
            };
          }

          if (event) {
            const res = resolveTransition({
              route: t.route,
              node: t.node,
              status: "running",
              event,
              mode: t.confirmation_mode,
              counters: extractCounters(t),
              maxRounds: resolveMaxReviewRounds(shadowDeps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, t),
            });
            if (res.allowed) {
              wouldTrans = {
                from_node: t.node,
                to_node: res.toNode,
                to_status: res.toStatus,
                event: event.type,
              };
            }
          }
        }

        const shadowEval: Record<string, unknown> = {
          command: "run-queue",
          evaluated_at: passNow,
          would_transition: wouldTrans,
          note: "вычислено, но не подключено",
          current_node: t.node,
          current_status: t.status,
        };

        let finalEval: Record<string, unknown> = shadowEval;
        if (t.node === "code" || wouldTrans?.to_node === "code") {
          const gateEval = await evaluateShadowSpecGate({
            t,
            wouldTransition: wouldTrans,
            payload,
            defaultRepoRoot: repoRoot,
            deps: shadowDeps,
            getTaskMode,
            now: passNow,
          });
          if (gateEval) finalEval = gateEval;
        }
        commitShadowEval(t.task_key, finalEval, stateKey);
      } catch (e) {
        // Continue loop in shadow evaluation
      }
    }
  }

  // §32.5 п. 4 (PLUG-535): удалить из памяти записи для ключей, которых в конце
  // прохода нет среди shadow-записей queued и активных статусов.
  if (shadowMemo && !deps.autoAdvance) {
    const liveShadowKeys = new Set<string>();
    for (const t of finalQueued) {
      if (getTaskMode(t.project_id) === "shadow") liveShadowKeys.add(t.task_key);
    }
    for (const t of finalActive) {
      if (getTaskMode(t.project_id) === "shadow") liveShadowKeys.add(t.task_key);
    }
    for (const key of shadowMemo.keys()) {
      if (!liveShadowKeys.has(key)) {
        shadowMemo.delete(key);
      }
    }
  }

  return {
    ok: true,
    activeCount: nonOffActive.length,
    queuedCount: nonOffQueued.length,
    readyCount,
    advancedCount,
    tasks: nonOffQueued,
    transitions,
  };
}

async function verifySpecGateForCodeDispatch(
  deps: RunQueueDeps,
  task: TaskQueueRow,
  repoRoot: string,
  payload?: Record<string, unknown>,
  contract?: SpecContract,
): Promise<void> {
  const taskMode =
    deps.getWorkGraphMode?.(task.project_id) ??
    resolveWorkGraphMode(
      task.project_id,
      deps.workGraphMode,
      deps.workGraphProjects,
    );
  const proj = await resolveWorkgraphProject(task, deps, repoRoot);
  // §32.5.7 (PLUG-398): те же входы гейта, что и на прямом delegate
  const gateBase = await resolveSpecGateBase({
    cmd: deps.cmd,
    repoRoot,
    presetName: presetForLevel(deps.policy, task.level) ?? deps.policy?.routes?.[task.route]?.preset,
    policy: deps.policy,
    project: proj as any,
  });
  await verifySpecBeforeCodeGate({
    taskKey: task.task_key,
    role: "executor",
    level: task.level,
    store: deps.store,
    cmd: deps.cmd,
    repoRoot,
    baseSha: gateBase.baseSha,
    baseBranchName: gateBase.baseBranchName,
    presetName: gateBase.presetName,
    workGraphMode: taskMode,
    policy: deps.policy,
    project: proj,
    approvalMode: deps.approvalMode,
    task,
    log: deps.log,
    ...(payload ? { payload } : {}),
    ...(contract ? { contract } : {}),
  });
}

async function recordSpecGateRefusal(opts: {
  deps: RunQueueDeps;
  task: TaskQueueRow;
  taskMode: WorkGraphMode;
  payload: Record<string, unknown>;
  error: any;
  now: number;
}): Promise<void> {
  const { deps, task, taskMode, payload, error, now } = opts;
  const gateHint =
    typeof error?.hint === "string" && error.hint.trim()
      ? error.hint.trim()
      : undefined;
  if (taskMode === "shadow") {
    payload.shadow_eval = {
      command: "run-queue",
      evaluated_at: now,
      would_reject: "spec-gate-violation",
      would_block: {
        reason: error.message,
        ...(gateHint ? { hint: gateHint } : {}),
      },
      current_node: task.node,
      current_status: task.status,
    };
    deps.store.updateTask(task.task_key, {
      payload: JSON.stringify(payload),
    });
    return;
  }

  deps.log?.warn?.(`orchestrator: task ${task.task_key} refused by spec gate: ${error.message}`);
  const prevGateErr = (payload as any)?.spec_gate_error;
  const prevGateHint = (payload as any)?.spec_gate_hint;
  payload.spec_gate_error = error.message;
  if (gateHint) {
    payload.spec_gate_hint = gateHint;
  } else {
    delete (payload as any).spec_gate_hint;
  }
  deps.store.updateTask(task.task_key, {
    payload: JSON.stringify(payload),
  });
  if (
    (prevGateErr !== error.message || prevGateHint !== gateHint) &&
    task.coordinator_thread_id &&
    !deps.store.isRoleDetached(task.coordinator_thread_id) &&
    deps.bbCli
  ) {
    deps.bbCli.run([
      "thread",
      "tell",
      task.coordinator_thread_id,
      `[orchestrator] Задача ${task.task_key} не может быть запущена: ${error.message}${gateHint ? `\nПодсказка: ${gateHint}` : ""}`,
    ]).catch(() => {});
  }
}

export function workgraphLevelForNode(
  policy: Policy | null | undefined,
  task: TaskQueueRow,
  node: TaskNode,
): string {
  return node === "code" ? task.level
    : node === "review" || node === "spec_review"
      ? policy?.reviewByLevel?.[node === "spec_review" ? "spec" : task.level] ?? "review"
      : node === "design" || node === "design_check" ? "architect"
      : node;
}

/** §33.0 п.4: the launch inputs run-queue hands to the node dispatch. */
export interface WorkgraphLaunch {
  privacy: ZeroLeakPrivacy;
  touchesConfidentialPaths: boolean;
  executionMode: ZeroLeakExecutionMode;
}

/** §33.0 п.3: the stored privacy and task files of a queue row. */
export function workgraphZeroLeakInputs(
  task: Pick<TaskQueueRow, "payload">,
  policy: Pick<Policy, "confidentialPaths"> | null | undefined,
): { privacy: ZeroLeakPrivacy; touchesConfidentialPaths: boolean } {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = task.payload ? JSON.parse(task.payload) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
  } catch {}
  const paths = Array.isArray(payload.attach_paths)
    ? payload.attach_paths.filter((p): p is string => typeof p === "string")
    : [];
  return {
    privacy: payload.privacy === "strict" ? "strict" : "normal",
    touchesConfidentialPaths:
      payload.touches_confidential_paths === true ||
      matchesConfidentialPaths(paths, policy?.confidentialPaths),
  };
}

/** Zero-Leak §3.2 п.3: the stored inputs of a queue row PLUS the files
 * changed on the task branch (its `from` or latest result against
 * `merge-base origin/<mergeBaseBranch>`), fail-closed on an unreadable
 * diff — recomputed under the CURRENT policy on every admission. */
export async function workgraphLaunchInputs(
  task: Pick<TaskQueueRow, "payload" | "task_key">,
  policy: Pick<Policy, "confidentialPaths"> | null | undefined,
  deps: Pick<RunQueueDeps, "store" | "cmd" | "repoRoot" | "mergeBaseBranch" | "resolveTaskRepoContext">,
): Promise<{ privacy: ZeroLeakPrivacy; touchesConfidentialPaths: boolean }> {
  const stored = workgraphZeroLeakInputs(task, policy);
  if (stored.touchesConfidentialPaths || !(policy?.confidentialPaths ?? []).length) return stored;
  let payload: Record<string, unknown> = {};
  try {
    const parsed = task.payload ? JSON.parse(task.payload) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
  } catch {}
  const head = (typeof payload.from === "string" && payload.from) ||
    deps.store.latestResultByTask?.(task.task_key)?.result_sha || null;
  if (!head) return stored;
  const ctx = deps.resolveTaskRepoContext
    ? await Promise.resolve(deps.resolveTaskRepoContext(task as TaskQueueRow)).catch(() => null)
    : null;
  return {
    privacy: stored.privacy,
    touchesConfidentialPaths: await resolveTouchesConfidentialPaths({
      confidentialPaths: policy?.confidentialPaths,
      diffs: [{
        repoRoot: ctx?.repoRoot ?? deps.repoRoot ?? null,
        head,
        defaultBranch: ctx?.mergeBaseBranch ?? deps.mergeBaseBranch ?? null,
      }],
      cmd: deps.cmd,
    }),
  };
}

type WorkgraphAdmission =
  | { refusal: OrchestratorError; launch?: undefined }
  | { refusal: null; launch: WorkgraphLaunch | null };

/** §33.0: admission of the exact node whose prompt/materials would leave
 * the local trust boundary. Returns the deterministic refusal instead of
 * throwing it so run-queue can block the row before any side effect; an
 * admitted node carries the execution mode of its route. */
async function checkWorkgraphZeroLeakAdmission(
  task: TaskQueueRow,
  targetNode: TaskNode,
  deps: RunQueueDeps,
): Promise<WorkgraphAdmission> {
  if (!deps.routePolicy || !deps.bbCli) return { refusal: null, launch: null };
  const load = deps.routePolicy();
  const level = workgraphLevelForNode(load.policy, task, targetNode);
  if (!load.policy?.levels[level]) return { refusal: null, launch: null };
  const inputs = await workgraphLaunchInputs(task, load.policy, deps);
  try {
    // Zero-Leak §3.2 п.1: a live preflight for this decision in
    // snapshot-sandbox mode (no cache); otherwise only quota holds count.
    const sandbox = await sandboxAdmission(deps.store, load.policy, { now: deps.now });
    const projectId = await readLinkedTaskProjectId(deps.bbCli, task.task_key);
    const bbCli = deps.bbCli;
    const picked = await pickVerifiedRoute(load.policy, level, {
      unavailableRoutes: new Set(load.unavailableRoutes),
      heldGroups: deps.store.heldGroups(deps.now?.() ?? Date.now(), sandbox.holdScope),
      zeroLeak: {
        projectId,
        privacy: inputs.privacy,
        touchesConfidentialPaths: inputs.touchesConfidentialPaths,
        sandboxAvailable: sandbox.available,
      },
    }, (name) => readPresetSnapshotForAdmission(bbCli, name, deps.t ?? T_RU).catch(() => null));
    if (picked.warning) deps.log?.warn?.(`orchestrator: ${task.task_key}: ${picked.warning}`);
    return { refusal: null, launch: { ...inputs, executionMode: picked.executionMode } };
  } catch (e) {
    if (isZeroLeakRefusal(e)) {
      return { refusal: e as OrchestratorError };
    }
    // Б5: strict/confidential work with every trusted route out of reach
    // is the fail-closed `route-unavailable` block, never a retry onto a
    // public route.
    if (
      (e as { code?: string })?.code === "route-unavailable" &&
      (inputs.privacy === "strict" || inputs.touchesConfidentialPaths)
    ) {
      const err = e as OrchestratorError;
      return {
        refusal: new OrchestratorError(
          "route-unavailable", err.message, err.hint,
          { ...(err.details ?? {}), zeroLeak: true },
        ),
      };
    }
    throw e;
  }
}

async function blockWorkgraphTaskForZeroLeak(
  deps: RunQueueDeps,
  task: TaskQueueRow,
  transitions: TaskTransitionRow[] | undefined,
  refusal: Pick<OrchestratorError, "code">,
): Promise<void> {
  const now = deps.now ? deps.now() : Date.now();
  const reason = refusal.code;
  const blocked = deps.store.transitionTask(
    {
      taskKey: task.task_key,
      expectedNode: task.node,
      expectedStatus: task.status,
      toNode: task.node,
      toStatus: "blocked",
      actor: "run-queue",
      reason,
    },
    now,
  );
  if (blocked.ok) {
    if (transitions) {
      const logged = deps.store.listTransitions(task.task_key).at(-1);
      if (logged) transitions.push(logged);
    }
    if (
      task.coordinator_thread_id &&
      !deps.store.isRoleDetached(task.coordinator_thread_id) &&
      deps.bbCli
    ) {
      deps.bbCli.run([
        "thread",
        "tell",
        task.coordinator_thread_id,
        `[orchestrator] Задача ${task.task_key} заблокирована: ${reason}`,
      ]).catch(() => {});
    }
  }
}

async function dispatchTaskNode(
  deps: RunQueueDeps,
  task: TaskQueueRow,
  node: TaskNode,
  repoRoot: string,
): Promise<void> {
  if (task.coordinator_thread_id && deps.store.isRoleDetached(task.coordinator_thread_id)) {
    return;
  }
  const admission = await checkWorkgraphZeroLeakAdmission(task, node, deps);
  if (admission.refusal) {
    await blockWorkgraphTaskForZeroLeak(deps, task, undefined, admission.refusal);
    return;
  }
  if (node === "code") {
    await verifySpecGateForCodeDispatch(deps, task, repoRoot);
  }
  try {
    await (admission.launch
      ? deps.dispatchNode?.(task, node, admission.launch)
      : deps.dispatchNode?.(task, node));
  } catch (e) {
    // §33.0: a zero-leak refusal is not a retryable dispatch failure. The
    // queue row is terminally blocked with the machine reason; only the
    // owner's explicit resume can take it out.
    if (isZeroLeakRefusal(e)) {
      await blockWorkgraphTaskForZeroLeak(deps, task, undefined, e as OrchestratorError);
      return;
    }
    throw e;
  }
}

async function startQueuedTask(
  task: TaskQueueRow,
  deps: RunQueueDeps,
  repoRoot: string,
  mergeBaseBranch: string,
  transitions: TaskTransitionRow[],
): Promise<boolean> {
  const normKey = normalizeTaskKey(task.task_key);
  const payload = parsePayload(task.payload);
  const now = deps.now ? deps.now() : Date.now();
  const taskProject = await resolveWorkgraphProject(task, deps, repoRoot);
  const acceptanceDir = resolveWorkgraphAcceptanceDir(taskProject);
  const effectiveMode =
    resolveEffectiveApprovalMode({
      taskConfirmationMode: task.confirmation_mode,
      approvalMode: deps.approvalMode,
      route: task.route,
    }) ?? (task.route === "feature" ? "manual" : "auto");

  const resolution = resolveTransition({
    route: task.route,
    node: "start",
    status: "queued",
    event: { type: "queue_take" },
    mode: effectiveMode,
    counters: extractCounters(task),
  });
  if (resolution.allowed) {
    const targetNode = resolution.action?.dispatchNode ?? resolution.toNode;
    const admission = await checkWorkgraphZeroLeakAdmission(task, targetNode, deps);
    if (admission.refusal) {
      await blockWorkgraphTaskForZeroLeak(deps, task, transitions, admission.refusal);
      return true;
    }
  }

  let branch = task.branch;
  if (task.route !== "research") {
    if (!branch) {
      branch = computeTaskBranch(task.task_key, task.route);
    }
    if (deps.cmd && branch) {
      const targetRef = `origin/${mergeBaseBranch}`;
      const revBranch = await deps.cmd.run(
        "git",
        ["rev-parse", "--verify", `refs/heads/${branch}`],
        { cwd: repoRoot },
      );
      if (revBranch.exitCode === 0) {
        let baseToCheck = targetRef;
        const revTarget = await deps.cmd.run(
          "git",
          ["rev-parse", "--verify", targetRef],
          { cwd: repoRoot },
        );
        if (revTarget.exitCode !== 0) {
          baseToCheck = mergeBaseBranch;
        }

        const isAncestorRes = await deps.cmd.run(
          "git",
          ["merge-base", "--is-ancestor", `refs/heads/${branch}`, baseToCheck],
          { cwd: repoRoot },
        );
        if (isAncestorRes.exitCode !== 0) {
          const branchHead = revBranch.stdout.trim();
          let isOnlyAcceptanceCommit = false;
          if (task.acceptance_sha && branchHead) {
            if (branchHead === task.acceptance_sha) {
              isOnlyAcceptanceCommit = true;
            } else {
              const diffRes = await deps.cmd.run(
                "git",
                ["diff", "--quiet", task.acceptance_sha, branchHead],
                { cwd: repoRoot },
              );
              if (diffRes.exitCode === 0) {
                isOnlyAcceptanceCommit = true;
              }
            }
          }
          if (!isOnlyAcceptanceCommit) {
            const resolution = resolveTransition({
              route: task.route,
              node: "start",
              status: "queued",
              event: { type: "queue_take", branchExistsWithCommits: true, branch },
              mode: effectiveMode,
              counters: extractCounters(task),
            });
            const tr = deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "start",
              expectedStatus: "queued",
              toNode: resolution.toNode,
              toStatus: resolution.toStatus,
              actor: "run-queue",
              reason: resolution.reason,
              updates: { branch },
            });
            if (tr.ok) {
              const logged = deps.store.listTransitions(task.task_key).at(-1);
              if (logged) transitions.push(logged);
              return true;
            }
            return false;
          }
        }
      } else {
        let baseRef = targetRef;
        const revTarget = await deps.cmd.run(
          "git",
          ["rev-parse", "--verify", targetRef],
          { cwd: repoRoot },
        );
        if (revTarget.exitCode !== 0) {
          baseRef = mergeBaseBranch;
        }
        const branchRes = await deps.cmd.run("git", ["branch", branch, baseRef], { cwd: repoRoot });
        if (branchRes.exitCode !== 0) {
          const reason = `git-failed: не удалось создать ветку ${branch}: ${branchRes.stderr.trim()}`;
          const failTr = resolveTransition({
            route: task.route,
            node: "start",
            status: "queued",
            event: { type: "git_failure", reason, gitError: reason },
            mode: effectiveMode,
            counters: extractCounters(task),
          });
          if (!failTr.allowed) {
            throw new OrchestratorError(
              failTr.errorCode ?? "invalid-transition",
              failTr.errorMessage ?? failTr.reason,
            );
          }
          deps.store.transitionTask({
            taskKey: task.task_key,
            expectedNode: "start",
            expectedStatus: "queued",
            toNode: failTr.toNode,
            toStatus: failTr.toStatus,
            actor: "run-queue",
            reason: failTr.reason,
          });
          return false;
        }
      }
    }
  }

  if (!resolution.allowed) {
    return false;
  }

  let acceptanceSha: string | null = task.acceptance_sha;
  if (resolution.action?.commitAcceptance) {
    const accText = payload.acceptance_text ?? null;
    if (accText && branch) {
      if (!deps.cmd) {
        const reason = "git-failed: missing cmd runner for acceptance commit";
        const failTr = resolveTransition({
          route: task.route,
          node: "start",
          status: "queued",
          event: { type: "git_failure", reason },
          mode: effectiveMode,
          counters: extractCounters(task),
        });
        if (!failTr.allowed) {
          throw new OrchestratorError(
            failTr.errorCode ?? "invalid-transition",
            failTr.errorMessage ?? failTr.reason,
          );
        }
        deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "start",
          expectedStatus: "queued",
          toNode: failTr.toNode,
          toStatus: failTr.toStatus,
          actor: "run-queue",
          reason: failTr.reason,
        });
        return false;
      }
      try {
        acceptanceSha = await commitAcceptanceContract(
          deps.cmd,
          repoRoot,
          branch,
          task.task_key,
          String(accText),
          acceptanceDir,
        );
      } catch (e: any) {
        const reason = `git-failed: ${e?.message ?? e}`;
        const failTr = resolveTransition({
          route: task.route,
          node: "start",
          status: "queued",
          event: { type: "git_failure", reason },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
        });
        if (!failTr.allowed) {
          throw new OrchestratorError(
            failTr.errorCode ?? "invalid-transition",
            failTr.errorMessage ?? failTr.reason,
          );
        }
        deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "start",
          expectedStatus: "queued",
          toNode: failTr.toNode,
          toStatus: failTr.toStatus,
          actor: "run-queue",
          reason: failTr.reason,
        });
        return false;
      }
    }
  } else if (task.route === "docs") {
    acceptanceSha = null;
  }

  const cleanedPayload = { ...payload };
  delete (cleanedPayload as any).queued_stalled;
  if (resolution.action?.setPayload) {
    Object.assign(cleanedPayload, resolution.action.setPayload);
  }

  let startReason = resolution.reason;

  // §34.5 (ADR-0037): TDD Fail-First Verification for fix/simple routes (both auto and manual)
  if ((task.route === "fix" || task.route === "simple") && acceptanceSha) {
    const tdd = deps.runTddCheck
      ? await deps.runTddCheck(task, acceptanceSha)
      : await runTddFailFirstVerification(
          { cmd: deps.cmd, repoRoot, acceptanceDir },
          task,
          acceptanceSha,
          DEFAULT_ALLOWED_RUNNERS,
          deps.policy?.checks,
        );
    if (tdd.notRun) {
      deps.log?.warn?.(
        `[orchestrator] tdd fail-first check not run for ${task.task_key}: ${tdd.output}`,
      );
      const failTr = resolveTransition({
        route: task.route,
        node: "start",
        status: "queued",
        event: {
          type: "git_failure",
          reason: `tdd-check-not-run: ${tdd.output}`,
        },
        mode: task.confirmation_mode,
        counters: extractCounters(task),
      });
      if (failTr.allowed) {
        deps.store.transitionTask(
          {
            taskKey: task.task_key,
            expectedNode: "start",
            expectedStatus: "queued",
            toNode: failTr.toNode,
            toStatus: failTr.toStatus,
            actor: "machine:checks",
            reason: failTr.reason,
            updates: {
              branch,
              acceptance_sha: acceptanceSha,
            },
            now,
          },
          now,
        );
      }
      return false;
    }
    if (!tdd.failedAsExpected) {
      const vacuousTr = resolveTransition({
        route: task.route,
        node: "start",
        status: "queued",
        event: {
          type: "acceptance_vacuous",
          reason:
            "acceptance-contract-vacuous: договор приёмки уже полностью проходит на неизменённом коде",
        },
        mode: task.confirmation_mode,
        counters: extractCounters(task),
      });
      if (vacuousTr.allowed) {
        delete (payload as any).queued_stalled;
        delete (payload as any).queued_stalled_alarm_at;
        const updates: Partial<TaskQueueRow> = {
          branch,
          acceptance_sha: acceptanceSha,
          payload: JSON.stringify({
            ...payload,
            ...(vacuousTr.action?.setPayload ?? {}),
          }),
        };
        if (vacuousTr.counterUpdates) {
          Object.assign(updates, vacuousTr.counterUpdates);
        }
        const vtr = deps.store.transitionTask(
          {
            taskKey: task.task_key,
            expectedNode: "start",
            expectedStatus: "queued",
            toNode: vacuousTr.toNode,
            toStatus: vacuousTr.toStatus,
            actor: "machine:checks",
            reason: vacuousTr.reason,
            updates,
            timeoutSeconds: getNodeTimeoutSeconds(
              deps.policy,
              vacuousTr.toNode,
            ),
          },
          now,
        );
        if (vtr.ok && vtr.task) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (vacuousTr.action?.dispatchNode) {
            await dispatchTaskNode(
              deps,
              vtr.task,
              vacuousTr.action.dispatchNode,
              repoRoot,
            );
          }
          return true;
        }
        return false;
      }
    }

    // §34.5 / Reviewer Б1-в: Record TDD verification outcome in task payload
    cleanedPayload.tdd_outcome = tdd.outcome;
    if (tdd.newTestFiles && tdd.newTestFiles.length > 0) {
      cleanedPayload.tdd_new_tests = tdd.newTestFiles;
    }
    if (tdd.commands && tdd.commands.length > 0) {
      cleanedPayload.tdd_commands = tdd.commands;
    }
    cleanedPayload.tdd_output = tdd.output;
    const checksRun = ((cleanedPayload.checks_run as Record<string, unknown>) || {});
    checksRun.tdd = {
      outcome: tdd.outcome,
      new_tests: tdd.newTestFiles ?? [],
      commands: tdd.commands ?? [],
      output: tdd.output,
    };
    cleanedPayload.checks_run = checksRun;
    if (tdd.outcome === "skipped_new_test") {
      startReason = `${resolution.reason} [tdd: skipped_new_test (${(tdd.newTestFiles ?? []).join(", ")})]`;
    }
  }

  // §31.9: For routes without owner gate (auto mode for fix/simple), persist contract with approvalId
  // ONLY if explicit and valid acceptance contract text was provided
  if (
    (task.route === "fix" || task.route === "simple") &&
    effectiveMode === "auto"
  ) {
    const existingContract = deps.store.getSpecContract(task.task_key);
    if (!existingContract?.approval_id && payload.acceptance_text) {
      const parsed = parseContractFromText(String(payload.acceptance_text));
      if (parsed) {
        const isMechanicalValid = parsed.kind === "mechanical" && Boolean(parsed.mechanicalBasis && parsed.mechanicalBasis.trim());
        const isBugfixValid = parsed.kind === "bugfix" && Boolean(parsed.specPath || parsed.specSection);
        const isBehaviorValid = parsed.kind === "behavior_change" && Boolean(parsed.specPath);
        if (isMechanicalValid) {
          const approvalId = `appr:${task.project_id ?? "proj"}:${normKey}:mech:${now}`;
          deps.store.saveSpecContract(
            {
              ...parsed,
              taskKey: task.task_key,
              projectId: task.project_id ?? undefined,
              approvalId,
            },
            now,
          );
          cleanedPayload.approval_id = approvalId;
        } else if (isBugfixValid || isBehaviorValid) {
          const specSha = parsed.specSha || acceptanceSha;
          if (specSha && specSha !== "base") {
            const approvalId = `appr:${task.project_id ?? "proj"}:${normKey}:${specSha}:${now}`;
            deps.store.saveSpecContract(
              {
                ...parsed,
                taskKey: task.task_key,
                projectId: task.project_id ?? undefined,
                specSha,
                approvalId,
              },
              now,
            );
            cleanedPayload.approval_id = approvalId;
          }
        }
      }
    }
  }

  // §31.9: verify spec-before-code gate BEFORE transitioning to code
  if (resolution.toNode === "code" || resolution.action?.dispatchNode === "code") {
    const taskMode =
      deps.getWorkGraphMode?.(task.project_id) ??
      resolveWorkGraphMode(
        task.project_id,
        deps.workGraphMode,
        deps.workGraphProjects,
      );
    const proj = await resolveWorkgraphProject(task, deps, repoRoot);
    // §32.5.7 (PLUG-398): те же входы гейта, что и на прямом delegate
    const gateBase = await resolveSpecGateBase({
      cmd: deps.cmd,
      repoRoot,
      presetName: presetForLevel(deps.policy, task.level) ?? deps.policy?.routes?.[task.route]?.preset,
      policy: deps.policy,
      project: proj as any,
    });
    try {
      await verifySpecBeforeCodeGate({
        taskKey: task.task_key,
        role: "executor",
        level: task.level,
        store: deps.store,
        cmd: deps.cmd,
        repoRoot,
        baseSha: gateBase.baseSha,
        baseBranchName: gateBase.baseBranchName,
        presetName: gateBase.presetName,
        workGraphMode: taskMode,
        policy: deps.policy,
        project: proj,
        approvalMode: deps.approvalMode,
        task: { ...task, payload: JSON.stringify(cleanedPayload), acceptance_sha: acceptanceSha },
        payload: cleanedPayload,
        log: deps.log,
      });
    } catch (gateErr: any) {
      if (gateErr?.code === "spec-gate-violation") {
        const gateHint =
          typeof gateErr.hint === "string" && gateErr.hint.trim()
            ? gateErr.hint.trim()
            : undefined;
        if (taskMode === "shadow") {
          const blockedEval = {
            command: "run-queue",
            evaluated_at: now,
            would_reject: "spec-gate-violation",
            would_block: {
              reason: gateErr.message,
              ...(gateHint ? { hint: gateHint } : {}),
            },
            current_node: task.node,
            current_status: task.status,
          };
          cleanedPayload.shadow_eval = blockedEval;
          deps.store.updateTask(task.task_key, {
            payload: JSON.stringify(cleanedPayload),
          });
          return false;
        } else {
          deps.log?.warn?.(`orchestrator: task ${task.task_key} refused by spec gate: ${gateErr.message}`);
          const prevGateErr = (cleanedPayload as any)?.spec_gate_error;
          const prevGateHint = (cleanedPayload as any)?.spec_gate_hint;
          cleanedPayload.spec_gate_error = gateErr.message;
          if (gateHint) {
            cleanedPayload.spec_gate_hint = gateHint;
          } else {
            delete (cleanedPayload as any).spec_gate_hint;
          }
          deps.store.updateTask(task.task_key, {
            payload: JSON.stringify(cleanedPayload),
          });
          if (
            (prevGateErr !== gateErr.message || prevGateHint !== gateHint) &&
            task.coordinator_thread_id &&
            !deps.store.isRoleDetached(task.coordinator_thread_id) &&
            deps.bbCli
          ) {
            deps.bbCli.run([
              "thread",
              "tell",
              task.coordinator_thread_id,
              `[orchestrator] Задача ${task.task_key} не может быть запущена: ${gateErr.message}${gateHint ? `\nПодсказка: ${gateHint}` : ""}`,
            ]).catch(() => {});
          }
          return false;
        }
      } else {
        throw gateErr;
      }
    }
  }

  const tr = deps.store.transitionTask({
    taskKey: task.task_key,
    expectedNode: "start",
    expectedStatus: "queued",
    toNode: resolution.toNode,
    toStatus: resolution.toStatus,
    actor: "run-queue",
    reason: startReason,
    updates: {
      branch,
      acceptance_sha: acceptanceSha,
      payload: JSON.stringify(cleanedPayload),
    },
    timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
  }, now);

  if (tr.ok && tr.task) {
    const logged = deps.store.listTransitions(task.task_key).at(-1);
    if (logged) transitions.push(logged);
    if (resolution.toStatus === "running" && resolution.action?.dispatchNode) {
      await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
    }
    return true;
  }

  return false;
}

export function parseVerdictDetailsFromText(body: string): {
  verdict: "OK" | "CHANGES";
  blockers: number;
  target?: "code" | "design" | "spec";
} | null {
  let result: {
    verdict: "OK" | "CHANGES";
    blockers: number;
    target?: "code" | "design" | "spec";
  } | null = null;

  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    let parsed: { verdict?: unknown; blockers?: unknown; target?: unknown };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed && (parsed.verdict === "OK" || parsed.verdict === "CHANGES")) {
      const v = parsed.verdict as "OK" | "CHANGES";
      // §16.7: the verdict line carries `blockers` — a missing field is not an OK.
      const b =
        typeof parsed.blockers === "number"
          ? parsed.blockers
          : 1;
      let t: "code" | "design" | "spec" | undefined;
      if (parsed.target === "design" || parsed.target === "code" || parsed.target === "spec") {
        t = parsed.target;
      }
      result = { verdict: v, blockers: b, target: t };
    }
  }
  return result;
}

export async function extractReportFromDelegation(
  taskKey: string,
  delegation: DelegationRow,
  bbCli?: BbCli,
): Promise<string | null> {
  if (!bbCli || !delegation.thread_id) return null;

  // 1. Check task comments from this delegation thread
  try {
    const showRes = await bbCli.run(["tasks", "show", taskKey, "--json"]);
    if (showRes.exitCode === 0 && showRes.stdout) {
      const show = JSON.parse(showRes.stdout) as {
        comments?: {
          kind?: string;
          threadId?: string | null;
          body?: string;
          createdAt?: string;
        }[];
      };
      const comments = (show.comments ?? [])
        .filter(
          (c) =>
            c.kind === "agent" &&
            c.threadId === delegation.thread_id &&
            typeof c.body === "string" &&
            c.body.trim().length > 0,
        )
        .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
      for (let i = comments.length - 1; i >= 0; i--) {
        const body = comments[i]?.body;
        if (body && body.trim()) {
          const text = body.trim();
          if (!parseVerdictDetailsFromText(text)) {
            return text;
          }
        }
      }
    }
  } catch {}

  // 2. Fallback to thread output
  try {
    const threadRes = await bbCli.run([
      "thread",
      "output",
      delegation.thread_id,
      "--json",
    ]);
    if (threadRes.exitCode === 0 && threadRes.stdout) {
      const th = JSON.parse(threadRes.stdout) as {
        output?: string | null;
      };
      if (th.output && th.output.trim()) {
        const text = th.output.trim();
        if (!parseVerdictDetailsFromText(text)) {
          return text;
        }
      }
    }
  } catch {}

  return null;
}

function getActiveDelegationForTask(
  task: TaskQueueRow,
  delegations: DelegationRow[],
  store?: DelegationStore,
): DelegationRow | undefined {
  if (delegations.length === 0) return undefined;
  const payload = parsePayload(task.payload);
  const consumed = Array.isArray(payload.consumed_delegations)
    ? (payload.consumed_delegations as number[])
    : [];
  // delegationsByTask returns ORDER BY id DESC (newest first).
  const latest = delegations[0];
  if (!latest) return undefined;
  if (consumed.includes(latest.id)) {
    return undefined;
  }
  // Anchor check: latest delegation must not predate when the task entered the current node.
  // Priority: 1) payload.node_entered_at, 2) task_transitions to_node = task.node, 3) task.entered_at.
  let nodeEnteredAt: number | undefined;
  if (typeof payload.node_entered_at === "number" && payload.node_entered_at > 0) {
    nodeEnteredAt = payload.node_entered_at;
  } else if (store) {
    nodeEnteredAt = store.getNodeEntryTime(task.task_key, task.node);
  }
  if (nodeEnteredAt === undefined || nodeEnteredAt <= 0) {
    nodeEnteredAt = task.entered_at;
  }
  if (nodeEnteredAt > 0 && latest.created_at < nodeEnteredAt - 50) {
    return undefined;
  }
  return latest;
}

async function extractVerdictFromDelegation(
  taskKey: string,
  delegation: DelegationRow,
  bbCli?: BbCli,
): Promise<{ verdict: "OK" | "CHANGES"; blockers: number; target?: "code" | "design" | "spec" } | null> {
  if (!bbCli || !delegation.thread_id) return null;

  // 1. Check task comments (only agent comments from this delegation thread)
  try {
    const showRes = await bbCli.run(["tasks", "show", taskKey, "--json"]);
    if (showRes.exitCode === 0 && showRes.stdout) {
      const show = JSON.parse(showRes.stdout) as {
        comments?: {
          kind?: string;
          threadId?: string | null;
          body?: string;
          createdAt?: string;
        }[];
      };
      const comments = (show.comments ?? [])
        .filter(
          (c) =>
            c.kind === "agent" &&
            c.threadId === delegation.thread_id &&
            typeof c.body === "string",
        )
        .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
      for (let i = comments.length - 1; i >= 0; i--) {
        const body = comments[i]?.body;
        if (body) {
          const parsed = parseVerdictDetailsFromText(body);
          if (parsed) return parsed;
        }
      }
    }
  } catch {}

  // 2. §17.3 fallback: reviewer thread's last output (`bb thread output <thread_id> --json`)
  try {
    const threadRes = await bbCli.run(["thread", "output", delegation.thread_id, "--json"]);
    if (threadRes.exitCode === 0 && threadRes.stdout) {
      const th = JSON.parse(threadRes.stdout) as {
        output?: string | null;
      };
      if (th.output) {
        const parsed = parseVerdictDetailsFromText(th.output);
        if (parsed) return parsed;
      }
    }
  } catch {}

  return null;
}

/** §28.2: Отображение сбоя / таймаута узла в событие матрицы переходов. */
export function getFailEventForNode(node: TaskNode, reason: string): TransitionEvent | null {
  switch (node) {
    case "design":
      return { type: "design_failed", exhausted: true, reason };
    case "spec":
      return { type: "spec_failed", exhausted: true, reason };
    case "spec_review":
      return { type: "spec_review_failed", exhausted: true, reason };
    case "code":
      return { type: "code_failed", exhausted: true, reason };
    case "checks":
      return { type: "checks_result", notRun: true, exitCode: 1, output: reason };
    case "review":
      return { type: "review_failed", exhausted: true, reason };
    case "design_check":
      return { type: "design_check_failed", exhausted: true, reason };
    case "release":
      return { type: "release_failed_script", reason };
    case "research":
      return { type: "research_failed", exhausted: true, reason };
    default:
      return null;
  }
}

async function advanceActiveTask(
  task: TaskQueueRow,
  deps: RunQueueDeps,
  repoRoot: string,
  mergeBaseBranch: string,
  transitions: TaskTransitionRow[],
): Promise<boolean> {
  const normKey = normalizeTaskKey(task.task_key);
  let payload = parsePayload(task.payload);
  const taskProject = await resolveWorkgraphProject(task, deps, repoRoot);
  const acceptanceDir = resolveWorkgraphAcceptanceDir(taskProject);
  const delegations = deps.store.delegationsByTask(task.task_key);
  const latestDelegation = getActiveDelegationForTask(task, delegations, deps.store);
  const now = deps.now ? deps.now() : Date.now();

  // PLUG-480 §31.9 п.6.2: run-queue repairs a stuck amendment before the
  // spec/spec_review delivery logic compares ranges.  Shadow reconciliation
  // uses dryRun only and never writes SQLite from the read-only pass.
  if ((task.node === "spec" || task.node === "spec_review") && payload.pre_spec_amend_sha && deps.cmd) {
    const taskMode = deps.getWorkGraphMode
      ? deps.getWorkGraphMode(task.project_id)
      : resolveWorkGraphMode(task.project_id, deps.workGraphMode, deps.workGraphProjects);
    const recovery = await recoverSpecAmendState(
      {
        store: deps.store,
        cmd: deps.cmd,
        repoRoot,
        policy: deps.policy,
        mode: taskMode,
        now: deps.now,
      },
      task,
      { actor: "run-queue", dryRun: taskMode === "shadow" },
    );
    if (!recovery.ok) {
      if (recovery.reason === "git-error") return false;
      if (!taskMode || taskMode !== "shadow") {
        const diagnostics = {
          ...payload,
          spec_gate_error: recovery.reason,
          spec_gate_hint: recovery.nextStep,
        };
        deps.store.updateTask(task.task_key, { payload: JSON.stringify(diagnostics) });
        payload = diagnostics;
        task.payload = JSON.stringify(diagnostics);
      }
      return false;
    }
    if (recovery.task !== task && recovery.outcome !== "already-valid" && recovery.outcome !== "not-active") {
      task = recovery.task;
      payload = parsePayload(task.payload);
    }
  }

  // §28.2 п. 5: Сброс будильника узла при получении нового доказательства:
  // 1) Новый коммит в ветке задачи task.branch
  if (task.status === "running" && ACTIVE_ALARM_NODES.has(task.node) && task.branch && deps.cmd) {
    try {
      const rev = await deps.cmd.run("git", ["rev-parse", `refs/heads/${task.branch}`], { cwd: repoRoot });
      if (rev.exitCode === 0) {
        const currentSha = rev.stdout.trim();
        const lastSha = typeof payload.last_alarm_branch_sha === "string" ? payload.last_alarm_branch_sha : null;
        if (lastSha === null) {
          payload.last_alarm_branch_sha = currentSha;
          deps.store.updateTask(task.task_key, {
            payload: JSON.stringify(payload),
          });
          task.payload = JSON.stringify(payload);
        } else if (currentSha !== lastSha) {
          payload.last_alarm_branch_sha = currentSha;
          payload.alarm_count = 0;
          const timeoutSeconds = getNodeTimeoutSeconds(deps.policy, task.node);
          const nextAlarm = now + timeoutSeconds * 1000;
          deps.store.updateTask(task.task_key, {
            node_alarm_at: nextAlarm,
            payload: JSON.stringify(payload),
          });
          task.node_alarm_at = nextAlarm;
          task.payload = JSON.stringify(payload);
        }
      }
    } catch {}
  }

  // 2) Запись вердикта ревью для коммита этой задачи
  if (
    task.status === "running" &&
    (task.node === "review" || task.node === "spec_review" || task.node === "design_check")
  ) {
    const currentVerdict =
      task.node === "review"
        ? (typeof payload.review_verdict === "string" ? payload.review_verdict : null)
        : task.node === "spec_review"
        ? (typeof payload.spec_review_verdict === "string" ? payload.spec_review_verdict : null)
        : task.node === "design_check"
        ? (typeof payload.design_check_verdict === "string" ? payload.design_check_verdict : null)
        : null;
    if (currentVerdict) {
      const verdictKey = `${task.node}:${latestDelegation?.id ?? 0}:${currentVerdict}`;
      const lastVerdict = typeof payload.last_alarm_verdict === "string" ? payload.last_alarm_verdict : null;
      if (lastVerdict !== verdictKey) {
        payload.last_alarm_verdict = verdictKey;
        payload.alarm_count = 0;
        const timeoutSeconds = getNodeTimeoutSeconds(deps.policy, task.node);
        const nextAlarm = now + timeoutSeconds * 1000;
        deps.store.updateTask(task.task_key, {
          node_alarm_at: nextAlarm,
          payload: JSON.stringify(payload),
        });
        task.node_alarm_at = nextAlarm;
        task.payload = JSON.stringify(payload);
      }
    }
  }

  // §28.2 п. 5: Срабатывание будильника узла (node_alarm_at)
  if (
    task.node_alarm_at !== null &&
    now >= task.node_alarm_at &&
    task.status === "running" &&
    ACTIVE_ALARM_NODES.has(task.node)
  ) {
    const timeoutSeconds = getNodeTimeoutSeconds(deps.policy, task.node);
    const alarmCount = typeof payload.alarm_count === "number" ? payload.alarm_count : 0;
    const elapsedSeconds = Math.max(0, Math.round((now - (task.entered_at ?? now)) / 1000));

    const isDelegationNode = task.node !== "checks" && task.node !== "release";
    const threadId = isDelegationNode ? latestDelegation?.thread_id : null;

    let isThreadRunning = false;
    if (threadId && deps.getThread) {
      try {
        const th = await deps.getThread(threadId);
        if (
          th &&
          (th.status === "active" ||
            th.status === "starting" ||
            th.status === "pending")
        ) {
          isThreadRunning = true;
        }
      } catch {}
    }

    if (alarmCount === 0) {
      // 1-е срабатывание (1x timeout): повторный пинг исполнителя узла
      if (threadId && deps.bbCli) {
        await deps.bbCli
          .run([
            "thread",
            "tell",
            threadId,
            `Напоминание будильника: превышено время ожидания на узле ${task.node} (${timeoutSeconds}с). Сдай результат.`,
          ])
          .catch(() => {});
      }
      deps.store.recordTaskEvent(
        "task.alarm_triggered",
        {
          task: task.task_key,
          taskKey: task.task_key,
          node: task.node,
          elapsedSeconds,
          alarmCount: 1,
          threadRunning: isThreadRunning,
        },
        now,
      );
      payload.alarm_count = 1;
      const nextAlarm = now + timeoutSeconds * 1000;
      deps.store.updateTask(task.task_key, {
        node_alarm_at: nextAlarm,
        payload: JSON.stringify(payload),
      });
      task.node_alarm_at = nextAlarm;
      task.payload = JSON.stringify(payload);
      return true;
    } else if (alarmCount === 1 && isThreadRunning && elapsedSeconds < 3 * timeoutSeconds) {
      // 2-е срабатывание (2x timeout), но исполнитель в активном выполнении хода: даём до 3× timeout_seconds
      if (threadId && deps.bbCli) {
        await deps.bbCli
          .run([
            "thread",
            "tell",
            threadId,
            `Напоминание будильника: превышено расчетное время на узле ${task.node} (${timeoutSeconds * 2}с). Заверши ход или сдай результат.`,
          ])
          .catch(() => {});
      }
      deps.store.recordTaskEvent(
        "task.alarm_triggered",
        {
          task: task.task_key,
          taskKey: task.task_key,
          node: task.node,
          elapsedSeconds,
          alarmCount: 2,
          threadRunning: true,
        },
        now,
      );
      payload.alarm_count = 2;
      const nextAlarm = now + timeoutSeconds * 1000;
      deps.store.updateTask(task.task_key, {
        node_alarm_at: nextAlarm,
        payload: JSON.stringify(payload),
      });
      task.node_alarm_at = nextAlarm;
      task.payload = JSON.stringify(payload);
      return true;
    } else {
      // Остановка треда и перевод в stalled (предел времени превышен)
      if (threadId) {
        if (deps.stopThread) {
          await deps.stopThread(threadId).catch(() => {});
        } else if (deps.bbCli) {
          await deps.bbCli.run(["thread", "stop", threadId]).catch(() => {});
        }
      }
      deps.store.recordTaskEvent(
        "task.alarm_triggered",
        {
          task: task.task_key,
          taskKey: task.task_key,
          node: task.node,
          elapsedSeconds,
          alarmCount: alarmCount + 1,
          outcome: "stalled",
        },
        now,
      );

      const maxSec = (alarmCount >= 2 || isThreadRunning) ? timeoutSeconds * 3 : timeoutSeconds * 2;
      const failReason = `node-alarm-timeout: узел ${task.node} превысил предельное время ожидания (${maxSec}с)`;
      const failEvent = getFailEventForNode(task.node, failReason);
      if (failEvent) {
        const resolution = resolveTransition({
          route: task.route,
          node: task.node,
          status: "running",
          event: failEvent,
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) {
          throw new OrchestratorError(
            resolution.errorCode ?? "invalid-transition",
            resolution.errorMessage ?? resolution.reason,
          );
        }

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: task.node,
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates: {
            node_alarm_at: null,
            payload: JSON.stringify({
              ...payload,
              alarm_count: 0,
              consumed_delegations: consumed,
            }),
          },
        }, now);
        if (tr.ok) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          return true;
        }
      }
    }
  }

  if (
    latestDelegation &&
    (latestDelegation.status === "stalled" ||
      latestDelegation.status === "failed" ||
      latestDelegation.status === "quota" ||
      latestDelegation.status === "cancelled")
  ) {
    let failEvent: TransitionEvent | null = null;
    switch (task.node) {
      case "design":
        failEvent = { type: "design_failed", exhausted: true, reason: latestDelegation.status };
        break;
      case "spec":
        failEvent = { type: "spec_failed", exhausted: true, reason: latestDelegation.status };
        break;
      case "spec_review":
        failEvent = { type: "spec_review_failed", exhausted: true, reason: latestDelegation.status };
        break;
      case "code":
        failEvent = { type: "code_failed", exhausted: true, reason: latestDelegation.status };
        break;
      case "review":
        failEvent = { type: "review_failed", exhausted: true, reason: latestDelegation.status };
        break;
      case "design_check":
        failEvent = { type: "design_check_failed", exhausted: true, reason: latestDelegation.status };
        break;
      case "research":
        failEvent = { type: "research_failed", exhausted: true, reason: latestDelegation.status };
        break;
      default:
        failEvent = null;
        break;
    }
    if (!failEvent) return false;

    const resolution = resolveTransition({
      route: task.route,
      node: task.node,
      status: "running",
      event: failEvent,
      mode: task.confirmation_mode,
      counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
    });
    if (!resolution.allowed) return false;
    if (resolution.toNode === task.node && resolution.toStatus === task.status) {
      return false;
    }

    const consumed = Array.isArray(payload.consumed_delegations)
      ? [...(payload.consumed_delegations as number[])]
      : [];
    if (!consumed.includes(latestDelegation.id)) {
      consumed.push(latestDelegation.id);
    }

    const tr = deps.store.transitionTask({
      taskKey: task.task_key,
      expectedNode: task.node,
      expectedStatus: "running",
      toNode: resolution.toNode,
      toStatus: resolution.toStatus,
      actor: "run-queue",
      reason: resolution.reason,
      updates: {
        payload: JSON.stringify({
          ...payload,
          consumed_delegations: consumed,
        }),
      },
    });
    if (tr.ok) {
      const logged = deps.store.listTransitions(task.task_key).at(-1);
      if (logged) transitions.push(logged);
      return true;
    }
    return false;
  }

  switch (task.node) {
    case "design": {
      let contractText: string | null = null;
      if (latestDelegation?.status === "done") {
        contractText = await extractReportFromDelegation(
          task.task_key,
          latestDelegation,
          deps.bbCli,
        );
      }
      if (
        !latestDelegation &&
        !contractText &&
        typeof payload.acceptance_text === "string" &&
        payload.acceptance_text.trim()
      ) {
        contractText = payload.acceptance_text.trim();
      }

      if (contractText && (latestDelegation?.status === "done" || payload.design_done === true)) {
        const resolution = resolveTransition({
          route: task.route,
          node: "design",
          status: "running",
          event: { type: "design_delivered", acceptanceText: contractText },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;

        let accSha = task.acceptance_sha || null;
        if (task.branch) {
          if (!deps.cmd) {
            const reason = "git-failed: missing cmd runner for acceptance commit";
            const failTr = resolveTransition({
              route: task.route,
              node: "design",
              status: "running",
              event: { type: "git_failure", reason },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!failTr.allowed) {
              throw new OrchestratorError(
                failTr.errorCode ?? "invalid-transition",
                failTr.errorMessage ?? failTr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "design",
              expectedStatus: "running",
              toNode: failTr.toNode,
              toStatus: failTr.toStatus,
              actor: "run-queue",
              reason: failTr.reason,
            });
            return false;
          }
          try {
            accSha = await commitAcceptanceContract(
              deps.cmd,
              repoRoot,
              task.branch,
              task.task_key,
              contractText,
              acceptanceDir,
            );
          } catch (e: any) {
            const reason = `git-failed: ${e?.message ?? e}`;
            const failTr = resolveTransition({
              route: task.route,
              node: "design",
              status: "running",
              event: { type: "git_failure", reason },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!failTr.allowed) {
              throw new OrchestratorError(
                failTr.errorCode ?? "invalid-transition",
                failTr.errorMessage ?? failTr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "design",
              expectedStatus: "running",
              toNode: failTr.toNode,
              toStatus: failTr.toStatus,
              actor: "run-queue",
              reason: failTr.reason,
            });
            return false;
          }
        }

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        const archRoute =
          latestDelegation?.route ?? payload.design_architect_route ?? null;
        const archProvider =
          latestDelegation?.provider ??
          payload.design_architect_provider ??
          null;
        const archModel =
          (typeof archRoute === "string" && deps.policy?.routes[archRoute]?.model) ? deps.policy.routes[archRoute].model : payload.design_architect_model ?? null;

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "design",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates: {
            acceptance_sha: accSha,
            payload: JSON.stringify({
              ...payload,
              ...(resolution.action?.setPayload ?? {}),
              design_done: false,
              acceptance_text: contractText,
              design_architect_route: archRoute,
              design_architect_provider: archProvider,
              design_architect_model: archModel,
              consumed_delegations: consumed,
              nudge_count: 0,
              last_nudge_at: null,
            }),
          },
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok && tr.task) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.action?.dispatchNode) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      } else if (latestDelegation?.status === "done" && !contractText) {
        const lastNudge = typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
        const nudgeCount = typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
        const now = Date.now();

        if (nudgeCount > 0 && now - lastNudge < 60_000) {
          return false;
        }

        if (nudgeCount >= 3) {
          const reason = `design-no-report: exhausted ${nudgeCount} nudges without acceptance contract`;
          const tr = resolveTransition({
            route: task.route,
            node: "design",
            status: "running",
            event: {
              type: "design_question_or_no_report",
              exhausted: true,
              nudgeCount,
              reason,
            },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (!tr.allowed) {
            throw new OrchestratorError(
              tr.errorCode ?? "invalid-transition",
              tr.errorMessage ?? tr.reason,
            );
          }
          deps.store.transitionTask({
            taskKey: task.task_key,
            expectedNode: "design",
            expectedStatus: "running",
            toNode: tr.toNode,
            toStatus: tr.toStatus,
            actor: "run-queue",
            reason: tr.reason,
          });
          return false;
        }

        const resolution = resolveTransition({
          route: task.route,
          node: "design",
          status: "running",
          event: { type: "design_question_or_no_report" },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;
        if (latestDelegation?.thread_id && deps.bbCli) {
          await deps.bbCli
            .run([
              "thread",
              "tell",
              latestDelegation.thread_id,
              `Сдай архитектурное решение и текст договора приёмки для ${acceptanceDir}/${normKey}.md`,
            ])
            .catch(() => {});
        }
        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "design",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates: {
            payload: JSON.stringify({
              ...payload,
              nudge_count: nudgeCount + 1,
              last_nudge_at: now,
            }),
          },
        });
        if (tr.ok) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
        }
        return false;
      }
      return false;
    }

    case "spec": {
      if (latestDelegation?.status === "done" || payload.spec_done === true) {
        let specSha =
          latestDelegation?.result_sha ||
          (typeof payload.spec_sha === "string" ? payload.spec_sha : null) ||
          (!latestDelegation && payload.spec_done ? `sha-spec-${normKey.toLowerCase()}` : null);
        const preSpecAmendShaAtEntry =
          typeof payload.pre_spec_amend_sha === "string" ? payload.pre_spec_amend_sha : null;
        let amendRange: Awaited<ReturnType<typeof inspectSpecReviewRange>> | null = null;
        if (specSha && preSpecAmendShaAtEntry && deps.cmd && !specSha.startsWith("sha-")) {
          if (specSha === preSpecAmendShaAtEntry) {
            specSha = null;
          } else {
            amendRange = await inspectSpecReviewRange(deps.cmd, repoRoot, preSpecAmendShaAtEntry, specSha);
            if (
              amendRange.reason === "not-ancestor" ||
              amendRange.reason === "empty-diff" ||
              amendRange.reason === "no-spec-files"
            ) {
              // PLUG-432: no new docs-only amendment is "no report", never a
              // successful spec delivery and never a rule-15 code violation.
              specSha = null;
            }
          }
        }

        if (!specSha) {
          const lastNudge = typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
          const nudgeCount = typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
          const now = Date.now();

          if (nudgeCount > 0 && now - lastNudge < 60_000) {
            return false;
          }

          if (nudgeCount >= 3) {
            const reason = `spec-no-report: exhausted ${nudgeCount} nudges without commit`;
            const tr = resolveTransition({
              route: task.route,
              node: "spec",
              status: "running",
              event: {
                type: "spec_question_or_no_report",
                exhausted: true,
                nudgeCount,
                reason,
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!tr.allowed) {
              throw new OrchestratorError(
                tr.errorCode ?? "invalid-transition",
                tr.errorMessage ?? tr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "spec",
              expectedStatus: "running",
              toNode: tr.toNode,
              toStatus: tr.toStatus,
              actor: "run-queue",
              reason: tr.reason,
            });
            return false;
          }

          const resolution = resolveTransition({
            route: task.route,
            node: "spec",
            status: "running",
            event: { type: "spec_question_or_no_report" },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (!resolution.allowed) return false;
          if (latestDelegation?.thread_id && deps.bbCli) {
            await deps.bbCli
              .run([
                "thread",
                "tell",
                latestDelegation.thread_id,
                "Заверши сдачей коммита документации в docs/ в ветку задачи.",
              ])
              .catch(() => {});
          }
          const updates: Partial<TaskQueueRow> = {
            payload: JSON.stringify({
              ...payload,
              nudge_count: nudgeCount + 1,
              last_nudge_at: now,
            }),
          };
          if (resolution.counterUpdates) {
            Object.assign(updates, resolution.counterUpdates);
          }
          const tr = deps.store.transitionTask({
            taskKey: task.task_key,
            expectedNode: "spec",
            expectedStatus: "running",
            toNode: resolution.toNode,
            toStatus: resolution.toStatus,
            actor: "run-queue",
            reason: resolution.reason,
            updates,
          });
          if (tr.ok) {
            const logged = deps.store.listTransitions(task.task_key).at(-1);
            if (logged) transitions.push(logged);
          }
          return false;
        }

        let tampered = false;
        if (task.route === "feature" && task.acceptance_sha) {
          tampered = deps.checkAcceptanceTampered
            ? await deps.checkAcceptanceTampered(task, specSha)
            : await checkAcceptanceTampered(
                { cmd: deps.cmd, repoRoot, acceptanceDir },
                task,
                specSha,
              );
        }

        let filesOutsideDocs = false;
        let detectedSpecFiles: string[] = [];
        let detectedAdrFiles: string[] = [];
        const preSpecAmendSha = preSpecAmendShaAtEntry;
        if (deps.cmd && specSha && !specSha.startsWith("sha-") && preSpecAmendSha) {
          amendRange ??= await inspectSpecReviewRange(deps.cmd, repoRoot, preSpecAmendSha, specSha);
          if (amendRange.reason === "git-error") return false;
          if (!amendRange.ok) {
            filesOutsideDocs = amendRange.reason === "blocking-paths";
          } else {
            detectedSpecFiles = amendRange.specPaths.filter((f) => !/(^|\/)adr\//i.test(f) && !f.includes("/acceptance/"));
            detectedAdrFiles = amendRange.specPaths.filter((f) => /(^|\/)adr\//i.test(f));
          }
        } else if (deps.cmd && specSha && !specSha.startsWith("sha-")) {
          try {
            let branchRes = await deps.cmd.run(
              "git",
              ["diff", "--name-only", `${mergeBaseBranch}...${specSha}`],
              { cwd: repoRoot },
            );
            if (branchRes.exitCode !== 0) {
              branchRes = await deps.cmd.run(
                "git",
                ["diff", "--name-only", `${specSha}~1`, specSha],
                { cwd: repoRoot },
              );
            }
            if (branchRes.exitCode !== 0) {
              branchRes = await deps.cmd.run(
                "git",
                ["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", specSha],
                { cwd: repoRoot },
              );
            }
            if (branchRes.exitCode === 0) {
              const files = branchRes.stdout.split("\n").map((f) => f.trim()).filter(Boolean);
              filesOutsideDocs = files.some(
                (f) => !f.startsWith("docs/") && !f.endsWith(".md"),
              );
              detectedSpecFiles = files.filter(
                (f) => f.startsWith("docs/specs/") && f.endsWith(".md") && !f.includes("/acceptance/"),
              );
              if (detectedSpecFiles.length === 0) {
                detectedSpecFiles = files.filter(
                  (f) => f.startsWith("docs/") && f.endsWith(".md") && !f.startsWith("docs/adr/"),
                );
              }
              detectedAdrFiles = files.filter(
                (f) => f.startsWith("docs/adr/") && f.endsWith(".md"),
              );
            }
            if (detectedSpecFiles.length === 0 && detectedAdrFiles.length === 0) {
              const treeRes = await deps.cmd.run(
                "git",
                ["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", specSha],
                { cwd: repoRoot },
              );
              if (treeRes.exitCode === 0) {
                const files = treeRes.stdout.split("\n").map((f) => f.trim()).filter(Boolean);
                detectedSpecFiles = files.filter(
                  (f) => f.startsWith("docs/specs/") && f.endsWith(".md") && !f.includes("/acceptance/"),
                );
                if (detectedSpecFiles.length === 0) {
                  detectedSpecFiles = files.filter(
                    (f) => f.startsWith("docs/") && f.endsWith(".md") && !f.startsWith("docs/adr/"),
                  );
                }
                detectedAdrFiles = files.filter(
                  (f) => f.startsWith("docs/adr/") && f.endsWith(".md"),
                );
              }
            }
          } catch {}
        }

        let specRefCheck: SpecReferenceCheckResult = { valid: true };
        if (deps.verifySpecReferences) {
          specRefCheck = await deps.verifySpecReferences(task, specSha, mergeBaseBranch);
        } else if (deps.cmd && specSha && !specSha.startsWith("sha-")) {
          try {
            specRefCheck = await verifySpecReferences(
              { cmd: deps.cmd, repoRoot },
              task,
              specSha,
              mergeBaseBranch,
            );
          } catch (err: any) {
            specRefCheck = { valid: false, notRun: true, reason: err?.message };
          }
        }

        if (specRefCheck.notRun) {
          return false;
        }

        let resolution: TransitionResolution;
        if (!specRefCheck.valid) {
          resolution = resolveTransition({
            route: task.route,
            node: "spec",
            status: "running",
            event: {
              type: "spec_invalid_reference",
              invalidCodebaseReference: true,
              specSha,
              reason: specRefCheck.reason,
            },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
        } else {
          resolution = resolveTransition({
            route: task.route,
            node: "spec",
            status: "running",
            event: {
              type: "spec_delivered",
              specSha,
              acceptanceTampered: tampered,
              filesOutsideDocs,
              invalidCodebaseReference: false,
            },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
        }
        if (!resolution.allowed) return false;

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        const specRoute =
          latestDelegation?.route ?? payload.last_executor_route ?? null;
        const specProvider =
          latestDelegation?.provider ??
          payload.last_executor_provider ??
          null;
        const specModel =
          (typeof specRoute === "string" && deps.policy?.routes[specRoute]?.model)
            ? deps.policy.routes[specRoute].model
            : (latestDelegation as any)?.model ?? payload.last_executor_model ?? null;

        const unionDocPaths = (existing: unknown, detected: string[]): string[] => [
          ...new Set([
            ...splitDocPaths(typeof existing === "string" ? existing : null),
            ...detected,
          ]),
        ];
        const filterPathsExistingInCommit = async (
          paths: string[],
        ): Promise<{ ok: true; paths: string[] } | { ok: false }> => {
          if (!deps.cmd || !specSha || specSha.startsWith("sha-") || paths.length === 0) {
            return { ok: true, paths };
          }
          const kept: string[] = [];
          for (const docPath of paths) {
            const exists = await deps.cmd
              .run("git", ["rev-parse", "--verify", "--quiet", `${specSha}:${docPath}`], { cwd: repoRoot })
              .catch(() => null);
            if (!exists || exists.timedOut || (exists.exitCode !== 0 && exists.exitCode !== 1)) {
              return { ok: false };
            }
            if (exists.exitCode === 0) kept.push(docPath);
          }
          return { ok: true, paths: kept };
        };
        let mergedSpecFiles = preSpecAmendSha
          ? unionDocPaths(payload.spec_path, detectedSpecFiles)
          : detectedSpecFiles;
        let mergedAdrFiles = preSpecAmendSha
          ? unionDocPaths(payload.adr_path, detectedAdrFiles)
          : detectedAdrFiles;
        const shouldFilterExistingAmendPaths = Boolean(
          preSpecAmendSha && deps.cmd && specSha && !specSha.startsWith("sha-"),
        );
        if (shouldFilterExistingAmendPaths) {
          const filteredSpecs = await filterPathsExistingInCommit(mergedSpecFiles);
          if (!filteredSpecs.ok) return false;
          const filteredAdrs = await filterPathsExistingInCommit(mergedAdrFiles);
          if (!filteredAdrs.ok) return false;
          mergedSpecFiles = filteredSpecs.paths;
          mergedAdrFiles = filteredAdrs.paths;
        }
        const nextPayload: Record<string, unknown> = {
          ...payload,
          ...(resolution.action?.setPayload ?? {}),
          spec_sha: specSha,
          is_architectural: mergedAdrFiles.length > 0,
          last_executor_route: specRoute,
          last_executor_provider: specProvider,
          last_executor_model: specModel,
          spec_done: false,
          consumed_delegations: consumed,
          nudge_count: 0,
          last_nudge_at: null,
        };
        if (mergedSpecFiles.length > 0) {
          nextPayload.spec_path = mergedSpecFiles.join(", ");
        } else if (shouldFilterExistingAmendPaths) {
          delete nextPayload.spec_path;
        }
        if (mergedAdrFiles.length > 0) {
          nextPayload.adr_path = mergedAdrFiles.join(", ");
        } else if (shouldFilterExistingAmendPaths) {
          delete nextPayload.adr_path;
        }
        const updates: Partial<TaskQueueRow> = {
          spec_sha: specSha,
          payload: JSON.stringify(nextPayload),
        };
        if (resolution.counterUpdates) {
          Object.assign(updates, resolution.counterUpdates);
        }

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "spec",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok && tr.task) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.action?.dispatchNode) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      }
      return false;
    }

    case "spec_review": {
      let verdict: "OK" | "CHANGES" | null = null;
      let blockers = 0;
      if (typeof payload.spec_review_verdict === "string") {
        verdict = payload.spec_review_verdict === "CHANGES" ? "CHANGES" : "OK";
        blockers = Number(payload.spec_review_blockers) || 0;
      } else if (latestDelegation?.status === "done") {
        const parsed = await extractVerdictFromDelegation(
          task.task_key,
          latestDelegation,
          deps.bbCli,
        );
        if (parsed) {
          verdict = parsed.verdict;
          blockers = parsed.blockers;
        } else {
          const lastNudge = typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
          const nudgeCount = typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
          const now = Date.now();

          if (nudgeCount > 0 && now - lastNudge < 60_000) {
            return false;
          }

          if (nudgeCount >= 3) {
            const reason = `no-verdict: exhausted ${nudgeCount} spec_review nudges`;
            const tr = resolveTransition({
              route: task.route,
              node: "spec_review",
              status: "running",
              event: {
                type: "spec_review_question_or_no_verdict",
                exhausted: true,
                nudgeCount,
                reason,
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!tr.allowed) {
              throw new OrchestratorError(
                tr.errorCode ?? "invalid-transition",
                tr.errorMessage ?? tr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "spec_review",
              expectedStatus: "running",
              toNode: tr.toNode,
              toStatus: tr.toStatus,
              actor: "run-queue",
              reason: tr.reason,
            });
            return false;
          }

          const resolution = resolveTransition({
            route: task.route,
            node: "spec_review",
            status: "running",
            event: { type: "spec_review_question_or_no_verdict" },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (resolution.allowed) {
            if (latestDelegation?.thread_id && deps.bbCli) {
              await deps.bbCli
                .run([
                  "thread",
                  "tell",
                  latestDelegation.thread_id,
                  'Заверши вердиктом: закончи строкой JSON {"verdict":"OK"|"CHANGES","blockers":<n>}',
                ])
                .catch(() => {});
            }
            const tr = deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "spec_review",
              expectedStatus: "running",
              toNode: resolution.toNode,
              toStatus: resolution.toStatus,
              actor: "run-queue",
              reason: resolution.reason,
              updates: {
                payload: JSON.stringify({
                  ...payload,
                  nudge_count: nudgeCount + 1,
                  last_nudge_at: now,
                }),
              },
            });
            if (tr.ok) {
              const logged = deps.store.listTransitions(task.task_key).at(-1);
              if (logged) transitions.push(logged);
            }
          }
          return false;
        }
      }

      if (verdict) {
        const resolution = resolveTransition({
          route: task.route,
          node: "spec_review",
          status: "running",
          event: { type: "spec_review_verdict", verdict, blockers },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        let tddOutcome: TddVerificationOutcome | undefined;
        let tddNewTests: string[] | undefined;
        let tddCommands: string[] | undefined;
        let tddOutput: string | undefined;

        // §34.5 (ADR-0037): TDD Fail-First Verification for feature route.
        // PLUG-432: a post-code spec amendment does not rerun TDD unless the cycle passed through design.
        const skipSpecAmendTdd =
          verdict === "OK" &&
          typeof payload.pre_spec_amend_sha === "string" &&
          payload.spec_amend_design_pass !== true;
        if (verdict === "OK" && task.acceptance_sha && !skipSpecAmendTdd) {
          const tdd = deps.runTddCheck
            ? await deps.runTddCheck(task, task.acceptance_sha)
            : await runTddFailFirstVerification(
                { cmd: deps.cmd, repoRoot, acceptanceDir },
                task,
                task.acceptance_sha,
                DEFAULT_ALLOWED_RUNNERS,
                deps.policy?.checks,
              );
          if (tdd.notRun) {
            deps.log?.warn?.(
              `[orchestrator] tdd fail-first check not run for ${task.task_key}: ${tdd.output}`,
            );
            const failTr = resolveTransition({
              route: task.route,
              node: "spec_review",
              status: "running",
              event: {
                type: "spec_review_failed",
                exhausted: true,
                reason: `tdd-check-not-run: ${tdd.output}`,
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (failTr.allowed) {
              deps.store.transitionTask(
                {
                  taskKey: task.task_key,
                  expectedNode: "spec_review",
                  expectedStatus: "running",
                  toNode: failTr.toNode,
                  toStatus: failTr.toStatus,
                  actor: "machine:checks",
                  reason: failTr.reason,
                  now,
                },
                now,
              );
              return false;
            }
          }
          if (!tdd.failedAsExpected) {
            const vacuousTr = resolveTransition({
              route: task.route,
              node: "spec_review",
              status: "running",
              event: {
                type: "acceptance_vacuous",
                reason:
                  "acceptance-contract-vacuous: договор приёмки не содержит падающих тестов; требуется доработка архитектором на узле design",
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (vacuousTr.allowed) {
              const vacuousPayload = {
                ...payload,
                ...(vacuousTr.toNode === "design" && payload.pre_spec_amend_sha
                  ? { spec_amend_design_pass: true }
                  : {}),
              };
              const updates: Partial<TaskQueueRow> = {
                payload: JSON.stringify({
                  ...vacuousPayload,
                  vacuous_contract: true,
                  spec_review_verdict: null,
                  spec_review_blockers: null,
                  consumed_delegations: consumed,
                  nudge_count: 0,
                  last_nudge_at: null,
                }),
              };
              if (vacuousTr.counterUpdates) {
                Object.assign(updates, vacuousTr.counterUpdates);
              }
              const vtr = deps.store.transitionTask(
                {
                  taskKey: task.task_key,
                  expectedNode: "spec_review",
                  expectedStatus: "running",
                  toNode: vacuousTr.toNode,
                  toStatus: vacuousTr.toStatus,
                  actor: "machine:checks",
                  reason: vacuousTr.reason,
                  updates,
                  timeoutSeconds: getNodeTimeoutSeconds(
                    deps.policy,
                    vacuousTr.toNode,
                  ),
                },
                now,
              );
              if (vtr.ok && vtr.task) {
                const logged = deps.store.listTransitions(task.task_key).at(-1);
                if (logged) transitions.push(logged);
                if (vacuousTr.action?.dispatchNode) {
                  await dispatchTaskNode(
                    deps,
                    vtr.task,
                    vacuousTr.action.dispatchNode,
                    repoRoot,
                  );
                }
                return true;
              }
              return false;
            }
          }

          tddOutcome = tdd.outcome;
          tddNewTests = tdd.newTestFiles;
          tddCommands = tdd.commands;
          tddOutput = tdd.output;
        }

        const checksRun = ((payload.checks_run as Record<string, unknown>) || {});
        if (tddOutcome) {
          checksRun.tdd = {
            outcome: tddOutcome,
            new_tests: tddNewTests ?? [],
            commands: tddCommands ?? [],
            output: tddOutput,
          };
        }

        const buildSpecReviewUpdates = async (lifecycleTask: TaskQueueRow): Promise<{
          updates: Partial<TaskQueueRow>;
          transitionPayload: Record<string, unknown>;
        }> => {
          const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
            store: deps.store,
            task: lifecycleTask,
            payload,
            resolution,
            now,
            actor: "run-queue",
            verifiedCodeTip: await verifiedCodeTipForSpecTransition(
              { store: deps.store, cmd: deps.cmd, repoRoot, policy: deps.policy },
              lifecycleTask,
              payload,
              resolution,
            ),
          });
          const updates: Partial<TaskQueueRow> = {
            payload: JSON.stringify({
              ...transitionPayload,
              tdd_outcome: tddOutcome ?? payload.tdd_outcome,
              tdd_new_tests: tddNewTests ?? payload.tdd_new_tests,
              tdd_commands: tddCommands ?? payload.tdd_commands,
              tdd_output: tddOutput ?? payload.tdd_output,
              checks_run: Object.keys(checksRun).length > 0 ? checksRun : payload.checks_run,
              spec_review_verdict: null,
              spec_review_blockers: null,
              consumed_delegations: consumed,
              nudge_count: 0,
              last_nudge_at: null,
            }),
          };
          if (resolution.counterUpdates) {
            Object.assign(updates, resolution.counterUpdates);
          }
          applyRouteEscalationUpdate(updates, transitionPayload);
          return { updates, transitionPayload };
        };
        let { updates } = await buildSpecReviewUpdates(task);

        // §31.9 (PLUG-441, заход 7, заход 13): проверка гейта спеки выполняется до
        // CAS-перехода в code. В auto-режиме не создаём синтетический approvalId
        // до проверки гейта; передаём существующий контракт без сфабрикованного
        // approvalId. Принятие создаётся исключительно через findAcceptedSpecReview
        // по доказанному spec_review.
        let existingContract: SpecContract | null = null;
        if (
          resolution.toNode === "code" ||
          resolution.action?.dispatchNode === "code"
        ) {
          existingContract = resolveTaskSpecContract(task.task_key, deps.store, payload, { task });
        }

        if (resolution.toNode === "code" || resolution.action?.dispatchNode === "code") {
          const taskMode =
            deps.getWorkGraphMode?.(task.project_id) ??
            resolveWorkGraphMode(
              task.project_id,
              deps.workGraphMode,
              deps.workGraphProjects,
            );
          const gatePayload = JSON.parse(String(updates.payload ?? JSON.stringify(payload))) as Record<string, unknown>;
          try {
            await verifySpecGateForCodeDispatch(
              deps,
              { ...task, payload: JSON.stringify(gatePayload) },
              repoRoot,
              gatePayload,
              existingContract ?? undefined,
            );
          } catch (gateErr: any) {
            if (gateErr?.code === "spec-gate-violation") {
              await recordSpecGateRefusal({
                deps,
                task,
                taskMode,
                // CAS-переход не состоялся — его payload-updates не применяем;
                // сохраняем только диагностику поверх исходного payload.
                payload: { ...payload },
                error: gateErr,
                now,
              });
              return false;
            }
            throw gateErr;
          }
          // PLUG-432 (§31.9): in auto the gate itself may materialize the
          // amendment contract, so the lifecycle is recomputed against the
          // fresh row.  Rule 17 never aborts an open amendment: while no
          // contract proves the reviewed SHA the task stays in spec_review,
          // the revoked contract stays revoked and the cycle stays open.
          if (typeof payload.pre_spec_amend_sha === "string") {
            const freshTask = deps.store.getTask(task.task_key) ?? task;
            const rebuilt = await buildSpecReviewUpdates(freshTask);
            if (typeof rebuilt.transitionPayload.pre_spec_amend_sha === "string") {
              await recordSpecGateRefusal({
                deps,
                task,
                taskMode,
                payload: parsePayload(freshTask.payload),
                error: specAmendContractPendingError(task.task_key, payload, taskMode, task),
                now,
              });
              return false;
            }
            updates = rebuilt.updates;
          }
        }

        const transReason =
          tddOutcome === "skipped_new_test"
            ? `${resolution.reason} [tdd: skipped_new_test (${(tddNewTests ?? []).join(", ")})]`
            : skipSpecAmendTdd
              ? `${resolution.reason} [tdd: skipped_spec_amend]`
              : resolution.reason;

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "spec_review",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: transReason,
          updates: Object.keys(updates).length > 0 ? updates : undefined,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok && tr.task) {
          if (verdict === "CHANGES") {
            if (resolution.toNode === "spec" || resolution.toNode === "design") {
              deps.store.revokeSpecContractApproval(task.task_key, now);
            }
          }
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.action?.dispatchNode) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      }
      return false;
    }

    case "code": {
      if (latestDelegation?.status === "done" || payload.code_done === true) {
        const specAmendedSha =
          typeof payload.spec_amended_sha === "string" ? payload.spec_amended_sha : null;
        let resultSha =
          latestDelegation?.result_sha ||
          (typeof payload.result_sha === "string" ? payload.result_sha : null) ||
          specAmendedSha ||
          (!latestDelegation && payload.code_done ? `sha-code-${normKey.toLowerCase()}` : null);

        if (!resultSha) {
          const lastNudge = typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
          const nudgeCount = typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
          const now = Date.now();

          if (nudgeCount > 0 && now - lastNudge < 60_000) {
            return false;
          }

          if (nudgeCount >= 3) {
            const reason = `code-no-commits: exhausted ${nudgeCount} nudges without commits`;
            const tr = resolveTransition({
              route: task.route,
              node: "code",
              status: "running",
              event: {
                type: "code_question_or_no_report",
                exhausted: true,
                nudgeCount,
                reason,
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!tr.allowed) {
              throw new OrchestratorError(
                tr.errorCode ?? "invalid-transition",
                tr.errorMessage ?? tr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "code",
              expectedStatus: "running",
              toNode: tr.toNode,
              toStatus: tr.toStatus,
              actor: "run-queue",
              reason: tr.reason,
            });
            return false;
          }

          const resolution = resolveTransition({
            route: task.route,
            node: "code",
            status: "running",
            event: { type: "code_question_or_no_report" },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (!resolution.allowed) return false;
          if (latestDelegation?.thread_id && deps.bbCli) {
            await deps.bbCli
              .run([
                "thread",
                "tell",
                latestDelegation.thread_id,
                "Заверши сдачей артефакта с коммитом в ветку задачи.",
              ])
              .catch(() => {});
          }
          const tr = deps.store.transitionTask({
            taskKey: task.task_key,
            expectedNode: "code",
            expectedStatus: "running",
            toNode: resolution.toNode,
            toStatus: resolution.toStatus,
            actor: "run-queue",
            reason: resolution.reason,
            updates: {
              payload: JSON.stringify({
                ...payload,
                nudge_count: nudgeCount + 1,
                last_nudge_at: now,
              }),
            },
          });
          if (tr.ok) {
            const logged = deps.store.listTransitions(task.task_key).at(-1);
            if (logged) transitions.push(logged);
          }
          return false;
        }

        const commits =
          latestDelegation?.result_commits ??
          (typeof payload.result_commits === "number"
            ? payload.result_commits
            : 0);

        let specAmendedDelivery = false;
        let specAmendMismatch = false;
        if (
          specAmendedSha &&
          deps.cmd &&
          /^[0-9a-f]{40}$/i.test(specAmendedSha) &&
          /^[0-9a-f]{40}$/i.test(resultSha)
        ) {
          if (resultSha === specAmendedSha) {
            specAmendedDelivery = true;
          } else {
            try {
              const ancestor = await deps.cmd.run(
                "git",
                ["merge-base", "--is-ancestor", specAmendedSha, resultSha],
                { cwd: repoRoot },
              );
              if (ancestor.exitCode === 0) specAmendedDelivery = true;
              else specAmendMismatch = true;
            } catch {
              specAmendMismatch = true;
            }
          }
        }

        const tampered = deps.checkAcceptanceTampered
          ? await deps.checkAcceptanceTampered(task, resultSha)
          : await checkAcceptanceTampered(
              { cmd: deps.cmd, repoRoot, acceptanceDir },
              task,
              resultSha,
            );

        let routeLimitRes: RouteLimitsCheckResult = { violated: false };
        if (deps.checkRouteLimits) {
          routeLimitRes = await deps.checkRouteLimits(task, resultSha);
        } else if (
          deps.cmd &&
          resultSha &&
          !resultSha.startsWith("sha-") &&
          (task.route === "fix" || task.route === "simple")
        ) {
          try {
            routeLimitRes = await checkRouteLimits(
              { cmd: deps.cmd, repoRoot },
              task,
              resultSha,
              deps.policy?.routeLimits,
              acceptanceDir,
            );
          } catch {}
        }

        let resolution: TransitionResolution;
        if (routeLimitRes.violated) {
          resolution = resolveTransition({
            route: task.route,
            node: "code",
            status: "running",
            event: {
              type: "code_route_violation",
              routeViolation: true,
              resultSha,
              reason: routeLimitRes.reason,
            },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
        } else {
          resolution = resolveTransition({
            route: task.route,
            node: "code",
            status: "running",
            event: {
              type: "code_delivered",
              resultSha,
              commits: specAmendMismatch ? 0 : commits,
              noCode: Boolean(payload.no_code),
              acceptanceTampered: tampered,
              routeViolation: false,
              specAmended: specAmendedDelivery,
            },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
        }
        if (specAmendMismatch && resolution.ruleId === "rule-35-code-no-commits") {
          resolution.reason = `code-refused: result does not contain amended spec ${specAmendedSha}`;
        }
        if (!resolution.allowed) return false;

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        const execRoute =
          latestDelegation?.route ?? payload.last_executor_route ?? null;
        const execProvider =
          latestDelegation?.provider ??
          payload.last_executor_provider ??
          null;
        const execModel =
          (typeof execRoute === "string" && deps.policy?.routes[execRoute]?.model)
            ? deps.policy.routes[execRoute].model
            : (latestDelegation as any)?.model ?? payload.last_executor_model ?? null;

        const transitionPayload: Record<string, unknown> = {
          ...payload,
          ...(resolution.action?.setPayload ?? {}),
        };
        if (resolution.ruleId === "rule-33-code-delivered-ok") {
          delete transitionPayload.spec_amended_sha;
          delete transitionPayload.spec_amend_aborted_base_sha;
        }
        const updates: Partial<TaskQueueRow> = {
          result_sha: resultSha,
          payload: JSON.stringify({
            ...transitionPayload,
            last_executor_route: execRoute,
            last_executor_provider: execProvider,
            last_executor_model: execModel,
            code_done: false,
            result_commits: null,
            acceptance_tampered: false,
            consumed_delegations: consumed,
            nudge_count: 0,
            last_nudge_at: null,
          }),
        };
        if (
          resolution.ruleId === "rule-32-code-route-violation" ||
          resolution.action?.setPayload?.route_escalated === "feature"
        ) {
          updates.route = "feature";
          updates.code_attempts = 0;
          updates.check_attempts = 0;
          updates.code_review_rounds = 0;
          updates.design_check_rounds = 0;
        }
        if (resolution.counterUpdates) {
          Object.assign(updates, resolution.counterUpdates);
        }

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "code",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok && tr.task) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.action?.dispatchNode) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      }
      return false;
    }

    case "checks": {
      const checkResult = deps.runChecks
        ? await deps.runChecks(task)
        : await executeChecks(
            { cmd: deps.cmd, repoRoot, acceptanceDir },
            task,
            DEFAULT_ALLOWED_RUNNERS,
            deps.policy?.checks,
          );

      const resolution = resolveTransition({
        route: task.route,
        node: "checks",
        status: "running",
        event: {
          type: "checks_result",
          exitCode: checkResult.exitCode,
          notRun: checkResult.notRun,
          output: checkResult.output,
        },
        mode: task.confirmation_mode,
        counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
      });
      if (!resolution.allowed) return false;

      const existingChecksRun = ((payload.checks_run as Record<string, unknown>) || {});
      const checksRun = {
        ...existingChecksRun,
        ok: checkResult.ok,
        exitCode: checkResult.exitCode,
        output: checkResult.output,
        acceptance_verified: checkResult.acceptanceVerified,
        tdd: existingChecksRun.tdd ?? (payload.tdd_outcome ? {
          outcome: payload.tdd_outcome,
          new_tests: payload.tdd_new_tests,
          commands: payload.tdd_commands,
          output: payload.tdd_output,
        } : undefined),
      };

      const updates: Partial<TaskQueueRow> = {
        payload: JSON.stringify({
          ...payload,
          ...(resolution.action?.setPayload ?? {}),
          checks_run: checksRun,
          code_done: false,
          checks_fail: false,
        }),
      };
      if (resolution.counterUpdates) {
        Object.assign(updates, resolution.counterUpdates);
      }

      const tr = deps.store.transitionTask({
        taskKey: task.task_key,
        expectedNode: "checks",
        expectedStatus: "running",
        toNode: resolution.toNode,
        toStatus: resolution.toStatus,
        actor: "run-queue",
        reason: resolution.reason,
        updates,
        timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
      }, now);
      if (tr.ok && tr.task) {
        const logged = deps.store.listTransitions(task.task_key).at(-1);
        if (logged) transitions.push(logged);
        if (resolution.action?.dispatchNode) {
          await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
        }
        return true;
      }
      return false;
    }

    case "review": {
      let verdict: "OK" | "CHANGES" | null = null;
      let target: "code" | "spec" = "code";
      let blockers = 0;
      if (typeof payload.review_verdict === "string") {
        verdict = payload.review_verdict === "CHANGES" ? "CHANGES" : "OK";
        if (payload.review_target === "spec") target = "spec";
        blockers = Number(payload.review_blockers) || 0;
      } else if (latestDelegation?.status === "done") {
        const parsed = await extractVerdictFromDelegation(
          task.task_key,
          latestDelegation,
          deps.bbCli,
        );
        if (parsed) {
          verdict = parsed.verdict;
          blockers = parsed.blockers;
          if (parsed.target === "spec" || parsed.target === "code") target = parsed.target;
        } else {
          const lastNudge = typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
          const nudgeCount = typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
          const now = Date.now();

          if (nudgeCount > 0 && now - lastNudge < 60_000) {
            return false;
          }

          if (nudgeCount >= 3) {
            const reason = `no-verdict: exhausted ${nudgeCount} review nudges`;
            const tr = resolveTransition({
              route: task.route,
              node: "review",
              status: "running",
              event: {
                type: "review_question_or_no_verdict",
                exhausted: true,
                nudgeCount,
                reason,
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!tr.allowed) {
              throw new OrchestratorError(
                tr.errorCode ?? "invalid-transition",
                tr.errorMessage ?? tr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "review",
              expectedStatus: "running",
              toNode: tr.toNode,
              toStatus: tr.toStatus,
              actor: "run-queue",
              reason: tr.reason,
            });
            return false;
          }

          const resolution = resolveTransition({
            route: task.route,
            node: "review",
            status: "running",
            event: { type: "review_question_or_no_verdict" },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (resolution.allowed) {
            if (latestDelegation?.thread_id && deps.bbCli) {
              await deps.bbCli
                .run([
                  "thread",
                  "tell",
                  latestDelegation.thread_id,
                  'Заверши вердиктом: закончи строкой JSON {"verdict":"OK"|"CHANGES","blockers":<n>,"target":"code"|"spec"}',
                ])
                .catch(() => {});
            }
            const tr = deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "review",
              expectedStatus: "running",
              toNode: resolution.toNode,
              toStatus: resolution.toStatus,
              actor: "run-queue",
              reason: resolution.reason,
              updates: {
                payload: JSON.stringify({
                  ...payload,
                  nudge_count: nudgeCount + 1,
                  last_nudge_at: now,
                }),
              },
            });
            if (tr.ok) {
              const logged = deps.store.listTransitions(task.task_key).at(-1);
              if (logged) transitions.push(logged);
            }
          }
          return false;
        }
      }

      if (verdict) {
        const resolution = resolveTransition({
          route: task.route,
          node: "review",
          status: "running",
          event: { type: "review_verdict", verdict, blockers, target },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        let designCheckPacket: string | undefined;
        if (resolution.toNode === "design_check") {
          let acceptanceText = (payload.acceptance_text as string) ?? "";
          if (deps.cmd && repoRoot && task.acceptance_sha) {
            try {
              const showRes = await deps.cmd.run("git", [
                "-C",
                repoRoot,
                "show",
                `${task.acceptance_sha}:${acceptanceDir}/${normKey}.md`,
              ]);
              if (showRes.exitCode === 0 && showRes.stdout) {
                acceptanceText = showRes.stdout;
              }
            } catch {}
          }
          let netDiff = (payload.net_diff as string) ?? "";
          const rSha = task.result_sha || latestDelegation?.result_sha;
          if (deps.cmd && repoRoot && task.acceptance_sha && rSha) {
            try {
              const diffRes = await deps.cmd.run("git", [
                "-C",
                repoRoot,
                "diff",
                `${task.acceptance_sha}..${rSha}`,
              ]);
              if (diffRes.exitCode === 0) {
                netDiff = diffRes.stdout;
              }
            } catch {}
          }
          const checksRunJson =
            (typeof payload.checks_output === "string" ? payload.checks_output : null) ??
            (typeof payload.checks_result_json === "string" ? payload.checks_result_json : null) ??
            JSON.stringify({ ok: true, exitCode: 0 });

          designCheckPacket = formatDesignCheckPacket({
            taskKey: task.task_key,
            acceptanceText,
            netDiff,
            checksRunJson,
            reviewVerdict: verdict,
            reviewComments:
              (typeof payload.review_comments === "string" ? payload.review_comments : undefined) ??
              (latestDelegation ? `Auditor verdict: ${verdict}` : undefined),
          });
        }

        const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
          store: deps.store,
          task,
          payload,
          resolution,
          now,
          actor: "run-queue",
          verifiedCodeTip: await verifiedCodeTipForSpecTransition(
            { store: deps.store, cmd: deps.cmd, repoRoot, policy: deps.policy },
            task,
            payload,
            resolution,
          ),
        });
        const updates: Partial<TaskQueueRow> = {
          payload: JSON.stringify({
            ...transitionPayload,
            ...(designCheckPacket ? { design_check_packet: designCheckPacket } : {}),
            review_verdict: null,
            review_blockers: null,
            consumed_delegations: consumed,
            nudge_count: 0,
            last_nudge_at: null,
          }),
        };
        if (resolution.counterUpdates) {
          Object.assign(updates, resolution.counterUpdates);
        }
        applyRouteEscalationUpdate(updates, transitionPayload);

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "review",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates: Object.keys(updates).length > 0 ? updates : undefined,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok && tr.task) {
          if (resolution.toNode === "spec") {
            deps.store.revokeSpecContractApproval(task.task_key, now);
          }
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.action?.dispatchNode) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      }
      return false;
    }

    case "design_check": {
      let verdict: "OK" | "CHANGES" | null = null;
      let target: "code" | "design" | "spec" = "code";
      let blockers = 0;
      if (typeof payload.design_check_verdict === "string") {
        verdict =
          payload.design_check_verdict === "CHANGES" ? "CHANGES" : "OK";
        if (payload.design_check_target === "design" || payload.design_check_target === "spec") {
          target = payload.design_check_target;
        }
        blockers = Number(payload.design_check_blockers) || 0;
      } else if (latestDelegation?.status === "done") {
        const parsed = await extractVerdictFromDelegation(
          task.task_key,
          latestDelegation,
          deps.bbCli,
        );
        if (parsed) {
          verdict = parsed.verdict;
          blockers = parsed.blockers;
          if (parsed.target === "design" || parsed.target === "code" || parsed.target === "spec") {
            target = parsed.target;
          }
        } else {
          const lastNudge = typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
          const nudgeCount = typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
          const now = Date.now();

          if (nudgeCount > 0 && now - lastNudge < 60_000) {
            return false;
          }

          if (nudgeCount >= 3) {
            const reason = `no-verdict: exhausted ${nudgeCount} design_check nudges`;
            const tr = resolveTransition({
              route: task.route,
              node: "design_check",
              status: "running",
              event: {
                type: "design_check_question_or_no_verdict",
                exhausted: true,
                nudgeCount,
                reason,
              },
              mode: task.confirmation_mode,
              counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
            });
            if (!tr.allowed) {
              throw new OrchestratorError(
                tr.errorCode ?? "invalid-transition",
                tr.errorMessage ?? tr.reason,
              );
            }
            deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "design_check",
              expectedStatus: "running",
              toNode: tr.toNode,
              toStatus: tr.toStatus,
              actor: "run-queue",
              reason: tr.reason,
            });
            return false;
          }

          const resolution = resolveTransition({
            route: task.route,
            node: "design_check",
            status: "running",
            event: { type: "design_check_question_or_no_verdict" },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (resolution.allowed) {
            if (latestDelegation?.thread_id && deps.bbCli) {
              await deps.bbCli
                .run([
                  "thread",
                  "tell",
                  latestDelegation.thread_id,
                  'Заверши вердиктом: закончи строкой JSON {"verdict":"OK"|"CHANGES","blockers":<n>,"target":"code"|"design"|"spec"}',
                ])
                .catch(() => {});
            }
            const tr = deps.store.transitionTask({
              taskKey: task.task_key,
              expectedNode: "design_check",
              expectedStatus: "running",
              toNode: resolution.toNode,
              toStatus: resolution.toStatus,
              actor: "run-queue",
              reason: resolution.reason,
              updates: {
                payload: JSON.stringify({
                  ...payload,
                  nudge_count: nudgeCount + 1,
                  last_nudge_at: now,
                }),
              },
            });
            if (tr.ok) {
              const logged = deps.store.listTransitions(task.task_key).at(-1);
              if (logged) transitions.push(logged);
            }
          }
          return false;
        }
      }

      if (verdict) {
        const resolution = resolveTransition({
          route: task.route,
          node: "design_check",
          status: "running",
          event: { type: "design_check_verdict", verdict, blockers, target },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        const transitionPayload = transitionPayloadWithSpecAmendLifecycle({
          store: deps.store,
          task,
          payload,
          resolution,
          now,
          actor: "run-queue",
          verifiedCodeTip: await verifiedCodeTipForSpecTransition(
            { store: deps.store, cmd: deps.cmd, repoRoot, policy: deps.policy },
            task,
            payload,
            resolution,
          ),
        });
        const updates: Partial<TaskQueueRow> = {
          payload: JSON.stringify({
            ...transitionPayload,
            design_check_verdict: null,
            design_check_blockers: null,
            design_check_target: null,
            consumed_delegations: consumed,
            nudge_count: 0,
            last_nudge_at: null,
          }),
        };
        if (resolution.counterUpdates) {
          Object.assign(updates, resolution.counterUpdates);
        }
        applyRouteEscalationUpdate(updates, transitionPayload);

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "design_check",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates: Object.keys(updates).length > 0 ? updates : undefined,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok && tr.task) {
          if (verdict === "OK" && blockers === 0) {
            if (task.confirmation_mode === "auto") {
              const approvedContract = resolveTaskSpecContract(task.task_key, deps.store, payload, { task: tr.task });
              if (approvedContract) {
                const specSha =
                  tr.task?.spec_sha ||
                  task.spec_sha ||
                  approvedContract.specSha ||
                  ((payload as any)?.spec_sha ?? (payload as any)?.specSha) ||
                  task.acceptance_sha;
                if (specSha && specSha !== "base") {
                  const approvalId = `appr:${task.project_id ?? "proj"}:${normKey}:${specSha}:${now}`;
                  deps.store.saveSpecContract(
                    {
                      ...approvedContract,
                      taskKey: task.task_key,
                      projectId: task.project_id ?? undefined,
                      specSha,
                      approvalId,
                    },
                    now,
                  );
                }
              }
            }
          } else if (verdict === "CHANGES") {
            if (resolution.toNode === "spec" || resolution.toNode === "design") {
              deps.store.revokeSpecContractApproval(task.task_key, now);
            }
          }
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.action?.dispatchNode) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      }
      return false;
    }

    case "release": {
      let relStatus:
        | "published"
        | "pr_open"
        | "failed"
        | "waiting_release_note"
        | "stalled"
        | null = null;
      let pubSha: string | undefined;
      let relError: string | undefined;

      if (deps.runReleaseStep) {
        const res = await deps.runReleaseStep(task);
        relStatus = res.status;
        pubSha = res.publishedSha;
        relError = res.error;
      } else if (payload.release_status) {
        relStatus = payload.release_status as any;
        pubSha = payload.published_sha as string | undefined;
        relError = payload.release_error as string | undefined;
      } else {
        const releaseRow =
          deps.store.activeReleaseByTask(task.task_key) ??
          deps.store.latestReleaseByTask(task.task_key);
        if (releaseRow) {
          if (releaseRow.status === "published") {
            relStatus =
              releaseRow.target_action === "pr" ? "pr_open" : "published";
            pubSha = releaseRow.published_sha ?? undefined;
          } else if (releaseRow.status === "failed") {
            relStatus = "failed";
            relError = releaseRow.error ?? undefined;
          } else if (releaseRow.status === "rejected") {
            if (
              releaseRow.error?.includes("uncommitted-kb") ||
              releaseRow.error?.includes("unmerged-ui")
            ) {
              relStatus = "stalled";
              relError = releaseRow.error;
            } else {
              relStatus = "failed";
              relError = releaseRow.error ?? undefined;
            }
          }
        }
      }

      if (relStatus) {
        let event: TransitionEvent;
        if (relStatus === "published") {
          event = { type: "release_published", prMode: false };
        } else if (relStatus === "pr_open") {
          event = { type: "release_published", prMode: true };
        } else if (relStatus === "failed") {
          event = {
            type: "release_failed_checks_conflict_reject",
            reason: relError ?? "publish failed",
          };
        } else if (relStatus === "stalled") {
          if (relError?.includes("uncommitted-kb")) {
            event = { type: "release_refused_kb" };
          } else if (relError?.includes("unmerged-ui")) {
            event = { type: "release_refused_ui" };
          } else {
            event = { type: "release_failed_script", reason: relError };
          }
        } else {
          event = { type: "release_waiting_note" };
        }

        const resolution = resolveTransition({
          route: task.route,
          node: "release",
          status: "running",
          event,
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;

        const updates: Partial<TaskQueueRow> = {};
        if (resolution.counterUpdates) {
          Object.assign(updates, resolution.counterUpdates);
        }
        if (pubSha) {
          updates.result_sha = pubSha;
        }
        if (relStatus === "failed") {
          updates.payload = JSON.stringify({
            ...payload,
            code_done: false,
            release_status: null,
          });
        }

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "release",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates: Object.keys(updates).length > 0 ? updates : undefined,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          if (resolution.toStatus === "done" && deps.bbCli) {
            try {
              await deps.bbCli.run([
                "tasks",
                "update",
                task.task_key,
                "--status",
                "done",
              ]);
            } catch {}
          }
          if (resolution.action?.dispatchNode && tr.task) {
            await dispatchTaskNode(deps, tr.task, resolution.action.dispatchNode, repoRoot);
          }
          return true;
        }
      }
      return false;
    }

    case "research": {
      if (
        latestDelegation?.status === "done" ||
        payload.research_done === true ||
        (latestDelegation && latestDelegation.status !== "running")
      ) {
        const report =
          (latestDelegation
            ? await extractReportFromDelegation(
                task.task_key,
                latestDelegation,
                deps.bbCli,
              )
            : null) ||
          (typeof payload.research_report === "string"
            ? payload.research_report
            : null) ||
          (payload.research_done === true ? "done" : null) ||
          (latestDelegation?.status === "done" && !latestDelegation.thread_id
            ? "done"
            : null);

        if (!report) {
          const lastNudge =
            typeof payload.last_nudge_at === "number" ? payload.last_nudge_at : 0;
          const nudgeCount =
            typeof payload.nudge_count === "number" ? payload.nudge_count : 0;
          if (nudgeCount > 0 && nudgeCount < 3 && now - lastNudge < 60_000) {
            return false;
          }
          const exhausted = nudgeCount >= 3;
          const resolution = resolveTransition({
            route: task.route,
            node: "research",
            status: "running",
            event: {
              type: "research_question_or_no_report",
              nudgeCount,
              exhausted,
              reason: exhausted
                ? "research-no-report: exhausted nudges (3) -> stalled"
                : "question without report: stay in research, nudge",
            },
            mode: task.confirmation_mode,
            counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
          });
          if (!resolution.allowed) return false;

          if (latestDelegation?.thread_id && deps.bbCli && !exhausted) {
            await deps.bbCli
              .run([
                "thread",
                "tell",
                latestDelegation.thread_id,
                "Предоставь отчёт исследования или зафиксируй результаты в задаче.",
              ])
              .catch(() => {});
          }

          const tr = deps.store.transitionTask(
            {
              taskKey: task.task_key,
              expectedNode: "research",
              expectedStatus: "running",
              toNode: resolution.toNode,
              toStatus: resolution.toStatus,
              actor: "run-queue",
              reason: resolution.reason,
              updates: {
                payload: JSON.stringify({
                  ...payload,
                  nudge_count: nudgeCount + 1,
                  last_nudge_at: now,
                }),
              },
              timeoutSeconds: getNodeTimeoutSeconds(
                deps.policy,
                resolution.toNode,
              ),
            },
            now,
          );
          if (tr.ok) {
            const logged = deps.store.listTransitions(task.task_key).at(-1);
            if (logged) transitions.push(logged);
            return true;
          }
          return false;
        }

        const resolution = resolveTransition({
          route: task.route,
          node: "research",
          status: "running",
          event: { type: "research_delivered", report },
          mode: task.confirmation_mode,
          counters: extractCounters(task),
              maxRounds: resolveMaxReviewRounds(deps.policy),
              hasSpecPath: resolveHasSpecPath(deps.store, task),
        });
        if (!resolution.allowed) return false;

        const consumed = Array.isArray(payload.consumed_delegations)
          ? [...(payload.consumed_delegations as number[])]
          : [];
        if (latestDelegation && !consumed.includes(latestDelegation.id)) {
          consumed.push(latestDelegation.id);
        }

        const updates: Partial<TaskQueueRow> = {
          payload: JSON.stringify({
            ...payload,
            research_report: report,
            consumed_delegations: consumed,
          }),
        };

        const tr = deps.store.transitionTask({
          taskKey: task.task_key,
          expectedNode: "research",
          expectedStatus: "running",
          toNode: resolution.toNode,
          toStatus: resolution.toStatus,
          actor: "run-queue",
          reason: resolution.reason,
          updates,
          timeoutSeconds: getNodeTimeoutSeconds(deps.policy, resolution.toNode),
        }, now);
        if (tr.ok) {
          const logged = deps.store.listTransitions(task.task_key).at(-1);
          if (logged) transitions.push(logged);
          return true;
        }
      }
      return false;
    }

    case "owner_gate": {
      return false;
    }

    default:
      return false;
  }
}

/**
 * §49 (r34.73, PLUG-596) + §58 (r34.90, PLUG-601): authoritative task project
 * confirmation via `bb tasks show <key|ulid> --json`, the single settlement
 * every command gets its task project from, and the shared stored-project
 * lookup (skipping tracker project IDs on `unlinked`).
 */
import type { BbCli } from "./bb-cli.js";
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import type {
  DelegationRow,
  DelegationStore,
  MoveTaskProjectResult,
  TaskQueueRow,
} from "./store.js";

export const CONFIRM_MAX_ATTEMPTS = 3;
export const CONFIRM_ATTEMPT_TIMEOUT_MS = 10_000;
export const CONFIRM_RETRY_DELAY_MS = 1_000;
export const CONFIRM_TOTAL_BUDGET_MS = 20_000;
export const CONFIRM_MIN_REMAINING_MS = 2_000;

const TASK_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/;

/** §58.4: who asks for the project — recorded as `caller` in the journal. */
export type TaskProjectCaller =
  | "delegate"
  | "enqueue"
  | "merge"
  | "release"
  | "approve"
  | "reject"
  | "resume"
  | "recover-spec-amend"
  | "watchdog";
export type TaskProjectUnavailableReason = "timeout" | "cli" | "invalid-response";

export type ConfirmedTaskProject =
  | {
      status: "confirmed";
      taskKey: string;
      projectId: string;
      trackerProjectIds?: readonly string[];
      /** §58.4: the whole answer, so `release` reads the card once. */
      card?: Record<string, unknown>;
      attempts: number;
      elapsedMs: number;
    }
  | {
      status: "unlinked";
      taskKey: string;
      trackerProjectIds: readonly string[];
      card?: Record<string, unknown>;
      attempts: number;
      elapsedMs: number;
    };

export type TaskProjectUnavailableOutcome = {
  status: "unavailable";
  reason: TaskProjectUnavailableReason;
  attempts: number;
  elapsedMs: number;
};

export type TaskProjectNotFoundOutcome = {
  status: "not-found";
  taskKey: string;
  attempts: number;
  elapsedMs: number;
};

export type TaskProjectOutcome =
  | ConfirmedTaskProject
  | TaskProjectNotFoundOutcome
  | TaskProjectUnavailableOutcome;

export interface ConfirmTaskProjectOptions {
  store?: Pick<DelegationStore, "recordTaskEvent">;
  log?: { warn?: (msg: string) => void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** §58.6 п.5: the watchdog's repeated reads are single attempts. */
  maxAttempts?: number;
  attemptTimeoutMs?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isTaskNotFoundJson(parsed: Record<string, unknown> | null): boolean {
  if (!parsed) return false;
  const err = parsed.error;
  return isPlainObject(err) && err.code === "task_not_found";
}

function nonEmptyTrimmed(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

type SingleAttemptResult =
  | {
      status: "confirmed";
      taskKey: string;
      projectId: string;
      trackerProjectIds: string[];
      card: Record<string, unknown>;
    }
  | {
      status: "unlinked";
      taskKey: string;
      trackerProjectIds: string[];
      card: Record<string, unknown>;
    }
  | { status: "not-found" }
  | { status: "unavailable"; reason: TaskProjectUnavailableReason };

async function runConfirmAttempt(
  bbCli: BbCli,
  trimmedInput: string,
  timeoutMs: number,
  log?: { warn?: (msg: string) => void },
): Promise<SingleAttemptResult> {
  let res;
  try {
    res = await bbCli.run(["tasks", "show", trimmedInput, "--json"], {
      timeoutMs,
    });
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    log?.warn?.(`orchestrator: confirmTaskProject(${trimmedInput}) error: ${errMsg}`);
    return { status: "unavailable", reason: "cli" };
  }

  if (res.timedOut) {
    if (res.stderr?.trim()) {
      log?.warn?.(
        `orchestrator: confirmTaskProject(${trimmedInput}) timeout stderr: ${res.stderr.trim()}`,
      );
    }
    return { status: "unavailable", reason: "timeout" };
  }

  const parsed = tryParseJsonObject(res.stdout ?? "");
  if (isTaskNotFoundJson(parsed)) {
    return { status: "not-found" };
  }

  if (res.exitCode !== 0) {
    const stderr = res.stderr?.trim();
    if (stderr) {
      log?.warn?.(
        `orchestrator: confirmTaskProject(${trimmedInput}) exit ${res.exitCode} stderr: ${stderr}`,
      );
    }
    return { status: "unavailable", reason: "cli" };
  }

  if (!parsed || !isPlainObject(parsed.project)) {
    log?.warn?.(
      `orchestrator: confirmTaskProject(${trimmedInput}) invalid response (missing JSON or project object)`,
    );
    return { status: "unavailable", reason: "invalid-response" };
  }

  const taskObj = isPlainObject(parsed.task) ? parsed.task : null;
  const responseKey = nonEmptyTrimmed(taskObj?.key);
  let taskKey: string;
  if (responseKey) {
    taskKey = responseKey.toUpperCase();
  } else if (TASK_KEY_RE.test(trimmedInput)) {
    taskKey = trimmedInput.toUpperCase();
  } else {
    log?.warn?.(
      `orchestrator: confirmTaskProject(${trimmedInput}) invalid response (ULID/input without task.key)`,
    );
    return { status: "unavailable", reason: "invalid-response" };
  }

  const trackerIds: string[] = [];
  const taskPid = nonEmptyTrimmed(taskObj?.projectId);
  const projId = nonEmptyTrimmed(parsed.project.id);
  if (taskPid) trackerIds.push(taskPid);
  if (projId && !trackerIds.includes(projId)) trackerIds.push(projId);

  const linked = nonEmptyTrimmed(parsed.project.linkedBbProjectId);
  if (linked) {
    return {
      status: "confirmed",
      taskKey,
      projectId: linked,
      trackerProjectIds: trackerIds,
      card: parsed,
    };
  }

  return { status: "unlinked", taskKey, trackerProjectIds: trackerIds, card: parsed };
}

/**
 * §49.1: confirm a task's canonical key and linked BB project via
 * `bb tasks show <key|ulid> --json`.
 *
 * Retries only `unavailable` (up to 3 attempts, 10 s per attempt, 1 s pause,
 * 20 s total budget; no new attempt when < 2 s remain after pause).
 * Records `task-project.retried` when `confirmed`/`unlinked` succeeds after
 * retry. Does NOT write `task-project.unavailable` (callers record it when
 * they refuse or start waiting) and never changes the task's records.
 */
export async function confirmTaskProject(
  bbCli: BbCli,
  taskKeyOrId: string,
  opts?: ConfirmTaskProjectOptions,
): Promise<TaskProjectOutcome> {
  const now = opts?.now ?? Date.now;
  const sleep = opts?.sleep ?? defaultSleep;
  const trimmed = taskKeyOrId.trim();
  const start = now();

  let attempts = 0;
  let lastReason: TaskProjectUnavailableReason = "cli";
  const maxAttempts = opts?.maxAttempts ?? CONFIRM_MAX_ATTEMPTS;
  const attemptTimeoutMs = opts?.attemptTimeoutMs ?? CONFIRM_ATTEMPT_TIMEOUT_MS;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const elapsedBefore = Math.max(0, now() - start);
    const remaining = CONFIRM_TOTAL_BUDGET_MS - elapsedBefore;
    if (attempt > 1 && remaining < CONFIRM_MIN_REMAINING_MS) {
      break;
    }
    const timeoutMs = Math.min(attemptTimeoutMs, Math.max(1, remaining));
    attempts = attempt;

    const single = await runConfirmAttempt(bbCli, trimmed, timeoutMs, opts?.log);
    const elapsedMs = Math.max(0, now() - start);

    if (single.status === "confirmed") {
      if (attempts > 1) {
        opts?.store?.recordTaskEvent(
          "task-project.retried",
          { taskKey: single.taskKey, attempts, elapsedMs },
          now(),
        );
      }
      return {
        status: "confirmed",
        taskKey: single.taskKey,
        projectId: single.projectId,
        trackerProjectIds: single.trackerProjectIds,
        card: single.card,
        attempts,
        elapsedMs,
      };
    }

    if (single.status === "unlinked") {
      if (attempts > 1) {
        opts?.store?.recordTaskEvent(
          "task-project.retried",
          { taskKey: single.taskKey, attempts, elapsedMs },
          now(),
        );
      }
      return {
        status: "unlinked",
        taskKey: single.taskKey,
        trackerProjectIds: single.trackerProjectIds,
        card: single.card,
        attempts,
        elapsedMs,
      };
    }

    if (single.status === "not-found") {
      return {
        status: "not-found",
        taskKey: trimmed,
        attempts,
        elapsedMs,
      };
    }

    lastReason = single.reason;
    if (attempt >= maxAttempts) break;

    const remainingAfterAttempt = CONFIRM_TOTAL_BUDGET_MS - Math.max(0, now() - start);
    if (remainingAfterAttempt - CONFIRM_RETRY_DELAY_MS < CONFIRM_MIN_REMAINING_MS) {
      break;
    }
    await sleep(CONFIRM_RETRY_DELAY_MS);
    if (CONFIRM_TOTAL_BUDGET_MS - Math.max(0, now() - start) < CONFIRM_MIN_REMAINING_MS) {
      break;
    }
  }

  return {
    status: "unavailable",
    reason: lastReason,
    attempts,
    elapsedMs: Math.max(0, now() - start),
  };
}

export function formatElapsedSeconds(elapsedMs: number): string {
  const rounded = Math.round(Math.max(0, elapsedMs) / 100) / 10;
  return String(rounded);
}

/** §49.1 п.6: record one `task-project.unavailable` event — per refusal, or
 * per wait of the watchdog (§58.6 п.6). */
export function recordTaskProjectUnavailable(
  store: Pick<DelegationStore, "recordTaskEvent"> | undefined,
  fields: {
    taskKey: string;
    reason: TaskProjectUnavailableReason;
    attempts: number;
    elapsedMs: number;
    caller: TaskProjectCaller;
  },
  at: number = Date.now(),
): void {
  store?.recordTaskEvent(
    "task-project.unavailable",
    {
      taskKey: fields.taskKey,
      reason: fields.reason,
      attempts: fields.attempts,
      elapsedMs: fields.elapsedMs,
      caller: fields.caller,
    },
    at,
  );
}

/** §49.1 п.4: structured `task-project-unavailable` refusal of a command. */
export function taskProjectUnavailableError(
  taskKey: string,
  outcome: Pick<TaskProjectUnavailableOutcome, "reason" | "attempts" | "elapsedMs">,
  t: T = T_RU,
): OrchestratorError {
  return new OrchestratorError(
    "task-project-unavailable",
    t("tp.unavailableCommand", {
      task: taskKey,
      attempts: outcome.attempts,
      seconds: formatElapsedSeconds(outcome.elapsedMs),
    }),
    t("tp.unavailableCommandHint"),
    {
      reason: outcome.reason,
      attempts: outcome.attempts,
      elapsedMs: outcome.elapsedMs,
    },
  );
}

/** §49.1 п.1 & §49.3 п.2ж: structured `task-not-found` refusal. */
export function taskNotFoundError(
  taskKey: string,
  caller: TaskProjectCaller,
  t: T = T_RU,
): OrchestratorError {
  if (caller === "watchdog") {
    return new OrchestratorError(
      "task-not-found",
      t("tp.notFoundWatchdog", { task: taskKey }),
      t("tp.notFoundWatchdogHint"),
    );
  }
  return new OrchestratorError(
    "task-not-found",
    t("del.taskNotFound", { input: taskKey, error: "task_not_found" }),
  );
}

/** Single-line coordinator notification for watchdog `task-not-found`. */
export function formatWatchdogTaskProjectLine(error: OrchestratorError): string {
  const base = `${error.code}: ${error.message}`;
  return error.hint ? `${base} — ${error.hint}` : base;
}

/**
 * Confirm a task's project for a command that always reads the card, or throw
 * `task-project-unavailable` (recording `task-project.unavailable`) or
 * `task-not-found` (recording no `task-project.*` event).
 */
export async function confirmTaskProjectOrThrow(
  bbCli: BbCli,
  taskKeyOrId: string,
  opts: ConfirmTaskProjectOptions & {
    caller: TaskProjectCaller;
    t?: T;
  },
): Promise<ConfirmedTaskProject> {
  const t = opts.t ?? T_RU;
  const now = opts.now ?? Date.now;
  const outcome = await confirmTaskProject(bbCli, taskKeyOrId, opts);
  if (outcome.status === "unavailable") {
    recordTaskProjectUnavailable(
      opts.store,
      {
        taskKey: taskKeyOrId,
        reason: outcome.reason,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        caller: opts.caller,
      },
      now(),
    );
    throw taskProjectUnavailableError(taskKeyOrId, outcome, t);
  }
  if (outcome.status === "not-found") {
    throw taskNotFoundError(taskKeyOrId, opts.caller, t);
  }
  return outcome;
}

/**
 * Read a task_queue row's BB project (`project_id`, then `payload.project_id`),
 * skipping any IDs listed in `skipIds` (e.g. tracker project IDs on `unlinked`,
 * §49.1 п.1).
 */
export function taskQueueProjectId(
  task: Pick<TaskQueueRow, "project_id" | "payload"> | null | undefined,
  skipIds?: readonly string[],
): string | null {
  if (!task) return null;
  const skip = skipIds && skipIds.length > 0 ? new Set(skipIds) : null;
  const accept = (v: unknown): string | null => {
    const trimmed = nonEmptyTrimmed(v);
    if (!trimmed || skip?.has(trimmed)) return null;
    return trimmed;
  };
  const direct = accept(task.project_id);
  if (direct) return direct;
  if (task.payload) {
    const parsed = tryParseJsonObject(task.payload);
    if (parsed) {
      const fromPayload = accept(parsed.project_id);
      if (fromPayload) return fromPayload;
    }
  }
  return null;
}

/**
 * Shared helper for resolving a task's project from previous stored rows
 * (§49.2 п.4 for `delegate`, §49.3 п.2з for watchdog reissue):
 *   1. `task_queue.project_id`, then `task_queue.payload.project_id`
 *   2. (when `includeDelegations`) active delegation → delegation history
 *   3. (when `fallbackRow`) completed row's `project_id`
 * Values in `skipIds` (tracker project IDs from an `unlinked` response) are
 * treated as empty everywhere (§49.1 п.1).
 */
export function storedTaskProjectId(
  store: Partial<Pick<DelegationStore, "getTask" | "activeByTaskKey" | "delegationsByTask">>,
  taskKey: string,
  opts?: {
    skipIds?: readonly string[];
    fallbackRow?: Pick<DelegationRow, "project_id"> | null;
    includeDelegations?: boolean;
  },
): string | null {
  const skipIds = opts?.skipIds;
  const skip = skipIds && skipIds.length > 0 ? new Set(skipIds) : null;
  const accept = (v: string | null | undefined): string | null => {
    const trimmed = nonEmptyTrimmed(v);
    if (!trimmed || skip?.has(trimmed)) return null;
    return trimmed;
  };

  const fromQueue = taskQueueProjectId(store.getTask?.(taskKey), skipIds);
  if (fromQueue) return fromQueue;

  if (opts?.includeDelegations) {
    const fromActive = accept(store.activeByTaskKey?.(taskKey)?.project_id);
    if (fromActive) return fromActive;
    const rows = store.delegationsByTask?.(taskKey) ?? [];
    for (const r of rows) {
      const pid = accept(r.project_id);
      if (pid) return pid;
    }
  }

  if (opts?.fallbackRow) {
    const fromRow = accept(opts.fallbackRow.project_id);
    if (fromRow) return fromRow;
  }

  return null;
}

export interface WorkingTaskProjectOptions {
  /** §41.6 п.2: explicit repo projectId (merge autofix only). */
  explicitProjectId?: string | null;
  /** Pre-read queue row (avoids a second `store.getTask` when already loaded). */
  taskRow?: TaskQueueRow | null;
  /**
   * §49.1 п.1: ONLY `enqueue` skips `trackerProjectIds` on `confirmed` when
   * picking workGraph mode, policy, and worktree copy.
   */
  skipTrackerIdsOnConfirmed?: boolean;
  /** Fallback sources for `unlinked` / `unavailable` when queue row has no project. */
  includeDelegations?: boolean;
  fallbackRow?: Pick<DelegationRow, "project_id"> | null;
  callerProjectId?: string | null;
}

export interface WorkingTaskProjectResult {
  projectId: string | null;
  taskRow: TaskQueueRow | null;
  source: "explicit" | "queue" | "tracker" | "fallback" | "none";
  /** True when `outcome` is `confirmed` and resolved `projectId` differs from `outcome.projectId`. */
  mismatched: boolean;
}

/**
 * §49.3 п.1а (r34.77): single comparison function for project mismatch.
 * True when a delegation/working project is non-empty and differs from the
 * confirmed tracker project. Empty row project is NOT a mismatch.
 */
export function isTaskProjectMismatch(
  rowProjectId: string | null | undefined,
  confirmedProjectId: string | null | undefined,
): boolean {
  const rowPid = nonEmptyTrimmed(rowProjectId);
  const trackerPid = nonEmptyTrimmed(confirmedProjectId);
  return Boolean(rowPid && trackerPid && rowPid !== trackerPid);
}

/**
 * §49.2 п.7 (r34.76–r34.77): single working-project rule for delegate,
 * reissue, graph gate, enqueue, and shadow observer. Reads `task_queue` at
 * most once:
 *   1. explicit `projectId` (merge autofix only)
 *   2. `task_queue` row (`project_id`, then `payload.project_id`, any status)
 *   3. confirmed tracker `projectId` (or command-specific fallback on `unlinked`/`unavailable`)
 */
export function workingTaskProject(
  store: Partial<Pick<DelegationStore, "getTask" | "activeByTaskKey" | "delegationsByTask">>,
  taskKey: string,
  outcome: ConfirmedTaskProject | TaskProjectUnavailableOutcome,
  opts?: WorkingTaskProjectOptions,
): WorkingTaskProjectResult {
  const taskRow =
    opts?.taskRow !== undefined ? opts.taskRow : (store.getTask?.(taskKey) ?? null);
  const confirmedPid = outcome.status === "confirmed" ? outcome.projectId : null;

  const explicit = nonEmptyTrimmed(opts?.explicitProjectId);
  if (explicit) {
    return {
      projectId: explicit,
      taskRow,
      source: "explicit",
      mismatched: isTaskProjectMismatch(explicit, confirmedPid),
    };
  }

  const queueSkipIds =
    outcome.status === "unlinked"
      ? outcome.trackerProjectIds
      : outcome.status === "confirmed" && opts?.skipTrackerIdsOnConfirmed
        ? outcome.trackerProjectIds
        : undefined;
  const fromQueue = taskQueueProjectId(taskRow, queueSkipIds);
  if (fromQueue) {
    return {
      projectId: fromQueue,
      taskRow,
      source: "queue",
      mismatched: isTaskProjectMismatch(fromQueue, confirmedPid),
    };
  }

  if (outcome.status === "confirmed") {
    return {
      projectId: outcome.projectId,
      taskRow,
      source: "tracker",
      mismatched: false,
    };
  }

  const fallbackSkip =
    outcome.status === "unlinked" && outcome.trackerProjectIds.length > 0
      ? new Set(outcome.trackerProjectIds)
      : null;
  const acceptFallback = (v: string | null | undefined): string | null => {
    const trimmed = nonEmptyTrimmed(v);
    if (!trimmed || fallbackSkip?.has(trimmed)) return null;
    return trimmed;
  };

  if (opts?.includeDelegations) {
    const fromActive = acceptFallback(store.activeByTaskKey?.(taskKey)?.project_id);
    if (fromActive) {
      return { projectId: fromActive, taskRow, source: "fallback", mismatched: false };
    }
    const rows = store.delegationsByTask?.(taskKey) ?? [];
    for (const r of rows) {
      const pid = acceptFallback(r.project_id);
      if (pid) {
        return { projectId: pid, taskRow, source: "fallback", mismatched: false };
      }
    }
  }

  if (opts?.fallbackRow) {
    const fromRow = acceptFallback(opts.fallbackRow.project_id);
    if (fromRow) {
      return { projectId: fromRow, taskRow, source: "fallback", mismatched: false };
    }
  }

  const fromCaller = nonEmptyTrimmed(opts?.callerProjectId);
  if (fromCaller) {
    return { projectId: fromCaller, taskRow, source: "fallback", mismatched: false };
  }

  return { projectId: null, taskRow, source: "none", mismatched: false };
}

/** §49.2 п.7 + §49.3 п.1а: single warning per operation when working project != tracker project. */
export function formatProjectMismatchWarning(
  taskKey: string,
  workingProjectId: string,
  trackerProjectId: string,
): string {
  return `orchestrator: task ${taskKey} project mismatch: working ${workingProjectId}, tracker ${trackerProjectId}; using working project ${workingProjectId}; public routes closed`;
}

/** §58.4: the recorded project, for commands that never ask the tracker. */
export function recordedTaskProjectId(
  store: Parameters<typeof storedTaskProjectId>[0],
  taskKey: string,
): string | null {
  return storedTaskProjectId(store, taskKey, { includeDelegations: true });
}

export interface SettleTaskProjectDeps {
  store: Pick<
    DelegationStore,
    | "getTask"
    | "activeByTaskKey"
    | "delegationsByTask"
    | "moveTaskProject"
    | "setTaskProjectSource"
    | "recordTaskEvent"
  >;
  bbCli: BbCli;
  /** §58.3 п.8: one line to the task's coordinator after a move. */
  notifyCoordinator?: (threadId: string, text: string) => Promise<void>;
  log?: { warn?: (msg: string) => void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  t?: T;
}

/** §58.2: what a command learns about its task's project. */
export interface SettledTaskProject {
  taskKey: string;
  /** The caller's project never stands in; null — no project anywhere. */
  projectId: string | null;
  /** Null — the row's source is `tracker` and the tracker was not asked. */
  outcome: TaskProjectOutcome | null;
  moved: boolean;
  /** The records disagree with the tracker, but live work holds the move. */
  postponed: boolean;
}

/**
 * §58.2 (r34.90, PLUG-601): the only way a command gets the project of an
 * existing task. A row confirmed by the tracker answers without a request;
 * otherwise the tracker is asked (or the outcome the command already has is
 * used), and records that disagree move to the tracker's project (§58.3).
 */
export async function settleTaskProject(
  deps: SettleTaskProjectDeps,
  input: { taskKey: string; caller: TaskProjectCaller; outcome?: TaskProjectOutcome },
): Promise<SettledTaskProject> {
  const { store } = deps;
  if (!input.outcome) {
    const row = store.getTask(input.taskKey);
    const projectId = taskQueueProjectId(row);
    if (row?.project_source === "tracker" && projectId) {
      return { taskKey: row.task_key, projectId, outcome: null, moved: false, postponed: false };
    }
  }
  const outcome = input.outcome ?? (await confirmTaskProject(deps.bbCli, input.taskKey, deps));
  return applyTaskProjectOutcome(deps, { ...input, outcome });
}

/** §58.2 п.3: what the records become for an answer already at hand. */
export async function applyTaskProjectOutcome(
  deps: Omit<SettleTaskProjectDeps, "bbCli">,
  input: { taskKey: string; caller: TaskProjectCaller; outcome: TaskProjectOutcome },
): Promise<SettledTaskProject> {
  const { store } = deps;
  const { outcome } = input;
  if (outcome.status === "confirmed") {
    const { taskKey, projectId } = outcome;
    const move = store.moveTaskProject(
      {
        taskKey,
        projectId,
        trackerProjectIds: outcome.trackerProjectIds,
        caller: input.caller,
      },
      (deps.now ?? Date.now)(),
    );
    if (move.status === "moved") await reportProjectMove(deps, move);
    const recorded = move.status === "postponed" ? taskQueueProjectId(store.getTask(taskKey)) : null;
    if (recorded) {
      deps.log?.warn?.(formatProjectMismatchWarning(taskKey, recorded, projectId));
    }
    return {
      taskKey,
      projectId: recorded ?? projectId,
      outcome,
      moved: move.status === "moved",
      postponed: recorded !== null,
    };
  }
  const taskKey = outcome.status === "unlinked" ? outcome.taskKey : input.taskKey.trim().toUpperCase();
  if (outcome.status === "unlinked") store.setTaskProjectSource(taskKey, "unknown");
  return {
    taskKey,
    projectId: storedTaskProjectId(store, taskKey, {
      skipIds: outcome.status === "unlinked" ? outcome.trackerProjectIds : undefined,
      includeDelegations: true,
    }),
    outcome,
    moved: false,
    postponed: false,
  };
}

/** §58.4: `settleTaskProject` for commands that refuse on tracker silence. */
export async function settleTaskProjectOrThrow(
  deps: SettleTaskProjectDeps,
  input: Parameters<typeof settleTaskProject>[1],
): Promise<SettledTaskProject> {
  const settled = await settleTaskProject(deps, input);
  const { outcome } = settled;
  if (outcome?.status === "unavailable") {
    recordTaskProjectUnavailable(
      deps.store,
      {
        taskKey: input.taskKey,
        reason: outcome.reason,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        caller: input.caller,
      },
      (deps.now ?? Date.now)(),
    );
    throw taskProjectUnavailableError(input.taskKey, outcome, deps.t);
  }
  return settled;
}

/** §58.3 п.8: the move is already committed — a failed notice is only logged. */
async function reportProjectMove(
  deps: Omit<SettleTaskProjectDeps, "bbCli">,
  move: MoveTaskProjectResult,
): Promise<void> {
  const t = deps.t ?? T_RU;
  const text =
    t("tp.moved", {
      task: move.taskKey,
      from: move.from.join(", "),
      to: move.to,
      n: move.delegations,
      contract: t(move.contract ? "tp.yes" : "tp.no"),
    }) + (move.contract ? `; ${t("tp.movedContract")}` : "");
  if (!move.coordinatorThreadId || !deps.notifyCoordinator) {
    deps.log?.warn?.(`orchestrator: ${text}`);
    return;
  }
  try {
    await deps.notifyCoordinator(move.coordinatorThreadId, text);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    deps.log?.warn?.(`orchestrator: notify ${move.coordinatorThreadId}: ${why}; ${text}`);
  }
}

/**
 * The watchdog (spec §5) and the reconcile pass (§7). Event-driven: BB
 * lifecycle events (`thread.idle`, `thread.failed`, `turn.failed`,
 * `interaction.pending`, archive/delete) plus the executor's event stream
 * (`threads.events.list` after `last_seq`, kicked by
 * `experimental_thread.events`); a periodic `checkTimers` covers the
 * first-response window (§5.1) and `maxRunSeconds` (§5.3 timeout); a 60 s
 * `reconcile` re-checks everything and finishes half-done setup steps, so
 * a plugin restart loses nothing.
 *
 * Statuses transition status-first, then `threads.stop` (§5.3) — an own
 * stop must never read as an external interrupt. All entry points run
 * through the shared `enqueue` chain with `delegate`, so the watchdog,
 * `delegate` and `cancel` cannot interleave.
 */
import { delegationAdmissionContext, launchZeroLeakInputs, publicPacketDeps, readPresetSnapshotForAdmission, assertVerifiedPresetForRoute } from "./delegate.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import {
  LeaseFailoverQuarantine,
  cleanupRemoteDelegationOrEnqueue,
  fenceRemoteDelegationBestEffort,
  formatDelegationLeaseId,
  pullRemoteDelegationIntoQuarantine,
  reportRemoteDelegationToTracker,
  runGitAsync as runRemoteGitAsync,
  startDelegationCheckpointLoop,
  startDelegationLeaseLoop,
  type DelegationCheckpointHandle,
  type DelegationLeaseHandle,
  type DelegationLeaseLossInfo,
  type LeaseQuarantineReadyReason,
} from "./remote-delegate.js";
import {
  SERVER_LEASE_EXPIRE_MS,
  SHA40_RE,
  WORKER_LEASE_KILL_MS,
  sha256Hex,
} from "./worker-pool-contract.js";
import type { WorkerPoolHealth } from "./worker-pool.js";
import {
  delegationEffectiveProjectId,
  policyLoadRefusalError,
  type ProjectPolicyLoad,
} from "./project-config.js";
import { DeliveryHeldError } from "./coordinator-hold.js";
import {
  OrchestratorError,
  isThreadDeletedError,
  isThreadGoneError,
} from "./errors.js";
import {
  checkRoundBase,
  continueBaseRef,
  resolveContinueBase,
  specRoundOwnCode,
  type GitResult,
  type GitResultRunner,
  type RoundBaseCheck,
} from "./round-base.js";
import { createDlpEngine, extractSecretCandidates } from "./zero-leak-dlp.js";
import { readReleaseAuditInput } from "./release-audit-input.js";
import {
  attachPublicReview,
  isStaticReviewProvider,
  publicAdmission,
  publicReviewRouteUnavailable,
} from "./public-admission.js";
import {
  attachPublicShas,
  finishPublicRound,
  formatPublicEgressLog,
  isPublicEgressDenied,
  parsePiGatewayModel,
  withPublicEgressDenied,
  withPublicSha,
} from "./public-egress.js";
import { parseJsonStringArray } from "./role-packs.js";
import { cleanupActivePublicRound, type PublicEgressRuntime } from "./egress-guard.js";
import { guardedGateInputs, isGuardedRound, lazyRowVerdict } from "./public-packet.js";
import { collectTaskDiffs } from "./zero-leak-touch.js";
import {
  attachContinueBase,
  effectiveRouteTrust,
  isZeroLeakRefusal,
  zeroLeakGate,
  type PresetSnapshot,
} from "./zero-leak-gate.js";
import {
  CONFIRM_ATTEMPT_TIMEOUT_MS,
  CONFIRM_MIN_REMAINING_MS,
  confirmTaskProject,
  formatWatchdogTaskProjectLine,
  recordTaskProjectUnavailable,
  settleTaskProject,
  taskNotFoundError,
  type ConfirmedTaskProject,
  type TaskProjectOutcome,
} from "./task-project.js";
import {
  atomicThreadSpawnMetadataSupported,
  type ServerCapabilitiesProbe,
} from "./server-capabilities.js";
import { DEVIN_PRESET_CONTRACT } from "./devin-preset.js";
import {
  BUILTIN_UNAVAILABLE_PATTERNS,
  canonicalQuotaGroup,
  canonicalRouteName,
  coordinatorFailoverChain,
  coordinatorFailoverTrusted,
  isProviderRefusalAnswer,
  findRoute,
  resolvePolicyRoute,
  levelRole,
  resolveMaxReviewRounds,
  isSpecLevel,
  quotaGroupOf,
  quotaGroupsForOneOff,
  routeNameChain,
  type CoordinatorFailoverCandidate,
  type Policy,
  type PolicyLoad,
  type PolicyRoute,
} from "./policy.js";
import {
  RESPONSE_EVENT_TYPES,
  firstResponseWindowSeconds,
} from "./first-response.js";
import {
  eventCategory,
  eventHttpStatus,
  isThreadCommandFailed,
  rejectedStart,
  rejectedStartVerdict,
} from "./turn-tail.js";
import type { CmdRunner } from "./cmd.js";
import {
  STEP_GUARD_META,
  TASK_PROJECT_WAIT_STEP,
  type CoordinatorWorktreeStore,
  type DelegationRow,
  type DelegationStore,
} from "./store.js";
import {
  handoffHistory,
  presetModelMap,
  runChecked,
  runJson,
  type BbCli,
} from "./bb-cli.js";
import {
  expectedParentNotify,
  RELEASE_AUDIT_LEVEL,
  type DispatchStepsResult,
  type SetupError,
} from "./delegate.js";
import {
  deliverReleaseNotice,
  parseAuditVerdict,
  settingsProjectId,
  validRoleVerdictInComments,
  validRoleVerdictInText,
  verdictDetailsInBody,
  type AuditVerdict,
} from "./release.js";
import {
  resolveProject,
  type ReleaseConfigLoad,
  type ResolvedProject,
} from "./release-config.js";
import {
  projectRepoPath,
  type BbProjectListItem,
} from "./delegate-base.js";
import {
  budgetGit,
  fetchTargetBranch,
  shaObjectExists,
  upstreamContains,
  upstreamMergedSha,
  type UpstreamGit,
} from "./upstream.js";
import { DEFAULT_HANDOFF_PATH, delegationRoleBinding } from "./roles.js";
import {
  checkRolePackPin,
  rolePackPinOf,
  rolePackViolationSummary,
  verifyRolePackPathsRange,
  type RolePackGateDeps,
  type RolePackViolation,
} from "./role-pack-gate.js";
import { isPluginUiFile, pluginNameForPaths } from "./staged.js";
import { T_RU, type T } from "./i18n/index.js";
import {
  isSpecBeforeCodeEnforced,
  isSpecGateExempt,
  materializeSpecReviewContractOnVerdict,
  resolveTaskSpecContract,
} from "./spec-gate.js";
import type { WorkGraphMode } from "./workgraph-mode.js";
import type { KeepAliveDeps, KeepAliveProviderUsage } from "./keepalive.js";
import {
  BUILTIN_LONG_QUOTA_PATTERNS,
  classifyQuotaHold,
  createQuotaProbe,
  DEFAULT_LONG_QUOTA_HOLD_MINUTES,
  describeHold,
  EMPTY_BALANCE_PATTERNS,
  isEmptyBalance,
  matchesPatterns,
  probeAllowedFor,
  QUOTA_CATEGORIES,
  resetHoldPlan,
  usageResetAt,
  type QuotaHoldPlan,
  type QuotaRefusal,
} from "./quota-hold.js";
import {
  createTrackerStatusClient,
  type TrackerLookup,
  type TrackerStatusClient,
} from "./tracker-status.js";

/** §5.2 built-in quota text patterns; `routes.*.quotaPatterns` extends. */
export const BUILTIN_QUOTA_PATTERNS = [
  "429",
  "rate limit",
  "quota",
  "usage limit",
  "free usage limit reached",
  "insufficient credits",
] as const;

/** §5.3: a start failure before the first turn reads as `unavailable`. */
const THREAD_START_FAILED = "thread.start failed";

/** §18.5 (PLUG-245): дефолты policy.timing — значения переопределяются
 * ключами `timing` политики. */
const DEFAULT_QUOTA_HOLD_MINUTES = 15;
/** §52.2 п.2 (PLUG-591): a refusal without a text gets one more journal
 * read after this long — the error event may still be on its way. */
const QUOTA_TEXT_RETRY_MS = 5_000;
/** §55.7 п.5 (PLUG-639): wait once for a late `provider/error` when an
 * errored executor's tail shows an error without one. */
const ERRORED_CAUSE_WAIT_MS = 1_000;
/** §52.1 п.5: one `usageLimits` answer serves every refusal this long. */
const QUOTA_USAGE_SHARE_MS = 60_000;
const QUOTA_USAGE_TIMEOUT_MS = 15_000;
/** `turnTailVerdict` placeholders — an error event that names no cause. */
const TEXTLESS_ERRORS = new Set([
  "provider/error",
  "system/error",
  "turn failed",
  "client/turn/rejected",
]);
const DEFAULT_APPROVAL_REPEAT_MINUTES = 10;
const DEFAULT_POST_DISPATCH_GRACE_MINUTES = 5;
const DEFAULT_BB_NOTIFY_WAIT_SECONDS = 120;
const DEFAULT_MAX_RUN_SECONDS = 7200;
/** §5.6 (r33.11): coordinator idle watchdog defaults — `policy.timing`
 * overrides (`coordinatorIdleMinutes`, `coordinatorMaxNudges`,
 * `coordinatorWatchdogEnabled`). */
const DEFAULT_COORDINATOR_IDLE_MINUTES = 5;
const DEFAULT_COORDINATOR_MAX_NUDGES = 3;
export const MAX_PREFINISH_NUDGES = 2;
const PREFINISH_OPT_OUT_RE = /^(?:Без коммита|No commit):/m;
/** §53.5 п.3 (PLUG-631): the finished no-code report's marker — at the start
 * of any line, in either language, markup around it allowed. */
export const NO_CODE_FINAL_RE =
  /^[\s>#*_-]{0,8}(?:Итог без кода|No-code result)[*_]{0,2}:/m;
/** §50.2 п.5: how much of the executor's answer the diagnostic comment carries. */
const RESULT_BASE_ANSWER_CHARS = 1000;
/** §5.6 (r34.1): a coordinator thread quiet (no owner turn, no
 * productive action) longer than this is never woken. */
const DEFAULT_COORDINATOR_MAX_THREAD_AGE_HOURS = 24;
/** §5.6 (r34.1): `plugin_meta` keys — the watchdog's epoch (refreshed
 * whenever the setting flips off→on), the setting's last seen state,
 * and the one-time historical reconcile mark. */
export const META_INSTALLED_AT = "coordinator_watchdog_installed_at";
const META_ENABLED_LAST = "coordinator_watchdog_enabled_last";
const META_HISTORY_RECONCILED = "coordinator_history_reconciled_at";
/** §5.6 (r34.1): tracker task statuses cached by the 60 s
 * `reconcileUpstreamPass` — `done`/`canceled` tasks drop out of the
 * pending set for this long (stale-on-error keeps the last answer). */
const TRACKER_CACHE_TTL_MS = 10 * 60_000;
/** §2 r11.16 / §7: удаление пакетов аудита через 24ч после terminal_at. */
const AUDIT_PACKET_RETENTION_MS = 24 * 3600 * 1000;
/** §58.6 п.5 (PLUG-601): tracker reads of all waiting rows in one tick. */
export const TASK_PROJECT_WAIT_TICK_MS = 20_000;
/** §58.6 п.6: how long the tracker may be silent before the coordinator hears. */
export const TASK_PROJECT_WAIT_NOTICE_MS = 600_000;
/** §53.3 п.1 (PLUG-631): the age limit of a supervised finished step —
 * defined next to the query that applies it. */
export { OPEN_STEP_MAX_AGE_MS } from "./store.js";
/** §5.6 (r34.1): journal back-scans of uninitialized coordinators per
 * tick — a storm of restored rows must not stall the pass. */
const COORD_BACKSCAN_PER_TICK = 5;
/** Coordinators without a state row get a DTO probe only on this beat —
 * the per-row pass itself runs with checkTimers. */
const COORD_DISCOVERY_MS = 60_000;
/** §53.4 п.5 (PLUG-631): how often the journal of an idle coordinator with
 * a «waiting for a human» mark is read for the owner's answer. */
const COORD_WAIT_SCAN_MS = 60_000;
/** §16.5 `routes.*.startSeconds` — no turn for this long → one message. */
const DEFAULT_START_SECONDS = 600;
/** §16.5 `routes.*.idleSeconds` — response silence → one message. */
const DEFAULT_IDLE_SECONDS = 1800;
/** §16.5: the executor's report rides the result message under this cap. */
const RESULT_OUTPUT_CAP = 3000;
/** §16.5: BB is the primary outcome channel — its child-* notice gets
 * this long to reach the coordinator's journal before the plugin checks
 * the journal and sends its own line. */
/** §16.5: the coordinator journal's compaction event (SDK `thread/compacted`). */
const COMPACTION_EVENT_TYPE = "thread/compacted";
/** §17.2 r26 (PLUG-215 мелко 1): claude-code reports ONE compaction as a
 * pair — `item/completed` (contextCompaction) and `thread/compacted` land
 * ~1 seq apart (~0.2 s live). A different-kind compaction event within
 * this many seq of the last reminded one is the pair's second half, not
 * a new compaction. */
const COMPACTION_PAIR_SEQ = 8;

/** §17.2 r26 (PLUG-211 Б4): `setup_errors` step marking an intentional
 * parent-notifications mute — written BEFORE `off`, cleared only after
 * the `auto` restore lands. The §7 pass restores `auto` for any mark
 * left behind (crash between steps, failed update). */
const NOTIFY_MUTED_STEP = "notify-muted";
/** §5.1 rev 18: the BB server rejects `events.list` pages over 100. */
const EVENT_PAGE_SIZE = 100;
/** Coverage kept from the 500×20 days: 100 pages × 100 events. */
const EVENT_MAX_PAGES = 100;

const ACTIVE = new Set(["dispatching", "running"]);
const isActive = (status: string) => ACTIVE.has(status);
/** §16.2: statuses a fresh `turn/started` revives to `running`. */
const REVIVABLE = new Set(["done", "failed", "cancelled"]);
/** §16.2: superseded statuses — a `turn/started` on them is a rogue turn
 * that is always stopped (auto-retry lifting an already-replaced round). */
const SUPERSEDED = new Set(["reissued", "stalled", "quota"]);
/** §16.2: the tasks plugin's comment fan-out prefix — a turn opened by
 * it is a notification wake, not a revive. */
const TRACKER_COMMENT_PREFIX = "New comment on task ";
/** §5.6 п.4б (r33.11, r34.1): journal request texts that never count as
 * a user message — the watchdog's own lines, BB/task-tracker fan-outs
 * and automation pings. */
const COORD_SYS_PREFIXES = [
  "[orchestrator]",
  "[orchestrator:keepalive]",
  "[orchestrator:alert]",
  "[bb system]",
  "[bb message from thread:",
  "[bb automation",
  TRACKER_COMMENT_PREFIX,
] as const;

/** §16.2: text of a `client/turn/requested` journal entry. */
const requestText = (e: WatchdogThreadEvent): string =>
  (
    ((e.data as { input?: { text?: string }[] } | null | undefined)?.input ??
      []) as { text?: string }[]
  )
    .map((p) => p?.text ?? "")
    .join("")
    .trim();
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const unrefSleep = (ms: number) =>
  new Promise<void>((resolve) => void setTimeout(resolve, ms).unref?.());

/**
 * §16.1 shared loop: drop the thread's queued BB auto-retry rows before
 * an own stop — an uncancelled retry lifts the thread back minutes
 * later. `no_pending_retry` means the row already fired between the
 * status read and the cancel — that is a drained queue, not a failure
 * (PLUG-184). A thread may hold more than one row (accepted and
 * unaccepted input), so status→cancel repeats until the queue reads
 * empty (≤3 cancels, one status re-read after each).
 */
export async function cancelProviderRetries(
  providerRetry:
    | {
        pending(threadId: string): Promise<unknown[]>;
        cancel(threadId: string): Promise<void>;
      }
    | undefined,
  threadId: string,
): Promise<true | string> {
  if (!providerRetry) return true;
  for (let attempt = 0; attempt < 3; attempt++) {
    let pending: unknown[];
    try {
      pending = await providerRetry.pending(threadId);
    } catch (e) {
      return `provider-retry status: ${message(e)}`;
    }
    if (pending.length === 0) return true;
    try {
      await providerRetry.cancel(threadId);
    } catch (e) {
      if (/no_pending_retry/i.test(message(e))) continue; // fired — re-read
      return `provider-retry cancel: ${message(e)}`;
    }
  }
  return "provider-retry: queue still non-empty after cancels";
}

/** §16.1: the `bb provider-retry status|cancel <id> --json` CLI seam —
 * shared by the watchdog deps and `orchestrator cancel`. */
export function providerRetryCli(
  bbCli: BbCli,
): NonNullable<WatchdogDeps["providerRetry"]> {
  return {
    pending: async (threadId) => {
      const res = await runJson<{ retries?: unknown[] }>(bbCli, [
        "provider-retry",
        "status",
        threadId,
        "--json",
      ]);
      return res.retries ?? [];
    },
    cancel: async (threadId) => {
      const res = await bbCli.run([
        "provider-retry",
        "cancel",
        threadId,
        "--json",
      ]);
      if (res.exitCode === 0) return;
      // The live CLI answers `no_pending_retry` with exit 1, the code in
      // the stdout JSON and the human sentence in stderr (PLUG-190) —
      // the row fired between status and cancel, i.e. a drained queue.
      try {
        const j = JSON.parse(res.stdout) as
          | { error?: { code?: unknown } }
          | null
          | undefined;
        if (j?.error?.code === "no_pending_retry") return;
      } catch {
        // not JSON — fall through to the text check
      }
      if (/no_pending_retry/i.test(`${res.stdout}\n${res.stderr}`)) return;
      throw new OrchestratorError(
        "bb-cli-failed",
        `bb provider-retry cancel ${threadId} failed (exit ` +
          `${res.exitCode}): ${
            res.stderr.trim() || res.stdout.trim() || "no output"
          }`,
      );
    },
  };
}

/** The thread DTO subset the watchdog reads (status + tombstones). */
export interface WatchdogThreadDto {
  id: string;
  status?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  /** §16.5 binding verify: the executor's parent link and notify mode. */
  parentThreadId?: string | null;
  parentNotifications?: string | null;
  /** §52.4 п.5 (PLUG-591): the probe's personal folder, removed after it. */
  environmentId?: string | null;
  /** §5.6 (r33.11): the coordinator's bb project — the backlog check
   * lists tasks of the tracker projects linked to it. */
  projectId?: string | null;
  providerId?: string | null;
  /** §4 r30 (е 4): label-lookup fields the `list` seam returns. */
  title?: string | null;
  titleFallback?: string | null;
  createdAt?: number | null;
  visibility?: string | null;
  /** §4 r30: own-spawn rows are server-stamped with orchestrator. */
  originPluginId?: string | null;
}

/** One stored event-stream row (subset of `ThreadEventRow`). */
export interface WatchdogThreadEvent {
  seq: number;
  type: string;
  createdAt: number;
  data?: Record<string, unknown> | null;
}

export interface WatchdogThreads {
  get(args: { threadId: string }): Promise<WatchdogThreadDto>;
  events: {
    list(args: {
      threadId: string;
      afterSeq?: string;
      /** §5.6 (r34.1): the journal back-scan's cursor — events strictly
       * below this seq (SDK `beforeSeq`). */
      beforeSeq?: string;
      order?: "asc" | "desc";
      limit?: string;
      types?: readonly string[];
    }): Promise<WatchdogThreadEvent[]>;
  };
  queuedMessages: {
    list(args: { threadId: string }): Promise<unknown[]>;
    /** §16.1/ADR-0049: queued rows are deleted individually by id. Older
     * test doubles may omit the method; a non-empty queue is then NOT
     * confirmable as stopped. */
    delete?(args: { threadId: string; queuedMessageId: string }): Promise<unknown>;
  };
  send(args: {
    threadId: string;
    mode: "queue-if-active";
    input: unknown[];
  }): Promise<unknown>;
  stop(args: { threadId: string }): Promise<unknown>;
  /** §52.4 п.5 (PLUG-591): a finished quota probe is archived. */
  archive?(args: { threadId: string }): Promise<unknown>;
  updatePluginMetadata?(args: {
    threadId: string;
    pluginId: "orchestrator";
    set?: { role: string; rolePack?: string };
    remove?: string[];
  }): Promise<unknown>;
  /** §16.5: the executor's own report text (`bb thread output`). */
  output(args: { threadId: string }): Promise<{ output?: string | null } | null>;
  /** §16.5 binding re-verify: re-apply parent + visibility on a drift. */
  update(args: {
    threadId: string;
    parentThreadId?: string | null;
    visibility?: string;
  }): Promise<unknown>;
  /** §4 r30 (е 4): children of the coordinator for the own-spawn label
   * lookup. Optional — absent → straight to the `tasks threads` path. */
  list?(args: {
    parentThreadId?: string;
    includeHidden?: boolean;
    limit?: number;
    offset?: number;
    originPluginId?: string;
  }): Promise<FindThreadCandidate[]>;
  /** §4 r30 (е 4): the `pluginMetadata.delegationId` read per candidate. */
  getPluginMetadata?(args: {
    threadId: string;
  }): Promise<Record<string, unknown> | null | undefined>;
}

/** The `turn.failed` lifecycle event fields the watchdog consumes. */
export interface TurnFailedInfo {
  threadId: string;
  errorInfo?: { category?: string | null; httpStatusCode?: number | null } | null;
}

/** §4.1 round result: the executor environment facts the watchdog needs. */
export interface RoundEnvironment {
  id?: string | null;
  path?: string | null;
  branchName?: string | null;
  mergeBaseBranch?: string | null;
}

export interface ReconcileSummary {
  scanned: number;
  cancelled: number;
  relinked: number;
  removed: number;
  finalized: number;
  retriedSteps: number;
  errors: string[];
}

export interface WatchdogDeps {
  store: DelegationStore;
  /** custom-roles §10.3 (PLUG-539): role-pack gate seams (git runner, env). */
  rolePackGate?: RolePackGateDeps;
  coordinatorWorktreeStore?: CoordinatorWorktreeStore;
  /** §64 (PLUG-648): local egress guard runtime for guarded public rounds and direct balance probe. */
  publicEgress?: PublicEgressRuntime;
  /** Zero-Leak §3.2 п.3: the task's repository for its diff (reissue gate). */
  resolveRepoRoot?: (row: DelegationRow) => Promise<string | undefined>;
  /** §5.7 п.6/п.7.4 / §43.5 п.1 (PLUG-553): unified role-write tail for failover detach. */
  afterRoleWrite?(input: {
    threadId: string;
    previous: string | null;
    role: string;
    actor: "ui" | "cli" | "failover";
  }): void;
  /** §18.1: the language catalog (defaults to T_RU). */
  t?: T;
  bbCli: BbCli;
  threads: WatchdogThreads;
  loadPolicy(): Promise<PolicyLoad>;
  /** §41.7: optional per-project policy loader; absent → `loadPolicy()`. */
  loadPolicyForProject?(
    projectId: string | null | undefined,
  ): Promise<ProjectPolicyLoad>;
  /** §41.7: optional sync per-project policy lookup. */
  policyForProject?(projectId: string | null | undefined): Policy | null;
  /** §41.7 п.2: true when global policy or at least one valid project layer has
   * `coordinatorFailover.enabled`. */
  hasAnyCoordinatorFailoverEnabled?(): boolean;
  /** §59.5 п.3: true when the global policy, a project layer or the whole
   * `projectConfigs` JSON failed to parse. Absent → only a null global policy. */
  hasBrokenFailoverPolicy?(): boolean;
  /** §41.7 п.2 / §5.6 п.11: true when global policy or at least one valid project
   * layer has `timing.coordinatorWatchdogEnabled` enabled. */
  hasAnyCoordinatorWatchdogEnabled?(): boolean;
  /**
   * §4 steps 3–7 on a fresh `dispatching` row (`dispatchToRoute`): the
   * reissue path reuses it so future changes to those steps cover
   * reissued threads too. Throws `dispatch-failed`/`dispatch-unknown`.
   * `onDispatchFailure: "fail"` keeps the record as `failed` instead of
   * deleting it — required for `reissue_of` rows (§5.4 rev 13).
   */
  dispatch(
    row: DelegationRow,
    opts?: {
      onDispatchFailure?: "remove" | "fail";
      from?: string;
      auditRootDelegationId?: number;
      confirmedProject?: ConfirmedTaskProject;
    },
  ): Promise<DispatchStepsResult>;
  /** §4 steps 4–6 on a `dispatching` row that already has `thread_id`. */
  finalize(
    row: DelegationRow,
  ): Promise<{ status: "running" | "cancelled"; setupErrors: SetupError[] }>;
  /** §7: retry failed §4.4–4.6 steps on a `running` row. */
  retrySetup(row: DelegationRow): Promise<SetupError[]>;
  /**
   * §16.1: BB's own provider auto-retry queue (`bb provider-retry
   * status|cancel <thread-id>`). `pending` answers the thread's queued
   * retry rows — a non-empty list means the thread's "failure" is a
   * transient the provider will retry itself, not an outcome.
   * `cancel` drops the queued retries before an own `threads.stop` —
   * an uncancelled retry would lift the thread back after the stop.
   * Optional: an absent seam reads as "no retry ever pending" (tests
   * that do not exercise §16.1 need no fake).
   */
  providerRetry?: {
    pending(threadId: string): Promise<unknown[]>;
    cancel(threadId: string): Promise<void>;
  };
  /** ADR-0049: server proof for exact-negative thread-not-created. */
  serverCapabilities?: ServerCapabilitiesProbe;
  /**
   * §4.1 round result at `done`: resolve the executor's environment and
   * run git inside it. Optional — tests without a git seam skip the
   * collection entirely.
   */
  round?: {
    environment(threadId: string): Promise<RoundEnvironment | null>;
    git(repo: string, args: string[]): Promise<string>;
    /** §50.2 п.1: the same git without the throw — the exit code answers. */
    gitResult(repo: string, args: string[]): Promise<GitResult>;
  };
  /**
   * §5.6 (r34.1): seams of `reconcileUpstreamPass`/`reconcileHistoryOnce`
   * — bb projects (for `projectRepoPath`), the host id, the release
   * config and a non-throwing git. Absent → the passes no-op (tests
   * that never exercise the upstream check need no fakes; the tracker
   * status check uses `bbCli` and still runs).
   */
  upstream?: {
    projects(): Promise<BbProjectListItem[]>;
    localHostId(): Promise<string> | string;
    releaseConfig(): ReleaseConfigLoad;
    git: UpstreamGit;
  };
  /** §5.6 (r34) + F-02: the work-graph mode (optionally per projectId) —
   * ONLY in `strict` mode does task_queue drive tasks autonomously; in `shadow`
   * mode coordinatorWatchdog must still wake the coordinator on completed delegations. */
  workGraphMode?(projectId?: string | null): string;
  /** §31.9 (r34.24, PLUG-447): the release-config project of a bb project
   * (`specBeforeCode` and other per-project switches); null without config. */
  resolveProject?(projectId: string): ResolvedProject | null;
  /** §31.9 п. 2 (PLUG-447): git runner for the spec-review range checks of
   * the contract fixation on an approved spec review. Absent → no fixation
   * (the gate creates the contract lazily, §31.9 п. 7). */
  cmd?: CmdRunner;
  /** §32.5.7 + §41.9 п.2: effective `approvalMode` setting (per-project with global fallback). */
  approvalMode?(projectId?: string | null): "auto" | "manual" | null;
  /** §31.9 п. 2 (PLUG-447): the current policy (`specBeforeCode`), read
   * lazily from the live `policyLoad`; absent → `loadPolicy()`. */
  policy?(): Policy | null;
  project?: any;
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
  /** §52.1 п.5 (PLUG-591): `bb.sdk.system.usageLimits`. Absent → a hold
   * keeps the term its refusal text gave. */
  usageLimits?: KeepAliveDeps["usageLimits"];
  /** §18.6 + §41.9 п.4: handoff path (per-project with global fallback). */
  handoffPath?(projectId?: string | null): string;
  /** §36.4а HANDOFF п.3 (PLUG-564): decorate a delegation result for an orchestrator/architect. */
  handoffReminder?(threadId: string, text: string): { text: string; accepted: (at?: number) => void };
  trackerStatusClient?: TrackerStatusClient;
  /** §47.7 п.1 (PLUG-558): a coordinator thread confirmed gone (§46.1 or
   * `deletedAt`) — the rebinder detaches it (never executors/helpers). */
  markCoordinatorGone?(threadId: string): boolean | void;
  /** §60.9 п.2 (PLUG-565): the thread is being taken over right now. */
  deliveriesHeld?(threadId: string): boolean;
  /** §5.7: data directory for coordinator handoff files. */
  experimentalDataDir?: string;
  /** §6.2–§6.4 (PLUG-486): external worker pool health service for remote quarantine pulls and checkpoints. */
  workerPoolHealth?: WorkerPoolHealth;
  /** Optional checkpoint interval override (default `DELEGATION_CHECKPOINT_INTERVAL_MS = 45_000`). */
  remoteCheckpointIntervalMs?: number;
  /** Test seam to allow sub-30 s checkpoint intervals in unit tests. */
  allowUnclampedCheckpointIntervalForTest?: boolean;
  /** §7.3 (PLUG-487): optional lease timing / timer overrides for deterministic unit tests. */
  remoteLeaseIntervalMs?: number;
  remoteLeaseExpireMs?: number;
  remoteWorkerLeaseKillMs?: number;
  remoteKillGraceMs?: number;
  remoteLeaseRenewTimeoutMs?: number;
  setIntervalFn?: typeof setInterval;
  /** §49.1: retry-delay sleep override for tests. */
  sleep?: (ms: number) => Promise<void>;
  clearIntervalFn?: typeof clearInterval;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  now?: () => number;
  fs?: {
    unlink?(path: string): Promise<void> | void;
  };
  log?: {
    info?(message: string): void;
    warn?(message: string): void;
    error?(message: string): void;
  };
}

/**
 * §6/§7 helper: the thread `bb tasks` attached to the task after the
 * delegation record was created — how a `dispatching` row without
 * `thread_id` (a timed-out or unreadable `bb tasks dispatch` answer) gets
 * its executor back.
 */
export async function findTaskThreadId(
  bbCli: BbCli,
  taskKey: string,
  createdAfter: number,
): Promise<string | null> {
  const res = await runJson<{
    taskThreads?: { threadId?: string; attachedAt?: string }[];
  }>(bbCli, ["tasks", "threads", taskKey, "--json"]);
  const candidates = (res.taskThreads ?? [])
    .filter((t): t is { threadId: string; attachedAt?: string } =>
      typeof t.threadId === "string",
    )
    .map((t) => ({
      id: t.threadId,
      at: t.attachedAt ? Date.parse(t.attachedAt) : Number.NaN,
    }))
    .filter((t) => Number.isFinite(t.at) && t.at >= createdAfter)
    .sort((a, b) => a.at - b.at);
  if (candidates[0]) return candidates[0].id;
  // A task thread exists but its `attachedAt` does not parse — taking it
  // is wrong less often than dispatching a duplicate executor (§5.4).
  // Dated entries that failed the `createdAfter` filter are proven OLDER
  // than the record and must never be picked.
  const undatable = (res.taskThreads ?? []).find(
    (t) =>
      typeof t.threadId === "string" &&
      !Number.isFinite(Date.parse(t.attachedAt ?? "")),
  );
  return undatable?.threadId ?? null;
}

/** The `threads.list` row the label lookup reads (r30 е 4). */
export interface FindThreadCandidate {
  id: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
  title?: string | null;
  titleFallback?: string | null;
  createdAt?: number | null;
}

/** The SDK seams the label lookup uses (r30 е 4). */
export interface DelegatedThreadFinder {
  list?(args: {
    parentThreadId?: string;
    includeHidden?: boolean;
    limit?: number;
    offset?: number;
    originPluginId?: string;
  }): Promise<FindThreadCandidate[]>;
  getPluginMetadata?(args: {
    threadId: string;
  }): Promise<Record<string, unknown> | null | undefined>;
  listPluginMetadata?(args: {
    pluginId: string;
    threadIds: string[];
  }): Promise<
    | Array<{ threadId?: string; metadata?: Record<string, unknown> | null }>
    | Record<string, Record<string, unknown> | null | undefined>
    | null
    | undefined
  >;
  experimental_listPluginMetadata?(args: {
    pluginId: string;
    threadIds: string[];
  }): Promise<
    | Array<{ threadId?: string; metadata?: Record<string, unknown> | null }>
    | Record<string, Record<string, unknown> | null | undefined>
    | null
    | undefined
  >;
}

/**
 * §4 r30 (е 4): find the executor thread of a `dispatching` row with no
 * `thread_id` — shared by the §7 reconcile and `cancel`. An own-spawn
 * thread is labelled `pluginMetadata.delegationId` and titled `KEY · …`
 * under the coordinator: look at the coordinator's children first —
 * metadata match, then the `createdAt >= row.created_at` + `KEY · `
 * title fallback (candidates READABLY labelled with another record's
 * delegationId are skipped — they are proven to be someone else's
 * executor). `bb tasks threads` is the last resort for EVERY row: an
 * old record whose dispatch ran before the `own-spawn` marker existed
 * would otherwise lose its executor — unsupervised, then
 * double-dispatched on reissue.
 */
export async function findDelegatedThreadId(
  row: DelegationRow,
  deps: {
    bbCli: BbCli;
    threads?: DelegatedThreadFinder;
  },
): Promise<string | null> {
  let children: FindThreadCandidate[] | null = null;
  try {
    children =
      (await deps.threads?.list?.({
        parentThreadId: row.coordinator_thread_id,
        includeHidden: true,
        limit: 200,
      })) ?? null;
  } catch {
    children = null; // a broken list must not hide the tasks fallback
  }
  if (children) {
    const candidates = children.filter(
      (t) =>
        typeof t.id === "string" &&
        typeof t.createdAt === "number" &&
        t.createdAt >= row.created_at,
    );
    // A candidate READABLY labelled with ANOTHER delegation's id is
    // proven to belong to a different record — the title fallback must
    // never pick it (that would steal the other delegation's executor).
    const foreign = new Set<string>();
    if (deps.threads?.getPluginMetadata) {
      for (const t of candidates) {
        try {
          const meta = await deps.threads.getPluginMetadata({
            threadId: t.id,
          });
          const label = (meta as { delegationId?: unknown } | null)
            ?.delegationId;
          if (meta && label !== undefined) {
            if (label === row.id) return t.id;
            foreign.add(t.id);
          }
        } catch {
          // unreadable metadata — the title filter below still applies
        }
      }
    }
    const titled = candidates
      .filter((t) => !foreign.has(t.id))
      .filter((t) =>
        (t.title ?? t.titleFallback ?? "").startsWith(`${row.task_key} · `),
      )
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    if (titled[0]) return titled[0].id;
  }
  // Nothing found under the coordinator: `bb tasks threads` is the last
  // resort for EVERY row — not only `own-spawn`-marked fallback ones.
  // An old row whose dispatch pre-dates the marker would otherwise lose
  // its executor (unsupervised, then double-dispatched on reissue).
  return findTaskThreadId(deps.bbCli, row.task_key, row.created_at);
}

/** ADR-0049 canonical dispatch-unknown search for release-audit rows:
 * exact `pluginMetadata.delegationId` only — never title or task fallback.
 * The scan is performed twice; only the same negative twice proves
 * `thread-not-created`. Any list/metadata read failure or unstable answer
 * is `metadata-api-unavailable`, so the row remains dispatching instead
 * of being terminalized on a transport error. */
export async function findExactDelegatedThreadId(
  row: DelegationRow,
  threads?: DelegatedThreadFinder,
): Promise<string | null> {
  const unavailable = () =>
    new OrchestratorError(
      "metadata-api-unavailable",
      "metadata api unavailable",
    );
  const batchRpc =
    threads?.experimental_listPluginMetadata ?? threads?.listPluginMetadata;
  if (!threads?.list || (!batchRpc && !threads.getPluginMetadata)) throw unavailable();
  const scan = async (): Promise<{ candidateIds: string[]; matches: string[] }> => {
    const children: FindThreadCandidate[] = [];
    const pageSize = 200;
    for (let offset = 0; ; offset += pageSize) {
      let page: FindThreadCandidate[];
      try {
        page = await threads.list!({
          parentThreadId: row.coordinator_thread_id,
          includeHidden: true,
          limit: pageSize,
          offset,
          originPluginId: "orchestrator",
        });
      } catch (e) {
        throw new OrchestratorError("metadata-api-unavailable", message(e));
      }
      // A test double or an incompatible server that silently ignores
      // offset would otherwise loop forever on a full first page. Treat
      // a repeated page as an unreadable metadata API, never as a
      // negative proof.
      if (
        offset > 0 &&
        page.length > 0 &&
        page[0]?.id === children[0]?.id &&
        page.length === Math.min(pageSize, children.length)
      ) {
        throw new OrchestratorError(
          "metadata-api-unavailable",
          "threads.list offset is not honored",
        );
      }
      children.push(...page);
      if (page.length < pageSize) break;
    }
    const candidateIds = [
      ...new Set(
        children
          .map((c) => c.id)
          .filter((id): id is string => typeof id === "string"),
      ),
    ].sort();
    const matches: string[] = [];
    const metadataMap = new Map<string, Record<string, unknown> | null>();
    if (batchRpc && candidateIds.length > 0) {
      const batchChunkSize = 200;
      for (let i = 0; i < candidateIds.length; i += batchChunkSize) {
        const chunk = candidateIds.slice(i, i + batchChunkSize);
        try {
          const raw = await batchRpc.call(threads, {
            pluginId: "orchestrator",
            threadIds: chunk,
          });
          if (Array.isArray(raw)) {
            for (const item of raw) {
              if (item && typeof item.threadId === "string") {
                metadataMap.set(item.threadId, item.metadata ?? null);
              }
            }
          } else if (raw && typeof raw === "object") {
            for (const [id, meta] of Object.entries(raw)) {
              metadataMap.set(id, (meta as Record<string, unknown>) ?? null);
            }
          }
        } catch (e) {
          throw new OrchestratorError("metadata-api-unavailable", message(e));
        }
      }
    } else if (threads?.getPluginMetadata) {
      for (const candidate of children) {
        if (typeof candidate.id !== "string") continue;
        let meta: Record<string, unknown> | null | undefined;
        try {
          meta = await threads.getPluginMetadata({ threadId: candidate.id });
        } catch (e) {
          throw new OrchestratorError("metadata-api-unavailable", message(e));
        }
        metadataMap.set(candidate.id, meta ?? null);
      }
    } else {
      throw unavailable();
    }
    for (const candidateId of candidateIds) {
      const meta = metadataMap.get(candidateId);
      const label = (meta as { delegationId?: unknown } | null)?.delegationId;
      // Spawn writes a number; older/test doubles may carry the same
      // delegation id as a string. Compare canonically, never by title.
      if (label != null && String(label) === String(row.id)) {
        matches.push(candidateId);
      }
    }
    return {
      candidateIds,
      matches: [...new Set(matches)].sort(),
    };
  };
  const first = await scan();
  const second = await scan();
  if (
    first.candidateIds.length !== second.candidateIds.length ||
    first.candidateIds.some((id, index) => id !== second.candidateIds[index])
  ) {
    throw new OrchestratorError(
      "metadata-api-unavailable",
      "metadata search candidate list changed between control reads",
    );
  }
  if (
    first.matches.length !== second.matches.length ||
    first.matches.some((id, index) => id !== second.matches[index])
  ) {
    throw new OrchestratorError(
      "metadata-api-unavailable",
      "metadata search changed between control reads",
    );
  }
  if (first.matches.length > 1) {
    throw new OrchestratorError(
      "metadata-api-unavailable",
      `duplicate delegationId metadata matches: ${first.matches.join(",")}`,
    );
  }
  return first.matches[0] ?? null;
}

const errorTextOf = (
  data: Record<string, unknown> | undefined | null,
): string | null => {
  if (!data) return null;
  const parts = [
    data.message,
    data.detail,
    data.code,
    (data.error as { message?: unknown } | undefined)?.message,
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
  return parts.length ? parts.join(": ") : null;
};

type TurnTailVerdict =
  | { text: string; at: number; category?: string; status?: number }
  | { clean: true; completed: boolean; interrupted: boolean; at?: number };

function errorVerdict(event: WatchdogThreadEvent, text: string): TurnTailVerdict {
  const category = eventCategory(event);
  const status = eventHttpStatus(event);
  return {
    text,
    at: event.createdAt,
    ...(category ? { category } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/** §5.3 / §5.7 / §55.2: ignore journal entries older than the current turn. */
export function turnTailVerdict(
  events: WatchdogThreadEvent[], turnStartedAt?: number | null,
): TurnTailVerdict {
  // The turn's tail, newest first (journal `seq` order), up to the start boundary.
  const tail: WatchdogThreadEvent[] = [];
  for (const ev of events) {
    if (turnStartedAt != null && ev.createdAt < turnStartedAt) {
      break; // older turns are out of scope
    }
    if (ev.type === "turn/started") break;
    tail.push(ev);
  }
  const interrupted = tail.some((event) => event.type === "system/thread/interrupted");
  const completedIdx = tail.findIndex((e) => e.type === "turn/completed");
  if (completedIdx !== -1) {
    const completed = tail[completedIdx]!;
    // §55.2 (PLUG-623): events newer than C in journal order (order: "desc").
    const rejected = rejectedStartVerdict(tail.slice(0, completedIdx));
    if (rejected) {
      if (rejected.kind === "in-flight") {
        return { clean: true, completed: false, interrupted };
      }
      return {
        text: rejected.text,
        at: rejected.at,
        ...(rejected.category ? { category: rejected.category } : {}),
        ...(rejected.status !== undefined ? { status: rejected.status } : {}),
      };
    }
    const data = (completed.data ?? {}) as Record<string, unknown>;
    const errText =
      errorTextOf(data.error as Record<string, unknown> | undefined) ??
      errorTextOf(data);
    if (data.status === "failed" || data.error != null) {
      return errorVerdict(completed, errText ?? `turn/completed: status ${String(data.status)}`);
    }
    return {
      clean: true, completed: true, at: completed.createdAt,
      interrupted: interrupted || data.status === "interrupted",
    };
  }
  // §17.2 (С2): without the last turn's `turn/completed` the turn is
  // still in flight — clean-looking but NOT finished.
  for (const ev of tail) {
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === "turn.failed" || ev.type === "turn/failed") {
      return errorVerdict(ev, errorTextOf(data) ?? "turn failed");
    }
    if (ev.type === "provider/error" || ev.type === "system/error") {
      // §5.3: `willRetry` means the provider is still retrying — the
      // turn did not end with an error and idle carries no verdict.
      if (data.willRetry === true) {
        return { clean: true, completed: false, interrupted };
      }
      return errorVerdict(ev, errorTextOf(data) ?? ev.type);
    }
    if (ev.type === "item/started" || ev.type === "item/completed") {
      const item = data.item as { type?: unknown } | undefined;
      if (item?.type !== "userMessage") {
        return { clean: true, completed: false, interrupted };
      }
      continue;
    }
    if (RESPONSE_EVENT_TYPES.has(ev.type)) {
      return { clean: true, completed: false, interrupted };
    }
  }
  return { clean: true, completed: false, interrupted };
}

export interface ErroredThreadCause {
  quota?: { category?: string; text?: string; at: number; status?: number };
  unavailableTexts: string[];
  fallbackError?: { text: string; at: number };
  waitForProviderError: boolean;
}

const isRetryingEvent = (ev: WatchdogThreadEvent): boolean =>
  (ev.data as { willRetry?: unknown } | null | undefined)?.willRetry === true;

/** §55.7 п.3 (PLUG-639): pure classifier over an errored executor's journal
 * tail (newest first, same boundary as `turnTailVerdict`). */
export function erroredThreadCause(
  events: WatchdogThreadEvent[],
  turnStartedAt: number | null | undefined,
  quotaPatterns: readonly string[],
): ErroredThreadCause {
  const tail: WatchdogThreadEvent[] = [];
  for (const ev of events) {
    if (turnStartedAt != null && ev.createdAt < turnStartedAt) break;
    if (ev.type === "turn/started") break;
    tail.push(ev);
  }
  const completedIdx = tail.findIndex((e) => e.type === "turn/completed");
  let isCleanCompleted = false;
  if (completedIdx !== -1) {
    const data = (tail[completedIdx]!.data ?? {}) as Record<string, unknown>;
    isCleanCompleted = data.status !== "failed" && data.error == null;
  }
  const window = isCleanCompleted ? tail.slice(0, completedIdx) : tail;
  const postCompleted = completedIdx !== -1 ? tail.slice(0, completedIdx) : [];
  const verdict = turnTailVerdict(events, turnStartedAt);
  const verdictError = "text" in verdict ? verdict : undefined;
  const newestProviderError = window.find(
    (ev) => ev.type === "provider/error" && !isRetryingEvent(ev),
  );
  const newestPostProviderError = postCompleted.find(
    (ev) => ev.type === "provider/error" && !isRetryingEvent(ev),
  );
  const newestCategorizedError = window.find(
    (ev) =>
      (ev.type === "provider/error" || ev.type === "system/error") &&
      !isRetryingEvent(ev) &&
      eventCategory(ev) !== undefined,
  );
  const providerErrorText = newestPostProviderError
    ? errorTextOf(newestPostProviderError.data)
    : null;
  const unavailableTexts = [
    ...(verdictError ? [verdictError.text] : []),
    ...(providerErrorText && providerErrorText !== verdictError?.text
      ? [providerErrorText]
      : []),
  ];
  const fallbackError = verdictError
    ? { text: verdictError.text, at: verdictError.at }
    : providerErrorText
      ? { text: providerErrorText, at: newestPostProviderError!.createdAt }
      : undefined;
  const waitForProviderError =
    verdictError !== undefined && newestProviderError === undefined;

  // 1) QUOTA_CATEGORIES on the newest categorized non-retrying provider/error or system/error in window.
  const newestErrorCat = newestCategorizedError
    ? eventCategory(newestCategorizedError)
    : undefined;
  if (
    newestCategorizedError &&
    newestErrorCat &&
    QUOTA_CATEGORIES.has(newestErrorCat)
  ) {
    const text = errorTextOf(newestCategorizedError.data);
    const status = eventHttpStatus(newestCategorizedError);
    return {
      quota: {
        category: newestErrorCat,
        ...(text ? { text } : {}),
        at: newestCategorizedError.createdAt,
        ...(status !== undefined ? { status } : {}),
      },
      unavailableTexts,
      ...(fallbackError ? { fallbackError } : {}),
      waitForProviderError,
    };
  }
  // 2) Same category on turnTailVerdict.
  if (verdictError?.category && QUOTA_CATEGORIES.has(verdictError.category)) {
    return {
      quota: {
        category: verdictError.category,
        text: verdictError.text,
        at: verdictError.at,
        ...(verdictError.status !== undefined ? { status: verdictError.status } : {}),
      },
      unavailableTexts,
      ...(fallbackError ? { fallbackError } : {}),
      waitForProviderError,
    };
  }
  // 3) client/turn/rejected with rate_limited/rate-limit paired with newer thread_command_failed.
  const rejectedIdx = window.findIndex(
    (ev, idx) =>
      ev.type === "client/turn/rejected" &&
      window.slice(0, idx).some(isThreadCommandFailed),
  );
  if (rejectedIdx !== -1) {
    const rejected = window[rejectedIdx]!;
    const rejData = (rejected.data ?? {}) as Record<string, unknown>;
    if (rejData.reason === "rate_limited" || rejData.reason === "rate-limit") {
      const pairedError = window.slice(0, rejectedIdx).find(isThreadCommandFailed)!;
      const errData = (pairedError.data ?? {}) as Record<string, unknown>;
      const rejMsg =
        typeof rejData.message === "string" && rejData.message.length > 0
          ? rejData.message
          : "";
      const sysDetail =
        typeof errData.detail === "string" && errData.detail.length > 0
          ? errData.detail
          : "";
      const text =
        rejMsg && sysDetail && sysDetail !== rejMsg
          ? `${rejMsg}: ${sysDetail}`
          : rejMsg || sysDetail || "client/turn/rejected";
      return {
        quota: {
          category: "rate-limit",
          text,
          at: rejected.createdAt,
        },
        unavailableTexts,
        ...(fallbackError ? { fallbackError } : {}),
        waitForProviderError,
      };
    }
  }
  // 4) Quota text pattern or empty-balance predicate (§64.8) in verdict or newest non-retrying provider/error.
  if (
    verdictError &&
    (matchesPatterns(verdictError.text, quotaPatterns) ||
      isEmptyBalance(verdictError.text, verdictError.status))
  ) {
    return {
      quota: {
        text: verdictError.text,
        at: verdictError.at,
        ...(verdictError.status !== undefined ? { status: verdictError.status } : {}),
      },
      unavailableTexts,
      ...(fallbackError ? { fallbackError } : {}),
      waitForProviderError,
    };
  }
  const postProviderStatus = newestPostProviderError
    ? eventHttpStatus(newestPostProviderError)
    : undefined;
  if (
    (providerErrorText && matchesPatterns(providerErrorText, quotaPatterns)) ||
    isEmptyBalance(providerErrorText, postProviderStatus)
  ) {
    return {
      quota: {
        ...(providerErrorText ? { text: providerErrorText } : {}),
        at: newestPostProviderError!.createdAt,
        ...(postProviderStatus !== undefined ? { status: postProviderStatus } : {}),
      },
      unavailableTexts,
      ...(fallbackError ? { fallbackError } : {}),
      waitForProviderError,
    };
  }
  // Also check newest non-retrying provider/error in window for HTTP 402 / empty balance.
  const newestProviderStatus = newestProviderError
    ? eventHttpStatus(newestProviderError)
    : undefined;
  const newestProviderText = newestProviderError
    ? errorTextOf(newestProviderError.data)
    : null;
  if (newestProviderError && isEmptyBalance(newestProviderText, newestProviderStatus)) {
    return {
      quota: {
        ...(newestProviderText ? { text: newestProviderText } : {}),
        at: newestProviderError.createdAt,
        ...(newestProviderStatus !== undefined ? { status: newestProviderStatus } : {}),
      },
      unavailableTexts,
      ...(fallbackError ? { fallbackError } : {}),
      waitForProviderError,
    };
  }
  return {
    unavailableTexts,
    ...(fallbackError ? { fallbackError } : {}),
    waitForProviderError,
  };
}

export function freshCleanTurn(verdict: TurnTailVerdict | null, detectedAt: number): boolean | null {
  if (verdict === null) return null;
  return "clean" in verdict && verdict.completed && !verdict.interrupted &&
    verdict.at !== undefined && verdict.at > detectedAt;
}

export const COORDINATOR_QUOTA_PATTERNS = [
  "weekly usage quota has been exhausted", "resource_exhausted", "out of credits", "Third-party quota reached",
] as const;

export function isCoordinatorQuotaError(
  text: string | null | undefined,
  category: string | null | undefined,
  providerId: string,
  policy: Policy,
  status?: number | null,
): boolean {
  if (category && QUOTA_CATEGORIES.has(category)) return true;
  if (isEmptyBalance(text, status)) return true;
  if (!text) return false;
  const normalized = text.toLowerCase();
  const patterns = Object.values(policy.routes)
    .filter((route) => route.provider === providerId)
    .flatMap((route) => route.quotaPatterns ?? []);
  return [...BUILTIN_QUOTA_PATTERNS, ...COORDINATOR_QUOTA_PATTERNS, ...patterns]
    .some((pattern) => normalized.includes(pattern.toLowerCase()));
}

const COORD_FAILOVER_PREFIX = "coord_failover:";
const COORD_FAILOVER_EPOCH = "coord_failover_epoch";
/** §59.2 п.5: how long a successor may take to finish its first turn. */
export const COORD_FAILOVER_FIRST_TURN_MS = 15 * 60_000;
/** §59.6 п.3: the longest pause between retries of a failed case. */
const COORD_FAILOVER_MAX_PAUSE_MS = 24 * 60 * 60_000;
const DEFAULT_COORD_FAILOVER_COOLDOWN_MINUTES = 30;

/** §5.6 п.1 (r34.24, PLUG-447), §53.4 п.2: does the graph drive the task — a
 * `task_queue` row whose OWN project's effective mode is `strict`. A NULL
 * `project_id` or an unresolvable mode is never `strict`: no borrowing of a
 * project from the payload or the task's delegations, and no falling back
 * to the global `workGraph` setting. */
export function isGraphDrivenTask(
  store: Pick<DelegationStore, "getTask">,
  workGraphMode: ((projectId?: string | null) => string) | undefined,
  taskKey: string,
): boolean {
  if (!workGraphMode) return false;
  const pid = store.getTask(taskKey)?.project_id ?? null;
  if (!pid) return false;
  try {
    return workGraphMode(pid) === "strict";
  } catch {
    return false;
  }
}

export function noteCoordinatorFailoverPolicy(
  store: DelegationStore,
  policy: Policy | null,
  at: number,
  anyEnabled?: boolean,
  anyBroken: boolean = policy === null,
): void {
  const enabled = anyEnabled ?? Boolean(policy?.coordinatorFailover?.enabled);
  if (enabled) {
    store.metaSetIfAbsent(COORD_FAILOVER_EPOCH, String(at));
  } else if (!anyBroken && store.metaGet(COORD_FAILOVER_EPOCH) !== undefined) {
    store.metaDelete(COORD_FAILOVER_EPOCH);
  }
}

type CoordinatorRole = "orchestrator" | "architect";
type CoordinatorSignal = { error?: string; category?: string; status?: number };
type SuccessorFailure =
  "first-turn-quota" | "first-turn-failed" | "first-turn-timeout" | "successor-gone";
type CoordinatorFailoverReason = SuccessorFailure |
  "hourly-limit" | "no-candidate" | "handoff-failed" | "handoff-unconfirmed" | "intermediate-cleanup-failed";
/** §59.6 п.1: the `failed` reasons a later reconcile may retry. */
const RETRYABLE_FAILOVER_REASONS: ReadonlySet<CoordinatorFailoverReason | undefined> = new Set([
  "no-candidate", "handoff-failed",
  "first-turn-quota", "first-turn-failed", "first-turn-timeout", "successor-gone",
] as const);
type SuccessorOutcome = { reason: SuccessorFailure; quota: boolean; text: string; at: number; status?: number };
type FirstTurn =
  | { kind: "ok" }
  | { kind: "wait"; working?: boolean }
  | ({ kind: "bad" } & SuccessorOutcome);
type CoordinatorFailoverState = {
  state: "detected" | "handing-off" | "done" | "blocked" | "failed";
  detectedAt: number;
  at: number;
  fromProvider: string;
  toProvider?: string;
  model?: string;
  effort?: string;
  projectId?: string;
  role?: CoordinatorRole;
  /** custom-roles §8 п.5: the source binding, copied as is. */
  rolePack?: { packId: string; rev: number } | null;
  targetThreadId?: string;
  reason?: CoordinatorFailoverReason;
  selfStopped?: boolean;
  rebound?: ReturnType<DelegationStore["rebindCoordinator"]>;
  // §59.1: optional fields; records of earlier versions do not have them.
  /** `at` of the successor's `bb handoff list` row — the first-turn clock. */
  targetAt?: number;
  /** The successor is rejected, its cleanup is not finished. */
  targetOutcome?: SuccessorOutcome;
  /** The first clean turn is proven, the §5.7 п.7 steps are running. */
  confirmedAt?: number;
  /** The original error, for every candidate and retry of the case. */
  cause?: string;
  skipCandidates?: { provider: string; model?: string }[];
  /** Why the last successor of the current attempt was rejected. */
  lastFailure?: CoordinatorFailoverReason;
  attempts?: number;
  retryAfter?: number;
  /** The owner was already told about this case. */
  notified?: boolean;
};

/** The record without what describes one particular successor. */
function withoutSuccessor(state: CoordinatorFailoverState): CoordinatorFailoverState {
  const {
    toProvider: _provider, model: _model, effort: _effort, targetThreadId: _target,
    targetAt: _at, targetOutcome: _outcome, confirmedAt: _confirmed, reason: _reason, ...rest
  } = state;
  return rest;
}

const isSkippedCandidate = (
  state: CoordinatorFailoverState, candidate: { provider: string; model?: string },
): boolean => (state.skipCandidates ?? []).some((skip) =>
  skip.provider === candidate.provider && skip.model === candidate.model);

/** §59.4 п.2: the record's current candidate is not tried again in this case. */
function skipCurrentCandidate(state: CoordinatorFailoverState): CoordinatorFailoverState["skipCandidates"] {
  const { toProvider, model } = state;
  if (!toProvider || isSkippedCandidate(state, { provider: toProvider, model })) return state.skipCandidates;
  return [...(state.skipCandidates ?? []), { provider: toProvider, ...(model ? { model } : {}) }];
}

/** §59.2 п.5: a finished clean turn older than the newest one of the page. */
function hasEarlierCleanTurn(events: WatchdogThreadEvent[]): boolean {
  let rest = events;
  for (;;) {
    const boundary = rest.findIndex((event) => event.type === "turn/started");
    if (boundary === -1) return false;
    rest = rest.slice(boundary + 1);
    const verdict = turnTailVerdict(rest);
    if ("clean" in verdict && verdict.completed && !verdict.interrupted) return true;
  }
}

/** §61.3 п.2 (PLUG-578): log a failing coordinator read at most once per 10 min per delegation. */
export const COORD_READ_LOG_MS = 10 * 60_000;

export function createWatchdog(deps: WatchdogDeps) {
  const store = deps.store;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? {};
  const t = deps.t ?? T_RU;
  // §53.1 п.3 (PLUG-631): the epoch of the §53 rules, once per database —
  // by the watchdog's clock and regardless of `coordinatorWatchdogEnabled`.
  store.metaSetIfAbsent(STEP_GUARD_META, String(now()));
  /** `system/thread/interrupted` seen in the stream since the latest turn. */
  const interrupted = new Set<number>();
  /** Latest provider/system error per delegation, for `failed` reports;
   * `at` is the event's own time (§52.2 п.1). */
  const lastErrorText = new Map<number, QuotaRefusal>();
  /** §61.3 п.3: last time a non-deleted coordinator read error was logged, by delegation id. */
  const coordReadLogAt = new Map<number, number>();

  const clearMarks = (id: number) => {
    interrupted.delete(id);
    lastErrorText.delete(id);
  };


  /** ADR-0049 п.4: the release-audit reissue hold is written synchronously
   * while the row still owns the active unique-index slot. Terminal outcome
   * is written only after the stop is confirmed (or no successor exists). */
  const markReleaseAuditReissuePending = (
    row: DelegationRow,
    outcome: "stalled" | "quota" | "unavailable" | "failed",
  ): DelegationRow => {
    if (
      row.level === RELEASE_AUDIT_LEVEL &&
      isActive(row.status) &&
      !hasSetupError(row, "coordinator-cancel") &&
      !hasSetupError(row, "audit-input-lost") &&
      !hasSetupError(row, "review-verdict-unreadable") &&
      !hasSetupError(row, "reissue-pending")
    ) {
      store.addSetupError(row.id, "reissue-pending", outcome);
    }
    return store.get(row.id) ?? row;
  };

  const outcomeTerminalStatus = (
    outcome: "stalled" | "quota" | "unavailable" | "failed",
  ): "stalled" | "quota" | "failed" =>
    outcome === "unavailable" ? "stalled" : outcome;

  const finishReleaseAuditWithoutSuccessor = (
    row: DelegationRow,
    outcome: "stalled" | "quota" | "unavailable" | "failed",
    chainReason = "not-reissuable",
  ) => {
    if (
      row.level === RELEASE_AUDIT_LEVEL &&
      hasSetupError(row, "reissue-pending")
    ) {
      // Active rows end the stop-wait hold; terminal pre-spawn rows already
      // have their outcome and this same transactional write removes the
      // marker while giving them the required finished_at terminal stamp.
      store.finalizeChain(row.id, outcomeTerminalStatus(outcome), chainReason, now());
    } else {
      store.clearSetupError(row.id, "reissue-pending");
    }
  };

  const matchesQuota = (text: string, patterns: readonly string[], status?: number): boolean =>
    matchesPatterns(text, patterns) || isEmptyBalance(text, status);

  /**
   * §5.3 `unavailable`: a `thread.start failed` error while no turn ever
   * began, or the error text matching a removed-model pattern. Checked
   * after quota, before `failed`. "No turn began" is either an empty
   * `turn_started_at` or a pending resume (`resume-await` clears only when
   * a real turn starts — an interrupt before the first turn leaves the
   * start failure inside the unavailable gate).
   */
  const isUnavailable = (
    row: DelegationRow,
    text: string,
    patterns: readonly string[],
  ): boolean => {
    const hay = text.toLowerCase();
    if (
      (row.turn_started_at == null || hasSetupError(row, "resume-await")) &&
      hay.includes(THREAD_START_FAILED)
    ) {
      return true;
    }
    return patterns.some((p) => hay.includes(p.toLowerCase()));
  };

  const rowEffectiveProjectId = (row: DelegationRow): string | null =>
    delegationEffectiveProjectId(store, row);

  const loadPolicyForRow = async (
    row: DelegationRow,
  ): Promise<PolicyLoad & Partial<ProjectPolicyLoad>> =>
    deps.loadPolicyForProject
      ? await deps.loadPolicyForProject(rowEffectiveProjectId(row))
      : await deps.loadPolicy();

  /** §41.4 п.3: monitoring/timers fall back to global policy when a project's
   * layer is invalid so running delegations keep their watch windows. */
  const monitoringPolicyForProject = async (
    projectId: string | null | undefined,
    globalPolicyFallback?: Policy | null,
  ): Promise<Policy | null> => {
    if (deps.loadPolicyForProject && projectId) {
      const loaded = await deps
        .loadPolicyForProject(projectId)
        .catch(() => null);
      if (loaded?.policy) return loaded.policy;
    }
    if (globalPolicyFallback !== undefined) return globalPolicyFallback;
    return (await deps.loadPolicy().catch(() => null))?.policy ?? null;
  };

  const monitoringPolicyForRow = async (
    row: DelegationRow,
    globalPolicyFallback?: Policy | null,
  ): Promise<Policy | null> =>
    monitoringPolicyForProject(rowEffectiveProjectId(row), globalPolicyFallback);

  /** Route facts from the live policy, falling back to the stored row. */
  const routeInfo = async (row: DelegationRow) => {
    const load = await loadPolicyForRow(row);
    const projectPolicyInvalid =
      !load.policy &&
      (load.source === "project" ||
        Boolean(load.errors[0]?.path.startsWith("projectConfigs")));
    const effectivePolicy =
      load.policy ??
      (projectPolicyInvalid ? (await deps.loadPolicy()).policy : null);
    const route = findRoute(effectivePolicy, row.route);
    // §2.3 r24 (PLUG-182): a `preset:` one-off is not in the policy
    // routes — a quota burn holds the quota group of every same-provider
    // AND same-model policy route plus the one-off's own name. The
    // `preset list` call is lazy (PLUG-186): only the quota path needs
    // the groups — pattern checks must not pay up to 15s per event.
    let cachedGroups: string[] | undefined;
    const quotaGroups = async (): Promise<string[]> => {
      if (cachedGroups) return cachedGroups;
      if (route) {
        cachedGroups = [quotaGroupOf(route, row.route, effectivePolicy)];
      } else if (row.route.startsWith("preset:")) {
        const models = await presetModelMap(deps.bbCli);
        cachedGroups = quotaGroupsForOneOff(
          effectivePolicy,
          {
            route: row.route,
            provider: row.provider,
            modelId: models.get(row.preset),
          },
          models,
        );
      } else {
        cachedGroups = [canonicalQuotaGroup(row.route, effectivePolicy)];
      }
      return cachedGroups;
    };
    const longPatterns = [
      ...BUILTIN_LONG_QUOTA_PATTERNS,
      ...(route?.longQuotaPatterns ?? []),
    ];
    return {
      load,
      projectPolicyInvalid,
      policy: load.policy,
      monitoringPolicy: effectivePolicy,
      level: load.policy?.levels[row.level],
      route,
      quotaGroups,
      // §52.1 п.3: a long-limit text is a quota outcome by itself.
      patterns: [
        ...BUILTIN_QUOTA_PATTERNS,
        ...EMPTY_BALANCE_PATTERNS,
        ...(route?.quotaPatterns ?? []),
        ...longPatterns,
      ],
      longPatterns,
      unavailablePatterns: [
        ...BUILTIN_UNAVAILABLE_PATTERNS,
        ...(route?.unavailablePatterns ?? []),
      ],
    };
  };

  /** §60.9 п.2: checked next to `isRoleDetached`, before any claim, counter or
   * state write — the mark stays open for whoever keeps the work. */
  const deliveriesHeld = (threadId: string): boolean => deps.deliveriesHeld?.(threadId) === true;

  const notifyCoordinator = async (row: DelegationRow, text: string, opts: { handoffReminder?: boolean } = {}) => {
    if (store.isRoleDetached(row.coordinator_thread_id)) return;
    try {
      // §36.4а HANDOFF п.3 (PLUG-564): a delegation result gets the HANDOFF
      // reminder line when the keepalive decides it is due.
      const decorated = opts.handoffReminder && deps.handoffReminder
        ? deps.handoffReminder(row.coordinator_thread_id, `[orchestrator] ${text}`)
        : { text: `[orchestrator] ${text}`, accepted: () => {} };
      await deps.threads.send({
        threadId: row.coordinator_thread_id,
        mode: "queue-if-active",
        input: [
          { type: "text", text: decorated.text, mentions: [] },
        ],
      });
      decorated.accepted();
    } catch (e) {
      // §61.1 п.3 (PLUG-578): only confirmed deletion detaches a coordinator.
      if (isThreadDeletedError(e)) deps.markCoordinatorGone?.(row.coordinator_thread_id);
      log.warn?.(`orchestrator: notify ${row.coordinator_thread_id}: ${message(e)}`);
    }
  };

  /** §58.2: what the reissue path needs to settle a task's project. */
  const projectDeps = {
    store,
    bbCli: deps.bbCli,
    log,
    now,
    sleep: deps.sleep,
    t,
    notifyCoordinator: async (threadId: string, text: string): Promise<void> => {
      if (store.isRoleDetached(threadId)) throw new Error("coordinator role is detached");
      await deps.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: `[orchestrator] ${text}`, mentions: [] }],
      });
    },
  };

  /** §43.3 п.5 (PLUG-553): detached coordinator gets `off` so BB never delivers child completion to it. */
  const desiredParentNotify = (row: DelegationRow) =>
    store.isRoleDetached(row.coordinator_thread_id)
      ? "off"
      : expectedParentNotify(row.level);

  const commentOnTask = async (row: DelegationRow, text: string) => {
    try {
      await runChecked(deps.bbCli, [
        "tasks",
        "comment",
        row.task_key,
        "--body",
        text,
      ]);
    } catch (e) {
      log.warn?.(`orchestrator: comment on ${row.task_key}: ${message(e)}`);
    }
  };

  /** §5.3 `interrupted`: nudge the executor to resume its task. */
  const sendToExecutor = async (row: DelegationRow, text: string) => {
    if (!row.thread_id) return false;
    try {
      await deps.threads.send({
        threadId: row.thread_id,
        mode: "queue-if-active",
        input: [
          { type: "text", text: `[orchestrator] ${text}`, mentions: [] },
        ],
      });
      return true;
    } catch (e) {
      const msg = `resume send failed: ${message(e)}`;
      store.addSetupError(row.id, "resume-send", msg);
      log.warn?.(`orchestrator: resume to ${row.thread_id}: ${message(e)}`);
      return false;
    }
  };

  /**
   * Watchdog report to the coordinator and the task. §36.4а HANDOFF п.3
   * (PLUG-564): only a delegation result (`result: true` — the failure
   * report and the retry exhaustion) may carry the HANDOFF reminder.
   */
  const report = async (row: DelegationRow, text: string, opts: { result?: boolean } = {}) => {
    await notifyCoordinator(row, text, { handoffReminder: opts.result === true });
    await commentOnTask(row, text);
  };

  /**
   * §17.2 (e2e 4): `bb thread update --parent-notifications <off|auto>` —
   * the quiet stop mutes BB's own «child interrupted» notice around the
   * stop so the coordinator does not get a second outcome message.
   */
  const setParentNotify = async (
    threadId: string,
    mode: "off" | "auto",
  ): Promise<boolean> => {
    try {
      await runChecked(deps.bbCli, [
        "thread",
        "update",
        threadId,
        "--parent-notifications",
        mode,
      ]);
      return true;
    } catch (e) {
      log.warn?.(
        `orchestrator: parent-notifications ${mode} ${threadId}: ${message(e)}`,
      );
      return false;
    }
  };

  const hasSetupError = (row: DelegationRow, step: string) => {
    try {
      const parsed = JSON.parse(row.setup_errors) as { step?: string }[];
      return Array.isArray(parsed) && parsed.some((e) => e?.step === step);
    } catch {
      return false;
    }
  };
  /** §33.0 п.5–6: the row ended on a zero-leak refusal of the gate
   * (`sandbox-not-implemented`, `sandbox-unavailable` or the gate's
   * `route-unavailable`) — never reissued. */
  const hasZeroLeakRefusal = (row: DelegationRow) => {
    try {
      const parsed = JSON.parse(row.setup_errors) as { step?: string; message?: string }[];
      return Array.isArray(parsed) && parsed.some((e) => {
        if (
          e?.step === "sandbox-not-implemented" ||
          e?.step === "sandbox-unavailable" ||
          e?.step === "public-egress-blocked"
        ) return true;
        if (e?.step !== "route-unavailable" || typeof e.message !== "string") return false;
        try {
          return isZeroLeakRefusal({ code: e.step, ...(JSON.parse(e.message) as object) });
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  };

  /**
   * §16.1: the thread's pending BB auto-retry rows are cancelled before
   * an own stop or reissue — an uncancelled retry would lift the thread
   * back. Returns true when the queue is provably empty (or absent);
   * an error string when the status read or the cancel failed.
   */
  const ensureRetryCancelled = async (
    row: DelegationRow,
  ): Promise<true | string> => {
    if (!deps.providerRetry || !row.thread_id) return true;
    const res = await cancelProviderRetries(
      deps.providerRetry,
      row.thread_id,
    );
    if (res === true && hasSetupError(row, "provider-retry-pending")) {
      store.clearSetupError(row.id, "provider-retry-pending");
    }
    return res;
  };

  /** ADR-0049/§16.1: drain the thread message queue row-by-row. BB has
   * no bulk delete; every row is removed by its exact queuedMessageId and
   * the queue is then re-read. An unreadable or still non-empty queue is
   * never treated as empty. `missingMeansEmpty` lets an already deleted
   * thread count as drained when BB answers not-found. */
  const drainQueuedMessages = async (
    threadId: string,
    missingMeansEmpty = false,
  ): Promise<true | string> => {
    const queue = deps.threads.queuedMessages;
    const isMissing = (e: unknown) =>
      /not.?found|does not exist|deleted|archiv/i.test(message(e));
    let rows: unknown[];
    try {
      rows = await queue.list({ threadId });
    } catch (e) {
      if (missingMeansEmpty && isMissing(e)) return true;
      return `queuedMessages.list: ${message(e)}`;
    }
    if (rows.length > 0 && !queue.delete) {
      return "queuedMessages.delete unavailable";
    }
    for (const entry of rows) {
      const id = (entry as { id?: unknown })?.id;
      if (typeof id !== "string" || !id) {
        return "queuedMessages.list: row without id";
      }
      try {
        await queue.delete!({ threadId, queuedMessageId: id });
      } catch (e) {
        if (!(missingMeansEmpty && isMissing(e))) {
          return `queuedMessages.delete ${id}: ${message(e)}`;
        }
      }
    }
    try {
      rows = await queue.list({ threadId });
    } catch (e) {
      if (missingMeansEmpty && isMissing(e)) return true;
      return `queuedMessages re-read: ${message(e)}`;
    }
    return rows.length === 0
      ? true
      : `queuedMessages: queue still non-empty (${rows.length})`;
  };

  /**
   * §16.1 — the FIRST check of every outcome entry point: a pending BB
   * provider-retry row means the thread's "failure" is a queued automatic
   * retry, not an outcome. The delegation stays `running` (a premature
   * `failed` revives — the queued retry owes the thread a turn, §16.2)
   * and carries `provider-retry-pending`. Returns true when NO outcome
   * may be decided now — a retry is pending, or the queue could not be
   * read (unreadable is not "empty", same rule as the journal §5.1 rev 18).
   */
  const retryBlocksOutcome = async (
    row: DelegationRow,
  ): Promise<boolean> => {
    if (!deps.providerRetry || !row.thread_id) return false;
    let pending: unknown[];
    try {
      pending = await deps.providerRetry.pending(row.thread_id);
    } catch (e) {
      log.warn?.(
        `orchestrator: provider-retry status ${row.thread_id}: ${message(e)}`,
      );
      return true; // defer — the next pass re-checks
    }
    if (pending.length === 0) {
      if (hasSetupError(row, "provider-retry-pending")) {
        store.clearSetupError(row.id, "provider-retry-pending");
      }
      return false;
    }
    if (!hasSetupError(row, "provider-retry-pending")) {
      store.addSetupError(row.id, "provider-retry-pending", "auto-retry queued");
    }
    if (row.status === "failed") {
      // §16.2/PLUG-184: only the task's LAST round may revive — a queued
      // retry on a superseded executor must not lift it back. The
      // active-sibling check runs inside revive()'s transaction so the
      // partial unique index cannot trip mid-handler.
      if (
        store.hasNewerForTask(row.task_key, row.id) ||
        !store.revive(row.id)
      ) {
        const err = await ensureRetryCancelled(row);
        if (err !== true) {
          log.warn?.(
            `orchestrator: auto-retry cancel on superseded ${row.thread_id}: ${err}`,
          );
        }
      }
    }
    log.info?.(
      `orchestrator: delegation #${row.id} — provider-retry pending, stays running`,
    );
    return true;
  };

  /**
   * §5.4 rev 13: a reissue is allowed only after the old executor is
   * confirmed stopped — §16.1 cancels the thread's own auto-retry rows
   * first, `threads.stop` answered without an error AND the thread read
   * back `idle`/`error` (§16.5: only those two confirm an own stop).
   * Returns true when confirmed; on failure the `watchdog-stop` setup
   * error marks the row for the §7 retry.
   */
  const confirmStop = async (row: DelegationRow): Promise<boolean> => {
    const fail = async (why: string) => {
      const msg = `stop not confirmed: ${why}`;
      if (!hasSetupError(row, "watchdog-stop")) {
        store.addSetupError(row.id, "watchdog-stop", msg);
      }
      log.warn?.(`orchestrator: delegation #${row.id} ${msg}`);
      return false;
    };
    if (!row.thread_id) return true;
    // §16.1 unified automaton: drain the user/agent message queue and
    // BB's provider-retry queue BEFORE the stop request. Either failure
    // means the stop is not confirmed and the §7 pass retries the whole
    // sequence — no successor may be inserted on partial cleanup.
    const cancelled = await ensureRetryCancelled(row);
    if (cancelled !== true) return fail(cancelled);
    const drained = await drainQueuedMessages(row.thread_id);
    if (drained !== true) return fail(drained);
    // §7.3 п.3 (PLUG-487, Б1): for a fenced remote delegation (60 s barrier
    // elapsed, proven sandboxBootId change, or worker confirmed fenced:true),
    // server-side retries/queues are cleared above & below, `threads.stop` runs
    // best-effort, and stop is mathematically confirmed by lease fencing
    // (avoiding a permanent `watchdog-stop` deadlock on an offline host).
    const curForRemote = store.get(row.id) ?? row;
    const isFencedRemote =
      isRemoteDelegationRow(curForRemote) &&
      (hasSetupError(curForRemote, "remote-lease-fenced") ||
        (() => {
          const ep = store.getRemoteEpoch(curForRemote.task_key);
          return (
            ep != null &&
            (ep.active_delegation_id !== curForRemote.id ||
              ep.active_epoch !== curForRemote.remote_epoch)
          );
        })());
    if (isFencedRemote) {
      try {
        await deps.threads.stop({ threadId: row.thread_id });
      } catch (e) {
        log.warn?.(
          `orchestrator: best-effort threads.stop for fenced remote #${row.id}: ${message(e)}`,
        );
      }
      const retriesAfter = await ensureRetryCancelled(row);
      if (retriesAfter !== true) return fail(retriesAfter);
      const queueAfter = await drainQueuedMessages(row.thread_id, true);
      if (queueAfter !== true) return fail(queueAfter);
      return true;
    }
    try {
      await deps.threads.stop({ threadId: row.thread_id });
    } catch (e) {
      // A thread that no longer exists may be confirmed by the control
      // read below; every other stop failure is retried.
      if (!/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
        return fail(`threads.stop: ${message(e)}`);
      }
    }
    let thread: WatchdogThreadDto | null;
    try {
      thread = await getThread(row.thread_id);
    } catch (e) {
      if (!/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
        return fail(`threads.get: ${message(e)}`);
      }
      thread = null;
    }
    // §16.5: only `idle`/`error` (or a gone thread) confirms the stop —
    // `stopping`/`active`/anything else is retried by the §7 pass.
    const inactive =
      !thread ||
      thread.deletedAt != null ||
      thread.archivedAt != null ||
      thread.status === "idle" ||
      thread.status === "error";
    if (!inactive) {
      return fail(`thread status is ${thread?.status ?? "?"}, not stopped`);
    }
    // Post-stop control read: provider retry and message queue must both
    // be empty at the same confirmation point. Anything unreadable or
    // non-empty leaves watchdog-stop pending; no reissue successor is
    // inserted on an unconfirmed stop.
    const retriesAfter = await ensureRetryCancelled(row);
    if (retriesAfter !== true) return fail(retriesAfter);
    const queueAfter = await drainQueuedMessages(row.thread_id, true);
    if (queueAfter !== true) return fail(queueAfter);
    return true;
  };

  // ── Outcomes (§5.3, §5.4) ────────────────────────────────────────────

  /**
   * §5.4: rows whose reissue decision is being made by a live path right
   * now (ref-counted: `afterOutcomeStatus` nests `outcomeAndMaybeReissue`).
   * The `reissue-decision-pending` reconcile pass skips them — the marker
   * is already in the row while the live path awaits the stop, and a
   * second decision would send a duplicate coordinator message.
   */
  const decisionInFlight = new Map<number, number>();
  const withDecision = async <R>(id: number, fn: () => Promise<R>): Promise<R> => {
    decisionInFlight.set(id, (decisionInFlight.get(id) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const n = (decisionInFlight.get(id) ?? 1) - 1;
      if (n > 0) decisionInFlight.set(id, n);
      else decisionInFlight.delete(id);
    }
  };

  /** §5.4: report the outcome, and auto-reissue when the level allows. */
  const outcomeAndMaybeReissue = (
    row: DelegationRow,
    outcome: "stalled" | "quota" | "unavailable" | "failed",
    detail: string,
    /** §58.6 п.5: the tracker's answer already read for this waiting row. */
    knownProject?: TaskProjectOutcome,
  ) => withDecision(row.id, () => outcomeAndMaybeReissueInner(row, outcome, detail, knownProject));

  const outcomeAndMaybeReissueInner = async (
    row: DelegationRow,
    outcome: "stalled" | "quota" | "unavailable" | "failed",
    detail: string,
    knownProject?: TaskProjectOutcome,
  ) => {
    if (hasZeroLeakRefusal(store.get(row.id) ?? row)) return;
    // ADR-0049 п.4: a release-audit row entering the reissue decision
    // carries `reissue-pending` BEFORE the first await — the release
    // pump treats the marked terminal row as still active, so a crash
    // or a failed successor insert never drops the release mid-chain.
    // store.reissue strips the marker in the same transaction as the
    // successor insert.
    row = markReleaseAuditReissuePending(row, outcome);
    // §43.3 п.4 (PLUG-553): do not spawn reissue children under a detached
    // coordinator — keep the pending marker so it resumes after rebind.
    const latestForReissue = store.get(row.id) ?? row;
    if (store.isRoleDetached(latestForReissue.coordinator_thread_id)) return;
    let info = await routeInfo(row);
    const outcomeText =
      outcome === "stalled"
        ? t("wd.stalled")
        : outcome === "unavailable"
          ? detail
            ? t("wd.unavailableDetail", { detail: detail.slice(0, 120) })
            : t("wd.unavailable")
          : outcome === "failed"
            ? detail
              ? t("wd.failedDetail", { detail: detail.slice(0, 120) })
              : t("wd.failed")
            : detail
              ? t("wd.quotaDetail", { detail: detail.slice(0, 120) })
              : t("wd.quota");
    // §16.1: no reissue while the thread's own auto-retry is uncancelled
    // — the queued retry would lift the reissued-away thread back. A
    // cancel failure is a stop-not-confirmed: the §7 retry loop covers
    // it and the coordinator hears about it exactly once.
    const cancelled = await ensureRetryCancelled(row);
    if (cancelled !== true) {
      const current = store.get(row.id) ?? row;
      if (!hasSetupError(current, "watchdog-stop")) {
        store.addSetupError(
          row.id,
          "watchdog-stop",
          t("wd.stopNotConfirmed", { cancelled }),
        );
      }
      if (!hasSetupError(current, "watchdog-stop-reported")) {
        store.addSetupError(row.id, "watchdog-stop-reported", "coordinator notified");
        await report(
          row,
          t("wd.cancelRetryFailed", {
            outcome: outcomeText,
            task: row.task_key,
            route: row.route,
            cancelled,
          }),
        );
      }
      return;
    }
    // §41.4 п.3: reissue / fallback refuses with `project-policy-invalid` when
    // the row's project layer is invalid (monitoring stayed on global timing).
    const refuseInvalidPolicy = async () => {
      const refusal = policyLoadRefusalError(info.load, t);
      store.finalizeChain(
        row.id,
        outcomeTerminalStatus(outcome),
        "not-reissuable",
        now(),
      );
      await report(
        row,
        t("wd.reissueRefused", {
          outcome: outcomeText,
          task: row.task_key,
          next: "—",
          error: refusal.message,
        }),
      );
    };
    if (info.projectPolicyInvalid) {
      await refuseInvalidPolicy();
      return;
    }
    // Zero-Leak §3.2 п.3 + §49.3 п.2: confirm task project only when reissue
    // is actually eligible (`autoFallback` on and not excluded by setup errors).
    let nextName: string | undefined;
    let nextRoute: PolicyRoute | undefined;
    let nextSnapshot: PresetSnapshot | undefined;
    let admissionError: OrchestratorError | undefined;
    let context: Awaited<ReturnType<typeof delegationAdmissionContext>> | undefined;
    let skippedPublicUnavailable = false;
    const reissueEligible = () =>
      Boolean(info.level?.autoFallback && info.policy) &&
      !hasSetupError(row, "audit-input-lost") &&
      !hasSetupError(row, "review-verdict-unreadable") &&
      !hasSetupError(row, "result-base-missing-opt-out");
    let taskProject: TaskProjectOutcome | undefined;
    if (row.level !== RELEASE_AUDIT_LEVEL && reissueEligible()) {
      taskProject =
        knownProject ??
        (await confirmTaskProject(deps.bbCli, row.task_key, { store, log, now, sleep: deps.sleep }));
      if (taskProject.status !== "unavailable") store.endTaskProjectWait(row.id, now());
      if (taskProject.status === "confirmed" || taskProject.status === "unlinked") {
        // §58.7 п.2: move first — the row, the policy and the chain below are
        // the tracker project's.
        const settled = await settleTaskProject(projectDeps, {
          taskKey: row.task_key,
          caller: "watchdog",
          outcome: taskProject,
        });
        if (settled.moved) {
          row = store.get(row.id) ?? row;
          info = await routeInfo(row);
          if (info.projectPolicyInvalid) {
            await refuseInvalidPolicy();
            return;
          }
        }
      }
    }
    if (reissueEligible() && info.level && info.policy) {
      const { level, policy } = info;
      context = await delegationAdmissionContext(
        row,
        {
          store,
          bbCli: deps.bbCli,
          cmd: deps.cmd,
          resolveRepoRoot: deps.resolveRepoRoot,
          log,
          now,
          sleep: deps.sleep,
        },
        undefined,
        taskProject,
        { forReissue: true },
      );
      // §49.3 п.2ж: `task_not_found` is a definitive answer — close the chain
      // immediately without trying any route, without commenting on the task,
      // and without recording `task-project.*` events.
      if (context.taskProject?.status === "not-found") {
        const notFoundErr = taskNotFoundError(row.task_key, "watchdog", t);
        const recorded = store.inTransaction(() => {
          const current = store.get(row.id);
          if (
            !current ||
            hasSetupError(current, notFoundErr.code) ||
            hasSetupError(current, "coordinator-cancel") ||
            hasSetupError(current, "coordinator-cancel-pending")
          ) {
            return false;
          }
          store.setSetupError(
            row.id,
            notFoundErr.code,
            JSON.stringify({
              message: notFoundErr.message,
              hint: notFoundErr.hint,
            }),
          );
          store.finalizeChain(
            current.id,
            outcomeTerminalStatus(outcome),
            "not-reissuable",
            now(),
          );
          return true;
        });
        if (recorded) {
          await notifyCoordinator(row, formatWatchdogTaskProjectLine(notFoundErr));
        }
        return;
      }
      // §5.4 rev 13 + §16.8/§2.3 (PLUG-182): for a natural chain route the
      // candidates are the routes AFTER the current one (only routes an
      // auto-reissue already used are excluded — `reissue_of IS NOT
      // NULL`). An explicit --route/--preset delegation restarts from the
      // chain's beginning and skips every route this task already ran on.
      // Zero-Leak §3.2 п.1 / Б4: only QUOTA holds filter candidates here. A
      // `sandbox` hold is decided by the gate below AFTER a live probe of this
      // attempt has re-synced it (`launchZeroLeakInputs` → `sandboxAdmission`),
      // so a recovered bwrap lifts the old hold on this very attempt.
      const held = store.heldGroups(now(), "quota");
      const canonHeld = new Set(
        [...held].map((h) => canonicalQuotaGroup(h, policy)),
      );
      const unavailable = new Set(info.load.unavailableRoutes);
      const matchRoute = (a: string, b: string) =>
        a === b ||
        canonicalRouteName(a, policy) ===
          canonicalRouteName(b, policy);
      const idx = level.chain.findIndex((c) => matchRoute(c, row.route));
      const restart = idx === -1 || row.explicit_route !== 0;
      const baseCandidates = restart
        ? level.chain
        : level.chain.slice(idx + 1);
      // §7.3 п.3 (PLUG-487, Н4): when a remote worker node failed due to
      // infrastructure loss (`remote-lease-failover`), permit at most ONE
      // reissue on the same route (before `chain.slice(idx + 1)`) so
      // single-route levels / last-chain routes can move to another healthy
      // worker or primary server instead of ending in `chain-exhausted`.
      const candidates =
        !restart && hasSetupError(row, "remote-lease-failover")
          ? [row.route, ...baseCandidates]
          : baseCandidates;
      // §17.2 (мелко 4): «один маршрут — один перевыпуск» считается в
      // пределах ЗАХОДА — со второго захода сработавшие маршруты снова
      // доступны резерву; то же для маршрутов, уже пройденных задачей
      // при явном --route/--preset.
      // §17.2 r26 (PLUG-211 С2/мелко 2): «в пределах захода» means the
      // reissue CHAIN — review and release-audit dispatches share the
      // round-number space but form their own chains, so their reserve
      // counts separately and never eats the executor round's budget.
      const used = restart
        ? store.chainUsedRoutes(row)
        : store.chainUsedRoutes(row, { reissuesOnly: true });
      const namesOf = (name: string) =>
        routeNameChain(name, policy.routeAliases);
      const isUsed = (name: string) =>
        namesOf(name).some((n) => used.has(n));
      const isUnavailable = (name: string) =>
        namesOf(name).some((n) => unavailable.has(n));
      // §64.3 п.6: one assessment per delegation, only when the choice reaches
      // a guarded route; §64.4 п.1: a refused packet closes every `public`.
      let allPublicClosed = false;
      const verdict = lazyRowVerdict(
        row,
        { policy, diffs: () => collectTaskDiffs(deps.cmd, context?.diffs ?? []) },
        store,
        async () => publicPacketDeps(
          { store, bbCli: deps.bbCli, cmd: deps.cmd, log, publicEgress: deps.publicEgress },
          await deps.resolveRepoRoot?.(row).catch(() => undefined),
        ),
      );
      const pinnedReview = attachPublicReview(row.attach);
      for (const name of candidates) {
        const r = findRoute(policy, name);
        if (!r || isUsed(name) || isUnavailable(name)) continue;
        // §64.7 п.6: a public result is reviewed by a static provider only.
        if (pinnedReview && !isStaticReviewProvider(r.provider)) continue;
        const qg = quotaGroupOf(r, name, policy);
        // §5.2 holds sit on quota groups, §5.3 `unavailable` on route
        // names — a candidate is out when either is held.
        if (
          namesOf(name).some((n) => held.has(n)) ||
          held.has(qg) ||
          canonHeld.has(qg)
        ) {
          continue;
        }
        const resolved = resolvePolicyRoute(policy, name);
        const target = resolved ?? { name, route: r };
        try {
          const snapshot = await readPresetSnapshotForAdmission(deps.bbCli, target.route.preset, t);
          assertVerifiedPresetForRoute(target.name, target.route, snapshot, t);
          const launch = await launchZeroLeakInputs(
            context, policy, { store, cmd: deps.cmd, now }, target.name, target.route,
          );
          const { gate: guarded } = await guardedGateInputs({
            row, route: target.route, routeName: target.name, preset: snapshot, policy,
            projectId: context.projectId,
            unconfirmedRepository: context.unconfirmedRepository,
            levelRole: levelRole(policy, row.level),
            workGraphStrict: deps.workGraphMode?.(context.reissueProjectId ?? rowEffectiveProjectId(row)) === "strict",
            allPublicClosed,
            verdict,
          }, { store, publicEgress: deps.publicEgress, now });
          const gate = zeroLeakGate({
            ...context, route: target.route, routeName: target.name, policy, ...launch, ...guarded,
          }, t);
          if (!gate.allowed) {
            if (
              context.taskProject?.status === "unavailable" &&
              effectiveRouteTrust(target.route).trust === "public"
            ) {
              skippedPublicUnavailable = true;
            } else if (!allPublicClosed) {
              admissionError = gate.error;
            }
            // The refusal that closed the public routes stays the reported one.
            if (gate.details.closesAllPublic === true) allPublicClosed = true;
            continue;
          }
          nextName = target.name;
          nextRoute = target.route;
          nextSnapshot = snapshot;
        } catch (e) {
          if (!(e instanceof OrchestratorError)) throw e;
          admissionError ??= e;
          if (pinnedReview) continue;
        }
        break;
      }
      // Whatever kept each of them out, no other route may take the review.
      if (pinnedReview && !nextName && candidates.length) admissionError = publicReviewRouteUnavailable(t, candidates);
    }
    if (nextName && nextRoute && context) {
      const role = levelRole(info.policy, row.level);
      const taskRow = store.getTask(row.task_key);
      // §49.3 п.2з: derive reissue row project via `workingTaskProject`
      // (already computed once inside `delegationAdmissionContext({ forReissue: true })`).
      let effectivePid: string | null;
      let confirmedForDispatch: ConfirmedTaskProject | undefined;
      if (row.level === RELEASE_AUDIT_LEVEL) {
        effectivePid = context.projectId;
      } else {
        effectivePid = context.reissueProjectId ?? null;
        if (
          context.taskProject?.status === "confirmed" ||
          context.taskProject?.status === "unlinked"
        ) {
          confirmedForDispatch = context.taskProject;
        } else {
          if (context.taskProject?.status === "unavailable") {
            log.warn?.(
              `orchestrator: task ${row.task_key} project unavailable during reissue route selection (${context.taskProject.reason}, attempts=${context.taskProject.attempts}, elapsedMs=${context.taskProject.elapsedMs}); continuing to route ${nextName}`,
            );
          }
          confirmedForDispatch = undefined;
        }
      }
      if (
        !isSpecGateExempt({
          noCode: Boolean(row.no_code),
          role,
          level: row.level,
          policy: info.policy,
        })
      ) {
        const mode = deps.workGraphMode?.(effectivePid) as
          | WorkGraphMode
          | undefined;
        const proj = effectivePid && deps.resolveProject
          ? await Promise.resolve(deps.resolveProject(effectivePid)).catch(() => null)
          : (deps.project ?? null);
        const enforced = isSpecBeforeCodeEnforced({
          workGraphMode: mode,
          policy: info.policy,
          project: proj,
        });
        if (enforced) {
          const contract = resolveTaskSpecContract(row.task_key, store, null, {
            workGraphMode: mode,
            task: taskRow,
          });
          if (!contract || !contract.approvalId || !contract.approvalId.startsWith("appr:")) {
            const errMsg = `spec-gate-violation: задача ${row.task_key} не имеет согласованного договора спецификации`;
            store.addSetupError(row.id, "spec-before-code-gate", errMsg);
            store.finalizeChain(
              row.id,
              outcomeTerminalStatus(outcome),
              "not-reissuable",
              now(),
            );
            await report(
              row,
              t("wd.reissueRefused", {
                outcome: outcomeText,
                task: row.task_key,
                next: nextName,
                error: errMsg,
              }),
            );
            return;
          }
        }
      }

      if (row.level === RELEASE_AUDIT_LEVEL) {
        const rootId = store.reissueChainRootId(row);
        const auditRelease = store.auditingReleaseByAuditRoot(rootId);
        if (!auditRelease) {
          // docs/specs/orchestrator.md:284 и ADR-0049 п.5:
          // Своей выкладки в auditing нет (отказ по таймауту, отклонена, отменена, или в auditing
          // только другая выкладка той же задачи) → перевыпуска нет: раздача остаётся в своём исходе
          // (stalled/quota/failed), метка reissue-pending снимается, строки координатору и комментария нет —
          // конечный исход выкладки он уже получил одной строкой (release §2 п.5).
          finishReleaseAuditWithoutSuccessor(row, outcome);
          return;
        }
        const current = store.get(row.id);
        if (!current || !hasSetupError(current, "reissue-pending") ||
            hasSetupError(current, "coordinator-cancel") ||
            hasSetupError(current, "coordinator-cancel-pending")) return;
        if (!readReleaseAuditInput(store, current, t)) {
          store.inTransaction(() => {
            store.setSetupError(current.id, "audit-input-lost", t("rel.auditInputLost"));
            store.markFailedFinal(current.id, "excluded:audit-input-lost", now());
          });
          return;
        }
      }
      // §5.4 rev 15: the task may already carry an active delegation (the
      // coordinator re-delegated manually while the stop retried) — the
      // unique index then refuses the insert; the row keeps its outcome
      // status and the coordinator hears about it exactly once.
      let fresh: DelegationRow | undefined;
      try {
        fresh = store.reissue(row.id, {
          route: nextName,
          preset: nextRoute.preset,
          provider: nextRoute.provider,
          projectId: effectivePid,
          presetSnapshot: nextSnapshot,
        });
      } catch (e) {
        const current = store.get(row.id) ?? row;
        // ADR-0049: the insert itself failed — no successor is coming,
        // the hold must end so the pump can finish the release.
        store.finalizeChain(
          row.id,
          outcomeTerminalStatus(outcome),
          "manual-active",
          now(),
        );
        if (!hasSetupError(current, "reissue-conflict")) {
          store.addSetupError(row.id, "reissue-conflict", message(e));
          await report(
            row,
            t("wd.reissueConflict", {
              outcome: outcomeText,
              task: row.task_key,
              route: row.route,
            }),
          );
        }
        return;
      }
      if (fresh) {
        try {
          const res = await deps.dispatch(fresh, {
            onDispatchFailure: "fail",
            from: fresh.continue_from ?? undefined,
            auditRootDelegationId: row.level === RELEASE_AUDIT_LEVEL ? store.reissueChainRootId(fresh) : undefined,
            ...(confirmedForDispatch ? { confirmedProject: confirmedForDispatch } : {}),
          });
          // §58.6 п.6: a short silence is not the coordinator's concern; the
          // start is reported when the waiting row gets its thread.
          if (res.status === "queued" && store.taskProjectWait(store.get(fresh.id) ?? fresh)) return;
          await report(
            row,
            t("wd.reissued", {
              outcome: outcomeText,
              task: row.task_key,
              route: row.route,
              next: nextName,
              thread: res.threadId ?? "—",
            }),
          );
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (isZeroLeakRefusal(e) || code === "spawn-schema-rejected" || code === "audit-input-lost") return;
          // §49.3 п.2ж: an explicit tracker refusal closes the chain without
          // route hold or unavailable-pattern classification.
          if (code === "task-not-found") {
            await notifyCoordinator(row, formatWatchdogTaskProjectLine(e as OrchestratorError));
            return;
          }
          if (
            code === "dispatch-failed" &&
            (await dispatchRefusalIsUnavailable(fresh, message(e)))
          ) {
            return;
          }
          if (
            code === "dispatch-failed" &&
            fresh.level === RELEASE_AUDIT_LEVEL &&
            hasSetupError(store.get(fresh.id) ?? fresh, "reissue-pending")
          ) {
            // A pre-spawn refusal that is not the removed-model case ends
            // the chain: the atomic hold written by refuseDispatch is not a
            // reason to keep the release auditing until timeout.
            finishReleaseAuditWithoutSuccessor(
              store.get(fresh.id) ?? fresh,
              "failed",
            );
          }
          // §2.3 r34.17 (PLUG-438): a `devin-preset-contract` refusal is a
          // dispatch refusal by contract, not a failure — reported as
          // `wd.reissueRefused`, never held as an unavailable route.
          await report(
            row,
            code === "dispatch-failed" || code === DEVIN_PRESET_CONTRACT
              ? t("wd.reissueRefused", {
                  outcome: outcomeText,
                  task: row.task_key,
                  next: nextName,
                  error: message(e),
                })
              : t("wd.reissueFailed", {
                  outcome: outcomeText,
                  task: row.task_key,
                  next: nextName,
                  error: message(e),
                }),
          );
        }
        return;
      }
    }
    if (row.level === RELEASE_AUDIT_LEVEL) {
      const rootId = store.reissueChainRootId(row);
      const auditRelease = store.auditingReleaseByAuditRoot(rootId);
      if (!auditRelease) {
        // docs/specs/orchestrator.md:284 и ADR-0049 п.5:
        // Своей выкладки в auditing нет (отказ по таймауту, отклонена, отменена, или в auditing
        // только другая выкладка той же задачи) → перевыпуска нет: раздача остаётся в своём исходе
        // (stalled/quota/failed), метка reissue-pending снимается, строки координатору и комментария нет —
        // конечный исход выкладки он уже получил одной строкой (release §2 п.5).
        finishReleaseAuditWithoutSuccessor(row, outcome);
        return;
      }
    }
    // §58.6 п.1: only `public` was left and the tracker is silent — the row
    // keeps its outcome and its undecided mark, the next tick decides anew.
    if (skippedPublicUnavailable && context?.taskProject?.status === "unavailable") {
      const silent = context.taskProject;
      if (store.waitForTaskProject(row.id, now())?.started) {
        recordTaskProjectUnavailable(
          store,
          {
            taskKey: row.task_key,
            reason: silent.reason,
            attempts: silent.attempts,
            elapsedMs: silent.elapsedMs,
            caller: "watchdog",
          },
          now(),
        );
      }
      return;
    }
    if (admissionError) {
      const error = admissionError;
      const recorded = store.inTransaction(() => {
        const current = store.get(row.id);
        if (!current || hasSetupError(current, error.code) ||
            hasSetupError(current, "coordinator-cancel") ||
            hasSetupError(current, "coordinator-cancel-pending")) return false;
        store.setSetupError(row.id, error.code, JSON.stringify({
          message: error.message, hint: error.hint, details: error.details,
        }));
        store.finalizeChain(
          current.id,
          outcomeTerminalStatus(outcome),
          "not-reissuable",
          now(),
        );
        return true;
      });
      if (recorded && (row.level !== RELEASE_AUDIT_LEVEL || !isZeroLeakRefusal(error))) {
        await report(row, `${error.code}: ${error.message}`);
      }
      return;
    }
    const reason = !info.level?.autoFallback
      ? t("wd.noAutoFallback")
      : nextName
        ? t("wd.rowGone")
        : t("wd.noRoute");
    const chainReason = !info.level?.autoFallback
      ? "auto-fallback-off"
      : hasSetupError(row, "audit-input-lost")
        ? "excluded:audit-input-lost"
        : hasSetupError(row, "review-verdict-unreadable")
          ? "excluded:review-verdict-unreadable"
          : hasSetupError(row, "result-base-missing-opt-out")
          ? "excluded:result-base-missing-opt-out"
          : !nextName
            ? "no-next-route"
            : "not-reissuable";
    // ADR-0049: no successor will be inserted (refused, no route, row
    // gone) — the hold ends here; the pump reads the terminal outcome.
    store.finalizeChain(
      row.id,
      outcomeTerminalStatus(outcome),
      chainReason,
      now(),
    );
    await report(
      row,
      t("wd.reissueCoordinator", {
        outcome: outcomeText,
        task: row.task_key,
        route: row.route,
        reason,
      }),
    );
  };

  /**
   * §5.4 rev 13: without a confirmed stop there is no reissue — the status
   * stands, the coordinator hears about it once, and the §7 reconcile
   * retries the stop (rows with a `watchdog-stop` setup error).
   */
  const afterOutcomeStatus = (
    row: DelegationRow,
    outcome: "stalled" | "quota" | "failed",
    detail: string,
  ) => withDecision(row.id, () => afterOutcomeStatusInner(row, outcome, detail));

  const afterOutcomeStatusInner = async (
    row: DelegationRow,
    outcome: "stalled" | "quota" | "failed",
    detail: string,
  ) => {
    // §64.5 п.1: the token ends with the round, before the stop is confirmed.
    await cleanupActivePublicRound(deps.publicEgress, row.id);
    // §7: the outcome reason outlives the stop retry — the reissue report
    // needs it after `watchdog-stop` is already cleared.
    if (detail) store.addSetupError(row.id, "outcome-detail", detail);
    const outcomeText =
      outcome === "stalled"
        ? t("wd.stalled")
        : outcome === "failed"
          ? detail
            ? t("wd.failedDetail", { detail: detail.slice(0, 120) })
            : t("wd.failed")
          : detail
            ? t("wd.quotaDetail", { detail: detail.slice(0, 120) })
            : t("wd.quota");
    row = markReleaseAuditReissuePending(row, outcome);
    if (await confirmStop(row)) {
      await outcomeAndMaybeReissue(row, outcome, detail);
      return;
    }
    // Message the coordinator once; the reconcile retry is silent. For
    // release-audit the active row keeps the unique index under
    // reissue-pending and the stop failure stays in the plugin log only.
    if (row.level === RELEASE_AUDIT_LEVEL) return;
    const current = store.get(row.id) ?? row;
    if (!hasSetupError(current, "watchdog-stop-reported")) {
      store.addSetupError(row.id, "watchdog-stop-reported", "coordinator notified");
      await report(
        row,
        t("wd.stopFailed", {
          outcome: outcomeText,
          task: row.task_key,
          route: row.route,
          thread: row.thread_id ?? "—",
        }),
      );
    }
  };

  /**
   * §5.3 `interrupted`: a non-manual interruption is not a cancellation.
   * First time — resume the executor (`queue-if-active`), keep `running`,
   * notify the coordinator. A repeat interruption is treated like
   * `stalled`. Repeats are counted per outcome kind (r23): the
   * `interrupted-resume-sent` mark gates the interrupt repeat, the
   * `errored-resume-sent` mark the errored one — `resume_count` itself is
   * statistics only, so an errored resume does not burn the interrupt's
   * one retry (PLUG-176). Returns true when the delegation ended.
   */
  const handleInterrupted = async (
    row: DelegationRow,
    reason: string,
    at: number,
  ): Promise<boolean> => {
    if (await failIfPublicDenied(row.id)) return true;
    const fresh = store.get(row.id);
    if (!fresh || fresh.status !== "running") return true;
    if (hasSetupError(fresh, "interrupted-resume-sent")) {
      await toStalled(fresh, t("wd.interruptedAgain", { reason }));
      return true;
    }
    // §5.3 rev 15: the interrupt time opens the window for the NEW turn —
    // if none starts within `firstResponseSeconds`, the row is treated as
    // a repeat interruption. `resume-await` marks the wait; a following
    // idle must not read as `done` while the resume is still in flight.
    // `interrupted-resume-sent` is this outcome's own repeat mark (r23).
    store.bumpResume(fresh.id);
    store.setTurnStarted(fresh.id, at);
    store.addSetupError(fresh.id, "resume-await", reason);
    store.addSetupError(fresh.id, "interrupted-resume-sent", "1");
    await sendToExecutor(fresh, t("wd.resumeInterrupt", { reason }));
    await notifyCoordinator(
      fresh,
      t("wd.resumed", {
        reason,
        task: fresh.task_key,
        route: fresh.route,
        thread: fresh.thread_id ?? "—",
        n: fresh.resume_count + 1,
      }),
    );
    return false;
  };

  /** §64.5 п.8: the guard refused the content of a running guarded round —
   * `failed` whatever ended the turn (the stop itself reads as a manual
   * interrupt, the 403 as an errored turn). Status first, then the stop; the
   * `denied` mark leaves only trusted routes to the reissue. */
  const failIfPublicDenied = async (id: number): Promise<boolean> => {
    const row = store.get(id);
    if (
      !row || row.status !== "running" ||
      !isGuardedRound(row.attach) || !isPublicEgressDenied(row.attach) ||
      hasSetupError(row, "coordinator-cancel-pending")
    ) return false;
    await toFailed(row, "public-egress-denied");
    return true;
  };

  const toStalled = async (row: DelegationRow, detail: string) => {
    if (await failIfPublicDenied(row.id)) return;
    await stopRemoteCheckpointLoop(row.id);
    const fresh0 = store.get(row.id);
    if (!fresh0 || fresh0.status !== "running") return;
    if (isRemoteDelegationRow(fresh0)) {
      const gate = await gateRemoteDelegationForFailover(fresh0, {
        kind: "stalled",
        detail,
        infrastructureFailover: false,
      });
      if (gate === "quarantined") return;
    }
    const fresh = store.get(row.id);
    if (!fresh || fresh.status !== "running") return;
    if (fresh.level === RELEASE_AUDIT_LEVEL && isActive(fresh.status)) {
      markReleaseAuditReissuePending(fresh, "stalled");
    } else {
      store.setOutcomeStatus(fresh.id, "stalled", now()); // status + reissue-decision-pending (§5.4)
    }
    clearMarks(fresh.id);
    await afterOutcomeStatus(store.get(fresh.id) ?? fresh, "stalled", detail);
  };

  /** §52.2 п.2 / §64.8 п.2: the refusal the journal holds for the current turn. */
  const refusalFromJournal = async (row: DelegationRow): Promise<QuotaRefusal | undefined> => {
    const verdict = await lastTurnError(row);
    if (!verdict || !("text" in verdict)) return undefined;
    const hasText = !TEXTLESS_ERRORS.has(verdict.text);
    if (!hasText && verdict.status === undefined) return undefined;
    return {
      text: hasText ? verdict.text : "",
      at: verdict.at,
      ...(verdict.status !== undefined ? { status: verdict.status } : {}),
    };
  };

  let usageShared: { at: number; data: Promise<Record<string, KeepAliveProviderUsage> | null> } | null = null;
  /** §52.1 п.5: one bounded request shared by every refusal of a minute;
   * a failed one is shared too — the limit it asks about is still there. */
  const sharedUsage = (): Promise<Record<string, KeepAliveProviderUsage> | null> => {
    const at = now();
    if (usageShared && at - usageShared.at < QUOTA_USAGE_SHARE_MS) return usageShared.data;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const data = Promise.race([
      Promise.resolve()
        .then(() => deps.usageLimits!({ refresh: true, signal: controller.signal }))
        .catch((e) => {
          log.warn?.(`orchestrator: quota-hold usageLimits: ${message(e)}`);
          return null;
        }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, QUOTA_USAGE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    usageShared = { at, data };
    return data;
  };

  /**
   * §52.1 п.5 / §52.2 п.2: sharpen a `short` or `long` hold in the
   * background — the reissue never waits for it. Every write goes through
   * the hold's own token, so a newer hold is never touched.
   */
  const refineQuotaHold = async (input: {
    row: DelegationRow;
    groups: readonly string[];
    token: string;
    setAt: number;
    textMissing: boolean;
    classify(refusal: QuotaRefusal): QuotaHoldPlan;
    longMinutes: number;
    probeAllowed: boolean;
  }): Promise<void> => {
    const { row, token, setAt } = input;
    const rewrite = (plan: QuotaHoldPlan, reason?: string) => {
      for (const group of input.groups) {
        const done = store.replaceHold(group, token, {
          kind: plan.kind,
          until: plan.until,
          probe_at: plan.probeAt,
          ...(reason ? { reason: reason.slice(0, 200) } : {}),
        });
        if (done) {
          log.info?.(describeHold("refine", { quota_group: group, kind: plan.kind, until: plan.until }));
        }
      }
    };
    if (input.textMissing) {
      await (deps.sleep ?? unrefSleep)(QUOTA_TEXT_RETRY_MS);
      const refusal = await refusalFromJournal(row);
      const plan = refusal ? input.classify(refusal) : undefined;
      if (plan && plan.kind !== "short") rewrite(plan, refusal!.text);
      if (plan?.kind === "reset") return;
    }
    // §52.1 п.5: usage answers for the accounts of this machine only.
    if (!deps.usageLimits || row.remote_host_id) return;
    const usage = (await sharedUsage())?.[row.provider];
    const resetAt = await usageResetAt(
      usage,
      async () => (await presetModelMap(deps.bbCli)).get(row.preset),
      now(),
    );
    if (resetAt === null) return;
    rewrite(resetHoldPlan({
      resetAt, setAt, longMinutes: input.longMinutes, probeAllowed: input.probeAllowed,
    }));
  };

  /** `refusal` is the provider's FULL text (§52.2 п.1); `detail` is what
   * people read. Without it the turn's journal tail is asked. */
  const toQuota = async (row: DelegationRow, detail: string, refusal?: QuotaRefusal) => {
    if (await failIfPublicDenied(row.id)) return;
    await stopRemoteCheckpointLoop(row.id);
    const fresh0 = store.get(row.id);
    if (!fresh0 || !(isActive(fresh0.status) || fresh0.status === "failed")) {
      return;
    }
    if (isRemoteDelegationRow(fresh0)) {
      const gate = await gateRemoteDelegationForFailover(fresh0, {
        kind: "quota",
        detail,
        ...(refusal ? { refusal } : {}),
        infrastructureFailover: false,
      });
      if (gate === "quarantined") return;
    }
    const fresh = store.get(row.id);
    // A typed `turn.failed` category may upgrade a premature `failed`.
    if (!fresh || !(isActive(fresh.status) || fresh.status === "failed")) {
      return;
    }
    if (fresh.level === RELEASE_AUDIT_LEVEL && isActive(fresh.status)) {
      markReleaseAuditReissuePending(fresh, "quota");
    } else {
      store.setOutcomeStatus(fresh.id, "quota", now()); // status + reissue-decision-pending (§5.4)
    }
    clearMarks(fresh.id);
    const info = await routeInfo(fresh);
    const timing = info.monitoringPolicy?.timing;
    const hadRefusal = refusal !== undefined;
    if (!refusal || !refusal.text) {
      const fromJournal = await refusalFromJournal(fresh);
      if (fromJournal) {
        refusal = {
          text: fromJournal.text || refusal?.text || "",
          at: fromJournal.at,
          ...(fromJournal.status !== undefined
            ? { status: fromJournal.status }
            : refusal?.status !== undefined
              ? { status: refusal.status }
              : {}),
        };
        if (refusal.text) detail = `${detail} — ${refusal.text.slice(0, 200)}`;
      }
    }
    const groups = await info.quotaGroups();
    const globalPolicy = (await deps.loadPolicy().catch(() => null))?.policy;
    const enabledGateways = new Set(globalPolicy?.publicEgress?.gateways ?? []);
    const routeDef = findRoute(globalPolicy, fresh.route);
    const parsedPiModel =
      fresh.provider === "pi"
        ? parsePiGatewayModel(
            routeDef?.model ?? (await presetModelMap(deps.bbCli).catch(() => new Map())).get(fresh.preset),
          )
        : null;
    const isGuardedRoute = Boolean(
      routeDef &&
      effectiveRouteTrust(routeDef).trust === "public" &&
      parsedPiModel?.isGuardEntry &&
      enabledGateways.has(parsedPiModel.gatewayId),
    );
    const probeAllowed = probeAllowedFor(
      globalPolicy, fresh.route, fresh.provider, isGuardedRoute,
    );
    const setAt = now();
    const longMinutes = timing?.longQuotaHoldMinutes ?? DEFAULT_LONG_QUOTA_HOLD_MINUTES;
    const classify = (r: QuotaRefusal) => classifyQuotaHold({
      ...r,
      now: setAt,
      longPatterns: info.longPatterns,
      shortMinutes: timing?.quotaHoldMinutes ?? DEFAULT_QUOTA_HOLD_MINUTES,
      longMinutes,
      probeAllowed,
    });
    const plan = classify(refusal ?? { text: "", at: setAt });
    const token = randomUUID();
    for (const group of groups) {
      const written = store.hold(group, plan.until, detail.slice(0, 200), "quota", {
        now: setAt,
        kind: plan.kind,
        token,
        probeAt: plan.probeAt,
        probeRoute: fresh.route,
      });
      if (written) {
        log.info?.(describeHold("set", { quota_group: group, kind: plan.kind, until: plan.until }));
      }
    }
    if (plan.kind !== "reset") {
      void refineQuotaHold({
        row: fresh, groups, token, setAt, classify, longMinutes, probeAllowed,
        textMissing: !hadRefusal && refusal === undefined,
      }).catch((e) => log.warn?.(`orchestrator: quota-hold refine: ${message(e)}`));
    }
    await afterOutcomeStatus(store.get(fresh.id) ?? fresh, "quota", detail);
  };

  /**
   * §5.3 `unavailable` → `stalled` with the "route unavailable" reason.
   * The stop counts as confirmed — the executor never started — so §5.4
   * runs without `threads.stop`; the ROUTE (not the quota group) goes on
   * hold for 15 minutes.
   */
  const toUnavailable = async (row: DelegationRow, detail: string) => {
    if (await failIfPublicDenied(row.id)) return;
    await stopRemoteCheckpointLoop(row.id);
    const fresh0 = store.get(row.id);
    if (!fresh0 || !(isActive(fresh0.status) || fresh0.status === "failed")) {
      return;
    }
    if (isRemoteDelegationRow(fresh0)) {
      const gate = await gateRemoteDelegationForFailover(fresh0, {
        kind: "unavailable",
        detail,
        infrastructureFailover: false,
      });
      if (gate === "quarantined") return;
    }
    const fresh = store.get(row.id);
    // A start-failure signal may upgrade a premature `failed` — same
    // precedence the typed quota category has (§5.3 before `failed`).
    if (!fresh || !(isActive(fresh.status) || fresh.status === "failed")) {
      return;
    }
    if (fresh.level === RELEASE_AUDIT_LEVEL && isActive(fresh.status)) {
      markReleaseAuditReissuePending(fresh, "unavailable");
    } else {
      store.setOutcomeStatus(fresh.id, "stalled", now()); // §5.3/§5.4: unavailable lands as stalled
    }
    clearMarks(fresh.id);
    const reason = t("wd.unavailableReason", { detail: detail.slice(0, 180) });
    const p3 = await monitoringPolicyForRow(fresh);
    const holdMs =
      (p3?.timing?.quotaHoldMinutes ?? DEFAULT_QUOTA_HOLD_MINUTES) * 60_000;
    store.hold(fresh.route, now() + holdMs, reason, "quota", { now: now() });
    store.addSetupError(fresh.id, "outcome-detail", reason);
    await outcomeAndMaybeReissue(store.get(fresh.id) ?? fresh, "unavailable", detail);
  };

  /**
   * §5.3 rev 19: a synchronous dispatch refusal naming a removed model is
   * the `unavailable` outcome too — hold the ROUTE, land the refused row
   * as `stalled` with the reason, and let §5.4 continue the chain to the
   * next route. Returns false when the refusal is an ordinary error.
   */
  const dispatchRefusalIsUnavailable = async (
    row: DelegationRow,
    text: string,
  ): Promise<boolean> => {
    const info = await routeInfo(row);
    if (
      !info.unavailablePatterns.some((p) =>
        text.toLowerCase().includes(p.toLowerCase()),
      )
    ) {
      return false;
    }
    const reason = t("wd.unavailableReason", { detail: text.slice(0, 180) });
    const p4 = info.monitoringPolicy;
    const holdMs =
      (p4?.timing?.quotaHoldMinutes ?? DEFAULT_QUOTA_HOLD_MINUTES) * 60_000;
    const curBefore = store.get(row.id) ?? row;
    if (
      curBefore.level === RELEASE_AUDIT_LEVEL &&
      isActive(curBefore.status) &&
      !hasSetupError(curBefore, "reissue-pending")
    ) {
      markReleaseAuditReissuePending(curBefore, "unavailable");
    }
    store.setOutcomeStatus(row.id, "stalled", now());
    store.hold(row.route, now() + holdMs, reason, "quota", { now: now() });
    store.addSetupError(row.id, "outcome-detail", reason);
    await outcomeAndMaybeReissue(store.get(row.id) ?? row, "unavailable", text);
    return true;
  };

  const remoteCheckpointLoops = new Map<number, DelegationCheckpointHandle>();
  const remoteLeaseLoops = new Map<number, DelegationLeaseHandle>();
  const lastConfirmedLeaseMono = new Map<number, number>();
  const monotonicNowMs = (): number =>
    deps.workerPoolHealth?.getMonotonicNowMs() ??
    Number(process.hrtime.bigint() / 1_000_000n);
  // §7.3 п.1 (PLUG-487): conservative server-start baseline for rows already
  // running before a server restart (restart never shortens the 60 s barrier).
  const serverStartMonoMs = monotonicNowMs();
  const leaseQuarantine = new LeaseFailoverQuarantine({
    monotonicNowMs,
    setTimeoutFn: deps.setTimeoutFn,
    clearTimeoutFn: deps.clearTimeoutFn,
  });
  const quarantinePending = new Map<
    number,
    {
      kind: "lease" | "failed" | "stalled" | "quota" | "unavailable";
      detail: string;
      /** §52.2 п.1: the full refusal text outlives the lease barrier. */
      refusal?: QuotaRefusal;
      infrastructureFailover: boolean;
    }
  >();

  const isRemoteDelegationRow = (row: DelegationRow): boolean =>
    row.remote_host_id != null || row.remote_epoch != null;

  // custom-roles §8 п.4 (PLUG-539): the round's reference role of a row
  // with a pinned pack — the revision's extends, never the current level
  // role nor the thread's current role.
  const rolePackRevOf = (row: DelegationRow) =>
    row.role_pack_rev != null ? store.rolePackRevision(row.role_pack_rev) : undefined;
  const pinnedRoundRole = (
    row: DelegationRow,
    policy: Policy | null | undefined,
  ): string | undefined => {
    if (row.role_pack_rev == null) return undefined;
    const b = delegationRoleBinding(row, policy, (rev) => store.rolePackRevision(rev));
    if (b.revMissing) {
      log.warn?.(`orchestrator: role-pack-rev-missing: ${row.role_pack ?? "?"}@${row.role_pack_rev} — #${row.id}`);
    } else if (b.drift) {
      log.warn?.(`orchestrator: role-pack-level-drift: #${row.id} level ${row.level} extends ${b.role}`);
    }
    return b.role;
  };

  /** The role a round works under: its pinned pack's, else its level's. */
  const roundRole = (
    row: DelegationRow,
    policy: Policy | null | undefined,
  ): string =>
    row.level === RELEASE_AUDIT_LEVEL
      ? "release-audit"
      : (pinnedRoundRole(row, policy) ?? levelRole(policy, row.level));

  const rolePackGateDeps = (): RolePackGateDeps => ({
    ...deps.rolePackGate,
    log: (m) => log.warn?.(m),
  });
  /** custom-roles §10.3 п.8: the pull input of a pinned remote row. */
  const rolePackPullInput = (row: DelegationRow) =>
    row.role_pack_rev != null
      ? {
          revId: row.role_pack_rev,
          rev: rolePackRevOf(row),
          anchor: row.role_pack_base_sha ?? "",
          targetUrl: row.role_pack_target_url ?? null,
          targetBranch: row.role_pack_target_branch ?? null,
        }
      : null;
  /** custom-roles §10.3 п.9: terminal refusal without reissue — one
   * transaction, one coordinator line; a remote row is fenced and freed. */
  const rolePathViolationFinal = async (
    row: DelegationRow,
    violations: readonly RolePackViolation[],
  ): Promise<boolean> => {
    const paths = rolePackViolationSummary(violations);
    let moved = false;
    store.inTransaction(() => {
      store.addSetupError(row.id, "role-path-violation", paths);
      moved = store.markFailedFinal(row.id, "excluded:role-path-violation", now(), ["running"]);
    });
    if (!moved) return false;
    clearMarks(row.id);
    const failed = store.get(row.id) ?? row;
    await report(
      failed,
      t("wd.rolePathViolation", {
        task: failed.task_key,
        pack: failed.role_pack ?? "?",
        paths,
      }),
    );
    if (isRemoteDelegationRow(failed)) {
      await stopRemoteLeaseLoop(failed.id);
      store.closeRemoteEpoch(failed.task_key);
      deps.workerPoolHealth?.releaseDelegateSlot(failed.id);
      await fenceRemoteRowBestEffort(failed, "role-path-violation");
      await cleanupRemoteRowBestEffort(failed);
    }
    return true;
  };
  interface LocalRoundHead {
    envPath: string;
    headSha: string;
    branchName?: string | null;
  }
  /** custom-roles §10.3 п.8: HEAD of the round copy, read once next to
   * the spec-round check; the same SHA is gated and then recorded. */
  const readLocalRoundHead = async (
    row: DelegationRow,
    probe?: { env: { path?: string | null; branchName?: string | null }; sha: string },
  ): Promise<LocalRoundHead | null> => {
    if (!deps.round || !row.thread_id) return null;
    try {
      const env = probe?.env ?? await deps.round.environment(row.thread_id);
      const envPath = env?.path ?? undefined;
      if (!envPath) return null;
      const headSha = probe?.sha ?? (await deps.round.git(envPath, ["rev-parse", "HEAD"])).trim();
      return SHA40_RE.test(headSha) ? { envPath, headSha, branchName: env?.branchName ?? null } : null;
    } catch {
      return null;
    }
  };
  const localRolePackGate = async (
    row: DelegationRow,
    preRead?: LocalRoundHead | null,
  ): Promise<{ ok: true; verifiedSha: string } | { ok: false; violations: RolePackViolation[] }> => {
    const anchor = row.role_pack_base_sha ?? "";
    const unverifiable = {
      ok: false as const,
      violations: [{ commit: anchor, path: "", reason: "unverifiable" as const }],
    };
    const local = preRead === undefined ? await readLocalRoundHead(row) : preRead;
    if (!local) return unverifiable;
    const res = await verifyRolePackPathsRange(
      { repoPath: local.envPath, row: rolePackPinOf(row), rev: rolePackRevOf(row), resultSha: local.headSha },
      rolePackGateDeps(),
    );
    return res.ok ? { ok: true, verifiedSha: local.headSha } : { ok: false, violations: res.violations };
  };

  const isAuditorDelegationRow = (
    row: DelegationRow,
    resolvedPolicy?: Policy | null,
  ): boolean => {
    if (row.level === RELEASE_AUDIT_LEVEL) return true;
    if (row.role_pack_rev == null && row.level === "review") return true;
    const pid = rowEffectiveProjectId(row);
    const pol =
      resolvedPolicy ??
      (pid && deps.policyForProject ? deps.policyForProject(pid) : null) ??
      deps.policy?.() ??
      null;
    const pinned = pinnedRoundRole(row, pol);
    if (pinned !== undefined) return pinned === "auditor";
    if (pol && levelRole(pol, row.level) === "auditor") return true;
    const role = row.thread_id ? store.threadRole(row.thread_id)?.role : null;
    return role === "auditor" || role === "release-auditor";
  };

  const stopRemoteCheckpointLoop = async (delegationId: number): Promise<void> => {
    const handle = remoteCheckpointLoops.get(delegationId);
    if (!handle) return;
    remoteCheckpointLoops.delete(delegationId);
    await handle.stopAndWait();
  };

  const stopAllRemoteCheckpointLoops = async (): Promise<void> => {
    const handles = [...remoteCheckpointLoops.values()];
    remoteCheckpointLoops.clear();
    await Promise.all(handles.map((h) => h.stopAndWait().catch(() => {})));
  };

  const stopRemoteLeaseLoop = async (delegationId: number): Promise<void> => {
    leaseQuarantine.cancel(delegationId);
    quarantinePending.delete(delegationId);
    const handle = remoteLeaseLoops.get(delegationId);
    if (!handle) return;
    remoteLeaseLoops.delete(delegationId);
    await handle.stopAndWait();
  };

  const stopAllRemoteLeases = async (): Promise<void> => {
    leaseQuarantine.stopAll();
    quarantinePending.clear();
    const handles = [...remoteLeaseLoops.values()];
    remoteLeaseLoops.clear();
    await Promise.all(handles.map((h) => h.stopAndWait().catch(() => {})));
  };

  const hasFreshRemoteLease = (delegationId: number): boolean =>
    remoteLeaseLoops.get(delegationId)?.hasFreshLease() ?? false;

  const resolveRemoteRepoKey = async (row: DelegationRow): Promise<string> => {
    const repoPath = await deps.resolveRepoRoot?.(row).catch(() => undefined);
    return sha256Hex(`${row.project_id ?? ""}:${repoPath ?? row.task_key}`);
  };

  const cleanupRemoteRowBestEffort = async (row: DelegationRow): Promise<void> => {
    if (!row.remote_host_id || !row.remote_epoch) return;
    const repoKey = await resolveRemoteRepoKey(row);
    await cleanupRemoteDelegationOrEnqueue({
      store,
      workerPoolHealth: deps.workerPoolHealth ?? null,
      hostId: row.remote_host_id,
      nodeId: row.remote_node_id,
      repoKey,
      delegationId: row.id,
      epoch: row.remote_epoch,
      worktreePath: row.remote_workspace_path ?? "",
      branch: row.result_branch ?? null,
      now: now(),
      recordEvent: (kind, payload) => store.recordTaskEvent(kind, payload, now()),
      log,
    });
  };

  const fenceRemoteRowBestEffort = async (row: DelegationRow, reason: string) => {
    if (!row.remote_host_id || !row.remote_epoch) {
      return {
        ok: false,
        fenced: false,
        protocolMismatch: false,
        sandboxBootId: null,
        killedPids: [] as number[],
        error: "missing-remote-metadata",
      };
    }
    const nodeLookup = deps.workerPoolHealth?.getNodeByHostId(row.remote_host_id);
    const res = await fenceRemoteDelegationBestEffort(
      deps.workerPoolHealth?.getHostClient(),
      {
        hostId: row.remote_host_id,
        delegationId: row.id,
        epoch: row.remote_epoch,
        leaseId: formatDelegationLeaseId(row.id, row.remote_epoch),
        reason,
        cacheRoot: nodeLookup?.node.cacheRoot,
        log,
      },
    );
    if (res.fenced) {
      store.recordTaskEvent(
        "worker-pool.lease-fenced",
        {
          taskKey: row.task_key,
          delegationId: row.id,
          epoch: row.remote_epoch,
          hostId: row.remote_host_id,
          nodeId: row.remote_node_id ?? nodeLookup?.node.id ?? null,
          reason,
          killedPids: res.killedPids,
        },
        now(),
      );
    }
    return res;
  };

  const finalizeRemoteFence = async (
    row: DelegationRow,
    reason: string,
    infrastructureFailover: boolean,
  ): Promise<void> => {
    await stopRemoteLeaseLoop(row.id);
    await stopRemoteCheckpointLoop(row.id);
    store.closeRemoteEpoch(row.task_key);
    const cur = store.get(row.id) ?? row;
    if (!hasSetupError(cur, "remote-lease-fenced")) {
      store.addSetupError(cur.id, "remote-lease-fenced", reason.slice(0, 200));
    }
    if (infrastructureFailover && !hasSetupError(cur, "remote-lease-failover")) {
      store.addSetupError(cur.id, "remote-lease-failover", reason.slice(0, 200));
    }
    store.clearSetupError(cur.id, "remote-lease-quarantine");
    deps.workerPoolHealth?.releaseDelegateSlot(cur.id);
    store.recordTaskEvent(
      "worker-pool.lease-fenced",
      {
        taskKey: cur.task_key,
        delegationId: cur.id,
        epoch: cur.remote_epoch,
        hostId: cur.remote_host_id,
        nodeId: cur.remote_node_id,
        reason: reason.slice(0, 200),
      },
      now(),
    );
    await cleanupRemoteRowBestEffort(cur);
  };

  /**
   * Monotonically elevate lease quarantine mode without ever downgrading an
   * active `"failover"` quarantine back to `"lease-only"` (PLUG-487 Б1/Б2).
   */
  const applyLeaseQuarantineMode = (
    handle: DelegationLeaseHandle | undefined,
    kind: "lease" | "failed" | "stalled" | "quota" | "unavailable",
  ): void => {
    if (!handle) return;
    const targetMode = kind === "lease" ? "lease-only" : "failover";
    if (targetMode === "failover" || handle.getQuarantineMode() === "none") {
      handle.setQuarantineMode(targetMode);
    }
  };

  /**
   * Unified 60 s split-brain barrier gate for ALL remote delegation failover
   * paths (`lease`, transport pull failure, `toFailed`, `toStalled`, `toQuota`,
   * `toUnavailable`, including `onThreadFailed` on silent disconnect — §7.3 п.3).
   */
  const gateRemoteDelegationForFailover = async (
    row: DelegationRow,
    opts: {
      kind: "lease" | "failed" | "stalled" | "quota" | "unavailable";
      detail: string;
      refusal?: QuotaRefusal;
      infrastructureFailover: boolean;
      alreadyFenced?: boolean;
      alreadyBootChanged?: boolean;
    },
  ): Promise<"proceed" | "quarantined"> => {
    if (!isRemoteDelegationRow(row) || !row.remote_host_id || !row.remote_epoch) {
      return "proceed";
    }
    const cur = store.get(row.id) ?? row;
    if (hasSetupError(cur, "remote-lease-fenced")) {
      return "proceed";
    }
    const pool = deps.workerPoolHealth;
    const nodeLookup = pool?.getNodeByHostId(cur.remote_host_id!);
    const nodeId = cur.remote_node_id ?? nodeLookup?.node.id ?? null;
    const leaseHandle = remoteLeaseLoops.get(cur.id);
    const expectedBootId =
      leaseHandle?.getExpectedBootId() ?? cur.remote_boot_id ?? null;

    let infraFailover =
      opts.infrastructureFailover ||
      quarantinePending.get(cur.id)?.infrastructureFailover === true;

    // Immediate bypass if worker already proved `fenced: true` (v3) or rebooted.
    if (opts.alreadyFenced) {
      await finalizeRemoteFence(cur, opts.detail, infraFailover);
      return "proceed";
    }
    if (opts.alreadyBootChanged) {
      if (nodeId) {
        pool?.reportNodeFailure(nodeId, "sandbox-boot-id-changed");
      }
      await finalizeRemoteFence(cur, "sandbox-boot-id-changed", true);
      return "proceed";
    }

    // Clamp lease renewal BEFORE awaiting `fenceDelegation` (15 s timeout) so
    // no `setInterval` tick can send an out-of-window renewal while fencing is
    // pending (PLUG-487 Б1).
    applyLeaseQuarantineMode(leaseHandle, opts.kind);

    // Step 1 (§7.3 п.3): Always attempt explicit `worker-pool.fenceDelegation` first.
    const fenceRes = await fenceRemoteRowBestEffort(cur, opts.detail);
    if (fenceRes.fenced) {
      await finalizeRemoteFence(cur, opts.detail, infraFailover);
      return "proceed";
    }
    if (
      !fenceRes.protocolMismatch &&
      expectedBootId &&
      fenceRes.sandboxBootId &&
      fenceRes.sandboxBootId !== expectedBootId
    ) {
      if (nodeId) {
        pool?.reportNodeFailure(nodeId, "sandbox-boot-id-changed");
      }
      await finalizeRemoteFence(cur, "sandbox-boot-id-changed", true);
      return "proceed";
    }
    if (fenceRes.protocolMismatch) {
      if (nodeId) {
        pool?.reportNodeFailure(
          nodeId,
          fenceRes.error || "protocol-version-mismatch",
        );
      }
      infraFailover = true;
    } else if (!fenceRes.ok) {
      if (nodeId) {
        pool?.reportNodeFailure(
          nodeId,
          `fence-failed: ${fenceRes.error || "transport"}`,
        );
      }
      infraFailover = true;
    }

    // Step 2: Check monotonic 60 s barrier (`elapsed >= SERVER_LEASE_EXPIRE_MS`).
    // Re-read `lastConfirmed` AFTER `await fenceRemoteRowBestEffort(...)` so any
    // in-flight `renewDelegationLease` that resolved during fencing advances the
    // barrier timestamp (PLUG-487 Б2).
    const currentLeaseHandle = remoteLeaseLoops.get(cur.id) ?? leaseHandle;
    const lastConfirmed =
      currentLeaseHandle?.getLastConfirmedMonoMs() ??
      lastConfirmedLeaseMono.get(cur.id) ??
      serverStartMonoMs;
    const expireMs = deps.remoteLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
    const elapsed = Math.max(0, monotonicNowMs() - lastConfirmed);
    if (elapsed >= expireMs) {
      await finalizeRemoteFence(cur, opts.detail, infraFailover);
      return "proceed";
    }

    // Step 3: `elapsed < 60_000` without `fenced:true` or proven `sandboxBootId`
    // change -> enter non-blocking `LeaseFailoverQuarantine`.
    const prevPending = quarantinePending.get(cur.id);
    const nextKind =
      prevPending && prevPending.kind !== "lease" && opts.kind === "lease"
        ? prevPending.kind
        : opts.kind;
    const refusal =
      opts.refusal ?? (nextKind === prevPending?.kind ? prevPending.refusal : undefined);
    quarantinePending.set(cur.id, {
      kind: nextKind,
      ...(refusal ? { refusal } : {}),
      detail:
        prevPending && nextKind === prevPending.kind && opts.kind === "lease"
          ? prevPending.detail
          : opts.detail,
      infrastructureFailover:
        infraFailover || prevPending?.infrastructureFailover === true,
    });
    applyLeaseQuarantineMode(currentLeaseHandle, nextKind);
    if (!hasSetupError(cur, "remote-lease-quarantine")) {
      store.addSetupError(
        cur.id,
        "remote-lease-quarantine",
        opts.detail.slice(0, 200),
      );
    }
    const remainingMs = Math.max(0, expireMs - elapsed);
    store.recordTaskEvent(
      "worker-pool.lease-quarantined",
      {
        taskKey: cur.task_key,
        delegationId: cur.id,
        epoch: cur.remote_epoch,
        hostId: cur.remote_host_id,
        nodeId,
        remainingMs,
        reason: opts.detail.slice(0, 200),
      },
      now(),
    );
    if (!leaseQuarantine.has(cur.id)) {
      leaseQuarantine.schedule({
        delegationId: cur.id,
        lastConfirmedLeaseMonoMs: lastConfirmed,
        serverLeaseExpireMs: expireMs,
        onReady: (readyReason) =>
          deps.enqueue(() => completeQuarantineAndProceed(cur.id, readyReason)),
      });
    }
    return "quarantined";
  };

  const completeQuarantineAndProceed = async (
    delegationId: number,
    readyReason: LeaseQuarantineReadyReason,
  ): Promise<void> => {
    const pending = quarantinePending.get(delegationId);
    quarantinePending.delete(delegationId);
    const cur = store.get(delegationId);
    if (!cur || !isActive(cur.status)) {
      store.clearSetupError(delegationId, "remote-lease-quarantine");
      return;
    }
    const kind = pending?.kind ?? "lease";
    const detail = pending?.detail ?? `remote lease ${readyReason}`;
    const infra =
      pending?.infrastructureFailover ||
      readyReason === "boot-changed" ||
      kind === "lease";
    await finalizeRemoteFence(cur, `${detail} (${readyReason})`, infra);
    const afterFence = store.get(delegationId);
    if (!afterFence || !isActive(afterFence.status)) return;
    if (kind === "stalled") {
      await toStalled(afterFence, detail);
    } else if (kind === "quota") {
      await toQuota(afterFence, detail, pending?.refusal);
    } else if (kind === "unavailable") {
      await toUnavailable(afterFence, detail);
    } else {
      await toFailed(afterFence, detail, { infrastructureFailover: infra });
    }
  };

  const handleRemoteLeaseFailure = async (
    delegationId: number,
    info: DelegationLeaseLossInfo,
  ): Promise<void> => {
    const cur = store.get(delegationId);
    if (!cur || !isActive(cur.status) || !isRemoteDelegationRow(cur)) return;
    const pool = deps.workerPoolHealth;
    const nodeId =
      cur.remote_node_id ??
      (cur.remote_host_id
        ? pool?.getNodeByHostId(cur.remote_host_id)?.node.id ?? null
        : null);
    if (nodeId) {
      pool?.reportNodeFailure(nodeId, info.reason);
    }
    // If already quarantined and worker proved reboot or fenced:true, release immediately.
    if (leaseQuarantine.has(delegationId)) {
      if (info.bootChanged) {
        leaseQuarantine.completeEarly(delegationId, "boot-changed");
      } else if (info.fenced) {
        leaseQuarantine.completeEarly(delegationId, "fenced");
      }
      return;
    }
    const gate = await gateRemoteDelegationForFailover(cur, {
      kind: "lease",
      detail: info.reason,
      infrastructureFailover: true,
      alreadyFenced: info.fenced,
      alreadyBootChanged: info.bootChanged,
    });
    if (gate === "proceed") {
      const fresh = store.get(delegationId);
      if (fresh && isActive(fresh.status)) {
        await toFailed(fresh, info.reason, { infrastructureFailover: true });
      }
    }
  };

  const startRemoteLease = (
    row: DelegationRow,
    opts?: { isRestartRecovery?: boolean },
  ): DelegationLeaseHandle | null => {
    if (
      row.status !== "running" ||
      !row.remote_host_id ||
      !row.remote_epoch
    ) {
      return null;
    }
    const existing = remoteLeaseLoops.get(row.id);
    if (existing) return existing;
    if (hasSetupError(row, "remote-lease-fenced")) return null;
    const pool = deps.workerPoolHealth;
    if (!pool || !pool.getHostClient()) return null;

    const nodeLookup = pool.getNodeByHostId(row.remote_host_id);
    const nodeId = row.remote_node_id ?? nodeLookup?.node.id ?? row.remote_host_id;
    const initialConfirmed =
      lastConfirmedLeaseMono.get(row.id) ??
      (opts?.isRestartRecovery ? serverStartMonoMs : monotonicNowMs());
    lastConfirmedLeaseMono.set(row.id, initialConfirmed);

    const delegationId = row.id;
    const handle = startDelegationLeaseLoop({
      delegationId: row.id,
      epoch: row.remote_epoch,
      hostId: row.remote_host_id,
      nodeId,
      expectedBootId: row.remote_boot_id ?? nodeLookup?.sandboxBootId ?? null,
      cacheRoot: nodeLookup?.node.cacheRoot,
      workerPoolHealth: pool,
      initialConfirmedMonoMs: initialConfirmed,
      intervalMs: deps.remoteLeaseIntervalMs,
      serverLeaseExpireMs: deps.remoteLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS,
      workerLeaseKillMs: deps.remoteWorkerLeaseKillMs ?? WORKER_LEASE_KILL_MS,
      killGraceMs: deps.remoteKillGraceMs,
      renewTimeoutMs: deps.remoteLeaseRenewTimeoutMs,
      setIntervalFn: deps.setIntervalFn,
      clearIntervalFn: deps.clearIntervalFn,
      onRenewed: ({ renewAckMonoMs }) => {
        lastConfirmedLeaseMono.set(delegationId, renewAckMonoMs);
        const pending = quarantinePending.get(delegationId);
        if (!pending) return;
        // If this delegation was in a lease-only quarantine and recovered
        // inside the safe window (and no failover gate has taken over),
        // lift quarantine and keep running in a<N>.
        if (
          pending.kind === "lease" &&
          remoteLeaseLoops.get(delegationId)?.getQuarantineMode() !== "failover"
        ) {
          leaseQuarantine.cancel(delegationId);
          quarantinePending.delete(delegationId);
          store.clearSetupError(delegationId, "remote-lease-quarantine");
        } else {
          // Non-lease failover quarantine: an in-flight renew resolved and
          // shifted the worker's 30 s lease clock, so reschedule the 60 s
          // barrier from `renewAckMonoMs` (PLUG-487 Б2).
          const expireMs = deps.remoteLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
          leaseQuarantine.schedule({
            delegationId,
            lastConfirmedLeaseMonoMs: renewAckMonoMs,
            serverLeaseExpireMs: expireMs,
            onReady: (readyReason) =>
              deps.enqueue(() =>
                completeQuarantineAndProceed(delegationId, readyReason),
              ),
          });
        }
      },
      onLeaseLost: (info) => {
        void deps
          .enqueue(() => handleRemoteLeaseFailure(delegationId, info))
          .catch((e) => {
            log.warn?.(
              `orchestrator: remote lease failure #${delegationId}: ${message(e)}`,
            );
          });
      },
    });
    remoteLeaseLoops.set(row.id, handle);
    return handle;
  };

  /** §50.2 п.7: three answers — no base, its SHA, or a base that is set but
   * not determined. The last one never falls back to `remote_base_sha`. */
  const resolveRemoteContinueFromSha = async (
    repoPath: string,
    row: DelegationRow,
  ): Promise<{ continueFromSha: string | null; continueBaseUnresolved: boolean }> => {
    const ref = continueBaseRef(row);
    if (!ref) return { continueFromSha: null, continueBaseUnresolved: false };
    const sha = await resolveContinueBase(
      (args) => runRemoteGitAsync(repoPath, args),
      ref,
    );
    return { continueFromSha: sha, continueBaseUnresolved: sha === null };
  };

  const startRemoteCheckpoints = (
    row: DelegationRow,
    resolvedPolicy?: Policy | null,
  ): void => {
    // §6.2 п.1 & spec_review note 3: checkpoint loop runs ONLY for active non-auditor remote delegations.
    if (
      row.status !== "running" ||
      !row.remote_host_id ||
      !row.remote_epoch ||
      !row.remote_base_sha ||
      isAuditorDelegationRow(row, resolvedPolicy)
    ) {
      return;
    }
    // custom-roles §10.3 п.8: a `git: none` round never runs checkpoints.
    if (row.role_pack_rev != null && rolePackRevOf(row)?.git_mode === "none") return;
    if (remoteCheckpointLoops.has(row.id)) return;
    const pool = deps.workerPoolHealth;
    const hostClient = pool?.getHostClient();
    if (!pool || !hostClient || !deps.resolveRepoRoot) return;
    const delegationId = row.id;

    const handle = startDelegationCheckpointLoop({
      intervalMs: deps.remoteCheckpointIntervalMs,
      allowUnclampedIntervalForTest: deps.allowUnclampedCheckpointIntervalForTest,
      runPull: async () => {
        const cur = store.get(delegationId);
        if (
          !cur ||
          cur.status !== "running" ||
          !cur.remote_host_id ||
          !cur.remote_epoch ||
          !cur.remote_base_sha
        ) {
          return {
            ok: false,
            kind: "stale-epoch",
            code: "stale-epoch",
            message: "delegation no longer running",
          };
        }
        const repoPath = await deps.resolveRepoRoot?.(cur);
        if (!repoPath) {
          return {
            ok: false,
            kind: "transport",
            code: "repo-root-unavailable",
            message: "canonical repo root unavailable",
          };
        }
        const policyNow = await currentPolicy(rowEffectiveProjectId(cur));
        const attachNow = parseRowAttach(cur);
        const isSpecOnly =
          isSpecLevel(policyNow, cur.level) || attachNow?.specOnly === true;
        // custom-roles §2 п.1: a pinned round never re-resolves continue_from.
        const { continueFromSha, continueBaseUnresolved } =
          cur.role_pack_rev != null
            ? { continueFromSha: null, continueBaseUnresolved: false }
            : await resolveRemoteContinueFromSha(repoPath, cur);
        const nodeLookup = pool.getNodeByHostId(cur.remote_host_id);
        const targetBranch = await specTargetBranchFor(cur);
        return pullRemoteDelegationIntoQuarantine({
          store,
          hostClient,
          repoPath,
          delegationId: cur.id,
          taskKey: cur.task_key,
          threadId: cur.thread_id,
          hostId: cur.remote_host_id,
          nodeId: cur.remote_node_id ?? nodeLookup?.node.id ?? cur.remote_host_id,
          epoch: cur.remote_epoch,
          baseSha: cur.remote_base_sha,
          continueFromSha,
          continueBaseUnresolved,
          targetBranch,
          log: deps.log,
          rolePack: rolePackPullInput(cur),
          rolePackGateDeps: rolePackGateDeps(),
          bundleMaxBytes: pool.getConfig().bundleMaxBytes,
          cacheRoot: nodeLookup?.node.cacheRoot,
          final: false,
          isSpecOnly,
          recordEvent: (kind, payload) => store.recordTaskEvent(kind, payload, now()),
        });
      },
      onResult: (res) => {
        if (!res.ok && res.kind === "role-path-violation") {
          // custom-roles §10.3 п.9: a checkpoint advances nothing; the
          // final re-checks the same commits, but the violation is journaled.
          log.warn?.(
            `orchestrator: remote checkpoint #${delegationId}: role-path-violation: ` +
              rolePackViolationSummary(res.violations ?? []),
          );
        }
        if (!res.ok && (res.kind === "result-base-missing" || res.kind === "result-base-unknown")) {
          // §50.2 п.7: a checkpoint advances nothing — the final decides.
          log.warn?.(`orchestrator: remote checkpoint #${delegationId}: ${res.code}: ${res.message}`);
        }
        if (!res.ok && res.kind === "stale-epoch") {
          if (remoteCheckpointLoops.get(delegationId) === handle) {
            remoteCheckpointLoops.delete(delegationId);
          }
        }
      },
      onError: (err) => {
        log.warn?.(
          `orchestrator: remote checkpoint #${delegationId}: ${message(err)}`,
        );
      },
    });
    remoteCheckpointLoops.set(delegationId, handle);
  };

  const toFailed = async (
    row: DelegationRow,
    errorText: string,
    opts?: { infrastructureFailover?: boolean },
  ) => {
    await stopRemoteCheckpointLoop(row.id);
    const fresh0 = store.get(row.id);
    if (!fresh0 || !isActive(fresh0.status)) return;
    const exclBeforeGate =
      hasSetupError(fresh0, "audit-input-lost") ||
      hasSetupError(fresh0, "review-verdict-unreadable") ||
      hasSetupError(fresh0, "spec-code-violation") ||
      hasSetupError(fresh0, "role-path-violation") ||
      hasSetupError(fresh0, "result-base-missing-opt-out") ||
      hasSetupError(fresh0, "remote-pull-failed");
    if (isRemoteDelegationRow(fresh0) && !exclBeforeGate) {
      const gate = await gateRemoteDelegationForFailover(fresh0, {
        kind: "failed",
        detail: errorText,
        infrastructureFailover: opts?.infrastructureFailover ?? false,
      });
      if (gate === "quarantined") return;
    } else if (isRemoteDelegationRow(fresh0)) {
      await stopRemoteLeaseLoop(fresh0.id);
      await fenceRemoteRowBestEffort(fresh0, errorText);
      store.closeRemoteEpoch(fresh0.task_key);
      deps.workerPoolHealth?.releaseDelegateSlot(fresh0.id);
    }
    const fresh = store.get(row.id);
    if (!fresh || !isActive(fresh.status)) return;
    const info = await routeInfo(fresh);
    const cur = store.get(fresh.id);
    if (!cur || !isActive(cur.status)) return;
    const exclCode = hasSetupError(cur, "audit-input-lost")
      ? "audit-input-lost"
      : hasSetupError(cur, "review-verdict-unreadable")
        ? "review-verdict-unreadable"
        : hasSetupError(cur, "spec-code-violation")
          ? "spec-code-violation"
          : hasSetupError(cur, "role-path-violation")
            ? "role-path-violation"
          : hasSetupError(cur, "result-base-missing-opt-out")
            ? "result-base-missing-opt-out"
          : hasSetupError(cur, "remote-pull-failed")
            ? "remote-pull-failed"
            : null;
    if (cur.level === RELEASE_AUDIT_LEVEL && isActive(cur.status) && !exclCode) {
      markReleaseAuditReissuePending(cur, "failed");
      clearMarks(cur.id);
      await afterOutcomeStatus(store.get(cur.id) ?? cur, "failed", errorText);
      return;
    }
    // §5.4 r23/r34.38: `failed` with autoFallback reissues through the
    // confirmed-stop gate (`reissue-decision-pending` in the same UPDATE).
    // Without autoFallback (or with an exclusion code), `markFailedFinal`
    // stamps `status = 'failed'`, `finished_at` and `chain-exhausted` in
    // one single UPDATE — no undecided intermediate state exists.
    if (info.level?.autoFallback && !exclCode) {
      if (!store.setOutcomeStatus(cur.id, "failed", now())) return;
      clearMarks(cur.id);
      await afterOutcomeStatus(store.get(cur.id) ?? cur, "failed", errorText);
      return;
    }
    const finalReason = exclCode
      ? `excluded:${exclCode}`
      : "auto-fallback-off";
    if (!store.markFailedFinal(cur.id, finalReason, now())) return;
    clearMarks(cur.id);
    const updated = store.get(cur.id) ?? cur;
    await cleanupActivePublicRound(deps.publicEgress, cur.id);
    // §64.5 п.8: a refused round is stopped even without a reissue; a stop
    // that is not confirmed goes to the §7 watchdog-stop loop.
    if (isGuardedRound(updated.attach) && isPublicEgressDenied(updated.attach)) {
      await confirmStop(updated);
    }
    // §16.1/PLUG-184: a final `failed` without autoFallback still owns a
    // stop — the queued BB auto-retry is cancelled first so the dead
    // executor cannot lift back; a failed cancel retries through the
    // §7 watchdog-stop loop.
    const cancelled = await ensureRetryCancelled(updated);
    if (cancelled !== true) {
      store.addSetupError(
        updated.id,
        "watchdog-stop",
        t("wd.stopNotConfirmed", { cancelled }),
      );
    }
    await report(
      updated,
      t("wd.failedReport", {
        task: updated.task_key,
        route: updated.route,
        thread: updated.thread_id ?? "—",
        error: errorText.slice(0, 300),
      }),
      { result: true },
    );
    if (isRemoteDelegationRow(updated)) {
      await cleanupRemoteRowBestEffort(updated);
    }
  };

  /** The row left `running` or its cancellation is under way — the outcome
   * belongs to whoever did that. */
  const isCancelledOrInactive = (id: number): boolean => {
    const current = store.get(id);
    return (
      !current ||
      current.status !== "running" ||
      hasSetupError(current, "coordinator-cancel") ||
      hasSetupError(current, "coordinator-cancel-pending")
    );
  };

  /** The executor's last answer; null — empty or unreadable. */
  const readExecutorAnswer = async (row: DelegationRow): Promise<string | null> => {
    if (!row.thread_id) return null;
    try {
      return (await deps.threads.output({ threadId: row.thread_id }))?.output ?? null;
    } catch {
      return null;
    }
  };

  /**
   * §50.2 п.5 (PLUG-608): the round's tip does not contain its base — not a
   * result. One diagnostic comment on the task per tip, then the ordinary
   * `failed`; with the opt-out marker the executor stopped on a question, so
   * the failure is final and the question waits for the coordinator.
   */
  const rejectResultWithoutBase = async (
    row: DelegationRow,
    found: { baseSha: string; headSha: string; branch: string | null; dirty: boolean },
    answer: string | null,
  ): Promise<void> => {
    if (isCancelledOrInactive(row.id)) return;
    // The marker is searched in the raw, full answer; only the excerpt is
    // redacted and cut.
    const optOut = PREFINISH_OPT_OUT_RE.test(answer ?? "");
    const mark = `base ${found.baseSha}, tip ${found.headSha}`;
    let seen = false;
    try {
      seen = (JSON.parse(store.get(row.id)!.setup_errors) as SetupError[]).some(
        (e) => e?.step === "result-base-missing" && e.message === mark,
      );
    } catch {
      // Corrupt setup_errors remember nothing — comment again.
    }
    if (!seen) {
      const full = (answer ?? "").trim();
      const redacted = full
        ? createDlpEngine({ knownSecrets: extractSecretCandidates(full) }).redactSecretsOnly(full)
        : "";
      const from = optOut ? Math.max(0, redacted.search(PREFINISH_OPT_OUT_RE)) : 0;
      await commentOnTask(
        row,
        t("wd.resultBaseMissingComment", {
          route: row.route,
          branch: found.branch ?? "—",
          sha: found.headSha,
          base: found.baseSha,
          dirty: t(found.dirty ? "wd.resultBaseDirtyYes" : "wd.resultBaseDirtyNo"),
          answer:
            redacted.slice(from, from + RESULT_BASE_ANSWER_CHARS) || t("wd.resultBaseNoAnswer"),
        }),
      );
      if (isCancelledOrInactive(row.id)) return;
    }
    store.inTransaction(() => {
      store.addSetupError(row.id, "result-base-missing", mark);
      if (optOut) store.addSetupError(row.id, "result-base-missing-opt-out", mark);
    });
    await toFailed(
      store.get(row.id) ?? row,
      t("wd.resultBaseMissing", {
        base7: found.baseSha.slice(0, 7),
        sha7: found.headSha.slice(0, 7),
      }),
      { infrastructureFailover: false },
    );
  };

  const toCancelled = async (row: DelegationRow, reason: string) => {
    if (await failIfPublicDenied(row.id)) return;
    await stopRemoteLeaseLoop(row.id);
    await stopRemoteCheckpointLoop(row.id);
    const fresh = store.get(row.id);
    if (!fresh || !isActive(fresh.status) || hasSetupError(fresh, "coordinator-cancel-pending")) return;
    store.setStatus(fresh.id, "cancelled");
    await cleanupActivePublicRound(deps.publicEgress, fresh.id);
    deps.workerPoolHealth?.releaseDelegateSlot(fresh.id);
    if (isRemoteDelegationRow(fresh)) {
      store.closeRemoteEpoch(fresh.task_key);
      await fenceRemoteRowBestEffort(fresh, `cancelled: ${reason}`);
    }
    clearMarks(fresh.id);
    // §16.1/PLUG-184: a cancelled row's queued auto-retry would lift the
    // stopped thread back — drop it best-effort (the thread is already
    // gone or stopped, so a failure only logs).
    const retryCancel = await ensureRetryCancelled(fresh);
    if (retryCancel !== true) {
      log.warn?.(
        `orchestrator: cancelled #${fresh.id} auto-retry: ${retryCancel}`,
      );
    }
    // §5.3: comment, no reissue. The interrupt/archive/delete already
    // stopped the thread — nothing to stop.
    await commentOnTask(
      fresh,
      t("wd.cancelledComment", {
        reason,
        task: fresh.task_key,
        route: fresh.route,
        thread: fresh.thread_id ?? "—",
      }),
    );
    // §16.5: cancelled delivers a result too — the same one-message
    // format as `done` («без отчёта» when the output is empty).
    const finished = store.get(fresh.id) ?? fresh;
    await collectRoundResult(finished);
    await deliverResult(finished);
    if (isRemoteDelegationRow(finished)) {
      await cleanupRemoteRowBestEffort(finished);
    }
  };

  // ── Event stream (§5.1) ──────────────────────────────────────────────

  /**
   * §5.1/§16.5: a response event sets the turn's first-response marker and
   * refreshes `last_response_at` (the `idleSeconds` clock). The DB write
   * is throttled — a delta stream fires far more often than the 30-minute
   * silence window needs.
   */
  const bumpResponse = (id: number, row: DelegationRow, at: number) => {
    store.setFirstResponse(id, at);
    if (row.last_response_at == null || at - row.last_response_at > 10_000) {
      store.setLastResponse(id, at);
      // §16.5/PLUG-184: a response after the silence notice re-arms it.
      store.clearSetupError(id, "idle-notified");
    }
  };

  /**
   * One stream event → delegation markers; returns true when the event
   * terminated the delegation (quota) and the batch should stop.
   */
  const applyStreamEvent = async (
    id: number,
    ev: WatchdogThreadEvent,
  ): Promise<boolean> => {
    const row = store.get(id);
    if (!row || !isActive(row.status)) return true;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    if (ev.type === "turn/started") {
      store.setTurnStarted(id, ev.createdAt);
      store.clearSetupError(id, "resume-await"); // the resumed turn began
      // §16.1: the queued provider retry materialized — clear its mark.
      store.clearSetupError(id, "provider-retry-pending");
      interrupted.delete(id);
      return false;
    }
    if (ev.type === "system/thread/interrupted") {
      // §5.3 rev 13: only `manual-stop` cancels a delegation; every other
      // reason resumes first and stalls on repeat.
      const reason =
        typeof data.reason === "string" ? data.reason : "unknown";
      if (reason === "manual-stop") {
        interrupted.add(id);
        return false;
      }
      return handleInterrupted(row, reason, ev.createdAt);
    }
    if (ev.type === "provider/error" || ev.type === "system/error") {
      const text = errorTextOf(data);
      const status = eventHttpStatus(ev);
      const refusal = text || status !== undefined
        ? { text: text ?? "", at: ev.createdAt, ...(status !== undefined ? { status } : {}) }
        : undefined;
      if (refusal) lastErrorText.set(id, refusal);
      // §5.2 rev 13: a provider that says "I will retry" is not a quota.
      if (data.willRetry === true) return false;
      // §16.1: mid-turn quota is decided by the typed category (and §64.8 empty balance).
      const category = (
        data.errorInfo as { category?: unknown } | undefined
      )?.category;
      if (
        (typeof category === "string" && QUOTA_CATEGORIES.has(category)) ||
        isEmptyBalance(text, status)
      ) {
        const label = typeof category === "string" && QUOTA_CATEGORIES.has(category)
          ? category
          : status === 402
            ? "HTTP 402"
            : "empty-balance";
        await toQuota(
          row,
          `${ev.type}: ${label}${text ? ` — ${text.slice(0, 200)}` : ""}`,
          refusal,
        );
        return true;
      }
      return false;
    }
    if (ev.type === "turn/completed") {
      // §5.2: the turn's own error text is a quota fallback signal too —
      // a lost turn.failed lifecycle event must not hide a rate limit.
      const errText = errorTextOf(
        data.error as Record<string, unknown> | undefined,
      );
      const status = eventHttpStatus(ev);
      if (errText || status === 402) {
        const refusal = {
          text: errText ?? "",
          at: ev.createdAt,
          ...(status !== undefined ? { status } : {}),
        };
        lastErrorText.set(id, refusal);
        const info = await routeInfo(row);
        if (matchesQuota(errText ?? "", info.patterns, status)) {
          await toQuota(row, `turn/completed: ${(errText ?? `HTTP ${status}`).slice(0, 200)}`, refusal);
          return true;
        }
      }
      return false;
    }
    if (ev.type === "item/started" || ev.type === "item/completed") {
      const item = data.item as { type?: unknown } | undefined;
      if (item?.type !== "userMessage") {
        bumpResponse(id, row, ev.createdAt);
      }
      return false;
    }
    if (RESPONSE_EVENT_TYPES.has(ev.type)) {
      bumpResponse(id, row, ev.createdAt);
    }
    return false;
  };

  /**
   * Read the thread's events after `last_seq`, applying §5 to each.
   * Returns false when the journal could not be fully read — §5.1 rev 18:
   * an unread journal is not silence, so no outcome may be decided on it.
   */
  const processStream = async (row: DelegationRow): Promise<boolean> => {
    if (!row.thread_id) return true;
    let after = row.last_seq ?? 0;
    for (let page = 0; page < EVENT_MAX_PAGES; page++) {
      let events: WatchdogThreadEvent[];
      try {
        events = await deps.threads.events.list({
          threadId: row.thread_id,
          afterSeq: String(Math.max(after, 0)),
          order: "asc",
          limit: String(EVENT_PAGE_SIZE),
        });
      } catch (e) {
        log.warn?.(
          `orchestrator: events.list ${row.thread_id}: ${message(e)}`,
        );
        return false;
      }
      if (events.length === 0) return true;
      for (const ev of events) {
        after = Math.max(after, ev.seq);
        const terminal = await applyStreamEvent(row.id, ev);
        store.advanceLastSeq(row.id, ev.seq);
        if (terminal) return true;
      }
      if (events.length < EVENT_PAGE_SIZE) return true;
    }
    // Page cap hit with a full last page — the journal may hold more.
    return false;
  };

  /**
   * The done/cancelled gate (§5.3): an interrupt counts only when it came
   * after the latest turn start — either seen in the stream just now or
   * still sitting in the event log (plugin restart lost the in-memory flag).
   * Returns null when the journal could not be read — §5.1 rev 18: an
   * unreadable journal is "unknown", not "no interrupt".
   */
  const recentInterrupt = async (
    row: DelegationRow,
  ): Promise<boolean | null> => {
    if (interrupted.has(row.id)) return true;
    if (!row.thread_id) return false;
    try {
      const events = await deps.threads.events.list({
        threadId: row.thread_id,
        order: "desc",
        limit: "50",
        types: ["system/thread/interrupted"],
      });
      return events.some(
        (ev) =>
          (ev.data as { reason?: unknown } | null | undefined)?.reason ===
            "manual-stop" &&
          (row.turn_started_at == null || ev.createdAt >= row.turn_started_at),
      );
    } catch {
      return null;
    }
  };

  /**
   * §5.3 r23 `errored`: collect the current turn's tail (newest → oldest
   * up to its start). When the tail holds a `turn/completed`, that event
   * alone decides: only `status = "failed"` or an `error` field is
   * errored — `interrupted` is a new-message/stop interruption, not an
   * error, and errors arriving AFTER the completion (the agent process
   * exiting, stray provider noise) never count (PLUG-176). Without a
   * `turn/completed`, the newest verdict event decides: a trailing
   * `turn.failed` or `provider/error`/`system/error` without
   * `willRetry = true` ends the turn errored, while a response event or a
   * retrying error means the agent kept working. Returns null when the
   * journal cannot be read — unknown is not "clean" (§5.1 rev 18).
   */
  const lastTurnError = async (
    row: DelegationRow,
  ): Promise<TurnTailVerdict | null> => {
    if (!row.thread_id) return { clean: true, completed: false, interrupted: false };
    let events: WatchdogThreadEvent[];
    try {
      events = await deps.threads.events.list({
        threadId: row.thread_id,
        order: "desc",
        limit: "100",
      });
    } catch (e) {
      log.warn?.(
        `orchestrator: events.tail ${row.thread_id}: ${message(e)}`,
      );
      return null;
    }
    return turnTailVerdict(events, row.turn_started_at);
  };

  /**
   * §5.3 `errored`: first time — «продолжай» to the executor and one line
   * to the coordinator, `running` stays (resume_count + 1); a repeat
   * `errored` is `failed` and follows §5.4. Quota and unavailable texts
   * still outrank the safety outcome.
   */
  const handleErrored = async (
    row: DelegationRow,
    refusal: QuotaRefusal & { category?: string },
    at: number,
  ) => {
    const { text, category } = refusal;
    if (await failIfPublicDenied(row.id)) return;
    const fresh = store.get(row.id);
    if (!fresh || fresh.status !== "running") return;
    // §16.1: a queued BB auto-retry is not an `errored` — checked first.
    if (await retryBlocksOutcome(fresh)) return;
    const info = await routeInfo(fresh);
    if (
      (category !== undefined && QUOTA_CATEGORIES.has(category)) ||
      matchesQuota(text, info.patterns, refusal.status)
    ) {
      await toQuota(fresh, `errored: ${text.slice(0, 200)}`, refusal);
      return;
    }
    if (isUnavailable(fresh, text, info.unavailablePatterns)) {
      await toUnavailable(fresh, `errored: ${text.slice(0, 200)}`);
      return;
    }
    if (hasSetupError(fresh, "errored-resume-sent")) {
      await toFailed(fresh, t("wd.erroredAgain", { text: text.slice(0, 200) }));
      return;
    }
    // The resume opens a new first-response window — `resume-await`
    // carries the kind so the timer and the idle pass can tell an errored
    // resume (→ `failed` on repeat) from an interrupted one (→ `stalled`).
    store.bumpResume(fresh.id);
    store.setTurnStarted(fresh.id, at);
    store.addSetupError(fresh.id, "resume-await", `errored: ${text.slice(0, 200)}`);
    store.addSetupError(fresh.id, "errored-resume-sent", "1");
    await sendToExecutor(
      fresh,
      t("wd.resumeErrored", { text: text.slice(0, 300) }),
    );
    await notifyCoordinator(
      fresh,
      t("wd.resumedErrored", {
        task: fresh.task_key,
        route: fresh.route,
        thread: fresh.thread_id ?? "—",
        n: fresh.resume_count + 1,
        text: text.slice(0, 300),
      }),
    );
  };

  /**
   * §4.1 round result at `done`: the executor's worktree answers — its
   * branch, HEAD, commit count over the merge base and cleanliness — into
   * `result_*`. A foreign branch, zero commits or a dirty copy gets one
   * coordinator line. Review-level and auditor delegations commit
   * nothing, so the check does not run for them; env/git failures land
   * in `round-result`, never in the outcome.
   */
  const probeRoundResult = async (
    row: DelegationRow,
    opts?: {
      verifiedSha?: string;
      verifyHead?: (path: string, sha: string) => Promise<boolean>;
      onError?: (error: string) => void;
    },
  ) => {
    // §6.2 п.1, §6.4 п.3 (PLUG-486): remote delegations NEVER query local
    // `deps.round.environment(row.thread_id)` (the worker path lives on a remote host).
    if (isRemoteDelegationRow(row)) return null;
    if (!deps.round || !row.thread_id) return null;
    if (row.level === "review") return null;
    // custom-roles §8 п.4: a pinned round classifies by its revision.
    const pinned = row.role_pack_rev != null;
    const policy = await monitoringPolicyForRow(row);
    // §50.2 п.3: an auditor round is known by its role, not the level name.
    if (isAuditorDelegationRow(row, policy)) return null;
    if (pinned && pinnedRoundRole(row, policy) === "release-auditor") return null;
    try {
      const env = await deps.round.environment(row.thread_id);
      if (!env?.path) {
        opts?.onError?.(t("wd.noEnv"));
        return null;
      }
      const git = (args: string[]) => deps.round!.git(env.path!, args);
      const sha = pinned && opts?.verifiedSha
        ? opts.verifiedSha
        : (await git(["rev-parse", "HEAD"])).trim();
      if (pinned && !opts?.verifiedSha && opts?.verifyHead &&
          !(await opts.verifyHead(env.path, sha))) {
        return null;
      }
      const branch = await git(["symbolic-ref", "--short", "HEAD"])
        .then((s) => s.trim())
        .catch(() => null);
      // PLUG-250: untracked `node_modules` (a directory or a symlink)
      // is reproducible dependency state, not uncommitted work — every
      // other status line still counts as dirty.
      const dirty = (await git(["status", "--porcelain"]))
        .split("\n")
        .some((l) => {
          const p = l.trim();
          if (!p.startsWith("?? ")) return p.length > 0;
          const f = p.slice(3).replace(/\/$/, "");
          return f !== "node_modules" && !f.endsWith("/node_modules");
        });
      // §50.2 п.2–3 (PLUG-608): the base is checked before anything is
      // counted — `rev-list` on an absent commit would throw and lose the
      // whole snapshot. A pinned round has its own gate (§50.2 п.10).
      const baseRef = pinned ? null : continueBaseRef(row);
      const base: RoundBaseCheck | null = baseRef
        ? await checkRoundBase((args) => deps.round!.gitResult(env.path!, args), baseRef, sha)
        : null;
      // §17.2 (мелко 1): the round's own commits are counted from the
      // round's start — the dispatch base (заходы 2+) or the branch's
      // reflog «branch: Created from <sha>» entry (заход 1, §16.3) —
      // never from `mergeBaseBranch`, whose drift made «коммитов нет»
      // unsound in later rounds.
      let commits: number | null = null;
      // custom-roles §2 п.1: a pinned round counts from its immutable anchor.
      let start = pinned
        ? row.role_pack_base_sha?.trim() || null
        : base?.state === "contained" ? base.sha : null;
      if (!start && !pinned && !base) {
        const ref = (branch ?? env.branchName)?.trim();
        if (ref) {
          const reflog = await git([
            "log",
            "-g",
            "--format=%H%x00%gs",
            `refs/heads/${ref}`,
          ]).catch(() => "");
          for (const line of reflog.split("\n")) {
            const sep = line.indexOf("\0");
            if (sep < 0) continue;
            if (/^branch: Created from\b/.test(line.slice(sep + 1))) {
              start = line.slice(0, sep);
              break;
            }
          }
        }
      }
      if (start) {
        const out = await git(["rev-list", "--count", `${start}..${sha}`]);
        const n = Number(out.trim());
        commits = Number.isFinite(n) ? n : 0;
      }
      // §17.2 r26 (PLUG-211 С3): no start anchor at all — «коммитов нет»
      // cannot be proven; `commits` stays null rather than a false alarm.
      // §50.3 п.2: neither does a base that is missing or undetermined —
      // «Created from» never stands in for it.
      return { env, git, branch, sha, commits, dirty, start, base };
    } catch (e) {
      opts?.onError?.(message(e));
      return null;
    }
  };

  type RoundProbe = NonNullable<Awaited<ReturnType<typeof probeRoundResult>>>;

  const collectRoundResult = async (
    row: DelegationRow,
    opts?: {
      verifiedSha?: string;
      prefinishExhausted?: number;
      /** §53.5 п.6 (PLUG-631): a no-code round closed without its final
       * report after this many reminders — recorded on every exit. */
      noFinalReport?: number;
      /** §50.2 п.3: the snapshot the idle evaluation already judged —
       * recorded as is, HEAD is not read again. */
      snapshot?: { probe: RoundProbe | null; error?: string };
    },
  ) => {
    const finalReportDoubts = opts?.noFinalReport
      ? [
          t("wd.noFinalReport"),
          t("wd.prefinishExhausted", { n: opts.noFinalReport }),
        ]
      : [];
    const recordFinalReportDoubts = () => {
      if (finalReportDoubts.length) {
        store.setSetupError(row.id, "round-problems", finalReportDoubts.join("; "));
      }
    };
    try {
      let resultError: string | undefined = opts?.snapshot?.error;
      let pathViolation: string | undefined;
      const probe = opts?.snapshot ? opts.snapshot.probe : await probeRoundResult(row, {
        verifiedSha: opts?.verifiedSha,
        onError: (error) => { resultError = error; },
        verifyHead: async (repoPath, resultSha) => {
          const gate = await verifyRolePackPathsRange(
            { repoPath, row: rolePackPinOf(row), rev: rolePackRevOf(row), resultSha },
            rolePackGateDeps(),
          );
          if (!gate.ok) {
            pathViolation = rolePackViolationSummary(gate.violations);
          }
          return gate.ok;
        },
      });
      if (resultError !== undefined) store.addSetupError(row.id, "round-result", resultError);
      if (pathViolation !== undefined) store.addSetupError(row.id, "role-path-violation", pathViolation);
      if (!probe) {
        recordFinalReportDoubts();
        return;
      }
      const { env, git, branch, sha, commits, dirty, start } = probe;
      // §50.2 п.4, п.8: a tip without the round's base is never recorded.
      if (probe.base?.state === "unknown") {
        store.addSetupError(
          row.id,
          "round-result",
          t("wd.resultBaseUnknown", { base: probe.base.sha ?? probe.base.ref }),
        );
        recordFinalReportDoubts();
        return;
      }
      if (probe.base?.state === "missing") {
        log.warn?.(
          `orchestrator: round result #${row.id} (${row.status}) not recorded: ` +
            `tip ${sha} does not contain base ${probe.base.sha}`,
        );
        return;
      }
      store.setRoundResult(row.id, {
        envId: env.id ?? null,
        branch,
        sha,
        commits,
        dirty,
      });
      // §24.2 (r33.5): stage the round's plugin work — the paths the
      // task's commits touched (from the merge base with origin/main to
      // `sha`), which of them are UI, and the plugin they belong to.
      // A failure here never fails the round result.
      try {
        let filesBase: string | null = null;
        const candidateRefs: string[] = [];
        if (env.mergeBaseBranch) {
          candidateRefs.push(
            `origin/${env.mergeBaseBranch}`,
            env.mergeBaseBranch,
          );
        }
        candidateRefs.push("origin/main", "main", "origin/master", "master");
        for (const ref of candidateRefs) {
          const mb = await git(["merge-base", sha, ref]).catch(() => "");
          if (mb.trim()) {
            filesBase = mb.trim();
            break;
          }
        }
        if (!filesBase && start) {
          filesBase = start;
        }
        if (filesBase) {
          const changed = (
            await git(["diff", "--name-only", filesBase, sha])
          )
            .split("\n")
            .filter(Boolean);
          if (changed.length) {
            const uiFiles = changed.filter(isPluginUiFile);
            store.recordStagedFeature({
              taskKey: row.task_key,
              projectId: row.project_id,
              pluginName: pluginNameForPaths(
                uiFiles.length ? uiFiles : changed,
                env.path!,
              ),
              branchName: branch,
              resultSha: sha,
              uiTouched: uiFiles.length > 0,
              uiFiles,
            });
          }
        }
      } catch (e) {
        log.warn?.(
          `orchestrator: staged feature ${row.task_key}: ${message(e)}`,
        );
      }
      const problems: string[] = [];
      if (env.branchName && branch !== env.branchName) {
        problems.push(
          t("wd.wrongBranch", { branch: branch ?? "—", expected: env.branchName }),
        );
      }
      // §16.5 one channel (PLUG-184): the doubts ride the single result
      // message, not a second send. «Коммитов нет» is noise for a
      // cancelled round — the executor may have been stopped mid-work.
      // §4.1 r28: a `no_code` delegation expects NO commits — «коммитов
      // нет» never applies; commits that appeared anyway are the doubt.
      if (row.no_code) {
        if (commits !== null && commits > 0) {
          problems.push(t("wd.noCodeCommits", { n: commits }));
        }
      } else if (commits === 0 && row.status !== "cancelled") {
        problems.push(t("wd.noCommits"));
      }
      if (dirty) problems.push(t("wd.dirtyCopy"));
      if (opts?.prefinishExhausted && (dirty || commits === 0)) {
        problems.push(t("wd.prefinishExhausted", { n: opts.prefinishExhausted }));
      }
      problems.push(...finalReportDoubts);
      if (problems.length) {
        store.addSetupError(row.id, "round-problems", problems.join("; "));
      } else {
        store.clearSetupError(row.id, "round-problems");
      }
    } catch (e) {
      store.addSetupError(row.id, "round-result", message(e));
      recordFinalReportDoubts();
    }
  };

  /**
   * §16.2: a `turn/started` after the last processed seq on a finished
   * delegation (`done`/`failed`/`cancelled`) means BB or the coordinator
   * started the thread again — a queued provider retry materializing, a
   * `bb thread tell` lifting the thread back, anything. Without another
   * ACTIVE delegation on the task the row goes back to `running`
   * (`revived_count += 1`); this also covers the `autoFallback = false`
   * `failed` BB revives without supervision and the tell-interrupted
   * `done`. With another active delegation the duplicate turn is stopped
   * and the coordinator hears one line. Returns true when the row's
   * outcome must NOT be delivered/decided right now.
   */
  /**
   * §16.2/PLUG-184: a rogue turn on a finished delegation is suppressed —
   * the queued BB auto-retry is cancelled FIRST (§16.1 ordering), then
   * the thread is stopped and the stop is confirmed by a read-back
   * (idle|error|gone per §16.5). A confirmed stop advances last_seq past
   * this wake; an unconfirmed one leaves it, so the next event pass
   * retries — suppression is repeatable, never a one-shot mark. The
   * coordinator hears exactly one line (`revived-suppressed`).
   */
  const suppressWake = async (
    row: DelegationRow,
    turnSeq: number,
    reason: string,
  ) => {
    const cancelErr = await ensureRetryCancelled(row);
    if (cancelErr !== true) {
      log.warn?.(
        `orchestrator: suppress #${row.id} auto-retry cancel: ${cancelErr}`,
      );
    }
    // §17.2 (e2e 4): the suppressed turn is a past round — mute BB's
    // «child interrupted» notice for the stop; the plugin's own
    // `revived-suppressed` line is the sanctioned channel. §17.2 r26
    // (PLUG-211 Б4): the `notify-muted` mark lands BEFORE `off` — a
    // crash or a failed `auto` must not leave the thread muted forever
    // (the §7 pass restores `auto` while the mark stands).
    store.addSetupError(row.id, NOTIFY_MUTED_STEP, row.thread_id!);
    await setParentNotify(row.thread_id!, "off");
    let confirmed = false;
    try {
      await deps.threads.stop({ threadId: row.thread_id! });
      const t = await getThread(row.thread_id!).catch(() => null);
      confirmed =
        !t ||
        !!t.deletedAt ||
        !!t.archivedAt ||
        t.status === "idle" ||
        t.status === "error";
    } catch (e) {
      if (/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
        confirmed = true;
      } else {
        log.warn?.(
          `orchestrator: suppress stop ${row.thread_id}: ${message(e)}`,
        );
      }
    }
    if (confirmed) {
      // This wake is handled — a NEW turn/started re-fires suppression.
      store.advanceLastSeq(row.id, turnSeq);
      // §17.2 r26 (PLUG-211 Б4): a failed `auto` keeps the mark — the §7
      // pass retries the restore instead of dropping the thread's
      // delivery forever.
      if (
        await setParentNotify(row.thread_id!, desiredParentNotify(row))
      ) {
        store.clearSetupError(row.id, NOTIFY_MUTED_STEP);
      }
    } else {
      log.warn?.(
        `orchestrator: suppress stop of ${row.thread_id} unconfirmed — next pass retries`,
      );
    }
    const cur = store.get(row.id) ?? row;
    if (!hasSetupError(cur, "revived-suppressed")) {
      store.addSetupError(
        row.id,
        "revived-suppressed",
        "coordinator notified",
      );
      await notifyCoordinator(
        row,
        t("wd.revived", {
          task: row.task_key,
          thread: row.thread_id ?? "—",
          status: row.status,
          reason,
          action: confirmed ? t("wd.stopped") : t("wd.stopping"),
        }),
      );
    }
  };

  /**
   * §16.2 r25 (PLUG-193): a wake opened ONLY by tracker comment
   * notifications is not a revive and never reaches the coordinator —
   * the rogue turn of a TERMINAL delegation is just stopped (the plugin
   * journal records it), the status stands and the cursor moves past
   * the consumed turn. The stop is confirmed by a read-back like
   * suppressWake's; an unconfirmed stop keeps the cursor so the next
   * pass retries.
   */
  const silentStopWake = async (row: DelegationRow, turnSeq: number) => {
    let confirmed = false;
    // §16.2 (spec 560588a): the thread's own auto-retry rows go BEFORE
    // the silent stop — an uncancelled retry would lift the rogue turn
    // back; a failed cancel is an unconfirmed stop retried next pass.
    const cancelled = await ensureRetryCancelled(row);
    if (cancelled !== true) {
      log.warn?.(
        `orchestrator: tracker-wake stop of ${row.thread_id} ` +
          `unconfirmed — auto-retry cancel: ${cancelled}`,
      );
      return;
    }
    // §17.2 (e2e 4 + r26 PLUG-211 Б4): mute BB's «child interrupted»
    // notice for the stop — a stopped turn's outcome would otherwise
    // reach the coordinator as a second child-completed. The mark is
    // written BEFORE `off`; `auto` returns once the stop confirms, and
    // the §7 pass restores it whenever the restore never landed.
    store.addSetupError(row.id, NOTIFY_MUTED_STEP, row.thread_id!);
    await setParentNotify(row.thread_id!, "off");
    try {
      await deps.threads.stop({ threadId: row.thread_id! });
      const t = await getThread(row.thread_id!).catch(() => null);
      confirmed =
        !t ||
        !!t.deletedAt ||
        !!t.archivedAt ||
        t.status === "idle" ||
        t.status === "error";
    } catch (e) {
      if (/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
        confirmed = true;
      } else {
        log.warn?.(
          `orchestrator: tracker-wake stop ${row.thread_id}: ${message(e)}`,
        );
      }
    }
    if (confirmed) {
      store.advanceLastSeq(row.id, turnSeq);
      // §17.2 (r26 PLUG-211 Б4): the mute was for the stop — restore
      // delivery afterwards; a failed restore keeps the mark for §7.
      // §2 r10 п.4 (release): the auditor's expected mode is `off`.
      if (
        await setParentNotify(row.thread_id!, desiredParentNotify(row))
      ) {
        store.clearSetupError(row.id, NOTIFY_MUTED_STEP);
      }
      log.info?.(
        `orchestrator: delegation #${row.id} tracker wake ` +
          `stopped silently (turn seq ${turnSeq})`,
      );
    } else {
      log.warn?.(
        `orchestrator: tracker-wake stop of ${row.thread_id} ` +
          `unconfirmed — next pass retries`,
      );
    }
  };

  /**
   * §16.2 r25 (PLUG-193): the wake verdict reads EVERY
   * `client/turn/requested` above `last_seq` — BB writes the request
   * when a message is QUEUED, not when its turn starts, so judging each
   * `turn/started` by the request right before it misreads queued
   * batches: a coordinator's tell arriving mid-turn between two tracker
   * comments was consumed as a tracker wake and the executor worked
   * unsupervised. All-requests-tracker → silent stop, status stands,
   * cursor consumed. Any other request — or none at all (an
   * unattributed turn such as an auto-retry resume) — → the general
   * rule: superseded/newer → suppress, otherwise revive. A full window
   * is read on — the "all requests are tracker" verdict needs EVERY
   * request after `last_seq`, so the scan keeps paging (pages ≤100,
   * §5.1 rev 18) until the journal tail is reached (PLUG-196).
   */
  type WakeVerdict =
    | "none"
    | "silent"
    | "revived"
    | "suppressed"
    | "unreadable";
  const scanTerminalWake = async (
    row: DelegationRow,
  ): Promise<WakeVerdict> => {
    const events: WatchdogThreadEvent[] = [];
    try {
      let after = row.last_seq ?? 0;
      let tailReached = false;
      for (let page = 0; page < EVENT_MAX_PAGES; page++) {
        const chunk = await deps.threads.events.list({
          threadId: row.thread_id!,
          afterSeq: String(after),
          order: "asc",
          limit: "50",
          types: ["turn/started", "client/turn/requested"],
        });
        events.push(...chunk);
        if (chunk.length < 50) {
          tailReached = true;
          break;
        }
        after = Math.max(...chunk.map((e) => e.seq));
      }
      if (!tailReached) {
        // Page cap hit with a full last page — the tail is unread, the
        // all-tracker verdict would be unproven. Defer to a later pass.
        log.warn?.(
          `orchestrator: revive check ${row.thread_id}: page cap reached`,
        );
        return "unreadable";
      }
    } catch (e) {
      log.warn?.(
        `orchestrator: revive check ${row.thread_id}: ${message(e)}`,
      );
      return "unreadable"; // a later pass re-checks
    }
    const starts = events.filter((e) => e.type === "turn/started");
    if (starts.length === 0) return "none";
    const turnSeq = Math.max(...starts.map((e) => e.seq));
    const requests = events.filter(
      (e) => e.type === "client/turn/requested",
    );
    if (
      requests.length > 0 &&
      requests.every((r) =>
        requestText(r).startsWith(TRACKER_COMMENT_PREFIX),
      )
    ) {
      await silentStopWake(row, turnSeq);
      return "silent";
    }
    const superseded = SUPERSEDED.has(row.status);
    const newer = store.hasNewerForTask(row.task_key, row.id);
    if (superseded || newer) {
      await suppressWake(
        row,
        turnSeq,
        newer
          ? t("wd.newerExists")
          : t("wd.outcomeRecorded", { status: row.status }),
      );
      return "suppressed";
    }
    if (!store.revive(row.id)) {
      // Lost the race — another delegation of the task is active
      // (the revive() transaction guards the partial unique index).
      await suppressWake(
        row,
        turnSeq,
        t("wd.newerExists"),
      );
      return "suppressed";
    }
    clearMarks(row.id);
    log.info?.(`orchestrator: delegation #${row.id} revived (turn/started)`);
    // Drain the stream so the new turn's `turn/started` reopens
    // supervision (turn_started_at, cleared marks).
    await processStream(store.get(row.id) ?? row);
    return "revived";
  };

  const maybeRevive = async (row: DelegationRow): Promise<boolean> => {
    if (
      !row.thread_id ||
      !(REVIVABLE.has(row.status) || SUPERSEDED.has(row.status))
    ) {
      return false;
    }
    const verdict = await scanTerminalWake(row);
    // A finished row keeps delivering its outcome; "suppressed" blocks
    // only for superseded statuses (they never reach the delivery list
    // anyway), "revived" always blocks — the outcome is void.
    return (
      verdict === "revived" ||
      (verdict === "suppressed" && SUPERSEDED.has(row.status))
    );
  };

  /**
   * §16.2 r33.10 (PLUG-158): a `bb thread tell` to an executor whose
   * delegation is already `done`/`failed`/`cancelled` flips the thread
   * active before the provider's first `turn/started` lands in the
   * journal — reviving only on the journal event left the rework
   * unsupervised in between. `thread.active` on a REVIVABLE row now
   * revives immediately (`store.revive` → `running`, delivery marks and
   * the terminal setup_errors cleared) and opens the §5.1 first-response
   * and `maxRunSeconds` clocks at once (`turn_started_at = now`).
   *
   * The tracker filter is unchanged: the queued `client/turn/requested`
   * entries after `last_seq` decide — only a genuine (non-tracker)
   * request revives. An all-tracker or request-less wake waits for its
   * `turn/started`, where `scanTerminalWake`'s verdict applies — a
   * tracker request can race this read, so nothing revives here without
   * a proven genuine request; an unreadable journal defers to that
   * same later pass.
   */
  const reviveOnActive = async (row: DelegationRow) => {
    const requests: WatchdogThreadEvent[] = [];
    let tailReached = false;
    try {
      let after = row.last_seq ?? 0;
      for (let page = 0; page < EVENT_MAX_PAGES; page++) {
        const chunk = await deps.threads.events.list({
          threadId: row.thread_id!,
          afterSeq: String(after),
          order: "asc",
          limit: "50",
          types: ["client/turn/requested"],
        });
        requests.push(...chunk);
        if (chunk.length < 50) {
          tailReached = true;
          break;
        }
        after = Math.max(...chunk.map((e) => e.seq));
      }
    } catch (e) {
      log.warn?.(
        `orchestrator: revive-on-active check ${row.thread_id}: ${message(e)}`,
      );
      return;
    }
    if (!tailReached) {
      // The all-tracker verdict needs EVERY request — the tail is
      // unread, a later pass re-checks.
      log.warn?.(
        `orchestrator: revive-on-active check ${row.thread_id}: page cap reached`,
      );
      return;
    }
    if (
      !requests.some(
        (r) => !requestText(r).startsWith(TRACKER_COMMENT_PREFIX),
      )
    ) {
      return;
    }
    const wakeSeq = Math.max(...requests.map((r) => r.seq));
    // §16.2's general rule: a past round (a newer delegation exists) or
    // a lost revive race is a rogue turn — stopped, coordinator hears
    // one line.
    if (
      store.hasNewerForTask(row.task_key, row.id) ||
      !store.revive(row.id)
    ) {
      await suppressWake(row, wakeSeq, t("wd.newerExists"));
      return;
    }
    store.setTurnStarted(row.id, now());
    clearMarks(row.id);
    log.info?.(
      `orchestrator: delegation #${row.id} revived (thread.active)`,
    );
    // Drain the stream — the consumed requests leave the cursor and a
    // landed `turn/started` re-stamps `turn_started_at` with its own
    // createdAt.
    await processStream(store.get(row.id) ?? row);
  };

  /**
   * §16.5: did BB itself report this executor's outcome to the
   * coordinator? The coordinator's journal is scanned (pages ≤ 100,
   * §5.1) for a `client/turn/requested` system message that arrived
   * after the executor's last turn started: `systemMessageKind`
   * `child-completed`/`child-interrupted` with
   * `systemMessageSubject.threadId` = the executor's thread, or a
   * `child-outcome-batch` listing it in `outcomes`. A batch without a
   * thread list never counts — an unattributed batch cannot stand in
   * for a notice about THIS executor (PLUG-200 #4). Returns null when
   * the journal could not be read to its tail: unproven is not "absent".
   */
  const coordinatorSawOutcome = async (
    row: DelegationRow,
  ): Promise<boolean | null> => {
    if (!row.thread_id) return false;
    const since = row.turn_started_at ?? 0;
    let after = 0;
    try {
      for (let page = 0; page < EVENT_MAX_PAGES; page++) {
        const chunk = await deps.threads.events.list({
          threadId: row.coordinator_thread_id,
          afterSeq: String(after),
          order: "asc",
          limit: String(EVENT_PAGE_SIZE),
          types: ["client/turn/requested"],
        });
        for (const e of chunk) {
          if (e.createdAt <= since) continue;
          const d = e.data as
            | {
                systemMessageKind?: unknown;
                systemMessageSubject?: {
                  threadId?: unknown;
                  outcomes?: unknown;
                } | null;
              }
            | null
            | undefined;
          const kind = d?.systemMessageKind;
          const subj = d?.systemMessageSubject;
          if (
            (kind === "child-completed" || kind === "child-interrupted") &&
            subj?.threadId === row.thread_id
          ) {
            return true;
          }
          if (kind === "child-outcome-batch") {
            const outcomes = subj?.outcomes;
            if (
              Array.isArray(outcomes) &&
              outcomes.some(
                (o) =>
                  (o as { threadId?: unknown } | null)?.threadId ===
                  row.thread_id,
              )
            ) {
              return true;
            }
          }
        }
        if (chunk.length < EVENT_PAGE_SIZE) return false;
        after = Math.max(...chunk.map((e) => e.seq));
      }
    } catch (e) {
      log.warn?.(
        `orchestrator: coordinator journal ` +
          `${row.coordinator_thread_id}: ${message(e)}`,
      );
      return null;
    }
    return null; // page cap — the journal tail was not proven
  };

  const parseRowAttach = (row: DelegationRow): Record<string, unknown> | null => {
    if (!row.attach) return null;
    try {
      const parsed = JSON.parse(row.attach);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      return null;
    }
  };

  const currentPolicy = async (
    projectId?: string | null,
  ): Promise<Policy | null> => {
    if (projectId) {
      if (deps.policyForProject) {
        const projPolicy = deps.policyForProject(projectId);
        if (projPolicy) return projPolicy;
      }
      if (deps.loadPolicyForProject) {
        const loaded = await deps
          .loadPolicyForProject(projectId)
          .catch(() => null);
        if (loaded?.policy) return loaded.policy;
      }
    }
    const direct = deps.policy?.();
    if (direct) return direct;
    try {
      return (await deps.loadPolicy()).policy;
    } catch {
      return null;
    }
  };

  /** §35.8 п.3: the implementation level named in the post-spec-review
   * next-step command — the graph task's own code level when possible,
   * otherwise the first executor non-spec policy level. */
  const implementationLevelFor = async (
    row: DelegationRow,
    policy: Policy | null,
  ): Promise<string> => {
    const usable = (name: string | null | undefined): name is string =>
      Boolean(name) &&
      levelRole(policy, name!) === "executor" &&
      !isSpecLevel(policy, name!);
    const taskLevel = store.getTask(row.task_key)?.level;
    if (usable(taskLevel)) return taskLevel!;
    for (const name of ["complex", "medium", "simple"]) {
      if (policy?.levels[name] && usable(name)) return name;
    }
    for (const name of Object.keys(policy?.levels ?? {})) {
      if (usable(name)) return name;
    }
    return "medium";
  };

  /** §35.8 п.3: one compact next-step line for a completed spec_review.
   * It reads the recorded review verdict and follows the effective graph
   * mode: direct commands outside strict, queue/status wording in strict. */
  const specReviewNextStep = async (
    row: DelegationRow,
  ): Promise<string | null> => {
    if (row.status !== "done") return null;
    const attach = parseRowAttach(row);
    if (attach?.kind !== "spec_review") return null;
    const headSha = typeof attach.headSha === "string" && /^[0-9a-f]{40}$/i.test(attach.headSha)
      ? attach.headSha
      : null;
    if (!headSha) return null;

    let verdictPayload: Record<string, unknown> | null = null;
    for (const event of store.listEvents("review.verdict").slice().reverse()) {
      try {
        const payload = JSON.parse(event.payload) as Record<string, unknown>;
        if (payload.delegationId === row.id) {
          verdictPayload = payload;
          break;
        }
      } catch {}
    }
    if (!verdictPayload) return null;
    const verdict = typeof verdictPayload.verdict === "string"
      ? verdictPayload.verdict.toUpperCase()
      : "";
    const blockers = typeof verdictPayload.blockers === "number"
      ? verdictPayload.blockers
      : null;
    const positive = verdict === "OK" && blockers === 0;
    const task = store.getTask(row.task_key);
    const projectId = rowEffectiveProjectId(row) ?? task?.project_id ?? null;
    const policy = await currentPolicy(projectId);
    const mode = deps.workGraphMode?.(projectId);

    if (mode === "strict") {
      if (positive) {
        return t("wd.specNextStrictOk", { key: row.task_key });
      }
      const maxRounds = resolveMaxReviewRounds(policy);
      const manualReturnAllowed = Boolean(
        task &&
        task.route === "feature" &&
        task.node === "spec_review" &&
        task.status === "running" &&
        ((task.spec_review_rounds ?? 0) + 1 < maxRounds),
      );
      return manualReturnAllowed
        ? t("wd.specNextStrictReturn", { key: row.task_key })
        : t("wd.specNextStrictNeutral", { key: row.task_key });
    }

    if (positive) {
      const level = await implementationLevelFor(row, policy);
      return t("wd.specNextImplement", {
        key: row.task_key,
        level,
        headSha,
      });
    }
    const baseSha = typeof attach.baseSha === "string" && /^[0-9a-f]{40}$/i.test(attach.baseSha)
      ? attach.baseSha
      : "<baseSha>";
    return t("wd.specNextAmend", {
      key: row.task_key,
      headSha,
      baseSha,
    });
  };

  /** §56.1 / §56.3 п.2 (PLUG-579): target branch for spec-round own-code check
   * (`target.branch` → project `mergeBaseBranch` → `main`). Never uses the
   * environment's `mergeBaseBranch` or `rolePack.targetBranch`. */
  const specTargetBranchFor = async (row: DelegationRow): Promise<string> => {
    const pid = rowEffectiveProjectId(row);
    const proj = pid && deps.resolveProject
      ? await Promise.resolve(deps.resolveProject(pid)).catch(() => null)
      : (deps.project ?? null);
    const targetBranch =
      typeof proj?.target?.branch === "string" && proj.target.branch.trim()
        ? proj.target.branch.trim()
        : null;
    const projectMergeBase =
      typeof (proj as { mergeBaseBranch?: unknown } | null)?.mergeBaseBranch === "string" &&
      (proj as { mergeBaseBranch: string }).mergeBaseBranch.trim()
        ? (proj as { mergeBaseBranch: string }).mergeBaseBranch.trim()
        : null;
    const raw = targetBranch ?? projectMergeBase ?? "main";
    return raw.replace(/^origin\//, "").trim() || "main";
  };

  /** §35.8 п.6 / §56.2–§56.3 (PLUG-579): positive proof of code paths authored
   * by the spec writer, excluding files cleanly merged from `origin/<target>`.
   * An unreadable environment/git or unresolved base is not treated as a violation. */
  const specRoundCodePaths = async (
    row: DelegationRow,
    opts?: { localHead?: LocalRoundHead | null },
  ): Promise<{ checked: boolean; codePaths: string[] }> => {
    // §6.2 п.1, §6.2 п.4 (PLUG-486): remote spec rounds run `specRoundCodePaths`
    // inside `pullRemoteDelegationIntoQuarantine` against the canonical repo.
    if (isRemoteDelegationRow(row)) return { checked: false, codePaths: [] };
    if (!deps.round || !row.thread_id) return { checked: false, codePaths: [] };
    try {
      let envPath: string | undefined;
      let envBranchName: string | null | undefined;
      let headRef = "HEAD";
      if (opts?.localHead !== undefined) {
        if (!opts.localHead) return { checked: false, codePaths: [] };
        envPath = opts.localHead.envPath;
        envBranchName = opts.localHead.branchName;
        headRef = opts.localHead.headSha;
      } else {
        const env = await deps.round.environment(row.thread_id);
        envPath = env?.path ?? undefined;
        envBranchName = env?.branchName;
      }
      if (!envPath) return { checked: false, codePaths: [] };
      const runGit: GitResultRunner = (args) => deps.round!.gitResult(envPath!, args);
      const configuredBase = continueBaseRef(row);
      let start: string | null = null;
      if (configuredBase) {
        // §56.3 п.4: base is set, but does not resolve (§50.2 `unknown`) — skip.
        start = await resolveContinueBase(runGit, configuredBase);
        if (!start) return { checked: false, codePaths: [] };
      } else {
        const symRes = await runGit(["symbolic-ref", "--short", "HEAD"]).catch(() => ({
          exitCode: null,
          stdout: "",
          stderr: "",
        }));
        const branch = symRes.exitCode === 0 ? symRes.stdout.trim() || null : null;
        const ref = (branch ?? envBranchName)?.trim();
        if (ref) {
          const reflogRes = await runGit([
            "log",
            "-g",
            "--format=%H%x00%gs",
            `refs/heads/${ref}`,
          ]).catch(() => ({ exitCode: null, stdout: "", stderr: "" }));
          if (reflogRes.exitCode === 0) {
            for (const line of reflogRes.stdout.split("\n")) {
              const sep = line.indexOf("\0");
              if (sep < 0) continue;
              if (/^branch: Created from\b/.test(line.slice(sep + 1))) {
                start = line.slice(0, sep);
                break;
              }
            }
          }
        }
      }
      const targetBranch = await specTargetBranchFor(row);
      const refspec = `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`;
      const fetchTarget = async (): Promise<GitResult> => {
        if (deps.cmd) {
          const res = await deps.cmd.run(
            "git",
            ["-C", envPath!, "fetch", "--no-tags", "origin", refspec],
            { timeoutMs: 30_000, env: { GIT_TERMINAL_PROMPT: "0" } },
          );
          return {
            exitCode: res.timedOut ? 124 : res.signal || res.spawnError ? null : res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
          };
        }
        return runGit(["fetch", "--no-tags", "origin", refspec]);
      };
      return await specRoundOwnCode({
        run: runGit,
        start,
        head: headRef,
        targetBranch,
        fetchTarget,
        log: deps.log,
        delegationId: row.id,
      });
    } catch (e) {
      log.warn?.(`orchestrator: spec round diff #${row.id}: ${message(e)}`);
      return { checked: false, codePaths: [] };
    }
  };

  /**
   * §16.5: BB is the primary outcome channel — `parentNotifications =
   * auto` (§4 step 4) makes it report the executor's `done`/`cancelled`
   * to the coordinator itself. RESULT_BB_GRACE_MS after the finished row
   * is first seen (and at every §7 pass until confirmed) the plugin
   * checks the coordinator's journal for BB's notice about the
   * executor's thread; found — `result_notice = bb`, no message.
   * Absent — the plugin's own ONE line (branch, sha7, copy cleanliness,
   * executor output ≤ 3000 or «без отчёта»), `result_notice = plugin`.
   * A doubtful (§4.1) result still gets the one-line header when BB
   * already carried the report — the doubt rides it, the body does not
   * repeat (PLUG-200 #1); an empty result always gets the plugin line.
   * `result_notified_at` is the durable delivery record; a gone
   * coordinator records the delivery with a NULL `result_notice` so the
   * row never rescans. §25.6: a coordinator's own `cancel` skips the
   * whole delivery — `result_notice = self-cancel`, nothing is sent.
   * §53.6 (PLUG-631): a no-code executor's `done` always gets the plugin
   * line saying the round is closed — BB's notice alone reads like a
   * message from a thread that is still working.
   */
  const deliverResult = async (row: DelegationRow) => {
    // §16.2 hedge: a revived thread voids the outcome — check first.
    if (await maybeRevive(row)) return;
    const fresh = store.get(row.id) ?? row;
    // PLUG-190: only a RECORDED delivery ends the resend — a `-1` claim
    // left by a crash mid-delivery is stale work, not a delivered result
    // (`claimResultDelivery` re-takes it after two minutes).
    if ((fresh.result_notified_at ?? 0) > 0 || fresh.result_notice != null) {
      return;
    }
    if (fresh.status !== "done" && fresh.status !== "cancelled") return;
    // §25.6: the coordinator's own `cancel` (the `coordinator-cancel`
    // mark) is answered by the command's own confirmation — no §16.5
    // delivery at all: no result line, no output tail, no journal
    // check; the row is simply recorded delivered. A cancel NOT by the
    // coordinator (UI, cascade, archive) keeps the delivery.
    if (
      fresh.status === "cancelled" &&
      hasSetupError(fresh, "coordinator-cancel")
    ) {
      store.setResultNotified(fresh.id, "self-cancel");
      return;
    }
    // §2 r10 п.4 (release): the release-auditor's outcome is read by the
    // release pump from the journal — the §16.5 handoff is never sent
    // for it; a recorded delivery keeps the rescan pass out.
    if (fresh.level === RELEASE_AUDIT_LEVEL) {
      store.setResultNotified(fresh.id, null);
      return;
    }
    // §43.3 п.3 (PLUG-553): suppress delivery to a detached coordinator
    // without claiming or closing `result_notified_at`, so it delivers after rebind.
    if (store.isRoleDetached(fresh.coordinator_thread_id)) return;
    // §59.3 п.3: a failover in progress — the result goes to whoever keeps the work.
    if (store.isFailoverHandingOff(fresh.coordinator_thread_id)) return;
    if (deliveriesHeld(fresh.coordinator_thread_id)) return;
    // §16.5: the `result-window` marker opens BB's grace window at the
    // finished row's first sight (it survives restarts; a revive clears
    // it in store.revive). A `-1` claim skips the window — that row
    // already waited it out before the send was claimed (or the claim
    // predates the window).
    if (fresh.result_notified_at == null) {
      const win = store.findSetupError(fresh, "result-window");
      if (!win) {
        store.addSetupError(fresh.id, "result-window", String(now()));
        return;
      }
      const p7 = await monitoringPolicyForRow(fresh);
      const bbGrace =
        (p7?.timing?.bbNotifyWaitSeconds ?? DEFAULT_BB_NOTIFY_WAIT_SECONDS) *
        1000;
      if (now() - Number(win.message) < bbGrace) return;
    }
    // §16.5 exactly-once (PLUG-184): the conditional claim below is the
    // atomic gate — event-driven and reconcile paths cannot both send.
    // Anything that bails afterwards releases the claim so the §7 pass
    // retries instead of losing the result forever.
    if (!store.claimResultDelivery(fresh.id)) return;
    let output: string | null = null;
    if (fresh.thread_id) {
      try {
        const res = await deps.threads.output({ threadId: fresh.thread_id });
        output = res?.output ?? null;
      } catch (e) {
        if (!/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
          log.warn?.(
            `orchestrator: output ${fresh.thread_id}: ${message(e)}`,
          );
          store.releaseResultClaim(fresh.id);
          return; // transient read error — the §7 pass retries
        }
      }
    }
    // §47.7 п.1 + §46.1 п.3 (PLUG-558): the coordinator is gone only on
    // its own read — a structural gone code or `deletedAt`. Any other read
    // error, including a text-only «not found» (`plugin_not_found`,
    // `environment_not_found`, «Thread not found» without a code), is a
    // transient failure: no role change, claim released, the §7 pass retries.
    let coord: WatchdogThreadDto | null;
    try {
      coord = await deps.threads.get({ threadId: fresh.coordinator_thread_id });
      if (!coord) throw new Error("Empty coordinator thread response");
    } catch (e) {
      if (isThreadDeletedError(e)) {
        coord = null;
      } else {
        const at = now();
        const last = coordReadLogAt.get(fresh.id);
        if (last === undefined || at - last >= COORD_READ_LOG_MS) {
          for (const [id, ts] of coordReadLogAt) {
            if (at - ts >= COORD_READ_LOG_MS) coordReadLogAt.delete(id);
          }
          coordReadLogAt.set(fresh.id, at);
          log.warn?.(
            `orchestrator: coordinator ${fresh.coordinator_thread_id}: ${message(e)}`,
          );
        }
        store.releaseResultClaim(fresh.id);
        return;
      }
    }
    // §47.7 п.1 (PLUG-558): a deleted coordinator (no thread or
    // `deletedAt`) is detached and the claim released — the result stays
    // undelivered and reaches the successor after the transfer. An
    // archived coordinator keeps the pre-r34.69 behaviour (archive does
    // not remove a coordinator, §47.1 п.1).
    if ((!coord || coord.deletedAt != null) && deps.markCoordinatorGone) {
      deps.markCoordinatorGone(fresh.coordinator_thread_id);
      if (store.isRoleDetached(fresh.coordinator_thread_id)) {
        store.releaseResultClaim(fresh.id);
        return;
      }
    }
    if (!coord || coord.deletedAt != null || coord.archivedAt) {
      log.info?.(
        `orchestrator: delegation #${fresh.id} — coordinator gone, result dropped`,
      );
      store.setResultNotified(fresh.id, null);
      return;
    }
    const report = output?.trim() ?? "";
    const specNextStep = await specReviewNextStep(fresh);
    // §16.5 one channel: the round's doubts ride the result message.
    const doubt = store.findSetupError(fresh, "round-problems")?.message;
    const noCodeClosed =
      fresh.status === "done" &&
      fresh.no_code === 1 &&
      roundRole(fresh, await monitoringPolicyForRow(fresh)) === "executor";
    // §16.5: BB's own notice about this thread in the coordinator's
    // journal satisfies the delivery (`result_notice = bb`). A doubtful
    // result is journal-checked too: when BB already carried the report
    // the plugin adds only the one-line header — the coordinator must
    // not read the same 3000 chars twice (PLUG-200 #1). An unreadable
    // journal is not "absent": the claim is released so the §7 pass
    // re-checks — until the retry limit is spent, after which a late
    // duplicate beats a lost result (PLUG-200 #2).
    let bbCarried = false;
    if (report.length > 0) {
      const seen = await coordinatorSawOutcome(fresh);
      if (seen === null) {
        await trackRetry(
          fresh,
          t("wd.journalCheck"),
          "events.list failed",
        );
        const retried = store.get(fresh.id) ?? fresh;
        if (!hasSetupError(retried, "retry-exhausted")) {
          store.releaseResultClaim(fresh.id);
          return;
        }
      } else if (seen && !doubt && !specNextStep && !noCodeClosed) {
        store.setResultNotified(fresh.id, "bb");
        store.resetRetry(fresh.id);
        return;
      } else {
        bbCarried = seen;
      }
    }
    const branch = fresh.result_branch ?? "—";
    const sha7 = fresh.result_sha ? fresh.result_sha.slice(0, 7) : "—";
    const copy =
      fresh.result_dirty == null
        ? "—"
        : fresh.result_dirty
          ? t("wd.copyDirty")
          : t("wd.copyClean");
    const body =
      report.length > 0
        ? report.slice(0, RESULT_OUTPUT_CAP)
        : t("wd.noReport");
    if (store.isRoleDetached(coord.id) || store.isFailoverHandingOff(coord.id) ||
        deliveriesHeld(coord.id)) {
      store.releaseResultClaim(fresh.id);
      return;
    }
    const resultText =
      t("wd.resultLine", {
        task: fresh.task_key,
        level: fresh.level,
        thread: fresh.thread_id ?? "—",
        status: fresh.status,
        branch,
        sha: sha7,
        copy,
      }) +
      (doubt ? t("wd.doubtSuffix", { doubt }) : "") +
      (noCodeClosed ? t("wd.noCodeClosed") : "") +
      (bbCarried ? "" : `
${body}`) +
      (specNextStep ? `
${specNextStep}` : "");
    // §36.4а HANDOFF п.3 (PLUG-564): the delegation result line gets the
    // HANDOFF reminder when the keepalive decides it is due.
    const decoratedResult = deps.handoffReminder
      ? deps.handoffReminder(coord.id, resultText)
      : { text: resultText, accepted: () => {} };
    try {
      await deps.threads.send({
        threadId: coord.id,
        mode: "queue-if-active",
        input: [
          {
            type: "text",
            text: decoratedResult.text,
            mentions: [],
          },
        ],
      });
      decoratedResult.accepted();
    } catch (e) {
      store.releaseResultClaim(fresh.id);
      if (e instanceof DeliveryHeldError) return; // §60.9: not a failed attempt
      // §61.1 п.3 (PLUG-578): only confirmed deletion on send detaches the
      // coordinator; the result waits for the successor (no retry count).
      if (isThreadDeletedError(e) && deps.markCoordinatorGone) {
        deps.markCoordinatorGone(coord.id);
        if (store.isRoleDetached(coord.id)) return;
      }
      await trackRetry(fresh, t("wd.deliverResult"), message(e));
      return;
    }
    store.setResultNotified(fresh.id, "plugin");
    store.resetRetry(fresh.id);
  };

  // ── §17 r31 «Вердикт обязателен» ────────────────────────────────────

  /** An unfinished `item/backgroundTask` in the journal tail — the
   * provider lifts its own turn for it, so a verdict check waits (r31:
   * no reminder while background work is open). null = journal
   * unreadable, treated like open work (never a "missing"). */
  const openBackgroundItem = async (
    row: DelegationRow,
  ): Promise<boolean | null> => {
    if (!row.thread_id) return false;
    let events: WatchdogThreadEvent[];
    try {
      events = await deps.threads.events.list({
        threadId: row.thread_id,
        order: "desc",
        limit: "100",
      });
    } catch {
      return null;
    }
    const done = new Set<string>();
    const open = new Set<string>();
    for (const ev of events) {
      const item = ((ev.data ?? {}) as {
        item?: { type?: unknown; id?: unknown };
      }).item;
      const id = typeof item?.id === "string" ? item.id : null;
      if (!id) continue;
      if (
        ev.type === "item/backgroundTask/completed" ||
        (ev.type === "item/completed" && item?.type === "backgroundTask")
      ) {
        done.add(id);
      } else if (
        (ev.type === "item/started" && item?.type === "backgroundTask") ||
        ev.type === "item/backgroundTask/progress"
      ) {
        open.add(id);
      }
    }
    return [...open].some((id) => !done.has(id));
  };

  /** §17 r31 verdict check — "verdict" (any parseable verdict), "missing"
   * (a verdict-less turn end), "wait" (open background work or an
   * unreadable source — never a miss). Lookup order: for an ordinary
   * reviewer the last agent task comment, then the thread's last
   * message; for the release auditor the last thread message ONLY (a
   * comment-only verdict does not count for it). */
  const reviewerVerdict = async (
    row: DelegationRow,
    role: "auditor" | "release-audit",
  ): Promise<{
    state: "verdict" | "missing" | "wait";
    verdict?: "OK" | "CHANGES";
    blockers?: number | null;
    audit?: AuditVerdict;
    target?: "code" | "design" | "spec";
    readFailure?: boolean;
  }> => {
    let outputFailure = false;
    let commentsFailure = false;
    let eventsFailure = false;

    // §16.7 / §17.3: open background items must complete before verdict
    // evaluation. If events.list fails (bg === null), mark eventsFailure
    // and continue reading verdict (API error does not block readable verdict).
    const bg = await openBackgroundItem(row);
    if (bg === true) {
      return { state: "wait" };
    } else if (bg === null) {
      eventsFailure = true;
    }

    if (row.thread_id) {
      try {
        const res = await deps.threads.output({ threadId: row.thread_id });
        if (res?.output) {
          const v = validRoleVerdictInText(res.output, role, t);
          if (v) {
            return {
              state: "verdict",
              verdict: v.verdict as "OK" | "CHANGES",
              blockers: v.blockers,
              audit: v.audit,
              ...(v.target ? { target: v.target } : {}),
            };
          }
        }
      } catch (e) {
        outputFailure = true;
        log.warn?.(
          `orchestrator: verdict output ${row.thread_id}: ${message(e)}`,
        );
      }
    }
    try {
      const show = await runJson<{
        comments?: {
          id?: string;
          kind?: string;
          threadId?: string | null;
          body?: string;
          createdAt?: string;
        }[];
      }>(deps.bbCli, ["tasks", "show", row.task_key, "--json"]);
      const v = validRoleVerdictInComments(
        show.comments ?? [],
        row,
        role,
        t,
      );
      if (v) {
        return {
          state: "verdict",
          verdict: v.verdict as "OK" | "CHANGES",
          blockers: v.blockers,
          audit: v.audit,
          ...(v.target ? { target: v.target } : {}),
        };
      }
    } catch (e) {
      commentsFailure = true;
      log.warn?.(
        `orchestrator: verdict comments ${row.task_key}: ${message(e)}`,
      );
    }
    if (outputFailure || commentsFailure || eventsFailure) {
      return { state: "wait", readFailure: true };
    }
    return { state: "missing" };
  };

  /** Journal tip seq at the reminder's send time — a second miss counts
   * only on a `turn/started` seq ABOVE it (r31). null = journal
   * unreadable: the seq is unknown, so NO reminder is recorded — a 0
   * would let the next idle count any old turn/started as the second
   * miss (ревью PLUG-244 заход 1, Н9). */
  const journalTipSeq = async (
    row: DelegationRow,
  ): Promise<number | null> => {
    if (!row.thread_id) return 0;
    try {
      const events = await deps.threads.events.list({
        threadId: row.thread_id,
        order: "desc",
        limit: "1",
      });
      return events[0]?.seq ?? 0;
    } catch {
      return null;
    }
  };

  const lastTurnStartedSeq = async (
    row: DelegationRow,
  ): Promise<number | null> => {
    if (!row.thread_id) return null;
    try {
      const events = await deps.threads.events.list({
        threadId: row.thread_id,
        order: "desc",
        limit: "1",
        types: ["turn/started"],
      });
      return events[0]?.seq ?? null;
    } catch {
      return null;
    }
  };

  /** §45.1 п.6 (1), §50.2 п.3: true — nothing is decided in this pass: the
   * row is no longer running, its cancellation is under way, or the turn a
   * reminder asked for has not started (or the journal is unreadable). */
  const prefinishBarrier = async (row: DelegationRow): Promise<boolean> => {
    if (
      hasSetupError(row, "coordinator-cancel") ||
      hasSetupError(row, "coordinator-cancel-pending") ||
      isCancelledOrInactive(row.id)
    ) {
      return true;
    }
    const marker = store.findSetupError(row, "prefinish-nudge")?.message;
    if (!marker) return false;
    const tip = Number(marker.split(":")[1]);
    const started = await lastTurnStartedSeq(row);
    return started === null || started <= tip;
  };

  /** §45.1 пп.6, 8: reminder number `count + 1` into the executor's thread
   * under the `prefinish-nudge` mark; the coordinator hears of the first. */
  const returnToExecutor = async (
    row: DelegationRow,
    count: number,
    text: { executor: string; coordinator: string },
  ): Promise<{ wait: boolean }> => {
    const seq = await journalTipSeq(row);
    if (seq === null) return { wait: true };
    if (isCancelledOrInactive(row.id)) return { wait: true };
    if (!(await sendToExecutor(row, text.executor))) return { wait: false };
    store.setSetupError(row.id, "prefinish-nudge", `${count + 1}:${seq}`);
    if (count === 0 && !isCancelledOrInactive(row.id)) {
      await notifyCoordinator(row, text.coordinator);
    }
    return { wait: true };
  };

  /** §45.1: keep the current worktree reachable while the executor finishes
   * it. Runs after `prefinishBarrier`, on the snapshot of this pass. */
  const prefinishNudge = async (
    row: DelegationRow,
    probe: RoundProbe,
  ): Promise<{ wait: boolean; exhausted?: number }> => {
    if (!probe.dirty && probe.commits !== 0) return { wait: false };
    const count = Number(
      store.findSetupError(row, "prefinish-nudge")?.message.split(":")[0] ?? 0,
    );
    try {
      const output = await deps.threads.output({ threadId: row.thread_id! });
      if (PREFINISH_OPT_OUT_RE.test(output?.output ?? "")) return { wait: false };
    } catch {
      return { wait: false };
    }
    if (count >= MAX_PREFINISH_NUDGES) return { wait: false, exhausted: count };
    const problems = [
      ...(probe.commits === 0 ? [t("wd.noCommits")] : []),
      ...(probe.dirty ? [t("wd.dirtyCopy")] : []),
    ].join("; ");
    return await returnToExecutor(row, count, {
      executor: t("wd.prefinishNudge", {
        problems, n: count + 1, max: MAX_PREFINISH_NUDGES,
      }),
      coordinator: t("wd.prefinishNudgedCoordinator", {
        task: row.task_key, problems, max: MAX_PREFINISH_NUDGES,
      }),
    });
  };

  /**
   * §53.5 (PLUG-631): a no-code executor's turn is its result only with the
   * final marker. Without it the executor goes back to the same thread, up
   * to `MAX_PREFINISH_NUDGES` times; an open background tool is a wait.
   * Independent of the worktree snapshot.
   */
  const noCodeFinalNudge = async (
    row: DelegationRow,
  ): Promise<{ wait: boolean; exhausted?: number }> => {
    let answer: string;
    try {
      const output = await deps.threads.output({ threadId: row.thread_id! });
      answer = output?.output ?? "";
    } catch {
      return { wait: false };
    }
    if (NO_CODE_FINAL_RE.test(answer) || PREFINISH_OPT_OUT_RE.test(answer)) {
      return { wait: false };
    }
    // `null` — an unreadable journal: decided on the next pass.
    if ((await openBackgroundItem(row)) !== false) return { wait: true };
    const count = Number(
      store.findSetupError(row, "prefinish-nudge")?.message.split(":")[0] ?? 0,
    );
    if (count >= MAX_PREFINISH_NUDGES) return { wait: false, exhausted: count };
    return await returnToExecutor(row, count, {
      executor: t("wd.noCodeNudge", {
        n: count + 1, max: MAX_PREFINISH_NUDGES,
      }),
      coordinator: t("wd.noCodeNudgedCoordinator", {
        task: row.task_key, max: MAX_PREFINISH_NUDGES,
      }),
    });
  };

  /**
   * custom-roles §10.3 п.8 (PLUG-539): the ONE remote final of a pinned
   * row — verdict, second missing verdict, round without review. Order:
   * checkpoints stopped → pin check (no snapshot on failure) → gated pull
   * → `done` + verdict → contract materialization → result → cleanup.
   */
  const finalizeRemoteRolePackRound = async (
    row: DelegationRow,
    opts: {
      reviewVerdict:
        | { verdict: string; blockers: number | null; findings?: unknown; target?: "code" | "design" | "spec" }
        | undefined;
      noVerdict: boolean;
      thread: WatchdogThreadDto;
      isSpecOnly: boolean;
    },
  ): Promise<void> => {
    const { reviewVerdict } = opts;
    await stopRemoteCheckpointLoop(row.id);
    const rev = rolePackRevOf(row);
    const anchor = row.role_pack_base_sha ?? "";
    const unverifiable: RolePackViolation[] = [{ commit: anchor, path: "", reason: "unverifiable" }];
    // (2a) the pin precondition — before any snapshot request.
    if (
      !rev ||
      rev.id !== row.role_pack_rev ||
      !SHA40_RE.test(anchor) ||
      row.remote_base_sha !== anchor
    ) {
      await rolePathViolationFinal(row, unverifiable);
      return;
    }
    const pool = deps.workerPoolHealth;
    const hostClient = pool?.getHostClient();
    const repoPath = await deps.resolveRepoRoot?.(row);
    if (!pool || !hostClient || !repoPath || !row.remote_host_id || !row.remote_epoch) {
      const reason = "remote-pull-context-unavailable";
      if (row.remote_node_id) pool?.reportNodeFailure(row.remote_node_id, reason);
      await toFailed(row, reason, { infrastructureFailover: true });
      return;
    }
    const pin = await checkRolePackPin(
      { repoPath, row: rolePackPinOf(row), rev, remote: true },
      rolePackGateDeps(),
    );
    if (!pin.ok) {
      await rolePathViolationFinal(row, pin.violations);
      return;
    }
    let agentOutput: string | null = null;
    if (rev.git_mode !== "none" && row.thread_id) {
      try {
        agentOutput = (await deps.threads.output({ threadId: row.thread_id }))?.output ?? null;
      } catch {
        agentOutput = null;
      }
      if (!agentOutput) {
        const fallbackText = (opts.thread as { lastAssistantText?: string | null }).lastAssistantText;
        if (typeof fallbackText === "string" && fallbackText.trim()) agentOutput = fallbackText;
      }
    }
    const nodeLookup = pool.getNodeByHostId(row.remote_host_id);
    const targetBranch = await specTargetBranchFor(row);
    const pullRes = await pullRemoteDelegationIntoQuarantine({
      store,
      hostClient,
      repoPath,
      delegationId: row.id,
      taskKey: row.task_key,
      threadId: row.thread_id,
      hostId: row.remote_host_id,
      nodeId: row.remote_node_id ?? nodeLookup?.node.id ?? row.remote_host_id,
      epoch: row.remote_epoch,
      baseSha: anchor,
      continueFromSha: null,
      targetBranch,
      log: deps.log,
      bundleMaxBytes: pool.getConfig().bundleMaxBytes,
      cacheRoot: nodeLookup?.node.cacheRoot,
      final: true,
      isSpecOnly: opts.isSpecOnly,
      rolePack: rolePackPullInput(row),
      rolePackGateDeps: rolePackGateDeps(),
      recordEvent: (kind, payload) => store.recordTaskEvent(kind, payload, now()),
    });
    if (!pullRes.ok) {
      if (pullRes.kind === "role-path-violation") {
        await rolePathViolationFinal(row, pullRes.violations ?? unverifiable);
        return;
      }
      if (pullRes.kind === "stale-epoch") return;
      if (pullRes.kind === "spec-code-violation" || pullRes.kind === "integrity") {
        const spec = pullRes.kind === "spec-code-violation";
        const code = spec ? "spec-code-violation" : "remote-pull-failed";
        const detail = spec
          ? (pullRes.codePaths ?? []).slice(0, 5).join(", ")
          : `${pullRes.code}: ${pullRes.message}`;
        let moved = false;
        store.inTransaction(() => {
          store.addSetupError(row.id, code, detail);
          moved = store.markFailedFinal(row.id, `excluded:${code}`, now(), ["running"]);
        });
        if (!moved) return;
        clearMarks(row.id);
        const failed = store.get(row.id) ?? row;
        await report(
          failed,
          spec
            ? t("wd.specCodeViolation", { task: failed.task_key, id: failed.id, files: detail })
            : t("wd.remotePullFailed", { task: failed.task_key, id: failed.id, reason: detail.slice(0, 300) }),
        );
        await stopRemoteLeaseLoop(failed.id);
        store.closeRemoteEpoch(failed.task_key);
        deps.workerPoolHealth?.releaseDelegateSlot(failed.id);
        await fenceRemoteRowBestEffort(failed, code);
        await cleanupRemoteRowBestEffort(failed);
        return;
      }
      const reason = `${pullRes.code}: ${pullRes.message}`;
      if (row.remote_node_id) pool.reportNodeFailure(row.remote_node_id, reason);
      await toFailed(row, reason, { infrastructureFailover: true });
      return;
    }
    // (4) only now — done + the verdict claim.
    let verdictClaimed = false;
    if (
      !store.setStatusIf(row.id, "running", "done", {
        reviewVerdict,
        onVerdictClaimed: () => {
          verdictClaimed = true;
        },
      })
    ) {
      return;
    }
    clearMarks(row.id);
    const finished = store.get(row.id) ?? row;
    // (5) a successful remote spec_review materializes the contract.
    if (verdictClaimed && reviewVerdict?.verdict === "OK" && reviewVerdict.blockers === 0) {
      const taskProjId =
        store.getTask(finished.task_key)?.project_id ?? rowEffectiveProjectId(finished);
      const policyNow = deps.loadPolicyForProject
        ? (await deps.loadPolicyForProject(taskProjId).catch(() => null))?.policy ?? null
        : deps.policy?.() ?? (await deps.loadPolicy().catch(() => null))?.policy ?? null;
      await materializeSpecReviewContractOnVerdict({
        store,
        delegation: finished,
        reviewVerdict,
        cmd: deps.cmd,
        approvalMode: deps.approvalMode,
        policy: policyNow,
        project: deps.project,
        resolveProject: deps.resolveProject,
        workGraphMode: deps.workGraphMode,
        log,
      }).catch((e) =>
        log.warn?.(`orchestrator: materialize spec contract ${finished.task_key}: ${message(e)}`),
      );
    }
    // (6) the round's outcome.
    if (rev.git_mode !== "none") {
      const problems: string[] = [];
      if (finished.no_code) {
        if (pullRes.commits > 0) problems.push(t("wd.noCodeCommits", { n: pullRes.commits }));
      } else if (pullRes.commits === 0) {
        problems.push(t("wd.noCommits"));
      }
      if (pullRes.dirty) problems.push(t("wd.dirtyCopy"));
      if (problems.length) {
        store.addSetupError(finished.id, "round-problems", problems.join("; "));
      } else {
        store.clearSetupError(finished.id, "round-problems");
      }
      try {
        if (pullRes.headSha && anchor !== pullRes.headSha) {
          const diffRes = await runRemoteGitAsync(repoPath, [
            "diff",
            "--name-only",
            anchor,
            pullRes.headSha,
          ]);
          const changed = diffRes.exitCode === 0 ? diffRes.stdout.split("\n").filter(Boolean) : [];
          if (changed.length > 0) {
            const uiFiles = changed.filter(isPluginUiFile);
            store.recordStagedFeature({
              taskKey: finished.task_key,
              projectId: finished.project_id,
              pluginName: pluginNameForPaths(uiFiles.length ? uiFiles : changed, repoPath),
              branchName: pullRes.promotedBranch,
              resultSha: pullRes.headSha,
              uiTouched: uiFiles.length > 0,
              uiFiles,
            });
          }
        }
      } catch (e) {
        log.warn?.(`orchestrator: remote staged feature ${finished.task_key}: ${message(e)}`);
      }
      await reportRemoteDelegationToTracker({
        store,
        bbCli: deps.bbCli,
        row: finished,
        agentOutput,
        promotedBranch: pullRes.promotedBranch,
        headSha: pullRes.headSha,
        commits: pullRes.commits,
        dirty: pullRes.dirty,
        isAuditor: false,
        log,
      }).catch((e) => {
        log.warn?.(
          `orchestrator: remote tracker bridge ${finished.task_key} #${finished.id}: ${message(e)}`,
        );
      });
    }
    if (opts.noVerdict) {
      await report(
        finished,
        t("wd.reviewNoVerdict", { task: finished.task_key, thread: finished.thread_id ?? "—" }),
      );
      store.setResultNotified(finished.id, "plugin");
    } else {
      await deliverResult(store.get(finished.id) ?? finished);
    }
    // (7)
    await stopRemoteLeaseLoop(finished.id);
    await fenceRemoteRowBestEffort(finished, "done");
    await cleanupRemoteRowBestEffort(finished);
  };

  const evaluateIdle = async (
    row: DelegationRow,
    thread: WatchdogThreadDto,
    streamRead: boolean,
  ) => {
    // Tombstones come from the DTO, not the journal — they decide alone.
    if (thread.deletedAt || thread.archivedAt) {
      await toCancelled(
        row,
        thread.deletedAt ? t("wd.threadDeleted") : t("wd.threadArchived"),
      );
      return;
    }
    // §64.5 п.8: decided by the guard, not by the journal — before our own
    // stop is read as a cancellation.
    if (await failIfPublicDenied(row.id)) return;
    // §5.1 rev 18: done/cancelled/stalled all stand on the journal —
    // an unread one is not silence; the next check re-reads it.
    if (!streamRead) return;
    const interruptedNow = await recentInterrupt(row);
    if (interruptedNow === null) return; // interrupt lookup failed too
    if (interruptedNow) {
      await toCancelled(row, t("wd.interruptedCancel"));
      return;
    }
    // `done` only after a turn started and with an empty queue (§5.3).
    if (row.turn_started_at == null) return;
    let queue: unknown[];
    try {
      queue = await deps.threads.queuedMessages.list({ threadId: thread.id });
    } catch (e) {
      // An unreadable queue is not an empty one — stay running.
      log.warn?.(`orchestrator: queuedMessages ${thread.id}: ${message(e)}`);
      return;
    }
    // §5.3 rev 15/23: a resume that never lifted a new turn repeats the
    // failure — an errored resume lands `failed`, an interrupted one
    // `stalled`; both follow §5.4 and neither is `done`.
    const resumeAwait = store.findSetupError(row, "resume-await");
    if (resumeAwait) {
      if (queue.length === 0) {
        if (resumeAwait.message.startsWith("errored:")) {
          await toFailed(row, t("wd.resumeNoTurn"));
        } else {
          await toStalled(row, t("wd.resumeNoTurn"));
        }
      }
      return; // queue holds the resume message — give it time to deliver
    }
    if (queue.length === 0) {
      // §19.1 (r33): active helpers keep the delegation `running` — the
      // executor's turn end is NOT an outcome while its helpers work.
      // The `helpers-pending` mark is "waiting" while helpers run;
      // `checkTimers` stamps the moment they ALL finish and counts the
      // post-helper first-response window from THERE (not from the
      // executor's idle) — one mark per step, no duplicates.
      if (store.activeHelpersByDelegation(row.id).length > 0) {
        if (!store.findSetupError(row, "helpers-pending")) {
          store.addSetupError(row.id, "helpers-pending", "waiting");
        }
        return;
      }
      // §5.3 r23 `errored`: the turn may have ended with an error while
      // the thread went idle — the journal tail decides between a resume
      // nudge (→ `failed` on repeat) and `done`.
      const verdict = await lastTurnError(row);
      if (verdict === null) return; // unreadable journal is not a clean one
      if ("text" in verdict) {
        await handleErrored(row, verdict, now());
        return;
      }
      // §17.2 (С2): `done` stands on the last turn's `turn/completed`
      // actually read — without it the turn is still in flight.
      if (!verdict.completed) return;
      // §17.2 (С2): and the thread is re-read right before the write —
      // BB may already have started the next turn while this handler
      // waited in the plugin queue; an active thread is not `done`.
      const latest = await getThread(thread.id);
      if (
        !latest ||
        latest.status !== "idle" ||
        latest.deletedAt ||
        latest.archivedAt
      ) {
        return;
      }
      // §50.4 (PLUG-608): a clean turn whose whole answer is the provider's
      // license refusal is an unavailable route, for every level — reminding
      // a provider that refused is pointless. A cancelled row is closed by
      // its cancellation instead.
      if (
        !isCancelledOrInactive(row.id) &&
        isProviderRefusalAnswer(await readExecutorAnswer(row)) &&
        !isCancelledOrInactive(row.id)
      ) {
        await toUnavailable(row, t("wd.licenseRefusal"));
        return;
      }
      // §17 r31 «Вердикт обязателен»: a reviewer or the release auditor
      // cannot go `done` without a verdict — the first miss keeps the
      // row running under ONE reminder; a second verdict-less turn that
      // STARTED after the reminder ends it without OK (a reviewer gets
      // the one coordinator line instead of §16.5's delivery; the
      // auditor's release is rejected «аудит без вердикта»).
      const r31Policy = await monitoringPolicyForRow(row);
      // custom-roles §8 п.4: a pinned pack classifies by its extends.
      const r31Role = roundRole(row, r31Policy);
      let pinnedVerifiedSha: string | undefined;
      // §18.5: вердикт ревьюера — в событие review.verdict той же
      // транзакцией, что и переход в done (у release-audit исход —
      // события выкладки).
      let reviewVerdict:
        | { verdict: string; blockers: number | null; findings?: unknown; target?: "code" | "design" | "spec" }
        | undefined;
      if (r31Role === "auditor" || r31Role === "release-audit") {
        const verdictCheck = await reviewerVerdict(row, r31Role);
        if (verdictCheck.state === "wait") {
          if (!verdictCheck.readFailure) return;
          const curRead = store.get(row.id) ?? row;
          const prev = Number.parseInt(
            store.findSetupError(curRead, "verdict-read-failure")?.message ?? "0",
            10,
          );
          const count = (Number.isFinite(prev) ? prev : 0) + 1;
          store.setSetupError(row.id, "verdict-read-failure", String(count));
          const timingPolicy = r31Policy;
          const maxAttempts =
            timingPolicy?.timing?.reviewVerdictMaxAttempts ?? 10;
          if (count > maxAttempts) {
            let transitioned = false;
            store.inTransaction(() => {
              store.addSetupError(
                row.id,
                "review-verdict-unreadable",
                `verdict unreadable after ${count} ticks`,
              );
              transitioned = store.markFailedFinal(
                row.id,
                "excluded:review-verdict-unreadable",
                now(),
                ["running"],
              );
            });
            if (transitioned) {
              clearMarks(row.id);
              if (row.level === RELEASE_AUDIT_LEVEL) {
                const release = store.activeReleaseByTask(row.task_key);
                if (
                  release &&
                  store.transitionReleaseStatus(
                    release.id,
                    ["auditing"],
                    "failed",
                    t("rel.auditUnreadable"),
                    {
                      kind: "failed",
                      text: t("rel.auditFailClosedNotice", {
                        taskKey: row.task_key,
                        reason: "review verdict unreadable",
                      }),
                    },
                  )
                ) {
                  await deliverReleaseNotice(
                    deps,
                    store.getRelease(release.id) ?? release,
                  );
                }
              } else {
                const cur = store.get(row.id) ?? row;
                if (!hasSetupError(cur, "review-verdict-unreadable-reported")) {
                  store.addSetupError(
                    row.id,
                    "review-verdict-unreadable-reported",
                    "1",
                  );
                  await notifyCoordinator(
                    row,
                    t("wd.reviewVerdictUnreadable", { task: row.task_key }),
                  );
                }
              }
            }
          }
          return;
        }
        store.clearSetupError(row.id, "verdict-read-failure");
        if (verdictCheck.state === "missing") {
          const cur = store.get(row.id) ?? row;
          if (cur.verdict_nudged_at == null) {
            const tip = await journalTipSeq(row);
            if (tip == null) return; // журнал не прочитан — wait
            await sendToExecutor(
              row,
              r31Role === "release-audit"
                ? t("wd.verdictNudgeRelease")
                : t("wd.verdictNudgeReview"),
            );
            store.setVerdictNudge(row.id, tip);
            return;
          }
          const startedSeq = await lastTurnStartedSeq(row);
          // The second miss counts only on a turn started AFTER the
          // reminder — re-evaluating the same completed turn is not it.
          if (
            startedSeq == null ||
            startedSeq <= (cur.verdict_nudge_seq ?? 0)
          ) {
            return;
          }
          // custom-roles §10.3 п.8: a pinned row is gated before `done` —
          // the remote one through the single remote final path.
          if (row.role_pack_rev != null) {
            if (isRemoteDelegationRow(row)) {
              await finalizeRemoteRolePackRound(row, {
                reviewVerdict: undefined,
                noVerdict: true,
                thread,
                isSpecOnly: false,
              });
              return;
            }
            const gate = await localRolePackGate(row);
            if (!gate.ok) {
              await rolePathViolationFinal(row, gate.violations);
              return;
            }
            pinnedVerifiedSha = gate.verifiedSha;
          }
          // Н10 (ревью PLUG-244 заход 1): выкладка аудитора отклоняется
          // ДО перехода делегирования в done — насос, прочитав
          // «done + auditing», успел бы отклонить её своей строкой
          // «ответ не парсится» и вышло бы две строки. Условный перевод
          // решает гонку: кто перевёл — тот и шлёт строку; уже
          // отклонённая/отсутствующая выкладка строки не получает.
          if (row.level === RELEASE_AUDIT_LEVEL) {
            const release = store.activeReleaseByTask(row.task_key);
            // «без вердикта» отклоняет только аудит: publishing —
            // середина публикации, её исход решает насос (ревью заход 2).
            // Строка пишется в записи атомарно с переходом (п.5 r10) и
            // уходит тем же протоколом доставки, что строки насоса.
            if (
              release &&
              store.transitionReleaseStatus(
                release.id,
                ["auditing"],
                "rejected",
                t("wd.noVerdictReason"),
                {
                  kind: "rejected",
                  text:
                    t("wd.releaseRejectedText", { task: row.task_key }),
                },
              )
            ) {
              await deliverReleaseNotice(
                deps,
                store.getRelease(release.id) ?? release,
              );
            }
          }
          if (!store.setStatusIf(row.id, "running", "done")) return;
          clearMarks(row.id);
          const finished = store.get(row.id) ?? row;
          await collectRoundResult(finished, { verifiedSha: pinnedVerifiedSha });
          if (finished.level !== RELEASE_AUDIT_LEVEL) {
            await report(
              finished,
              t("wd.reviewNoVerdict", {
                task: finished.task_key,
                thread: finished.thread_id ?? "—",
              }),
            );
          }
          // The one r31 line IS the outcome — §16.5's own delivery does
          // not ride alongside.
          store.setResultNotified(finished.id, "plugin");
          if (isRemoteDelegationRow(finished)) {
            await stopRemoteLeaseLoop(finished.id);
            await fenceRemoteRowBestEffort(finished, "done");
            await cleanupRemoteRowBestEffort(finished);
          }
          return;
        }
        if (r31Role === "auditor" && verdictCheck.verdict) {
          reviewVerdict = {
            verdict: verdictCheck.verdict,
            blockers: verdictCheck.blockers ?? null,
            ...(verdictCheck.target ? { target: verdictCheck.target } : {}),
          };
        } else if (r31Role === "release-audit" && verdictCheck.audit) {
          reviewVerdict = {
            verdict: verdictCheck.audit.verdict,
            blockers: null,
            findings: verdictCheck.audit.findings,
          };
        }
        // verdict present — the ordinary done path below
      }
      // §64.7 п.3–5: guarded public round finish — revoke guard token, apply patch
      // via `finishPublicRound`, commit to `bb/<key>-public-<round>`, deliver sanitized report.
      if (isGuardedRound(row.attach) && deps.publicEgress) {
        const activePublic = deps.publicEgress.activeRounds.get(row.id);
        if (!activePublic) {
          await toFailed(row, "public-egress-restart");
          return;
        }
        deps.publicEgress.guard.revokeSession(activePublic.token);
        const rawReport = await readExecutorAnswer(row);
        // A refusal or a cancellation that landed during the awaits above.
        if (await failIfPublicDenied(row.id)) return;
        if (isCancelledOrInactive(row.id)) {
          await cleanupActivePublicRound(deps.publicEgress, row.id);
          return;
        }
        deps.publicEgress.activeRounds.delete(row.id);
        const rolePack = rolePackRevOf(row);
        const publicRes = await finishPublicRound({
          handle: activePublic.sandbox,
          repoRoot: activePublic.repoRoot,
          baseSha: activePublic.baseSha,
          taskKey: row.task_key,
          round: row.round,
          route: row.route,
          dlp: activePublic.dlp,
          reportText: rawReport ?? "",
          confidentialPaths: activePublic.confidentialPaths,
          launchFilePath: activePublic.launchFilePath,
          projectId: rowEffectiveProjectId(row),
          // The next review reads from the last admitted base (§64.7 п.6).
          reviewBase: async (base) => {
            const state = await publicAdmission({
              store, repoRoot: activePublic.repoRoot, ref: base, projectId: rowEffectiveProjectId(row),
            });
            if (state.admitted) return base;
            if (!state.base) throw new Error("no admitted base");
            return state.base;
          },
          // A pinned pack that cannot be read allows no path at all.
          scope: row.role_pack_rev == null
            ? null
            : { gitMode: rolePack?.git_mode ?? "paths", allowedPaths: parseJsonStringArray(rolePack?.allowed_paths_json) },
          recordSha: (sha) => {
            store.setAttach(row.id, withPublicSha(store.get(row.id)?.attach ?? row.attach, sha));
            if (!attachPublicShas(store.get(row.id)?.attach).includes(sha)) {
              throw new Error("the commit of a public round is not on record");
            }
          },
        });
        if (!publicRes.ok) {
          store.setAttach(row.id, withPublicEgressDenied(store.get(row.id)?.attach ?? row.attach));
          log.warn?.(
            formatPublicEgressLog({
              action: "denied",
              taskKey: row.task_key,
              verdict: "blocked",
              reasons: [publicRes.code],
            }),
          );
          await toFailed(row, publicRes.code);
          return;
        }
        log.info?.(
          formatPublicEgressLog({
            action: "finished",
            taskKey: row.task_key,
            verdict: "clean",
          }),
        );
        // §50.2: the snapshot must start from the base of the delegation (or
        // from its descendant) — for a round without a patch as well.
        const continueBase = attachContinueBase(row.attach);
        let baseUnknown = false;
        if (continueBase && deps.round) {
          const tip = publicRes.applied ? publicRes.resultSha : activePublic.baseSha;
          const base = await checkRoundBase(
            (args) => deps.round!.gitResult(activePublic.repoRoot, args), continueBase, tip,
          );
          if (base.state === "missing") {
            await rejectResultWithoutBase(
              row,
              { baseSha: continueBase, headSha: tip, branch: publicRes.branch, dirty: false },
              publicRes.sanitizedReport,
            );
            return;
          }
          baseUnknown = base.state === "unknown";
          if (baseUnknown) {
            store.addSetupError(row.id, "round-result", t("wd.resultBaseUnknown", { base: continueBase }));
          }
        }
        if (!store.setStatusIf(row.id, "running", "done")) return;
        clearMarks(row.id);
        if (publicRes.applied && !baseUnknown) {
          store.setRoundResult(row.id, {
            envId: null,
            branch: publicRes.branch,
            sha: publicRes.resultSha,
            commits: 1,
            dirty: false,
          });
        }
        // T37: a round without a patch is an ordinary round without commits.
        const doubt = publicRes.applied ? null : t("wd.noCommits");
        if (doubt) store.addSetupError(row.id, "round-problems", doubt);
        else store.clearSetupError(row.id, "round-problems");
        const finished = store.get(row.id) ?? row;
        const summary = [doubt, publicRes.sanitizedReport.trim()].filter(Boolean).join("\n");
        await report(
          finished,
          publicRes.applied
            ? `${finished.task_key} (${finished.route}, branch ${publicRes.branch}, ${publicRes.resultSha.slice(0, 7)}): ${summary}`
            : `${finished.task_key} (${finished.route}, no commits): ${summary}`,
        );
        store.setResultNotified(finished.id, "plugin");
        return;
      }
      // §6.2 п.1, §6.4 п.3 (PLUG-486, ADR-0070): for remote non-auditor delegations,
      // stop checkpoints, read output via `threads.output`, execute final quarantine pull
      // + `specRoundCodePaths` + two-phase CAS STRICTLY BEFORE `setStatusIf("running", "done")`.
      const policyForSpec = await currentPolicy(rowEffectiveProjectId(row));
      const attachForSpec = parseRowAttach(row);
      const isSpecOnlyRound =
        isSpecLevel(policyForSpec, row.level) ||
        attachForSpec?.specOnly === true;

      // custom-roles §10.3 п.8: EVERY outcome of a pinned remote row (any
      // archetype) goes through the one remote final path.
      if (isRemoteDelegationRow(row) && row.role_pack_rev != null) {
        await finalizeRemoteRolePackRound(row, {
          reviewVerdict,
          noVerdict: false,
          thread,
          isSpecOnly: isSpecOnlyRound,
        });
        return;
      }
      if (
        isRemoteDelegationRow(row) &&
        r31Role !== "auditor" &&
        r31Role !== "release-audit"
      ) {
        await stopRemoteCheckpointLoop(row.id);

        // Step 2 (§6.4 п.3): read final agent message via `threads.output`
        let agentOutput: string | null = null;
        if (row.thread_id) {
          try {
            const outRes = await deps.threads.output({ threadId: row.thread_id });
            agentOutput = outRes?.output ?? null;
          } catch {
            agentOutput = null;
          }
        }
        if (!agentOutput) {
          const fallbackText = (thread as { lastAssistantText?: string | null })
            .lastAssistantText;
          if (typeof fallbackText === "string" && fallbackText.trim()) {
            agentOutput = fallbackText;
          }
        }

        const pool = deps.workerPoolHealth;
        const hostClient = pool?.getHostClient();
        const repoPath = await deps.resolveRepoRoot?.(row);

        if (
          !pool ||
          !hostClient ||
          !repoPath ||
          !row.remote_host_id ||
          !row.remote_epoch ||
          !row.remote_base_sha
        ) {
          const reason = "remote-pull-context-unavailable";
          if (row.remote_node_id) {
            pool?.reportNodeFailure(row.remote_node_id, reason);
          }
          await toFailed(row, reason, { infrastructureFailover: true });
          return;
        }

        const { continueFromSha, continueBaseUnresolved } =
          await resolveRemoteContinueFromSha(repoPath, row);
        const nodeLookup = pool.getNodeByHostId(row.remote_host_id);
        const targetBranch = await specTargetBranchFor(row);
        const pullRes = await pullRemoteDelegationIntoQuarantine({
          store,
          hostClient,
          repoPath,
          delegationId: row.id,
          taskKey: row.task_key,
          threadId: row.thread_id,
          hostId: row.remote_host_id,
          nodeId: row.remote_node_id ?? nodeLookup?.node.id ?? row.remote_host_id,
          epoch: row.remote_epoch,
          baseSha: row.remote_base_sha,
          continueFromSha,
          continueBaseUnresolved,
          targetBranch,
          log: deps.log,
          bundleMaxBytes: pool.getConfig().bundleMaxBytes,
          cacheRoot: nodeLookup?.node.cacheRoot,
          final: true,
          isSpecOnly: isSpecOnlyRound,
          recordEvent: (kind, payload) =>
            store.recordTaskEvent(kind, payload, now()),
        });

        if (!pullRes.ok) {
          if (pullRes.kind === "spec-code-violation") {
            const files = (pullRes.codePaths ?? []).slice(0, 5).join(", ");
            let moved = false;
            store.inTransaction(() => {
              store.addSetupError(row.id, "spec-code-violation", files);
              moved = store.markFailedFinal(
                row.id,
                "excluded:spec-code-violation",
                now(),
                ["running"],
              );
            });
            if (!moved) return;
            clearMarks(row.id);
            const failed = store.get(row.id) ?? row;
            await report(
              failed,
              t("wd.specCodeViolation", {
                task: failed.task_key,
                id: failed.id,
                files,
              }),
            );
            await stopRemoteLeaseLoop(failed.id);
            store.closeRemoteEpoch(failed.task_key);
            deps.workerPoolHealth?.releaseDelegateSlot(failed.id);
            await fenceRemoteRowBestEffort(failed, "spec-code-violation");
            await cleanupRemoteRowBestEffort(failed);
            return;
          }
          if (pullRes.kind === "stale-epoch") {
            // Stale worker a<N-1>: never flip to done, never update tracker or deliverResult
            return;
          }
          if (pullRes.kind === "integrity") {
            const detail = `${pullRes.code}: ${pullRes.message}`;
            let moved = false;
            store.inTransaction(() => {
              store.addSetupError(row.id, "remote-pull-failed", detail);
              moved = store.markFailedFinal(
                row.id,
                "excluded:remote-pull-failed",
                now(),
                ["running"],
              );
            });
            if (!moved) return;
            clearMarks(row.id);
            const failed = store.get(row.id) ?? row;
            await report(
              failed,
              t("wd.remotePullFailed", {
                task: failed.task_key,
                id: failed.id,
                reason: detail.slice(0, 300),
              }),
            );
            await stopRemoteLeaseLoop(failed.id);
            store.closeRemoteEpoch(failed.task_key);
            deps.workerPoolHealth?.releaseDelegateSlot(failed.id);
            await fenceRemoteRowBestEffort(failed, "remote-pull-failed");
            await cleanupRemoteRowBestEffort(failed);
            return;
          }
          // §50.2 п.7: neither base refusal is the node's fault — no
          // `reportNodeFailure`, no infrastructure failover.
          if (pullRes.kind === "result-base-missing") {
            await rejectResultWithoutBase(
              row,
              {
                baseSha: pullRes.baseSha,
                headSha: pullRes.headSha,
                branch: pullRes.branchName,
                dirty: pullRes.dirty,
              },
              agentOutput,
            );
            return;
          }
          if (pullRes.kind === "result-base-unknown") {
            await toFailed(row, `${pullRes.code}: ${pullRes.message}`, {
              infrastructureFailover: false,
            });
            return;
          }
          // Transport / RPC failure: degrade only this node and invoke standard toFailed
          // (passes through the unified 60 s gate -> autoFallback -> a<N+1>).
          const reason = `${pullRes.code}: ${pullRes.message}`;
          if (row.remote_node_id) {
            pool.reportNodeFailure(row.remote_node_id, reason);
          }
          await toFailed(row, reason, { infrastructureFailover: true });
          return;
        }

        // Step 5 (§6.4 п.3): final pull & epoch CAS succeeded — NOW transition running -> done
        if (!store.setStatusIf(row.id, "running", "done")) {
          return;
        }
        clearMarks(row.id);
        const finished = store.get(row.id) ?? row;

        // Record round-problems (without false wd.wrongBranch) and §24.2 staged feature on canonicalRepo
        const problems: string[] = [];
        if (finished.no_code) {
          if (pullRes.commits > 0) {
            problems.push(t("wd.noCodeCommits", { n: pullRes.commits }));
          }
        } else if (pullRes.commits === 0) {
          problems.push(t("wd.noCommits"));
        }
        if (pullRes.dirty) problems.push(t("wd.dirtyCopy"));
        if (problems.length) {
          store.addSetupError(finished.id, "round-problems", problems.join("; "));
        } else {
          store.clearSetupError(finished.id, "round-problems");
        }

        try {
          const filesBase = continueFromSha ?? row.remote_base_sha;
          if (filesBase && pullRes.headSha && filesBase !== pullRes.headSha) {
            const diffRes = await runRemoteGitAsync(repoPath, [
              "diff",
              "--name-only",
              filesBase,
              pullRes.headSha,
            ]);
            const changed =
              diffRes.exitCode === 0
                ? diffRes.stdout.split("\n").filter(Boolean)
                : [];
            if (changed.length > 0) {
              const uiFiles = changed.filter(isPluginUiFile);
              store.recordStagedFeature({
                taskKey: finished.task_key,
                projectId: finished.project_id,
                pluginName: pluginNameForPaths(
                  uiFiles.length ? uiFiles : changed,
                  repoPath,
                ),
                branchName: pullRes.promotedBranch,
                resultSha: pullRes.headSha,
                uiTouched: uiFiles.length > 0,
                uiFiles,
              });
            }
          }
        } catch (e) {
          log.warn?.(
            `orchestrator: remote staged feature ${finished.task_key}: ${message(e)}`,
          );
        }

        await reportRemoteDelegationToTracker({
          store,
          bbCli: deps.bbCli,
          row: finished,
          agentOutput,
          promotedBranch: pullRes.promotedBranch,
          headSha: pullRes.headSha,
          commits: pullRes.commits,
          dirty: pullRes.dirty,
          isAuditor: false,
          log,
        }).catch((e) => {
          log.warn?.(
            `orchestrator: remote tracker bridge ${finished.task_key} #${finished.id}: ${message(e)}`,
          );
        });

        await deliverResult(store.get(finished.id) ?? finished);
        await stopRemoteLeaseLoop(finished.id);
        await fenceRemoteRowBestEffort(finished, "done");
        await cleanupRemoteRowBestEffort(finished);
        return;
      }

      // §50.2 п.3 (PLUG-608): barrier → one snapshot with the base check →
      // reminder → spec paths, pack gate, `done`. HEAD is read ONCE here and
      // the same snapshot serves every later step, the result included.
      let probe: RoundProbe | null = null;
      let probeError: string | undefined;
      let prefinishExhausted: number | undefined;
      let noFinalReport: number | undefined;
      const isLocalWorkRound =
        r31Role !== "auditor" && r31Role !== "release-audit" && !isRemoteDelegationRow(row);
      if (isLocalWorkRound) {
        if (await prefinishBarrier(row)) return;
        probe = await probeRoundResult(row, {
          onError: (error) => { probeError = error; },
        });
        const baseState = probe?.base?.state;
        // A researcher or an architect is never told to merge the base —
        // their outcome is the report, only the tip stays unrecorded.
        if (
          probe?.base?.sha &&
          baseState === "missing" &&
          r31Role !== "researcher" &&
          r31Role !== "architect"
        ) {
          await rejectResultWithoutBase(
            row,
            {
              baseSha: probe.base.sha,
              headSha: probe.sha,
              branch: probe.branch,
              dirty: probe.dirty,
            },
            await readExecutorAnswer(row),
          );
          return;
        }
        if (probe && r31Role === "executor" && !row.no_code && baseState !== "unknown") {
          const nudge = await prefinishNudge(row, probe);
          if (nudge.wait) return;
          prefinishExhausted = nudge.exhausted;
        }
        // §53.5 п.1: rounds started before the epoch know no marker.
        const guardSince = store.stepGuardSince();
        if (
          r31Role === "executor" &&
          row.no_code === 1 &&
          guardSince !== null &&
          row.created_at >= guardSince
        ) {
          const nudge = await noCodeFinalNudge(row);
          if (nudge.wait) return;
          noFinalReport = nudge.exhausted;
          // A revived round is judged anew — an earlier doubt must not
          // outlive the report that answers it.
          store.clearSetupError(row.id, "round-problems");
        }
      }
      const localHead: LocalRoundHead | null | undefined = row.role_pack_rev != null
        ? await readLocalRoundHead(row, probe ?? undefined)
        : probe
          ? { envPath: probe.env.path!, headSha: probe.sha, branchName: probe.env.branchName ?? null }
          : undefined;

      // §35.8 п.6 / §56.3 п.4: a spec writer never gets a code diff accepted.
      // The check runs before the conditional `done` transition, so neither
      // `result_sha` nor the autoFallback chain can credit the round; an
      // undetermined base (`unknown`) skips the check.
      if (isSpecOnlyRound && probe?.base?.state !== "unknown") {
        const specDiff = await specRoundCodePaths(
          row,
          localHead !== undefined ? { localHead } : undefined,
        );
        if (specDiff.codePaths.length > 0) {
          const files = specDiff.codePaths.slice(0, 5).join(", ");
          let moved = false;
          store.inTransaction(() => {
            store.addSetupError(row.id, "spec-code-violation", files);
            moved = store.markFailedFinal(
              row.id,
              "excluded:spec-code-violation",
              now(),
              ["running"],
            );
          });
          if (!moved) return;
          clearMarks(row.id);
          const failed = store.get(row.id) ?? row;
          await report(
            failed,
            t("wd.specCodeViolation", {
              task: failed.task_key,
              id: failed.id,
              files,
            }),
          );
          return;
        }
      }

      // custom-roles §10.3 п.8: the local final of a pinned round — HEAD
      // read once, gated BEFORE `done` / verdict / result; that SHA is the
      // result (HEAD is not re-read afterwards).
      if (row.role_pack_rev != null) {
        const gate = await localRolePackGate(row, localHead ?? null);
        if (!gate.ok) {
          await rolePathViolationFinal(row, gate.violations);
          return;
        }
        pinnedVerifiedSha = gate.verifiedSha;
      }
      // PLUG-184: the status move is conditional — a row that left
      // `running` meanwhile (manual cancel, revive) never flips to done.
      let verdictClaimed = false;
      if (
        !store.setStatusIf(row.id, "running", "done", {
          reviewVerdict,
          onVerdictClaimed: () => {
            verdictClaimed = true;
          },
        })
      ) {
        return;
      }
      clearMarks(row.id);
      const finished = store.get(row.id) ?? row;
      // §31.9 (r34.24, PLUG-447): eagerly materialize SpecContract upon positive spec_review verdict
      if (
        verdictClaimed &&
        reviewVerdict?.verdict === "OK" &&
        reviewVerdict.blockers === 0
      ) {
        const taskProjId =
          store.getTask(finished.task_key)?.project_id ??
          rowEffectiveProjectId(finished);
        const policyNow = deps.loadPolicyForProject
          ? (
              await deps
                .loadPolicyForProject(taskProjId)
                .catch(() => null)
            )?.policy ?? null
          : deps.policy?.() ??
            (await deps.loadPolicy().catch(() => null))?.policy ??
            null;
        await materializeSpecReviewContractOnVerdict({
          store,
          delegation: finished,
          reviewVerdict,
          cmd: deps.cmd,
          approvalMode: deps.approvalMode,
          policy: policyNow,
          project: deps.project,
          resolveProject: deps.resolveProject,
          workGraphMode: deps.workGraphMode,
          log,
        }).catch((e) =>
          log.warn?.(`orchestrator: materialize spec contract ${finished.task_key}: ${message(e)}`),
        );
      }
      await collectRoundResult(finished, {
        verifiedSha: pinnedVerifiedSha,
        prefinishExhausted,
        noFinalReport,
        // A pinned round without a snapshot re-reads HEAD through its gate.
        ...(isLocalWorkRound && (probe || row.role_pack_rev == null)
          ? { snapshot: { probe, error: probeError } }
          : {}),
      });
      // §16.5: the §4.1 round result is collected — now the result
      // message goes out (or is recorded for the §7 resend pass).
      await deliverResult(finished);
      // spec_review note 3: best-effort fence + cleanup also after remote review/audit delegations
      if (isRemoteDelegationRow(finished)) {
        await stopRemoteLeaseLoop(finished.id);
        await fenceRemoteRowBestEffort(finished, "done");
        await cleanupRemoteRowBestEffort(finished);
      }
    }
  };

  const getThread = async (
    threadId: string | null,
  ): Promise<WatchdogThreadDto | null> => {
    if (!threadId) return null;
    try {
      return await deps.threads.get({ threadId });
    } catch (e) {
      if (/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
        return null;
      }
      throw e;
    }
  };

  // ── Public handlers ──────────────────────────────────────────────────

  /** `experimental_thread.events` — something changed; read new events. */
  const onThreadEvents = async (payload: {
    thread: WatchdogThreadDto;
    sequence?: number;
  }) => {
    const row = store.byThreadId(payload.thread.id);
    if (!row) return;
    if (!isActive(row.status)) {
      // §16.2: a `turn/started` on a finished delegation revives it.
      await maybeRevive(row);
      return;
    }
    await processStream(row);
  };

  /** §5.1: a transition into `active` opens the window when no turn did. */
  const onThreadActive = async (thread: WatchdogThreadDto) => {
    recoverCoordinatorLockOnEvent(thread.id, "active");
    const row = store.byThreadId(thread.id);
    if (!row) {
      // §5.6: a coordinator's own turn ends its quiet epoch — but only
      // before the nudge schedule has started. A turn woken BY a nudge
      // (nudge_count > 0) leaves the anchor alone so the cumulative
      // N/3N/7N/11N targets keep measuring the whole quiet spell.
      const w = isCoordinatorThread(thread.id)
        ? store.coordinatorWatchdogGet(thread.id)
        : undefined;
      if (
        w &&
        w.idle_since != null &&
        w.nudge_count === 0 &&
        !store.keepAlivePingInFlight(thread.id)
      ) {
        store.coordinatorWatchdogPatch(thread.id, { idle_since: null });
      }
      return;
    }
    if (row.status === "running") {
      if (row.turn_started_at == null) store.setTurnStarted(row.id, now());
      return;
    }
    // §16.2 r33.10 (PLUG-158): a tell to a FINISHED executor revives it
    // on `thread.active` — supervision from the first second, not from
    // the provider's first `turn/started`.
    if (REVIVABLE.has(row.status) && row.thread_id) {
      await reviveOnActive(row);
    }
  };

  const onThreadIdle = async (thread: WatchdogThreadDto) => {
    recoverCoordinatorLockOnEvent(thread.id, "idle");
    wakeFailoverSource(thread.id);
    const row = store.byThreadId(thread.id);
    if (!row) {
      // §5.6: an orchestrator-role thread going idle opens a fresh
      // quiet epoch — but a re-idle after a nudge-woken turn must NOT
      // move the anchor (the cumulative schedule measures the whole
      // spell), so only a missing anchor is (re-)armed here.
      if (isCoordinatorThread(thread.id)) {
        if (store.keepAlivePingInFlight(thread.id)) {
          return;
        }
        const w = store.coordinatorWatchdogGet(thread.id);
        if (!w || w.idle_since == null) {
          store.coordinatorWatchdogPatch(thread.id, {
            idle_since: now(),
          });
        }
      }
      return;
    }
    if (!isActive(row.status)) return;
    const streamRead = await processStream(row);
    const fresh = store.get(row.id);
    if (!fresh || fresh.status !== "running") return;
    await evaluateIdle(fresh, thread, streamRead);
  };

  // §5.7: journal reads and handoff run outside the dispatch queue.
  const coordFailoverInFlight = new Set<string>();
  const coordFailoverSignals = new Map<string, CoordinatorSignal>();
  const coordFailoverProjects = new Set<string>();
  /** §60.10 (PLUG-565): the ids of `coordFailoverInFlight` taken by `takeover`. */
  const coordFailoverHeld = new Set<string>();
  /** §59.2 п.2: the successor changed while its source's pass was running. */
  const coordFailoverRerun = new Set<string>();
  let coordFailoverReconcileInFlight = false;
  const failoverKey = (id: string) => COORD_FAILOVER_PREFIX + id;
  const readFailover = (id: string) => {
    const raw = store.metaGet(failoverKey(id));
    return raw === undefined ? undefined : { raw, state: JSON.parse(raw) as CoordinatorFailoverState };
  };
  const writeFailover = (id: string, previous: string, state: CoordinatorFailoverState) =>
    store.metaCompareAndSet(failoverKey(id), previous, JSON.stringify(state));
  const clearFailover = (id: string) => {
    store.metaDelete(failoverKey(id));
    coordFailoverSignals.delete(id);
  };
  const coordinatorRole = (id: string): CoordinatorRole | undefined => {
    const row = store.threadRole(id);
    if ((row?.role === "orchestrator" || row?.role === "architect") &&
        row.source !== "delegate" && !store.byThreadId(id) && !store.helperByThreadId(id)) {
      return row.role;
    }
  };
  const failoverEpoch = () => Number(store.metaGet(COORD_FAILOVER_EPOCH) ?? 0);
  const localRoot = (thread: WatchdogThreadDto) =>
    thread.parentThreadId == null && thread.visibility !== "hidden";
  const getFailoverThread = async (id: string): Promise<WatchdogThreadDto | null> => {
    try {
      const thread = await deps.threads.get({ threadId: id });
      return thread.archivedAt == null && thread.deletedAt == null ? thread : null;
    } catch (e) {
      if (isThreadGoneError(e)) return null;
      throw e;
    }
  };
  const coordinatorTurnError = async (id: string): Promise<TurnTailVerdict | null> => {
    try {
      return turnTailVerdict(await deps.threads.events.list({ threadId: id, order: "desc", limit: "100" }));
    } catch (e) {
      log.warn?.(`orchestrator: coordinator turn tail: ${message(e)}`);
      return null;
    }
  };

  const failoverPolicy = async (projectId: string | null | undefined) => {
    if (deps.loadPolicyForProject && projectId) {
      return (await deps.loadPolicyForProject(projectId)).policy;
    }
    return deps.policy ? deps.policy() : (await deps.loadPolicy()).policy;
  };
  const anyFailoverEnabled = (globalPolicy?: Policy | null): boolean => {
    if (deps.hasAnyCoordinatorFailoverEnabled) {
      return deps.hasAnyCoordinatorFailoverEnabled();
    }
    if (deps.loadPolicyForProject) return true;
    return Boolean((globalPolicy ?? deps.policy?.())?.coordinatorFailover?.enabled);
  };

  const brokenFailoverPolicy = (globalPolicy: Policy | null): boolean =>
    deps.hasBrokenFailoverPolicy ? deps.hasBrokenFailoverPolicy() : globalPolicy === null;

  // §59.5 п.1: a null policy is «unknown», not «disabled» — the record waits.
  const canKeepDetected = (id: string, state: CoordinatorFailoverState, policy: Policy | null) =>
    (policy === null || policy.coordinatorFailover?.enabled === true) &&
    state.detectedAt >= failoverEpoch() && coordinatorRole(id) !== undefined;

  const readDetectedThread = async (id: string, state: CoordinatorFailoverState, policy: Policy | null) => {
    if (!canKeepDetected(id, state, policy)) {
      clearFailover(id);
      return null;
    }
    const dto = await getFailoverThread(id);
    if (!dto || !localRoot(dto)) {
      clearFailover(id);
      return null;
    }
    return dto;
  };

  const removeRecoveredFailover = async (
    id: string, state: CoordinatorFailoverState, status: string | null | undefined, fromScan: boolean,
  ) => {
    if (coordFailoverInFlight.has(id)) return;
    if (state.selfStopped) {
      if (status !== "active" &&
          (status !== "idle" || freshCleanTurn(await coordinatorTurnError(id), state.detectedAt) !== true)) return;
    } else if (fromScan ? status === "error" : status !== "active" && status !== "idle") {
      return;
    }
    if (!coordFailoverInFlight.has(id)) {
      const current = readFailover(id)?.state;
      if (current?.state === state.state && current.detectedAt === state.detectedAt) clearFailover(id);
    }
  };

  const recoverCoordinatorLockOnEvent = (id: string, status: "active" | "idle") => {
    const state = readFailover(id)?.state;
    if (state && (state.state === "detected" || state.state === "blocked" || state.state === "failed")) {
      // The idle check can read events and must stay outside the dispatch queue.
      void removeRecoveredFailover(id, state, status, false).catch((e) =>
        log.warn?.(`orchestrator: coordinator recovery: ${message(e)}`));
    }
  };

  const candidatesFor = (policy: Policy, state: CoordinatorFailoverState, role: CoordinatorRole) =>
    (policy.coordinatorFailover ? coordinatorFailoverChain(policy.coordinatorFailover, role) : []).filter((candidate) =>
      candidate.provider !== state.fromProvider &&
      !isSkippedCandidate(state, candidate) &&
      coordinatorFailoverTrusted(candidate.provider, policy.routes) &&
      !store.isHeld("coordinator-failover:" + candidate.provider, now(), "quota") &&
      !Object.entries(policy.routes).some(([name, route]) =>
        route.provider === candidate.provider &&
        (!candidate.model || !route.model || candidate.model === route.model) &&
        store.isHeld(quotaGroupOf(route, name, policy), now(), "quota")));

  const pushCoordinatorFailover = async (id: string, text: string) => {
    try {
      await runChecked(deps.bbCli, [
        "push-notifications", "send", "--title", t("wd.coordFailoverBlocked"),
        "--body", text, "--thread", id,
      ], { timeoutMs: 10_000 });
    } catch (e) {
      log.warn?.(`orchestrator: coordinator failover notification: ${message(e)}`);
    }
  };

  const failoverCooldownMinutes = (policy: Policy | null) =>
    policy?.coordinatorFailover?.cooldownMinutes ?? DEFAULT_COORD_FAILOVER_COOLDOWN_MINUTES;

  const blockCoordinatorFailover = async (
    id: string, state: CoordinatorFailoverState, reason: CoordinatorFailoverReason,
  ) => {
    const cooldownMs = failoverCooldownMinutes(await failoverPolicy(state.projectId)) * 60_000;
    // §59.6 п.4: one notice per case; a possible second live coordinator is always reported.
    const silent = state.notified === true && reason !== "intermediate-cleanup-failed";
    const changed = store.inTransaction(() => {
      const current = readFailover(id);
      if (!current || (current.state.state !== "detected" && current.state.state !== "handing-off")) return false;
      const attempts = (state.attempts ?? 0) + 1;
      const next: CoordinatorFailoverState = {
        ...state, state: reason === "hourly-limit" ? "blocked" : "failed", reason, notified: true,
        // §59.6 п.3: only an attempt that left a successor behind costs a pause.
        ...(reason !== "hourly-limit" && state.lastFailure ? {
          attempts,
          retryAfter: now() + Math.min(cooldownMs * 2 ** (attempts - 1), COORD_FAILOVER_MAX_PAUSE_MS),
        } : {}),
      };
      if (!writeFailover(id, current.raw, next)) return false;
      if (silent) {
        log.info?.(`orchestrator: coordinator failover ${id}: ${next.state} again (${reason})`);
        return false;
      }
      store.recordTaskEvent("coordinator.failover_blocked", {
        projectId: state.projectId, project: state.projectId, role: state.role,
        fromThreadId: id, fromProvider: state.fromProvider, reason, targetThreadId: state.targetThreadId,
      }, now());
      return true;
    });
    if (changed) {
      await pushCoordinatorFailover(id, t("wd.coordFailoverBlockedBody", { provider: state.fromProvider, reason }));
    }
  };

  const failoverInstructions = (id: string, state: CoordinatorFailoverState) => {
    const delegations = store.listActive().filter((row) => row.coordinator_thread_id === id);
    const releases = store.releasesForStatus(id)
      .filter((row) => row.status === "auditing" || row.status === "publishing");
    const keys = [...new Set([...delegations, ...releases].map((row) => row.task_key))].slice(0, 10);
    const dataDir = deps.experimentalDataDir || process.env.BB_DATA_DIR;
    const template = deps.handoffPath?.(state.projectId) ?? DEFAULT_HANDOFF_PATH;
    const path = dataDir ? template.replaceAll("$BB_THREAD_STORAGE",
      () => join(dataDir, "thread-storage", id)) : "";
    return t("wd.coordFailoverInstructions", {
      role: state.role ?? "", provider: state.fromProvider, error: state.cause ?? "",
      delegations: delegations.length, releases: releases.length, tasks: keys.join(", ") || "—",
      path: path ? ` (${path})` : "",
    }).slice(0, 1500);
  };

  const findFailoverSuccessor = async (id: string, state: CoordinatorFailoverState) =>
    (await handoffHistory(deps.bbCli)).find((entry) =>
      entry.sourceThreadId === id && entry.targetThreadId !== id && entry.at >= state.at &&
      (entry.targetProvider === undefined || entry.targetProvider === state.toProvider));

  const liveChildren = async (id: string): Promise<FindThreadCandidate[]> => {
    if (!deps.threads.list) throw new Error("coordinator failover requires threads.list");
    const children: FindThreadCandidate[] = [];
    const size = 100;
    for (let offset = 0; ; offset += size) {
      const page = await deps.threads.list({ parentThreadId: id, includeHidden: true, limit: size, offset });
      if (offset > 0 && page.some((thread) => children.some((child) => child.id === thread.id))) {
        throw new Error("coordinator failover child list did not honor offset");
      }
      children.push(...page);
      if (page.length < size) return children.filter((thread) => thread.archivedAt == null && thread.deletedAt == null);
    }
  };

  /** §5.7 п.7.3: hand live children over, each with its own notification mode. */
  const moveLiveChildren = async (from: string, to: string): Promise<void> => {
    for (const child of await liveChildren(from)) {
      const info = await runJson<{ thread?: { parentNotifications?: string } }>(
        deps.bbCli, ["thread", "show", child.id, "--json"], { timeoutMs: 10_000 },
      );
      const mode = info?.thread?.parentNotifications;
      if (mode !== "auto" && mode !== "off" && mode !== "stuck") {
        throw new Error("coordinator failover could not read child notification mode");
      }
      await runChecked(deps.bbCli, [
        "thread", "update", child.id, "--parent-thread", to, "--parent-notifications", mode,
      ], { timeoutMs: 10_000 });
    }
  };

  /** §5.7 п.7. `"gone"` — the successor vanished before it was given anything
   * (§59.2 п.6); once the work has moved, its absence stops no step. */
  const finishCoordinatorFailover = async (
    id: string, state: CoordinatorFailoverState, target: string,
  ): Promise<"gone" | void> =>
    deps.enqueue(async () => {
      let current = readFailover(id);
      if (current?.state.state !== "handing-off") return;
      if (!state.role || !state.projectId || !state.toProvider || !deps.threads.updatePluginMetadata) {
        throw new Error("coordinator failover is missing the transfer context");
      }
      const pack = state.rolePack ?? null;
      const moved = current.state.rebound !== undefined;
      const targetDto = await getFailoverThread(target);
      if (!targetDto && !moved) return "gone";
      if (!moved && state.role === "orchestrator" && pack) {
        // custom-roles §9 п.3: the successor must be a root coordinator before
        // the write. Only a pack transfer is checked here — the failover of a
        // thread without a pack keeps its behavior (PLUG-539 «не менять»);
        // the read side (§9 п.2) still resets a non-root built-in row.
        if (targetDto!.parentThreadId != null || store.byThreadId(target) || store.helperByThreadId(target)) {
          await blockCoordinatorFailover(id, {
            ...state, targetThreadId: target, skipCandidates: skipCurrentCandidate(state),
          }, "handoff-failed");
          return;
        }
      }
      const mark = store.handoffRoleMark(target);
      const written = store.threadRole(target);
      if (targetDto && (mark?.via !== "failover" || mark.source !== id ||
          written?.role !== state.role || written?.source !== "owner" ||
          (written?.role_pack ?? null) !== (pack?.packId ?? null) ||
          (written?.role_pack_rev ?? null) !== (pack?.rev ?? null))) {
        store.inTransaction(() => {
          store.setThreadRole(target, state.role!, "owner", pack);
          store.metaSet(`handoff_role:${target}`, JSON.stringify({
            source: id, role: state.role, via: "failover", at: now(), listChecked: true,
            ...(pack ? { rolePack: pack.packId, rolePackRev: pack.rev } : {}),
          }));
          if (mark?.source !== id || mark.role !== state.role) {
            store.recordTaskEvent("role.inherited", {
              thread: target, source: id, role: state.role, via: "failover",
              ...(pack ? { rolePack: pack.packId, rolePackRev: pack.rev } : {}),
            }, now());
          }
        });
      }
      if (targetDto) {
        try {
          await deps.threads.updatePluginMetadata({
            threadId: target, pluginId: "orchestrator",
            set: pack ? { role: state.role, rolePack: pack.packId } : { role: state.role },
          });
        } catch (e) {
          if (!isThreadGoneError(e)) throw e;
          if (!moved) return "gone";
        }
      }

      const rebound = store.inTransaction(() => {
        if (current?.state.rebound) return current.state.rebound;
        const counts = store.rebindCoordinator(id, target);
        // Keep counts with the transfer if child reparenting or archival needs a retry.
        store.metaSet(failoverKey(id), JSON.stringify({ ...state, targetThreadId: target, rebound: counts }));
        return counts;
      });

      const source = await getFailoverThread(id);
      let remainingChildren = 0;
      if (source) {
        await moveLiveChildren(id, target);
        remainingChildren = (await liveChildren(id)).length;
      }
      if (!deps.afterRoleWrite) {
        throw new Error("coordinator failover requires afterRoleWrite");
      }
      if (store.threadRole(id)?.role !== "none") {
        store.setRoleManual(id, "none", "watchdog", "delegate");
      }
      if (source) {
        try {
          await deps.threads.updatePluginMetadata({
            threadId: id, pluginId: "orchestrator", remove: ["role", "rolePack"],
          });
        } catch (e) {
          if (!isThreadGoneError(e)) throw e;
        }
      }
      deps.afterRoleWrite({
        threadId: id,
        previous: state.role ?? null,
        role: "none",
        actor: "failover",
      });
      // §59.2 п.6: the successor may start working — last, once all of it is its own.
      if (targetDto) {
        try {
          await deps.threads.send({
            threadId: target,
            mode: "queue-if-active",
            input: [{
              type: "text",
              text: `[orchestrator] ${t("wd.coordFailoverReady", {
                delegations: rebound.delegations, releases: rebound.releases,
              })}`,
              mentions: [],
            }],
          });
        } catch (e) {
          if (!isThreadGoneError(e)) throw e;
        }
      }
      const reason = "quota";
      let finished = false;
      store.inTransaction(() => {
        current = readFailover(id);
        if (current?.state.state !== "handing-off") return;
        const at = now();
        if (!writeFailover(id, current.raw, { ...current.state, state: "done", at, targetThreadId: target })) return;
        const { projectId, role, fromProvider, toProvider, model, effort } = state;
        store.recordTaskEvent("coordinator.failover", {
          projectId, project: projectId, role, fromThreadId: id, toThreadId: target,
          fromProvider, toProvider, model, effort, reason, rebound,
          detached: true, liveChildren: remainingChildren,
        }, at);
        finished = true;
      });
      if (finished && remainingChildren > 0) {
        await pushCoordinatorFailover(id, t("wd.coordFailoverChildrenLeft"));
      }
    });

  /** §5.7 п.6 / §59.4 п.3: every step is safe to repeat after a restart. */
  const removeIntermediateSuccessor = async (id: string, target: string, state: CoordinatorFailoverState) => {
    store.metaSet(failoverKey(target), JSON.stringify({
      state: "failed", detectedAt: state.detectedAt, at: now(), fromProvider: state.toProvider ?? "",
      projectId: state.projectId, role: state.role, selfStopped: true,
    } satisfies CoordinatorFailoverState));
    const targetDto = await getFailoverThread(target);
    // A queued auto-retry would lift the stopped successor as a second coordinator.
    const cancelled = await cancelProviderRetries(deps.providerRetry, target);
    if (targetDto) {
      if (cancelled !== true) throw new Error(cancelled);
      try {
        await deps.threads.stop({ threadId: target });
      } catch (e) {
        if (!isThreadGoneError(e)) throw e;
      }
    }
    const prevRole = store.threadRole(target)?.role ?? null;
    store.inTransaction(() => {
      store.metaSet(`handoff_role:${target}`, JSON.stringify({ via: "unresolved", at: now() }));
      if (!deps.coordinatorWorktreeStore) throw new Error("coordinator failover requires the worktree store");
      deps.coordinatorWorktreeStore.returnCoordinatorWorktree(target, id, now());
      store.rebindCoordinator(target, id);
    });
    try {
      await moveLiveChildren(target, id);
    } catch (e) {
      if (!isThreadGoneError(e)) throw e;
    }
    if (!deps.afterRoleWrite) throw new Error("coordinator failover requires afterRoleWrite");
    if (!store.roleExplicitlyRemoved(target)) {
      store.setRoleManual(target, "none", "watchdog", "delegate");
    }
    if (targetDto) {
      if (!deps.threads.updatePluginMetadata) {
        throw new Error("coordinator failover requires threads.updatePluginMetadata");
      }
      try {
        await deps.threads.updatePluginMetadata({
          threadId: target, pluginId: "orchestrator", remove: ["role", "rolePack"],
        });
      } catch (e) {
        if (!isThreadGoneError(e)) throw e;
      }
    }
    deps.afterRoleWrite({
      threadId: target,
      previous: prevRole,
      role: "none",
      actor: "failover",
    });
  };

  const cleanupFailedSuccessor = async (id: string, target: string, state: CoordinatorFailoverState) => {
    try {
      await removeIntermediateSuccessor(id, target, state);
      return true;
    } catch (e) {
      log.warn?.(`orchestrator: coordinator failover cleanup: ${message(e)}`);
      await blockCoordinatorFailover(id, { ...state, targetThreadId: target }, "intermediate-cleanup-failed");
      return false;
    }
  };

  /** §59.2 п.3–4: has the successor proven itself with a finished clean turn? */
  const successorFirstTurn = async (state: CoordinatorFailoverState, target: string): Promise<FirstTurn> => {
    const gone = (): FirstTurn => ({ kind: "bad", reason: "successor-gone", quota: false, text: "", at: now() });
    const readTail = () => deps.threads.events.list({ threadId: target, order: "desc", limit: "100" });
    let thread: WatchdogThreadDto;
    let events: WatchdogThreadEvent[];
    try {
      const dto = await getFailoverThread(target);
      if (!dto) return gone();
      thread = dto;
      events = await readTail();
    } catch (e) {
      return isThreadGoneError(e) ? gone() : { kind: "wait" };
    }
    const provider = state.toProvider ?? "";
    const policy: Policy = (await failoverPolicy(state.projectId)) ?? { version: 1, levels: {}, routes: {} };
    const patterns = [
      ...BUILTIN_QUOTA_PATTERNS, ...COORDINATOR_QUOTA_PATTERNS, ...BUILTIN_LONG_QUOTA_PATTERNS,
      ...Object.values(policy.routes)
        .filter((route) => route.provider === provider)
        .flatMap((route) => [...(route.quotaPatterns ?? []), ...(route.longQuotaPatterns ?? [])]),
    ];
    const readFailure = (tail: WatchdogThreadEvent[]) => {
      const signal = coordFailoverSignals.get(target) ?? {};
      const verdict = turnTailVerdict(tail);
      const failure = "text" in verdict ? verdict : rejectedStart(tail) ??
        (thread.status === "error" ? { text: signal.error ?? "thread failed", at: now() } : null);
      if (!failure) return null;
      const cause = erroredThreadCause(tail, null, patterns);
      const failureStatus = "status" in failure ? failure.status : undefined;
      const quota = cause.quota !== undefined ||
        isCoordinatorQuotaError(signal.error, signal.category, provider, policy, signal.status) ||
        isCoordinatorQuotaError(failure.text, failure.category, provider, policy, failureStatus);
      const texts = [signal.error, failure.text, cause.quota?.text].filter((text) => text);
      return {
        quota, wait: cause.waitForProviderError,
        text: [...new Set(texts)].join("\n"), at: cause.quota?.at ?? failure.at,
        ...(cause.quota?.status !== undefined
          ? { status: cause.quota.status }
          : failureStatus !== undefined
            ? { status: failureStatus }
            : signal.status !== undefined
              ? { status: signal.status }
              : {}),
      };
    };

    let failure = readFailure(events);
    if (failure && !failure.quota && failure.wait) {
      // §55.7: the `provider/error` naming the quota may still be on its way.
      await (deps.sleep ?? unrefSleep)(ERRORED_CAUSE_WAIT_MS);
      let later: WatchdogThreadEvent[];
      try {
        later = await readTail();
      } catch {
        return { kind: "wait" };
      }
      if (hasNewerTurnStarted(events, later)) return { kind: "wait" };
      events = later;
      failure = readFailure(events);
    }
    if (failure?.quota) {
      return {
        kind: "bad",
        reason: "first-turn-quota",
        quota: true,
        text: failure.text,
        at: failure.at,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
      };
    }
    if (failure) {
      try {
        if (deps.providerRetry && (await deps.providerRetry.pending(target)).length > 0) return { kind: "wait" };
      } catch {
        return { kind: "wait" };
      }
      return { kind: "bad", reason: "first-turn-failed", quota: false, text: failure.text, at: failure.at };
    }
    const verdict = turnTailVerdict(events);
    if (!("clean" in verdict) || verdict.interrupted) return { kind: "wait" };
    if (!verdict.completed) return { kind: "wait", working: hasEarlierCleanTurn(events) };
    if (thread.status !== "idle") return { kind: "wait" };
    const answer = (await deps.threads.output({ threadId: target }).catch(() => null))?.output?.trim();
    if (!answer) return { kind: "wait" };
    return isProviderRefusalAnswer(answer)
      ? { kind: "bad", reason: "first-turn-failed", quota: false, text: answer, at: verdict.at ?? now() }
      : { kind: "ok" };
  };

  /** §59.4 пп. 3–4: `true` — the record is back in `detected` and the same
   * pass goes on from the source's own re-check. */
  const discardSuccessor = async (id: string, state: CoordinatorFailoverState): Promise<boolean> => {
    const target = state.targetThreadId!;
    if (!(await cleanupFailedSuccessor(id, target, state))) return false;
    coordFailoverSignals.delete(target);
    return writeFailover(id, JSON.stringify(state), {
      ...withoutSuccessor(state), state: "detected", at: now(), selfStopped: true,
      lastFailure: state.targetOutcome!.reason,
    });
  };

  /** §59.4 пп. 1–2: record the verdict first, clean up after it. */
  const rejectSuccessor = async (
    id: string, state: CoordinatorFailoverState, outcome: SuccessorOutcome,
  ): Promise<boolean> => {
    const policy = await failoverPolicy(state.projectId);
    const provider = state.toProvider ?? "";
    const at = now();
    const { confirmedAt: _confirmed, ...unconfirmed } = state;
    const next: CoordinatorFailoverState = {
      ...unconfirmed,
      targetOutcome: { ...outcome, text: outcome.text.slice(0, 500) },
      ...(outcome.quota ? {} : { skipCandidates: skipCurrentCandidate(state) }),
    };
    const recorded = store.inTransaction(() => {
      if (!writeFailover(id, JSON.stringify(state), next)) return false;
      if (outcome.quota) {
        const plan = classifyQuotaHold({
          text: outcome.text, at: outcome.at, now: at,
          ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          longPatterns: [
            ...BUILTIN_LONG_QUOTA_PATTERNS,
            ...Object.values(policy?.routes ?? {})
              .filter((route) => route.provider === provider)
              .flatMap((route) => route.longQuotaPatterns ?? []),
          ],
          shortMinutes: failoverCooldownMinutes(policy),
          longMinutes: policy?.timing?.longQuotaHoldMinutes ?? DEFAULT_LONG_QUOTA_HOLD_MINUTES,
          probeAllowed: false,
        });
        store.hold("coordinator-failover:" + provider, plan.until,
          "coordinator-failover: successor quota", "quota", { now: at, kind: plan.kind });
      }
      store.recordTaskEvent("coordinator.failover_successor_failed", {
        projectId: state.projectId, project: state.projectId, role: state.role,
        fromThreadId: id, toThreadId: state.targetThreadId,
        toProvider: state.toProvider, model: state.model, reason: outcome.reason,
      }, at);
      return true;
    });
    return recorded && await discardSuccessor(id, next);
  };

  /** The §5.7 п.7 steps of a confirmed transfer; the result is as in `discardSuccessor`. */
  const completeTransfer = async (id: string, state: CoordinatorFailoverState): Promise<boolean> => {
    if (await finishCoordinatorFailover(id, state, state.targetThreadId!) !== "gone") return false;
    return await rejectSuccessor(id, state, { reason: "successor-gone", quota: false, text: "", at: now() });
  };

  /** §59.2: one look at the first turn; the result is as in `discardSuccessor`. */
  const checkSuccessor = async (id: string, state: CoordinatorFailoverState): Promise<boolean> => {
    const target = state.targetThreadId!;
    const turn = await successorFirstTurn(state, target);
    if (turn.kind === "bad") {
      const { kind: _kind, ...outcome } = turn;
      return await rejectSuccessor(id, state, outcome);
    }
    if (turn.kind === "wait") {
      if (turn.working || now() - state.targetAt! < COORD_FAILOVER_FIRST_TURN_MS) return false;
      return await rejectSuccessor(id, state, { reason: "first-turn-timeout", quota: false, text: "", at: now() });
    }
    const confirmed = { ...state, confirmedAt: now() };
    if (!writeFailover(id, JSON.stringify(state), confirmed)) return false;
    coordFailoverSignals.delete(target);
    return await completeTransfer(id, confirmed);
  };

  /** §5.7 п.5 «Восстановление» / §59.2: carry a `handing-off` record on from
   * where it stopped; never a second `bb handoff` for the same successor. */
  const resumeHandingOff = async (id: string, recorded: CoordinatorFailoverState): Promise<boolean> => {
    let state = recorded;
    if (state.targetThreadId && (state.confirmedAt !== undefined || state.rebound)) {
      return await completeTransfer(id, state);
    }
    if (!state.targetThreadId || state.targetAt === undefined) {
      const entry = await findFailoverSuccessor(id, state);
      const known = state.targetThreadId;
      if (!known && (!entry || entry.verification === "failed")) {
        if (entry && !(await cleanupFailedSuccessor(id, entry.targetThreadId, state))) return false;
        await blockCoordinatorFailover(id, state, "handoff-unconfirmed");
        return false;
      }
      state = {
        ...state, targetThreadId: known ?? entry!.targetThreadId,
        targetAt: entry && (!known || known === entry.targetThreadId) ? entry.at : state.at,
      };
      if (!writeFailover(id, JSON.stringify(recorded), state)) return false;
    }
    if (state.targetOutcome) return await discardSuccessor(id, state);
    return await checkSuccessor(id, state);
  };

  /** §5.7 п.6; `true` — the successor was rejected, the source goes on from `detected`. */
  const transferCoordinator = async (
    id: string, detected: CoordinatorFailoverState, role: CoordinatorRole, candidates: CoordinatorFailoverCandidate[],
  ): Promise<boolean> => {
    let reason: CoordinatorFailoverReason = detected.lastFailure ?? "no-candidate";
    // What the case has learnt so far; `last` adds the candidate being tried.
    let known = detected;
    let last = detected;
    let previous = JSON.stringify(detected);
    for (const candidate of candidates) {
      const policy = await failoverPolicy(detected.projectId);
      if (!policy?.coordinatorFailover?.enabled || !candidatesFor(policy, known, role)
        .some((route) => route.provider === candidate.provider &&
          route.model === candidate.model && route.effort === candidate.effort)) continue;

      const at = now();
      const state: CoordinatorFailoverState = {
        ...known, state: "handing-off", at, toProvider: candidate.provider,
        model: candidate.model, effort: candidate.effort,
      };
      const won = store.inTransaction(() => {
        if (!writeFailover(id, previous, state)) return false;
        store.hold("coordinator-failover:" + state.fromProvider,
          at + policy.coordinatorFailover!.cooldownMinutes * 60_000, "coordinator-failover: quota", "quota");
        return true;
      });
      if (!won) return false;
      last = state;
      previous = JSON.stringify(state);
      const args = ["handoff", id, "--to", candidate.provider];
      if (candidate.model) args.push("--model", candidate.model);
      if (candidate.effort) args.push("--effort", candidate.effort);
      args.push("--workspace", "reuse", "--instructions", failoverInstructions(id, state));
      let exitCode = 1;
      try {
        exitCode = (await deps.bbCli.run(args, { timeoutMs: 120_000 })).exitCode;
      } catch (e) {
        log.warn?.(`orchestrator: coordinator handoff command: ${message(e)}`);
      }
      const entry = await findFailoverSuccessor(id, state);
      if (entry && entry.verification !== "failed") {
        // §59.2 п.1: the source keeps its role and work until the first clean turn.
        const waiting = { ...state, targetThreadId: entry.targetThreadId, targetAt: entry.at };
        if (!writeFailover(id, previous, waiting)) return false;
        return await checkSuccessor(id, waiting);
      }
      if (entry && !(await cleanupFailedSuccessor(id, entry.targetThreadId, state))) return false;
      reason = exitCode === 0 ? "handoff-unconfirmed" : "handoff-failed";
      known = {
        ...known,
        ...(entry || exitCode !== 0 ? { skipCandidates: skipCurrentCandidate(state) } : {}),
        ...(entry ? { lastFailure: reason } : {}),
      };
      last = { ...state, skipCandidates: known.skipCandidates, lastFailure: known.lastFailure };
    }
    if (store.metaGet(failoverKey(id)) === previous) await blockCoordinatorFailover(id, last, reason);
    return false;
  };

  /** Transfers of the same project and role still on their way (§5.7 п.5). */
  const pendingTransfers = (projectId: string, role: CoordinatorRole): number =>
    store.metaListByPrefix(COORD_FAILOVER_PREFIX).filter(({ value }) => {
      const lock = JSON.parse(value) as CoordinatorFailoverState;
      return lock.state === "handing-off" && lock.projectId === projectId && lock.role === role;
    }).length;

  /** §59.6 пп. 1–2: `failed → detected` once a candidate not tried yet is
   * free. Any unmet condition leaves the record as it is, without a trace. */
  const retryFailedFailover = async (id: string, raw: string, state: CoordinatorFailoverState): Promise<void> => {
    if (!RETRYABLE_FAILOVER_REASONS.has(state.reason) || state.detectedAt < failoverEpoch() ||
        (state.retryAfter !== undefined && now() < state.retryAfter)) return;
    const role = coordinatorRole(id);
    if (!role) return;
    const dto = await getFailoverThread(id);
    if (!dto || !localRoot(dto) || !dto.projectId || !dto.providerId) return;
    if (dto.status !== "error" && !(dto.status === "idle" && state.selfStopped)) return;
    const policy = await failoverPolicy(dto.projectId);
    if (!policy?.coordinatorFailover?.enabled) return;
    const { lastFailure: _failure, ...kept } = withoutSuccessor(state);
    const next: CoordinatorFailoverState = {
      ...kept, state: "detected", at: now(), fromProvider: dto.providerId, selfStopped: true, notified: true,
      // §59.6 п.5: a record of an earlier version names only its last candidate.
      ...(state.reason === "handoff-failed" ? { skipCandidates: skipCurrentCandidate(state) } : {}),
    };
    if (candidatesFor(policy, next, role).length === 0) return;
    const taken = store.countCoordinatorFailovers(dto.projectId, role, now() - 60 * 60_000) +
      pendingTransfers(dto.projectId, role);
    if (taken >= policy.coordinatorFailover.maxFailoversPerHour) return;
    if (dto.status === "idle" && freshCleanTurn(await coordinatorTurnError(id), state.detectedAt) !== false) return;
    if (!coordFailoverInFlight.has(id)) writeFailover(id, raw, next);
  };

  const mergeCoordinatorSignal = (older: CoordinatorSignal, newer?: CoordinatorSignal): CoordinatorSignal => ({
    error: newer?.error || older.error,
    category: newer?.category || older.category,
    ...(newer?.status !== undefined ? { status: newer.status } : older.status !== undefined ? { status: older.status } : {}),
  });

  async function coordinatorFailoverPass(id: string, initialSignal?: CoordinatorSignal): Promise<void> {
    const existing = readFailover(id);
    if (existing?.state.state === "handing-off") {
      if (await resumeHandingOff(id, existing.state)) await coordinatorFailoverPass(id);
      return;
    }
    if (existing && existing.state.state !== "detected") return;
    const globalPolicy = await failoverPolicy(null);
    const anyEnabled = anyFailoverEnabled(globalPolicy);
    noteCoordinatorFailoverPolicy(store, globalPolicy, now(), anyEnabled, brokenFailoverPolicy(globalPolicy));
    let dto: WatchdogThreadDto | null = null;
    let policy: Policy | null = globalPolicy;
    if (existing) {
      if (existing.state.projectId) {
        policy = await failoverPolicy(existing.state.projectId);
        dto = await readDetectedThread(id, existing.state, policy);
      } else {
        dto = await getFailoverThread(id);
        policy = await failoverPolicy(dto?.projectId);
        if (!dto || !localRoot(dto) || !canKeepDetected(id, existing.state, policy)) {
          clearFailover(id);
          dto = null;
        }
      }
    } else if (anyEnabled && coordinatorRole(id)) {
      dto = await getFailoverThread(id);
      if (dto?.projectId) {
        policy = await failoverPolicy(dto.projectId);
      }
    }
    if (!policy?.coordinatorFailover?.enabled || !dto || !localRoot(dto) || !dto.projectId || !dto.providerId) return;

    let error = "";
    let current = existing;
    if (!existing?.state.selfStopped) {
      if (dto.status !== "error") return;
      let signal = mergeCoordinatorSignal(initialSignal ?? {}, coordFailoverSignals.get(id));
      let live = initialSignal !== undefined || coordFailoverSignals.has(id);
      coordFailoverSignals.delete(id);
      let verdict: TurnTailVerdict | null = null;
      if (!isCoordinatorQuotaError(signal.error, signal.category, dto.providerId, policy, signal.status)) {
        verdict = await coordinatorTurnError(id);
        const pending = coordFailoverSignals.get(id);
        live ||= pending !== undefined;
        signal = mergeCoordinatorSignal(signal, pending);
        coordFailoverSignals.delete(id);
      }
      const directQuota = isCoordinatorQuotaError(signal.error, signal.category, dto.providerId, policy, signal.status);
      const turnError = verdict && "text" in verdict ? verdict : undefined;
      if (!directQuota && (!turnError ||
          !isCoordinatorQuotaError(turnError.text, turnError.category, dto.providerId, policy, turnError.status))) return;
      const at = now();
      if ((live ? at : turnError?.at ?? -1) < failoverEpoch()) return;
      error = directQuota
        ? signal.error || signal.category || (signal.status !== undefined ? `HTTP ${signal.status}` : "")
        : turnError!.text;

      if (!current) {
        // §59.3 п.2: an unconfirmed successor never gets a transfer of its own.
        if (store.pendingFailoverSource(id) !== null) return;
        const state: CoordinatorFailoverState = { state: "detected", at, detectedAt: at, fromProvider: dto.providerId };
        if (!store.metaSetIfAbsent(failoverKey(id), JSON.stringify(state))) {
          await coordinatorFailoverPass(id, initialSignal === undefined && !live ? undefined : signal);
          return;
        }
        current = readFailover(id);
      }
    }

    if (!current) return;
    const detected = current.state;
    const config = policy.coordinatorFailover;
    if (!detected.selfStopped && deps.providerRetry && now() - detected.detectedAt < config.cooldownMinutes * 60_000) {
      try {
        if ((await deps.providerRetry.pending(id)).length > 0) return;
      } catch {
        return;
      }
    }
    const freshPolicy = await failoverPolicy(dto.projectId);
    const fresh = await readDetectedThread(id, detected, freshPolicy);
    if (!fresh || !freshPolicy?.coordinatorFailover?.enabled || !fresh.projectId || !fresh.providerId) return;
    if (!detected.selfStopped || fresh.status === "active") {
      if (fresh.status !== "error") {
        clearFailover(id);
        return;
      }
    } else if (fresh.status === "idle") {
      const clean = freshCleanTurn(await coordinatorTurnError(id), detected.detectedAt);
      if (clean) clearFailover(id);
      if (clean !== false) return;
    } else if (fresh.status !== "error") {
      return;
    }

    const role = coordinatorRole(id);
    if (!role) {
      clearFailover(id);
      return;
    }
    const projectId = fresh.projectId;
    const sourceRow = store.threadRole(id);
    const rolePack = sourceRow?.role_pack != null && sourceRow.role_pack_rev != null
      ? { packId: sourceRow.role_pack, rev: sourceRow.role_pack_rev } : null;
    const cause = detected.cause ?? error.slice(0, 200);
    const state: CoordinatorFailoverState = {
      ...detected, fromProvider: fresh.providerId, projectId, role, rolePack, ...(cause ? { cause } : {}),
    };
    const projectRole = JSON.stringify([projectId, role]);
    // Keep the limit atomic across different failed roots in the same project and role.
    if (coordFailoverProjects.has(projectRole)) return;
    coordFailoverProjects.add(projectRole);
    let rejected = false;
    try {
      const count = store.countCoordinatorFailovers(projectId, role, now() - 60 * 60_000);
      const limit = freshPolicy.coordinatorFailover.maxFailoversPerHour;
      if (count >= limit) {
        await blockCoordinatorFailover(id, state, "hourly-limit");
        return;
      }
      // A confirmed handoff can finish after a restart. Leave space for
      // transfers already in progress before stopping another source.
      if (count + pendingTransfers(projectId, role) >= limit) return;
      const candidates = candidatesFor(freshPolicy, state, role);
      if (candidates.length === 0) {
        await blockCoordinatorFailover(id, state, state.lastFailure ?? "no-candidate");
        return;
      }
      const stopping = { ...state, selfStopped: true };
      if (!writeFailover(id, current.raw, stopping)) {
        // Re-enter through the first gate, after releasing the project slot.
        coordFailoverSignals.set(id, mergeCoordinatorSignal(initialSignal ?? {}, coordFailoverSignals.get(id)));
        return;
      }
      const cancelled = await cancelProviderRetries(deps.providerRetry, id);
      if (cancelled !== true) {
        log.warn?.(`orchestrator: coordinator failover: ${cancelled}`);
        return;
      }
      await deps.threads.stop({ threadId: id });
      const stoppedPolicy = await failoverPolicy(projectId);
      const stoppedCandidates = stoppedPolicy?.coordinatorFailover?.enabled
        ? candidatesFor(stoppedPolicy, state, role) : [];
      rejected = await transferCoordinator(id, stopping, role, stoppedCandidates);
    } finally {
      coordFailoverProjects.delete(projectRole);
    }
    // §59.4 п.4: every next candidate starts with a fresh look at the source.
    if (rejected) await coordinatorFailoverPass(id);
  }

  async function runCoordinatorFailover(id: string): Promise<void> {
    const signal = coordFailoverSignals.get(id);
    coordFailoverSignals.delete(id);
    try {
      await coordinatorFailoverPass(id, signal);
    } catch (e) {
      log.warn?.(`orchestrator: coordinator failover: ${message(e)}`);
    } finally {
      const pending = coordFailoverSignals.has(id);
      const rerun = coordFailoverRerun.delete(id);
      const state = pending || rerun ? readFailover(id)?.state.state : undefined;
      if ((pending && (state === undefined || state === "detected")) || (rerun && state === "handing-off")) {
        void runCoordinatorFailover(id);
      } else {
        coordFailoverSignals.delete(id);
        coordFailoverInFlight.delete(id);
      }
    }
  }

  const startCoordinatorFailover = (id: string) => {
    if (coordFailoverInFlight.has(id)) return;
    coordFailoverInFlight.add(id);
    void runCoordinatorFailover(id);
  };

  /** §60.10 п.1: take the mutex for the time of a takeover; `false` — a pass is
   * running. Neither events, nor the reconcile, nor the recovery touch the
   * record while it is held. */
  const holdFailover = (id: string): boolean => {
    if (coordFailoverInFlight.has(id)) return false;
    coordFailoverInFlight.add(id);
    coordFailoverHeld.add(id);
    return true;
  };

  /** Drops the own hold only; a signal that came meanwhile gets its pass. */
  const releaseFailoverHold = (id: string): void => {
    if (!coordFailoverHeld.delete(id)) return;
    coordFailoverInFlight.delete(id);
    const woken = coordFailoverRerun.delete(id) || coordFailoverSignals.has(id);
    if (!woken) return;
    const state = readFailover(id)?.state.state;
    if (state === undefined || state === "detected" || state === "handing-off") {
      startCoordinatorFailover(id);
    } else {
      coordFailoverSignals.delete(id);
    }
  };

  /** §59.2 п.2 / §59.3 п.2: an event of an unconfirmed successor runs its
   * source's pass; the signal waits there under the successor's id. */
  const wakeFailoverSource = (target: string, signal?: CoordinatorSignal): boolean => {
    const source = store.pendingFailoverSource(target);
    if (source === null) return false;
    if (signal) {
      coordFailoverSignals.set(target, mergeCoordinatorSignal(coordFailoverSignals.get(target) ?? {}, signal));
    }
    if (coordFailoverInFlight.has(source)) coordFailoverRerun.add(source);
    else startCoordinatorFailover(source);
    return true;
  };

  const onCoordinatorFailed = (id: string, signal: CoordinatorSignal) => {
    if (wakeFailoverSource(id, signal)) return;
    if (!anyFailoverEnabled() || !coordinatorRole(id)) return;
    const state = readFailover(id)?.state.state;
    if (state !== undefined && state !== "detected") return;
    coordFailoverSignals.set(id, mergeCoordinatorSignal(coordFailoverSignals.get(id) ?? {}, signal));
    startCoordinatorFailover(id);
  };

  const reconcileCoordinatorFailovers = async () => {
    if (coordFailoverReconcileInFlight) return;
    coordFailoverReconcileInFlight = true;
    try {
      const globalPolicy = await failoverPolicy(null);
      const anyEnabled = anyFailoverEnabled(globalPolicy);
      noteCoordinatorFailoverPolicy(store, globalPolicy, now(), anyEnabled, brokenFailoverPolicy(globalPolicy));
      const locks = () => store.metaListByPrefix(COORD_FAILOVER_PREFIX);
      const blockedReads = new Set<string>();
      for (const { key } of locks()) {
        const id = key.slice(COORD_FAILOVER_PREFIX.length);
        const lock = readFailover(id);
        if (!lock || coordFailoverInFlight.has(id) ||
            lock.state.state === "done" || lock.state.state === "handing-off") continue;
        try {
          const dto = await getFailoverThread(id);
          if (coordFailoverInFlight.has(id) || store.metaGet(key) !== lock.raw) continue;
          const lockPolicy = await failoverPolicy(dto?.projectId ?? lock.state.projectId);
          if (coordFailoverHeld.has(id)) continue;
          if (!dto || (lock.state.state === "detected" &&
              (!localRoot(dto) || !canKeepDetected(id, lock.state, lockPolicy)))) {
            clearFailover(id);
          } else {
            await removeRecoveredFailover(id, lock.state, dto.status, true);
          }
        } catch {
          // A transient read cannot prove that a recorded lock is obsolete.
          blockedReads.add(id);
        }
      }
      for (const { key } of locks()) {
        const id = key.slice(COORD_FAILOVER_PREFIX.length);
        const lock = readFailover(id);
        if (lock?.state.state !== "failed" || blockedReads.has(id) || coordFailoverInFlight.has(id)) continue;
        try {
          await retryFailedFailover(id, lock.raw, lock.state);
        } catch {
          // A transient read — the next reconcile looks again.
        }
      }
      for (const { key } of locks()) {
        const id = key.slice(COORD_FAILOVER_PREFIX.length);
        if (blockedReads.has(id)) continue;
        const state = readFailover(id)?.state;
        if (state?.state === "handing-off" || (state?.state === "detected" && state.selfStopped)) {
          startCoordinatorFailover(id);
        }
      }
      if (!anyEnabled) return;
      for (const role of ["orchestrator", "architect"]) {
        for (const row of store.listThreadRoles({ role })) {
          const id = row.thread_id;
          if (blockedReads.has(id) || !coordinatorRole(id) || store.pendingFailoverSource(id) !== null) continue;
          const state = readFailover(id)?.state.state;
          if (state === undefined || state === "detected") startCoordinatorFailover(id);
        }
      }
    } finally {
      coordFailoverReconcileInFlight = false;
    }
  };

  const readTailEvents = async (
    row: DelegationRow,
  ): Promise<WatchdogThreadEvent[] | null> => {
    if (!row.thread_id) return [];
    try {
      return await deps.threads.events.list({
        threadId: row.thread_id,
        order: "desc",
        limit: "100",
      });
    } catch (e) {
      log.warn?.(
        `orchestrator: events.tail ${row.thread_id}: ${message(e)}`,
      );
      return null;
    }
  };

  const hasNewerTurnStarted = (
    firstEvents: WatchdogThreadEvent[],
    secondEvents: WatchdogThreadEvent[],
  ): boolean => {
    const hasFiniteSeq =
      firstEvents.every((ev) => Number.isFinite(ev.seq)) &&
      secondEvents.every((ev) => Number.isFinite(ev.seq));
    if (hasFiniteSeq && firstEvents.length > 0) {
      const maxSeq = Math.max(...firstEvents.map((ev) => ev.seq));
      return secondEvents.some(
        (ev) => ev.type === "turn/started" && ev.seq > maxSeq,
      );
    }
    const maxCreatedAt =
      firstEvents.length > 0
        ? Math.max(...firstEvents.map((ev) => ev.createdAt))
        : -Infinity;
    return secondEvents.some(
      (ev) => ev.type === "turn/started" && ev.createdAt > maxCreatedAt,
    );
  };

  /** §55.7 (PLUG-639): shared decision for `onThreadFailed`, `onTurnFailed`,
   * and `reconcileRunning`'s `status === "error"` branch. */
  const decideErroredThread = async (
    fresh: DelegationRow,
    opts: {
      entry: "thread.failed" | "turn.failed" | "thread.error";
      error?: string | null;
      category?: string | null;
      fallback: string;
    },
  ) => {
    const last = lastErrorText.get(fresh.id);
    const signalText = opts.error ?? last?.text ?? opts.fallback;
    const signalStatus = last?.status;
    const info = await routeInfo(fresh);
    // 1) Signal text quota match (as before) + §64.8 empty balance.
    if (matchesQuota(signalText, info.patterns, signalStatus)) {
      await toQuota(fresh, `${opts.entry}: ${signalText.slice(0, 200)}`, {
        text: signalText,
        at: last?.at ?? now(),
        ...(signalStatus !== undefined ? { status: signalStatus } : {}),
      });
      return;
    }
    // 2) First tail read.
    const firstEvents = await readTailEvents(fresh);
    if (!firstEvents) return;

    const evaluate = async (
      target: DelegationRow,
      events: WatchdogThreadEvent[],
    ): Promise<"decided" | ErroredThreadCause> => {
      const cause = erroredThreadCause(
        events,
        target.turn_started_at,
        info.patterns,
      );
      // 3) Quota from tail.
      if (cause.quota) {
        const { category: qCat, text: qText, at: qAt, status: qStatus } = cause.quota;
        const hasText = Boolean(qText && !TEXTLESS_ERRORS.has(qText));
        const detail = qCat
          ? `${opts.entry}: ${qCat}${hasText ? ` — ${qText!.slice(0, 200)}` : ""}`
          : `${opts.entry}: ${(qText ?? (qStatus !== undefined ? `HTTP ${qStatus}` : "")).slice(0, 200)}`;
        await toQuota(
          target,
          detail,
          hasText || qStatus !== undefined
            ? { text: hasText ? qText! : "", at: qAt, ...(qStatus !== undefined ? { status: qStatus } : {}) }
            : undefined,
        );
        return "decided";
      }
      // 4) Unavailable from signal text or tail texts (no wait before it).
      const unavailableText = [signalText, ...cause.unavailableTexts].find(
        (candidate) => isUnavailable(target, candidate, info.unavailablePatterns),
      );
      if (unavailableText !== undefined) {
        await toUnavailable(
          target,
          `${opts.entry}: ${unavailableText.slice(0, 200)}`,
        );
        return "decided";
      }
      return cause;
    };

    const firstRes = await evaluate(fresh, firstEvents);
    if (firstRes === "decided") return;

    let finalTarget = fresh;
    let finalCause = firstRes;
    // 5) One wait when tail errored with no non-retrying provider/error,
    // no turn.failed category, and row is not already failed.
    if (
      firstRes.waitForProviderError &&
      !opts.category &&
      fresh.status !== "failed"
    ) {
      await (deps.sleep ?? unrefSleep)(ERRORED_CAUSE_WAIT_MS);
      // 6) Re-read row and tail; abort if inactive, unreadable, or a newer turn started.
      const after = store.get(fresh.id);
      if (!after || !isActive(after.status)) return;
      const secondEvents = await readTailEvents(after);
      if (!secondEvents) return;
      if (hasNewerTurnStarted(firstEvents, secondEvents)) return;
      const secondRes = await evaluate(after, secondEvents);
      if (secondRes === "decided") return;
      finalTarget = after;
      finalCause = secondRes;
    }

    // 7) Fallback to failed.
    const failedText =
      opts.error ?? last?.text ?? finalCause.fallbackError?.text ?? opts.fallback;
    await toFailed(finalTarget, failedText);
  };

  const onThreadFailed = async (
    thread: WatchdogThreadDto,
    error: string | null,
  ) => {
    onCoordinatorFailed(thread.id, { error: error ?? undefined });
    const row = store.byThreadId(thread.id);
    // `failed` rows pass: a stronger signal in this event may upgrade the
    // outcome (§5.2/§5.3 precede `failed` whenever it is re-evaluated).
    if (!row || !(isActive(row.status) || row.status === "failed")) return;
    // §16.1: a queued BB auto-retry is not an outcome — checked first.
    if (await retryBlocksOutcome(row)) return;
    const streamRead = await processStream(row);
    const fresh = store.get(row.id);
    // A later, stronger signal may still upgrade a premature `failed` —
    // let `failed` rows reach the decision too (§5.2/§5.3 before `failed`).
    if (!fresh || !(isActive(fresh.status) || fresh.status === "failed")) {
      return;
    }
    // §5.2: the failed-vs-quota decision needs the turn's events read.
    if (!streamRead) return;
    await decideErroredThread(fresh, {
      entry: "thread.failed",
      error,
      fallback: "thread failed",
    });
  };

  const onTurnFailed = async (event: TurnFailedInfo) => {
    const status = typeof event.errorInfo?.httpStatusCode === "number"
      ? event.errorInfo.httpStatusCode
      : undefined;
    onCoordinatorFailed(event.threadId, {
      category: event.errorInfo?.category ?? undefined,
      ...(status !== undefined ? { status } : {}),
    });
    const row = store.byThreadId(event.threadId);
    if (!row) return;
    // §16.1: a queued BB auto-retry is not an outcome — checked first,
    // even before the typed quota category (§16.1's retry outranks it).
    if (
      (isActive(row.status) || row.status === "failed") &&
      (await retryBlocksOutcome(row))
    ) {
      return;
    }
    // §5.2 first signal: the typed category (and §64.8 HTTP 402 status) — it wins
    // even over a `failed` a premature thread.failed already committed (rev 13 ordering).
    const category = event.errorInfo?.category;
    if ((category && QUOTA_CATEGORIES.has(category)) || isEmptyBalance(undefined, status)) {
      await toQuota(
        row,
        `turn.failed: ${category ?? `HTTP ${status}`}`,
        status !== undefined ? { text: "", at: now(), status } : undefined,
      );
      return;
    }
    if (!(isActive(row.status) || row.status === "failed")) return;
    const streamRead = await processStream(row);
    const fresh = store.get(row.id);
    if (!fresh || !(isActive(fresh.status) || fresh.status === "failed")) {
      return;
    }
    // §5.2: the failed-vs-quota decision needs the turn's events read.
    if (!streamRead) return;
    await decideErroredThread(fresh, {
      entry: "turn.failed",
      category,
      fallback: `turn failed${category ? ` (${category})` : ""}`,
    });
  };

  const describeInteraction = (interaction: unknown): string => {
    const p = interaction as
      | {
          id?: string;
          payload?: {
            kind?: string;
            title?: string;
            subject?: { command?: string };
            question?: string;
          };
        }
      | undefined;
    const kind = p?.payload?.kind ?? "unknown";
    const subject =
      p?.payload?.title ??
      p?.payload?.subject?.command ??
      p?.payload?.question ??
      "";
    return `${kind}${subject ? ` — ${subject.slice(0, 200)}` : ""}`;
  };

  const onInteractionPending = async (
    thread: WatchdogThreadDto,
    interaction: unknown,
  ) => {
    const row = store.byThreadId(thread.id);
    if (!row || !isActive(row.status)) return;
    // §5.3: at most one approval notification per approvalRepeatMinutes.
    const p5 = await monitoringPolicyForRow(row);
    const approvalMs =
      (p5?.timing?.approvalRepeatMinutes ?? DEFAULT_APPROVAL_REPEAT_MINUTES) *
      60_000;
    if (
      row.last_approval_notified_at != null &&
      now() - row.last_approval_notified_at < approvalMs
    ) {
      return;
    }
    store.setApprovalNotified(row.id, now());
    const id =
      (interaction as { id?: string } | undefined)?.id ?? "<interactionId>";
    await notifyCoordinator(
      row,
      t("wd.approvalWait", {
        task: row.task_key,
        route: row.route,
        thread: row.thread_id ?? "—",
        interaction: describeInteraction(interaction),
        id,
      }),
    );
  };

  const onThreadGone = async (
    thread: WatchdogThreadDto,
    reason: "archived" | "deleted" | "not-found",
  ) => {
    const row = store.byThreadId(thread.id);
    if (!row) {
      // §5.6: a gone coordinator stops being watched at all.
      store.coordinatorWatchdogDelete(thread.id);
      return;
    }
    if (!isActive(row.status)) return;
    const text =
      reason === "archived"
        ? t("wd.threadArchived")
        : reason === "deleted"
          ? t("wd.threadDeleted")
          : t("wd.threadNotFound");
    await toCancelled(row, text);
  };

  /** §5.1 first-response window + §5.3 `maxRunSeconds` — the timer pass. */
  const checkTimers = async () => {
    const { policy: globalPolicy } = await deps.loadPolicy();
    const rowPolicyCache = new Map<string, Policy | null>();
    const policyForRow = async (row: DelegationRow): Promise<Policy | null> => {
      const pid = rowEffectiveProjectId(row);
      if (!deps.loadPolicyForProject || !pid) return globalPolicy;
      if (!rowPolicyCache.has(pid)) {
        rowPolicyCache.set(
          pid,
          await monitoringPolicyForProject(pid, globalPolicy),
        );
      }
      return rowPolicyCache.get(pid) ?? globalPolicy;
    };
    // §2 rule 4 (r23): a route's own `firstResponseSeconds` overrides the
    // global window — slow cold starts (agy takes 2–3 min) must not stall.
    // §17.2 (e2e 8): a `--preset` one-off route has no entry in
    // `policy.routes` — it borrows the window of ANY policy route on the
    // same provider, then `firstResponseSecondsByProvider`, then global.
    const firstMsOf = (row: DelegationRow, p: Policy | null) =>
      firstResponseWindowSeconds(p, {
        route: row.route,
        provider: row.provider,
        providerCascade: row.route.startsWith("preset:"),
      }) * 1000;
    // §16.5: `routes.*.startSeconds` (no turn began) and
    // `routes.*.idleSeconds` (response silence) — one message each,
    // never a stop.
    const startMsOf = (row: DelegationRow, p: Policy | null) =>
      (findRoute(p, row.route)?.startSeconds ?? DEFAULT_START_SECONDS) *
      1000;
    const idleMsOf = (row: DelegationRow, p: Policy | null) =>
      (findRoute(p, row.route)?.idleSeconds ?? DEFAULT_IDLE_SECONDS) *
      1000;
    const nowMs = now();
    for (const row of store.listActive()) {
      if (row.status !== "running") continue;
      const rowPolicy = await policyForRow(row);
      const firstMs = firstMsOf(row, rowPolicy);
      const maxRunMs =
        (rowPolicy?.maxRunSeconds ?? DEFAULT_MAX_RUN_SECONDS) * 1000;
      // §19.1 (r33): the helpers wait — while helpers are active the
      // executor's finished turn is not silence; once they finish the
      // executor gets the first-response window to resume, then the
      // normal outcome calculation continues (evaluateIdle).
      const helpersPending = store.findSetupError(row, "helpers-pending");
      if (helpersPending) {
        if (store.activeHelpersByDelegation(row.id).length > 0) {
          // Helpers still work — or came back after a zero moment:
          // keep (or reset) the plain "waiting" mark, no window yet.
          if (helpersPending.message !== "waiting") {
            store.removeSetupErrors(row.id, "helpers-pending");
            store.addSetupError(row.id, "helpers-pending", "waiting");
          }
          continue;
        }
        if (helpersPending.message === "waiting") {
          // The helpers just reached zero — the post-helper window
          // starts NOW.
          store.removeSetupErrors(row.id, "helpers-pending");
          store.addSetupError(row.id, "helpers-pending", String(nowMs));
          continue;
        }
        const markedAt = Number(helpersPending.message) || nowMs;
        const resumed =
          row.turn_started_at != null && row.turn_started_at > markedAt;
        if (resumed || nowMs - markedAt <= firstMs) {
          if (resumed) store.removeSetupErrors(row.id, "helpers-pending");
          continue;
        }
        store.removeSetupErrors(row.id, "helpers-pending");
        const streamRead = await processStream(row);
        const fresh = store.get(row.id);
        const thread = await getThread(row.thread_id);
        if (fresh && fresh.status === "running" && thread) {
          await evaluateIdle(fresh, thread, streamRead);
        }
        continue;
      }
      // §7.3 п.2 (PLUG-487): skip firstResponseSeconds -> toStalled while a
      // remote delegation has a confirmed fresh monotonic lease (long LLM
      // thinking) OR is inside the 60 s `remote-lease-quarantine` window.
      const skipFirstResponseForRemoteLease =
        isRemoteDelegationRow(row) &&
        (hasFreshRemoteLease(row.id) ||
          hasSetupError(row, "remote-lease-quarantine"));
      if (
        !skipFirstResponseForRemoteLease &&
        row.turn_started_at != null &&
        row.first_response_at == null &&
        nowMs - row.turn_started_at > firstMs
      ) {
        // §5.1 rev 13: drain the event log first — a response already
        // recorded after `last_seq` cancels the stalled decision.
        // rev 18: an unreadable journal is not silence — no stalled
        // decision (the resume window below included); the next
        // check retries.
        if (!(await processStream(row))) continue;
        const fresh = store.get(row.id);
        if (
          !fresh ||
          fresh.status !== "running" ||
          fresh.turn_started_at == null ||
          fresh.first_response_at != null ||
          nowMs - fresh.turn_started_at <= firstMs
        ) {
          continue;
        }
        // Re-read the thread: a finished turn may already have idled it.
        const thread = await getThread(row.thread_id);
        // §5.3 rev 15/23: a pending resume shares the window — an idle
        // executor with an empty queue never began the new turn. An
        // errored resume lands `failed`, an interrupted one `stalled`.
        const resumeAwait = store.findSetupError(fresh, "resume-await");
        if (resumeAwait) {
          if (!thread || thread.status !== "active") {
            const queue = await deps.threads.queuedMessages
              .list({ threadId: row.thread_id! })
              .catch(() => null);
            if (queue && queue.length === 0) {
              if (resumeAwait.message.startsWith("errored:")) {
                await toFailed(fresh, t("wd.resumeNoTurn"));
              } else {
                await toStalled(fresh, t("wd.resumeNoTurn"));
              }
            }
          }
          continue;
        }
        if (thread && thread.status === "active") {
          await toStalled(
            fresh,
            t("wd.noFirstResponse", { s: Math.round(firstMs / 1000) }),
          );
          continue;
        }
      }
      if (row.timeout_notified_at == null && nowMs - row.created_at > maxRunMs) {
        store.setTimeoutNotified(row.id, nowMs);
        // §5.3: one message, never a stop.
        await notifyCoordinator(
          row,
          t("wd.maxRunNotice", {
            id: row.id,
            s: Math.round(maxRunMs / 1000),
            task: row.task_key,
            route: row.route,
            thread: row.thread_id ?? "—",
          }),
        );
      }
      // §16.5 `startSeconds`: the executor never started a turn — one
      // message (the dispatch itself may have quietly not fired).
      const startMs = startMsOf(row, rowPolicy);
      if (
        row.turn_started_at == null &&
        !hasSetupError(row, "start-notified") &&
        nowMs - row.created_at > startMs
      ) {
        store.addSetupError(row.id, "start-notified", "1");
        await notifyCoordinator(
          row,
          t("wd.startNotice", {
            id: row.id,
            s: Math.round(startMs / 1000),
            task: row.task_key,
            route: row.route,
            thread: row.thread_id ?? "—",
          }),
        );
      }
      // §16.5 `idleSeconds`: response silence — one message. PLUG-184:
      // silence is measured from the LATER of the last response and the
      // current turn's start — a new turn after a long auto-retry wait
      // or resume must not fire the notice instantly. And a thread with
      // a queued BB auto-retry is sleeping on BB, not silent.
      const idleMs = idleMsOf(row, rowPolicy);
      const lastResp = Math.max(
        row.last_response_at ?? row.first_response_at ?? 0,
        row.turn_started_at ?? 0,
      );
      if (
        lastResp > 0 &&
        !(isRemoteDelegationRow(row) && hasFreshRemoteLease(row.id)) &&
        !hasSetupError(row, "idle-notified") &&
        !hasSetupError(row, "provider-retry-pending") &&
        nowMs - lastResp > idleMs
      ) {
        store.addSetupError(row.id, "idle-notified", "1");
        await notifyCoordinator(
          row,
          t("wd.idleNotice", {
            id: row.id,
            s: Math.round(idleMs / 1000),
            task: row.task_key,
            route: row.route,
            thread: row.thread_id ?? "—",
          }),
        );
      }
    }
    // §5.6 (r33.11): the coordinator pass rides the same 5 s beat.
    await coordinatorPass(nowMs);
  };

  // ── Coordinator watchdog (§5.6, r33.11) ────────────────────────────

  /** Quiet spacing before nudge #k measured from the current idle
   * epoch's start: N, +2N, +4N — and +4N again before the escalation. */
  /** §5.6 п.2–3: cumulative targets measured from `idle_since` —
   * nudges #1/#2/#3 at N/3N/7N of quiet idle, the owner escalation at
   * 11N; if `coordinatorMaxNudges` is raised, later nudges keep the
   * +4N step. */
  const coordinatorIntervalMs = (k: number, baseMs: number) =>
    baseMs * (2 ** Math.min(k, 3) - 1 + Math.max(0, k - 3) * 4);

  const coordSeqKey = (id: string) => `coordwd:jseq:${id}`;
  let lastCoordDiscovery = 0;

  const isCoordinatorThread = (threadId: string) =>
    store.threadRole(threadId)?.role === "orchestrator";

  /** §5.6 п.1 (r34.1): criteria 1–5 — a `client/turn/requested` counts
   * as the OWNER's turn only when it is unlabeled, has no sender
   * thread, is not a `tell`, and its text has no system prefix
   * (`COORD_SYS_PREFIXES`: watchdog nudges, `[bb system]`, thread
   * tells, automation pings, tracker comment fan-outs). */
  const isOwnerTurnEvent = (e: WatchdogThreadEvent): boolean => {
    const d = e.data as
      | {
          systemMessageKind?: unknown;
          senderThreadId?: unknown;
          source?: unknown;
        }
      | null
      | undefined;
    const kind = d?.systemMessageKind;
    if (kind !== undefined && kind !== null && kind !== "unlabeled") {
      return false;
    }
    if (d?.senderThreadId != null || d?.source === "tell") return false;
    const text = requestText(e);
    if (COORD_SYS_PREFIXES.some((p) => text.startsWith(p))) return false;
    return true;
  };

  /**
   * §5.6 (r34.1): the coordinator's LAST owner turn — the journal is
   * scanned BACKWARDS (≤ EVENT_MAX_PAGES pages of turn requests) to
   * restore `last_activity_at` for rows created with 0 (lazy rows,
   * the r34.1 migration reset).
   */
  const coordinatorFindLastUserTurn = async (
    threadId: string,
  ): Promise<WatchdogThreadEvent | null> => {
    let before: number | null = null;
    for (let page = 0; page < EVENT_MAX_PAGES; page++) {
      const chunk = await deps.threads.events.list({
        threadId,
        ...(before != null ? { beforeSeq: String(before) } : {}),
        order: "desc",
        limit: "50",
        types: ["client/turn/requested"],
      });
      if (!chunk.length) break;
      for (const e of chunk) {
        if (isOwnerTurnEvent(e)) return e;
      }
      before = Math.min(...chunk.map((e) => e.seq)) - 1;
      if (chunk.length < 50) break;
    }
    return null;
  };

  /**
   * §5.6 (r34.1): ONE forward journal pass from the `coordwd:jseq`
   * cursor serves both goals — (a) `last_activity_at` tracks the
   * newest owner turn, (b) an owner turn newer than the last nudge
   * resets the nudge schedule and closes the idle epoch. System
   * prefixed lines, thread tells and automation pings never count;
   * the cursor advances once per pass. Returns the newest owner-turn
   * timestamp found (0 — none).
   */
  const coordinatorScanJournal = async (
    threadId: string,
    lastNudgeAt: number | null,
  ): Promise<number> => {
    const key = coordSeqKey(threadId);
    let after = Number(store.metaGet(key) ?? 0) || 0;
    let latest = 0;
    try {
      for (let page = 0; page < EVENT_MAX_PAGES; page++) {
        const chunk = await deps.threads.events.list({
          threadId,
          afterSeq: String(after),
          order: "asc",
          limit: "50",
          types: ["client/turn/requested"],
        });
        if (!chunk.length) break;
        for (const e of chunk) {
          if (isOwnerTurnEvent(e)) latest = Math.max(latest, e.createdAt);
        }
        // §53.4 п.5: the owner's turn answers the «waiting for a human»
        // marks — before the cursor passes it, with or without a state row.
        if (latest > 0) store.clearCoordinatorWaitsBefore(threadId, latest);
        after = Math.max(...chunk.map((e) => e.seq));
        store.metaSet(key, String(after));
        if (chunk.length < 50) break;
      }
    } catch (e) {
      log.warn?.(
        `orchestrator: coordinator journal ${threadId}: ${message(e)}`,
      );
    }
    if (latest > 0) {
      const w = store.coordinatorWatchdogGet(threadId);
      if (w) {
        const patch: { last_activity_at: number } = {
          last_activity_at: Math.max(w.last_activity_at, latest),
        };
        store.coordinatorWatchdogPatch(threadId, patch);
        if (lastNudgeAt != null && latest > lastNudgeAt) {
          // §5.6 п.4б: a real owner message newer than the last nudge
          // resets the schedule and closes the open epoch.
          store.coordinatorWatchdogReset(threadId);
        }
      }
    }
    return latest;
  };

  /**
   * §5.6 (r34.1): the one-time setup of a state row with
   * `last_activity_at = 0` — the owner's last turn (or the thread's
   * creation time) becomes the last activity, and the forward-scan cursor
   * starts at that turn or at the journal tip, so history is not replayed.
   */
  const initCoordinatorCursor = async (
    threadId: string,
    fallbackActivityAt: number,
  ): Promise<void> => {
    const turn = await coordinatorFindLastUserTurn(threadId);
    // §53.4 п.5: the cursor lands ON this turn — a forward read will never
    // return it, so the marks are checked against it here.
    if (turn) store.clearCoordinatorWaitsBefore(threadId, turn.createdAt);
    store.coordinatorWatchdogPatch(threadId, {
      last_activity_at: turn?.createdAt ?? fallbackActivityAt,
    });
    const cursor = turn
      ? turn.seq
      : Number(
          (
            await deps.threads.events
              .list({
                threadId,
                order: "desc",
                limit: "1",
                types: ["client/turn/requested"],
              })
              .catch(() => [])
          )[0]?.seq ?? 0,
        );
    store.metaSet(coordSeqKey(threadId), String(cursor));
  };
  /** §53.4 п.5: the last journal read made for a mark, per coordinator. */
  const lastWaitScanAt = new Map<string, number>();

  // ── §5.6 (r34.1): upstream/tracker reconcile (60 s, off-queue) ─────

  /**
   * Tracker statuses of pending tasks — `done`/`canceled` tasks drop
   * out of the watchdog's pending set for TRACKER_CACHE_TTL_MS.
   * Stale-on-error: a failed tracker read keeps the previous answer
   * (TTL refreshed), so a tracker outage never re-arms nudges.
   */
  const trackerTaskStatusCache = new Map<
    string,
    { status: string | null; error?: boolean; at: number }
  >();
  /** §5.6 (r34.1): nudges wait for the FIRST reconcileUpstreamPass
   * attempt (error or success) — a cold start must not fire reminders
   * for tasks the tracker already closed. */
  let trackerCacheWarmedUp = false;

  const trackerTaskClosed = (taskKey: string): boolean => {
    const hit = trackerTaskStatusCache.get(taskKey);
    if (!hit || now() - hit.at >= TRACKER_CACHE_TTL_MS) return false;
    return hit.status === "done" || hit.status === "canceled";
  };

  /** §53.3 п.2 (PLUG-631): the CONFIRMED tracker state of a task, from the
   * cache only. `parked` — the coordinator put the task off (`todo`,
   * `backlog`) or it does not exist; `unknown` — nothing fresh was read. */
  const trackerTaskState = (
    taskKey: string,
  ): "open" | "closed" | "parked" | "unknown" => {
    const hit = trackerTaskStatusCache.get(taskKey);
    if (!hit || now() - hit.at >= TRACKER_CACHE_TTL_MS) return "unknown";
    if (hit.status === null && hit.error) return "unknown";
    if (hit.status === "in_progress" || hit.status === "in_review") return "open";
    if (hit.status === "done" || hit.status === "canceled") return "closed";
    return "parked";
  };

  const trackerStatusClient = deps.trackerStatusClient ??
    createTrackerStatusClient({ plugins: () => null, cli: deps.bbCli, log });

  /**
   * §47.3 п.2 (PLUG-558): tracker statuses of quiet orphan keys in one batch
   * over `lookupMany` (its limits: 64 keys per pass, 4 parallel reads).
   * A fresh cache entry (10 min) is answered without a read; read results
   * land in the same cache (stale-on-error as `reconcileUpstreamPass`).
   * `done`/`canceled` → closed; another status, `missing`, `invalid-key` →
   * open; `error`, `deferred`, an unread key → unknown.
   */
  const trackerTaskStatuses = async (
    keys: readonly string[],
  ): Promise<Map<string, "closed" | "open" | "unknown">> => {
    const out = new Map<string, "closed" | "open" | "unknown">();
    const isTerminal = (status: string | null | undefined) =>
      status === "done" || status === "canceled";
    const fromCache = (key: string): "closed" | "open" | "unknown" | null => {
      const hit = trackerTaskStatusCache.get(key);
      if (!hit || now() - hit.at >= TRACKER_CACHE_TTL_MS) return null;
      if (isTerminal(hit.status)) return "closed";
      return hit.error ? "unknown" : "open";
    };
    const toRead: string[] = [];
    for (const key of new Set(keys)) {
      const cached = fromCache(key);
      if (cached) out.set(key, cached);
      else toRead.push(key);
    }
    if (!toRead.length) return out;
    let outcomes: Map<string, TrackerLookup>;
    try {
      outcomes = await trackerStatusClient.lookupMany(toRead, "watchdog");
    } catch (e) {
      log.warn?.(`orchestrator: tracker check: ${message(e)}`);
      outcomes = new Map(toRead.map((key) => [key, { kind: "error", reason: "rpc" }]));
    }
    for (const key of toRead) {
      const outcome = outcomes.get(key);
      if (!outcome) {
        out.set(key, "unknown");
        continue;
      }
      if (outcome.kind === "found") {
        trackerTaskStatusCache.set(key, { status: outcome.status, error: false, at: now() });
        out.set(key, isTerminal(outcome.status) ? "closed" : "open");
        continue;
      }
      if (outcome.kind === "missing" || outcome.kind === "invalid-key") {
        trackerTaskStatusCache.set(key, { status: null, error: false, at: now() });
        out.set(key, "open");
        continue;
      }
      const cached = trackerTaskStatusCache.get(key);
      const terminal = isTerminal(cached?.status);
      if (outcome.kind === "error" || terminal) {
        trackerTaskStatusCache.set(key, {
          status: terminal ? cached!.status : null,
          error: true,
          at: now(),
        });
      }
      out.set(key, terminal ? "closed" : "unknown");
    }
    return out;
  };

  /**
   * §5.6 (r34.1): one repository's upstream check — fetch the target
   * once, then for every pending `done` row decide `merged-upstream`
   * by ancestor or merge-tree equivalence (squash). Everything runs
   * under a shared 15 s budget; any failure just defers the row to
   * the next pass.
   */
  const reconcileRepoUpstream = async (
    rows: DelegationRow[],
    projectId: string | null,
  ): Promise<{ fetchFailed: boolean; marked: number }> => {
    if (!deps.upstream || !projectId || !rows.length) {
      return { fetchFailed: false, marked: 0 };
    }
    const u = deps.upstream;
    try {
      const projects = await u.projects();
      const localHost = String((await u.localHostId()) ?? "");
      const repo = projectRepoPath(projects, projectId, localHost, localHost);
      if (!repo) return { fetchFailed: false, marked: 0 };
      const cfg = u.releaseConfig();
      if (!cfg.config) return { fetchFailed: false, marked: 0 };
      let target = "main";
      try {
        const pid = await settingsProjectId(
          {
            cmd: {
              run: (name: string, args: string[], opts?: { timeoutMs?: number }) =>
                name === "git" && args[0] === "-C"
                  ? u.git(args[1]!, args.slice(2), {
                      timeoutMs: opts?.timeoutMs,
                    }).then((r) => ({
                      exitCode: r.exitCode,
                      stdout: r.stdout,
                      stderr: r.stderr,
                      signal: null,
                    }))
                  : Promise.reject(new Error(`unexpected command ${name}`)),
            } as never,
            bbCli: deps.bbCli,
            localHostId: u.localHostId,
            t: deps.t ?? T_RU,
          },
          repo,
          projectId,
          cfg.config,
        );
        target =
          resolveProject(cfg.config, pid)?.target?.branch ?? "main";
      } catch {
        // settings project unresolved / ambiguous — the whole project
        // is skipped this pass (spec: «проект пропускается»).
        return { fetchFailed: false, marked: 0 };
      }
      const git = budgetGit(u.git);
      let fetchRes;
      try {
        fetchRes = await fetchTargetBranch(git, repo, target, {
          timeoutMs: 15_000,
        });
      } catch (e) {
        log.warn?.(
          `orchestrator: fetch target branch ${target} in ${repo}: ${message(e)}`,
        );
        return { fetchFailed: true, marked: 0 };
      }
      if (fetchRes.exitCode !== 0) {
        return { fetchFailed: true, marked: 0 };
      }
      let marked = 0;
      for (const row of rows) {
        try {
          if (row.status !== "done" || !row.result_sha) continue;
          if (!(await shaObjectExists(git, repo, row.result_sha))) {
            continue;
          }
          const c = await upstreamContains(
            git,
            repo,
            target,
            row.result_sha,
          );
          if (!c.merged) continue;
          store.markMergedUpstream(
            row.id,
            row.result_sha,
            `origin/${target}`,
            upstreamMergedSha(undefined, row.result_sha, c),
          );
          marked++;
        } catch (e) {
          log.warn?.(
            `orchestrator: upstream check ${row.task_key}: ${message(e)}`,
          );
        }
      }
      return { fetchFailed: false, marked };
    } catch (e) {
      log.warn?.(
        `orchestrator: upstream pass ${projectId}: ${message(e)}`,
      );
      return { fetchFailed: true, marked: 0 };
    }
  };

  let upstreamRunning = false;
  /**
   * §5.6 (r34.1): the 60 s fact check — OFF the `enqueue` queue,
   * single-flight. For every pending delegation of every coordinator
   * (criteria (a)+(b), `finished_at >= installed_at`): the tracker's
   * task status is refreshed into `trackerTaskStatusCache`, and `done`
   * rows with commits get the `merged-upstream` mark when their
   * `result_sha` is already on `origin/<targetBranch>` (ancestor or
   * squash-equal). The 5 s tick never does network/git itself.
   */
  const reconcileUpstreamPass = async (): Promise<{
    trackerChecked: number;
    upstreamMarked: number;
  }> => {
    if (upstreamRunning) return { trackerChecked: 0, upstreamMarked: 0 };
    upstreamRunning = true;
    let trackerChecked = 0;
    let upstreamMarked = 0;
    try {
      // §2 r11.16 / §7: очистка пакетов аудита через 24ч после terminal_at
      const nowMs = now();
      store.backfillTerminalReleasesTerminalAt(nowMs);
      const staleReleases = store.staleAuditPacketReleases(
        nowMs - AUDIT_PACKET_RETENTION_MS,
      );
      const unlinkFn = deps.fs?.unlink ?? unlink;
      for (const rel of staleReleases) {
        if (!rel.audit_packet_path) continue;
        try {
          await unlinkFn(rel.audit_packet_path);
          store.clearReleaseAuditPacketPath(rel.id);
        } catch (e: unknown) {
          const code =
            e && typeof e === "object" && "code" in e
              ? (e as { code?: unknown }).code
              : undefined;
          if (code === "ENOENT") {
            store.clearReleaseAuditPacketPath(rel.id);
          } else {
            log.warn?.(
              `orchestrator: failed to clean audit packet ${rel.audit_packet_path} for release ${rel.id}: ${message(e)}`,
            );
          }
        }
      }

      const installedAt =
        Number(store.metaGet(META_INSTALLED_AT) ?? 0) || 0;
      const byProject = new Map<string | null, DelegationRow[]>();
      const seen = new Set<number>();
      const seenTaskKeys = new Set<string>();
      const rows: DelegationRow[] = [];
      const taskKeys: string[] = [];
      const isTerminal = (status: string | null | undefined) =>
        status === "done" || status === "canceled";
      const addTaskKey = (taskKey: string) => {
        if (seenTaskKeys.has(taskKey)) return;
        seenTaskKeys.add(taskKey);
        const cached = trackerTaskStatusCache.get(taskKey);
        if (cached && now() - cached.at < TRACKER_CACHE_TTL_MS &&
            (isTerminal(cached.status) || cached.error)) return;
        taskKeys.push(taskKey);
      };
      const coordinatorIds = store.orchestratorThreadIds();
      for (const threadId of coordinatorIds) {
        for (const row of store.coordinatorPendingDelegations(threadId, installedAt)) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          rows.push(row);
          addTaskKey(row.task_key);
        }
      }
      trackerChecked = rows.length;
      // §53.3 п.3 (PLUG-631): finished steps come after ALL unmerged code —
      // the client's per-pass key limit serves the code first. They have no
      // commits, so git never sees them.
      for (const threadId of coordinatorIds) {
        for (const step of store.coordinatorOpenSteps(threadId, { installedAt, now: nowMs })) {
          trackerChecked++;
          addTaskKey(step.task_key);
        }
      }

      if (taskKeys.length) {
        let outcomes: Map<string, TrackerLookup>;
        try {
          outcomes = await trackerStatusClient.lookupMany(taskKeys, "watchdog");
        } catch (e) {
          log.warn?.(`orchestrator: tracker check: ${message(e)}`);
          outcomes = new Map(taskKeys.map((key) => [key, { kind: "error", reason: "rpc" }]));
        }
        for (const [key, outcome] of outcomes) {
          const cached = trackerTaskStatusCache.get(key);
          const terminal = isTerminal(cached?.status);
          if (outcome.kind === "deferred" && !terminal) continue;
          const failed = outcome.kind === "error" || outcome.kind === "deferred";
          trackerTaskStatusCache.set(key, {
            status: outcome.kind === "found" ? outcome.status : failed && terminal ? cached!.status : null,
            error: failed,
            at: now(),
          });
        }
      }

      for (const row of rows) {
        if (trackerTaskClosed(row.task_key)) continue;
        if (row.status === "done" && row.result_sha && (row.result_commits ?? 0) > 0) {
          const list = byProject.get(row.project_id) ?? [];
          list.push(row);
          byProject.set(row.project_id, list);
        }
      }
      for (const [projectId, rows] of byProject) {
        const r = await reconcileRepoUpstream(rows, projectId);
        upstreamMarked += r.marked;
      }
    } catch (e) {
      log.warn?.(`orchestrator: upstream pass: ${message(e)}`);
    } finally {
      upstreamRunning = false;
      // Warm-up completes on the FIRST attempt — even a failed one —
      // so nudges never wait on a dead tracker (stale-on-error).
      trackerCacheWarmedUp = true;
    }
    return { trackerChecked, upstreamMarked };
  };

  /**
   * §5.6 п.9 (r34.1): the one-time historical sweep at plugin start —
   * `done` rows with commits get `merged-upstream` marks WITHOUT the
   * `finished_at` epoch filter so `bb orchestrator status` stops
   * showing old tasks as unmerged. Runs once per install: the
   * `coordinator_history_reconciled_at` mark is written only after a
   * pass where no repository's `git fetch` failed.
   */
  const reconcileHistoryOnce = async (): Promise<void> => {
    if (store.metaGet(META_HISTORY_RECONCILED)) return;
    if (!deps.upstream) {
      store.metaSet(META_HISTORY_RECONCILED, String(now()));
      return;
    }
    const byProject = new Map<string | null, DelegationRow[]>();
    for (const row of store.doneDelegationsForReconcile()) {
      const list = byProject.get(row.project_id) ?? [];
      list.push(row);
      byProject.set(row.project_id, list);
    }
    let fetchFailed = false;
    for (const [projectId, rows] of byProject) {
      const r = await reconcileRepoUpstream(rows, projectId);
      fetchFailed = fetchFailed || r.fetchFailed;
    }
    if (!fetchFailed) {
      store.metaSet(META_HISTORY_RECONCILED, String(now()));
    }
  };

  /**
   * §5.6 (r33.11 + r34.1): the coordinator pass — runs inside
   * `checkTimers`, reads only SQLite + memory (network/git live in the
   * 60 s `reconcileUpstreamPass`). Per orchestrator thread: archived/
   * deleted threads are ignored; pending own delegations finished
   * after `coordinator_watchdog_installed_at` (minus tracker-closed
   * tasks), finished no-code steps of tasks the tracker confirms open
   * (§53.3) or graph intervention states, all minus the tasks marked
   * «waiting for a human» (§53.4) → journal maintenance
   * (`last_activity_at` back-scan + forward scan) → a thread quiet
   * longer than `coordinatorMaxThreadAgeHours` is never woken →
   * nudges at cumulative N/3N/7N of quiet idle, escalation to the
   * parent thread (or a push for a root chat) at 11N. Until the
   * tracker cache has warmed up, no nudges leave at all.
   */
  const coordinatorPass = async (nowMs: number) => {
    const { policy: globalPolicy } = await deps.loadPolicy();
    const tm = globalPolicy?.timing;
    // §5.6 (r34.1): the watchdog never acts on history — the epoch
    // `coordinator_watchdog_installed_at` is (re)stamped whenever the
    // setting flips off→on, on a live tick (no restart needed).
    const globalEnabled = tm?.coordinatorWatchdogEnabled !== false;
    const anyEnabled =
      globalEnabled || (deps.hasAnyCoordinatorWatchdogEnabled?.() === true);
    const enabledLast = store.metaGet(META_ENABLED_LAST);
    if (!anyEnabled) {
      if (enabledLast !== "false") {
        store.metaSet(META_ENABLED_LAST, "false");
      }
      return;
    }
    if (enabledLast !== "true") {
      store.metaSet(META_INSTALLED_AT, String(nowMs));
      store.metaSet(META_ENABLED_LAST, "true");
    }
    const installedAt =
      Number(store.metaGet(META_INSTALLED_AT) ?? 0) || 0;
    const coordPolicyCache = new Map<string, Policy | null>();
    const timingForCoordinator = async (projectId: string | null | undefined) => {
      if (!deps.loadPolicyForProject || !projectId) return tm;
      if (!coordPolicyCache.has(projectId)) {
        coordPolicyCache.set(
          projectId,
          await monitoringPolicyForProject(projectId, globalPolicy),
        );
      }
      return (coordPolicyCache.get(projectId) ?? globalPolicy)?.timing;
    };
    const isStrictForTask = (taskKey: string): boolean =>
      isGraphDrivenTask(store, deps.workGraphMode, taskKey);
    const fullDiscovery = nowMs - lastCoordDiscovery >= COORD_DISCOVERY_MS;
    if (fullDiscovery) lastCoordDiscovery = nowMs;
    let backScans = 0;

    for (const threadId of store.orchestratorThreadIds()) {
      if (store.isRoleDetached(threadId) || store.isFailoverHandingOff(threadId) ||
          deliveriesHeld(threadId)) continue;
      try {
        let w = store.coordinatorWatchdogGet(threadId);
        // Cheap filter first: pending deals minus tracker-closed tasks;
        // F-02: ONLY in `strict` mode does run-queue drive queued tasks — in
        // `shadow` mode run-queue adopts tasks as `running` passively without
        // advancing them, so coordinatorWatchdog MUST keep watching pending delegations.
        const rawQueuedKeys = store.taskQueueKeys(threadId);
        const strictQueuedKeys = new Set<string>();
        for (const k of rawQueuedKeys) {
          if (isStrictForTask(k)) strictQueuedKeys.add(k);
        }
        const pending = store
          .coordinatorPendingTasks(threadId, installedAt)
          .filter(
            (p) =>
              !strictQueuedKeys.has(p.task_key) &&
              !trackerTaskClosed(p.task_key),
          );
        // §53.4 п.1 (PLUG-631): a «waiting for a human» mark silences the
        // whole task — its unmerged code and its finished step alike.
        const waitKeys = store.coordinatorWaitKeys(threadId, installedAt);
        const taskList = pending
          .map((p) => p.task_key)
          .filter((key) => !waitKeys.has(key));
        // §53.3 п.4: a finished step counts while the tracker CONFIRMS the
        // task open. An unknown status neither nudges nor resets.
        let unknownSteps = false;
        for (const step of store.coordinatorOpenSteps(threadId, { installedAt, now: nowMs })) {
          const key = step.task_key;
          if (strictQueuedKeys.has(key) || waitKeys.has(key)) continue;
          const state = trackerTaskState(key);
          if (state === "unknown") unknownSteps = true;
          else if (state === "open" && !taskList.includes(key)) taskList.push(key);
        }
        for (const key of store.taskQueueWatchKeys(threadId)) {
          if (
            isStrictForTask(key) &&
            !trackerTaskClosed(key) &&
            !taskList.includes(key)
          ) {
            taskList.push(key);
          }
        }
        // §5.6 п.1: working executors make sleeping the contract — the
        // idle anchor restarts at the last executor's completion.
        if (store.hasActiveForCoordinator(threadId)) {
          if (w?.idle_since != null) {
            store.coordinatorWatchdogPatch(threadId, { idle_since: null });
          }
          continue;
        }
        if (!w && !taskList.length && !waitKeys.size && !fullDiscovery) continue;
        const thread = await getThread(threadId);
        if (!thread || thread.deletedAt != null) {
          // §5.6 (r34.1): deleted and gone threads leave no watch row.
          store.coordinatorWatchdogDelete(threadId);
          continue;
        }
        // §5.6 (r34.1): archived threads are ignored unconditionally.
        if (thread.archivedAt != null) continue;
        const threadTm = await timingForCoordinator(
          thread.projectId ??
            (taskList.length ? store.getTask(taskList[0]!)?.project_id : null),
        );
        if (threadTm?.coordinatorWatchdogEnabled === false) continue;
        const baseMs =
          (threadTm?.coordinatorIdleMinutes ?? DEFAULT_COORDINATOR_IDLE_MINUTES) *
          60_000;
        const maxNudges =
          threadTm?.coordinatorMaxNudges ?? DEFAULT_COORDINATOR_MAX_NUDGES;
        const maxAgeMs =
          (threadTm?.coordinatorMaxThreadAgeHours ??
            DEFAULT_COORDINATOR_MAX_THREAD_AGE_HOURS) * 3_600_000;
        if (thread.status === "active") {
          // An active turn ends the quiet epoch — but a nudge-woken
          // turn must not move the anchor: the cumulative N/3N/7N/11N
          // targets measure the whole quiet spell (§5.6 п.4).
          if (
            w?.idle_since != null &&
            w.nudge_count === 0 &&
            !store.keepAlivePingInFlight(threadId)
          ) {
            store.coordinatorWatchdogPatch(threadId, { idle_since: null });
          }
          continue;
        }
        // §53.4 п.5 (PLUG-631): the owner's answer lifts the marks, so an
        // idle coordinator with a mark has its journal read even when
        // nothing else is waiting; a lifted task is back on the next tick.
        if (waitKeys.size) {
          w ??= store.coordinatorWatchdogEnsure(threadId);
          if (w.last_activity_at === 0) {
            if (backScans >= COORD_BACKSCAN_PER_TICK) continue;
            backScans++;
            await initCoordinatorCursor(threadId, thread.createdAt ?? nowMs);
          }
          if (nowMs - (lastWaitScanAt.get(threadId) ?? 0) >= COORD_WAIT_SCAN_MS) {
            lastWaitScanAt.set(threadId, nowMs);
            await coordinatorScanJournal(threadId, w.last_nudge_at);
          }
          w = store.coordinatorWatchdogGet(threadId)!;
        }
        if (!taskList.length) {
          // §5.6 п.4в: every deal is settled — the schedule resets and
          // the anchor clears (work appearing later re-anchors it).
          // §53.3 п.4: a tracker outage is not a settled deal.
          if (
            w &&
            !unknownSteps &&
            (w.idle_since != null ||
              w.nudge_count > 0 ||
              w.escalated_at != null)
          ) {
            store.coordinatorWatchdogReset(threadId);
          }
          continue;
        }
        if (!w) w = store.coordinatorWatchdogEnsure(threadId);
        // §5.6 (r34.1): journal maintenance runs only after the cheap
        // filters (role, live thread, idle, pending work, no running
        // executors) — then before the inactivity gate.
        if (w.last_activity_at === 0) {
          if (backScans >= COORD_BACKSCAN_PER_TICK) continue;
          backScans++;
          await initCoordinatorCursor(threadId, thread.createdAt ?? nowMs);
          w = store.coordinatorWatchdogGet(threadId)!;
        }
        const anchor = w.idle_since ?? nowMs;
        const nextIdx = w.nudge_count + 1;
        const targetMs =
          nextIdx <= maxNudges
            ? coordinatorIntervalMs(nextIdx, baseMs)
            : coordinatorIntervalMs(maxNudges, baseMs) + 4 * baseMs;
        // §5.6 п.1 (r34.1): journal forward-scan runs before the inactivity
        // and escalation gates:
        // - if nudged/escalated, to catch the owner's answer and reset (§5.6 п.3, п.4б);
        // - if older than maxAge, to allow a fresh owner turn to un-gate (§5.6 п.1);
        // - if due for a nudge/escalation, to ensure the quiet spell is genuine.
        if (
          w.nudge_count > 0 ||
          w.escalated_at != null ||
          (w.last_activity_at !== 0 && nowMs - w.last_activity_at > maxAgeMs) ||
          nowMs - anchor >= targetMs
        ) {
          await coordinatorScanJournal(threadId, w.last_nudge_at);
          w = store.coordinatorWatchdogGet(threadId)!;
        }

        // §5.6 (r34.1): the inactivity gate — a thread with no owner
        // turn or productive action longer than the limit is a dead
        // thread: no nudges, no escalation, ever.
        if (
          w.last_activity_at !== 0 &&
          nowMs - w.last_activity_at > maxAgeMs
        ) {
          continue;
        }
        // §5.6 (r34.1): nudges wait for the tracker cache warm-up —
        // otherwise stale closed tasks would fire false reminders.
        if (!trackerCacheWarmedUp) continue;
        if (w.idle_since == null) {
          store.coordinatorWatchdogPatch(threadId, { idle_since: nowMs });
          continue;
        }
        // §5.6 п.3: escalated — silent until a productive action or a
        // user message (both reset the schedule above/in the tools).
        if (w.escalated_at != null) continue;
        if (nowMs - w.idle_since < targetMs) {
          continue;
        }
        const idleMinutes = Math.max(
          1,
          Math.round((nowMs - w.idle_since) / 60_000),
        );
        const tasksText =
          taskList.slice(0, 10).join(", ") +
          (taskList.length > 10 ? ` +${taskList.length - 10}` : "");
        if (store.isRoleDetached(threadId) || store.isFailoverHandingOff(threadId) ||
            deliveriesHeld(threadId)) continue;
        if (nextIdx <= maxNudges) {
          await deps.threads.send({
            threadId,
            mode: "queue-if-active",
            input: [
              {
                type: "text",
                text:
                  `[orchestrator] ` +
                  t("watchdog.coordinatorNudge", {
                    nudge: nextIdx,
                    max: maxNudges,
                    idleMinutes,
                    taskList: tasksText,
                  }),
                mentions: [],
              },
            ],
          });
          store.coordinatorWatchdogPatch(threadId, {
            nudge_count: nextIdx,
            last_nudge_at: nowMs,
          });
          continue;
        }
        // §5.6 п.3: owner escalation — the parent thread when there is
        // one, a push notification for a root chat.
        const text = t("watchdog.coordinatorEscalation", {
          thread: threadId,
          max: maxNudges,
          idleMinutes,
          taskList: tasksText,
        });
        if (thread.parentThreadId) {
          if (store.isRoleDetached(thread.parentThreadId) ||
              deliveriesHeld(thread.parentThreadId)) continue;
          try {
            await deps.threads.send({
              threadId: thread.parentThreadId,
              mode: "queue-if-active",
              input: [
                {
                  type: "text",
                  text: `[orchestrator:alert] ${text}`,
                  mentions: [],
                },
              ],
            });
          } catch (e) {
            // A failed send must not re-fire the escalation on every
            // tick — `escalated_at` is set below either way and the
            // watchdog goes quiet until a reset.
            log.warn?.(
              `orchestrator: escalation send ${threadId}: ${message(e)}`,
            );
          }
        } else {
          try {
            await runChecked(deps.bbCli, [
              "push-notifications",
              "send",
              "--title",
              `[orchestrator:alert] ${t("watchdog.escalationTitle")}`,
              "--body",
              text,
              "--thread",
              threadId,
            ]);
          } catch (e) {
            // A missing push plugin must not re-arm the escalation.
            log.warn?.(
              `orchestrator: escalation push ${threadId}: ${message(e)}`,
            );
          }
        }
        store.coordinatorWatchdogPatch(threadId, { escalated_at: nowMs });
      } catch (e) {
        log.warn?.(
          `orchestrator: coordinator watchdog ${threadId}: ${message(e)}`,
        );
      }
    }
  };

  /**
   * §5.6 п.4а (r34.1): a plugin tool/CLI call from a coordinator is a
   * productive action — it unconditionally refreshes
   * `last_activity_at` (this is what makes a still-working
   * coordinator younger than the 24 h inactivity gate) and resets
   * the nudge schedule. Called synchronously by tool `execute` and
   * the CLI `run` — a pure store write, safe inside or outside
   * `enqueue`. `reconcile`, `status`, `policy`, reminders and
   * `bb thread tell` never call this.
   */
  const markCoordinatorAction = (threadId: string | undefined | null) => {
    if (!threadId || !isCoordinatorThread(threadId)) return;
    store.coordinatorWatchdogEnsure(threadId);
    store.coordinatorWatchdogPatch(threadId, {
      last_activity_at: now(),
    });
    const w = store.coordinatorWatchdogGet(threadId);
    if (
      w &&
      (w.nudge_count > 0 ||
        w.last_nudge_at != null ||
        w.escalated_at != null)
    ) {
      store.coordinatorWatchdogReset(threadId);
    }
  };

  // ── Reconcile (§7) ───────────────────────────────────────────────────

  /**
   * §7 retry limit: 10 consecutive failed retries of the same action →
   * `retry-exhausted` in setup_errors and one coordinator message with
   * the last error and the manual-resolution commands.
   */
  const RETRY_LIMIT = 10;
  const retryExhausted = async (row: DelegationRow, action: string) => {
    const current = store.get(row.id) ?? row;
    if (hasSetupError(current, "retry-exhausted")) return;
    const last =
      store.findSetupError(current, "retry-last-error")?.message ??
      store.findSetupError(current, "watchdog-stop")?.message ??
      "—";
    store.addSetupError(row.id, "retry-exhausted", last);
    await report(
      row,
      t("wd.retryExhausted", {
        limit: RETRY_LIMIT,
        action,
        id: row.id,
        last,
      }),
      { result: true },
    );
  };

  /**
   * §7 retry limit shared by the reconcile paths. Every failed retry also
   * refreshes `retry-last-error` — the exhaustion message quotes the error
   * of the action being retried, whatever it is (cleared by `resetRetry`).
   */
  const trackRetry = async (
    row: DelegationRow,
    action: string,
    lastError: string,
  ) => {
    store.bumpRetry(row.id);
    store.clearSetupError(row.id, "retry-last-error");
    store.addSetupError(row.id, "retry-last-error", lastError);
    const fresh = store.get(row.id) ?? row;
    if (fresh.retry_count >= RETRY_LIMIT) await retryExhausted(fresh, action);
  };

  /** The §5.4 completion report for a `reissue_of` row the reconcile
   * finished: without it a restart between the transaction and the
   * dispatch would leave the coordinator uninformed. */
  const reportReissueDone = async (row: DelegationRow) => {
    const prev = row.reissue_of != null ? store.get(row.reissue_of) : undefined;
    const text =
      t("wd.reissueDone", {
        task: row.task_key,
        prev: prev?.route ?? "?",
        route: row.route,
        thread: row.thread_id ?? "—",
      });
    await report(row, text);
  };

  /** §58.6 п.5: when each waiting row was last asked about; memory only. */
  const projectAskedAt = new Map<number, number>();

  /**
   * §58.6 п.5–7: one read per waiting row, `TASK_PROJECT_WAIT_TICK_MS` for all
   * of them; the longest unasked go first. Rows left out wait for the next
   * tick. An answer ends the wait before the row is processed.
   */
  const askWaitingProjects = async (): Promise<Map<number, TaskProjectOutcome>> => {
    const answers = new Map<number, TaskProjectOutcome>();
    const waiting = store
      .listBySetupError(TASK_PROJECT_WAIT_STEP)
      .flatMap((row) => {
        const wait = store.taskProjectWait(row);
        const open =
          (row.status === "dispatching" && !row.thread_id) ||
          ((row.status === "stalled" || row.status === "quota" || row.status === "failed") &&
            hasSetupError(row, "reissue-decision-pending"));
        return wait && open &&
          !hasSetupError(row, "coordinator-cancel") &&
          !hasSetupError(row, "coordinator-cancel-pending") &&
          !decisionInFlight.has(row.id) &&
          !store.isRoleDetached(row.coordinator_thread_id)
          ? [{ row, wait }]
          : [];
      })
      .sort(
        (a, b) =>
          (projectAskedAt.get(a.row.id) ?? 0) - (projectAskedAt.get(b.row.id) ?? 0) ||
          a.wait.since - b.wait.since ||
          a.row.id - b.row.id,
      );
    for (const id of projectAskedAt.keys()) {
      if (!waiting.some(({ row }) => row.id === id)) projectAskedAt.delete(id);
    }
    const start = now();
    for (const { row, wait } of waiting) {
      if (row.status !== "dispatching" && store.hasNewerForTask(row.task_key, row.id)) {
        store.finalizeChain(
          row.id,
          row.status as "stalled" | "quota" | "failed",
          "manual-active",
          now(),
        );
        continue;
      }
      const left = TASK_PROJECT_WAIT_TICK_MS - (now() - start);
      if (left < CONFIRM_MIN_REMAINING_MS) continue;
      projectAskedAt.set(row.id, now());
      const outcome = await confirmTaskProject(deps.bbCli, row.task_key, {
        store,
        log,
        now,
        sleep: deps.sleep,
        maxAttempts: 1,
        attemptTimeoutMs: Math.min(CONFIRM_ATTEMPT_TIMEOUT_MS, left),
      });
      answers.set(row.id, outcome);
      if (outcome.status !== "unavailable") {
        store.endTaskProjectWait(row.id, now());
        continue;
      }
      const waitedMs = now() - wait.since;
      if (waitedMs >= TASK_PROJECT_WAIT_NOTICE_MS && store.claimTaskProjectWaitNotice(row.id)) {
        await notifyCoordinator(
          row,
          t("tp.waiting", {
            minutes: Math.floor(waitedMs / 60_000),
            task: row.task_key,
            id: row.id,
          }),
        );
      }
    }
    return answers;
  };

  const reconcileDispatching = async (
    row: DelegationRow,
    s: ReconcileSummary,
    answer?: TaskProjectOutcome,
  ) => {
    // §58.6 п.2: still silent, or not asked this tick — the row keeps waiting.
    if (
      store.taskProjectWait(row) &&
      !row.thread_id &&
      !hasSetupError(row, "coordinator-cancel-pending")
    ) {
      return;
    }
    if (answer?.status === "not-found") {
      deps.workerPoolHealth?.releaseDelegateSlot(row.id);
      const closed = store.inTransaction(() => {
        store.setQueuedAt(row.id, null);
        return store.markFailedFinal(row.id, "not-reissuable", now());
      });
      if (closed) {
        await notifyCoordinator(
          row,
          formatWatchdogTaskProjectLine(taskNotFoundError(row.task_key, "watchdog", t)),
        );
      }
      return;
    }
    const confirmedProject =
      answer?.status === "confirmed" || answer?.status === "unlinked" ? answer : undefined;
    const p6 = await monitoringPolicyForRow(row);
    const dispatchGrace =
      (p6?.timing?.postDispatchGraceMinutes ??
        DEFAULT_POST_DISPATCH_GRACE_MINUTES) * 60_000;
    // §7 retry limit: an exhausted reissue stays `dispatching` for the
    // coordinator to resolve by hand — retries stop entirely.
    if (hasSetupError(row, "retry-exhausted")) return;
    // §20.1 п.5 (r34.4): a row parked `dispatching` under `queued_at`
    // waits on a busy `maxActive` route — every pass retries the
    // dispatch: a freed slot runs it, an expired `routeBusyWaitSeconds`
    // moves to the next chain route. This precedes the post-dispatch
    // grace — the queue is a live wait, not a lost dispatch.
    if (!row.thread_id && !hasSetupError(row, "dispatch-unknown") &&
        store.hasQueueClaim(row)) {
      // ADR-0049: the durable marker — not `queued_at` alone — is the
      // pre-spawn proof. Cancellation may finish immediately only while it
      // wins the marker CAS; if the queue handler already removed it, this
      // row falls through to the dispatch-unknown search below.
      if (hasSetupError(row, "coordinator-cancel-pending")) {
        const actor =
          store.findSetupError(row, "coordinator-cancel")?.message ??
          "release-terminal";
        if (
          store.cancelQueuedPreSpawn(row.id, actor, {
            selfCancel: row.result_notice === "self-cancel",
          })
        ) {
          s.cancelled++;
          return;
        }
      } else {
        try {
          const freshForDispatch = store.get(row.id) ?? row;
          if (store.isRoleDetached(freshForDispatch.coordinator_thread_id)) return;
          const res = await deps.dispatch(freshForDispatch, {
            onDispatchFailure: "fail",
            from: freshForDispatch.continue_from ?? undefined,
            auditRootDelegationId: freshForDispatch.level === RELEASE_AUDIT_LEVEL ? store.reissueChainRootId(freshForDispatch) : undefined,
            ...(confirmedProject ? { confirmedProject } : {}),
          });
          if (res.status === "running") {
            s.relinked++;
            if (freshForDispatch.reissue_of != null) {
              await reportReissueDone(store.get(row.id) ?? freshForDispatch);
            }
          }
        } catch (e) {
          const err = e as { code?: string };
          if (err.code === "task-not-found") {
            await notifyCoordinator(row, formatWatchdogTaskProjectLine(e as OrchestratorError));
            return;
          }
          if (err.code !== "dispatch-failed" && !isZeroLeakRefusal(e) &&
              err.code !== "spawn-schema-rejected" && err.code !== "audit-input-lost") {
            s.errors.push(`delegation #${row.id}: queue retry failed`);
          }
        }
        return;
      }
    }
    const dispatchUnknownAudit =
      hasSetupError(row, "coordinator-cancel-pending");
    if (
      now() - row.created_at < dispatchGrace &&
      !dispatchUnknownAudit
    ) {
      return;
    }
    // ADR-0049 / §16.1: once a row is marked for cancellation,
    // finding/persisting its thread is only cleanup input — never a
    // reason to finish dispatch and start supervising it as a live task.
    // The row keeps the unique-index slot until §16.1 confirms stop,
    // empty provider-retry and empty queued messages together.
    if (
      row.thread_id &&
      hasSetupError(row, "coordinator-cancel-pending")
    ) {
      if (row.status === "dispatching") store.setStatus(row.id, "running");
      if (await confirmStop(store.get(row.id) ?? row)) {
        const actor =
          store.findSetupError(row, "coordinator-cancel-pending")?.message ??
          "cli";
        if (store.completeCoordinatorCancel(row.id, actor)) {
          deps.workerPoolHealth?.releaseDelegateSlot(row.id);
          await stopRemoteLeaseLoop(row.id);
          await stopRemoteCheckpointLoop(row.id);
          if (isRemoteDelegationRow(row)) {
            store.closeRemoteEpoch(row.task_key);
            await fenceRemoteRowBestEffort(row, "coordinator-cancel");
            await cleanupRemoteRowBestEffort(row);
          }
          s.cancelled++;
        }
      }
      return;
    }
    if (isRemoteDelegationRow(row)) {
      startRemoteLease(row, { isRestartRecovery: true });
      if (
        hasSetupError(row, "remote-lease-quarantine") &&
        !leaseQuarantine.has(row.id) &&
        !hasSetupError(row, "remote-lease-fenced")
      ) {
        const expireMs = deps.remoteLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
        quarantinePending.set(row.id, {
          kind: "lease",
          detail:
            store.findSetupError(row, "remote-lease-quarantine")?.message ??
            "remote lease quarantine resumed after restart",
          infrastructureFailover: true,
        });
        applyLeaseQuarantineMode(remoteLeaseLoops.get(row.id), "lease");
        leaseQuarantine.schedule({
          delegationId: row.id,
          lastConfirmedLeaseMonoMs:
            lastConfirmedLeaseMono.get(row.id) ?? serverStartMonoMs,
          serverLeaseExpireMs: expireMs,
          onReady: (readyReason) =>
            deps.enqueue(() => completeQuarantineAndProceed(row.id, readyReason)),
        });
      }
      const rowPolicy = await currentPolicy(rowEffectiveProjectId(row));
      if (!isAuditorDelegationRow(row, rowPolicy)) {
        startRemoteCheckpoints(row, rowPolicy);
      }
    }
    if (!row.thread_id) {
      // «Результат раздачи неизвестен»: release-audit uses the canonical
      // exact metadata search only (ADR-0049); other/legacy rows keep the
      // title/tasks fallback that predates own-spawn metadata.
      let threadId: string | null;
      try {
        threadId =
          row.level === RELEASE_AUDIT_LEVEL
            ? await findExactDelegatedThreadId(row, deps.threads)
            : await findDelegatedThreadId(row, {
                bbCli: deps.bbCli,
                threads: deps.threads,
              });
      } catch (e) {
        if (
          row.level === RELEASE_AUDIT_LEVEL &&
          (e as { code?: string }).code === "metadata-api-unavailable"
        ) {
          // ADR-0049: one transient outage is not a dispatch failure. Count
          // consecutive unreadable reconcile passes durably; only the tenth
          // consecutive pass escalates the auditing release while the
          // dispatching row (and the unique index) stays behind for the scan.
          const fresh = store.get(row.id) ?? row;
          const previous = Number(
            store.findSetupError(fresh, "metadata-api-outage-count")?.message ??
              "0",
          );
          const count = (Number.isFinite(previous) ? previous : 0) + 1;
          store.setSetupError(row.id, "metadata-api-unavailable", message(e));
          store.setSetupError(row.id, "metadata-api-outage-count", String(count));
          if (count >= 10) {
            const outcome = store.failReleaseMetadataScanExhausted(
              row.id,
              t("rel.auditDispatchFailed"),
              {
                kind: "failed",
                text: t("rel.auditFailClosedNotice", {
                  taskKey: row.task_key,
                  reason: "metadata api unavailable for 10 consecutive passes",
                }),
              },
            );
            if (outcome.changed && outcome.releaseId != null) {
              const release = store.getRelease(outcome.releaseId);
              if (release) await deliverReleaseNotice(deps, release);
            }
          }
          return;
        }
        if (row.reissue_of != null) {
          await trackRetry(row, t("wd.finishReissue"), message(e));
        }
        throw new OrchestratorError("bb-cli-failed", message(e));
      }
      if (row.level === RELEASE_AUDIT_LEVEL) {
        // A successful exact scan supersedes an earlier transient metadata
        // outage; the marker is proof only while the API stays unreadable.
        store.clearSetupError(row.id, "metadata-api-unavailable");
        store.clearSetupError(row.id, "metadata-api-outage-count");
        store.clearSetupError(row.id, "retry-exhausted:metadata-api-unavailable");
      }
      if (!threadId && row.level === RELEASE_AUDIT_LEVEL) {
        // ADR-0049: a negative exact scan is only a proof when the server
        // confirms atomic thread-row + pluginMetadata creation. Without
        // that confirmation the dispatch remains uncertain fail-closed:
        // keep the row (and the partial unique index) for manual force.
        if (!(await atomicThreadSpawnMetadataSupported(deps.serverCapabilities))) {
          store.setSetupError(
            row.id,
            "server-atomic-spawn-unsupported",
            "exact-negative thread-not-created requires atomic spawn metadata (BB >= 0.50.0)",
          );
          return;
        }
        store.clearSetupError(row.id, "server-atomic-spawn-unsupported");
        // The exact search and its control re-read both came back empty.
        // That is the only admissible `thread-not-created` proof; write
        // the delegation terminal state and the release failure in one
        // store transaction, then use the normal release-notice delivery.
        const outcome = store.failAuditThreadNotCreated(
          row.id,
          t("rel.auditDispatchFailed"),
          {
            kind: "failed",
            text: t("rel.auditFailClosedNotice", {
              taskKey: row.task_key,
              reason: "thread not created",
            }),
          },
        );
        if (outcome.changed) {
          s.cancelled++;
          if (outcome.releaseId != null) {
            const release = store.getRelease(outcome.releaseId);
            if (release) await deliverReleaseNotice(deps, release);
          }
        }
        return;
      }
      if (!threadId) {
        if (row.reissue_of != null) {
          // §5.4 rev 13: a reissue record is driven to dispatch, never
          // silently removed. The thread search came up empty, so the
          // dispatch runs here; a refusal marks the row `failed`.
          try {
            const freshForDispatch = store.get(row.id) ?? row;
            if (store.isRoleDetached(freshForDispatch.coordinator_thread_id)) return;
            const res = await deps.dispatch(freshForDispatch, {
              onDispatchFailure: "fail",
              from: freshForDispatch.continue_from ?? undefined,
              auditRootDelegationId: freshForDispatch.level === RELEASE_AUDIT_LEVEL ? store.reissueChainRootId(freshForDispatch) : undefined,
              ...(confirmedProject ? { confirmedProject } : {}),
            });
            store.resetRetry(row.id); // resolved — the streak is over
            if (res.status === "running") {
              s.relinked++;
              await reportReissueDone(store.get(row.id) ?? freshForDispatch);
            } else if (res.status === "cancelled") {
              s.cancelled++;
            }
          } catch (e) {
            const err = e as { code?: string };
            if (isZeroLeakRefusal(e) || err.code === "spawn-schema-rejected" || err.code === "audit-input-lost") return;
            if (err.code === "task-not-found") {
              s.errors.push(`delegation #${row.id}: reissue dispatch failed`);
              await notifyCoordinator(row, formatWatchdogTaskProjectLine(e as OrchestratorError));
              return;
            }
            if (
              err.code === "dispatch-failed" ||
              err.code === DEVIN_PRESET_CONTRACT
            ) {
              if (
                err.code === "dispatch-failed" &&
                (await dispatchRefusalIsUnavailable(
                  store.get(row.id) ?? row,
                  message(e),
                ))
              ) {
                return;
              }
              if (
                err.code === "dispatch-failed" &&
                row.level === RELEASE_AUDIT_LEVEL &&
                hasSetupError(store.get(row.id) ?? row, "reissue-pending")
              ) {
                finishReleaseAuditWithoutSuccessor(
                  store.get(row.id) ?? row,
                  "failed",
                );
              }
              s.errors.push(
                `delegation #${row.id}: reissue dispatch failed`,
              );
              await report(
                row,
                t("wd.reissueDispatchLost", {
                  task: row.task_key,
                  route: row.route,
                  error: message(e),
                }),
              );
            } else {
              // `dispatch-unknown` leaves the row `dispatching`; the
              // §7 limit bounds how long the next passes may retry.
              await trackRetry(row, t("wd.finishReissue"), message(e));
            }
          }
          return;
        }
        store.remove(row.id);
        deps.workerPoolHealth?.releaseDelegateSlot(row.id);
        await stopRemoteCheckpointLoop(row.id);
        if (isRemoteDelegationRow(row)) {
          await cleanupRemoteRowBestEffort(row);
        }
        s.removed++;
        await commentOnTask(
          row,
          t("wd.dispatchNotConfirmed", { id: row.id }),
        );
        return;
      }
      store.setThreadInfo(row.id, threadId);
      s.relinked++;
      if (
        hasSetupError(row, "coordinator-cancel-pending")
      ) {
        store.setStatus(row.id, "running");
        const linked = store.get(row.id) ?? row;
        if (await confirmStop(linked)) {
          const actor =
            store.findSetupError(row, "coordinator-cancel-pending")?.message ??
            "cli";
          if (store.completeCoordinatorCancel(row.id, actor)) {
            deps.workerPoolHealth?.releaseDelegateSlot(row.id);
            await stopRemoteLeaseLoop(row.id);
            await stopRemoteCheckpointLoop(row.id);
            if (isRemoteDelegationRow(linked)) {
              store.closeRemoteEpoch(linked.task_key);
              await fenceRemoteRowBestEffort(linked, "coordinator-cancel");
              await cleanupRemoteRowBestEffort(linked);
            }
            s.cancelled++;
          }
        }
        return;
      }
    }
    const fresh = store.get(row.id);
    if (!fresh || fresh.status !== "dispatching") return;
    // §7: a `dispatching` older than five minutes gets steps 4–6 finished.
    const res = await deps.finalize(fresh);
    store.resetRetry(row.id); // resolved — the retry streak is over
    if (res.status === "running") {
      s.finalized++;
      if (fresh.reissue_of != null) await reportReissueDone(store.get(row.id)!);
    } else {
      s.cancelled++;
    }
  };

  const reconcileRunning = async (row: DelegationRow, s: ReconcileSummary) => {
    // A delegation row whose dispatch-unknown search already linked the
    // partial thread is running ONLY as a cancellation holder. Do not
    // evaluate it as a live task; retry §16.1 until the stop is proven.
    if (
      hasSetupError(row, "coordinator-cancel-pending")
    ) {
      if (await confirmStop(row)) {
        const actor =
          store.findSetupError(row, "coordinator-cancel-pending")?.message ??
          "cli";
        if (store.completeCoordinatorCancel(row.id, actor)) {
          deps.workerPoolHealth?.releaseDelegateSlot(row.id);
          await stopRemoteLeaseLoop(row.id);
          await stopRemoteCheckpointLoop(row.id);
          if (isRemoteDelegationRow(row)) {
            store.closeRemoteEpoch(row.task_key);
            await fenceRemoteRowBestEffort(row, "coordinator-cancel");
            await cleanupRemoteRowBestEffort(row);
          }
          s.cancelled++;
        }
      }
      return;
    }
    if (isRemoteDelegationRow(row)) {
      startRemoteLease(row, { isRestartRecovery: true });
      if (
        hasSetupError(row, "remote-lease-quarantine") &&
        !leaseQuarantine.has(row.id) &&
        !hasSetupError(row, "remote-lease-fenced")
      ) {
        const expireMs = deps.remoteLeaseExpireMs ?? SERVER_LEASE_EXPIRE_MS;
        quarantinePending.set(row.id, {
          kind: "lease",
          detail:
            store.findSetupError(row, "remote-lease-quarantine")?.message ??
            "remote lease quarantine resumed after restart",
          infrastructureFailover: true,
        });
        applyLeaseQuarantineMode(remoteLeaseLoops.get(row.id), "lease");
        leaseQuarantine.schedule({
          delegationId: row.id,
          lastConfirmedLeaseMonoMs:
            lastConfirmedLeaseMono.get(row.id) ?? serverStartMonoMs,
          serverLeaseExpireMs: expireMs,
          onReady: (readyReason) =>
            deps.enqueue(() => completeQuarantineAndProceed(row.id, readyReason)),
        });
      }
      const rowPolicy = await currentPolicy(rowEffectiveProjectId(row));
      if (!isAuditorDelegationRow(row, rowPolicy)) {
        startRemoteCheckpoints(row, rowPolicy);
      }
    }
    // §64.7 п.5 (T39): plugin restarted mid-round — in-memory guard token & DLP map
    // are gone, so fail with `public-egress-restart` and reissue.
    if (await failIfPublicDenied(row.id)) {
      s.finalized++;
      return;
    }
    if (
      isGuardedRound(row.attach) &&
      deps.publicEgress &&
      !deps.publicEgress.activeRounds.has(row.id)
    ) {
      await toFailed(row, "public-egress-restart");
      void deps.publicEgress.cleanupOrphanedSnapshots().catch(() => undefined);
      s.finalized++;
      return;
    }
    const thread = await getThread(row.thread_id);
    if (!thread) {
      await toCancelled(row, t("wd.threadNotFound"));
      s.cancelled++;
      return;
    }
    if (thread.deletedAt || thread.archivedAt) {
      await toCancelled(
        row,
        thread.deletedAt ? t("wd.threadDeleted") : t("wd.threadArchived"),
      );
      s.cancelled++;
      return;
    }
    const streamRead = await processStream(row);
    let fresh = store.get(row.id);
    if (!fresh || fresh.status !== "running") return;
    // §7 "apply §5": derive the outcome from the current thread status —
    // only on a fully read journal (§5.1 rev 18, §5.2); an unreadable
    // one is not silence and the next pass re-reads it.
    if (streamRead) {
      if (thread.status === "idle") {
        await evaluateIdle(fresh, thread, streamRead);
      } else if (thread.status === "error") {
        // §16.1: a queued BB auto-retry is not an outcome — checked first.
        if (!(await retryBlocksOutcome(fresh))) {
          await decideErroredThread(fresh, {
            entry: "thread.error",
            fallback: "thread failed",
          });
        }
      }
      fresh = store.get(row.id);
      if (!fresh || fresh.status !== "running") return;
    }
    // §7: repeat unfinished §4.4–4.6 steps (setup_errors + the bypass check).
    const retried = await deps.retrySetup(fresh);
    s.retriedSteps += retried.length;
    // §16.5/PLUG-184 + §4 r30 п.4: the executor→coordinator binding is
    // verified by `bb thread show --json` — the SDK thread DTO omits
    // `parentNotifications`, so reading the DTO never confirms. A
    // READ ERROR retries next pass with NO update (a blind update on an
    // already-bound thread sends `ownership-assigned`); a confirmed
    // drift is re-applied — `auto` is required so BB itself delivers
    // the executor's outcome notice (§16.5). The marker records the
    // mode it confirmed: an r24 `confirmed` row re-verifies once,
    // which also migrates live `stuck` executors to `auto`.
    const coordDetached = store.isRoleDetached(fresh.coordinator_thread_id);
    const wantNotify = desiredParentNotify(fresh);
    if (
      fresh.thread_id &&
      store.findSetupError(fresh, "attach-verified")?.message !== wantNotify
    ) {
      let facts:
        | {
            parentThreadId?: string | null;
            parentNotifications?: string | null;
            visibility?: string | null;
          }
        | null = null;
      let readErr: string | null = null;
      try {
        const res = await runJson<{
          thread?: {
            parentThreadId?: string | null;
            parentNotifications?: string | null;
            visibility?: string | null;
          };
        }>(deps.bbCli, ["thread", "show", fresh.thread_id, "--json"]);
        facts = res.thread ?? null;
      } catch (e) {
        readErr = `thread show: ${message(e)}`;
      }
      const parentOk =
        coordDetached || facts?.parentThreadId === fresh.coordinator_thread_id;
      if (
        facts &&
        parentOk &&
        facts.parentNotifications === wantNotify &&
        facts.visibility === "hidden"
      ) {
        store.addSetupError(fresh.id, "attach-verified", wantNotify);
        // A confirmed binding retires every earlier verify failure —
        // different texts must not pile up next to the success marker.
        store.clearSetupError(fresh.id, "attach-verify");
      } else if (!facts) {
        // r30 п.4: a read failure → retry next pass, NO update.
        const err = readErr ?? "thread show: no thread payload";
        store.addSetupError(fresh.id, "attach-verify", err);
        const cur = store.get(fresh.id) ?? fresh;
        if (!hasSetupError(cur, "attach-verify-reported")) {
          store.addSetupError(fresh.id, "attach-verify-reported", "1");
          await notifyCoordinator(
            fresh,
            t("wd.attachVerify", {
              task: fresh.task_key,
              thread: fresh.thread_id ?? "—",
              err,
            }),
          );
        }
      } else {
        let err: string | null = null;
        if (
          (!coordDetached && facts.parentThreadId !== fresh.coordinator_thread_id) ||
          facts.visibility !== "hidden"
        ) {
          try {
            await deps.threads.update({
              threadId: fresh.thread_id,
              ...(!coordDetached
                ? { parentThreadId: fresh.coordinator_thread_id }
                : {}),
              visibility: "hidden",
            });
          } catch (e) {
            err = `threads.update: ${message(e)}`;
          }
        }
        if (facts.parentNotifications !== wantNotify) {
          try {
            await runChecked(deps.bbCli, [
              "thread",
              "update",
              fresh.thread_id,
              "--parent-notifications",
              wantNotify,
            ]);
          } catch (e) {
            err = `${err ? `${err}; ` : ""}parent-notifications: ${message(e)}`;
          }
        }
        const cur = store.get(fresh.id) ?? fresh;
        if (err) {
          store.addSetupError(fresh.id, "attach-verify", err);
          if (!hasSetupError(cur, "attach-verify-reported")) {
            store.addSetupError(fresh.id, "attach-verify-reported", "1");
            await notifyCoordinator(
              fresh,
              t("wd.attachVerify", {
                task: fresh.task_key,
                thread: fresh.thread_id ?? "—",
                err,
              }),
            );
          }
        } else {
          store.clearSetupError(fresh.id, "attach-verify");
        }
      }
    }
  };

  /**
   * §16.5: after a compaction the coordinator gets one §3 reminder —
   * delegation flow and the HANDOFF location. The newest `thread/compacted`
   * seq per coordinator is the durable cursor (`plugin_meta`), so a plugin
   * restart neither repeats nor loses the reminder.
   */
  const compactionReminders = async (s: ReconcileSummary) => {
    const isCompaction = (e: WatchdogThreadEvent) =>
      e.type === COMPACTION_EVENT_TYPE ||
      // §17.2 (e2e 7): Codex never emits `thread/compacted` — its
      // compaction is an `item/completed` with
      // `item.type = "contextCompaction"`.
      (e.type === "item/completed" &&
        ((e.data as { item?: { type?: unknown } } | null | undefined)
          ?.item?.type === "contextCompaction"));
    // §17.2 (мелко 6): only coordinators with ACTIVE delegations are
    // polled — a dormant coordinator needs no §3 reminder, and scanning
    // the whole history of coordinators every minute was pure waste.
    for (const coordId of store.activeCoordinatorThreadIds()) {
      if (store.isRoleDetached(coordId) || deliveriesHeld(coordId)) continue;
      const key = `compact-seq:${coordId}`;
      const stored = store.metaGet(key);
      if (stored === undefined) {
        // PLUG-184/B1: first sight of this coordinator (e.g. a fresh r25
        // plugin on an old base) — seed the cursor at the journal tip;
        // old compactions owe nobody a reminder.
        try {
          const tip = await deps.threads.events.list({
            threadId: coordId,
            order: "desc",
            limit: "1",
          });
          store.metaSet(key, String(tip[0]?.seq ?? 0));
        } catch (e) {
          s.errors.push(`compact scan ${coordId}: ${message(e)}`);
        }
        continue;
      }
      // §17.2 r26 (PLUG-211 С1): scan BY TYPE from the cursor — a busy
      // coordinator emits >50 `item/completed` between passes, and the
      // old fixed `desc limit 50` window lost the compaction event.
      const events: WatchdogThreadEvent[] = [];
      let after = Number(stored);
      let tail = false;
      try {
        for (let page = 0; page < EVENT_MAX_PAGES; page++) {
          const chunk = await deps.threads.events.list({
            threadId: coordId,
            afterSeq: String(after),
            order: "asc",
            limit: "50",
            types: [COMPACTION_EVENT_TYPE, "item/completed"],
          });
          events.push(...chunk);
          if (chunk.length < 50) {
            tail = true;
            break;
          }
          after = Math.max(...chunk.map((e) => e.seq));
        }
      } catch (e) {
        s.errors.push(`compact scan ${coordId}: ${message(e)}`);
        continue;
      }
      const scannedTip = events.length
        ? events[events.length - 1].seq
        : Number(stored);
      const latest = [...events].reverse().find(isCompaction);
      if (!latest) {
        // The tail was read — nothing pending, skip rescanning it; an
        // unscanned tail keeps the cursor so the next pass continues.
        if (tail) store.metaSet(key, String(scannedTip));
        continue;
      }
      // §17.2 r26 (PLUG-215 мелко 1): the reminder fires once per
      // COMPACTION, not per event — a pass landing between the pair's
      // halves (contextCompaction then thread/compacted, or back) must
      // not send a second reminder. The durable `compact-reminded` mark
      // records seq + kind of the last reminded event; a different-kind
      // event within COMPACTION_PAIR_SEQ of it is the same compaction.
      const remindedKey = `compact-reminded:${coordId}`;
      const [remindedSeqRaw, remindedKind] = (
        store.metaGet(remindedKey) ?? ""
      ).split(":");
      const latestKind =
        latest.type === COMPACTION_EVENT_TYPE ? "compacted" : "item";
      const keepaliveCompactAt = Number(
        store.metaGet(`keepalive_compact:${coordId}`) ?? 0,
      );
      if (
        keepaliveCompactAt > 0 &&
        latest.createdAt >= keepaliveCompactAt &&
        latest.createdAt <= keepaliveCompactAt + 10 * 60 * 1000
      ) {
        store.metaSet(remindedKey, `${latest.seq}:${latestKind}`);
        store.metaSet(key, String(tail ? scannedTip : latest.seq));
        continue;
      }
      if (
        remindedKind !== undefined &&
        remindedKind !== latestKind &&
        latest.seq - Number(remindedSeqRaw) <= COMPACTION_PAIR_SEQ
      ) {
        store.metaSet(key, String(tail ? scannedTip : latest.seq));
        continue;
      }
      let coord: WatchdogThreadDto | null;
      try {
        coord = await getThread(coordId);
      } catch (e) {
        s.errors.push(`compact scan ${coordId}: ${message(e)}`);
        continue;
      }
      if (!coord || coord.deletedAt || coord.archivedAt) {
        // nobody to remind — still mark progress
        store.metaSet(key, String(tail ? scannedTip : latest.seq));
        continue;
      }
      // §17.2 (мелко 6): the reminder counts only THIS coordinator's
      // delegations — global totals belong to nobody's memory.
      const counts = store.countsByStatusForCoordinator(coordId);
      const parts = Object.entries(counts)
        .map(([st, n]) => `${st}: ${n}`)
        .join(", ");
      const coordProjectId =
        store.listActive().find((r) => r.coordinator_thread_id === coordId)?.project_id ??
        coord.projectId ??
        null;
      if (store.isRoleDetached(coordId) || deliveriesHeld(coordId)) continue;
      try {
        await deps.threads.send({
          threadId: coordId,
          mode: "queue-if-active",
          input: [
            {
              type: "text",
              text:
                t("wd.compactReminder", {
                  parts: parts || t("wd.none"),
                  handoff: deps.handoffPath?.(coordProjectId) ?? DEFAULT_HANDOFF_PATH,
                }),
              mentions: [],
            },
          ],
        });
        store.metaSet(remindedKey, `${latest.seq}:${latestKind}`);
        store.metaSet(key, String(tail ? scannedTip : latest.seq));
      } catch (e) {
        s.errors.push(`compact remind ${coordId}: ${message(e)}`);
      }
    }
  };

  /**
   * §17.2 r26 (PLUG-211 Б4): a `notify-muted` mark means a quiet stop
   * muted BB notices and the `auto` restore never landed (crash between
   * steps, failed `bb thread update`, an unconfirmed stop). The mark is
   * written BEFORE `off`, so a thread can never stay muted without this
   * pass noticing — restore `auto` while the mark stands, clear it only
   * on success (a gone thread's mark just goes away).
   */
  const restoreMutedNotify = async (s: ReconcileSummary) => {
    for (const row of store.listBySetupError(NOTIFY_MUTED_STEP)) {
      try {
        if (!row.thread_id) {
          store.clearSetupError(row.id, NOTIFY_MUTED_STEP);
          continue;
        }
        const t = await getThread(row.thread_id);
        if (!t || t.deletedAt || t.archivedAt) {
          store.clearSetupError(row.id, NOTIFY_MUTED_STEP);
          continue;
        }
        if (
          await setParentNotify(
            row.thread_id,
            desiredParentNotify(row),
          )
        ) {
          store.clearSetupError(row.id, NOTIFY_MUTED_STEP);
        }
      } catch (e) {
        s.errors.push(
          `delegation #${row.id} notify-muted restore: ${message(e)}`,
        );
      }
    }
  };

  /** §16.5 rollout (PLUG-193 #4): give up the last_seq sync after this
   * many incomplete passes (a permanently unreadable journal). */
  const LASTSEQ_SYNC_PASSES = 10;

  /**
   * §16.5 rollout (PLUG-190): delegations closed BEFORE the delivery
   * columns existed carry a stale `last_seq` — on the live base ten
   * terminal rows had turn/started events above their cursor, so the
   * first post-upgrade event would revive them on a HISTORICAL turn or
   * suppress a thread's CURRENT work. One pass lifts every such row's
   * cursor to its thread's journal tip; `plugin_meta` makes it
   * once-per-install, and a journal that cannot be read retries the
   * pass on the next reconcile (a gone thread cannot revive — it counts
   * as synced). PLUG-193 #4: the scope is rows terminal AT THE
   * MIGRATION (`result_notice='legacy'`, `listLegacyTerminal`) — a row
   * closed after the rollout keeps its live cursor so a genuine
   * post-cursor turn still reaches the §16.2 wake rule.
   */
  const syncTerminalLastSeq = async (s: ReconcileSummary) => {
    if (store.metaGet("legacy-lastseq") === "1") return;
    let complete = true;
    for (const row of store.listLegacyTerminal()) {
      let tip: WatchdogThreadEvent[] | undefined;
      try {
        tip = await deps.threads.events.list({
          threadId: row.thread_id!,
          order: "desc",
          limit: "1",
        });
      } catch {
        tip = undefined;
      }
      if (tip === undefined) {
        // An unreadable journal retries next pass unless the thread
        // itself is gone (a gone thread cannot produce a reviving turn).
        let gone = false;
        try {
          const t = await getThread(row.thread_id);
          gone = !t || !!t.deletedAt || !!t.archivedAt;
        } catch (e) {
          s.errors.push(`lastseq sync ${row.thread_id}: ${message(e)}`);
        }
        if (!gone) complete = false;
        continue;
      }
      if (tip[0]) store.advanceLastSeq(row.id, tip[0]!.seq);
    }
    if (complete) {
      store.metaSet("legacy-lastseq", "1");
      return;
    }
    // PLUG-193 #4: an unrecoverable read must not rescan the whole
    // terminal list forever — bound the retries, then record the flag
    // with a journal error (the unscanned rows keep a stale cursor and
    // are still covered by the §16.2 wake scan below).
    const attempts =
      Number(store.metaGet("legacy-lastseq-attempts") ?? "0") + 1;
    store.metaSet("legacy-lastseq-attempts", String(attempts));
    if (attempts >= LASTSEQ_SYNC_PASSES) {
      store.metaSet("legacy-lastseq", "1");
      log.error?.(
        `orchestrator: lastseq sync incomplete after ${attempts} ` +
          `passes — giving up`,
      );
    }
  };

  /**
   * §16.2 r25 (PLUG-193 #3): a plugin restart mid-turn loses the
   * `experimental_thread.events` kick — the reconcile pass applies the
   * revive rule to every terminal row whose journal still holds
   * post-cursor turns. Bounded: each terminal row is scanned ONCE per
   * process start — an unreadable journal keeps the row pending for
   * the next pass, a gone thread counts as scanned (it cannot produce
   * a reviving turn). Wakes while the plugin runs arrive through
   * onThreadEvents.
   */
  let terminalWakesPrimed = false;
  const terminalWakesPending = new Set<number>();
  const scanTerminalWakes = async (s: ReconcileSummary) => {
    if (!terminalWakesPrimed) {
      terminalWakesPrimed = true;
      for (const row of store.listTerminalWithThread()) {
        terminalWakesPending.add(row.id);
      }
    }
    for (const id of [...terminalWakesPending]) {
      const row = store.get(id);
      if (!row || isActive(row.status) || !row.thread_id) {
        terminalWakesPending.delete(id);
        continue;
      }
      s.scanned++;
      const verdict = await scanTerminalWake(row);
      if (verdict !== "unreadable") {
        terminalWakesPending.delete(id);
        continue;
      }
      // Unreadable journal — retry next pass unless the thread is gone.
      let gone = false;
      try {
        const t = await getThread(row.thread_id);
        gone = !t || !!t.deletedAt || !!t.archivedAt;
      } catch (e) {
        s.errors.push(`wake scan ${row.thread_id}: ${message(e)}`);
      }
      if (gone) terminalWakesPending.delete(id);
    }
  };

  const reconcile = async (): Promise<ReconcileSummary> => {
    const summary: ReconcileSummary = {
      scanned: 0,
      cancelled: 0,
      relinked: 0,
      removed: 0,
      finalized: 0,
      retriedSteps: 0,
      errors: [],
    };
    const projectAnswers = await askWaitingProjects();
    for (const row of store
      .listActive()
      // §20.2 (r33): queued rows retry in `queued_at` order — first
      // parked, first served; unqueued rows keep the id order.
      .sort(
        (a, b) =>
          (a.queued_at ?? Number.MAX_SAFE_INTEGER) -
            (b.queued_at ?? Number.MAX_SAFE_INTEGER) || a.id - b.id,
      )) {
      summary.scanned++;
      try {
        if (
          row.level === RELEASE_AUDIT_LEVEL &&
          hasSetupError(row, "reissue-pending")
        ) {
          // ADR-0049: the row is intentionally ACTIVE while its old thread
          // is being stopped. The reconcile pass resumes exactly that stop
          // confirmation; it must not treat the row as a lost dispatch.
          if (await confirmStop(row)) {
            const marker = store.findSetupError(row, "reissue-pending")?.message;
            const outcome =
              marker === "quota" || marker === "failed" || marker === "unavailable"
                ? marker
                : "stalled";
            const detail =
              store.findSetupError(row, "outcome-detail")?.message ?? "";
            store.clearSetupError(row.id, "watchdog-stop");
            store.clearSetupError(row.id, "watchdog-stop-reported");
            store.resetRetry(row.id);
            await outcomeAndMaybeReissue(store.get(row.id) ?? row, outcome, detail);
          }
        } else if (row.status === "dispatching") {
          await reconcileDispatching(row, summary, projectAnswers.get(row.id));
        } else {
          await reconcileRunning(row, summary);
        }
      } catch (e) {
        summary.errors.push(`delegation #${row.id}: ${message(e)}`);
      }
    }
    // ADR-0049 §7: a release-audit row can legitimately be TERMINAL with
    // `reissue-pending` (a proven pre-spawn refusal is atomic terminal +
    // marker). Rebuild the in-flight decision from the durable refusal
    // record after a restart; a legacy bare marker has no machine-readable
    // cause, so end the hold fail-closed instead of inventing a reissue.
    for (const row of store.listByStatuses(["stalled", "quota", "failed"])) {
      if (row.level !== RELEASE_AUDIT_LEVEL) continue;
      if (!hasSetupError(row, "reissue-pending")) continue;
      if (hasSetupError(row, "watchdog-stop")) continue;
      if (decisionInFlight.has(row.id)) continue;
      if (store.isRoleDetached(row.coordinator_thread_id)) continue;
      summary.scanned++;
      try {
        const cur = store.get(row.id) ?? row;
        const refusal = cur.setup_errors
          ? (JSON.parse(cur.setup_errors) as SetupError[]).find(
              (e) => typeof e?.step === "string" && e.step.startsWith("dispatch-refused:"),
            )
          : undefined;
        if (!refusal) {
          finishReleaseAuditWithoutSuccessor(
            cur,
            cur.status as "stalled" | "quota" | "failed",
          );
          continue;
        }
        if (cur.status === "failed") {
          const detail = refusal.message ?? "";
          if (!(await dispatchRefusalIsUnavailable(cur, detail))) {
            finishReleaseAuditWithoutSuccessor(cur, "failed");
          }
        } else {
          await outcomeAndMaybeReissue(
            cur,
            cur.status as "stalled" | "quota",
            store.findSetupError(cur, "outcome-detail")?.message ?? refusal.message ?? "",
          );
        }
      } catch (e) {
        summary.errors.push(`delegation #${row.id}: ${message(e)}`);
      }
    }

    // §5.4 rev 13/23 & r34.38: stalled/quota/failed rows whose stop never
    // confirmed (`watchdog-stop`) or whose §5.4 reissue decision crashed
    // before completing (`reissue-decision-pending`) get finished here.
    // §7: bounded by retry_count — exhausted rows stop retrying.
    for (const row of store.listByStatuses(["stalled", "quota", "failed"])) {
      const hasStop = hasSetupError(row, "watchdog-stop");
      const hasPendingDecision = hasSetupError(row, "reissue-decision-pending");
      if (!hasStop && !hasPendingDecision) continue;
      // A live outcome path is deciding this row right now (§5.4).
      if (decisionInFlight.has(row.id)) continue;
      if (row.level === RELEASE_AUDIT_LEVEL && hasSetupError(row, "reissue-pending")) continue;
      if (hasSetupError(row, "retry-exhausted")) continue;
      if (hasSetupError(row, "coordinator-cancel") || hasSetupError(row, "coordinator-cancel-pending")) continue;
      if (store.isRoleDetached(row.coordinator_thread_id)) continue;
      // §58.6 п.1: a row waiting for the tracker already proved its stop; the
      // silence neither repeats it nor counts towards the retry limit.
      const answer = projectAnswers.get(row.id);
      if (!answer && store.taskProjectWait(row)) continue;
      summary.scanned++;
      try {
        if (answer && !hasStop) {
          await outcomeAndMaybeReissue(
            row,
            row.status as "stalled" | "quota" | "failed",
            store.findSetupError(row, "outcome-detail")?.message ?? "",
            answer,
          );
        } else if (await confirmStop(row)) {
          const detail =
            store.findSetupError(row, "outcome-detail")?.message ?? "";
          store.clearSetupError(row.id, "watchdog-stop");
          store.clearSetupError(row.id, "watchdog-stop-reported");
          store.resetRetry(row.id);
          const cur = store.get(row.id) ?? row;
          // PLUG-190: `failed` on a level without autoFallback was already
          // reported by toFailed — the retry only owed the auto-retry
          // cancel, not a second «завершился с ошибкой» message.
          if (cur.status === "failed" && !hasSetupError(cur, "reissue-decision-pending")) {
            const info = await routeInfo(cur);
            if (!info.level?.autoFallback) continue;
          }
          await outcomeAndMaybeReissue(
            cur,
            cur.status as "stalled" | "quota" | "failed",
            detail,
            answer,
          );
        } else {
          const fresh = store.get(row.id) ?? row;
          await trackRetry(
            fresh,
            t("wd.executorStop"),
            store.findSetupError(fresh, "watchdog-stop")?.message ??
              "stop not confirmed",
          );
        }
      } catch (e) {
        summary.errors.push(`delegation #${row.id}: ${message(e)}`);
      }
    }
    // §16.5 rollout: stale cursors on pre-upgrade terminal rows first —
    // a historical turn must not decide revive/suppress below.
    try {
      await syncTerminalLastSeq(summary);
    } catch (e) {
      summary.errors.push(`lastseq sync: ${message(e)}`);
    }
    // §16.2 r25: terminal rows with post-cursor turns (a wake missed at
    // a plugin restart) get the revive rule once per process start.
    try {
      await scanTerminalWakes(summary);
    } catch (e) {
      summary.errors.push(`terminal wakes: ${message(e)}`);
    }
    // §16.5: every done/cancelled row delivers its result exactly once —
    // the pass resends until `result_notified_at` records the delivery.
    for (const row of store.listPendingResult()) {
      summary.scanned++;
      try {
        await deliverResult(row);
      } catch (e) {
        summary.errors.push(`delegation #${row.id}: ${message(e)}`);
      }
    }
    // §16.5: the post-compaction §3 reminder — one per compaction event.
    try {
      await compactionReminders(summary);
    } catch (e) {
      summary.errors.push(`compact reminders: ${message(e)}`);
    }
    // §17.2 r26 (PLUG-215 мелко 3): the `auto` restore gets its own
    // try — a reminder exception must not skip it for the whole pass.
    try {
      await restoreMutedNotify(summary);
    } catch (e) {
      summary.errors.push(`notify-muted restore: ${message(e)}`);
    }
    return summary;
  };

  /**
   * §17.2 (e2e 1): `merge` called on BB's outcome notice can land before
   * the watchdog wrote `done` — run this row's stream read and idle
   * evaluation now so the caller re-checks a fresh row, not a stale one.
   */
  const syncDelegationRow = async (row: DelegationRow) => {
    const fresh = store.get(row.id) ?? row;
    if (fresh.status !== "running" || !fresh.thread_id) return;
    const thread = await getThread(fresh.thread_id);
    if (!thread) return;
    const streamRead = await processStream(fresh);
    const cur = store.get(fresh.id);
    if (!cur || cur.status !== "running") return;
    await evaluateIdle(cur, thread, streamRead);
  };

  const quotaProbe = createQuotaProbe({
    store,
    bbCli: deps.bbCli,
    threads: deps.threads,
    loadPolicy: deps.loadPolicy,
    cancelRetries: (threadId) => cancelProviderRetries(deps.providerRetry, threadId),
    turnTailVerdict,
    quotaPatterns: BUILTIN_QUOTA_PATTERNS,
    ...(deps.publicEgress
      ? {
          probeGuardedGateway: (gatewayId, modelId, patterns) =>
            deps.publicEgress!.guard.probeGateway(gatewayId, modelId, patterns),
        }
      : {}),
    now,
    log,
  });

  return {
    /** §52.4 (PLUG-591): the 60 s quota-probe beat — OFF `enqueue`: it
     * spawns a thread and must not serialise against dispatch/finalize. */
    probeQuotaHolds: () => quotaProbe.tick(),
    /** §17.2 (e2e 1): force the row's bookkeeping up to date (merge). */
    syncDelegation: (row: DelegationRow) =>
      deps.enqueue(() => syncDelegationRow(row)),
    onThreadEvents: (payload: { thread: WatchdogThreadDto; sequence?: number }) =>
      deps.enqueue(() => onThreadEvents(payload)),
    onThreadActive: (thread: WatchdogThreadDto) =>
      deps.enqueue(() => onThreadActive(thread)),
    onThreadIdle: (thread: WatchdogThreadDto) =>
      deps.enqueue(() => onThreadIdle(thread)),
    onThreadFailed: (thread: WatchdogThreadDto, error: string | null) =>
      deps.enqueue(() => onThreadFailed(thread, error)),
    onTurnFailed: (event: TurnFailedInfo) =>
      deps.enqueue(() => onTurnFailed(event)),
    /** §64.5 п.8: the guard refused the content of this delegation's round. */
    onPublicEgressDenied: (delegationId: number) =>
      deps.enqueue(() => failIfPublicDenied(delegationId)),
    onInteractionPending: (thread: WatchdogThreadDto, interaction: unknown) =>
      deps.enqueue(() => onInteractionPending(thread, interaction)),
    onThreadGone: (
      thread: WatchdogThreadDto,
      reason: "archived" | "deleted" | "not-found",
    ) => deps.enqueue(() => onThreadGone(thread, reason)),
    checkTimers: () => deps.enqueue(() => checkTimers()),
    reconcile: () => deps.enqueue(() => reconcile()),
    reconcileCoordinatorFailovers,
    holdFailover,
    releaseFailoverHold,
    /** §5.6 (r34.1): the 60 s tracker/git fact-check — OFF `enqueue`
     * on purpose: it runs network + git I/O and must not serialise
     * against dispatch/finalize. Single-flight internally. */
    reconcileUpstream: () => reconcileUpstreamPass(),
    /** §5.6 п.9 (r34.1): the one-time post-deploy historical sweep —
     * runs once, marks `coordinator_history_reconciled_at`. */
    reconcileHistory: () => reconcileHistoryOnce(),
    /** §5.6 п.4а: a coordinator's productive plugin call — resets the
     * nudge schedule. Synchronous on purpose: callers inside `enqueue`
     * (delegate/merge) must not re-enter it. */
    markCoordinatorAction,
    trackerTaskClosed,
    trackerTaskStatuses,
    /** §6.2 п.1 (PLUG-486): start periodic checkpoints for a running remote delegation. */
    startRemoteCheckpoints,
    /** Stop one remote delegation's checkpoint loop and await any in-flight pull. */
    stopRemoteCheckpointLoop,
    /** Whether a remote checkpoint loop is currently registered for `delegationId`. */
    hasRemoteCheckpointLoop: (delegationId: number) =>
      remoteCheckpointLoops.has(delegationId),
    /** Stop all active remote checkpoint loops cleanly on plugin dispose. */
    stopAllRemoteCheckpoints: stopAllRemoteCheckpointLoops,
    /** §7.3 (PLUG-487): start monotonic 10 s lease renewal loop for a running remote delegation. */
    startRemoteLease,
    /** Stop one remote delegation's lease loop and cancel any quarantine timer. */
    stopRemoteLeaseLoop,
    /** Whether a confirmed fresh monotonic lease with live processes is active for `delegationId`. */
    hasFreshRemoteLease,
    /** Whether a remote lease renewal loop is currently registered for `delegationId`. */
    hasRemoteLeaseLoop: (delegationId: number) =>
      remoteLeaseLoops.has(delegationId),
    /** Whether `delegationId` is currently held in the 60 s `LeaseFailoverQuarantine`. */
    hasRemoteLeaseQuarantine: (delegationId: number) =>
      leaseQuarantine.has(delegationId),
    /** Stop all active remote lease loops and quarantine timers cleanly on plugin dispose. */
    stopAllRemoteLeases,
  };
}

export type Watchdog = ReturnType<typeof createWatchdog>;

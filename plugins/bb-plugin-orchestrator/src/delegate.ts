/**
 * `delegate` — one call instead of dispatch → thread update → options mode
 * (spec §4). Steps:
 *   1. policy/level/route/limits checks;
 *   2. INSERT the delegation as `dispatching` (the partial unique index is
 *      the double-dispatch guard);
 *   3. own spawn (§4 r30): `bb tasks show` + `bb tasks preset show` → the
 *      BB seed prompt → `threads.spawn` with the parent, `hidden`,
 *      `parentNotifications=auto` and `pluginMetadata.delegationId` set at
 *      creation → record `thread_id` at once. A spawn schema refusal
 *      ends dispatch (§33.0).
 *   4. attach: `bb tasks attach` + conditional `in_progress` (r30 г),
 *      then a binding VERIFY — read the thread, update only on mismatch;
 *   5. best-effort `mode=bypass` for `permissionMode=full` presets;
 *   6. status `running` + task comment «Раздано: …»;
 *   7. return the delegation.
 * Steps 4–6 errors land in `setup_errors`; the delegation stays `running`
 * and the reconcile stage (later) retries them.
 */
import { existsSync, realpathSync } from "node:fs";
import { readReleaseAuditInput } from "./release-audit-input.js";
import { isAbsolute as pathIsAbsolute, join as joinPath, resolve as resolvePath } from "node:path";
import {
  delegationEffectiveProjectId,
  policyLoadRefusalError,
  type ProjectPolicyLoad,
} from "./project-config.js";
import { OrchestratorError } from "./errors.js";
import {
  confirmTaskProject,
  confirmTaskProjectOrThrow,
  formatProjectMismatchWarning,
  isTaskProjectMismatch,
  recordTaskProjectUnavailable,
  settleTaskProject,
  taskNotFoundError,
  taskProjectUnavailableError,
  taskQueueProjectId,
  workingTaskProject,
  type ConfirmedTaskProject,
  type TaskProjectCaller,
  type TaskProjectOutcome,
  type TaskProjectUnavailableOutcome,
} from "./task-project.js";
import {
  requireServerMetadataContracts,
  type ServerCapabilitiesProbe,
} from "./server-capabilities.js";
import { DEVIN_PRESET_CONTRACT, devinPresetViolation } from "./devin-preset.js";
import {
  mergeDispatchInstructions,
  reviewRoundLine,
  roundSection,
} from "./instructions.js";
import {
  BUILTIN_UNAVAILABLE_PATTERNS,
  DEFAULT_ROUTE_BUSY_WAIT_SECONDS,
  canonicalPresetName,
  canonicalQuotaGroup,
  canonicalRouteName,
  findRoute,
  pickVerifiedRoute,
  quotaGroupOf,
  quotaGroupsForOneOff,
  resolvePolicyRoute,
  routeNameChain,
  type Policy,
  type PolicyLoad,
  type PolicyRoute,
  isSpecLevel,
} from "./policy.js";
import {
  normalizeTaskKey,
  type DelegationRow,
  type DelegationStore,
  type ReleaseRow,
} from "./store.js";
import type { ResolvedProject } from "./release-config.js";
import {
  effectiveRoleId,
  isCoordinator,
  isR33NewThread,
  type ExecutorProbes,
  type ThreadFacts,
} from "./agent-config.js";
import { delegationRoleBinding, NO_ROLE, roleForLevel } from "./roles.js";
import { delegateBase, projectLocalPath, projectRepoPath, type BbProjectListItem } from "./delegate-base.js";
import {
  presetModelMap,
  runChecked,
  runJson,
  type BbCli,
} from "./bb-cli.js";
import type { CmdRunner } from "./cmd.js";
import { probeRemoteEmpty } from "./upstream.js";
import { T_RU, type T } from "./i18n/index.js";
import {
  verifySpecBeforeCodeGate,
  resolveExecutorBaseSha,
  resolvePresetBaseBranch,
  resolveSpecGateBase,
  resolveTaskSpecContract,
  resolveRepoIdentity,
  inspectSpecReviewRange,
  isShaMatch,
  resolveSpecContractBaseline,
  computeSpecContractDrift,
  computeSpecDriftPaths,
  gateTargetBranch,
  resolveGateTargetBase,
  type SpecContract,
  type SpecContractDrift,
  type SpecReviewRangeResult,
  resolveSpecAmendBaselineSha,
  findVerifiedCodeTip,
  isAdmissibleAmendBase,
  collectSpecPostCodeEvidence,
  synthesizeSpecEvidenceTask,
  splitDocPaths,
  readTaskAcceptedRangeRecords,
  resolveLastAcceptedBaseSha,
  computeAcceptedWindow,
  formatAcceptedWindowPrompt,
  type AcceptedWindowAttachment,
} from "./spec-gate.js";
import { recoverSpecAmendState, specAmendNextStep } from "./spec-amend-recovery.js";
import type { WorkGraphMode } from "./workgraph.js";
import {
  attachDispatchInstructions,
  attachPresetSnapshot,
  attachReleaseRepoBinding,
  parseDelegateAttach,
  presetSnapshotFrom,
  samePresetSnapshot,
  attachContinueBase,
  withContinueBase,
  withDispatchInstructions,
  withPresetSnapshot,
  normalizeGitOrigin,
  attachZeroLeakLaunch,
  effectiveRouteTrust,
  isZeroLeakRefusal,
  matchesConfidentialPaths,
  parseZeroLeakPrivacy,
  withExecutionMode,
  withZeroLeakLaunch,
  zeroLeakGate,
  zeroLeakSandboxImplemented,
  type PresetSnapshot,
  type ZeroLeakExecutionMode,
  type ZeroLeakPrivacy,
  type ZeroLeakReleaseRepoBinding,
} from "./zero-leak-gate.js";
import {
  attachPublicReview,
  isStaticReviewProvider,
  publicAdmission,
  publicResultNotAdmitted,
  publicReviewRouteUnavailable,
  withPublicReview,
} from "./public-admission.js";
import { PublicGitUnsafeError } from "./trusted-git.js";
import { publicReviewRangeLine } from "./public-review-range.js";
import {
  classifyGuardedRoute,
  formatPublicEgressHeader,
  formatPublicEgressLog,
  isPublicEgressDenied,
  withPublicEgress,
  withPublicEgressDenied,
  type AssessPublicPacketResult,
} from "./public-egress.js";
import {
  assessRowPacket,
  assessTaskPacket,
  designCheckPacketOf,
  completeGuardedGate,
  guardedGateInputs,
  guardedRouteState,
  lazyRowVerdict,
  type PublicPacketDeps,
} from "./public-packet.js";
import {
  cleanupActivePublicRound,
  writePublicLaunchFile,
  type ActivePublicRound,
  type PublicEgressRuntime,
} from "./egress-guard.js";
import {
  createRemoteSandboxProber,
  createSnapshotSandbox,
  probeSandboxForTarget,
  sandboxAdmission,
  type SandboxHandle,
  type SandboxProbeResult,
  type SandboxProbeTarget,
  type SandboxAdmission,
} from "./zero-leak-sandbox.js";
import {
  cleanupRemoteDelegationOrEnqueue,
  prepareRemoteDelegation,
  runGitAsync as runRemoteGitAsync,
  type PrepareRemoteDelegationResult,
} from "./remote-delegate.js";
import { SHA40_RE, sha256Hex } from "./worker-pool-contract.js";
import {
  normalizeRolePackArg,
  resolveRolePack,
  type ResolvedRolePack,
} from "./role-packs.js";
import { resolveRolePackTarget } from "./role-pack-gate.js";
import type { RolePackRevisionRow } from "./store.js";
import type { WorkerPoolHealth } from "./worker-pool.js";
import {
  collectTaskDiffs,
  resolveTouchesConfidentialPaths,
  touchesFromCollected,
  type CollectedTaskDiffs,
  taskDiffSourcesFor,
  type TaskDiffSource,
} from "./zero-leak-touch.js";

export interface SetupError {
  step: string;
  message: string;
}

export type SpecAmendBaseResolution =
  | { ok: true; baseSha: string }
  | { ok: false; reason: string; baseSha: string; detail: string };

function delegatePayloadObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * §31.9 (PLUG-432): validate the base of a spec writer in a post-code
 * amendment cycle.  Valid bases are `pre` itself or a clean docs-only descendant.
 */
export async function resolveSpecAmendBase(
  store: DelegationStore,
  cmd: CmdRunner | undefined,
  repoRoot: string | undefined,
  task: { task_key: string; payload?: string | null },
  fromSha?: string | null,
  policy?: Policy | null,
): Promise<SpecAmendBaseResolution> {
  const payload = delegatePayloadObject(task.payload);
  const pre = typeof payload.pre_spec_amend_sha === "string" ? payload.pre_spec_amend_sha : null;
  if (!pre) return { ok: false, reason: "no-spec-amend", baseSha: "", detail: "post-code spec amendment is not active" };
  const fallbackCommandBase = async (): Promise<string> => {
    if (!cmd || !repoRoot) return pre;
    const startedAt = typeof payload.spec_amend_started_at === "number" ? payload.spec_amend_started_at : 0;
    const candidate = store
      .delegationsByTask(task.task_key)
      .find((row) =>
        isSpecLevel(policy, row.level) &&
        row.status === "done" &&
        typeof row.result_sha === "string" &&
        row.created_at >= startedAt &&
        row.result_sha !== pre,
      )?.result_sha;
    if (!candidate) return pre;
    const valid = await validateBase(candidate);
    return valid ? candidate : pre;
  };
  const validateBase = async (sha: string): Promise<boolean> => {
    if (!cmd || !repoRoot) return false;
    if (sha === pre) return true;
    try {
      const ancestor = await cmd.run("git", ["merge-base", "--is-ancestor", pre, sha], { cwd: repoRoot });
      if (ancestor.timedOut || ancestor.exitCode !== 0) return false;
      const range = await inspectSpecReviewRange(cmd, repoRoot, pre, sha);
      return range.ok === true;
    } catch {
      return false;
    }
  };
  const fallbackBase = await fallbackCommandBase();
  const reject = (reason: string, detail: string): SpecAmendBaseResolution => ({
    ok: false,
    reason,
    baseSha: fallbackBase,
    detail,
  });
  if (!cmd || !repoRoot) return reject("git-error", "git runner or repository root is unavailable");
  if (!fromSha) return { ok: true, baseSha: fallbackBase };

  let resolved = "";
  try {
    const rev = await cmd.run("git", ["rev-parse", "--verify", `${fromSha}^{commit}`], { cwd: repoRoot });
    if (rev.timedOut || rev.exitCode !== 0 || rev.stdout.trim().length !== 40) {
      return reject("not-a-commit", `base ${fromSha} does not resolve to a commit`);
    }
    resolved = rev.stdout.trim();
  } catch {
    return reject("git-error", `git could not resolve base ${fromSha}`);
  }
  if (await validateBase(resolved)) return { ok: true, baseSha: resolved };
  return reject(
    "base-mismatch",
    `base ${resolved} is not ${pre} and is not a clean docs-only descendant of the pre-amendment code tip`,
  );
}

export interface DelegateParams {
  taskKey: string;
  level?: string;
  /** custom-roles §12.1: bare pack id or `pack:<id>`. */
  role?: string;
  /** custom-roles §12.1 п.4: a plan computed once by the server handler. */
  plan?: DelegatePlan;
  /** §49.2 п.1: pre-confirmed tracker project outcome (`confirmed` or `unlinked`). */
  confirmedProject?: ConfirmedTaskProject;
  /** §58.2 п.6: the handler already settled `confirmedProject`. */
  projectSettled?: boolean;
  route?: string;
  /** §2.3: a one-off existing preset, dispatched outside the policy
   * routes. Mutually exclusive with `route`. */
  preset?: string;
  instructions?: string;
  /** §6 `--from`: continue this round from an explicit sha/branch. */
  from?: string;
  /** §6 `--fresh`: no continuation — the round starts from the base. */
  fresh?: boolean;
  /** §4.1 r28: mark the delegation «задача без кода» (no commits expected). */
  noCode?: boolean;
  /** §20.1 п.4 (r34.4): `--attach` — repo-relative paths of the task's
   * key files; the path list rides in the seed prompt and the task
   * instructions, the files' bytes are never inlined. */
  attach?: string[];
  caller: ThreadFacts;
  specBeforeCode?: boolean;
  kind?: string;
  baseSha?: string;
  headSha?: string;
  projectId?: string | null;
  /** §33.0 п.3 / Zero-Leak §5.2: `--privacy <normal|strict>` (default normal). */
  privacy?: ZeroLeakPrivacy;
  /** Confidential-path decision carried from the graph's node admission. */
  graphTouchesConfidentialPaths?: boolean;
}

export interface DelegateResult {
  ok: true;
  delegationId: number;
  taskKey: string;
  threadId: string | null;
  level: string;
  route: string;
  /** §2.3 reviewByLevel note, e.g. «review → review-medium по сложности
   * исполнения medium». */
  note?: string;
  /** `cancelled` when the delegation was cancelled while dispatch ran;
   * `queued` — parked behind a busy `maxActive` route (§20.1 п.5). */
  status: "running" | "cancelled" | "queued";
  setupErrors: SetupError[];
  /** §22.2: «база не проверена: <причина>» when the published-base
   * check did not run for this dispatch. */
  baseUnchecked?: string;
  /** §20.1 п.5: routes skipped in this dispatch («пропущен X: причина»). */
  skipped?: { route: string; reason: string }[];
  /** §33.0 п.4: how the admitted route runs (`snapshot-sandbox` for public). */
  executionMode?: ZeroLeakExecutionMode;
  /** custom-roles §12.1 п.10: the pinned pack, when this round has one. */
  rolePack?: { packId: string; rev: number; scope: string };
}

interface DispatchResponse {
  threadId?: string;
  task?: { id?: string };
}

/** `bb tasks show --json` — the fields the own-spawn path consumes (r30 а). */
export interface TaskShowResponse {
  task?: {
    id?: string;
    key?: string;
    title?: string;
    description?: string;
    status?: string;
  };
  project?: { name?: string; linkedBbProjectId?: string | null };
  subtasks?: { key?: string; title?: string; status?: string }[];
  attachments?: { fileName?: string; id?: string; path?: string; mime?: string; mimeType?: string }[];
  comments?: {
    authorName?: string;
    kind?: string;
    createdAt?: string;
    body?: string;
  }[];
}

/** `bb tasks preset show --json` — the fields spawn needs (r30 а). */
export interface PresetShowResponse {
  preset?: {
    providerId?: string;
    modelId?: string | null;
    reasoningLevel?: string | null;
    serviceTier?: string | null;
    permissionMode?: string;
    environmentKind?: string;
    baseBranch?: string | null;
    machineId?: string | null;
    instructions?: string;
  };
}

/** `threads.spawn` args for the own-spawn dispatch (r30 в). The SDK 0.4.87
 * types lack `parentNotifications` — the 0.49 server accepts it, so the
 * call site casts; declared here so fakes stay honest. */
export interface SpawnThreadArgs {
  projectId: string;
  environment: unknown;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  serviceTier?: string;
  permissionMode?: string;
  title?: string;
  prompt: string;
  parentThreadId?: string;
  parentNotifications?: string;
  visibility?: "hidden" | "visible";
  pluginMetadata?: Record<string, unknown>;
}

/** The `threads.list` row shape the label lookup reads (r30 е 4). */
export interface ListedThreadSummary {
  id: string;
  title?: string | null;
  titleFallback?: string | null;
  createdAt?: number | null;
}

/** The `bb.sdk.threads` surface the dispatch steps use. */
export interface DelegateThreads {
  /** §4 r30: the own executor spawn — returns the created thread. */
  spawn(args: SpawnThreadArgs): Promise<{ id?: string }>;
  /** §4 r30 (е 4): children of the coordinator for the label lookup. */
  list(args: {
    parentThreadId?: string;
    includeHidden?: boolean;
    limit?: number;
  }): Promise<ListedThreadSummary[]>;
  /** §4 r30 (е 4): the `pluginMetadata.delegationId` label — absent from
   * the list DTO, so it is a per-candidate read. Optional: without it the
   * lookup degrades to the title+createdAt filter. */
  getPluginMetadata?(args: {
    threadId: string;
  }): Promise<Record<string, unknown> | null | undefined>;
  get?(args: {
    threadId: string;
    include?: string;
  }): Promise<{
    id?: string;
    projectId?: string | null;
    environment?: {
      id?: string;
      projectId?: string | null;
      hostId?: string | null;
      path?: string | null;
      isGitRepo?: boolean | null;
      status?: string | null;
    } | null;
  } | null | undefined>;
  update(args: {
    threadId: string;
    parentThreadId?: string | null;
    visibility?: "hidden" | "visible";
  }): Promise<unknown>;
  stop(args: { threadId: string }): Promise<unknown>;
  /** ADR-0049/§16.1: the message queue is drained row-by-row before a
   * cancellation can be confirmed. Optional for older test doubles. */
  queuedMessages?: {
    list(args: { threadId: string }): Promise<unknown[]>;
    delete?(args: { threadId: string; queuedMessageId: string }): Promise<unknown>;
  };
  /** §13.2 п.4 display metadata; absent in tests that do not fake it. */
  updatePluginMetadata?(args: {
    threadId: string;
    set: { role: string; rolePack?: string };
  }): Promise<unknown>;
}

export interface DelegateDeps {
  store: DelegationStore;
  bbCli: BbCli;
  /** §58.3 п.8: one line to the task's coordinator after a project move. */
  notifyCoordinator?: (threadId: string, text: string) => Promise<void>;
  /** `bb.sdk.threads` — `spawn` creates the executor, `update`/`stop` are
   * the binding repair and the cancelled-during-dispatch cleanup. */
  threads: DelegateThreads;
  loadPolicy(): Promise<PolicyLoad>;
  /** §41.7: optional per-project policy loader; absent → `loadPolicy()`. */
  loadPolicyForProject?(
    projectId: string | null | undefined,
  ): Promise<ProjectPolicyLoad>;
  /** §41.7: optional sync per-project policy lookup for cross-project quota accounting. */
  policyForProject?(projectId: string | null | undefined): Policy | null;
  probes: ExecutorProbes;
  /** §4 r30 (в): `system.config().primaryHostId` for `new-worktree`
   * presets without an explicit `machineId`. */
  primaryHostId(): Promise<string>;
  /** ADR-0049: BB server write-once/atomic-spawn contract probe. */
  serverCapabilities?: ServerCapabilitiesProbe;
  dispatchTimeoutMs?: number;
  /** §17.3: git access for the continue-point ancestry check — without
   * it `continuePoint` falls back to the timestamp heuristic. */
  cmd?: CmdRunner;
  /** §22.2: this machine's bb hostId — the published-base check runs
   * only for a worktree on THIS host. */
  localHostId?: () => string | Promise<string>;
  /** §22.1: refresh the repo's `orchestrator-leaks.json` snapshot on
   * delegation — the executor's worktree scans staged diffs against
   * these rules from its first commit. Best-effort. */
  leaksSnapshot?: (repo: string, projectId: string) => void | Promise<void>;
  /** §2.2 + §41.9 п.4: git rules, read fresh at dispatch (per-project with global fallback). */
  gitInstructions?: (projectId?: string | null) => string | undefined;
  /** §20.2 (r33): clock override for tests. */
  now?: () => number;
  /** §49.1: retry-delay sleep override for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** §2.3 r24: parsed policy for the level→role map; absent = name rule. */
  policy?: () => Policy | null;
  /** routes the policy load marked unavailable. */
  unavailableRoutes?: () => ReadonlySet<string>;
  /** §18.1: human-facing texts — the language catalog. */
  t?: T;
  log?: { warn?: (msg: string) => void; info?: (msg: string) => void };
  workGraphMode?: WorkGraphMode | ((projectId?: string) => WorkGraphMode);
  repoRoot?: string;
  resolveRepoRoot?: (row: DelegationRow) => Promise<string | undefined>;
  project?: ResolvedProject | null;
  resolveProject?: (
    projectId: string,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
  approvalMode?:
    | "auto"
    | "manual"
    | ((projectId?: string | null) => "auto" | "manual" | null)
    | null;
  /** §64 (PLUG-648): local egress guard runtime for untrusted `public` gateways. */
  publicEgress?: PublicEgressRuntime;
  /** §64.5 п.8: the guard refused the content of a running round — the
   * watchdog fails it and reissues on a trusted route. */
  onPublicEgressDenied?: (delegationId: number) => void;
  /** §6.1 (PLUG-486): external worker pool health service for distributed `delegate`. */
  workerPoolHealth?: WorkerPoolHealth;
  /** Optional override for remote sandbox preflight probe (defaults to `createRemoteSandboxProber`). */
  probeRemoteSandbox?: (target: {
    targetHostId: string;
    projectId: string | null;
    bypassCache: boolean;
  }) => Promise<SandboxProbeResult>;
  /** Invoked when a remote delegation enters `running` so the watchdog starts checkpoints. */
  onRemoteDelegationStarted?: (row: DelegationRow) => void;
}

/**
 * Narrower deps for the post-insert steps: dispatch (§4.3), attach,
 * notifications, bypass, finalize, comment (§4.4–4.7). The watchdog's
 * reissue (§5.4) and reconcile (§7) call these without the §4.1–4.2 checks,
 * so later changes to the steps cover reissued threads too.
 */
export interface DispatchStepsDeps {
  store: DelegationStore;
  bbCli: BbCli;
  threads: DelegateDeps["threads"];
  /** §4 r30 (в): `system.config().primaryHostId` for `new-worktree`
   * presets without an explicit `machineId`. */
  primaryHostId(): Promise<string>;
  /** ADR-0049: BB server write-once/atomic-spawn contract probe. */
  serverCapabilities?: ServerCapabilitiesProbe;
  dispatchTimeoutMs?: number;
  /** §22.2: git access for the published-base check (fetch +
   * origin/<base>); absent — the preset's base passes unchanged. */
  cmd?: CmdRunner;
  /** §22.2: this machine's bb hostId — the published-base check runs
   * only for a worktree on THIS host. */
  localHostId?: () => string | Promise<string>;
  leaksSnapshot?: DelegateDeps["leaksSnapshot"];
  gitInstructions?: DelegateDeps["gitInstructions"];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** §2.3 r24: parsed policy for the level→role map; absent = name rule. */
  policy?: () => Policy | null;
  loadCurrentPolicy?: () => Promise<Policy | null>;
  /** §41.7: optional per-project policy loader for row-scoped dispatch/reissue. */
  loadPolicyForProject?: (
    projectId: string | null | undefined,
  ) => Promise<ProjectPolicyLoad>;
  /** §41.7: optional sync per-project policy lookup for cross-project quota accounting. */
  policyForProject?: (projectId: string | null | undefined) => Policy | null;
  /** routes the policy load marked unavailable — the skip/advance
   * step needs the same filter as `pickRoute`. */
  unavailableRoutes?: () => ReadonlySet<string>;
  t?: T;
  workGraphMode?: WorkGraphMode | ((projectId?: string) => WorkGraphMode);
  repoRoot?: string;
  resolveRepoRoot?: (row: DelegationRow) => Promise<string | undefined>;
  project?: ResolvedProject | null;
  resolveProject?: (
    projectId: string,
  ) => Promise<ResolvedProject | null> | ResolvedProject | null;
  approvalMode?:
    | "auto"
    | "manual"
    | ((projectId?: string | null) => "auto" | "manual" | null)
    | null;
  /** §64 (PLUG-648): local egress guard runtime for untrusted `public` gateways. */
  publicEgress?: PublicEgressRuntime;
  /** §64.5 п.8: the guard refused the content of a running round — the
   * watchdog fails it and reissues on a trusted route. */
  onPublicEgressDenied?: (delegationId: number) => void;
  /** §6.1 (PLUG-486): external worker pool health service for distributed `delegate`. */
  workerPoolHealth?: WorkerPoolHealth;
  /** Optional override for remote sandbox preflight probe (defaults to `createRemoteSandboxProber`). */
  probeRemoteSandbox?: (target: {
    targetHostId: string;
    projectId: string | null;
    bypassCache: boolean;
  }) => Promise<SandboxProbeResult>;
  /** Invoked when a remote delegation enters `running` so the watchdog starts checkpoints. */
  onRemoteDelegationStarted?: (row: DelegationRow) => void;
  log?: { warn?: (msg: string) => void; info?: (msg: string) => void };
}

export interface DispatchStepsResult {
  threadId: string | null;
  /** `cancelled` when the delegation was cancelled while dispatch ran;
   * `queued` — parked behind a busy `maxActive` route (§20.1 п.5). */
  status: "running" | "cancelled" | "queued";
  setupErrors: SetupError[];
  /** §22.2: the published-base check did not run — the localized
   * «база не проверена: <причина>» line for the delegate response. */
  baseUnchecked?: string;
  /** §20.1 п.5: routes skipped in this dispatch («пропущен X: причина»). */
  skipped?: { route: string; reason: string }[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** ADR-0049 queue/spawn CAS boundary. A live `queue-waiting` marker is
 * removed atomically immediately before the network spawn; if that CAS is
 * lost, cancellation/state ownership won and spawning is forbidden. Legacy
 * rows can carry `queued_at` without the durable marker — clearing the
 * legacy timestamp before spawn deliberately makes any later crash a
 * dispatch-unknown reconcile case rather than false pre-spawn proof. */
const leaveBusyQueueForSpawn = (
  row: DelegationRow,
  store: DelegationStore,
): "clear" | "cancelled" | "lost" => {
  const current = store.get(row.id);
  if (!current || current.status === "cancelled" ||
      store.findSetupError(current, "coordinator-cancel-pending")) return "cancelled";
  if (current.status !== "dispatching" || current.thread_id != null) return "lost";
  if (current.route !== row.route || current.preset !== row.preset ||
      current.provider !== row.provider) return "lost";
  const wasQueued = store.hasQueueClaim(row);
  if (!wasQueued && !store.hasQueueClaim(current)) return "clear";
  if (store.clearQueueWaitingForSpawn(row.id)) return "clear";
  return store.get(row.id)?.status === "cancelled" ? "cancelled" : "lost";
};

export { canonicalPresetName };

/** §20.1 п.4: the `attach` column's JSON spec — the `--attach` path
 * list and the explicit `--from` ref, inherited by reissues. */
interface AttachSpec {
  paths: string[];
  from: string | null;
}

const EMPTY_SPEC: AttachSpec = { paths: [], from: null };

function parseAttachSpec(attach: string | null | undefined): AttachSpec {
  if (!attach) return EMPTY_SPEC;
  try {
    const parsed = JSON.parse(attach) as {
      paths?: unknown;
      from?: unknown;
    };
    return {
      paths: Array.isArray(parsed?.paths)
        ? parsed.paths.filter((p): p is string => typeof p === "string")
        : [],
      from: typeof parsed?.from === "string" ? parsed.from : null,
    };
  } catch {
    return EMPTY_SPEC;
  }
}

/** §33.0: read and canonicalize the preset BEFORE admission. A missing
 * or provider-mismatched preset is a configuration refusal — it must
 * happen before a delegation row/thread/materials exist. */
export async function readPresetSnapshotForAdmission(
  bbCli: BbCli,
  presetName: string,
  t: T,
): Promise<PresetSnapshot> {
  const res = await bbCli.run(
    ["tasks", "preset", "show", presetName, "--json"],
    { timeoutMs: 15_000 },
  ).catch((e) => {
    throw new OrchestratorError(
      "needs-configuration",
      t("zl.presetMissingProvider", { preset: presetName, route: presetName }) +
        `: ${message(e)}`,
    );
  });
  if (res.exitCode !== 0 || res.timedOut) {
    throw new OrchestratorError(
      "needs-configuration",
      t("zl.presetMissingProvider", { preset: presetName, route: presetName }),
    );
  }
  let parsed: PresetShowResponse | undefined;
  try {
    parsed = JSON.parse(res.stdout.trim()) as PresetShowResponse;
  } catch {
    parsed = undefined;
  }
  const snapshot = presetSnapshotFrom(presetName, parsed?.preset);
  if (!snapshot) {
    throw new OrchestratorError(
      "needs-configuration",
      t("zl.presetMissingProvider", { preset: presetName, route: presetName }),
    );
  }
  return snapshot;
}

export function assertVerifiedPresetForRoute(
  routeName: string,
  route: PolicyRoute,
  snapshot: PresetSnapshot,
  t: T,
): void {
  if (snapshot.name !== route.preset || snapshot.providerId !== route.provider) {
    throw new OrchestratorError(
      "needs-configuration",
      t("zl.needsPreset", {
        route: routeName,
        expected: route.provider,
        preset: route.preset,
        actual: snapshot.providerId,
      }),
    );
  }
}

function throwIfZeroLeakDenied(args: {
  routeName: string;
  route: PolicyRoute;
  projectId: string | null | undefined;
  policy: Policy;
  hasUntrustedOperatorMetadata?: boolean;
  unconfirmedRepository?: boolean;
  privacy?: ZeroLeakPrivacy;
  touchesConfidentialPaths?: boolean;
  sandboxAvailable?: boolean;
  guarded?: boolean;
  guardedConfigViolation?: string | null;
  egressVerdict?: { verdict: "clean" | "redacted" | "blocked"; reasons?: readonly string[] } | null;
  publicEgressDenied?: boolean;
  egressGuardReady?: boolean;
  t: T;
}): ZeroLeakExecutionMode {
  const gate = zeroLeakGate(
    {
      route: args.route,
      routeName: args.routeName,
      projectId: args.projectId,
      policy: args.policy,
      hasUntrustedOperatorMetadata: args.hasUntrustedOperatorMetadata,
      unconfirmedRepository: args.unconfirmedRepository,
      privacy: args.privacy,
      touchesConfidentialPaths: args.touchesConfidentialPaths,
      sandboxAvailable: args.sandboxAvailable,
      guarded: args.guarded,
      guardedConfigViolation: args.guardedConfigViolation,
      egressVerdict: args.egressVerdict,
      publicEgressDenied: args.publicEgressDenied,
      egressGuardReady: args.egressGuardReady,
    },
    args.t,
  );
  if (!gate.allowed) throw gate.error;
  return gate.executionMode;
}

/** The asynchronous half of the fresh per-launch inputs, read BEFORE the
 * final policy read: the task diff (when the policy known so far declares
 * `confidentialPaths`) and, in `snapshot-sandbox` mode, a live probe. */
export interface PreparedLaunchInputs {
  privacy: ZeroLeakPrivacy;
  storedTouch: boolean;
  attachPaths: string[];
  diffs: CollectedTaskDiffs;
  sandbox: SandboxAdmission;
}

export async function prepareLaunchInputs(
  context: Pick<
    DelegationAdmissionContext,
    "privacy" | "touchesConfidentialPaths" | "attachPaths" | "diffs"
  >,
  policyHint: Pick<Policy, "confidentialPaths" | "routes" | "publicEgress"> | null | undefined,
  deps: {
    store: DelegationStore;
    cmd?: CmdRunner;
    now?: () => number;
    localHostId?: () => string | Promise<string>;
  },
  /** Zero-Leak §3.2 п.1 / Б4: the launch host the live probe must verify. */
  target?: SandboxProbeTarget | null,
): Promise<PreparedLaunchInputs> {
  const hasGuardedGateways = (policyHint?.publicEgress?.gateways?.length ?? 0) > 0;
  const localHostId =
    (zeroLeakSandboxImplemented() || hasGuardedGateways) && target?.targetHostId && deps.localHostId
      ? await Promise.resolve(deps.localHostId()).catch(() => undefined)
      : undefined;
  return {
    privacy: context.privacy ?? "normal",
    storedTouch: context.touchesConfidentialPaths === true,
    attachPaths: context.attachPaths ?? [],
    // Skipped only when the known policy declares no confidential path and no guarded gateways.
    diffs: await collectTaskDiffs(deps.cmd, context.diffs ?? [], {
      skip: policyHint != null && !(policyHint.confidentialPaths ?? []).length && !hasGuardedGateways,
    }),
    sandbox: await sandboxAdmission(deps.store, policyHint, {
      ...(hasGuardedGateways ? { implemented: true } : {}),
      now: deps.now,
      target,
      ...(localHostId !== undefined ? { localHostId } : {}),
    }),
  };
}

/** The synchronous half, evaluated on the policy read right before the
 * gate (same turn as the refusal): the confidential touch under the
 * CURRENT `confidentialPaths` and, for a public route, the live probe of
 * this decision plus no `sandbox` hold on the route. */
export function finishLaunchInputs(
  prepared: PreparedLaunchInputs,
  policy: Pick<Policy, "confidentialPaths"> | null | undefined,
  routeName: string,
  route?: Pick<PolicyRoute, "provider" | "trust"> | null,
): { privacy: ZeroLeakPrivacy; touchesConfidentialPaths: boolean; sandboxAvailable: boolean } {
  const isPublic = !route || effectiveRouteTrust(route).trust === "public";
  return {
    privacy: prepared.privacy,
    touchesConfidentialPaths: touchesFromCollected(prepared.diffs, {
      confidentialPaths: policy?.confidentialPaths,
      paths: prepared.attachPaths,
      storedTouch: prepared.storedTouch,
    }),
    sandboxAvailable: isPublic && prepared.sandbox.available(routeName),
  };
}

/** §33.0 п.3 / Zero-Leak §3.2 п.3: the FRESH per-launch zero-leak inputs
 * of a stored delegation — privacy, the confidential touch recomputed
 * under the CURRENT policy over the stored/declared paths AND the task
 * diff (fail-closed when a declared diff cannot be read), and — only in
 * `snapshot-sandbox` mode — a live `probeSandbox()` plus the absence of a
 * `sandbox` hold on the route. */
export async function launchZeroLeakInputs(
  context: Pick<
    DelegationAdmissionContext,
    "privacy" | "touchesConfidentialPaths" | "attachPaths" | "diffs"
  >,
  policy: Pick<Policy, "confidentialPaths" | "routes" | "publicEgress"> | null | undefined,
  deps: { store: DelegationStore; cmd?: CmdRunner; now?: () => number },
  routeName: string,
  route?: Pick<PolicyRoute, "provider" | "trust"> | null,
): Promise<{ privacy: ZeroLeakPrivacy; touchesConfidentialPaths: boolean; sandboxAvailable: boolean }> {
  const prepared = await prepareLaunchInputs(context, policy, deps);
  return finishLaunchInputs(prepared, policy, routeName, route);
}

/** Privacy and the fresh confidential touch of a stored delegation row
 * (its paths and task diff) — no sandbox probe. */
export async function rowLaunchTouch(
  row: DelegationRow | null | undefined,
  policy: Pick<Policy, "confidentialPaths"> | null | undefined,
  deps: TouchDeps,
): Promise<{ privacy: ZeroLeakPrivacy; touchesConfidentialPaths: boolean }> {
  if (!row) return { privacy: "normal", touchesConfidentialPaths: false };
  const stored = storedLaunchContext(row);
  return {
    privacy: stored.privacy,
    touchesConfidentialPaths: await resolveTouchesConfidentialPaths({
      confidentialPaths: policy?.confidentialPaths,
      paths: stored.attachPaths,
      storedTouch: stored.touchesConfidentialPaths,
      diffs: await taskBranchDiffSources(row, deps),
      cmd: deps.cmd,
    }),
  };
}

/** The asynchronous half for a launch tied to a stored delegation row
 * (or none — a helper of a coordinator): the row's privacy, stored and
 * declared paths, its task diff and (snapshot-sandbox) a live probe. */
export async function rowPrepareLaunchInputs(
  row: DelegationRow | null | undefined,
  policyHint: Pick<Policy, "confidentialPaths" | "routes"> | null | undefined,
  deps: TouchDeps & { now?: () => number },
  target?: SandboxProbeTarget | null,
): Promise<PreparedLaunchInputs> {
  const context = row
    ? { ...storedLaunchContext(row), diffs: await taskBranchDiffSources(row, deps) }
    : {};
  return prepareLaunchInputs(context, policyHint, deps, target);
}

/** orchestrator-release §2 r10 п.4: the release-auditor thread is
 * parent-muted BY CONTRACT — `off` is its expected mode, `auto` every
 * other delegation's. */
export const RELEASE_AUDIT_LEVEL = "release-audit";
export const expectedParentNotify = (level: string): "off" | "auto" =>
  level === RELEASE_AUDIT_LEVEL ? "off" : "auto";

/** bb task keys look like `PLUG-129`; anything else is resolved as a ULID. */
const TASK_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/;

function limitedSpecReviewPaths(paths: string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return `${shown}${paths.length > 3 ? ", …" : ""}`;
}

function specReviewInvalidRangeError(args: {
  taskKey: string;
  reason: string;
  detail: string;
  baseSha?: string;
  headSha?: string;
  rangeResult?: SpecReviewRangeResult;
  nextCommand?: string;
  hint?: string;
}): OrchestratorError {
  const range = args.baseSha && args.headSha
    ? ` диапазона ${args.baseSha}..${args.headSha}`
    : "";
  const orderedBlocking = args.rangeResult
    ? [...new Set([...args.rangeResult.codePaths, ...args.rangeResult.blockingPaths])]
    : [];
  const hint = args.hint ?? args.nextCommand ?? (args.reason === "blocking-paths" || args.reason === "no-spec-files"
    ? `подготовь чистый документационный диапазон только с нормативной спецификацией/ADR; при необходимости выпусти отдельный коммит спецификации: bb orchestrator delegate ${args.taskKey} --level spec`
    : `передай существующие коммиты одного репозитория в --base-sha и --from; диапазон обязан содержать нормативные файлы спецификации/ADR и не содержать код`);
  const blockingDetail = orderedBlocking.length
    ? `; блокирующие пути: ${limitedSpecReviewPaths(
        orderedBlocking.map((p) =>
          args.rangeResult?.blockingReasons?.[p]
            ? `${p} (${args.rangeResult.blockingReasons[p]})`
            : p,
        ),
      )}`
    : "";
  const gitDetail = args.reason === "git-error"
    ? "; ошибка Git при проверке диапазона"
    : "";
  const missingBaseDetail = !args.baseSha && args.reason === "missing-range-input"
    ? "; baseSha отсутствует"
    : "";
  return new OrchestratorError(
    "spec-review-invalid-range",
    `spec-review-invalid-range: ревью спецификации по задаче ${args.taskKey} отклонено (${args.reason}) при проверке${range}: ${args.detail}${blockingDetail}${gitDetail}${missingBaseDetail}`,
    hint,
    {
      reason: args.reason,
      ...(args.nextCommand ? { nextCommand: args.nextCommand } : {}),
      ...(args.rangeResult
        ? {
            rangeReason: args.rangeResult.reason,
            blockingPaths: args.rangeResult.blockingPaths,
            ...(args.rangeResult.blockingReasons
              ? { blockingReasons: args.rangeResult.blockingReasons }
              : {}),
            codePaths: args.rangeResult.codePaths,
            specPaths: args.rangeResult.specPaths,
            companionDocPaths: args.rangeResult.companionDocPaths,
            shownBlockingPaths: orderedBlocking.slice(0, 3),
          }
        : {}),
    },
  );
}

/** §37.2: refuse `remote-empty` before any side effect when the task's
 * repository has a configured but provably empty `origin`. Local
 * remote-tracking refs prove a non-empty remote cheaply (no network);
 * only a copy without any `refs/remotes/origin/*` asks `ls-remote`.
 * `unknown`/`no-origin`/`has-heads` pass — the later base checks keep
 * their own refusals. */
async function refuseOnEmptyOrigin(
  cmd: CmdRunner | undefined,
  repoRoot: string | undefined,
  t: T,
): Promise<void> {
  if (!cmd || !repoRoot) return;
  try {
    const refs = await cmd.run(
      "git",
      ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/origin/"],
      { cwd: repoRoot, timeoutMs: 15_000 },
    );
    if (refs.exitCode !== 0 || refs.timedOut || refs.stdout.trim()) return;
  } catch {
    return;
  }
  // Every git call of the probe runs IN the task's repository (cwd as
  // well as `-C`) — never in the coordinator's checkout.
  const scoped: CmdRunner = {
    run: (file, args, opts) => cmd.run(file, args, { ...opts, cwd: opts?.cwd ?? repoRoot }),
  };
  const probe = await probeRemoteEmpty(scoped, repoRoot).catch(
    () => ({ state: "unknown" }) as const,
  );
  if (probe.state === "empty") {
    throw new OrchestratorError(
      "remote-empty",
      t("remoteEmpty.message"),
      t("remoteEmpty.hint"),
    );
  }
}

export type DelegateRolePack = ResolvedRolePack & {
  revision: RolePackRevisionRow;
};

export interface DelegatePlan {
  taskKey: string;
  projectId: string | null;
  /** `projectId` was named by the caller (merge autofix), not settled. */
  projectExplicit?: boolean;
  linkedTaskProjectId: string;
  confirmedProject: ConfirmedTaskProject;
  load: PolicyLoad & Partial<ProjectPolicyLoad>;
  policy: Policy;
  level: string;
  levelNote?: string;
  pack: DelegateRolePack | null;
  packSource: "flag" | "policy" | null;
}

/** custom-roles §12.1 п.4 шаг 2а: the caller-authority check without the
 * legacy lazy `none` write. Same refusal codes/texts as runDelegate r1.0. */
export function assertCallerMayDelegate(
  caller: ThreadFacts,
  probes: ExecutorProbes,
  t: T = T_RU,
): void {
  const cleanProbes: ExecutorProbes = { ...probes, writeRole: undefined };
  if (isCoordinator(caller, cleanProbes)) return;
  const effective = effectiveRoleId(caller, cleanProbes);
  if (
    effective === NO_ROLE ||
    (effective === undefined && isR33NewThread(caller, cleanProbes))
  ) {
    throw new OrchestratorError(
      "no-role",
      `thread ${caller.threadId} has no orchestrator role`,
      "a role is assigned on the thread's first message — or pick one in the new-chat window",
    );
  }
  throw new OrchestratorError(
    "not-a-coordinator",
    t("del.notCoordinator", { threadId: caller.threadId }),
    t("del.notCoordinatorHint"),
  );
}

function resolvePinnedPack(
  store: DelegationStore,
  packId: string,
  projectId: string | null,
  hint: string,
): DelegateRolePack {
  const normalized = normalizeRolePackArg(packId);
  const found = resolveRolePack(store, normalized, projectId);
  const revision = found ? store.rolePackRevision(found.revId) : undefined;
  if (!found || !revision) {
    throw new OrchestratorError(
      "role-pack-not-found",
      `role pack "${packId}" was not found`,
      hint,
    );
  }
  if (found.extends === "orchestrator") {
    throw new OrchestratorError(
      "role-cannot-be-delegated",
      `role pack "${found.packId}" extends orchestrator and cannot be delegated`,
      "choose a pack extending executor, auditor, researcher or architect",
    );
  }
  return { ...found, revision };
}

const levelMismatch = (level: string, levelRoleId: string, ext: string): OrchestratorError =>
  new OrchestratorError(
    "role-level-mismatch",
    `role-level-mismatch: level "${level}" has role "${levelRoleId}", but the pack extends "${ext}"`,
    "choose a level whose role matches the pack archetype",
  );

/** custom-roles §12.1 п.3 steps 5–9 over already loaded inputs. */
export function resolveDelegateRolePack(input: {
  store: DelegationStore;
  policy: Policy;
  projectId: string | null;
  level?: string;
  role?: string;
  reviewMap: (level: string) => { level: string; note?: string };
}): {
  level: string;
  levelNote?: string;
  pack: DelegateRolePack | null;
  packSource: "flag" | "policy" | null;
} {
  const { store, policy, projectId } = input;
  let pack: DelegateRolePack | null = null;
  let packSource: "flag" | "policy" | null = null;
  if (input.role !== undefined) {
    pack = resolvePinnedPack(
      store,
      input.role,
      projectId,
      "see bb orchestrator role list",
    );
    packSource = "flag";
  }
  let sourceLevel = input.level;
  if (!sourceLevel) {
    if (!pack) {
      throw new OrchestratorError("invalid-arguments", T_RU("cli.delegateUsage"));
    }
    const preferred = pack.revision.default_level;
    if (preferred && Object.prototype.hasOwnProperty.call(policy.levels, preferred)) {
      sourceLevel = preferred;
    } else {
      sourceLevel = Object.keys(policy.levels).find(
        (name) => name !== "release-audit" && roleForLevel(name, policy) === pack!.extends,
      );
    }
    if (!sourceLevel) {
      throw new OrchestratorError(
        "role-no-matching-level",
        `role-no-matching-level: no policy level except release-audit matches archetype "${pack.extends}"`,
        "pass --level explicitly or add a matching level to the policy",
      );
    }
  }
  const mapped = input.reviewMap(sourceLevel);
  const finalLevel = mapped.level;
  if (!pack) {
    const policyPack = policy.levels[finalLevel]?.rolePack;
    if (policyPack) {
      pack = resolvePinnedPack(
        store,
        policyPack,
        projectId,
        `fix policy.levels.${finalLevel}.rolePack or install the pack`,
      );
      packSource = "policy";
    }
  }
  if (!pack) {
    return { level: finalLevel, levelNote: mapped.note, pack: null, packSource: null };
  }
  if (finalLevel === "release-audit") throw levelMismatch(finalLevel, "release-auditor", pack.extends);
  if (!Object.prototype.hasOwnProperty.call(policy.levels, finalLevel)) {
    throw new OrchestratorError(
      "unknown-level",
      `level "${finalLevel}" is not in the policy`,
      `levels: ${Object.keys(policy.levels).join(", ")}`,
    );
  }
  const actual = roleForLevel(finalLevel, policy);
  if (actual !== pack.extends) throw levelMismatch(finalLevel, actual, pack.extends);
  return { level: finalLevel, levelNote: mapped.note, pack, packSource };
}

/** custom-roles §12.1 п.3 + §49.2: canonical task → project → policy → pack/level. */
export async function resolveDelegatePlan(
  params: DelegateParams,
  deps: Pick<
    DelegateDeps,
    | "store"
    | "bbCli"
    | "loadPolicy"
    | "loadPolicyForProject"
    | "notifyCoordinator"
    | "t"
    | "log"
    | "now"
    | "sleep"
  >,
): Promise<DelegatePlan> {
  const t = deps.t ?? T_RU;
  const { store, bbCli } = deps;
  if (!params.level && !params.role) {
    throw new OrchestratorError("invalid-arguments", t("cli.delegateUsage"));
  }
  const confirmedProject =
    params.confirmedProject ??
    (await confirmTaskProjectOrThrow(bbCli, params.taskKey, {
      store,
      caller: "delegate",
      log: deps.log,
      now: deps.now,
      sleep: deps.sleep,
      t,
    }));
  const taskKey = confirmedProject.taskKey;
  if (!params.projectSettled) {
    await settleTaskProject(deps, { taskKey, caller: "delegate", outcome: confirmedProject });
  }

  const working = workingTaskProject(store, taskKey, confirmedProject, {
    explicitProjectId: params.projectId,
    includeDelegations: true,
    callerProjectId: params.caller.projectId,
  });
  const projectId: string | null = working.projectId;
  const linkedTaskProjectId =
    confirmedProject.status === "confirmed" ? confirmedProject.projectId : "";
  if (
    working.source === "explicit" &&
    working.mismatched &&
    !isTaskProjectMismatch(taskQueueProjectId(working.taskRow), linkedTaskProjectId)
  ) {
    // §49.2 п.7 + §49.3 п.1а: one mismatch warning per operation, noting closed
    // public routes. A postponed move (§58.2) has already logged its own.
    deps.log?.warn?.(formatProjectMismatchWarning(taskKey, projectId!, linkedTaskProjectId));
  }

  const load = deps.loadPolicyForProject
    ? await deps.loadPolicyForProject(projectId)
    : await deps.loadPolicy();
  const policy = load.policy;
  if (!policy) throw policyLoadRefusalError(load, t);
  if (params.route && params.preset) {
    throw new OrchestratorError(
      "incompatible-flags",
      t("del.routePresetConflict"),
      t("del.routePresetHint"),
    );
  }
  const reviewMap = (source: string): { level: string; note?: string } => {
    let level = source;
    let note: string | undefined;
    if (level === "review" && policy.reviewByLevel && !params.route && !params.preset) {
      const latestExec = store
        .delegationsByTask(taskKey)
        .find((r) => roleForLevel(r.level, policy) === "executor");
      if (latestExec) {
        const mapped = policy.reviewByLevel[latestExec.level] ?? "review";
        if (mapped !== "review") {
          note = t("del.levelNote", { mapped, level: latestExec.level });
        }
        level = mapped;
      }
    }
    return { level, note };
  };
  const rp = resolveDelegateRolePack({
    store,
    policy,
    projectId,
    level: params.level,
    role: params.role,
    reviewMap,
  });
  return {
    taskKey,
    projectId,
    projectExplicit: working.source === "explicit",
    linkedTaskProjectId,
    confirmedProject,
    load,
    policy,
    level: rp.level,
    levelNote: rp.levelNote,
    pack: rp.pack,
    packSource: rp.packSource,
  };
}

/** custom-roles §12.1 п.5: resolve the immutable round anchor and trusted
 * target before inserting the delegation row. */
export async function resolveRolePackPin(input: {
  pack: DelegateRolePack;
  projectId: string | null;
  from?: string | null;
  baseBranch?: string | null;
}, deps: Pick<DelegateDeps, "cmd" | "repoRoot" | "bbCli">): Promise<{
  packId: string;
  rev: number;
  baseSha: string;
  targetUrl: string | null;
  targetBranch: string | null;
}> {
  const fail = (): never => {
    throw new OrchestratorError(
      "role-pack-base-unresolved",
      `role-pack-base-unresolved: cannot resolve the immutable base commit for pack "${input.pack.packId}"`,
      "ensure the repository and the start commit exist, then retry the delegation",
    );
  };
  if (!deps.cmd || !deps.repoRoot) fail();
  const pinCmd = deps.cmd;
  const pinRepoRoot = deps.repoRoot as string;
  let ref = input.from ?? undefined;
  if (!ref) {
    try {
      ref = await resolveExecutorBaseSha({
        cmd: pinCmd,
        repoRoot: pinRepoRoot,
        baseBranch: input.baseBranch ?? "main",
      });
    } catch {
      fail();
    }
  }
  if (!ref) fail();
  let sha = "";
  try {
    const r = await deps.cmd!.run(
      "git",
      ["rev-parse", "--verify", `${ref}^{commit}`],
      { cwd: pinRepoRoot, timeoutMs: 30_000 },
    );
    sha = r.stdout.trim();
    if (r.exitCode !== 0 || r.timedOut || !/^[0-9a-f]{40}$/i.test(sha)) fail();
  } catch {
    fail();
  }
  const target = await resolveRolePackTarget(
    { projectId: input.projectId, baseBranch: input.baseBranch ?? "main" },
    { bbCli: deps.bbCli },
  );
  return {
    packId: input.pack.packId,
    rev: input.pack.revId,
    baseSha: sha,
    targetUrl: target.url,
    targetBranch: target.branch,
  };
}

/** §50.1 п.2 (PLUG-608): the full SHA of the base at dispatch time; null
 * when it cannot be resolved — the round then goes out without the key. */
async function resolveDispatchBase(
  ref: string,
  deps: Pick<DelegateDeps, "cmd" | "repoRoot" | "log">,
): Promise<string | null> {
  if (SHA40_RE.test(ref)) return ref;
  let reason = "git runner or repository root is unavailable";
  if (deps.cmd && deps.repoRoot) {
    try {
      const res = await deps.cmd.run(
        "git",
        ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        { cwd: deps.repoRoot },
      );
      const sha = res.stdout.trim();
      if (res.exitCode === 0 && SHA40_RE.test(sha)) return sha;
      reason = res.stderr.trim() || `git rev-parse exit ${res.exitCode}`;
    } catch (e) {
      reason = message(e);
    }
  }
  deps.log?.warn?.(`orchestrator: continue base ${ref} is not resolved: ${reason}`);
  return null;
}

export async function runDelegate(
  params: DelegateParams,
  deps: DelegateDeps,
): Promise<DelegateResult> {
  const t = deps.t ?? T_RU;
  const { store, bbCli } = deps;

  await requireServerMetadataContracts(deps.serverCapabilities);

  // Caller gate (§4): the legacy lazy correction still happens here for
  // calls that entered runDelegate directly (without a server-side plan);
  // the authority check itself is the pure Wave-2 function.
  effectiveRoleId(params.caller, deps.probes);
  assertCallerMayDelegate(params.caller, deps.probes, t);

  // custom-roles §12.1: one plan per dispatch. Server handlers pass the
  // plan they already authorized and graph-checked; direct/legacy callers
  // compute it here in exactly the same order as r1.0.
  const delegatePlan = params.plan ?? (await resolveDelegatePlan(params, deps));
  const confirmedProject = params.confirmedProject ?? delegatePlan.confirmedProject;
  const taskKey = delegatePlan.taskKey;
  const linkedTaskProjectId = delegatePlan.linkedTaskProjectId;
  const effectiveProjectId: string | null = delegatePlan.projectId;
  const load = delegatePlan.load;
  const policy = delegatePlan.policy;
  const level = delegatePlan.level;
  const levelNote = delegatePlan.levelNote;
  const delegateRolePack = delegatePlan.pack;

  // §17.3 (мелко 3): the release pipeline alone assigns `release-audit`
  // — a coordinator must not mint a release auditor by hand.
  if (level === "release-audit") {
    throw new OrchestratorError(
      "level-forbidden",
      t("del.levelForbidden"),
      t("del.levelForbiddenHint"),
    );
  }

  // §6: `--from` picks the continuation point, `--fresh` drops it — never
  // both; the silent precedence hid caller mistakes (PLUG-176). The check
  // precedes the limits so a mis-flagged call fails on its own error even
  // when the task is already at the cap.
  if (params.from && params.fresh) {
    throw new OrchestratorError(
      "incompatible-flags",
      t("del.fromFreshConflict"),
      t("del.fromFreshHint"),
    );
  }

  // §20.1 п.4: `--attach` paths are repo-relative — no absolute paths,
  // no `..`, no NUL.
  for (const path of params.attach ?? []) {
    if (
      !path ||
      path.startsWith("/") ||
      path.includes("..") ||
      path.includes("\u0000") ||
      path.endsWith("/")
    ) {
      throw new OrchestratorError(
        "invalid-arguments",
        `attach-invalid: ${path}`,
      );
    }
  }

  // §17.3: the continuation point is read before admission — the task
  // branch it names is part of the task's files (Zero-Leak §3.2 п.3).
  let continueFrom = params.fresh
    ? null
    : (params.from ??
      (await store.continuePoint(
        taskKey,
        // no git access (tests, odd embedders) → the timestamp heuristic
        deps.cmd
          ? async (repoPath, a, b) => {
              const r = await deps.cmd!.run(
                "git",
                ["-C", repoPath, "merge-base", "--is-ancestor", a, b],
                { timeoutMs: 30_000 },
              );
              return r.exitCode === 0;
            }
          : undefined,
      )) ?? null);

  // §33.0 п.3 / Zero-Leak §3.2 п.3: `--privacy` and the confidential touch
  // of the `--attach` paths AND the files changed on the task branch
  // (fail-closed when that diff cannot be read). In `snapshot-sandbox`
  // mode a live preflight runs for this decision (no cache).
  const privacy = parseZeroLeakPrivacy(params.privacy);
  const touchesConfidentialPaths = await resolveTouchesConfidentialPaths({
    storedTouch: params.graphTouchesConfidentialPaths,
    confidentialPaths: policy.confidentialPaths,
    paths: params.attach ?? [],
    // Both declared bounds (`--base-sha`/`--head-sha`, spec_review range)
    // are diffed exactly; the task branch tip is diffed too when it differs.
    diffs: taskDiffSourcesFor({
      repoRoot: deps.repoRoot ?? null,
      base: params.baseSha ?? null,
      head: params.headSha ?? null,
      taskHead: continueFrom ?? store.latestResultByTask?.(taskKey)?.result_sha ?? null,
    }),
    cmd: deps.cmd,
  });
  const sandbox = await sandboxAdmission(store, policy, { now: deps.now });
  const hasGuardedGateways = (policy.publicEgress?.gateways?.length ?? 0) > 0;
  const guardedSandbox = hasGuardedGateways
    ? await sandboxAdmission(store, policy, { implemented: true, now: deps.now })
    : sandbox;
  const guardedReadyByGateway = new Map<string, boolean>();
  if (hasGuardedGateways) {
    for (const gw of policy.publicEgress!.gateways) {
      if (deps.publicEgress) {
        const check = await deps.publicEgress.checkRouteReady(gw);
        guardedReadyByGateway.set(gw, check.ok);
      } else {
        guardedReadyByGateway.set(gw, false);
      }
    }
  }
  const previousTaskDelegations = store.delegationsByTask(taskKey);
  const taskChainPublicDenied = previousTaskDelegations.some((r) => isPublicEgressDenied(r.attach));
  let assessedPublicPacket: AssessPublicPacketResult | null = null;
  let publicEgressHeaderNote: string | undefined;

  const held = store.heldGroups(Date.now(), sandbox.holdScope);
  const role = delegateRolePack?.extends ?? roleForLevel(level, policy);
  let taskRow = store.getTask?.(taskKey);

  // §37.2: an empty `origin` refuses `remote-empty` for EVERY role
  // (spec, auditor, executor, noCode) before `store.insert` and the
  // spawn — never a `dispatching` row left behind by the base check.
  await refuseOnEmptyOrigin(deps.cmd, deps.repoRoot, t);

  // PLUG-480 §31.9 п.6.2: repair a stuck amendment before any base check.
  // Only `--level spec`, explicit `--kind spec_review`, and auto-detected
  // `spec_review` trigger auto-recovery; ordinary code reviews never do.
  // Refusal happens before store.insert/spawn below.
  const delegateProjectId = effectiveProjectId ?? undefined;
  const delegateGraphMode = typeof deps.workGraphMode === "function"
    ? deps.workGraphMode(delegateProjectId)
    : deps.workGraphMode;
  const canRecoverSpecAmend = Boolean(
    taskRow && deps.cmd && deps.repoRoot && delegateGraphMode && delegateGraphMode !== "off",
  );
  let taskPayload = delegatePayloadObject(taskRow?.payload);
  let preSpecAmendSha =
    typeof taskPayload.pre_spec_amend_sha === "string" ? taskPayload.pre_spec_amend_sha : null;
  let specAmendAutoRecovered = false;
  const runSpecAmendAutoRecovery = async (): Promise<void> => {
    if (specAmendAutoRecovered || !canRecoverSpecAmend || !taskRow) return;
    specAmendAutoRecovered = true;
    const recovery = await recoverSpecAmendState(
      {
        store,
        cmd: deps.cmd!,
        repoRoot: deps.repoRoot!,
        policy,
        mode: delegateGraphMode === "strict" ? "strict" : "shadow",
        now: deps.now,
      },
      taskRow,
      { actor: `delegate:${params.caller.threadId}` },
    );
    if (!recovery.ok) {
      throw new OrchestratorError(
        recovery.reason,
        `${recovery.reason}: ${recovery.nextStep}`,
        recovery.nextCommand,
        recovery.candidates ? { candidates: recovery.candidates } : undefined,
      );
    }
    taskRow = recovery.task;
    taskPayload = delegatePayloadObject(taskRow?.payload);
    preSpecAmendSha =
      typeof taskPayload.pre_spec_amend_sha === "string" ? taskPayload.pre_spec_amend_sha : null;
  };
  if (isSpecLevel(policy, level)) {
    await runSpecAmendAutoRecovery();
  }
  // PLUG-480 review: evidence survives in task_spec_contracts/delegations even
  // when replant lost task_queue.  Use a synthetic read-only view for the same
  // opening gate instead of treating the first shadow adoption as pre-code.
  // §31.9 PLUG-480 п.3.3 applies only with an active work graph (shadow /
  // strict) and an accepted contract S1; graph mode `off` keeps r33 (§32.1)
  // behaviour untouched — no opening probe and no git-error refusal.
  const specAmendGraphActive = Boolean(delegateGraphMode && delegateGraphMode !== "off");
  const specOpeningApplies = specAmendGraphActive && isSpecLevel(policy, level) && !preSpecAmendSha;
  const specPostCodeEvidence = specOpeningApplies
    ? collectSpecPostCodeEvidence(store, taskKey, policy, taskRow)
    : null;
  const synthesizedSpecEvidence = specOpeningApplies && !taskRow && specPostCodeEvidence?.anyEvidence
    ? synthesizeSpecEvidenceTask(store, taskKey, {
        policy,
        projectId: effectiveProjectId,
        coordinatorThreadId: params.caller.threadId,
      })
    : null;
  const specOpeningTask = specOpeningApplies ? taskRow ?? synthesizedSpecEvidence?.task ?? null : null;
  const specOpeningBaseline = specOpeningTask
    ? resolveSpecAmendBaselineSha(store, specOpeningTask)
    : null;
  if (specOpeningTask && specOpeningBaseline && (!deps.cmd || !deps.repoRoot)) {
    throw new OrchestratorError(
      "git-error",
      `git-error: невозможно проверить post-code evidence задачи ${taskKey}: git runner или корень репозитория недоступен; раздача отклонена до записи`,
      "Восстанови контекст репозитория проекта и повтори раздачу; задача не была передана исполнителю",
    );
  }
  const specAmendAmbiguousError = (candidates: string[] | undefined): OrchestratorError => {
    const list = candidates ?? [];
    const recoverCommands = list.map(
      (sha) => `bb orchestrator recover-spec-amend ${taskKey} --code-tip ${sha}`,
    );
    const enqueuePrefix = taskRow ? "" : `bb orchestrator enqueue ${taskKey}, затем `;
    const choice = recoverCommands.length
      ? `; выбери проверенную вершину (новейшие первыми): ${enqueuePrefix}${recoverCommands.join("; ")}`
      : "";
    return new OrchestratorError(
      "spec-amend-code-tip-ambiguous",
      `spec-amend-code-tip-ambiguous: у задачи ${taskKey} расходящиеся завершённые кодовые вершины${list.length ? ` ${list.join(", ")}` : ""}${choice}`,
      recoverCommands.length ? `${enqueuePrefix}${recoverCommands.join("; ")}` : undefined,
      { candidates: list },
    );
  };
  if (isSpecLevel(policy, level) && preSpecAmendSha) {
    if (params.fresh) {
      const fallback = await resolveSpecAmendBase(store, deps.cmd, deps.repoRoot, taskRow!, null, policy);
      const base = fallback.ok ? fallback.baseSha : preSpecAmendSha;
      throw new OrchestratorError(
        "spec-amend-base-mismatch",
        `spec-amend-base-mismatch: --fresh запрещён в цикле правки спецификации после кода; база должна сохранить кодовую вершину. Используй: bb orchestrator delegate ${taskKey} --level spec --from ${base}`,
      );
    }
    const amendBase = await resolveSpecAmendBase(store, deps.cmd, deps.repoRoot, taskRow!, params.from ?? null, policy);
    if (!amendBase.ok) {
      throw new OrchestratorError(
        "spec-amend-base-mismatch",
        `spec-amend-base-mismatch: ${amendBase.detail}. Используй: bb orchestrator delegate ${taskKey} --level spec --from ${amendBase.baseSha}`,
      );
    }
    continueFrom = amendBase.baseSha;
  } else if (specOpeningTask && specOpeningBaseline && deps.cmd && deps.repoRoot) {
    // PLUG-480 §31.9 п.3.3: without an open cycle a spec writer may still be
    // post-code whenever an accepted contract S1 and a proven code tip C exist.
    // Always prove C first: without C pre-code PLUG-441 rules stay untouched.
    const baseline = specOpeningBaseline;
    const tip = await findVerifiedCodeTip(
      store,
      deps.cmd,
      deps.repoRoot,
      specOpeningTask,
      policy,
      { baselineSha: baseline },
    );
    if (!tip.ok) {
      if (tip.reason === "ambiguous") {
        throw specAmendAmbiguousError(tip.candidates);
      }
      throw new OrchestratorError(
        "spec-amend-base-mismatch",
        `spec-amend-base-mismatch: git-error при поиске доказанной кодовой вершины; раздача отклонена до записи`,
      );
    }
    if (tip.sha) {
      const provenCodeTip = tip.sha;
      if (params.fresh) {
        throw new OrchestratorError(
          "spec-amend-base-mismatch",
          `spec-amend-base-mismatch: --fresh запрещён при наличии доказанной кодовой вершины после принятой спецификации. Используй: bb orchestrator delegate ${taskKey} --level spec --from ${provenCodeTip}`,
        );
      }
      const candidateForCheck = params.from ?? continueFrom;
      if (!candidateForCheck) {
        continueFrom = provenCodeTip;
      } else {
        let resolvedBase = "";
        let resolveGitError = false;
        try {
          const rev = await deps.cmd.run(
            "git",
            ["rev-parse", "-q", "--verify", `${candidateForCheck}^{commit}`],
            { cwd: deps.repoRoot },
          );
          if (rev.timedOut || (rev.exitCode !== 0 && rev.exitCode !== 1)) {
            resolveGitError = true;
          } else if (rev.exitCode === 0 && rev.stdout.trim().length === 40) {
            resolvedBase = rev.stdout.trim();
          }
        } catch {
          resolveGitError = true;
        }
        if (resolveGitError) {
          throw new OrchestratorError(
            "spec-amend-base-mismatch",
            `spec-amend-base-mismatch: git-error при проверке базы ${candidateForCheck}; раздача отклонена до записи`,
          );
        }
        if (!resolvedBase) {
          if (!params.from) {
            continueFrom = provenCodeTip;
          } else {
            throw new OrchestratorError(
              "spec-amend-base-mismatch",
              `spec-amend-base-mismatch: база ${candidateForCheck} не является коммитом. Используй: bb orchestrator delegate ${taskKey} --level spec --from ${provenCodeTip}`,
            );
          }
        } else {
          const admissible = await isAdmissibleAmendBase(
            store,
            deps.cmd,
            deps.repoRoot,
            specOpeningTask,
            policy,
            resolvedBase,
            { baselineSha: baseline, codeTip: provenCodeTip },
          );
          if (!admissible.ok) {
            if (admissible.reason === "ambiguous") {
              throw specAmendAmbiguousError(admissible.candidates);
            }
            throw new OrchestratorError(
              "spec-amend-base-mismatch",
              `spec-amend-base-mismatch: git-error при проверке базы правки спецификации; раздача отклонена до записи`,
            );
          }
          if (!admissible.admissible) {
            if (!params.from) {
              continueFrom = provenCodeTip;
            } else {
              throw new OrchestratorError(
                "spec-amend-base-mismatch",
                `spec-amend-base-mismatch: база ${resolvedBase} не содержит доказанную кодовую вершину ${provenCodeTip} или содержит код поверх неё. Используй: bb orchestrator delegate ${taskKey} --level spec --from ${provenCodeTip}`,
              );
            }
          } else {
            continueFrom = resolvedBase;
          }
        }
      }
    }
  } else if (
    role === "executor" &&
    !params.from &&
    !params.fresh &&
    typeof taskPayload.spec_amend_aborted_base_sha === "string"
  ) {
    // PLUG-432: after abortSpecAmend the next code pass continues from the
    // pre-amendment code tip, ignoring the rejected docs commit.
    continueFrom = taskPayload.spec_amend_aborted_base_sha;
  }

  // §5.4 (r34.75, PLUG-594): the call's instructions plus the optional
  // `design_check_packet` (§34.6) — `attach.dispatch_instructions` for every
  // reissue and retry, and the same parts of the public packet (§64.3 п.1).
  const designCheckPacket = designCheckPacketOf(taskRow);
  const dispatchInstructions =
    [params.instructions, designCheckPacket]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join("\n\n") || undefined;
  const isNoCodeRun = Boolean(
    params.noCode ||
      role === "auditor" || role === "researcher" || role === "architect" ||
      taskRow?.node === "design" || taskRow?.node === "design_check",
  );
  /** §64.3 п.6: once per delegation, when the choice reaches a guarded route. */
  const runPublicPacketAssessment = async (): Promise<AssessPublicPacketResult> => {
    if (assessedPublicPacket) return assessedPublicPacket;
    const diffs = await collectTaskDiffs(deps.cmd, taskDiffSourcesFor({
      repoRoot: deps.repoRoot ?? null,
      base: params.baseSha ?? null,
      head: params.headSha ?? null,
      taskHead: continueFrom ?? store.latestResultByTask?.(taskKey)?.result_sha ?? null,
    }));
    assessedPublicPacket = await assessTaskPacket(
      {
        taskKey,
        instructions: dispatchInstructions,
        savedPaths: params.attach ?? [],
        diffs,
        confidentialPaths: policy.confidentialPaths,
        threadIds: [params.caller.threadId],
      },
      publicPacketDeps(deps, deps.repoRoot),
    );
    return assessedPublicPacket;
  };

  const taskProjectId = effectiveProjectId ?? undefined;
  // §64.7 п.6: a code review of an unadmitted public result goes only to a
  // provider that reads it as data. `dispatchToRoute` pins the range and
  // checks the same once more; here it steers the choice of the route.
  const reviewHead = params.headSha ?? params.from ?? continueFrom;
  const staticReviewOnly = role === "auditor" && level !== "release-audit" &&
    params.kind !== "spec_review" && Boolean(reviewHead) &&
    !(await publicAdmission({
      store, repoRoot: deps.repoRoot, ref: reviewHead!, projectId: taskProjectId,
    })).admitted;
  let routeName: string;
  let route: PolicyRoute;
  let presetSnapshot: PresetSnapshot;
  let reviewerWarning: string | undefined;
  let executionMode: ZeroLeakExecutionMode;
  if (params.preset) {
    // §17.3 (мелко 3): even outside the policy routes the LEVEL still
    // comes from the policy — an undeclared level is a refusal, as
    // `pickRoute` already enforces for --route and chain picks.
    if (!policy.levels[level]) {
      throw new OrchestratorError(
        "unknown-level",
        t("del.unknownLevel", { level }),
        t("del.unknownLevelHint", {
          levels: Object.keys(policy.levels).join(", "),
        }),
      );
    }
    // §2.3: a one-off preset dispatches outside the policy routes —
    // provider and model come from the preset itself, and its quota is
    // shared with every policy route on the same provider AND model
    // (PLUG-182), so a burned preset closes only those.
    const show = await runJson<{
      preset?: { providerId?: string; modelId?: string | null };
    }>(
      bbCli,
      ["tasks", "preset", "show", params.preset, "--json"],
    ).catch((e) => {
      throw new OrchestratorError(
        "unknown-preset",
        t("del.unknownPreset", { preset: params.preset!, error: message(e) }),
      );
    });
    const provider = show.preset?.providerId;
    if (!provider) {
      throw new OrchestratorError(
        "needs-configuration",
        t("del.presetNoProvider", { preset: params.preset! }),
      );
    }
    const snapshot = presetSnapshotFrom(params.preset, show.preset);
    if (!snapshot) {
      throw new OrchestratorError(
        "needs-configuration",
        t("zl.presetMissingProvider", {
          preset: params.preset,
          route: `preset:${params.preset}`,
        }),
      );
    }
    presetSnapshot = snapshot;
    routeName = `preset:${params.preset}`;
    if (staticReviewOnly && !isStaticReviewProvider(provider)) throw publicReviewRouteUnavailable(t, [routeName]);
    const oneOffCls = classifyGuardedRoute({
      route: { provider },
      preset: snapshot,
      policy,
      projectId: linkedTaskProjectId,
      levelName: level,
      levelRole: role,
      noCode: isNoCodeRun,
      workGraphStrict: delegateGraphMode === "strict",
    });
    const oneOffVerdict = oneOffCls.guarded && !oneOffCls.configViolation && linkedTaskProjectId
      ? await runPublicPacketAssessment()
      : null;
    executionMode = throwIfZeroLeakDenied({
      routeName,
      route: { preset: params.preset, provider },
      projectId: linkedTaskProjectId,
      unconfirmedRepository: isTaskProjectMismatch(effectiveProjectId, linkedTaskProjectId),
      policy,
      privacy,
      touchesConfidentialPaths,
      sandboxAvailable: oneOffCls.guarded ? guardedSandbox.available(routeName) : sandbox.available(routeName),
      guarded: oneOffCls.guarded,
      guardedConfigViolation: oneOffCls.configViolation ?? null,
      egressVerdict: oneOffVerdict,
      publicEgressDenied: taskChainPublicDenied,
      egressGuardReady: oneOffCls.gatewayId ? (guardedReadyByGateway.get(oneOffCls.gatewayId) ?? false) : undefined,
      t,
    });
    if (oneOffVerdict) {
      reviewerWarning = formatPublicEgressHeader({
        verdict: oneOffVerdict.verdict,
        replacements: oneOffVerdict.replacements,
        reasons: oneOffVerdict.reasons,
        chosenRoute: routeName,
      });
    }
    const presetModels = await presetModelMap(bbCli);
    const groups = quotaGroupsForOneOff(
      policy,
      {
        route: routeName,
        provider,
        modelId: show.preset?.modelId ?? presetModels.get(params.preset),
      },
      presetModels,
    );
    const canonHeld = new Set(
      [...held].map((h) => canonicalQuotaGroup(h, policy)),
    );
    const blocked = groups.find(
      (g) => held.has(g) || canonHeld.has(canonicalQuotaGroup(g, policy)),
    );
    if (blocked) {
      throw new OrchestratorError(
        "route-held",
        t("del.routeHeld", { group: blocked }),
        t("del.routeHeldHint"),
      );
    }
    route = { preset: params.preset, provider };
  } else {
    // §34.1 / §34.6: reviewer ≠ executor applies to auditors and architects on design_check
    const isReview =
      role === "auditor" ||
      (role === "architect" && taskRow?.node === "design_check");
    let lastExecRoute: string | undefined;
    let lastExecProvider: string | undefined;
    let lastExecModel: string | undefined;
    if (isReview) {
      const pastExec = store
        .delegationsByTask(taskKey)
        .filter(
          (r) => roleForLevel(r.level, policy) === "executor" && r.status === "done",
        )
        .at(-1);
      if (pastExec) {
        lastExecRoute = pastExec.route;
        lastExecProvider = pastExec.provider;
        lastExecModel = policy.routes[pastExec.route]?.model;
      }
      if (taskRow?.payload) {
        try {
          const p = JSON.parse(taskRow.payload);
          if (taskRow.node === "spec_review") {
            // For spec_review, take into account both the spec executor and the design architect
            lastExecRoute = p.last_executor_route ?? p.design_architect_route ?? lastExecRoute;
            lastExecProvider = p.last_executor_provider ?? p.design_architect_provider ?? lastExecProvider;
            lastExecModel = p.last_executor_model ?? p.design_architect_model ?? lastExecModel;
          } else {
            if (p.last_executor_route) lastExecRoute = p.last_executor_route;
            if (p.last_executor_provider) lastExecProvider = p.last_executor_provider;
            if (p.last_executor_model) lastExecModel = p.last_executor_model;
          }
          if (lastExecRoute && !lastExecModel && policy.routes[lastExecRoute]?.model) {
            lastExecModel = policy.routes[lastExecRoute]?.model;
          }
        } catch {
          // unreadable payload — keep the store-derived executor route
        }
      }
    }
    const picked = await pickVerifiedRoute(policy, level, {
      requested: params.route,
      unavailableRoutes: new Set(load.unavailableRoutes),
      heldGroups: held,
      skipSameModelAsExecutor: isReview,
      staticReviewOnly,
      lastExecutorRoute: lastExecRoute,
      lastExecutorProvider: lastExecProvider,
      lastExecutorModel: lastExecModel,
      zeroLeak: {
        projectId: linkedTaskProjectId,
        unconfirmedRepository: isTaskProjectMismatch(effectiveProjectId, linkedTaskProjectId),
        privacy,
        touchesConfidentialPaths,
        sandboxAvailable: (rn) =>
          hasGuardedGateways ? guardedSandbox.available(rn) : sandbox.available(rn),
        noCode: isNoCodeRun,
        workGraphStrict: delegateGraphMode === "strict",
        publicEgressDenied: taskChainPublicDenied,
        egressGuardReady: (_rn, gw) => guardedReadyByGateway.get(gw) ?? false,
      },
    }, (name) => readPresetSnapshotForAdmission(bbCli, name, t).catch(() => null), runPublicPacketAssessment);
    routeName = picked.name;
    route = picked.route;
    presetSnapshot = picked.snapshot;
    executionMode = picked.executionMode;
    const assessedAfterPick = assessedPublicPacket as AssessPublicPacketResult | null;
    if (assessedAfterPick) {
      publicEgressHeaderNote = formatPublicEgressHeader({
        verdict: assessedAfterPick.verdict,
        replacements: assessedAfterPick.replacements,
        reasons: assessedAfterPick.reasons,
        chosenRoute: routeName,
      });
    }
    reviewerWarning = [picked.warning, publicEgressHeaderNote].filter(Boolean).join("\n") || undefined;
    if (picked.warning) {
      if (deps.log?.warn) {
        deps.log.warn(`[orchestrator] ${picked.warning}`);
      } else {
        console.warn(`[orchestrator] ${picked.warning}`);
      }
    }
  }

  // Limits (§4 step 1, §41.5 п.2) — over the limit is a refusal, not a queue (§10).
  // §19.1 (r33): helpers occupy the same `limits.maxActive` pool —
  // active helpers count together with delegations.
  const maxActive = policy.limits?.maxActive;
  if (maxActive !== undefined) {
    const count = store.activeCount() + store.helperActiveCount();
    if (count >= maxActive) {
      throw new OrchestratorError(
        "limit-exceeded",
        t("del.limitActive", { count, max: maxActive }),
        t("del.limitActiveHint"),
      );
    }
  }
  const projectLimits = load.projectLimits;
  if (projectLimits?.maxActive !== undefined && taskProjectId) {
    const count =
      store.activeCount({ projectId: taskProjectId }) +
      store.helperActiveCount({ projectId: taskProjectId });
    if (count >= projectLimits.maxActive) {
      throw new OrchestratorError(
        "limit-exceeded",
        t("del.limitActiveProject", {
          project: taskProjectId,
          count,
          max: projectLimits.maxActive,
        }),
        t("del.limitActiveHint"),
      );
    }
  }
  const perLevel = policy.limits?.perLevel?.[level];
  if (perLevel !== undefined) {
    const count = store.activeCountByLevel(level);
    if (count >= perLevel) {
      throw new OrchestratorError(
        "limit-exceeded",
        t("del.limitLevel", { level: params.level, count, max: perLevel }),
      );
    }
  }
  const projectPerLevel = projectLimits?.perLevel?.[level];
  if (projectPerLevel !== undefined && taskProjectId) {
    const count = store.activeCountByLevel(level, { projectId: taskProjectId });
    if (count >= projectPerLevel) {
      throw new OrchestratorError(
        "limit-exceeded",
        t("del.limitLevelProject", {
          project: taskProjectId,
          level: params.level,
          count,
          max: projectPerLevel,
        }),
      );
    }
  }

  // §4.1 rounds: every delegate is a new round — §17.2 (e2e 2): counted
  // by EXECUTOR-role delegations only, so review and release-audit rounds
  // no longer shift the «Заход N» number the coordinator sees. The round
  // continues from `--from`, else from the task's continue point — the
  // previous round's result SHA, or the newer `published_sha` a release
  // left (§17.3 С4: the repeat release fast-forwards the same remote
  // branch); `--fresh` disables continuation.
  const round =
    Math.max(
      0,
      ...store
        .delegationsByTask(taskKey)
        .filter((r) => roleForLevel(r.level, policy) === "executor")
        .map((r) => r.round),
    ) + 1;
  // §34.6 (ADR-0037): Read-only environment on design and design_check for architect
  const isArchitectNode =
    role === "architect" ||
    taskRow?.node === "design" ||
    taskRow?.node === "design_check";
  const isVerificationRole =
    role === "auditor" ||
    role === "architect" ||
    role === "researcher";
  const effectiveNoCode = isArchitectNode || isVerificationRole ? true : (params.noCode ?? false);

  // §31.9: At review delegation time, resolve and record spec review scope if this is a spec review
  const isReview =
    role === "auditor" ||
    level.includes("review") ||
    level === "audit";
  // The task node marks a spec review only for a review dispatch: in auto mode
  // the code dispatch leaves spec_review for code and carries no review range.
  const isExplicitSpecReview =
    params.kind === "spec_review" ||
    level === "spec_review" ||
    (params.kind !== "review" && isReview && taskRow?.node === "spec_review");

  let specBaseSha: string | undefined;
  let specHeadSha: string | undefined;
  let specPaths: string[] = [];
  let repoIdentity: string | undefined;
  let specContractBaseSha: string | undefined;
  let specDriftPaths: string[] = [];
  let specAcceptedWindow: AcceptedWindowAttachment | undefined;

  if (isReview || isExplicitSpecReview) {
    const resolveReviewSha = async (ref?: string | null): Promise<string | undefined> => {
      if (!deps.cmd || !deps.repoRoot || !ref) return undefined;
      try {
        const result = await deps.cmd.run("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: deps.repoRoot });
        const sha = result.stdout.trim();
        if (result.exitCode === 0 && sha.length === 40) return sha;
      } catch {}
      return undefined;
    };

    const headCand = params.headSha ?? params.from ?? continueFrom ?? "HEAD";
    specHeadSha = await resolveReviewSha(headCand);

    if (params.headSha && params.from) {
      const resolvedHead = await resolveReviewSha(params.headSha);
      const resolvedFrom = await resolveReviewSha(params.from);
      if (resolvedHead && resolvedFrom && resolvedHead !== resolvedFrom) {
        throw new OrchestratorError(
          "spec-head-mismatch",
          `Конфликт параметров диапазона: headSha (${params.headSha}) не совпадает с from (${params.from}). Для ревью спеки должен быть передан один непротиворечивый конец диапазона.`,
        );
      }
    }

    const storedSpecContract = store.getSpecContract(taskKey);
    const storedSpecSha = storedSpecContract?.spec_sha ?? null;
    const hasAcceptedContract = Boolean(
      storedSpecContract?.approval_id && storedSpecContract.approval_id.trim(),
    );

    // §56.5 п.2 (PLUG-579): target branch priority aligns with §56.1:
    // `target.branch` → `mergeBaseBranch` → project `baseBranch` → policy `baseBranch` → `main`.
    const resolveReviewTargetBranch = async (): Promise<string> => {
      const proj = taskProjectId && deps.resolveProject
        ? await Promise.resolve(deps.resolveProject(taskProjectId)).catch(() => null)
        : (deps.project ?? null);
      const nonEmpty = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim() ? v.trim() : undefined;
      const raw =
        nonEmpty((proj as any)?.target?.branch) ??
        nonEmpty((proj as any)?.mergeBaseBranch) ??
        nonEmpty((proj as any)?.baseBranch) ??
        nonEmpty((policy as any)?.baseBranch) ??
        "main";
      return raw.replace(/^origin\//, "").trim() || "main";
    };

    const mergeBaseCandidate = async (): Promise<string | undefined> => {
      if (!deps.cmd || !deps.repoRoot || !specHeadSha) return undefined;
      const clean = await resolveReviewTargetBranch();
      const refs = [
        `origin/${clean}`,
        ...(clean !== "main" ? ["origin/main"] : []),
        clean,
        ...(clean !== "main" ? ["main"] : []),
      ].filter((ref, index, arr) => arr.indexOf(ref) === index);
      for (const ref of refs) {
        const tip = await resolveReviewSha(ref);
        if (!tip || tip === specHeadSha) continue;
        try {
          const mb = await deps.cmd.run("git", ["merge-base", tip, specHeadSha], { cwd: deps.repoRoot });
          const sha = mb.stdout.trim().split("\n")[0] ?? "";
          if (mb.exitCode === 0 && /^[0-9a-f]{40}$/i.test(sha) && sha !== specHeadSha) {
            return sha;
          }
        } catch {
          // git unavailable for this ref — try the next candidate
        }
      }
      return undefined;
    };

    const inferredBaseCandidates = async (): Promise<string[]> => {
      const out: string[] = [];
      const seen = new Set<string>(specHeadSha ? [specHeadSha] : []);
      const push = async (ref?: string | null): Promise<void> => {
        const sha = await resolveReviewSha(ref);
        if (sha && !seen.has(sha)) {
          seen.add(sha);
          out.push(sha);
        }
      };
      if (params.baseSha) {
        await push(params.baseSha);
        return out;
      }
      if (preSpecAmendSha) {
        await push(preSpecAmendSha);
        return out;
      }
      await push(taskRow?.result_sha);
      const latestCode = store
        .delegationsByTask(taskKey)
        .find((row) =>
          row.status === "done" &&
          typeof row.result_sha === "string" &&
          row.result_sha !== specHeadSha &&
          roleForLevel(row.level, policy) === "executor" &&
          !isSpecLevel(policy, row.level),
        );
      await push(latestCode?.result_sha);
      await push(storedSpecSha);
      await push(await mergeBaseCandidate());
      return out;
    };

    const rangeFor = async (baseSha: string): Promise<SpecReviewRangeResult | null> => {
      if (!deps.cmd || !deps.repoRoot || !specHeadSha) return null;
      try {
        return await inspectSpecReviewRange(deps.cmd, deps.repoRoot, baseSha, specHeadSha);
      } catch {
        return null;
      }
    };

    const finishSpecRange = async (): Promise<{
      baseSha?: string;
      range?: SpecReviewRangeResult;
      firstFailure?: SpecReviewRangeResult | null;
    }> => {
      const candidates = await inferredBaseCandidates();
      let firstFailure: SpecReviewRangeResult | null = null;
      for (const base of candidates) {
        const range = await rangeFor(base);
        if (range?.ok) return { baseSha: base, range };
        if (!firstFailure && range) firstFailure = range;
      }
      return { firstFailure };
    };

    const throwIfSpecReviewAmendBaseMismatch = async (
      rangeResult?: SpecReviewRangeResult,
    ): Promise<void> => {
      if (!preSpecAmendSha || !specBaseSha || specBaseSha === preSpecAmendSha) return;
      const step = taskRow && deps.cmd && deps.repoRoot
        ? await specAmendNextStep(
            {
              store,
              cmd: deps.cmd,
              repoRoot: deps.repoRoot,
              policy,
              mode: delegateGraphMode === "strict" ? "strict" : "shadow",
              now: deps.now,
            },
            taskRow,
            "recovered",
            preSpecAmendSha,
          )
        : { nextCommand: undefined, nextStep: "" };
      const nextCommand = step.nextCommand ?? `bb orchestrator delegate ${taskKey} --level spec --from ${preSpecAmendSha}`;
      throw specReviewInvalidRangeError({
        taskKey,
        reason: "amend-base-mismatch",
        detail: `в цикле правки спецификации baseSha обязан равняться восстановленной pre_spec_amend_sha ${preSpecAmendSha}; используй: ${nextCommand}`,
        baseSha: specBaseSha,
        headSha: specHeadSha,
        rangeResult,
        nextCommand,
      });
    };

    const computeWindowForSpecReview = async (
      rangeResult: SpecReviewRangeResult,
    ): Promise<AcceptedWindowAttachment | undefined> => {
      const baseline = resolveSpecContractBaseline(store, taskKey);
      if (!baseline || !deps.cmd || !deps.repoRoot || !specBaseSha) return undefined;
      const contractRow = store.getSpecContract(taskKey);
      const effectiveKind = contractRow?.kind ?? "behavior_change";
      if (effectiveKind !== "behavior_change") return undefined;
      const contractPaths = Array.from(
        new Set([
          ...splitDocPaths(baseline.specPath),
          ...splitDocPaths(baseline.adrPath),
        ]),
      );
      const records = readTaskAcceptedRangeRecords(store, taskKey);
      const lastBase = resolveLastAcceptedBaseSha(
        records,
        baseline.specSha,
        contractRow?.prepared_base_sha,
      );
      const winRes = await computeAcceptedWindow({
        cmd: deps.cmd,
        cwd: deps.repoRoot,
        contractSpecSha: baseline.specSha,
        baseSha: specBaseSha,
        contractPaths,
        acceptedBaseSha: lastBase,
        acceptedRangeRecords: records,
      });
      if (!winRes.ok) {
        throw specReviewInvalidRangeError({
          taskKey,
          reason: "git-error",
          detail: `не удалось вычислить окно принятых строк ${baseline.specSha}..${specBaseSha}: ${winRes.detail}`,
          baseSha: specBaseSha,
          headSha: specHeadSha,
          rangeResult,
        });
      }
      return winRes.window;
    };

    /** §57.6 п.1: null — the task has no accepted contract to compare with. */
    const contractDriftForSpecReview = async (): Promise<SpecContractDrift | null> => {
      const baseline = resolveSpecContractBaseline(store, taskKey);
      if (!baseline || !deps.cmd || !deps.repoRoot || !specBaseSha || !specHeadSha) return null;
      const proj = taskProjectId && deps.resolveProject
        ? await Promise.resolve(deps.resolveProject(taskProjectId)).catch(() => null)
        : (deps.project ?? null);
      return computeSpecContractDrift(deps.cmd, deps.repoRoot, {
        contractSha: baseline.specSha,
        baseSha: specBaseSha,
        headSha: specHeadSha,
        specPath: baseline.specPath,
        adrPath: baseline.adrPath,
        targetBranch: gateTargetBranch(proj),
      });
    };
    const applyContractDrift = (drift: SpecContractDrift | null): void => {
      if (!drift?.ok || !drift.contractBaseSha) return;
      specContractBaseSha = drift.contractBaseSha;
      specDriftPaths = drift.paths;
    };

    let inferredSpecReview = false;
    if (isExplicitSpecReview) {
      await runSpecAmendAutoRecovery();
      repoIdentity = await resolveRepoIdentity(deps.cmd, deps.repoRoot);
      const invalidInputs: string[] = [];
      if (!deps.cmd) invalidInputs.push("git runner (cmd) недоступен");
      if (!deps.repoRoot) invalidInputs.push("корень репозитория (repoRoot) недоступен");
      if (!specHeadSha) {
        invalidInputs.push(`headSha ${headCand} не разрешается в коммит`);
      }
      if (deps.cmd && deps.repoRoot && !repoIdentity) {
        invalidInputs.push("идентичность репозитория (repoIdentity) не разрешается");
      }
      let resolved: Awaited<ReturnType<typeof finishSpecRange>> | null = null;
      if (invalidInputs.length === 0) {
        resolved = await finishSpecRange();
        specBaseSha = resolved.baseSha;
        if (!specBaseSha) {
          invalidInputs.push(
            params.baseSha
              ? `baseSha ${params.baseSha} не даёт допустимый чистый диапазон спецификации`
              : "не удалось вывести baseSha чистого документационного диапазона",
          );
        }
      }
      if (invalidInputs.length > 0) {
        const failure = resolved?.firstFailure;
        const explicitBaseSha = params.baseSha ? await resolveReviewSha(params.baseSha) : undefined;
        let detail = invalidInputs.join("; ");
        let nextCommand: string | undefined;
        let hint: string | undefined;

        if (failure?.reason === "blocking-paths" && specHeadSha) {
          if (params.baseSha && !preSpecAmendSha) {
            // §56.5 п.2 (PLUG-579): stale `--base-sha` outside post-code amend cycle.
            const mb = await mergeBaseCandidate();
            if (mb && mb !== explicitBaseSha) {
              const mbRange = await rangeFor(mb);
              if (mbRange?.ok) {
                detail += `; в диапазон попали коммиты основной ветки; верная база — ${mb}`;
                nextCommand = `bb orchestrator delegate ${taskKey} --level review --kind spec_review --base-sha ${mb} --from ${specHeadSha}`;
              }
            }
          } else if (
            preSpecAmendSha &&
            (!params.baseSha ||
              explicitBaseSha?.toLowerCase() === preSpecAmendSha.toLowerCase()) &&
            deps.cmd &&
            deps.repoRoot &&
            failure.codePaths.length > 0
          ) {
            // §56.5 п.3 (а) (PLUG-579): post-code amend cycle with target branch merged in.
            const targetBranch = await resolveReviewTargetBranch();
            try {
              const mainLog = await deps.cmd.run(
                "git",
                [
                  "log",
                  "--no-merges",
                  "--format=",
                  "--name-only",
                  "--no-renames",
                  "-z",
                  `${preSpecAmendSha}..refs/remotes/origin/${targetBranch}`,
                ],
                { cwd: deps.repoRoot },
              );
              if (mainLog.exitCode === 0 && !mainLog.timedOut) {
                const mainFiles = new Set(
                  mainLog.stdout.split("\0").filter((p) => p.length > 0),
                );
                if (failure.codePaths.some((p) => mainFiles.has(p))) {
                  detail += "; в диапазон попали коммиты основной ветки; повтори правку без её влития";
                  if (delegateGraphMode === "strict") {
                    const step = taskRow
                      ? await specAmendNextStep(
                          {
                            store,
                            cmd: deps.cmd,
                            repoRoot: deps.repoRoot,
                            policy,
                            mode: "strict",
                            now: deps.now,
                          },
                          taskRow,
                          "recovered",
                          preSpecAmendSha,
                        )
                      : { nextCommand: undefined, nextStep: "" };
                    if (step.nextCommand) {
                      nextCommand = step.nextCommand;
                      if (
                        taskRow?.node === "spec_review" &&
                        step.nextCommand.startsWith("bb orchestrator reject ")
                      ) {
                        detail += `; после возврата выполни bb orchestrator delegate ${taskKey} --level spec --from ${preSpecAmendSha}`;
                      }
                    } else if (step.nextStep) {
                      hint = step.nextStep;
                    }
                  } else {
                    nextCommand = `bb orchestrator delegate ${taskKey} --level spec --from ${preSpecAmendSha}`;
                  }
                }
              }
            } catch {
              // git failed — keep the default blocking-paths hint
            }
          }
        }

        throw specReviewInvalidRangeError({
          taskKey,
          reason: failure?.reason ?? "missing-range-input",
          detail,
          baseSha: specBaseSha ?? explicitBaseSha,
          headSha: specHeadSha,
          rangeResult: failure ?? undefined,
          nextCommand,
          hint,
        });
      }
      const rangeCheck = resolved!.range!;
      specPaths = [...rangeCheck.specPaths];

      await throwIfSpecReviewAmendBaseMismatch(rangeCheck);
      if (preSpecAmendSha) {
        const baseline = resolveSpecContractBaseline(store, taskKey);
        if (baseline) {
          const drift = await computeSpecDriftPaths(deps.cmd!, deps.repoRoot!, baseline.specSha, specBaseSha!);
          if (!drift.ok) {
            throw specReviewInvalidRangeError({
              taskKey,
              reason: "git-error",
              detail: `не удалось вычислить дрейф договора спецификации ${baseline.specSha}..${specBaseSha}: ${drift.reason}`,
              baseSha: specBaseSha,
              headSha: specHeadSha,
              rangeResult: rangeCheck,
            });
          }
          specContractBaseSha = baseline.specSha;
          specDriftPaths = drift.paths;
        }
      }
      specAcceptedWindow = await computeWindowForSpecReview(rangeCheck);
      if (!preSpecAmendSha) {
        // §57.6 (PLUG-607): without these fields an OK would leave the task on
        // its previous accepted revision.
        const drift = await contractDriftForSpecReview();
        if (drift && !drift.ok) {
          throw specReviewInvalidRangeError({
            taskKey,
            reason: "git-error",
            detail: "не удалось сравнить принятую редакцию договора с диапазоном ревью",
            baseSha: specBaseSha,
            headSha: specHeadSha,
            rangeResult: rangeCheck,
          });
        }
        applyContractDrift(drift);
      }
    } else if (
      params.kind !== "review" &&
      isReview &&
      deps.cmd &&
      deps.repoRoot &&
      specHeadSha
    ) {
      // §35.8: bare `delegate --level review` becomes spec_review only when
      // the task state calls for a spec review AND a clean docs-only range
      // can be proven. Every doubt keeps the historical plain review.
      const contractAtHead = Boolean(
        hasAcceptedContract && storedSpecSha && specHeadSha && isShaMatch(storedSpecSha, specHeadSha),
      );
      const applicable =
        !hasAcceptedContract || Boolean(params.baseSha) || !contractAtHead;
      if (applicable) {
        let resolved = await finishSpecRange();
        if (!resolved.baseSha && preSpecAmendSha && !params.baseSha && canRecoverSpecAmend && taskRow) {
          const dry = await recoverSpecAmendState(
            {
              store,
              cmd: deps.cmd,
              repoRoot: deps.repoRoot,
              policy,
              mode: delegateGraphMode === "strict" ? "strict" : "shadow",
              now: deps.now,
            },
            taskRow,
            { actor: `delegate:${params.caller.threadId}`, dryRun: true },
          );
          if (dry.ok && dry.outcome === "recovered" && dry.preSpecAmendSha && dry.preSpecAmendSha !== preSpecAmendSha) {
            const recoveredRange = await rangeFor(dry.preSpecAmendSha);
            if (recoveredRange?.ok) {
              await runSpecAmendAutoRecovery();
              resolved = preSpecAmendSha
                ? { baseSha: preSpecAmendSha, range: recoveredRange }
                : await finishSpecRange();
            }
          } else if (dry.ok && dry.outcome === "reset") {
            const savedPre = preSpecAmendSha;
            preSpecAmendSha = null;
            const probeWithoutPre = await finishSpecRange();
            preSpecAmendSha = savedPre;
            if (probeWithoutPre.baseSha && probeWithoutPre.range?.ok) {
              await runSpecAmendAutoRecovery();
              resolved = await finishSpecRange();
            }
          } else if (!dry.ok && dry.reason === "spec-amend-code-tip-ambiguous" && dry.candidates?.length) {
            for (const cand of dry.candidates) {
              const candRange = await rangeFor(cand);
              if (candRange?.ok) {
                await runSpecAmendAutoRecovery();
                break;
              }
            }
          }
        } else if (resolved.baseSha && resolved.range?.ok && preSpecAmendSha) {
          await runSpecAmendAutoRecovery();
        }
        if (resolved.baseSha && resolved.range?.ok) {
          const identity = await resolveRepoIdentity(deps.cmd, deps.repoRoot);
          if (identity) {
            inferredSpecReview = true;
            specBaseSha = resolved.baseSha;
            specPaths = [...resolved.range.specPaths];
            repoIdentity = identity;
            await throwIfSpecReviewAmendBaseMismatch(resolved.range);
            if (preSpecAmendSha) {
              const baseline = resolveSpecContractBaseline(store, taskKey);
              if (baseline && specBaseSha && baseline.specSha !== specBaseSha) {
                const drift = await computeSpecDriftPaths(deps.cmd, deps.repoRoot, baseline.specSha, specBaseSha).catch(() => null);
                if (drift?.ok) {
                  specContractBaseSha = baseline.specSha;
                  specDriftPaths = drift.paths;
                }
              }
            } else {
              applyContractDrift(await contractDriftForSpecReview());
            }
            specAcceptedWindow = await computeWindowForSpecReview(resolved.range);
          }
        }
      }
    }
    if (inferredSpecReview && !isExplicitSpecReview) {
      // Marked below through `hasSpecReviewRange`; the explicit flag keeps
      // its original meaning (caller/node intent) for hard-failure behavior.
    }
  }

  let executorBaseSha: string | undefined;

  // §31.9 (ADR-0032): spec-before-code gate before creating delegation row
  if (role === "executor" && !effectiveNoCode) {
    const mode =
      typeof deps.workGraphMode === "function"
        ? (deps.workGraphMode as any)(taskProjectId)
        : deps.workGraphMode;
    const effectiveProj = taskProjectId;
    const proj = effectiveProj && deps.resolveProject
      ? await Promise.resolve(deps.resolveProject(effectiveProj)).catch(() => null)
      : (deps.project ?? null);
    // §32.5.7 (PLUG-398): те же входы гейта, что и на пути run-queue
    const gateBase = await resolveSpecGateBase({
      cmd: deps.cmd,
      repoRoot: deps.repoRoot,
      from: params.from,
      presetName: params.preset ?? route.preset,
      policy,
      project: proj as any,
    });
    const presetName = gateBase.presetName;
    const presetBaseBranch = gateBase.baseBranchName;
    executorBaseSha = gateBase.baseSha;
    await verifySpecBeforeCodeGate({
      taskKey,
      role,
      noCode: effectiveNoCode,
      level,
      store,
      cmd: deps.cmd,
      policy,
      project: proj,
      baseSha: executorBaseSha,
      preparedBaseSha: params.from,
      baseBranchName: presetBaseBranch,
      presetName,
      workGraphMode: mode,
      approvalMode: deps.approvalMode,
      projectId: effectiveProjectId,
      specBeforeCode: params.specBeforeCode,
      repoRoot: deps.repoRoot,
      task: taskRow ?? undefined,
      log: deps.log,
    });
  }

  // Step 2 — the unique index makes this atomic across processes.
  let row;
  const hasSpecReviewRange = Boolean(specBaseSha && specHeadSha && repoIdentity);
  const effectiveContinueFrom = hasSpecReviewRange ? specHeadSha! : continueFrom;
  const specOnlyAttach = isSpecLevel(policy, level) ? { specOnly: true } : {};
  const attachSpecBody: Record<string, unknown> = hasSpecReviewRange
    ? {
        kind: "spec_review",
        taskKey,
        projectId: taskProjectId,
        repo: repoIdentity,
        baseSha: specBaseSha,
        headSha: specHeadSha,
        specPaths: specPaths,
        ...(specContractBaseSha ? { contractBaseSha: specContractBaseSha } : {}),
        ...(specDriftPaths.length > 0 ? { driftPaths: specDriftPaths } : {}),
        ...(specAcceptedWindow ? { acceptedWindow: specAcceptedWindow } : {}),
        paths: params.attach ?? [],
        from: specHeadSha,
      }
    : params.attach?.length || params.from || params.baseSha || params.headSha
      ? {
          kind: isReview ? "review" : params.kind,
          paths: params.attach ?? [],
          from: params.from ?? null,
          // Zero-Leak §3.2 п.3: an explicit range is re-diffed exactly on
          // every later admission (reissue, fallback, final pre-spawn).
          ...(params.baseSha ? { baseSha: params.baseSha } : {}),
          ...(params.headSha ? { headSha: params.headSha } : {}),
        }
      : {};
  const attachSpec: Record<string, unknown> =
    Object.keys(specOnlyAttach).length > 0 || Object.keys(attachSpecBody).length > 0
      ? { ...specOnlyAttach, ...attachSpecBody }
      : {};
  const rolePackBaseBranch = delegateRolePack
    ? (await resolvePresetBaseBranch(params.preset ?? route.preset, {
        bbCli: deps.bbCli,
        policy,
        presetDetails: (policy as { presetDetails?: ReadonlyMap<string, { baseBranch?: string | null }> }).presetDetails,
      })) ??
      ((deps.project as { baseBranch?: string } | null | undefined)?.baseBranch) ??
      ((policy as { baseBranch?: string }).baseBranch) ??
      "main"
    : null;
  const rolePackPin = delegateRolePack
    ? await resolveRolePackPin(
        {
          pack: delegateRolePack,
          projectId: taskProjectId ?? effectiveProjectId,
          from: params.from ?? effectiveContinueFrom,
          baseBranch: rolePackBaseBranch ?? "main",
        },
        deps,
      )
    : null;
  // §50.1 (PLUG-608): the base ref is resolved ONCE, before the insert — a
  // branch may move before the round ends, and the whole reissue chain is
  // checked against this SHA. Reviews have no result, hence no base.
  const continueBaseSha =
    effectiveContinueFrom && role !== "auditor" && !isExplicitSpecReview
      ? await resolveDispatchBase(effectiveContinueFrom, deps)
      : null;

  // §58.3 п.11: a parallel command may have moved the task while this one was
  // preparing — its policy, gates and materials belong to the old project.
  if (delegatePlan.projectExplicit === false) {
    const current = workingTaskProject(store, taskKey, confirmedProject, {
      includeDelegations: true,
      callerProjectId: params.caller.projectId,
    }).projectId;
    if (current !== effectiveProjectId) {
      throw new OrchestratorError(
        "task-project-changed",
        t("tp.changed", { task: taskKey, from: effectiveProjectId ?? "—", to: current ?? "—" }),
        t("tp.changedHint"),
      );
    }
  }

  try {
    row = store.insert({
      taskKey,
      projectId: taskProjectId,
      coordinatorThreadId: params.caller.threadId,
      level,
      route: routeName,
      preset: route.preset,
      provider: route.provider,
      round,
      continueFrom: effectiveContinueFrom,
      explicitRoute: params.route !== undefined || params.preset !== undefined,
      noCode: effectiveNoCode,
      rolePack: rolePackPin,
      // §20.1 п.4: the attach spec survives onto the row — a reissue
      // lists the same `--attach` paths in the seed prompt. §33.0/§7:
      // the verified preset snapshot rides beside it for the deferred
      // queue and the final pre-spawn comparison. §5.4 (r34.75): the
      // call's instructions (plus `design_check_packet`) ride in
      // `attach.dispatch_instructions`.
      attach: (() => {
        let a = withContinueBase(
          withDispatchInstructions(
            withZeroLeakLaunch(
              withPresetSnapshot(
                JSON.stringify(attachSpec), presetSnapshot, params.preset === undefined ? "policy" : "one-off",
              ),
              { privacy, touchesConfidentialPaths },
            ),
            dispatchInstructions,
          ),
          continueBaseSha,
        );
        const assessedForAttach = assessedPublicPacket as AssessPublicPacketResult | null;
        if (assessedForAttach) {
          a = withPublicEgress(a, assessedForAttach.attachRecord);
        } else if (taskChainPublicDenied) {
          a = withPublicEgressDenied(a);
        }
        return a;
      })(),
    });
  } catch (e) {
    if (
      (e as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE" ||
      /UNIQUE constraint/.test(message(e))
    ) {
      throw new OrchestratorError(
        "task-already-delegated",
        t("del.taskDelegated", { taskKey }),
        t("del.taskDelegatedHint"),
      );
    }
    throw e;
  }
  if (specAcceptedWindow) {
    deps.log?.info?.(
      `orchestrator: spec-accepted-window ${taskKey}: ${specAcceptedWindow.outcome}`,
    );
  }

  // Steps 3–7 — shared with the watchdog's reissue (§5.4): the same
  // function dispatches, attaches, finalizes and reports.
  let res: DispatchStepsResult;
  try {
    res = await dispatchToRoute(
      row,
      {
        routeWarning: reviewerWarning,
        levelNote,
        // §17.2 (PLUG-211 С4): a manual delegate owns the refusal comment.
        commentOnRefusal: true,
        from: params.from,
        specBeforeCode: params.specBeforeCode,
        immutableBaseSha: rolePackPin?.baseSha ?? executorBaseSha,
        confirmedProject,
      },
      {
        ...deps,
        policy: deps.policyForProject
          ? () => deps.policyForProject!(effectiveProjectId)
          : deps.loadPolicyForProject
            ? () => policy
            : deps.policy,
        loadCurrentPolicy: deps.policyForProject
          ? undefined
          : deps.loadPolicyForProject
            ? async () => (await deps.loadPolicyForProject!(effectiveProjectId)).policy
            : deps.policy
              ? undefined
              : async () => (await deps.loadPolicy()).policy,
        unavailableRoutes: load.unavailableRoutes?.length
          ? () => new Set(load.unavailableRoutes)
          : deps.unavailableRoutes,
      },
    );
  } catch (e) {
    // §5.3 rev 19: a synchronous refusal naming a removed model puts the
    // ROUTE on hold so the next dispatch skips it (the reissue path holds
    // and continues the chain from the watchdog).
    if ((e as { code?: string }).code === "dispatch-failed") {
      const patterns = [
        ...BUILTIN_UNAVAILABLE_PATTERNS,
        ...(route.unavailablePatterns ?? []),
      ];
      const text = message(e);
      if (patterns.some((p) => text.toLowerCase().includes(p.toLowerCase()))) {
        store.hold(
          routeName,
          Date.now() + 15 * 60 * 1000,
          t("del.holdReason", { text: text.slice(0, 180) }),
        );
        throw new OrchestratorError(
          "dispatch-failed",
          t("del.routeHeldNote", { text, route: routeName }),
          e instanceof OrchestratorError ? e.hint : undefined,
        );
      }
    }
    throw e;
  }

  return {
    ok: true,
    delegationId: row.id,
    taskKey: row.task_key,
    threadId: res.threadId,
    level,
    route: res.status === "queued" ? row.route : routeName,
    note:
      [
        levelNote,
        ...(res.skipped ?? []).map((s) =>
          t("del.routeSkipped", { route: s.route, reason: s.reason }),
        ),
        res.status === "queued"
          ? t("del.routeBusy", { route: row.route })
          : undefined,
      ]
        .filter(Boolean)
        .join("\n") || undefined,
    status: res.status,
    setupErrors: res.setupErrors,
    baseUnchecked: res.baseUnchecked,
    ...(delegateRolePack
      ? { rolePack: { packId: delegateRolePack.packId, rev: delegateRolePack.revId, scope: delegateRolePack.scope } }
      : {}),
    ...(launchedMode(store, row.id, res, executionMode) === "snapshot-sandbox"
      ? { executionMode: "snapshot-sandbox" as const }
      : {}),
  };
}

/** The mode the dispatched launch actually got (a busy-route advance may
 * have changed the route); before a spawn — the admitted one. */
function launchedMode(
  store: DelegationStore,
  id: number,
  res: DispatchStepsResult,
  admitted: ZeroLeakExecutionMode,
): ZeroLeakExecutionMode {
  if (!res.threadId) return admitted;
  return attachZeroLeakLaunch(store.get(id)?.attach ?? null).executionMode;
}

/**
 * §4 step 3 + steps 4–7 on an existing `dispatching` row: `bb tasks
 * dispatch`, record `thread_id`, attach, notifications, bypass, `running`,
 * «Раздано» comment. Also the reissue path (§5.4): the watchdog inserts the
 * `dispatching` row itself and calls this — no copied dispatch logic.
 *
 * An explicit dispatch failure deletes the row; a timeout or unreadable
 * answer leaves it `dispatching` without `thread_id` for the §7 reconcile
 * and throws `dispatch-unknown`.
 */
export interface DispatchOpts {
  /** §5.4 (r34.75): route-selection warning (`reviewer-same-model`,
   * skipped `public` routes) for the first launch only — never stored
   * in `attach` and dropped when `advanceRoute` moves to another route. */
  routeWarning?: string;
  /** §2.3 reviewByLevel: replaces «уровень X» in the «Раздано» comment. */
  levelNote?: string;
  /**
   * What an explicit dispatch refusal does to the record. Default
   * `remove` (§4 step 3); `fail` marks it `failed` instead — the §7
   * reconcile uses it for `reissue_of` rows, which must never silently
   * vanish (§5.4 rev 13).
   */
  onDispatchFailure?: "remove" | "fail";
  /**
   * §17.2 (e2e 6 + PLUG-211 С4): write the dispatch refusal to the
   * task — only for CALLER-INITIATED dispatches (manual delegate,
   * release audit). The watchdog's reissue path reports the refusal
   * through `report`, which already comments the task; both would
   * double the reason in the task trail.
   */
  commentOnRefusal?: boolean;
  /** §22.2: the caller's explicit `--from` (not the continue point it
   * resolved to) — a LOCAL target branch with unpublished commits
   * refuses `from-unpublished` before the spawn. */
  from?: string;
  /** §20.1 п.5: the «маршрут занят» gate — evaluated INSIDE the
   * dispatch path so dispatch refusals land before the row ever
   * parks. "queued" while the wait holds, "busy-expired" past
   * `routeBusyWaitSeconds`, null on a free slot. */
  busyGate?: () => "queued" | "busy-expired" | null;
  /** §20.1 п.5: routes already skipped in this dispatch. */
  _skipped?: { route: string; reason: string }[];
  specBeforeCode?: boolean;
  immutableBaseSha?: string;
  /** §64.7 п.6: the commit admitted for `from`; names are not read again. */
  admittedFrom?: string | null;
  /** ADR-0049: root delegation ID of the release-audit chain. */
  auditRootDelegationId?: number;
  /** §49.2 п.1 & §49.3 п.2з: pre-confirmed tracker project outcome (`confirmed` or `unlinked`). */
  confirmedProject?: ConfirmedTaskProject;
}

/**
 * §20.1 п.5: the quota groups a delegation occupies for the
 * `maxActive` busy count — a policy route's own `quotaGroup`; a
 * `preset:` one-off shares the groups of every policy route on its
 * provider (same idea as `quotaGroupsForOneOff`, minus the model
 * lookup the busy check cannot afford per pass).
 */
export function quotaGroupsOfRow(
  row: DelegationRow,
  policy: Policy | null,
): Set<string> {
  if (!row.route.startsWith("preset:")) {
    const route = findRoute(policy, row.route);
    return new Set([
      canonicalQuotaGroup(
        route ? quotaGroupOf(route, row.route, policy) : row.route,
        policy,
      ),
    ]);
  }
  const canon = canonicalQuotaGroup(row.route, policy);
  const groups = new Set([canon]);
  if (canon.startsWith("preset:")) {
    const p = canon.slice("preset:".length);
    for (const n of routeNameChain(p, policy?.presetAliases).slice(1)) {
      groups.add(`preset:${n}`);
    }
  }
  if (policy) {
    for (const [name, route] of Object.entries(policy.routes)) {
      if (route.provider === row.provider) {
        groups.add(quotaGroupOf(route, name, policy));
      }
    }
  }
  return groups;
}

export async function dispatchToRoute(
  row: DelegationRow,
  opts: DispatchOpts,
  deps: DispatchStepsDeps,
): Promise<DispatchStepsResult> {
  const t = deps.t ?? T_RU;
  // ADR-0049: reissued rows bypass the step-1 delegate/release gates, so
  // the spawn path itself is fail-closed too. Legacy unit doubles omit the
  // probe; production always wires it.
  try {
    await requireServerMetadataContracts(deps.serverCapabilities);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (
      row.level === "release-audit" &&
      (code === "server-atomic-spawn-unsupported" ||
        code === "server-immutable-metadata-unsupported")
    ) {
      deps.store.setSetupError(row.id, code, (e as Error).message);
    }
    throw e;
  }
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const rowProjectId = delegationEffectiveProjectId(
    store,
    row,
    opts.auditRootDelegationId,
  );
  const policy = deps.policyForProject
    ? deps.policyForProject(rowProjectId)
    : deps.loadPolicyForProject
      ? (await deps.loadPolicyForProject(rowProjectId)).policy
      : deps.loadCurrentPolicy
        ? await deps.loadCurrentPolicy()
        : deps.policy?.() ?? null;
  const rowRoleBinding = delegationRoleBinding(row, policy, (rev) => store.rolePackRevision(rev));
  const role = rowRoleBinding.role;
  const rowRolePackRev = row.role_pack_rev != null ? store.rolePackRevision(row.role_pack_rev) : undefined;
  if (row.role_pack_base_sha && SHA40_RE.test(row.role_pack_base_sha)) {
    opts.immutableBaseSha = row.role_pack_base_sha;
  }
  const policyRoute = row.route.startsWith("preset:")
    ? undefined
    : findRoute(policy, row.route);

  // §31.9 (ADR-0032): Unified check before code launch across all routes / reissues / fallbacks
  if (role === "executor" && !row.no_code) {
    const taskRow = store.getTask(row.task_key);
    const mode =
      typeof deps.workGraphMode === "function"
        ? (deps.workGraphMode as any)(row.project_id)
        : deps.workGraphMode;
    const taskRepoRoot =
      deps.repoRoot ??
      (deps.resolveRepoRoot ? await deps.resolveRepoRoot(row) : undefined);
    const effectiveProj = row.project_id ?? taskRow?.project_id;
    const proj = effectiveProj && deps.resolveProject
      ? await Promise.resolve(deps.resolveProject(effectiveProj)).catch(() => null)
      : (deps.project ?? null);
    try {
      let parsedAttachFrom: string | undefined;
      if (row.attach) {
        try {
          const parsed = JSON.parse(row.attach);
          if (typeof parsed?.from === "string" && parsed.from.trim()) {
            parsedAttachFrom = parsed.from.trim();
          }
        } catch {
          // unreadable attach spec — no `from` hint
        }
      }
      const effectiveFrom = opts.from ?? row.continue_from ?? parsedAttachFrom;
      let resolvedBaseSha = effectiveFrom;
      if (resolvedBaseSha && deps.cmd && taskRepoRoot && !/^[0-9a-fA-F]{40}$/.test(resolvedBaseSha)) {
        try {
          const rev = await deps.cmd.run("git", ["rev-parse", resolvedBaseSha], { cwd: taskRepoRoot });
          if (rev.exitCode === 0 && rev.stdout.trim().length === 40) {
            resolvedBaseSha = rev.stdout.trim();
          }
        } catch {
          // unresolvable ref — the gate below sees the raw value
        }
      }
      const presetName = (opts as any)?.preset ?? row.preset;
      const presetBaseBranch = await resolvePresetBaseBranch(presetName, {
        bbCli: deps.bbCli,
        policy,
        presetDetails: (policy as any)?.presetDetails,
      });
      let executorBaseSha: string | undefined = opts.immutableBaseSha;
      if (!executorBaseSha && deps.cmd && taskRepoRoot) {
        try {
          executorBaseSha = await resolveExecutorBaseSha({
            cmd: deps.cmd,
            repoRoot: taskRepoRoot,
            from: effectiveFrom,
            baseBranch: presetBaseBranch ?? (proj as any)?.baseBranch ?? (policy as any)?.baseBranch,
          });
        } catch (err: any) {
          if (err?.code === "remote-empty") throw err;
        }
      }
      if (executorBaseSha) {
        opts.immutableBaseSha = executorBaseSha;
      }
      await verifySpecBeforeCodeGate({
        taskKey: row.task_key,
        role,
        noCode: Boolean(row.no_code),
        level: row.level,
        store,
        cmd: deps.cmd,
        policy,
        project: proj,
        baseSha: executorBaseSha,
        preparedBaseSha: resolvedBaseSha,
        baseBranchName: presetBaseBranch,
        presetName,
        workGraphMode: mode,
        approvalMode: deps.approvalMode,
        projectId: effectiveProj ?? rowProjectId,
        specBeforeCode: opts.specBeforeCode,
        repoRoot: taskRepoRoot,
        task: taskRow,
        log: deps.log,
      });
    } catch (err: any) {
      if (err?.code === "spec-gate-violation" || err?.code === "remote-empty") {
        if (opts.onDispatchFailure === "fail") {
          store.markFailedFinal(row.id, "not-reissuable", now());
        } else {
          store.remove(row.id);
        }
      }
      throw err;
    }
  }

  /**
   * §20.1 п.5: hand this `dispatching` row to the next usable chain
   * route (busy-wait expired). Returns the follow-up dispatch result,
   * or null when the chain is exhausted.
   */
  const advanceRoute = async (
    reason: string,
  ): Promise<DispatchStepsResult | null> => {
    const level = policy?.levels[row.level];
    if (!policy || !level) return null;
    // Zero-Leak §3.2 п.1 / Б4: only QUOTA holds filter candidates here. A
    // `sandbox` hold is decided by the gate below AFTER a live probe of this
    // attempt has re-synced it (`launchZeroLeakInputs` → `sandboxAdmission`),
    // so a recovered bwrap lifts the old hold on this very attempt.
    const held = store.heldGroups(now(), "quota");
    const canonHeld = new Set(
      [...held].map((h) => canonicalQuotaGroup(h, policy)),
    );
    const unavailable = deps.unavailableRoutes?.() ?? new Set<string>();
    const matchRoute = (a: string, b: string) =>
      a === b ||
      canonicalRouteName(a, policy) === canonicalRouteName(b, policy);
    const idx = level.chain.findIndex((c) => matchRoute(c, row.route));
    // The route just burned and every route this dispatch already
    // skipped are out — an explicit --route/--preset inside the chain
    // continues from ITS position (`updateRoute` also drops
    // `explicit_route`), never restarts into itself (ревью r33: that
    // restart recursed dispatchToRoute → advanceRoute forever).
    const skipped = new Set((opts._skipped ?? []).map((s) => s.route));
    skipped.add(row.route);
    const namesOf = (name: string) =>
      routeNameChain(name, policy.routeAliases);
    const isSkipped = (name: string) =>
      namesOf(name).some((n) => skipped.has(n));
    const isUnavailable = (name: string) =>
      namesOf(name).some((n) => unavailable.has(n));
    const context = await delegationAdmissionContext(
      row,
      deps,
      opts.auditRootDelegationId,
      opts.confirmedProject,
    );
    if (context.taskProject?.status === "unavailable") {
      return holdForTaskProject(row, opts, deps, context.taskProject);
    }
    if (context.taskProject?.status === "not-found") {
      const caller: TaskProjectCaller =
        opts.onDispatchFailure === "fail" ? "watchdog" : "delegate";
      return refuseDispatch(
        row,
        opts,
        deps,
        taskNotFoundError(row.task_key, caller, t),
      );
    }
    const nextConfirmedProject =
      opts.confirmedProject ??
      (context.taskProject &&
      (context.taskProject.status === "confirmed" ||
        context.taskProject.status === "unlinked")
        ? context.taskProject
        : undefined);
    let sandboxError: OrchestratorError | undefined;
    // §64.4 п.1: a refused packet closes every `public` route after it.
    let allPublicClosed = false;
    const verdict = lazyRowVerdict(
      row,
      { policy, diffs: () => collectTaskDiffs(deps.cmd, context.diffs ?? []) },
      store,
      async () => publicPacketDeps(deps, await packetRepoRoot(row, deps)),
    );
    const deniedRoutes: string[] = [];
    const candidates =
      idx === -1 ? level.chain : level.chain.slice(idx + 1);
    const pinnedReview = attachPublicReview(store.get(row.id)?.attach ?? row.attach);
    for (const name of candidates) {
      if (isSkipped(name) || isUnavailable(name)) continue;
      const next = findRoute(policy, name);
      if (!next) continue;
      if (pinnedReview && !isStaticReviewProvider(next.provider)) continue;
      // §33.0: a forbidden public route is skipped in chain order like a
      // quota-held route; the zero-leak refusal is terminal only when the
      // chain offers no trusted successor.
      const qg = quotaGroupOf(next, name, policy);
      if (
        namesOf(name).some((n) => held.has(n)) ||
        held.has(qg) ||
        canonHeld.has(qg)
      ) {
        continue;
      }
      const resolved = resolvePolicyRoute(policy, name);
      const targetName = resolved?.name ?? name;
      const targetRoute = resolved?.route ?? next;
      let snapshot: PresetSnapshot;
      try {
        snapshot = await readPresetSnapshotForAdmission(deps.bbCli, targetRoute.preset, t);
        assertVerifiedPresetForRoute(targetName, targetRoute, snapshot, t);
      } catch (e) {
        if (e instanceof OrchestratorError) return refuseDispatch(row, opts, deps, e);
        throw e;
      }
      const launch = await launchZeroLeakInputs(context, policy, deps, targetName, targetRoute);
      const { gate: guarded } = await guardedGateInputs({
        row, route: targetRoute, routeName: targetName, preset: snapshot, policy,
        projectId: context.projectId,
        unconfirmedRepository: context.unconfirmedRepository,
        levelRole: roleForLevel(row.level, policy),
        workGraphStrict: isGraphStrict(deps, rowProjectId),
        allPublicClosed,
        verdict,
      }, deps);
      const gate = zeroLeakGate({
        route: targetRoute, routeName: targetName, policy, ...context, ...launch, ...guarded,
      }, t);
      if (!gate.allowed) {
        // The refusal that closed the public routes stays the reported one.
        if (!allPublicClosed) sandboxError = gate.error;
        if (gate.details.closesAllPublic === true) allPublicClosed = true;
        deniedRoutes.push(targetName);
        continue;
      }
      if (
        !store.updateRoute(row.id, {
          route: targetName,
          preset: targetRoute.preset,
          provider: targetRoute.provider,
          presetSnapshot: snapshot,
        }, row)
      ) {
        return null; // left `dispatching` meanwhile — another path owns it
      }
      (opts._skipped ??= []).push({ route: row.route, reason });
      opts._skipped.push(...deniedRoutes.map((route) => ({ route, reason: sandboxError?.code ?? "sandbox-not-implemented" })));
      const nextOpts: DispatchOpts = {
        ...opts,
        routeWarning: undefined,
        immutableBaseSha: undefined,
        confirmedProject: nextConfirmedProject,
      };
      return dispatchToRoute(store.get(row.id) ?? row, nextOpts, deps);
    }
    // §64.7 п.6: whatever kept each of them out, none may review this result.
    if (pinnedReview && candidates.length) {
      return refuseDispatch(row, opts, deps, publicReviewRouteUnavailable(t, candidates));
    }
    if (sandboxError) {
      return refuseDispatch(row, opts, deps, new OrchestratorError(
        sandboxError.code, sandboxError.message, sandboxError.hint,
        { ...sandboxError.details, skippedRoutes: deniedRoutes },
      ));
    }
    return null;
  };

  // §20.1 п.5 «маршрут занят»: a route with `maxActive` parks the row
  // `dispatching` under `queued_at` instead of falling to the next
  // route at once; `routeBusyWaitSeconds` out → the next route. The
  // gate runs INSIDE the dispatch path so a refusal lands at once
  // instead of parking the row behind a route it would never reach.
  const routeCap = policyRoute?.maxActive;
  // §41.5 п.1: foreign rows' quota groups are resolved using each row's own
  // project effective policy (delegation project or release-audit binding).
  const foreignRowPolicies = new Map<string, Policy | null>();
  if (policyRoute !== undefined && routeCap !== undefined && !deps.policyForProject && deps.loadPolicyForProject) {
    const pids = new Set<string>();
    for (const r of store.listActive()) {
      const rp = delegationEffectiveProjectId(store, r);
      if (rp) pids.add(rp);
    }
    for (const h of store.listActiveHelpers()) {
      if (h.project_id) pids.add(h.project_id);
    }
    for (const pid of pids) {
      const loaded = await deps.loadPolicyForProject(pid).catch(() => null);
      foreignRowPolicies.set(pid, loaded?.policy ?? null);
    }
  }
  const policyOfForeignProject = (pid: string | null | undefined): Policy | null => {
    if (!pid) return policy;
    if (deps.policyForProject) return deps.policyForProject(pid) ?? policy;
    if (foreignRowPolicies.has(pid)) return foreignRowPolicies.get(pid) ?? policy;
    return policy;
  };
  const busyGate =
    policyRoute !== undefined && routeCap !== undefined
      ? (): "queued" | "busy-expired" | null => {
          const group = quotaGroupOf(policyRoute, row.route, policy);
          // A freed slot goes to the first parked row: rows ahead of
          // this one are the dispatched ones (no queued_at) plus the
          // claims parked earlier — a newcomer queues behind every
          // parked row, a parked row only behind older claims. Helpers
          // on the same quotaGroup occupy a slot like a running row.
          // A row's queue rank — a dispatched row (-1) is ahead of
          // everyone; a parked claim keeps its queued_at position; a
          // row still dispatching (no thread, no queued_at) ranks LAST
          // so it neither occupies a slot it never claimed nor blocks
          // parked rows. Two parallel dispatchers tie on MAX and the
          // lower id wins — the later one queues instead of BOTH
          // parking behind a phantom.
          const rank = (x: DelegationRow) =>
            x.thread_id !== null
              ? -1
              : (x.queued_at ?? Number.MAX_SAFE_INTEGER);
          const myRank = rank(row);
          const busy =
            store
              .listActive()
              .filter((r) => {
                if (r.id === row.id) return false;
                // §58.6 п.2: a row waiting for the tracker holds no route.
                if (r.thread_id === null && store.taskProjectWait(r)) return false;
                const rPolicy = policyOfForeignProject(
                  delegationEffectiveProjectId(store, r),
                );
                return (
                  quotaGroupsOfRow(r, rPolicy).has(group) &&
                  (rank(r) < myRank ||
                    (rank(r) === myRank && r.id < row.id))
                );
              }).length +
            store
              .listActiveHelpers()
              .filter((h) => {
                if (h.route === null) return false;
                const hPolicy = policyOfForeignProject(h.project_id);
                const hr = findRoute(hPolicy, h.route);
                return (
                  (hr
                    ? quotaGroupOf(hr, h.route, hPolicy)
                    : canonicalQuotaGroup(h.route, hPolicy)) === group
                );
              }).length;
          if (busy >= routeCap) {
            if (row.queued_at == null) {
              store.setQueuedAt(row.id, now());
              return "queued";
            }
            const waitMs =
              (policyRoute.routeBusyWaitSeconds ??
                DEFAULT_ROUTE_BUSY_WAIT_SECONDS) * 1000;
            if (now() - row.queued_at < waitMs) return "queued";
            return "busy-expired";
          }
          // A free slot (or a first dispatch). The row keeps its
          // `queued_at` claim through this gate; the spawn path below
          // resets it right before spawning (`setQueuedAt(null)`) so a
          // later `dispatch-unknown` lands in the §7 reconcile, not
          // back in the queue-retry branch.
          return null;
        }
      : undefined;

  // §64.7 п.6: decided on commits, before any copy is made. From here on the
  // resolved SHA is used, never the name again.
  const publicLaunch = await admitPublicLaunch(row, opts, deps, {
    role, route: policyRoute, policy, projectId: rowProjectId,
  });
  const continueFrom = publicLaunch.sha ?? row.continue_from;
  opts.admittedFrom = publicLaunch.sha;

  let instructions: string | undefined;
  if (row.level !== "release-audit") {
    // §2.2: the «Работа с git» section leads --instructions; a continuation
    // round then adds «Заход N» (§4.1) — or, for auditor levels, the
    // «Проверяемый итог» line instead (§4.1 r23: a read-only role gets no
    // merge commands) — a `no_code` row drops the git memo entirely (§4.1
    // r28.1: its commit requirements would contradict the «задача без кода»
    // line) — then this call's extra instructions. In this shared step they
    // cover the §5.4 reissue path too.
    // §21.2: a researcher level's row gets neither the git memo nor the
    // round lines — its contract is the report, not commits.
    const resultRef =
      row.continue_from && role !== "researcher"
        ? store.resultRefForSha(row.task_key, row.continue_from)
        : null;
    const spec = parseAttachSpec(row.attach);
    // §20.1 п.4: the `--attach` paths ride in the instructions as a
    // list — the agent opens them in its own working copy.
    const attachLine = spec.paths.length
      ? t("instr.attachList", { list: spec.paths.join(", ") })
      : undefined;
    const contractForTask = resolveTaskSpecContract(row.task_key, store, null);
    let specReviewPrompt: string | undefined;
    if (role === "auditor" && row.attach) {
      try {
        const att = JSON.parse(row.attach);
        if (att && att.kind === "spec_review" && att.baseSha && att.headSha) {
          const docsList =
            att.specPaths && att.specPaths.length > 0
              ? att.specPaths.join(", ")
              : "спецификации задачи";
          specReviewPrompt = `Диапазон проверки спецификации: ${att.baseSha}..${att.headSha}, документы: ${docsList}.\nУбедись, что проверяются исключительно изменения спецификации/документации в указанном диапазоне и нет изменений кода.`;
          if (att.contractBaseSha && Array.isArray(att.driftPaths) && att.driftPaths.length > 0) {
            specReviewPrompt += `\nПринятая редакция: ${att.contractBaseSha}. Дополнительно проверь полный дифф документов, изменённых после принятия вне диапазона (принятые правки задачи не должны пропасть): git diff ${att.contractBaseSha} ${att.headSha} -- ${att.driftPaths.join(" ")}`;
          }
          const windowBlock = formatAcceptedWindowPrompt(att.acceptedWindow);
          if (windowBlock) {
            specReviewPrompt += `\n\n${windowBlock}`;
          }
        }
      } catch {}
    }
    const mechanicalPrompt =
      role === "auditor" &&
      contractForTask?.kind === "mechanical" &&
      contractForTask.mechanicalBasis
        ? `Внимание: задача заявлена как механическая работа без изменения поведения (§31.9).\nЗаявленное основание: "${contractForTask.mechanicalBasis}".\nПроверь по фактическому диффу, что изменения действительно носят исключительно механический характер и не изменяют поведение системы.`
        : undefined;
    // §57.5 п.3 (PLUG-607): the round starts from a commit the target branch
    // has moved past — merging it may conflict in a document header.
    const targetAheadLine =
      role === "executor" && row.no_code !== 1 && rowRolePackRev?.git_mode !== "none" &&
      row.continue_from && (await isTargetAhead(row, row.continue_from, rowProjectId, deps))
        ? t("instr.targetAhead")
        : undefined;
    const dispatchInstructions = attachDispatchInstructions(row.attach);
    const extra =
      [
        opts.routeWarning?.trim(),
        dispatchInstructions?.trim(),
        attachLine?.trim(),
        publicLaunch.review && publicReviewRangeLine(publicLaunch.review.base, publicLaunch.review.head),
        specReviewPrompt?.trim(),
        mechanicalPrompt?.trim(),
        targetAheadLine,
      ]
        .filter(Boolean)
        .join("\n\n") || undefined;
    instructions = rowRolePackRev?.git_mode === "none"
      ? mergeDispatchInstructions(undefined, extra, t("del.rolePackNoGit"), row.no_code === 1, t, role === "executor")
      : mergeDispatchInstructions(
        role === "researcher" || role === "architect"
          ? undefined
          : deps.gitInstructions?.(rowProjectId),
        extra,
        continueFrom && (row.continue_from || publicLaunch.review) && role !== "researcher"
          ? role === "auditor" || role === "architect"
            ? reviewRoundLine(
                continueFrom,
                resultRef?.branch,
                resultRef?.round,
                t,
              )
            : roundSection(
                row.round,
                continueFrom,
                resultRef?.branch,
                t,
              )
          : undefined,
        row.no_code === 1,
        t,
        role === "executor",
      );
  }
  const innerOpts: DispatchOpts = {
    ...opts,
    busyGate,
  };
  // §33.0 uses only own spawn, including after a schema refusal.
  try {
    const res = await dispatchViaSpawn(row, instructions, innerOpts, deps);
    if (opts._skipped?.length) res.skipped = opts._skipped;
    return res;
  } catch (e) {
    if (e instanceof RouteBusyExpired) {
      const advanced = await advanceRoute("route-busy");
      if (advanced) return advanced;
      await refuseDispatch(
        row,
        opts,
        deps,
        (deps.t ?? T_RU)("del.routeBusyExhausted", { route: row.route }),
        "route-busy-timeout",
      );
    }
    if (!(e instanceof SpawnSchemaRefusal)) throw e;
    // ADR-0049: the release auditor never falls back to `bb tasks
    // dispatch` after a schema refusal — the fallback would lose the
    // strict release binding and silently continue under another owner.
    if (row.level === "release-audit") {
      store.inTransaction(() => {
        store.addSetupError(row.id, "spawn-schema-rejected", message(e));
        store.addSetupError(row.id, "dispatch-unknown", message(e));
        store.addSetupError(row.id, "coordinator-cancel-pending", "spawn-schema-rejected outcome unknown");
      });
      throw new OrchestratorError("spawn-schema-rejected", message(e));
    }
    // §30.9 and ADR-0049: fallback to `bb tasks dispatch` is completely
    // banned for all r30+ delegations because it cannot propagate
    // `pluginMetadata.delegationId`. A schema refusal is an explicit refusal.
    store.addSetupError(row.id, "spawn-schema-rejected", message(e));
    return await refuseDispatch(
      row,
      opts,
      deps,
      `spawn-schema-rejected: ${message(e)}`,
      "dispatch-failed",
    );
  }
}

/** §64.2 п.7: the effective graph mode of the row's project, read anew. */
const isGraphStrict = (deps: Pick<DispatchStepsDeps, "workGraphMode">, projectId: string | null | undefined): boolean =>
  (typeof deps.workGraphMode === "function" ? deps.workGraphMode(projectId ?? undefined) : deps.workGraphMode) === "strict";

/** §64.7 п.6 at the one point every launch passes: manual, queued, parked,
 * advanced and reissued alike. A guarded round may work on an unadmitted
 * commit — it runs in the sandbox; a code review of one gets the pinned range
 * and a static provider; anything else is refused before a copy exists. */
async function admitPublicLaunch(
  row: DelegationRow,
  opts: DispatchOpts,
  deps: DispatchStepsDeps,
  launch: {
    role: string;
    route: PolicyRoute | undefined;
    policy: Policy | null;
    projectId: string | null;
  },
): Promise<{ sha: string | null; review: { base: string; head: string } | null }> {
  const { store } = deps;
  const t = deps.t ?? T_RU;
  const none = { sha: null, review: null };
  if (row.level === "release-audit") return none; // `release` admits its own commit
  const attach = store.get(row.id)?.attach ?? row.attach;
  const guarded = classifyGuardedRoute({
    route: launch.route ?? { provider: row.provider },
    preset: attachPresetSnapshot(attach),
    policy: launch.policy,
    projectId: launch.projectId,
    levelName: row.level,
    levelRole: launch.role,
    noCode: row.no_code === 1,
    workGraphStrict: isGraphStrict(deps, launch.projectId),
  });
  if (guarded.guarded && !guarded.configViolation) return none;

  const spec = parseDelegateAttach(attach) as { kind?: unknown; from?: unknown; headSha?: unknown };
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const codeReview = launch.role === "auditor" && spec.kind !== "spec_review";
  const start = attachContinueBase(attach) ?? text(opts.from) ?? row.continue_from ?? text(spec.from);
  const repoRoot = () => packetRepoRoot(row, deps);
  let sha: string | null = null;
  let review: { base: string; head: string } | null = null;
  for (const ref of new Set([start, text(spec.headSha)])) {
    if (!ref) continue;
    const state = await publicAdmission({ store, repoRoot, ref, projectId: launch.projectId });
    if (state.admitted) {
      if (ref === start) sha = state.sha;
      continue;
    }
    if (!codeReview || !state.sha || !state.base || (review && review.head !== state.sha)) {
      return refuseDispatch(row, opts, deps, publicResultNotAdmitted(t));
    }
    if (guarded.guarded || !isStaticReviewProvider(row.provider)) {
      return refuseDispatch(row, opts, deps, publicReviewRouteUnavailable(t, [row.route]));
    }
    review = { base: state.base, head: state.sha };
    sha = state.sha;
  }
  // A reissue copies `attach`: an old range or verdict never survives.
  if (review || attachPublicReview(attach)) {
    row.attach = withPublicReview(attach, review);
    store.setAttach(row.id, row.attach);
  }
  return { sha, review };
}

/** §57.5 п.3: the published target is not merged into `baseSha`. No ref, no
 * local copy or no answer from git — false: the dispatch goes on unchanged. */
async function isTargetAhead(
  row: DelegationRow,
  baseSha: string,
  projectId: string | null | undefined,
  deps: Pick<DispatchStepsDeps, "cmd" | "repoRoot" | "resolveRepoRoot" | "project" | "resolveProject">,
): Promise<boolean> {
  if (!deps.cmd) return false;
  try {
    const cwd = deps.repoRoot ?? (await deps.resolveRepoRoot?.(row));
    if (!cwd) return false;
    const project =
      projectId && deps.resolveProject
        ? await deps.resolveProject(projectId)
        : deps.project;
    const target = await resolveGateTargetBase({
      cmd: deps.cmd,
      cwd,
      targetRef: `refs/remotes/origin/${gateTargetBranch(project)}`,
      checkedSha: baseSha,
    });
    return target.kind === "merged-part" || target.kind === "ambiguous";
  } catch {
    return false;
  }
}

/** §20.1 п.5: the parked wait ran out inside the dispatch path — the
 * row moves to the next chain route (`dispatchToRoute` handles it). */
class RouteBusyExpired extends Error {
  constructor() {
    super("route-busy");
    this.name = "RouteBusyExpired";
  }
}

/** Thrown inside `dispatchViaSpawn` when the server refuses the spawn at
 * the schema level over the parent/visibility fields (r30 е 3). */
class SpawnSchemaRefusal extends Error {
  constructor(message_: string) {
    super(message_);
    this.name = "SpawnSchemaRefusal";
  }
}

/** The tracker is the only source of a normal task's current project. */
export async function readLinkedTaskProjectId(bbCli: BbCli, taskKey: string): Promise<string> {
  const shown = await runJson<TaskShowResponse>(
    bbCli, ["tasks", "show", taskKey, "--json"], { timeoutMs: 15_000 },
  ).catch(() => null);
  return linkedProjectId(shown);
}

function linkedProjectId(shown: TaskShowResponse | null | undefined): string {
  return typeof shown?.project?.linkedBbProjectId === "string"
    ? shown.project.linkedBbProjectId
    : "";
}

export type DelegationAdmissionContext = {
  projectId: string;
  /** §49.3: tracker confirmation outcome for non-release-audit rows. */
  taskProject?: TaskProjectOutcome;
  /** §49.3 п.1а / п.2з: future reissue row project (populated when `forReissue` is set). */
  reissueProjectId?: string | null;
} & Partial<ReturnType<typeof releaseAuditAdmissionContext>> & {
    /** §33.0 п.3: `--privacy` stored with the delegation. */
    privacy?: ZeroLeakPrivacy;
    /** Stored confidential touch (re-matched with `attachPaths`). */
    touchesConfidentialPaths?: boolean;
    attachPaths?: string[];
    /** Zero-Leak §3.2 п.3: the task diff(s) re-read on every admission. */
    diffs?: TaskDiffSource[];
  };

type TouchDeps = Pick<DispatchStepsDeps, "store"> &
  Partial<Pick<DispatchStepsDeps, "cmd" | "repoRoot" | "resolveRepoRoot">>;
/** The task's repository for the packet and the snapshot of a stored row. */
async function packetRepoRoot(
  row: DelegationRow,
  deps: Pick<DispatchStepsDeps, "repoRoot" | "resolveRepoRoot">,
): Promise<string | undefined> {
  return deps.repoRoot ?? (await deps.resolveRepoRoot?.(row).catch(() => undefined));
}

/** §64.3: what the shared packet assembly needs from the launch deps. */
export function publicPacketDeps(
  deps: Pick<PublicPacketDeps, "store" | "bbCli" | "cmd" | "log"> & { publicEgress?: PublicEgressRuntime },
  repoRoot: string | null | undefined,
): PublicPacketDeps {
  const serverUrl = deps.publicEgress?.serverUrl?.();
  return {
    store: deps.store,
    bbCli: deps.bbCli,
    cmd: deps.cmd,
    repoRoot,
    log: deps.log,
    ...(serverUrl ? { serverUrl } : {}),
  };
}

type AdmissionDeps = TouchDeps &
  Pick<DispatchStepsDeps, "bbCli"> &
  Partial<Pick<DispatchStepsDeps, "log" | "now" | "sleep">>;

/** The task's own diff: the stored exact range (`baseSha`/`headSha` of a
 * spec_review or of an explicit `--base-sha/--head-sha`) diffed as
 * `<base> <head>`, plus the branch tip the task continues from (or its
 * latest result) against `merge-base origin/<default> <head>` when it
 * differs from that range end or no range is stored. */
async function taskBranchDiffSources(
  row: DelegationRow,
  deps: TouchDeps,
): Promise<TaskDiffSource[]> {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  let from: string | undefined;
  let baseSha: string | undefined;
  let headSha: string | undefined;
  try {
    const parsed = row.attach ? JSON.parse(row.attach) : null;
    from = str(parsed?.from);
    baseSha = str(parsed?.baseSha);
    headSha = str(parsed?.headSha);
  } catch {
    // malformed legacy attach: no explicit --from / range
  }
  const taskHead = row.continue_from ?? from ??
    deps.store.latestResultByTask?.(row.task_key)?.result_sha ?? null;
  if (!taskHead && !headSha) return [];
  const repoRoot = deps.repoRoot ??
    (deps.resolveRepoRoot ? await deps.resolveRepoRoot(row).catch(() => undefined) : undefined);
  return taskDiffSourcesFor({ repoRoot: repoRoot ?? null, base: baseSha, head: headSha, taskHead });
}

/** The `release-audit` range: `<audit base> <audit head>` in the release copy. */
function releaseAuditDiffSources(
  release: ReleaseRow | undefined | null,
  binding: ZeroLeakReleaseRepoBinding | null | undefined,
): TaskDiffSource[] {
  if (!release) return [];
  const head = release.audit_head_sha ?? release.head_sha ?? null;
  if (!head) return [];
  return [{
    repoRoot: release.repo_path || release.repo_root || null,
    base: binding?.audit_base_sha ?? release.remote_base_sha ?? null,
    head,
  }];
}

/** The stored zero-leak launch inputs of a row (attach), shared by the
 * dispatch, the busy-route advance and the watchdog. */
function storedLaunchContext(row: DelegationRow) {
  const launch = attachZeroLeakLaunch(row.attach);
  return {
    privacy: launch.privacy,
    touchesConfidentialPaths: launch.touchesConfidentialPaths,
    attachPaths: parseAttachSpec(row.attach).paths,
  };
}

export async function delegationAdmissionContext(
  row: DelegationRow,
  deps: AdmissionDeps,
  auditRootId?: number,
  /** An outcome already read — `unavailable` too, so it is not asked again. */
  knownOutcome?: TaskProjectOutcome,
  opts?: { forReissue?: boolean },
): Promise<DelegationAdmissionContext> {
  if (row.level !== "release-audit") {
    const taskProject: TaskProjectOutcome =
      knownOutcome ??
      (await confirmTaskProject(deps.bbCli, row.task_key, {
        store: deps.store,
        log: deps.log,
        now: deps.now,
        sleep: deps.sleep,
      }));
    const confirmedPid = taskProject.status === "confirmed" ? taskProject.projectId : "";
    const reissueProjectId =
      opts?.forReissue && taskProject.status !== "not-found"
        ? workingTaskProject(deps.store, row.task_key, taskProject, {
            fallbackRow: row,
          }).projectId
        : undefined;
    const rowProjectForAdmission = opts?.forReissue ? reissueProjectId : row.project_id;
    // §58.7 п.1: a moved chain keeps public routes closed — its materials may
    // have been assembled in the old project's copy.
    const projectMismatch =
      isTaskProjectMismatch(rowProjectForAdmission, confirmedPid) ||
      deps.store.chainProjectMoved(row);
    return {
      projectId: confirmedPid,
      taskProject,
      ...(opts?.forReissue ? { reissueProjectId: reissueProjectId ?? null } : {}),
      ...(projectMismatch ? { unconfirmedRepository: true } : {}),
      ...storedLaunchContext(row),
      diffs: await taskBranchDiffSources(row, deps),
    };
  }
  return { ...releaseAuditAdmissionContext(deps.store, row, auditRootId), ...storedLaunchContext(row) };
}

function releaseAuditAdmissionContext(store: DelegationStore, row: DelegationRow, auditRootId?: number) {
  const release = store.auditingReleaseByAuditRoot(auditRootId ?? store.reissueChainRootId(row));
  const stored = attachReleaseRepoBinding(row.attach);
  const binding = stored?.release_id === release?.id ? stored : null;
  return {
    projectId: binding?.project_id ?? release?.settings_project_id ?? release?.project_id ?? row.project_id ?? "",
    hasUntrustedOperatorMetadata: binding?.has_untrusted_operator_metadata,
    unconfirmedRepository: binding?.has_unconfirmed_docs_map !== false,
    binding,
    release,
    ...storedLaunchContext(row),
    diffs: releaseAuditDiffSources(release, binding),
  };
}

/** Legacy Git recovery serves trusted routes only. It never writes a
 * verified binding onto the old delegation. */
async function recoverLegacyReleaseBinding(
  context: DelegationAdmissionContext,
  deps: DispatchStepsDeps,
): Promise<ZeroLeakReleaseRepoBinding | null> {
  const { release, projectId } = context;
  const repoPath = release?.repo_path || release?.repo_root || "";
  if (!release || !projectId || !repoPath || !deps.cmd) return null;
  try {
    if (release.host_id && release.host_id !== await deps.localHostId?.()) return null;
    const identity = await releaseGitIdentity(deps, repoPath);
    if (!identity) return null;
    return {
      project_id: projectId,
      origin: identity.origin,
      git_common_dir: identity.gitCommonDir,
      has_untrusted_operator_metadata: true,
      release_id: release.id,
    };
  } catch {
    return null;
  }
}

async function releaseGitIdentity(
  deps: DispatchStepsDeps,
  repoPath: string,
): Promise<{ origin: string; gitCommonDir: string } | null> {
  if (!deps.cmd) return null;
  try {
    const [origin, commonDir] = await Promise.all([
      deps.cmd.run("git", ["-C", repoPath, "remote", "get-url", "origin"], { timeoutMs: 15_000 }),
      deps.cmd.run("git", ["-C", repoPath, "rev-parse", "--git-common-dir"], { timeoutMs: 15_000 }),
    ]);
    if (origin.exitCode !== 0 || origin.timedOut || commonDir.exitCode !== 0 || commonDir.timedOut) return null;
    const dir = commonDir.stdout.trim();
    const normalizedOrigin = normalizeGitOrigin(origin.stdout);
    if (!dir || !normalizedOrigin) return null;
    return {
      origin: normalizedOrigin,
      gitCommonDir: realpathSync(pathIsAbsolute(dir) ? dir : resolvePath(repoPath, dir)),
    };
  } catch {
    return null;
  }
}

function sameReleaseGitIdentity(
  identity: { origin: string; gitCommonDir: string } | null,
  binding: ZeroLeakReleaseRepoBinding,
): boolean {
  return Boolean(identity?.origin && identity.origin === binding.origin &&
    identity.gitCommonDir === binding.git_common_dir);
}

async function confirmReleaseEnvironment(
  deps: DispatchStepsDeps,
  binding: ZeroLeakReleaseRepoBinding,
  environment: { type: string; hostId?: string },
  coordinatorThreadId?: string | null,
): Promise<{ hostId: string; repoPath: string } | null> {
  if (!deps.cmd) return null;
  try {
    const localHost = await deps.localHostId?.() ?? "";
    if (!localHost) return null;
    const targetHost = environment.hostId ?? localHost;
    if (targetHost !== localHost) return null;
    const readProjects = () => runJson<BbProjectListItem[]>(
      deps.bbCli, ["project", "list", "--json"], { timeoutMs: 30_000 },
    );
    const projects = await readProjects();
    if (environment.type === "project-default") {
      // BB resolves `project-default` dynamically: a same-project parent
      // supplies either its environment or at least its host, and the
      // project may have several sources. Every possible resolution must
      // therefore be proven local and bound to the audited repository.
      const sources = projects.find((project) => project.id === binding.project_id)?.sources ?? [];
      const verifiedPaths: string[] = [];
      let repoPath: string | null = null;
      for (const source of sources) {
        if (
          source.type !== "local_path" ||
          !source.path ||
          (source.hostId && source.hostId !== localHost)
        ) {
          return null;
        }
        const path = realpathSync(source.path);
        if (!sameReleaseGitIdentity(await releaseGitIdentity(deps, path), binding)) {
          return null;
        }
        verifiedPaths.push(path);
        if (!repoPath || source.isDefault) repoPath = path;
      }
      if (!repoPath || !coordinatorThreadId || !deps.threads?.get) return null;
      const parentThread = await deps.threads.get({
        threadId: coordinatorThreadId,
        include: "environment",
      }).catch(() => null);
      if (!parentThread || typeof parentThread.projectId !== "string") return null;
      if (parentThread.projectId === binding.project_id) {
        const parentEnv = parentThread.environment;
        if (
          !parentEnv ||
          parentEnv.hostId !== localHost ||
          parentEnv.isGitRepo !== true ||
          !parentEnv.path ||
          (parentEnv.projectId && parentEnv.projectId !== binding.project_id) ||
          (parentEnv.status && parentEnv.status !== "ready")
        ) {
          return null;
        }
        const parentPath = realpathSync(parentEnv.path);
        if (!sameReleaseGitIdentity(await releaseGitIdentity(deps, parentPath), binding)) {
          return null;
        }
        repoPath = parentPath;
      }
      const freshProjects = await readProjects();
      const freshSources = freshProjects.find((project) => project.id === binding.project_id)?.sources ?? [];
      if (freshSources.length !== sources.length || freshSources.some((source, index) => {
        const verified = sources[index]!;
        return source.type !== verified.type || !source.path || source.path !== verified.path ||
          source.hostId !== verified.hostId || source.isDefault !== verified.isDefault ||
          realpathSync(source.path) !== verifiedPaths[index];
      })) return null;
      return { hostId: targetHost, repoPath };
    }
    const sourcePath = projectRepoPath(projects, binding.project_id, targetHost, localHost);
    if (!sourcePath) return null;
    const repoPath = realpathSync(sourcePath);
    if (!sameReleaseGitIdentity(await releaseGitIdentity(deps, repoPath), binding)) return null;
    const freshSourcePath = projectRepoPath(await readProjects(), binding.project_id, targetHost, localHost);
    if (freshSourcePath !== sourcePath || realpathSync(freshSourcePath) !== repoPath) return null;
    return { hostId: targetHost, repoPath };
  } catch {
    return null;
  }
}

/** `true` when `path` is an absolute checkout root with a `.git` entry
 * (directory or worktree file) on the plugin host — the git source BB
 * makes a managed worktree from. Unreadable → false (fail-closed). */
function isGitSourceRoot(path: string | null | undefined): boolean {
  if (!path || !pathIsAbsolute(path)) return false;
  try {
    return existsSync(joinPath(path, ".git"));
  } catch {
    return false;
  }
}

/** Zero-Leak §3.2 п.1 / Б4: resolve the launch host before probing. A
 * same-project parent supplies its host; otherwise all project sources
 * must agree on one host. The launch keeps BB's own workspace kind — a
 * separate managed git worktree — so the host must carry a git source of
 * the project (and a same-project parent must sit in a git work tree:
 * BB would reuse a non-git parent copy instead). Anything unconfirmed is
 * `null` → fail-closed `sandbox-unavailable` before spawn. */
async function resolveProjectDefaultSandboxEnvironment(
  deps: Pick<DispatchStepsDeps, "bbCli" | "threads" | "localHostId">,
  projectId: string | null | undefined,
  coordinatorThreadId: string | null | undefined,
): Promise<{ hostId: string } | null> {
  if (!projectId) return null;
  try {
    let hostId: string | undefined;
    if (coordinatorThreadId) {
      if (!deps.threads?.get) return null;
      const parent = await deps.threads.get({ threadId: coordinatorThreadId, include: "environment" });
      if (!parent || typeof parent.projectId !== "string") return null;
      if (parent.projectId === projectId) {
        const env = parent.environment;
        const parentHost = env?.hostId?.trim();
        if (!parentHost || !env?.path || !pathIsAbsolute(env.path) ||
            (env.projectId && env.projectId !== projectId) ||
            (env.status && env.status !== "ready")) return null;
        // BB reuses a non-git parent copy instead of a managed worktree.
        if (env.isGitRepo !== true) return null;
        hostId = parentHost;
      }
    }
    const localHost = (await deps.localHostId?.())?.trim() ?? "";
    const projects = await runJson<BbProjectListItem[]>(
      deps.bbCli, ["project", "list", "--json"], { timeoutMs: 30_000 },
    );
    const sources = Array.isArray(projects)
      ? projects.find((project) => project.id === projectId)?.sources ?? []
      : [];
    if (!hostId) {
      const hosts = new Set(sources.map((source) =>
        source.hostId?.trim() || (source.type === "local_path" ? localHost : "")));
      const [only] = hosts;
      if (hosts.size !== 1 || !only) return null;
      hostId = only;
    }
    const sourcePath = projectLocalPath(sources, hostId, localHost);
    if (!isGitSourceRoot(sourcePath)) return null;
    return { hostId };
  } catch {
    return null;
  }
}

/** The plugin-sdk HTTP error shape: `Error` + `code: string|null` +
 * numeric `status` (+ optional `details`). */
interface BbHttpError extends Error {
  code: string | null;
  status: number;
  details?: { reason?: string; message?: string };
}

function isBbHttpError(e: unknown): e is BbHttpError {
  return (
    e instanceof Error &&
    "status" in e &&
    typeof (e as { status?: unknown }).status === "number" &&
    "code" in e &&
    (typeof (e as { code?: unknown }).code === "string" ||
      (e as { code?: unknown }).code === null)
  );
}

const OWN_SPAWN_FIELDS_RE =
  /parent_?thread_?id|parent_?notifications|visibility/i;
const SCHEMA_WORDING_RE =
  /unrecogni[sz]ed|unknown|unexpected|not allowed|invalid|missing|required|strict/i;
const SCHEMA_REFUSAL_CODES = new Set([
  "invalid_request",
  "invalid_params",
  "bad_request",
  "unrecognized_keys",
  "validation_error",
]);

/** r30 е 3: a 4xx whose wording pins the refusal to the own-spawn fields
 * — `parentThreadId`, `parentNotifications`, `visibility`. A generic
 * provider/preset/target 4xx stays an explicit refusal, no fallback. */
function isSpawnSchemaRefusal(e: unknown): boolean {
  if (!isBbHttpError(e) || e.status < 400 || e.status >= 500) return false;
  if (e.code !== null && !SCHEMA_REFUSAL_CODES.has(e.code)) return false;
  const text = `${e.message} ${JSON.stringify(e.details ?? {})}`;
  return OWN_SPAWN_FIELDS_RE.test(text) && SCHEMA_WORDING_RE.test(text);
}

/** r30 в: the tasks plugin's `mapSpawnTargetError` — a `new-worktree`
 * spawn whose target is unusable surfaces as `spawn_target_invalid`
 * with the wording BB's delegate produces. */
const SPAWN_TARGET_ERROR_CODES = new Set([
  "host_not_found",
  "host_unavailable",
  "invalid_request",
  "project_unavailable",
  "unsupported_host",
  "workspace_unavailable",
]);

function mapSpawnTargetError(
  e: unknown,
  p: PresetShowResponse["preset"],
): unknown {
  if (
    p?.environmentKind === "new-worktree" &&
    isBbHttpError(e) &&
    e.code !== null &&
    SPAWN_TARGET_ERROR_CODES.has(e.code)
  ) {
    const msg = e.message.replace(/^HTTP \d+:\s*/u, "");
    return Object.assign(
      new Error(
        `Could not create a worktree on ${p.machineId ?? "the default machine"} ` +
          `from ${p.baseBranch ?? "the default branch"}: ${msg}`,
      ),
      { code: "spawn_target_invalid", status: e.status },
    );
  }
  return e;
}

/* ── §4 r30 (б): the BB `buildSeedPrompt` template, copied so the
 * executor's first message looks exactly like a `bb tasks dispatch`
 * seed. Template drift on bb upgrades is the accepted risk — the whole
 * template lives here and a test pins its sections. */

const WIDE_GRAPHEME_RE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Yi}⺀-〾㈀-㏿︰-﹯！-｠￠-￦]/u;
const EMOJI_GRAPHEME_RE =
  /^(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F|[#*0-9]\uFE0F?\u20E3)/u;
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", {
  granularity: "grapheme",
});

const graphemeWidth = (g: string) =>
  g.length === 0
    ? 0
    : EMOJI_GRAPHEME_RE.test(g) || WIDE_GRAPHEME_RE.test(g)
      ? 2
      : 1;

/** BB `truncateToWidth`: clip to a display width (CJK/emoji count 2). */
export function truncateToWidth(text: string, width: number): string {
  let used = 0;
  let end = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    const next = used + graphemeWidth(seg.segment);
    if (next > width) break;
    used = next;
    end = seg.index + seg.segment.length;
  }
  return text.slice(0, end);
}

/** BB `delegatedThreadTitle`: `KEY · title`, display width ≤ 120. */
export const delegatedThreadTitle = (key: string, title: string) =>
  truncateToWidth(`${key} · ${title}`, 120);

const SECTION = (name: string, body: string) => `## ${name}\n\n${body}`;

/** §4 r30 (б): BB 0.49.0 `buildSeedPrompt`, same sections and order. */
export function buildSeedPrompt(input: {
  task: { key: string; title: string; description?: string };
  project: { name?: string; linkedBbProjectId?: string | null };
  subtasks: NonNullable<TaskShowResponse["subtasks"]>;
  attachments: NonNullable<TaskShowResponse["attachments"]>;
  recentComments: NonNullable<TaskShowResponse["comments"]>;
  presetInstructions?: string;
  extraInstructions?: string;
  /** §6.4 п.2 (PLUG-486): when running on an isolated remote worker where
   * `/api/v1/*` is closed, replace `bb tasks` CLI calls with final-response reporting. */
  remoteWorker?: boolean;
}): string {
  const reportBackBody = input.remoteWorker
    ? `You are working on task ${input.task.key} in an isolated external worker workspace ` +
      `where direct /api/v1/* access to the primary server is closed. ` +
      `Do NOT run bb tasks, bb thread, or git push. ` +
      `Commit all your work to the current Git branch in this workspace, and return a ` +
      `structured final summary (changes made, verification results, or any blockage) ` +
      `in your final response message. The primary server will pull your commits into ` +
      `quarantine, post the tracker comment, and update the task status to in_review.`
    : `You are working on task ${input.task.key}. Use the bb tasks CLI: ` +
      `comment substantive updates (bb tasks comment ${input.task.key} ` +
      `--body ...), attach result artifacts, set status when done ` +
      `(bb tasks update ${input.task.key} --status in_review) or ` +
      `explain blockage in a comment. Your thread is already attached ` +
      `to the task.`;
  const sections = [
    `# ${input.task.key} · ${input.task.title}`,
    SECTION(
      "Description",
      (input.task.description ?? "").trim() || "No description provided.",
    ),
    SECTION(
      "Project context",
      `- Name: ${input.project.name}\n` +
        `- Linked bb project: ${input.project.linkedBbProjectId ?? "Not linked"}`,
    ),
    SECTION(
      "Sub-tasks",
      input.subtasks.length
        ? input.subtasks
            .map((t) => `- ${t.key} · ${t.title} (${t.status})`)
            .join("\n")
        : "None.",
    ),
    SECTION(
      "Attachments",
      input.attachments.length
        ? input.attachments
            .map(
              (t) =>
                `- ${t.fileName} · ${t.id}\n` +
                `  Fetch with: bb tasks attachment get ${t.id} --out <path>`,
            )
            .join("\n")
        : "None.",
    ),
    SECTION(
      "Recent comments",
      input.recentComments.length
        ? input.recentComments
            .map(
              (t) =>
                `### ${t.authorName} · ${t.kind} · ${t.createdAt}\n\n${t.body}`,
            )
            .join("\n\n")
        : "None.",
    ),
    SECTION("Report-back contract", reportBackBody),
  ];
  sections.push(
    ...instructionSections(input.presetInstructions, input.extraInstructions),
  );
  return `${sections.join("\n\n")}\n`;
}

/** The «Preset instructions»/«Additional instructions» sections of the
 * seed prompt. */
function instructionSections(
  presetInstructions?: string,
  extraInstructions?: string,
): string[] {
  const out: string[] = [];
  if (presetInstructions?.trim()) {
    out.push(SECTION("Preset instructions", presetInstructions.trim()));
  }
  if (extraInstructions?.trim()) {
    out.push(SECTION("Additional instructions", extraInstructions.trim()));
  }
  return out;
}

/* ── dispatch paths ── */

/**
 * §58.6 п.2: the tracker is silent at launch. The watchdog keeps the row
 * `dispatching` in the busy-route queue and asks again next tick; a command
 * refuses (§49.2 п.3).
 */
async function holdForTaskProject(
  row: DelegationRow,
  opts: DispatchOpts,
  deps: DispatchStepsDeps,
  outcome: TaskProjectUnavailableOutcome,
): Promise<DispatchStepsResult> {
  const at = (deps.now ?? Date.now)();
  const caller: TaskProjectCaller = opts.onDispatchFailure === "fail" ? "watchdog" : "delegate";
  const wait = caller === "watchdog" ? deps.store.waitForTaskProject(row.id, at) : null;
  if (caller === "delegate" || wait?.started) {
    recordTaskProjectUnavailable(
      deps.store,
      {
        taskKey: row.task_key,
        reason: outcome.reason,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        caller,
      },
      at,
    );
  }
  if (caller === "delegate") {
    return refuseDispatch(row, opts, deps, taskProjectUnavailableError(row.task_key, outcome, deps.t));
  }
  // Null: a cancellation owns the row now.
  return { threadId: null, status: wait ? "queued" : "cancelled", setupErrors: [] };
}

/** An explicit refusal known before — or decided after — the dispatch
 * attempt: the refusal comment (caller-initiated only), then remove the
 * record (`onDispatchFailure: remove`, §4 п.3) or mark it `failed`
 * (`fail` — the §5.4 reissue rows must never silently vanish) and throw
 * `dispatch-failed` — or the caller's own code (`route-busy-timeout`,
 * `preset-not-allowed`). */
async function refuseDispatch(
  row: DelegationRow,
  opts: DispatchOpts,
  deps: DispatchStepsDeps,
  refusal: string | OrchestratorError,
  code = "dispatch-failed",
): Promise<never> {
  deps.workerPoolHealth?.releaseDelegateSlot(row.id);
  const error = typeof refusal === "string" ? new OrchestratorError(code, refusal) : refusal;
  const detail = error.message;
  code = error.code;
  const queueRefusal = deps.store.hasQueueClaim(row) &&
    (code === "needs-configuration" || code === "route-busy-timeout");
  if (isZeroLeakRefusal(error) || code === "audit-input-lost" || queueRefusal) {
    const recorded = deps.store.failUnspawnedDelegation(row, error);
    // The release pump delivers queued and reissued audit refusals.
    const current = deps.store.get(row.id) ?? row;
    if (
      recorded &&
      (row.level !== "release-audit" || opts.commentOnRefusal) &&
      !deps.store.isRoleDetached(current.coordinator_thread_id)
    ) {
      await runChecked(deps.bbCli, [
        "thread", "tell", current.coordinator_thread_id, `${error.code}: ${detail}`,
      ]).catch(() => {});
    }
    throw error;
  }
  const machineCode =
    (/^([a-z0-9_:-]+):/i.exec(detail)?.[1]) ??
    (code !== "dispatch-failed" ? code : "dispatch-failed");
  const t = deps.t ?? T_RU;
  // §17.2 (e2e 6 + PLUG-211 С4): an undispatchable route (bad reasoning
  // level, removed model) leaves its reason as a task comment — once.
  // The watchdog reissue path skips this (its `report` comments the
  // task itself); only caller-initiated dispatches opt in.
  if (opts.commentOnRefusal && code !== "task-not-found") {
    try {
      await runChecked(deps.bbCli, [
        "tasks",
        "comment",
        row.task_key,
        "--body",
        t("del.dispatchRefused", {
          route: row.route,
          detail: detail.slice(0, 500),
        }),
      ]);
    } catch {
      // A failed comment must not hide the dispatch refusal itself.
    }
  }
  const current = deps.store.get(row.id);
  if (!current || current.status === "cancelled" ||
      deps.store.findSetupError(current, "coordinator-cancel-pending")) throw error;
  if (opts.onDispatchFailure === "fail") {
    // ADR-0049: a proven pre-spawn refusal of a REISSUE is terminal, but
    // the reissue decision survives a process crash. The terminal status,
    // `reissue-pending` and the machine-readable refusal state are one
    // store transaction — never a bare `failed` row that the pump can
    // mistake for an exhausted chain.
    if (
      row.level === "release-audit" &&
      row.reissue_of != null &&
      deps.store.failReleaseAuditDispatchRefused(row.id, detail, machineCode)
    ) {
      // written atomically above
    } else {
      deps.store.inTransaction(() => {
        if (deps.store.hasQueueClaim(row)) {
          deps.store.setQueuedAt(row.id, null);
        }
        deps.store.markFailedFinal(row.id, "not-reissuable", (deps.now ?? Date.now)());
        if (row.level === "release-audit") {
          deps.store.addSetupError(row.id, machineCode, detail);
        }
      });
    }
  } else {
    deps.store.remove(row.id);
  }
  throw error;
}

type UnknownDispatch = (detail: string) => OrchestratorError;

/** A pre-spawn CLI read (`tasks show`, `preset show`): a timeout or an
 * unreadable answer is `dispatch-unknown` (the row survives for the
 * §7 reconcile), a nonzero exit is an explicit refusal. */
async function runJsonStep<T>(
  bbCli: BbCli,
  args: string[],
  timeoutMs: number | undefined,
  unknownDispatch: UnknownDispatch,
  refuse: (detail: string) => Promise<never>,
): Promise<T> {
  const res = await bbCli.run(args, { timeoutMs: timeoutMs ?? 120_000 });
  const cmd = args.slice(0, 3).join(" ");
  if (res.timedOut) throw unknownDispatch(`bb ${cmd} timed out`);
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || "no output";
    await refuse(`bb ${cmd} failed (exit ${res.exitCode}): ${detail}`);
  }
  try {
    return JSON.parse(res.stdout.trim()) as T;
  } catch {
    throw unknownDispatch(`bb ${cmd} returned no JSON`);
  }
}

/** §4 r30 (а–д): own executor spawn — `tasks show` + `preset show` →
 * the BB seed prompt → `threads.spawn` (parent, `hidden`,
 * notifications and the `delegationId` label set at creation) →
 * `thread_id` at once → the shared finish steps.
 *
 * Outcomes (r30 е): a schema refusal on the parent/visibility fields
 * throws `SpawnSchemaRefusal` and ends dispatch; another 4xx is an explicit refusal (`code` +
 * `details.reason` to the caller, `onDispatchFailure` honoured, NO
 * fallback); a timeout/disconnect/5xx/unreadable result is
 * `dispatch-unknown` — the row stays `dispatching` without `thread_id`
 * and the §7 reconcile finds the thread by its label. A fatal failure
 * AFTER the spawn stops the created thread before the record is
 * removed or failed, so no executor is left unwatched. */
async function dispatchViaSpawn(
  row: DelegationRow,
  instructions: string | undefined,
  opts: DispatchOpts,
  deps: DispatchStepsDeps,
): Promise<DispatchStepsResult> {
  const t = deps.t ?? T_RU;
  const { store, bbCli } = deps;
  const isReleaseAudit = row.level === "release-audit";
  const storedBinding = isReleaseAudit ? attachReleaseRepoBinding(row.attach) : null;
  const boundRelease = storedBinding && store.getRelease(storedBinding.release_id);
  if (boundRelease && boundRelease.status !== "auditing") {
    const rootId = opts.auditRootDelegationId ?? store.reissueChainRootId(row);
    if (!store.verifyAuditingReleaseForSpawn(row.id, rootId)) {
      return { threadId: null, status: "cancelled", setupErrors: [] };
    }
  }
  const unknownDispatch: UnknownDispatch = (detail) =>
    new OrchestratorError(
      "dispatch-unknown",
      t("del.dispatchUnknown", { detail }),
      t("del.dispatchUnknownHint"),
    );
  const refuse = (detail: string) => refuseDispatch(row, opts, deps, detail);
  const publicReview = attachPublicReview(store.get(row.id)?.attach ?? row.attach);

  const readPreset = async () => {
    const { preset } = await runJsonStep<PresetShowResponse>(
      bbCli,
      ["tasks", "preset", "show", row.preset, "--json"],
      deps.dispatchTimeoutMs,
      unknownDispatch,
      refuse,
    );
    const snapshot = presetSnapshotFrom(row.preset, preset);
    if (!snapshot) {
      return refuseDispatch(row, opts, deps,
        t("zl.presetMissingProvider", { preset: row.preset, route: row.route }),
        "needs-configuration",
      );
    }
    return snapshot;
  };

  const storedSnapshot = attachPresetSnapshot(row.attach);
  const currentSnapshot = await readPreset();
  const admittedSnapshot = storedSnapshot ?? currentSnapshot;
  const p = {
    ...admittedSnapshot,
    modelId: admittedSnapshot.model,
    instructions: admittedSnapshot.instructions ?? undefined,
  };
  const presetSource = parseDelegateAttach(row.attach).preset_source;
  const refusePresetChange = () => refuseDispatch(row, opts, deps,
    t("zl.presetChanged", { preset: row.preset, route: row.route }),
    "needs-configuration",
  );
  const checkRoute = (current: PresetSnapshot, policy: Policy | null | undefined) => {
    const declared = policy && Object.hasOwn(policy.routes, row.route) ? policy.routes[row.route] : undefined;
    const oneOff = !isReleaseAudit && row.route === `preset:${current.name}` &&
      (presetSource === "one-off" || (presetSource === undefined && !declared));
    const policyRoute = oneOff ? undefined : declared;
    if (
      current.providerId !== row.provider ||
      !samePresetSnapshot(admittedSnapshot, current) ||
      (policy === null) ||
      (policyRoute && (policyRoute.preset !== current.name || policyRoute.provider !== current.providerId)) ||
      (policy && !policyRoute && !oneOff)
    ) {
      return null;
    }
    return { policy, route: policyRoute ?? { provider: current.providerId } };
  };
  const context = await delegationAdmissionContext(
    row,
    deps,
    opts.auditRootDelegationId,
    opts.confirmedProject,
  );
  if (context.taskProject?.status === "unavailable") {
    return holdForTaskProject(row, opts, deps, context.taskProject);
  }
  if (context.taskProject?.status === "not-found") {
    const caller: TaskProjectCaller =
      opts.onDispatchFailure === "fail" ? "watchdog" : "delegate";
    return refuseDispatch(
      row,
      opts,
      deps,
      taskNotFoundError(row.task_key, caller, t),
    );
  }
  const dispatchRowProjectId = delegationEffectiveProjectId(
    store,
    row,
    opts.auditRootDelegationId,
  );
  // The latest policy this dispatch already read — the hint for reading
  // the task diff ahead of the next (same-turn) policy read.
  let knownPolicy: Policy | null | undefined =
    deps.policyForProject?.(dispatchRowProjectId) ?? deps.policy?.() ?? null;
  const checkGate = async (
    current: PresetSnapshot,
    unconfirmedRepository = context.unconfirmedRepository,
  ) => {
    const prepared = await prepareLaunchInputs(context, knownPolicy, deps);
    const gatePolicy = deps.policyForProject
      ? deps.policyForProject(dispatchRowProjectId)
      : deps.loadPolicyForProject
        ? (await deps.loadPolicyForProject(dispatchRowProjectId)).policy
        : deps.loadCurrentPolicy
          ? await deps.loadCurrentPolicy()
          : deps.policy?.();
    const checked = checkRoute(current, gatePolicy);
    if (!checked) return refusePresetChange();
    const { policy, route } = checked;
    knownPolicy = policy ?? knownPolicy;
    const routeArgs = {
      row, route, preset: current, policy,
      projectId: context.projectId,
      levelRole: roleForLevel(row.level, policy),
      workGraphStrict: isGraphStrict(deps, dispatchRowProjectId),
    };
    const state = guardedRouteState(routeArgs, store);
    const guarded = state.needsAssessment
      ? await completeGuardedGate(state.gate, {
          ...routeArgs,
          routeName: row.route,
          gatewayId: state.cls.gatewayId,
          unconfirmedRepository,
          sandbox: prepared.sandbox,
          verdict: lazyRowVerdict(
            row,
            { policy, diffs: () => collectTaskDiffs(deps.cmd, context.diffs ?? []) },
            store,
            async () => publicPacketDeps(deps, await packetRepoRoot(row, deps)),
          ),
        }, deps)
      : state.gate;
    const gate = zeroLeakGate({
      ...context, unconfirmedRepository, policy, route, routeName: row.route,
      ...finishLaunchInputs(prepared, policy, row.route, route),
      ...guarded,
    }, t);
    if (!gate.allowed) return refuseDispatch(row, opts, deps, gate.error);
    return gate.trust;
  };
  const trust = await checkGate(currentSnapshot);
  let releaseBinding = context.binding;
  if (isReleaseAudit && !releaseBinding && trust !== "public") {
    releaseBinding = await recoverLegacyReleaseBinding(context, deps);
  }
  // An unlinked task remains private for route admission. Once a trusted
  // route is admitted, its pinned worktree can use the project of the plan
  // (only on confirmed `unlinked`, and never a tracker project ID, §49.3 п.2а).
  const unlinkedTrackerIds =
    context.taskProject?.status === "unlinked"
      ? new Set(context.taskProject.trackerProjectIds)
      : null;
  const fallbackRowProjectId =
    row.project_id &&
    row.project_id.trim().length > 0 &&
    (!unlinkedTrackerIds || !unlinkedTrackerIds.has(row.project_id.trim()))
      ? row.project_id.trim()
      : null;
  const pinnedProjectFallback =
    !context.projectId &&
    context.taskProject?.status === "unlinked" &&
    row.role_pack_rev != null &&
    trust !== "public"
      ? fallbackRowProjectId
      : null;
  const spawnProjectId = context.projectId || pinnedProjectFallback;
  if (!spawnProjectId) {
    await refuse(`bb tasks show ${row.task_key}: project is not linked to a bb project`);
  }
  if (!storedSnapshot) {
    store.setAttach(row.id, withPresetSnapshot(row.attach, admittedSnapshot));
  }
  const devinViolation = devinPresetViolation(row.preset, p, t);
  if (devinViolation !== null) {
    await refuseDispatch(row, opts, deps, devinViolation, DEVIN_PRESET_CONTRACT);
  }

  // (в) The environment from the preset — `presetSpawnEnvironment`.
  let environment:
    | { type: "project-default" }
    | {
        type: "host";
        hostId: string;
        workspace:
          | { type: "managed-worktree"; baseBranch: { kind: "default" } | { kind: "named"; name: string } }
          | { type: "unmanaged"; path: string };
      } = { type: "project-default" };
  // §22.2: set when the published-base check could not run — the
  // delegate response carries «база не проверена: <причина>».
  let baseUnchecked: string | undefined;
  if (p!.environmentKind !== "project-default" || row.role_pack_base_sha) {
    let hostId = p!.machineId ?? "";
    if (!hostId) {
      try {
        hostId = await deps.primaryHostId();
      } catch (e) {
        throw unknownDispatch(`system.config: ${message(e)}`);
      }
    }
    if (!hostId) {
      await refuse(
        "spawn_target_invalid: Could not create a worktree because " +
          "BB has no default machine",
      );
    }
    // §22.2: the copy's base is `origin/<baseBranch>` after a fresh
    // fetch — never the local branch of the project copy, which may
    // carry unpushed commits the executor would silently inherit. An
    // explicit `--from` on a local target branch with such commits
    // refuses `from-unpublished`; a fetch/branch failure refuses
    // `base-unavailable`. The check skips where git is unreachable
    // (another host, no local_path source, no runner) — the response
    // then names the reason («база не проверена: <причина>»).
    let base: Awaited<ReturnType<typeof delegateBase>>;
    try {
      base = await delegateBase(deps, {
        projectId: spawnProjectId!,
        hostId,
        baseBranchName: p!.baseBranch ?? null,
        from: opts.from ?? row.continue_from ?? undefined,
        taskKey: row.task_key,
      });
    } catch (e) {
      // §37.2: `remote-empty` (and any other typed refusal) goes through
      // `refuseDispatch` — the row is removed/failed, never left
      // `dispatching` to block the next `delegate`.
      if (e instanceof OrchestratorError) return refuseDispatch(row, opts, deps, e);
      throw e;
    }
    if ("refuse" in base) {
      await refuse(base.refuse);
    } else {
      if (base.kind === "skip") {
        baseUnchecked = t("del.baseUnchecked", {
          reason: t(`del.baseSkip.${base.reason}`),
        });
      }
      environment = {
        type: "host",
        hostId,
        workspace: {
          type: "managed-worktree",
          // §64.7 п.6 «Просмотр до OK»: the copy of a public review stands on
          // the target branch; the public tree is read from Git objects.
          baseBranch:
            !publicReview && opts.immutableBaseSha && (row.role_pack_base_sha === opts.immutableBaseSha || (row.round === 1 && !opts.from))
              ? { kind: "named", name: opts.immutableBaseSha }
              : base.kind === "skip"
                ? p!.baseBranch
                  ? { kind: "named", name: p!.baseBranch }
                  : { kind: "default" }
                : base,
        },
      };
    }
  }

  let auditInput: ReturnType<typeof readReleaseAuditInput> = null;
  let auditConfirmedHost: string | null = null;
  if (isReleaseAudit) {
    const confirmed = releaseBinding && await confirmReleaseEnvironment(
      deps, releaseBinding, environment,
      row.coordinator_thread_id,
    );
    auditConfirmedHost = confirmed ? confirmed.hostId : null;
    auditInput = readReleaseAuditInput(store, row, t, trust);
    if (!auditInput) {
      return refuseDispatch(row, opts, deps, t("rel.auditInputLost"), "audit-input-lost");
    }
    if (!confirmed) {
      await checkGate(admittedSnapshot, true);
      return refuseDispatch(row, opts, deps, "release-repository-unconfirmed: audit environment cannot be verified");
    }
  }

  // Environment resolution can await other services.
  // Re-read the launch identities and project after those awaits.
  const finalPreset = await readPreset();
  const liveRow = store.get(row.id);
  if (!liveRow || liveRow.status === "cancelled" ||
      store.findSetupError(liveRow, "coordinator-cancel-pending")) {
    return { threadId: null, status: "cancelled", setupErrors: [] };
  }
  // The card that supplies the seed also supplies the linked project.
  // Never gate one response and build the prompt from a different one.
  let shown: TaskShowResponse | undefined;
  let taskReadError: unknown;
  if (!isReleaseAudit) {
    try {
      shown = await runJsonStep<TaskShowResponse>(
        bbCli, ["tasks", "show", row.task_key, "--json"],
        deps.dispatchTimeoutMs, unknownDispatch,
        async (detail) => { throw new OrchestratorError("dispatch-failed", detail); },
      );
    } catch (e) {
      taskReadError = e;
    }
  }
  // Zero-Leak §3.2 п.3: the final gate never sees a truncated context —
  // the live row's privacy, stored paths and task diff, re-read policy,
  // operator-metadata/unconfirmed flags and (snapshot-sandbox) a live probe.
  const liveLinkedProjectId = linkedProjectId(shown);
  const liveContext: DelegationAdmissionContext = isReleaseAudit
    ? releaseAuditAdmissionContext(store, liveRow, opts.auditRootDelegationId)
    : {
        projectId: liveLinkedProjectId,
        ...(isTaskProjectMismatch(liveRow.project_id, liveLinkedProjectId) ||
        store.chainProjectMoved(liveRow)
          ? { unconfirmedRepository: true }
          : {}),
        ...storedLaunchContext(liveRow),
        diffs: await taskBranchDiffSources(liveRow, deps),
      };
  // Zero-Leak §3.2 п.1 / Б4: use the same project-default binding for
  // the live probe and for spawn, even if the project sources change.
  const projectDefaultBinding = environment.type === "project-default" &&
    zeroLeakSandboxImplemented() && !isReleaseAudit
    ? await resolveProjectDefaultSandboxEnvironment(deps, spawnProjectId, row.coordinator_thread_id)
    : null;
  const defaultHost = projectDefaultBinding?.hostId ?? auditConfirmedHost;
  const launchProjectId = liveContext.projectId ?? spawnProjectId ?? null;
  const launchTarget: SandboxProbeTarget =
    environment.type === "host"
      ? { targetHostId: environment.hostId, projectId: launchProjectId, bypassCache: true }
      : !zeroLeakSandboxImplemented()
        ? { projectId: launchProjectId }
        : defaultHost
          ? { targetHostId: defaultHost, projectId: launchProjectId, bypassCache: true }
          : { unresolved: true, projectId: launchProjectId };
  const finalPrepared = await prepareLaunchInputs(liveContext, knownPolicy, deps, launchTarget);
  const finalPolicyRead = deps.policyForProject
    ? deps.policyForProject(dispatchRowProjectId)
    : deps.loadPolicyForProject
      ? (await deps.loadPolicyForProject(dispatchRowProjectId)).policy
      : deps.loadCurrentPolicy
        ? await deps.loadCurrentPolicy()
        : deps.policy?.();
  const finalCheck = checkRoute(finalPreset, finalPolicyRead);
  if (!finalCheck) return refusePresetChange();
  const { route: finalRoute, policy: finalPolicy } = finalCheck;
  knownPolicy = finalPolicy ?? knownPolicy;
  const finalInputs = finishLaunchInputs(finalPrepared, finalPolicy, row.route, finalRoute);
  // §64.3 п.6 (T13): the packet is assembled and assessed anew right before
  // the spawn; a changed task gets a new SHA-256 and a new verdict.
  const fresh: { packet: AssessPublicPacketResult | null } = { packet: null };
  const finalRouteArgs = {
    row: liveRow, route: finalRoute, preset: finalPreset, policy: finalPolicy,
    projectId: liveContext.projectId,
    levelRole: roleForLevel(row.level, finalPolicy),
    workGraphStrict: isGraphStrict(deps, dispatchRowProjectId),
  };
  const finalState = guardedRouteState(finalRouteArgs, store);
  const finalCls = finalState.cls;
  const finalGuarded = finalState.needsAssessment
    ? await completeGuardedGate(finalState.gate, {
        ...finalRouteArgs,
        routeName: row.route,
        gatewayId: finalCls.gatewayId,
        unconfirmedRepository: liveContext.unconfirmedRepository,
        sandbox: finalPrepared.sandbox,
        verdict: async () => {
          fresh.packet = await assessRowPacket(
            liveRow,
            { policy: finalPolicy, diffs: finalPrepared.diffs, ...(shown ? { shown } : {}) },
            publicPacketDeps(deps, await packetRepoRoot(liveRow, deps)),
          );
          return fresh.packet.attachRecord;
        },
      }, deps)
    : finalState.gate;
  const finalGate = zeroLeakGate({
    ...liveContext, route: finalRoute, routeName: row.route, policy: finalPolicy,
    ...finalInputs,
    ...finalGuarded,
    sandboxAvailable:
      (finalGuarded.sandboxAvailable ?? finalInputs.sandboxAvailable) && !launchTarget.unresolved,
  }, t);
  if (!finalGate.allowed) return refuseDispatch(row, opts, deps, finalGate.error);
  if (finalGate.executionMode === "snapshot-sandbox" && projectDefaultBinding) {
    environment = {
      type: "host",
      hostId: projectDefaultBinding.hostId,
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    };
  }
  // §64.7 п.6: the tree the thread starts on, whatever branch names it — a
  // checkout already runs the project's hooks.
  let admittedBase: string | null = null;
  if (!finalCls.guarded && !isReleaseAudit) {
    const branch = environment.type === "host" && environment.workspace.type === "managed-worktree"
      ? environment.workspace.baseBranch
      : null;
    const start = await publicAdmission({
      store,
      repoRoot: () => packetRepoRoot(liveRow, deps),
      ref: branch ? (branch.kind === "named" ? branch.name : "refs/remotes/origin/HEAD") : "HEAD",
      projectId: spawnProjectId,
    });
    if (!start.admitted) return refuseDispatch(row, opts, deps, publicResultNotAdmitted(t));
    admittedBase = start.sha;
    if (start.sha && environment.type === "host" && environment.workspace.type === "managed-worktree") {
      environment.workspace.baseBranch = { kind: "named", name: start.sha };
    }
  }
  // §33.0 п.4: the launch runs in the mode of the LAST admission.
  let executionMode: ZeroLeakExecutionMode = finalGate.executionMode;
  if (taskReadError instanceof OrchestratorError && taskReadError.code === "dispatch-failed") {
    return refuseDispatch(row, opts, deps, taskReadError);
  }
  if (taskReadError) throw taskReadError;
  const task = shown?.task;
  if (!isReleaseAudit && (!task?.id || !task.key || typeof task.title !== "string")) {
    await refuse(`bb tasks show ${row.task_key}: task payload incomplete`);
  }
  if (liveContext.projectId !== context.projectId ||
      (pinnedProjectFallback && finalGate.trust === "public") ||
      JSON.stringify(liveContext.binding) !== JSON.stringify(context.binding)) {
    return refuseDispatch(row, opts, deps, "launch project changed during admission", "needs-configuration");
  }

  let title = auditInput?.title ?? delegatedThreadTitle(task!.key!, task!.title!);
  let prompt = auditInput?.prompt ?? buildSeedPrompt({
    task: { key: task!.key!, title: task!.title!, description: task!.description },
    project: shown?.project ?? {},
    subtasks: shown?.subtasks ?? [],
    attachments: shown?.attachments ?? [],
    recentComments: (shown?.comments ?? []).slice(-5),
    presetInstructions: p.instructions,
    extraInstructions: instructions,
  });

  // §20.1 п.5 «маршрут занят»: the busy gate sits before the spawn —
  // a refusal lands at once instead of parking the row behind a route
  // it would never reach.
  const gate = opts.busyGate?.();
  if (gate === "queued") {
    return { threadId: null, status: "queued", setupErrors: [] };
  }
  if (gate === "busy-expired") throw new RouteBusyExpired();

  // §20.1 п.5: past the gate the row gives its queue claim back —
  // `queued_at` resets BEFORE the spawn. A `dispatch-unknown` after
  // this point must land in the §7 reconcile (postDispatchGrace + the
  // `delegationId` label search), not in the queue-retry branch, which
  // would spawn duplicates without either safeguard.
  const queueExit = leaveBusyQueueForSpawn(row, store);
  if (queueExit === "cancelled") {
    return { threadId: null, status: "cancelled", setupErrors: [] };
  }
  if (queueExit === "lost") {
    throw new OrchestratorError(
      "internal-error",
      "busy-route queue CAS lost while the delegation remained active",
    );
  }

  // ADR-0049 & release §2 п.4: before threads.spawn, atomically verify that
  // the release associated with this audit chain is still in status 'auditing'.
  // If the release is terminal (failed/rejected/publishing/published) or deleted,
  // forbidden to spawn an orphan audit thread — cancel the delegation without spawn.
  if (isReleaseAudit) {
    const rootId = opts.auditRootDelegationId ?? store.reissueChainRootId(row);
    if (!store.verifyAuditingReleaseForSpawn(row.id, rootId)) {
      return { threadId: null, status: "cancelled", setupErrors: [] };
    }
    const preSpawnConfirmed = releaseBinding && await confirmReleaseEnvironment(
      deps, releaseBinding, environment, row.coordinator_thread_id,
    );
    // Fresh inputs (task range diff, live probe) are read BEFORE the final
    // policy read, so that read, the release verification, the gate and
    // the spawn stay in one turn.
    const preSpawnPrepared = await prepareLaunchInputs(
      releaseAuditAdmissionContext(store, store.get(row.id) ?? row, rootId),
      knownPolicy, deps, launchTarget,
    );
    // Keep the final policy check, release verification, and spawn in the
    // same turn. Only an asynchronous policy loader needs a final await.
    const preSpawnPolicyRead = deps.policyForProject
      ? deps.policyForProject(dispatchRowProjectId)
      : deps.loadPolicyForProject
        ? (await deps.loadPolicyForProject(dispatchRowProjectId)).policy
        : deps.loadCurrentPolicy
          ? await deps.loadCurrentPolicy()
          : deps.policy?.();
    const preSpawnCheck = checkRoute(
      finalPreset, preSpawnPolicyRead,
    );
    if (!preSpawnCheck) return refusePresetChange();
    const { policy: preSpawnPolicy, route: preSpawnRoute } = preSpawnCheck;
    if (!store.verifyAuditingReleaseForSpawn(row.id, rootId)) {
      return { threadId: null, status: "cancelled", setupErrors: [] };
    }
    const preSpawnRow = store.get(row.id);
    if (!preSpawnRow || store.findSetupError(preSpawnRow, "coordinator-cancel-pending")) {
      return { threadId: null, status: "cancelled", setupErrors: [] };
    }
    if (preSpawnRow.route !== row.route || preSpawnRow.preset !== row.preset || preSpawnRow.provider !== row.provider) {
      return refuseDispatch(preSpawnRow, opts, deps, "launch route changed during admission", "needs-configuration");
    }
    const preSpawnContext = releaseAuditAdmissionContext(store, preSpawnRow, rootId);
    const bindingChanged = preSpawnContext.projectId !== spawnProjectId ||
      JSON.stringify(preSpawnContext.binding) !== JSON.stringify(context.binding);
    // §64.2 п.7: a release audit never runs behind the guard — the route is a
    // configuration refusal, decided in this same turn without live inputs.
    const { gate: preSpawnGuarded } = guardedRouteState({
      row: preSpawnRow, route: preSpawnRoute, preset: finalPreset, policy: preSpawnPolicy,
      projectId: preSpawnContext.projectId,
      levelRole: roleForLevel(preSpawnRow.level, preSpawnPolicy),
      workGraphStrict: isGraphStrict(deps, dispatchRowProjectId),
    }, store);
    const preSpawnGate = zeroLeakGate({
      ...preSpawnContext,
      ...finishLaunchInputs(
        { ...preSpawnPrepared, storedTouch: preSpawnPrepared.storedTouch || preSpawnContext.touchesConfidentialPaths === true },
        preSpawnPolicy, preSpawnRow.route, preSpawnRoute,
      ),
      ...preSpawnGuarded,
      unconfirmedRepository: preSpawnContext.unconfirmedRepository || !preSpawnConfirmed || bindingChanged,
      route: preSpawnRoute,
      routeName: preSpawnRow.route,
      policy: preSpawnPolicy,
    }, t);
    if (!preSpawnGate.allowed) return refuseDispatch(preSpawnRow, opts, deps, preSpawnGate.error);
    executionMode = preSpawnGate.executionMode;
    if (!preSpawnConfirmed) {
      return refuseDispatch(
        preSpawnRow, opts, deps,
        "audit environment cannot be verified",
        "release-repository-unconfirmed",
      );
    }
    if (bindingChanged) {
      return refuseDispatch(preSpawnRow, opts, deps, "launch project changed during admission", "needs-configuration");
    }
    const preSpawnAuditInput = readReleaseAuditInput(store, preSpawnRow, t, preSpawnGate.trust);
    if (!preSpawnAuditInput) {
      return refuseDispatch(preSpawnRow, opts, deps, t("rel.auditInputLost"), "audit-input-lost");
    }
    prompt = preSpawnAuditInput.prompt;
    if (preSpawnGate.trust === "public") {
      environment = {
        type: "host",
        hostId: preSpawnConfirmed.hostId,
        workspace: { type: "unmanaged", path: preSpawnConfirmed.repoPath },
      };
    }
  }

  // §6.1 (PLUG-486): attempt distributed delegation on an eligible remote worker
  // when `workerPool.enabled === true` and `allowRemoteWorkers[projectId] === true`.
  // Excludes `release-audit` (bound to local release worktree/audit package).
  let remotePreparedRepoKey: string | null = null;
  let remotePrepared: Extract<PrepareRemoteDelegationResult, { mode: "remote" }> | null = null;
  // §64.13: a guarded round never goes to a remote worker.
  // §64.7 п.6: nor does an unadmitted commit under review.
  if (!isReleaseAudit && !finalCls.guarded && !publicReview && deps.workerPoolHealth) {
    const canonicalRepo =
      deps.repoRoot ??
      (deps.resolveRepoRoot ? await deps.resolveRepoRoot(liveRow).catch(() => undefined) : undefined);
    if (canonicalRepo) {
      let baseShaCandidate: string | null =
        opts.immutableBaseSha && SHA40_RE.test(opts.immutableBaseSha)
          ? opts.immutableBaseSha
          : admittedBase;
      if (
        !baseShaCandidate &&
        environment.type === "host" &&
        environment.workspace.type === "managed-worktree" &&
        environment.workspace.baseBranch.kind === "named"
      ) {
        const name = environment.workspace.baseBranch.name;
        if (SHA40_RE.test(name)) {
          baseShaCandidate = name;
        } else {
          const rev = await runRemoteGitAsync(canonicalRepo, [
            "rev-parse",
            "--verify",
            `${name}^{commit}`,
          ]);
          if (rev.exitCode === 0 && SHA40_RE.test(rev.stdout.trim())) {
            baseShaCandidate = rev.stdout.trim();
          }
        }
      }
      if (!baseShaCandidate) {
        const rev = await runRemoteGitAsync(canonicalRepo, [
          "rev-parse",
          "--verify",
          "HEAD^{commit}",
        ]);
        if (rev.exitCode === 0 && SHA40_RE.test(rev.stdout.trim())) {
          baseShaCandidate = rev.stdout.trim();
        }
      }

      // §64.7 п.6: a base other than the admitted one answers for itself.
      if (baseShaCandidate && baseShaCandidate !== admittedBase) {
        const own = await publicAdmission({
          store, repoRoot: canonicalRepo, ref: baseShaCandidate, projectId: spawnProjectId,
        });
        if (!own.admitted) return refuseDispatch(row, opts, deps, publicResultNotAdmitted(t));
      }

      if (baseShaCandidate) {
        const parsedAttach = parseDelegateAttach(store.get(row.id)?.attach ?? row.attach) as {
          contractBaseSha?: unknown;
        } | null;
        const contractBaseSha =
          typeof parsedAttach?.contractBaseSha === "string"
            ? parsedAttach.contractBaseSha
            : null;
        const localId = deps.localHostId
          ? await Promise.resolve(deps.localHostId()).catch(() => null)
          : null;
        const defaultRemoteProber = createRemoteSandboxProber(deps.workerPoolHealth);
        const probeRemoteSandbox =
          deps.probeRemoteSandbox ??
          (async (target: { targetHostId: string; projectId: string | null; bypassCache: boolean }) =>
            probeSandboxForTarget(target, localId, undefined, {
              remoteProber: defaultRemoteProber,
            }));
        const repoKey = sha256Hex(`${spawnProjectId ?? ""}:${canonicalRepo}`);
        remotePreparedRepoKey = repoKey;
        const prep = await prepareRemoteDelegation({
          store,
          workerPoolHealth: deps.workerPoolHealth,
          delegationId: row.id,
          taskKey: row.task_key,
          projectId: spawnProjectId ?? null,
          repoPath: canonicalRepo,
          repoKey,
          baseSha: baseShaCandidate,
          // §50.1 п.3: the pinned SHA first — a reissue passes the original
          // ref in `opts.from`, and a branch may have moved since.
          continueFrom:
            attachContinueBase(store.get(row.id)?.attach ?? row.attach) ??
            opts.admittedFrom ?? opts.from ?? liveRow.continue_from ?? null,
          recordContinueBase: roleForLevel(row.level, knownPolicy) !== "auditor",
          targetBranch: p?.baseBranch ?? null,
          contractBaseSha,
          probeRemoteSandbox,
        });
        if (prep.mode === "remote") {
          remotePrepared = prep;
          environment = {
            type: "host",
            hostId: prep.node.hostId,
            workspace: { type: "unmanaged", path: prep.workspacePath },
          };
          prompt = buildSeedPrompt({
            task: { key: task!.key!, title: task!.title!, description: task!.description },
            project: shown?.project ?? {},
            subtasks: shown?.subtasks ?? [],
            attachments: shown?.attachments ?? [],
            recentComments: (shown?.comments ?? []).slice(-5),
            presetInstructions: p.instructions,
            extraInstructions: instructions,
            remoteWorker: true,
          });
        } else if (store.getRemoteEpoch(row.task_key)?.active_delegation_id != null) {
          // §6.1 п.2: switching back to local primary closes any previous remote epoch
          // and clears any leftover remote metadata on this local delegation row.
          store.closeRemoteEpoch(row.task_key, undefined, {
            clearDelegationId: row.id,
          });
        } else {
          store.clearDelegationRemoteMetadata(row.id);
        }
      }
    }
  }

  const cleanupRemoteOnAbort = async () => {
    deps.workerPoolHealth?.releaseDelegateSlot(row.id);
    if (!remotePrepared) return;
    store.closeRemoteEpoch(row.task_key);
    await cleanupRemoteDelegationOrEnqueue({
      store,
      workerPoolHealth: deps.workerPoolHealth ?? null,
      hostId: remotePrepared.node.hostId,
      nodeId: remotePrepared.node.id,
      repoKey:
        remotePreparedRepoKey ??
        sha256Hex(`${spawnProjectId ?? ""}:${row.task_key}`),
      delegationId: row.id,
      epoch: remotePrepared.epoch,
      worktreePath: remotePrepared.workspacePath,
      branch: remotePrepared.workerBranch,
      cacheRoot: remotePrepared.node.cacheRoot ?? null,
      recordEvent: (kind, payload) =>
        store.recordTaskEvent(kind, payload, Date.now()),
      log: deps.log,
    });
  };

  // §64.7: guarded public round setup — redacted snapshot, guard session token,
  // `<sandboxDir>.launch.json` (0600 outside snapshot), neutral title `public · <round>`,
  // assessed public packet prompt, and unmanaged existing-folder workspace.
  if (finalCls.guarded) {
    const runtime = deps.publicEgress;
    const assessed = fresh.packet;
    const { gatewayId, upstreamModelId: modelId } = finalCls;
    const canonicalRepo = await packetRepoRoot(liveRow, deps);
    const headSha = async (repo: string) => {
      const res = await runRemoteGitAsync(repo, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => null);
      const sha = res?.exitCode === 0 ? res.stdout.trim() : "";
      return SHA40_RE.test(sha) ? sha : null;
    };
    // §64.7 п.1: the snapshot starts from the base of the delegation.
    const baseSha =
      attachContinueBase(store.get(row.id)?.attach ?? liveRow.attach) ??
      (opts.immutableBaseSha && SHA40_RE.test(opts.immutableBaseSha) ? opts.immutableBaseSha : null) ??
      (canonicalRepo ? await headSha(canonicalRepo) : null);
    if (!runtime || !assessed?.packet || !gatewayId || !modelId || !canonicalRepo || !baseSha) {
      return refuseDispatch(row, opts, deps, "sandbox-unavailable: cannot resolve repo or base commit for guarded snapshot", "sandbox-unavailable");
    }
    const targetHostId =
      (environment.type === "host" ? environment.hostId : undefined) ??
      (await deps.primaryHostId());
    let snapshot: SandboxHandle;
    try {
      snapshot = await createSnapshotSandbox({
        repoRoot: canonicalRepo,
        baseSha,
        taskKey: row.task_key,
        runId: String(row.id),
        confidentialPaths: finalPolicy?.confidentialPaths ?? [],
        dlp: assessed.dlp,
        redactFiles: true,
      });
    } catch (e) {
      // §64.7 п.1: the project cannot be opened to the gateway as it is set up.
      // The owner has to see that, so no other route is taken instead.
      if (e instanceof PublicGitUnsafeError) return refuseDispatch(row, opts, deps, e.message, e.code);
      return refuseDispatch(row, opts, deps, `sandbox-unavailable: ${message(e)}`, "sandbox-unavailable");
    }
    const round: ActivePublicRound = {
      delegationId: row.id,
      taskKey: row.task_key,
      round: row.round,
      route: row.route,
      gatewayId,
      modelId,
      repoRoot: canonicalRepo,
      baseSha,
      dlp: assessed.dlp,
      sandbox: snapshot,
      launchFilePath: `${snapshot.sandboxDir}.launch.json`,
      token: "",
      confidentialPaths: [...(finalPolicy?.confidentialPaths ?? [])],
    };
    // Registered before the launch file exists: the orphan sweep keeps it.
    runtime.activeRounds.set(row.id, round);
    // §64.7 п.1: if the task modified any file excluded during `redactFiles`, block as `closed-path`.
    const excludedSet = new Set((snapshot.redactedExcludedFiles ?? []).map((f) => f.path));
    if (finalPrepared.diffs.paths.some((f) => excludedSet.has(f))) {
      await cleanupActivePublicRound(runtime, row.id);
      return refuseDispatch(row, opts, deps, new OrchestratorError(
        "public-egress-blocked",
        "public-egress-blocked: closed-path (task modified file excluded from snapshot)",
        undefined,
        { route: row.route, reasons: ["closed-path"], zeroLeak: true, closesAllPublic: true },
      ));
    }
    try {
      const reg = runtime.guard.registerSession({
        gatewayId,
        modelId,
        dlp: assessed.dlp,
        sandbox: snapshot,
        onContentDenied: async (info) => {
          store.setAttach(row.id, withPublicEgressDenied(store.get(row.id)?.attach ?? row.attach));
          deps.log?.warn?.(
            formatPublicEgressLog({
              action: "denied",
              taskKey: row.task_key,
              verdict: "blocked",
              reasons: [info.reason],
              counts: info.categories,
            }),
          );
          // §64.5 п.8: status first, then the stop — the watchdog does both,
          // and the guard's 403 does not wait for it.
          if (deps.onPublicEgressDenied) {
            deps.onPublicEgressDenied(row.id);
            return;
          }
          const threadId = store.get(row.id)?.thread_id;
          if (threadId) await deps.threads.stop({ threadId }).catch(() => undefined);
        },
      });
      round.token = reg.token;
      await writePublicLaunchFile(snapshot.sandboxDir, { guardUrl: reg.guardUrl, token: reg.token });
    } catch (e) {
      await cleanupActivePublicRound(runtime, row.id);
      return refuseDispatch(row, opts, deps, `sandbox-unavailable: ${message(e)}`, "sandbox-unavailable");
    }
    title = `public · ${row.round}`;
    prompt = assessed.packet;
    environment = {
      type: "host",
      hostId: targetHostId,
      workspace: { type: "unmanaged", path: snapshot.sandboxDir },
    };
  }

  // (в)+(д): spawn — the server stamps `originPluginId = "orchestrator"`;
  // `pluginMetadata.delegationId` is the §7 label; no
  // `lifecycleOwnerThreadId` (as under dispatch).
  // §33.0 п.4: the admitted mode rides with the launch — in the row's
  // attach (reissues and the watchdog see it) and in the spawn metadata.
  if (executionMode !== attachZeroLeakLaunch(store.get(row.id)?.attach ?? row.attach).executionMode) {
    store.setAttach(row.id, withExecutionMode(store.get(row.id)?.attach ?? row.attach, executionMode));
  }
  const spawnPluginMetadata: Record<string, unknown> = {
    delegationId: row.id,
    ...(executionMode === "snapshot-sandbox" ? { executionMode } : {}),
    ...(remotePrepared
      ? { remoteHostId: remotePrepared.node.hostId, remoteEpoch: remotePrepared.epoch }
      : {}),
  };
  let spawned: { id?: string };
  try {
    spawned = await deps.threads.spawn({
      projectId: spawnProjectId!,
      environment,
      providerId: p!.providerId,
      model: p!.modelId || undefined,
      reasoningLevel: p!.reasoningLevel || undefined,
      ...(p!.serviceTier ? { serviceTier: p!.serviceTier } : {}),
      permissionMode: p!.permissionMode,
      title,
      prompt,
      parentThreadId: row.coordinator_thread_id,
      parentNotifications: expectedParentNotify(row.level),
      visibility: "hidden",
      pluginMetadata: spawnPluginMetadata,
    });
  } catch (e) {
    await cleanupActivePublicRound(deps.publicEgress, row.id);
    await cleanupRemoteOnAbort();
    if (isSpawnSchemaRefusal(e)) {
      throw new SpawnSchemaRefusal(message(e));
    }
    const mapped = mapSpawnTargetError(e, p);
    if (
      isBbHttpError(mapped) &&
      mapped.status >= 400 &&
      mapped.status < 500
    ) {
      const reason =
        mapped.details?.reason ?? mapped.details?.message ?? mapped.message;
      if (row.level === "release-audit") {
        // ADR-0049: a server-side refusal is not proof of non-creation —
        // BB may have partially created the thread before rejecting a
        // later field. Keep the unique-index holder active and let the
        // exact metadata reconcile decide; never fail/remove it here.
        if (mapped.code === "spawn_target_invalid") {
          store.addSetupError(row.id, "spawn_target_invalid", String(reason));
        }
        store.addSetupError(row.id, "dispatch-unknown", String(reason));
        store.addSetupError(
          row.id,
          "coordinator-cancel-pending",
          `spawn refusal outcome unknown: ${reason}`,
        );
        throw unknownDispatch(
          `threads.spawn server refusal outcome unknown${mapped.code ? ` (${mapped.code})` : ""}: ${reason}`,
        );
      }
      await refuse(
        `spawn refused${mapped.code ? ` (${mapped.code})` : ""}: ${reason}`,
      );
    }
    if (row.level === "release-audit") {
      store.addSetupError(row.id, "dispatch-unknown", message(e));
      store.addSetupError(
        row.id,
        "coordinator-cancel-pending",
        `threads.spawn outcome unknown: ${message(e)}`,
      );
    }
    throw unknownDispatch(`threads.spawn: ${message(e)}`);
  }
  const threadId =
    typeof spawned?.id === "string" && spawned.id ? spawned.id : null;
  if (!threadId) {
    await cleanupActivePublicRound(deps.publicEgress, row.id);
    await cleanupRemoteOnAbort();
    if (row.level === "release-audit") {
      store.addSetupError(row.id, "dispatch-unknown", "spawn returned no thread id");
      store.addSetupError(
        row.id,
        "coordinator-cancel-pending",
        "threads.spawn returned no thread id",
      );
    }
    throw unknownDispatch("threads.spawn returned no thread id");
  }

  // (г) Persist `thread_id` at once — then the shared finish steps. A
  // fatal failure before `running` stops the created thread so it is not
  // left without supervision (r30 е 2).
  try {
    store.setThreadInfo(row.id, threadId, task?.id);
    const linked = store.get(row.id) ?? row;
    const done = await finishDispatchSteps(linked, deps, {
      levelNote: opts.levelNote,
      taskStatus: task?.status,
      role: roleForLevel(row.level, finalPolicy),
    });
    if (done.status === "cancelled") {
      await cleanupActivePublicRound(deps.publicEgress, row.id);
      await cleanupRemoteOnAbort();
    } else if (done.status === "running" && remotePrepared) {
      deps.onRemoteDelegationStarted?.(store.get(row.id) ?? linked);
    }
    // The guard may refuse the first request before the row is `running`.
    if (finalCls.guarded && done.status === "running" && isPublicEgressDenied(store.get(row.id)?.attach)) {
      deps.onPublicEgressDenied?.(row.id);
    }
    return {
      threadId,
      status: done.status,
      setupErrors: done.setupErrors,
      baseUnchecked,
    };
  } catch (fatal) {
    try {
      await deps.threads.stop({ threadId });
    } catch {
      // best effort — the record is failed/removed below anyway
    }
    await cleanupActivePublicRound(deps.publicEgress, row.id);
    await cleanupRemoteOnAbort();
    if (store.get(row.id)?.status === "cancelled") {
      // A cancel that landed meanwhile already owns the outcome.
      return { threadId, status: "cancelled", setupErrors: [], baseUnchecked };
    }
    if (opts.onDispatchFailure === "fail") {
      store.markFailedFinal(row.id, "not-reissuable", Date.now());
    } else {
      store.remove(row.id);
    }
    throw new OrchestratorError(
      "dispatch-failed",
      t("del.dispatchAfterSpawn", { error: message(fatal) }),
    );
  }
}


/** §4 r30 (г): `bb tasks attach` + the conditional `in_progress` move —
 * the FIRST finish substep so both the dispatch and a
 * `dispatching`+`thread_id` reconcile run it (a crash between the
 * `thread_id` write and the attach is retried under `tasks-attach`).
 * Idempotent in tasks (`ON CONFLICT … DO UPDATE`); the fallback path's
 * repeat attach only rewrites the preset name to «Attached». */
async function attachTaskToThread(
  row: DelegationRow,
  threadId: string,
  taskStatus: string | undefined,
  deps: DispatchStepsDeps,
): Promise<void> {
  await runChecked(deps.bbCli, [
    "tasks",
    "attach",
    row.task_key,
    "--thread",
    threadId,
  ]);
  const status =
    taskStatus ??
    (
      await runJson<TaskShowResponse>(deps.bbCli, [
        "tasks",
        "show",
        row.task_key,
        "--json",
      ])
    ).task?.status;
  if (status === "backlog" || status === "todo") {
    await runChecked(deps.bbCli, [
      "tasks",
      "update",
      row.task_key,
      "--status",
      "in_progress",
    ]);
  }
}

/** §4 r30: verify the binding instead of blind updates — a thread
 * spawned with the parent/`hidden`/`auto` at creation already matches,
 * and a match performs NO `threads.update` (an update on the parent
 * field sends `ownership-assigned`). A read error throws and retries
 * next pass without touching the thread; a confirmed mismatch is
 * re-applied (SDK for parent+visibility, CLI for `parentNotifications` —
 * the SDK 0.4.87 type lacks the field). A confirmed binding marks
 * `attach-verified=auto` so the running reconcile stops re-reading. */
async function verifyParentBinding(
  row: DelegationRow,
  threadId: string,
  deps: DispatchStepsDeps,
): Promise<void> {
  const show = await runJson<{
    thread?: {
      parentThreadId?: string | null;
      parentNotifications?: string | null;
      visibility?: string | null;
    };
  }>(deps.bbCli, ["thread", "show", threadId, "--json"]);
  const facts = show.thread ?? {};
  const want = expectedParentNotify(row.level);
  const parentOk = facts.parentThreadId === row.coordinator_thread_id;
  const notifyOk = facts.parentNotifications === want;
  const hiddenOk = facts.visibility === "hidden";
  if (parentOk && notifyOk && hiddenOk) {
    deps.store.addSetupError(row.id, "attach-verified", want);
    return;
  }
  if (!parentOk || !hiddenOk) {
    await deps.threads.update({
      threadId,
      parentThreadId: row.coordinator_thread_id,
      visibility: "hidden",
    });
  }
  if (!notifyOk) {
    await runChecked(deps.bbCli, [
      "thread",
      "update",
      threadId,
      "--parent-notifications",
      want,
    ]);
  }
}

/**
 * §4 steps 4–6 on a `dispatching` row that already has `thread_id`:
 * `bb tasks attach` + `in_progress` (r30 г — first substep), the binding
 * verify, best-effort `mode=bypass`, `dispatching`→`running` (a cancel
 * that landed meanwhile wins and the created thread is stopped),
 * «Раздано» comment. Errors land in `setup_errors`; the §7 reconcile
 * retries them.
 */
export async function finishDispatchSteps(
  row: DelegationRow,
  deps: DispatchStepsDeps,
  opts: { levelNote?: string; taskStatus?: string; role?: ReturnType<typeof roleForLevel> } = {},
): Promise<{ status: "running" | "cancelled"; setupErrors: SetupError[] }> {
  const t = deps.t ?? T_RU;
  const { store, bbCli } = deps;
  const threadId = row.thread_id;
  if (!threadId) {
    throw new OrchestratorError(
      "internal-error",
      t("del.noThreadId", { id: row.id }),
    );
  }
  const setupErrors: SetupError[] = [];
  const noteError = (step: string, e: unknown) => {
    const err = { step, message: message(e) };
    setupErrors.push(err);
    store.addSetupError(row.id, err.step, err.message);
  };

  // Step 4 (r30 г) — task attach first, then the binding verify.
  try {
    await attachTaskToThread(row, threadId, opts.taskStatus, deps);
  } catch (e) {
    noteError("tasks-attach", e);
  }
  try {
    await verifyParentBinding(row, threadId, deps);
  } catch (e) {
    noteError("attach", e);
  }

  // §4 step 4 / §13.2 + §2.3: record the executor's role — auditor levels
  // (policy `role` or the historical `review`) map to `auditor`,
  // everything else to `executor`. The upsert corrects a role the hook
  // may already have guessed from the title alone; a corrected role
  // applies from the next session build. Display metadata mirrors it
  // (§13.2 п.4) — `thread_roles` stays the source of truth.
  const rowPolicy =
    deps.policyForProject?.(delegationEffectiveProjectId(store, row)) ??
    deps.policy?.();
  // custom-roles §8 п.4 (PLUG-539): a pinned pack decides by its
  // revision's extends (one function with the hook and the watchdog);
  // the explicit `opts.role` wins only for a row without a pin.
  const binding = delegationRoleBinding(row, rowPolicy, (rev) => store.rolePackRevision(rev));
  const role =
    row.role_pack_rev != null ? binding.role : (opts.role ?? binding.role);
  try {
    store.setThreadRole(threadId, role, "delegate", binding.pack);
  } catch (e) {
    noteError("thread-role", e);
  }
  if (deps.threads.updatePluginMetadata) {
    try {
      await deps.threads.updatePluginMetadata({
        threadId,
        set: binding.pack ? { role, rolePack: binding.pack.packId } : { role },
      });
    } catch (e) {
      noteError("role-metadata", e);
    }
  }

  await ensureBypassMode(row, noteError, deps);

  // Step 6 — `running` only from `dispatching`: a cancel that landed while
  // dispatch ran wins, and the executor it created is stopped here. A
  // record that vanished or left `dispatching` any other way means the
  // dispatch is finished WITHOUT supervision — the spawned thread is
  // stopped too (r30 е 2), then the mismatch is recorded.
  if (!store.setStatusIf(row.id, "dispatching", "running")) {
    const current = store.get(row.id);
    if (current?.status === "cancelled") {
      try {
        await deps.threads.stop({ threadId });
      } catch (e) {
        noteError("cancel-stop", e);
      }
      return { status: "cancelled", setupErrors };
    }
    try {
      await deps.threads.stop({ threadId });
    } catch (e) {
      noteError("cancel-stop", e);
    }
    // r30 (в): the dispatch is REFUSED — dispatchViaSpawn's catch marks
    // the record `failed` or drops it and the caller gets
    // `dispatch-failed`; no «Раздано» comment for an unsupervised thread.
    throw new OrchestratorError(
      "internal-error",
      t("del.leftDispatching", {
        status: current?.status ?? "missing",
      }),
    );
  }
  try {
    await runChecked(bbCli, [
      "tasks",
      "comment",
      row.task_key,
      "--body",
      t("del.comment", {
        note: opts.levelNote ?? t("del.levelWord", { level: row.level }),
        route: row.route,
        preset: row.preset,
        threadId,
      }),
    ]);
  } catch (e) {
    noteError("comment", e);
  }

  return { status: "running", setupErrors };
}

/** §4 step 5 — best-effort `mode=bypass` for `permissionMode=full` presets. */
async function ensureBypassMode(
  row: DelegationRow,
  noteError: (step: string, e: unknown) => void,
  deps: DispatchStepsDeps,
): Promise<void> {
  const threadId = row.thread_id;
  if (!threadId) return;
  try {
    await ensureBypassModeOrThrow(row, threadId, deps);
  } catch (e) {
    noteError("bypass-mode", e);
  }
}

/**
 * Returns `true` when the step is settled for this delegation — the
 * preset is not `full`, or the session already reported its options
 * (mode set, already `bypass`, or `bypass` not offered). An empty options
 * list means the session is still building → `false`, retry next pass.
 */
async function ensureBypassModeOrThrow(
  row: DelegationRow,
  threadId: string,
  deps: DispatchStepsDeps,
): Promise<boolean> {
  const show = await runJson<{ preset?: { permissionMode?: string } }>(
    deps.bbCli,
    ["tasks", "preset", "show", row.preset, "--json"],
  );
  if (show.preset?.permissionMode !== "full") return true;
  const opts = await runJson<{
    options?:
      | {
          id?: string;
          name?: string;
          value?: unknown;
          values?: unknown[];
        }[]
      | null;
  }>(deps.bbCli, ["thread", "options", threadId, "--json"]);
  const options = opts.options ?? [];
  if (!options.length) return false; // §4.5: retry while options unseen
  const mode = options.find(
    (o) => o.id === "mode" || o.name === "mode",
  );
  const offers = (mode?.values ?? []).some((v) =>
    typeof v === "string" ? v === "bypass" : (v as { id?: string }).id === "bypass",
  );
  if (offers && mode?.value !== "bypass") {
    await runChecked(deps.bbCli, [
      "thread",
      "options",
      threadId,
      "--set",
      "mode=bypass",
    ]);
  }
  return true;
}

/**
 * §4.5 retries step 5 only while the session can still be building its
 * options — bounded by the delegation's age so reconcile does not spend
 * two CLI calls per row per minute forever.
 */
const BYPASS_RETRY_WINDOW_MS = 30 * 60 * 1000;

/**
 * §7 reconcile helper for `running` rows: retry the §4.4–4.6 steps that
 * `setup_errors` recorded as failed — plus step 5 while inside the retry
 * window (session options can be empty right after dispatch; the preset
 * check is the only cost). A successful attempt clears its recorded error.
 */
export async function retrySetupSteps(
  row: DelegationRow,
  deps: DispatchStepsDeps,
): Promise<SetupError[]> {
  const t = deps.t ?? T_RU;
  const { store } = deps;
  const threadId = row.thread_id;
  if (!threadId) return [];

  let recorded: Set<string>;
  try {
    const parsed = JSON.parse(row.setup_errors) as { step?: string }[];
    recorded = new Set(
      (Array.isArray(parsed) ? parsed : [])
        .map((e) => e?.step)
        .filter((s): s is string => typeof s === "string"),
    );
  } catch {
    recorded = new Set();
  }

  const errors: SetupError[] = [];
  const attempt = async (step: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      store.clearSetupError(row.id, step);
    } catch (e) {
      store.clearSetupError(row.id, step);
      const msg = message(e);
      store.addSetupError(row.id, step, msg);
      errors.push({ step, message: msg });
    }
  };

  // §4 r30 (г): the attach is retried under `tasks-attach`; the binding
  // retry re-VERIFIES first so an already-correct thread gets no
  // `threads.update` (no `ownership-assigned`).
  if (recorded.has("tasks-attach")) {
    await attempt("tasks-attach", () =>
      attachTaskToThread(row, threadId, undefined, deps),
    );
  }
  if (recorded.has("attach")) {
    await attempt("attach", () => verifyParentBinding(row, threadId, deps));
  }
  if (recorded.has("parent-notifications")) {
    await attempt("parent-notifications", () =>
      runChecked(deps.bbCli, [
        "thread",
        "update",
        threadId,
        "--parent-notifications",
        expectedParentNotify(row.level),
      ]),
    );
  }
  // §4.5 "пока сессия не сообщит опции": retry while the options list is
  // empty — and stop for good once it reported (marked `bypass-settled`)
  // or the delegation outgrew the retry window.
  if (
    Date.now() - row.created_at < BYPASS_RETRY_WINDOW_MS &&
    !store.findSetupError(row, "bypass-settled")
  ) {
    try {
      if (await ensureBypassModeOrThrow(row, threadId, deps)) {
        store.addSetupError(row.id, "bypass-settled", "options reported");
        store.clearSetupError(row.id, "bypass-mode");
      }
    } catch (e) {
      const msg = message(e);
      store.clearSetupError(row.id, "bypass-mode");
      store.addSetupError(row.id, "bypass-mode", msg);
      errors.push({ step: "bypass-mode", message: msg });
    }
  }
  const rowPolicy =
    deps.policyForProject?.(delegationEffectiveProjectId(store, row)) ??
    deps.policy?.();
  // custom-roles §8 п.4: the retry writes the SAME pair as the hook.
  const binding = delegationRoleBinding(row, rowPolicy, (rev) => store.rolePackRevision(rev));
  if (recorded.has("thread-role")) {
    await attempt("thread-role", async () => {
      store.setThreadRole(threadId, binding.role, "delegate", binding.pack);
    });
  }
  if (recorded.has("role-metadata") && deps.threads.updatePluginMetadata) {
    await attempt("role-metadata", () =>
      deps.threads.updatePluginMetadata!({
        threadId,
        set: binding.pack
          ? { role: binding.role, rolePack: binding.pack.packId }
          : { role: binding.role },
      }),
    );
  }
  if (recorded.has("comment")) {
    await attempt("comment", () =>
      runChecked(deps.bbCli, [
        "tasks",
        "comment",
        row.task_key,
        "--body",
        t("del.comment", {
          note: t("del.levelWord", { level: row.level }),
          route: row.route,
          preset: row.preset,
          threadId,
        }),
      ]),
    );
  }
  if (recorded.has("cancel-stop")) {
    await attempt("cancel-stop", () => deps.threads.stop({ threadId }));
  }
  return errors;
}

/** Serialize delegate calls inside this process (§4): the unique index is
 * the cross-process guard, the chain makes same-process races impossible. */
export function createDelegateQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * bb-plugin-orchestrator — policy-driven delegation of bb tasks (spec
 * docs/specs/orchestrator.md, ADR-0015). MVP scope: policy setting +
 * validation, SQLite delegations/route_holds, `delegate` (CLI + agent
 * tool), coordinator-only `bb.agents.configure`, status/show/cancel/
 * policy/instructions CLI, and the §5 watchdog (background service) with
 * the §7 reconcile pass behind `bb orchestrator reconcile`.
 */
import { z } from "zod";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  join as joinPath,
  dirname as dirnamePath,
  sep as sepPath,
} from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, existsSync } from "node:fs";
import {
  lstat as lstatFs,
  readFile as readFileFs,
  realpath as realpathFs,
  stat as statFs,
} from "node:fs/promises";
import {
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type PluginCliContext,
  type StandardSchemaV1,
} from "@get-bb/plugin-sdk";
import { createTrackerStatusClient, trackerStatusFn, trackerStatusBatchFn } from "./src/tracker-status.js";
import {
  OrchestratorError,
  PLUGIN_DISPOSED_CODE,
  errorJson,
  isPluginDisposedError,
  isThreadDeletedError,
  isThreadGoneError,
  toErrorBody,
} from "./src/errors.js";
import {
  createInstanceState,
  registerLiveInstance,
  unregisterLiveInstance,
} from "./src/instance-state.js";
import {
  parsePolicy,
  getNodeTimeoutSeconds,
  isSpecLevel,
  type Policy,
  type PolicyIssue,
  type PolicyLoad,
  type PresetDetail,
  canonicalQuotaGroup,
} from "./src/policy.js";
import { collectSpecPostCodeEvidence, findVerifiedCodeTip, gateTargetBranch, resolveRepoIdentity, resolveSpecAmendBaselineSha, synthesizeSpecEvidenceTask } from "./src/spec-gate.js";
import {
  ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON,
  WORKER_POOL_DEFAULT_ACCEPTED_JSON,
  sha256Hex,
  workerPoolHostContract,
} from "./src/worker-pool-contract.js";
import {
  WorkerPoolHealth,
  type WorkerPoolHostClient,
} from "./src/worker-pool.js";
import {
  effectiveRouteTrust,
  parseZeroLeakPrivacy,
  ZERO_LEAK_SANDBOX_AVAILABLE,
} from "./src/zero-leak-gate.js";
import {
  cleanupActivePublicRound,
  createPublicEgressRuntime,
} from "./src/egress-guard.js";
import {
  classifyGuardedRoute,
} from "./src/public-egress.js";
import {
  createRemoteSandboxProber,
  probeSandbox,
  probeSandboxForTarget,
  registerSandboxProber,
  runLiveSandboxProbe,
  sandboxDiagnostics,
  syncSandboxRouteHolds,
} from "./src/zero-leak-sandbox.js";
import {
  cleanupRemoteDelegationOrEnqueue,
  drainRemoteCleanupQueue,
  fenceRemoteDelegationBestEffort,
  formatDelegationLeaseId,
} from "./src/remote-delegate.js";
import {
  CoordinatorWorktreeStore,
  DelegationStore,
  JanitorStore,
  MIGRATIONS,
  hostScopeIncludesHost,
  normalizeRepoRoot,
  normalizeWorktreePath,
  normalizeTaskKey,
  type CoordinatorWait,
  type CoordinatorWorktreeBind,
  type HandoffRoleMark,
  type OrphanWorkRow,
  type RepoHostScope,
  type CoordinatorWorktreeRow,
  type DelegationRow,
  type DelegationStatus,
  type TaskQueueRow,
  type SettingConfirmationRow,
} from "./src/store.js";
import {
  parseJanitorConfig,
  type JanitorConfigLoad,
} from "./src/janitor-config.js";
import {
  createJanitor,
  defaultHasProcessIn,
  type TaskCleanupArgs,
  type TaskCleanupSummary,
} from "./src/janitor.js";
import {
  createCoordinatorWorktrees,
  createCoordinatorWorktree,
  environmentShowVerdict,
  type CoordinatorEnvDto,
  type CoordinatorThreadSnapshot,
} from "./src/coordinator-worktrees.js";
import {
  createBbCli,
  handoffHistory,
  runChecked,
  runJson,
  type BbCli,
} from "./src/bb-cli.js";
import { createCoordinatorHold, holdBbCli, type CoordinatorHold } from "./src/coordinator-hold.js";
import {
  buildAgentConfiguration,
  buildDelegateToolSelection,
  coordinatorAllowed,
  effectiveRoleBinding,
  fallbackAgentConfiguration,
  isCoordinator,
  migratePluginThreadRoles,
  skillSet,
  type ExecutorProbes,
  type ThreadFacts,
} from "./src/agent-config.js";
import {
  DEFAULT_GIT_INSTRUCTIONS,
  effectiveGitInstructions,
  generateRoutingRule,
  GIT_INSTRUCTIONS_MAX,
  gitInstructionsError,
} from "./src/instructions.js";
import {
  createDelegateQueue,
  dispatchToRoute,
  finishDispatchSteps,
  retrySetupSteps,
  runDelegate,
  resolveDelegatePlan,
  assertCallerMayDelegate,
  type DelegatePlan,
  type DelegateThreads,
  type PresetShowResponse,
} from "./src/delegate.js";
import {
  confirmTaskProjectOrThrow,
  recordedTaskProjectId,
  settleTaskProject,
  settleTaskProjectOrThrow,
  workingTaskProject,
  type ConfirmedTaskProject,
  type TaskProjectOutcome,
} from "./src/task-project.js";
import {
  META_INSTALLED_AT,
  cancelProviderRetries,
  createWatchdog,
  isGraphDrivenTask,
  noteCoordinatorFailoverPolicy,
  findDelegatedThreadId,
  providerRetryCli,
  type WatchdogThreads,
} from "./src/watchdog.js";
import { describeHold } from "./src/quota-hold.js";
import {
  cancelHelper,
  createHelperWatchdog,
  DEFAULT_HELPERS,
  parseHelpersSettings,
  runHelper,
  runRoleSet,
  type HelperCallerFacts,
  type HelpersSettings,
  type HelperThreads,
} from "./src/helper.js";
import {
  KeepAliveService,
  formatSizeReadyLine,
  getKeepAliveStatus,
  formatWarmRolesLine,
  isClassARole,
  isOwnerTurnRequest,
  isVisibleRootDto,
  resolveLocalRootRole,
  runTurnFailedChain,
  turnRequestNamesThread,
  type KeepAliveJournalEvent,
  type KeepAliveThreadDto,
} from "./src/keepalive.js";
import { JUDGE_DEFAULT_URL } from "./src/keepalive-judge.js";
import {
  runOrchestratorTell,
  type TellDeps,
  type TellRole,
} from "./src/tell.js";
import {
  DEFAULT_HANDOFF_PATH,
  DEFAULT_USER_THREAD_PLUGINS,
  HANDOFF_PATH_MAX,
  handleMessageDispatch,
  decideRole,
  handoffSourceRole,
  handoffPathError,
  isRoleId,
  isWindowRoleId,
  NO_ROLE,
  parseRoleTexts,
  PICKABLE_ROLE_IDS,
  WINDOW_ROLE_IDS,
  reviewLevelName,
  ROLE_INSTRUCTIONS_MAX,
  roleForLevel,
  roleInstructions,
  roleTextsError,
  type RoleDecisionProbes,
  type HandoffRole,
  type RoleId,
  type RolePackTokenString,
  handoffSourceBinding,
} from "./src/roles.js";
import { runRoleCli } from "./src/role-cli.js";
import {
  composeRolePackInstructions,
  delegableRolePacks,
  isRolePackToken,
  listResolvedRolePacks,
  parseJsonStringArray,
  resolveRolePack,
  ROLE_DOC_TOOL,
  ROLE_PACK_ADVERT_MAX,
  roleDocResult,
} from "./src/role-packs.js";
import {
  commitIdentityMissing,
  parseReleaseConfig,
  resolveProject,
  type ReleaseConfigLoad,
} from "./src/release-config.js";
import { createCmd } from "./src/cmd.js";
import {
  evaluateRescueProtection,
  probeRescueRefs,
  rescueHold,
  rescueProbeKey,
  selectGitProbeCandidates,
  type RescueRefState,
} from "./src/rescue-protection.js";
import {
  createCommandRunner,
  formatOutputPart,
  formatStageName,
} from "./src/commands.js";
import {
  effectiveHooks,
  onHookRunFinished,
  parseEventHooks,
} from "./src/events.js";
import {
  checkExecSettings,
  execSettingsChanges,
  execSettingSnapshotHash,
  migrateExecSettingConfirmations,
} from "./src/trust.js";
import { isEnvironmentGone, runMerge } from "./src/merge.js";
import { runResolveHeader } from "./src/header-merge.js";
import {
  abortActiveReleaseChecks,
  assertInstalledHookFresh,
  checkSelfReloadCeiling,
  handleSelfReloadClaim,
  handleSelfReloadDefer,
  handleSelfReloadFinish,
  pumpReleases,
  releaseAllPostPublishLocks,
  releaseThreadsGet,
  resolveRepoProjectId,
  runRelease,
  settleReleaseProject,
  releaseCleanupLine,
  releaseCleanupStatus,
  selfReloadStatusLine,
  settingsProjectId,
  syncInstalledGateHooks,
  writeLeaksSnapshot,
} from "./src/release.js";
import {
  applyAcceptedProjectChecks,
  canonicalProjectChecksMap,
  extractLayerChecksCommands,
  isProjectChecksUntrusted,
  parseProjectConfigs,
  policyLoadRefusalError,
  resolveEffectiveProjectId,
  resolveProjectBehavior,
  resolveProjectPolicyFromParsed,
  setLayerPath,
  unsetLayerPath,
  type CliProjectSource,
  type ParsedProjectConfigs,
  type ProjectBehavior,
  type ProjectPolicyLoad,
} from "./src/project-config.js";
import {
  reclaimOrphanBootstrapScanDirs,
  runBootstrap,
} from "./src/bootstrap.js";
import { formatFinding } from "./src/scan.js";
import { resolveGitWorktreeRoot } from "./src/repo-root.js";
import {
  defaultHooksDir,
  installHooks,
  runHooksDoctor,
  collectProjectsRegistry,
  writeJsonAtomic,
  EXCLUDED_PROJECTS_REGISTRY_FILE,
} from "./src/hooks.js";
import {
  type CoordinatorBypassEvent,
  detectCoordinatorBypassCommand,
  ensureHooksInstalledOnBoot,
  ensureTrackerProjectLinked,
  filterCoordinatorBypassEvents,
} from "./src/onboarding.js";
import {
  requestLiveCheckout,
  needsApprovalError,
  getLiveCheckoutRequest,
  saveLiveCheckoutRequest,
  listLiveCheckoutRequests,
  runLiveCheckoutMigration,
  resumeLiveCheckout,
  recoverLiveCopiesAtStartup,
  pruneLiveRegistry,
  writeTargetsRegistry,
  type LiveCheckoutRequest,
  type MigrationDeps,
} from "./src/live-checkout.js";
import {
  normalizeMergeBaseBranchName,
  projectRepoPath,
  type BbProjectListItem,
} from "./src/delegate-base.js";
import {
  createT,
  resolveLang,
  T_RU,
  type Params,
  type T,
} from "./src/i18n/index.js";
import { KbService, parseKbConfig, type KbConfig } from "./src/kb.js";
import { verifyInstalledBuild } from "./src/build-check.js";
import {
  assertGraphAllowsDirectAction,
  normalizeWorkGraphMode,
  parseWorkGraphProjects,
  resolveWorkGraphMode,
  runApprove,
  runDequeue,
  runReroute,
  runDefer,
  runEnqueue,
  runReject,
  runReleaseNote,
  runResume,
  runRunQueue,
  recoverSpecAmendState,
  resolveTransition,
  extractCounters,
  type ShadowEvalMemoEntry,
  type WorkGraphMode,
} from "./src/workgraph.js";
import {
  buildShadowReport,
  ensureShadowReconcileStarted,
  formatShadowReport,
  shadowObserveDelegate,
  shadowObserveMerge,
  shadowObserveRelease,
  shadowObserveStoreEvent,
  trackerStatusIsOpen,
  releaseRefusalCountedByEvent,
  syncShadowTerminalStatuses,
  trackerRouteViaCli,
  parseTaskPayload,
} from "./src/shadow-reconcile.js";
import {
  effectiveWorkGraphProjectsMap,
  expiredWorkGraphOverrides,
  hasStrictWorkGraph,
  parseWorkGraphOverrides,
  rewriteWorkGraphProjects,
} from "./src/workgraph-mode.js";
import { runFastServiceTick } from "./src/service-ticks.js";
import {
  settingCardOutcome,
  type SettingCardRecord,
  type SettingCardRef,
} from "./src/setting-card.js";

/** §13.2 п.1: the new-chat window's role picker writes the project's
 * current selection through `setPendingRole`; `pendingRole` reads it back
 * so a reopened window shows the remembered pick. */
const settingConfirmationKind = z.enum(["critical", "exec"]);
const settingDecision = z.enum(["keep", "revert", "accept"]);
type SettingDecision = z.infer<typeof settingDecision>;
/** §51.4 п.2 (PLUG-581): a decided card normally closes itself; after this
 * grace period the plugin closes it. */
const SETTING_CARD_CLOSE_GRACE_MS = 5_000;
/** §51.4 п.3: how long one delivery pass waits for the previous card to close. */
const SETTING_CARD_REPLACE_WAIT_MS = 1_000;
/** §51.6: an open form hides the chat composer, so the card is short-lived. */
const SETTING_CARD_TIMEOUT_MS = 600_000;
const SETTING_PUSH_RETRY_MS = 10 * 60_000;
const SETTING_CONFIRMATION_KEY_TTL_MS = 120_000;
const SETTING_CONFIRMATION_KEYS_PER_RECORD = 4;

export const rpcContract = defineRpcContract({
  // §51.3 п.1 (PLUG-581): `recordId` narrows the list to one record and adds
  // its state; `peek` reads without issuing confirmation keys.
  listSettingConfirmations: {
    input: z.object({
      recordId: z.number().int().optional(),
      peek: z.boolean().optional(),
    }),
    output: z.object({
      items: z.array(z.object({
        id: z.number(),
        kind: settingConfirmationKind,
        setting: z.string(),
        revision: z.number(),
        newHash: z.string(),
        oldDisplay: z.string(),
        newDisplay: z.string(),
        createdAt: z.number(),
        confirmToken: z.string().optional(),
      })),
      record: z.object({
        id: z.number(),
        kind: settingConfirmationKind,
        setting: z.string(),
        revision: z.number(),
        newHash: z.string(),
        state: z.enum(["pending", "kept", "reverted", "superseded", "stale"]),
      }).nullable().optional(),
    }),
  },
  confirmSettingChange: {
    input: z.object({
      id: z.number().int(),
      // Check actions and missing tokens inside the handler so refusals
      // use the same forbidden code and audit record.
      action: z.unknown().optional(),
      confirmToken: z.unknown().optional(),
    }),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), reason: z.literal("stale") }),
    ]),
  },
  // custom-roles §7.2 (PLUG-539): `role` is a selector token — a window
  // role id or `pack:<id>`; `base` is the archetype of a pack token.
  setPendingRole: {
    input: z.object({
      projectId: z.string().nullable(),
      role: z.string(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  pendingRole: {
    input: z.object({ projectId: z.string().nullable() }),
    output: z.object({
      role: z.string().nullable(),
      base: z.string().nullable().optional(),
    }),
  },
  // custom-roles §7.2 п.1: built-in roles + active packs (+ the pinned
  // revision of a thread bound to a disabled pack).
  availableRoles: {
    input: z.object({
      projectId: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
    }),
    output: z.object({
      roles: z.array(
        z.object({
          token: z.string(),
          kind: z.enum(["builtin", "pack"]),
          base: z.string(),
          name: z.string().optional(),
          description: z.string().optional(),
          scope: z.string().optional(),
          revId: z.number().optional(),
          disabled: z.boolean().optional(),
          pinned: z.object({ rev: z.number(), active: z.boolean() }).optional(),
        }),
      ),
    }),
  },
  // §25 (r33.4): the thread window's «Роль» picker reads the decided
  // role (`threadRole`) and writes the owner's pick (`setThreadRole`).
  // `role` is a plain string — a helper/release-auditor row reads back
  // too; `setThreadRole` itself accepts only the pickable list.
  threadRole: {
    input: z.object({ threadId: z.string() }),
    output: z.object({
      role: z.string(),
      source: z.string().nullable(),
      // custom-roles §7.2 п.4: present for threads with a pack binding.
      base: z.string().optional(),
      rolePackRev: z.number().nullable().optional(),
      rolePackActive: z.boolean().nullable().optional(),
      rolePackName: z.string().nullable().optional(),
    }),
  },
  setThreadRole: {
    input: z.object({ threadId: z.string(), role: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  // §29.2 (Б2, r34.2): проектная настройка approvalMode (тумблер координатора)
  projectApprovalMode: {
    input: z.object({
      projectId: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
    }),
    output: z.object({
      mode: z.enum(["auto", "manual"]).nullable(),
      workGraph: z.enum(["off", "shadow", "strict"]).optional(),
      projectId: z.string().nullable().optional(),
      source: z.enum(["project", "global", "invalid"]).optional(),
    }),
  },
  setProjectApprovalMode: {
    input: z.object({
      projectId: z.string().nullable().optional(),
      mode: z.enum(["auto", "manual"]).nullable(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  // §32.3 (PLUG-360): Намерение изменения настроек из меню и возврат значения
  setSettingIntent: {
    input: z.object({
      setting: z.enum([
        "workGraph",
        "workGraphProjects",
        "approvalMode",
        "keepAlive",
        "cacheProfiles",
        "workerPool",
        "allowRemoteWorkers",
      ]),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  revertCriticalSetting: {
    input: z.object({
      setting: z.enum([
        "workGraph",
        "workGraphProjects",
        "approvalMode",
        "keepAlive",
        "cacheProfiles",
        "workerPool",
        "allowRemoteWorkers",
      ]),
      oldValue: z.string(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  // §29.2 (Б2, r34.2): подтверждение задачи confirmation_mode (тумблер исполнителя)
  taskConfirmationMode: {
    input: z.object({
      taskKey: z.string().optional(),
      threadId: z.string().optional(),
      projectId: z.string().optional(),
    }),
    output: z.object({
      taskKey: z.string().nullable(),
      mode: z.enum(["auto", "manual"]).nullable(),
      workGraph: z.enum(["off", "shadow", "strict"]).optional(),
      projectId: z.string().nullable().optional(),
    }),
  },
  setTaskConfirmationMode: {
    input: z.object({
      taskKey: z.string().optional(),
      threadId: z.string().optional(),
      mode: z.enum(["auto", "manual"]),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  // §29.2: кнопки действий владельца в UI (approve, reject, defer, resume, dequeue)
  ownerApprove: {
    input: z.object({
      taskKey: z.string(),
      comment: z.string().optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      taskKey: z.string(),
      node: z.string(),
      status: z.string(),
    }),
  },
  ownerReject: {
    input: z.object({
      taskKey: z.string(),
      reason: z.string(),
      target: z.string().optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      taskKey: z.string(),
      node: z.string(),
      status: z.string(),
         next_command: z.string().optional(),
    }),
  },
  ownerDefer: {
    input: z.object({
      taskKey: z.string(),
      reason: z.string(),
    }),
    output: z.object({
      ok: z.literal(true),
      taskKey: z.string(),
      status: z.string(),
    }),
  },
  ownerResume: {
    input: z.object({
      taskKey: z.string(),
      target: z.string().optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      taskKey: z.string(),
      node: z.string(),
      status: z.string(),
    }),
  },
  ownerDequeue: {
    input: z.object({
      taskKey: z.string(),
      reason: z.string().optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      taskKey: z.string(),
      status: z.string(),
    }),
  },
  reroute: {
    input: z.object({
      taskKey: z.string(),
      route: z.string(),
      reason: z.string(),
      callerThreadId: z.string().nullable().optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      task: z.any(),
    }),
  },
  "recover-spec-amend": {
    input: z.object({
      taskKey: z.string(),
      codeTip: z.string().optional(),
      callerThreadId: z.string().nullable().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      outcome: z.string().optional(),
      preSpecAmendSha: z.string().optional(),
      previousPreSpecAmendSha: z.string().optional(),
      nextCommand: z.string().optional(),
      nextStep: z.string(),
    }),
  },
  /** Additive housekeeping contract: safety-critical protection facts for
   * another local plugin. It exposes only ids/booleans, never rescue content. */
  housekeepingProtection: {
    input: z.object({
      threadIds: z.array(z.string().min(1)).max(500).optional(),
      projectIds: z.array(z.string().min(1)).max(200).optional(),
    }).strict(),
    output: z.object({
      undeliveredRescueThreadIds: z.array(z.string()),
      undeliveredRescueRecordedAtMs: z.record(z.string(), z.number()),
      janitorConfigured: z.boolean(),
      janitorEnabled: z.boolean(),
      janitorExcludedProjectIds: z.array(z.string()),
    }).strict(),
  },
  taskDetails: {
    input: z.object({ taskKey: z.string() }),
    output: z.object({
      task: z.any().nullable(),
    }),
  },
});

/** The `pending_roles` RPC handlers; `projectId = null` (projectless
 * compose) stores nothing and reads back the default. §19.3.2 (r33):
 * with no remembered pick the window shows the CONFIGURED
 * `defaultRole` — `none` («Без плагина») included — never a hardcoded
 * executor; an invalid setting reports `null`.
 * custom-roles §7.2 пп. 2–3 (PLUG-539): pack tokens — strict on write
 * (`role-pack-not-found`), soft fallback on read. */
export function pendingRoleRpc(
  store: DelegationStore,
  defaultRole?: (projectId?: string | null) => "none" | RoleId | RolePackTokenString | undefined,
  opts?: { log?: (message: string) => void },
) {
  const builtinPick = (v: string | undefined): string | undefined =>
    v === "none" ||
    (v !== undefined && isRoleId(v) && v !== "release-auditor" && v !== "helper")
      ? v
      : undefined;
  return {
    setPendingRole({
      projectId,
      role,
    }: {
      projectId: string | null;
      role: string;
    }) {
      if (isWindowRoleId(role)) {
        if (projectId !== null) store.setPendingRole(projectId, role, null);
        return { ok: true as const };
      }
      const resolved = isRolePackToken(role)
        ? resolveRolePack(store, role, projectId)
        : undefined;
      if (!resolved) {
        throw new OrchestratorError(
          "role-pack-not-found",
          `role "${role}" is neither a window role nor an active role pack`,
        );
      }
      if (projectId !== null) {
        store.setPendingRole(projectId, resolved.extends, resolved.packId);
      }
      return { ok: true as const };
    },
    pendingRole({ projectId }: { projectId: string | null }): {
      role: string | null;
      base?: string | null;
    } {
      const row = projectId === null ? undefined : store.pendingRoleRow(projectId);
      if (row?.role_pack) {
        const resolved = resolveRolePack(store, `pack:${row.role_pack}`, projectId);
        if (resolved) return { role: `pack:${resolved.packId}`, base: resolved.extends };
        opts?.log?.(
          `orchestrator: role-pack-missing: pending pack ${row.role_pack} — using ${row.role}`,
        );
      }
      const picked = builtinPick(row?.role);
      if (picked !== undefined) return { role: picked };
      const fallback = defaultRole?.(projectId);
      if (fallback !== undefined && isRolePackToken(fallback)) {
        const resolved = resolveRolePack(store, fallback, projectId);
        if (resolved) return { role: fallback, base: resolved.extends };
        opts?.log?.(`orchestrator: role-pack-missing: defaultRole ${fallback} — using executor`);
        return { role: "executor" };
      }
      return { role: builtinPick(fallback) ?? null };
    },
  };
}

/** custom-roles §7.2 п.1 entry. */
export interface AvailableRole {
  token: string;
  kind: "builtin" | "pack";
  base: string;
  name?: string;
  description?: string;
  scope?: string;
  revId?: number;
  disabled?: boolean;
  pinned?: { rev: number; active: boolean };
}

/** The store-backed §9 / §6 probes the role RPC reads with. */
function rpcRoleProbes(
  store: DelegationStore,
  userThreadPlugins?: ExecutorProbes["userThreadPlugins"],
): ExecutorProbes {
  return {
    delegationByThreadId: (id) => store.byThreadId(id),
    hasFreshDispatching: () => false,
    roleByThreadId: (id) => store.threadRole(id)?.role,
    writeRole: (id, role) => store.setThreadRole(id, role, "hook"),
    roleSourceByThreadId: (id) => store.threadRole(id)?.source,
    handoffInherited: (id) => store.handoffInherited(id),
    helperByThreadId: (id) => store.helperByThreadId(id),
    threadRolePack: (id) => store.threadRolePack(id),
    rolePackRevision: (rev) => store.rolePackRevision(rev),
    userThreadPlugins,
  };
}

type RoleThreadFacts = {
  parentThreadId: string | null;
  originPluginId?: string | null;
  title?: string | null;
  projectId?: string | null;
};

/** custom-roles §7.2 п.4 / §9 п.2: the thread's EFFECTIVE role and its
 * active binding — the anti-nesting reset applies on read. */
function effectiveThreadRoleView(
  store: DelegationStore,
  threadId: string,
  facts?: RoleThreadFacts,
  userThreadPlugins?: ExecutorProbes["userThreadPlugins"],
) {
  const known = store.threadFacts(threadId);
  const projectId = facts?.projectId ?? known?.projectId ?? null;
  const tf = {
    threadId,
    parentThreadId: facts ? facts.parentThreadId : (known?.parentThreadId ?? null),
    title: facts?.title ?? null,
    originPluginId: facts?.originPluginId ?? null,
    projectId: projectId ?? "",
  };
  const { roleId, rev } = effectiveRoleBinding(tf, rpcRoleProbes(store, userThreadPlugins));
  return { roleId, rev, projectId };
}

/** §25 (r33.4): the thread-window picker's RPC — `threadRole` reads the
 * decided role (`none`/null source when no row), `setThreadRole` writes
 * the owner's pick with `source = 'owner'`, mirrors the display badge
 * (`pluginMetadata.role`) and journals `role.manual` (actor `ui`).
 * Participation in active delegations/helpers is NO refusal — the
 * owner may re-role any thread (the helper role itself is never a
 * pickable target).
 * custom-roles §7.2, §9 (PLUG-539): pack tokens, the coordinator
 * condition on write and read, and no pack on a delegated thread. */
export type RebindTrigger =
  | "takeover"
  | "role-removed"
  | "role-assigned"
  | "startup"
  | "reconcile";

/** §47.8 (PLUG-558): `needs-owner` — the single home candidate fails the
 * owner's В2 condition; `nothing` — no work or only closed-task tails. */
export type RebindOutcomeKind =
  | "rebound"
  | "no-coordinator"
  | "ambiguous"
  | "needs-owner"
  | "deferred"
  | "nothing";

export type RebindReason =
  | "home-unknown"
  | "candidate-unproven"
  | "tracker-unknown"
  | "not-coordinator";

/** §47.8 / §60.8: the rule that named the target. */
export type RebindVia = "takeover" | "takeover-marker" | "handoff-pair" | "home-single";

export interface RebindOutcome {
  outcome: RebindOutcomeKind;
  toThreadId: string | null;
  fromThreadIds: string[];
  rebound: { delegations: number; releases: number; helpers: number; tasks: number };
  skippedNoProject: number;
  /** §47.8: the rule that picked the target (`rebound` only). */
  via?: RebindVia;
  reason?: RebindReason;
  candidates?: number;
  skippedClosed?: number;
  trackerUnknown?: number;
  /** §47.1 п.4: the orphan's home project, `null` when unknown. */
  projectId?: string | null;
}

export interface AfterRoleWriteInput {
  threadId: string;
  previous: string | null;
  role: string;
  /** §47.7 п.1 (PLUG-558): `gone` — `markCoordinatorGone`. */
  actor: "ui" | "cli" | "failover" | "gone" | "takeover";
  /** §60.3 шаг 10: `false` — the work has already moved with the role. */
  rebind?: boolean;
}

interface PendingHelperRebindMark {
  helperId: number;
  threadId: string;
  fromThreadId: string;
  toThreadId: string;
  /** §47.5 п.4: `null` — a helper without a project of an orphan whose
   * home project is unknown. */
  projectId: string | null;
}

/** §47.6 п.1 (PLUG-558): the `orphan_since:<C>` mark — everything the
 * `status` block and the push need, so neither reads the SDK. */
export interface OrphanMark {
  since: number;
  outcome: "ambiguous" | "no-coordinator" | "needs-owner" | "deferred";
  reason?: RebindReason;
  candidates: number;
  taskKeys: string[];
  counts: { delegations: number; releases: number; helpers: number; tasks: number };
  freshAt: number;
  title: string | null;
  deleted: boolean;
  archived: boolean | null;
}

/** §47.6 пп. 3, 5: the wait before `status` and push show an orphan. */
export const ORPHAN_WAIT_MS = 10 * 60_000;
/** §47.1 п.7: work newer than this is fresh. */
export const ORPHAN_FRESH_MS = 7 * 24 * 60 * 60_000;
/** §47.4 п.2 б: the role window before the old coordinator's removal. */
const ORPHAN_ROLE_WINDOW_MS = 24 * 60 * 60_000;

const ZERO_REBOUND = { delegations: 0, releases: 0, helpers: 0, tasks: 0 };

/** What `orphan_since:` and `archived_work:` marks have in common. */
function parseWorkMark(raw: string | undefined): (ArchivedWorkMark & Record<string, unknown>) | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (typeof v.since !== "number") return null;
    return {
      ...v,
      since: v.since,
      taskKeys: Array.isArray(v.taskKeys) ? v.taskKeys.filter((k) => typeof k === "string") : [],
      counts: { ...ZERO_REBOUND, ...((v.counts as object | null) ?? {}) },
      freshAt: typeof v.freshAt === "number" ? v.freshAt : 0,
      title: typeof v.title === "string" ? v.title : null,
    };
  } catch {
    return null;
  }
}

export function parseOrphanMark(raw: string | undefined): OrphanMark | null {
  const v = parseWorkMark(raw);
  if (!v || typeof v.outcome !== "string") return null;
  return {
    since: v.since,
    outcome: v.outcome as OrphanMark["outcome"],
    ...(v.reason ? { reason: v.reason as RebindReason } : {}),
    candidates: typeof v.candidates === "number" ? v.candidates : 0,
    taskKeys: v.taskKeys,
    counts: v.counts,
    freshAt: v.freshAt,
    title: v.title,
    deleted: v.deleted === true,
    archived: v.archived === true ? true : v.archived === false ? false : null,
  };
}

/** §60.7 п.1 (PLUG-565): the `archived_work:<C>` mark of an archived
 * coordinator with work. Apart from `orphan_since:`, which the minute pass
 * drops for every thread that is not an orphan. */
export interface ArchivedWorkMark {
  since: number;
  title: string | null;
  taskKeys: string[];
  counts: OrphanMark["counts"];
  freshAt: number;
}

const orphanWho = (mark: Pick<OrphanMark, "title" | "deleted">, t: T): string =>
  mark.deleted
    ? t("orphan.deletedThread")
    : mark.title?.trim() || t("orphan.untitledThread");

/** §60.7 п.2: the phrase that names the thread for `takeover`, and the
 * command itself. For the owner only: `status` without a thread and push. */
export function orphanOwnerHint(
  threadId: string,
  mark: Pick<OrphanMark, "title" | "deleted">,
  t: T,
): string {
  return t("status.orphanOwnerHint", { threadId, title: orphanWho(mark, t) });
}

/** §61.4 п.1 (PLUG-578): BB trims `push-notifications send --body` at 180 chars. */
export const ORPHAN_PUSH_BODY_MAX = 180;

/** §61.4 пп. 2–4 (PLUG-578): one-line push body keeping non-zero counts and
 * the owner's phrase inside BB's 180-character limit; keys fit whole (max 5). */
export function orphanPushBody(
  threadId: string,
  mark: Pick<OrphanMark, "title" | "deleted" | "taskKeys" | "counts">,
  t: T,
): string {
  const rawWho = orphanWho(mark, t);
  const who = rawWho.length > 32 ? `${rawWho.slice(0, 31)}…` : rawWho;
  const counts = (
    [
      [mark.counts.delegations, "orphan.pushDelegations"],
      [mark.counts.releases, "orphan.pushReleases"],
      [mark.counts.helpers, "orphan.pushHelpers"],
      [mark.counts.tasks, "orphan.pushTasks"],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, key]) => t(key, { n }))
    .join(", ");
  const head = t("orphan.pushBody", { who, counts, threadId });
  const total = mark.taskKeys.length;
  for (let k = Math.min(total, 5); k >= 1; k--) {
    const extra = total - k;
    const keys =
      mark.taskKeys.slice(0, k).join(", ") +
      (extra > 0 ? t("orphan.moreKeys", { n: extra }) : "");
    const candidate = head + t("orphan.pushKeys", { keys });
    if (candidate.length <= ORPHAN_PUSH_BODY_MAX) return candidate;
  }
  return head;
}

/** §47.6 п.3 / п.5: the one line for the owner — what waits, whose and how
 * much. No command, no thread id, no advice. */
export function orphanLine(
  mark: Pick<OrphanMark, "title" | "deleted" | "archived" | "taskKeys" | "counts">,
  t: T,
): string {
  const who = orphanWho(mark, t);
  const extra = mark.taskKeys.length - 10;
  const keys =
    mark.taskKeys.slice(0, 10).join(", ") +
    (extra > 0 ? t("orphan.moreKeys", { n: extra }) : "");
  return t("status.orphanLine", {
    who,
    archived: mark.archived === true ? t("orphan.archived") : "",
    keys: keys || "—",
    delegations: mark.counts.delegations,
    releases: mark.counts.releases,
    helpers: mark.counts.helpers,
    tasks: mark.counts.tasks,
  });
}

/** §47.1 п.7: the newest row of the orphan's waiting set (closed-task tails
 * excluded — only keys of the mark and rows without a key), by the base. */
export function orphanFreshAt(
  store: DelegationStore,
  threadId: string,
  mark: Pick<OrphanMark, "taskKeys" | "freshAt">,
): number {
  const keys = new Set(mark.taskKeys);
  let at = 0;
  for (const r of store.orphanWorkRows(threadId)) {
    if (r.taskKey && !keys.has(r.taskKey)) continue;
    if (r.freshAt > at) at = r.freshAt;
  }
  return at || mark.freshAt;
}

export interface OrphanStatusEntry {
  title: string | null;
  deleted: boolean;
  archived: boolean | null;
  taskKeys: string[];
  counts: OrphanMark["counts"];
  since: number;
  /** §60.7 п.2: `archived` — an archived coordinator, not an orphan. */
  outcome: OrphanMark["outcome"] | "archived";
  reason: RebindReason | null;
  fresh: boolean;
  line: string;
  /** §60.7 п.2: the second line — the owner's phrase or the agent's note. */
  note: string;
  /** For the owner only. */
  threadId?: string;
  command?: string;
}

/** §60.7 п.2: who reads the block. An agent gets neither id nor command. */
export type OrphanStatusViewer = "owner" | "agent";

/** §47.6 п.3 (PLUG-558) / §60.7 п.2 (PLUG-565): the «Работа ждёт нового
 * координатора» block — orphan marks older than 10 minutes and archived
 * coordinators, one entry per thread, built from the marks and SQLite only. */
export function orphanStatusEntries(
  store: DelegationStore,
  nowMs: number,
  t: T,
  viewer: OrphanStatusViewer = "agent",
): OrphanStatusEntry[] {
  const out: Array<OrphanStatusEntry> = [];
  const viewerFields = (threadId: string, mark: Pick<OrphanMark, "title" | "deleted">) =>
    viewer === "owner"
      ? {
          note: orphanOwnerHint(threadId, mark, t),
          threadId,
          command: `bb orchestrator takeover ${threadId}`,
        }
      : { note: t("status.orphanAgentNote") };
  for (const entry of store.metaListByPrefix("orphan_since:")) {
    const mark = parseOrphanMark(entry.value);
    if (!mark || nowMs - mark.since < ORPHAN_WAIT_MS) continue;
    const threadId = entry.key.slice("orphan_since:".length);
    out.push({
      title: mark.title,
      deleted: mark.deleted,
      archived: mark.archived,
      taskKeys: mark.taskKeys,
      counts: mark.counts,
      since: mark.since,
      outcome: mark.outcome,
      reason: mark.reason ?? null,
      fresh: nowMs - orphanFreshAt(store, threadId, mark) <= ORPHAN_FRESH_MS,
      line: orphanLine(mark, t),
      ...viewerFields(threadId, mark),
    });
  }
  for (const entry of store.metaListByPrefix("archived_work:")) {
    const work = parseWorkMark(entry.value);
    const threadId = entry.key.slice("archived_work:".length);
    // Detached since the audit wrote the mark — an ordinary orphan by now.
    if (!work || store.isRoleDetached(threadId)) continue;
    const mark = { title: work.title, deleted: false, archived: true, taskKeys: work.taskKeys,
      counts: work.counts, freshAt: work.freshAt };
    const { freshAt: _freshAt, ...shown } = mark;
    out.push({
      ...shown,
      since: work.since,
      outcome: "archived",
      reason: null,
      fresh: nowMs - orphanFreshAt(store, threadId, mark) <= ORPHAN_FRESH_MS,
      line: orphanLine(mark, t),
      ...viewerFields(threadId, mark),
    });
  }
  return out.sort((a, b) => a.since - b.since);
}

type ThreadDto = KeepAliveThreadDto & { title?: string | null };
type ThreadRead =
  | { state: "ok"; dto: ThreadDto }
  | { state: "gone"; dto?: ThreadDto; confirmedDeleted: boolean }
  | { state: "transient"; error: unknown };
type ThreadReadCache = Map<string, ThreadRead>;

type TargetChoice =
  | { kind: "target"; id: string; via: RebindVia; candidates: number }
  | {
      kind: "none";
      outcome: OrphanMark["outcome"];
      reason?: RebindReason;
      candidates: number;
    };

/** §60.5 п.1 (PLUG-565): where the `takeover:` marks of a thread lead. */
export type TakeoverChain =
  | { kind: "none" | "broken" | "transient" }
  | { kind: "live"; id: string };

/** §60.12 п.1: one working copy of the old coordinator, read after the
 * transfer. `null` — not checked. */
export interface TakeoverCopy {
  branch: string | null;
  target: string | null;
  commits: number | null;
  dirty: boolean | null;
}

export interface TakeoverProjectCounts {
  /** `null` — rows without a project. */
  projectId: string | null;
  counts: RebindOutcome["rebound"];
  taskKeys: string[];
}

export interface TakeoverInput {
  oldThreadId: string;
  callerThreadId: string | null | undefined;
  stopOld?: boolean;
  dryRun?: boolean;
}

export interface TakeoverResult {
  /** `nothing` — the old thread is detached and has no work left. */
  outcome: "taken" | "nothing";
  dryRun: boolean;
  /** The caller already holds this thread's work. */
  repeat: boolean;
  fromThreadId: string;
  fromTitle: string;
  toThreadId: string;
  roleRemoved: boolean;
  rebound: RebindOutcome["rebound"];
  projects: TakeoverProjectCounts[];
  skippedClosed: number;
  trackerUnknown: number;
  retryCancelled: boolean;
  stoppedOld: boolean;
  queuedDeleted: number;
  copies: TakeoverCopy[];
  waits: Array<{ taskKey: string; reason: string }>;
  /** `nothing` only: who got the work earlier; `null` — not recorded. */
  handedTo: { threadId: string; title: string; via: string } | null;
}

/** §60.3: what `takeover` needs besides the rebinder's own seams. */
export interface TakeoverDeps {
  hold: CoordinatorHold;
  holdFailover(threadId: string): boolean;
  releaseFailoverHold(threadId: string): void;
  providerRetry: {
    pending(threadId: string): Promise<unknown[]>;
    cancel(threadId: string): Promise<void>;
  };
  queuedMessages: {
    list(args: { threadId: string }): Promise<unknown[]>;
    delete(args: { threadId: string; queuedMessageId: string }): Promise<unknown>;
  };
  stop(args: { threadId: string }): Promise<unknown>;
  /** One `threads.events.list` page of `client/turn/requested`, newest first. */
  turnRequests(args: {
    threadId: string;
    limit: string;
    beforeSeq?: string;
  }): Promise<KeepAliveJournalEvent[]>;
  removeRoleMetadata(threadId: string): Promise<unknown>;
  copies(threadId: string): Promise<TakeoverCopy[]>;
  sleep?: (ms: number) => Promise<void>;
}

const OWNER_WORD_TTL_MS = 24 * 60 * 60_000;
const OWNER_WORD_PAGE = 50;
const OWNER_WORD_MAX_PAGES = 100;
const TAKEOVER_WAIT_MS = 30_000;
const TAKEOVER_STOP_POLL_MS = 3_000;
const TAKEOVER_CHAIN_MAX = 10;
/** §60.3 шаг 5: a turn is running or about to. */
const RUNNING_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "active", "pending", "starting", "stopping",
]);

/** The refusals of §60.4 worth calling again without any other action. */
const TAKEOVER_RETRYABLE: ReadonlySet<string> = new Set([
  "failover-busy", "send-inflight", "retry-cancel-failed", "stop-failed", "read-failed",
]);

/** `{ toThreadId, at, via? }` of `takeover:` and `rebound_to:`. */
function parseHolderMark(
  raw: string | undefined,
): { toThreadId: string; at: number; via: string } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { toThreadId?: unknown; at?: unknown; via?: unknown };
    if (typeof v.toThreadId !== "string" || !v.toThreadId) return null;
    return {
      toThreadId: v.toThreadId,
      at: typeof v.at === "number" ? v.at : 0,
      via: typeof v.via === "string" ? v.via : "takeover",
    };
  } catch {
    return null;
  }
}

/** §60.2 п.5: the command's answer for the successor. */
export function renderTakeover(res: TakeoverResult, t: T): string {
  const amounts = (c: RebindOutcome["rebound"]) => t("takeover.counts", { ...c });
  const tails = res.skippedClosed ? [t("takeover.skippedClosed", { n: res.skippedClosed })] : [];
  if (res.outcome === "nothing") {
    const handed = res.handedTo;
    return [
      handed && handed.threadId === res.toThreadId
        ? t("takeover.nothingYours", { title: res.fromTitle })
        : t("takeover.nothing", { title: res.fromTitle }) + " " +
          (handed
            ? t(handed.via === "failover" ? "takeover.handedByFailover" : "takeover.handedTo", {
                title: handed.title,
              })
            : t("takeover.handedUnknown")),
      ...tails,
    ].join("\n");
  }
  const header = res.dryRun
    ? "takeover.summaryDryRun"
    : res.repeat ? "takeover.summaryAgain" : "takeover.summary";
  const lines = [t(header, { title: res.fromTitle, counts: amounts(res.rebound), n: totalWork(res.rebound) })];
  for (const p of res.projects) {
    const more = p.taskKeys.length - 10;
    lines.push(t("takeover.projectLine", {
      project: p.projectId ?? t("takeover.noProject"),
      counts: amounts(p.counts),
      keys: (p.taskKeys.slice(0, 10).join(", ") || "—") +
        (more > 0 ? t("orphan.moreKeys", { n: more }) : ""),
    }));
  }
  lines.push(...tails);
  if (res.trackerUnknown) lines.push(t("takeover.trackerUnknown", { n: res.trackerUnknown }));
  if (res.dryRun) return lines.join("\n");
  if (res.retryCancelled) lines.push(t("takeover.retryCancelled"));
  if (res.stoppedOld) lines.push(t("takeover.stoppedNote"));
  if (res.queuedDeleted) lines.push(t("takeover.queuedDeletedNote", { n: res.queuedDeleted }));
  for (const copy of res.copies) {
    if (copy.commits === 0 && copy.dirty === false) continue;
    const unread = t("takeover.notChecked");
    lines.push(t("takeover.copyLine", {
      branch: copy.branch ?? "—",
      target: copy.target ?? "HEAD",
      commits: copy.commits ?? unread,
      dirty: copy.dirty === null ? unread : t(copy.dirty ? "takeover.dirty" : "takeover.clean"),
    }));
  }
  for (const wait of res.waits) lines.push(t("takeover.waitLine", { task: wait.taskKey, reason: wait.reason }));
  lines.push(t("takeover.heldResults"));
  return lines.join("\n");
}

/** Another successor got the work while this call was waiting for the lock. */
class TakenMeanwhile extends Error {
  readonly holder: string;
  constructor(holder: string) {
    super(`already taken by ${holder}`);
    this.holder = holder;
  }
}

const unrefTimeout = (ms: number): Promise<void> =>
  new Promise((resolve) => void setTimeout(resolve, ms).unref?.());

function countWork(rows: readonly OrphanWorkRow[]) {
  const counts = { ...ZERO_REBOUND };
  const keys = new Set<string>();
  let freshAt = 0;
  for (const r of rows) {
    if (r.kind === "delegation") counts.delegations++;
    else if (r.kind === "release") counts.releases++;
    else if (r.kind === "helper") counts.helpers++;
    else counts.tasks++;
    if (r.taskKey) keys.add(r.taskKey);
    if (r.freshAt > freshAt) freshAt = r.freshAt;
  }
  return { counts, taskKeys: [...keys].sort(), freshAt };
}

const totalWork = (c: RebindOutcome["rebound"]): number =>
  c.delegations + c.releases + c.helpers + c.tasks;

/** §47.3: keys with no live row and no undelivered result — only these are
 * looked up in the tracker. */
function quietTaskKeys(rows: readonly OrphanWorkRow[]): string[] {
  const live = new Set<string>();
  const all = new Set<string>();
  for (const r of rows) {
    if (!r.taskKey) continue;
    all.add(r.taskKey);
    if (r.live) live.add(r.taskKey);
  }
  return [...all].filter((k) => !live.has(k)).sort();
}

/** §47.3: closed-task tails, quiet keys the tracker did not answer for, and
 * the rows that are work (`waiting`) or can move now (`movable`). */
function splitOrphanWork(
  rows: readonly OrphanWorkRow[],
  statuses: ReadonlyMap<string, "closed" | "open" | "unknown">,
) {
  const quiet = quietTaskKeys(rows);
  const tails = new Set(quiet.filter((k) => statuses.get(k) === "closed"));
  const unknown = new Set(quiet.filter((k) => (statuses.get(k) ?? "unknown") === "unknown"));
  const waiting = rows.filter((r) => !r.taskKey || !tails.has(r.taskKey));
  const movable = waiting.filter((r) => !r.taskKey || !unknown.has(r.taskKey));
  return { tails, unknown, waiting, movable, excluded: [...tails, ...unknown] };
}

/** §43.4–§43.6 (PLUG-553) and §47 (PLUG-558): orphan work transfer by
 * thread, the 60 s pass over all orphans, the owner-facing orphan marks,
 * push and the unified `afterRoleWrite` tail. */
export function createCoordinatorRebinder(deps: {
  store: DelegationStore;
  bbCli: BbCli;
  threads: {
    get(args: { threadId: string }): Promise<KeepAliveThreadDto & { title?: string | null }>;
    send(args: {
      threadId: string;
      mode: "queue-if-active";
      input: Array<{ type: "text"; text: string; mentions: never[] }>;
    }): Promise<unknown>;
  };
  onRoleRemoved?: (threadId: string, at: number) => void;
  /** §47.3 п.2: the watchdog's batch tracker read. Absent — every key `open`. */
  trackerTaskStatuses?: (
    keys: readonly string[],
  ) => Promise<Map<string, "closed" | "open" | "unknown">>;
  /** §60.3 (PLUG-565): absent — `runTakeover` is not available. */
  takeover?: TakeoverDeps;
  /** §47.6 п.5: the owner's thread the push opens (nothing is printed there). */
  resolveAlertThreadId?: () => Promise<string | undefined>;
  t?: () => T;
  now?: () => number;
  log?: { warn?(msg: string): void; info?(msg: string): void };
}) {
  const { store, bbCli, threads } = deps;
  const now = deps.now ?? Date.now;
  const t = () => deps.t?.() ?? T_RU;
  const orphanInFlight = new Map<string, Promise<RebindOutcome>>();
  const orphanPendingAgain = new Map<
    string,
    { trigger: RebindTrigger; threadId: string | null }
  >();
  /** §47.8: dedup key — the orphan id, signature `[outcome, reason, candidates]`. */
  const lastOrphanSignature = new Map<string, string>();
  /** §47.6 п.5: the last FAILED push per orphan — a retry waits 10 minutes. */
  const orphanPushAttemptAt = new Map<string, number>();
  let lastOrphanAuditAt = Number.NEGATIVE_INFINITY;
  const backgroundTasks = new Set<Promise<unknown>>();

  const trackBg = (p: Promise<unknown>): void => {
    backgroundTasks.add(p);
    void p.finally(() => backgroundTasks.delete(p));
  };

  const listPendingHelperRebinds = (
    filter?: { projectId?: string; toThreadId?: string },
  ): PendingHelperRebindMark[] => {
    const out: PendingHelperRebindMark[] = [];
    for (const entry of store.metaListByPrefix("rebind_helper_pending:")) {
      try {
        const parsed = JSON.parse(entry.value) as Partial<PendingHelperRebindMark>;
        if (
          typeof parsed.helperId === "number" &&
          typeof parsed.threadId === "string" &&
          typeof parsed.fromThreadId === "string" &&
          typeof parsed.toThreadId === "string" &&
          (typeof parsed.projectId === "string" || parsed.projectId === null) &&
          (filter?.projectId === undefined || parsed.projectId === filter.projectId) &&
          (filter?.toThreadId === undefined || parsed.toThreadId === filter.toThreadId)
        ) {
          out.push(parsed as PendingHelperRebindMark);
        }
      } catch {}
    }
    return out;
  };

  const reparentPendingHelpers = async (marks: PendingHelperRebindMark[]): Promise<void> => {
    for (const mark of marks) {
      const metaKey = `rebind_helper_pending:${mark.helperId}`;
      const helperRow = store.helper(mark.helperId);
      if (
        !helperRow ||
        (helperRow.status !== "dispatching" && helperRow.status !== "running") ||
        !helperRow.thread_id
      ) {
        store.metaDelete(metaKey);
        continue;
      }
      try {
        const info = await runJson<{
          thread?: { parentThreadId?: string | null; parentNotifications?: string | null };
        }>(bbCli, ["thread", "show", helperRow.thread_id, "--json"], {
          timeoutMs: 10_000,
        });
        const thr = info?.thread;
        if (!thr) {
          deps.log?.warn?.(
            `orchestrator: rebind helper#${mark.helperId}: thread show returned no payload`,
          );
          continue;
        }
        if (thr.parentThreadId === mark.toThreadId) {
          store.metaDelete(metaKey);
          continue;
        }
        if (thr.parentThreadId && thr.parentThreadId !== mark.fromThreadId) {
          store.metaDelete(metaKey);
          continue;
        }
        const mode = thr.parentNotifications;
        if (mode !== "auto" && mode !== "off" && mode !== "stuck") {
          deps.log?.warn?.(
            `orchestrator: rebind helper#${mark.helperId}: unreadable parentNotifications (${String(mode)})`,
          );
          continue;
        }
        await runChecked(
          bbCli,
          [
            "thread",
            "update",
            helperRow.thread_id,
            "--parent-thread",
            mark.toThreadId,
            "--parent-notifications",
            mode,
          ],
          { timeoutMs: 10_000 },
        );
        store.metaDelete(metaKey);
      } catch (e) {
        deps.log?.warn?.(
          `orchestrator: rebind helper#${mark.helperId} reparent: ${describeError(e)}`,
        );
      }
    }
  };

  const clearOrphanMarks = (threadId: string): void => {
    store.metaDelete(`orphan_since:${threadId}`);
    store.metaDelete(`orphan_pushed:${threadId}`);
    orphanPushAttemptAt.delete(threadId);
  };

  /** §47.8: one event per orphan, dedup by orphan. */
  const emitOrphanEvent = (
    orphanThreadId: string,
    homeProjectId: string | null,
    trigger: RebindTrigger,
    outcome: Exclude<RebindOutcomeKind, "nothing">,
    fields: {
      toThreadId?: string | null;
      rebound?: RebindOutcome["rebound"];
      candidates: number;
      via?: RebindVia;
      reason?: RebindReason;
      skippedClosed: number;
      trackerUnknown: number;
      /** §60.8: `actorThreadId` and what was done to the old thread. */
      takeover?: Record<string, unknown>;
    },
  ): void => {
    if (outcome === "rebound") {
      lastOrphanSignature.delete(orphanThreadId);
    } else {
      const sig = JSON.stringify([outcome, fields.reason ?? null, fields.candidates]);
      if (trigger === "reconcile" && lastOrphanSignature.get(orphanThreadId) === sig) {
        return;
      }
      lastOrphanSignature.set(orphanThreadId, sig);
    }
    store.recordTaskEvent(
      "coordinator.rebind",
      {
        projectId: homeProjectId,
        project: homeProjectId,
        trigger,
        outcome,
        fromThreadIds: [orphanThreadId],
        toThreadId: fields.toThreadId ?? null,
        rebound: fields.rebound ?? { ...ZERO_REBOUND },
        skippedNoProject: 0,
        candidates: fields.candidates,
        ...(fields.via ? { via: fields.via } : {}),
        ...(fields.reason ? { reason: fields.reason } : {}),
        skippedClosed: fields.skippedClosed,
        trackerUnknown: fields.trackerUnknown,
        ...fields.takeover,
      },
      now(),
    );
  };

  const readThread = async (
    threadId: string,
    cache: ThreadReadCache,
  ): Promise<ThreadRead> => {
    const hit = cache.get(threadId);
    if (hit) return hit;
    let read: ThreadRead;
    try {
      const dto = await threads.get({ threadId });
      read =
        dto?.deletedAt != null
          ? { state: "gone", dto, confirmedDeleted: true }
          : { state: "ok", dto };
    } catch (e) {
      read = isThreadGoneError(e)
        ? { state: "gone", confirmedDeleted: isThreadDeletedError(e) }
        : { state: "transient", error: e };
    }
    cache.set(threadId, read);
    return read;
  };

  const projectCoordinatorCandidates = async (
    projectId: string,
    getThread: (tid: string) => Promise<ThreadDto | null>,
    orphanSet?: Set<string>,
  ) => {
    const candidates: Array<{ id: string; dto: ThreadDto }> = [];
    let deferred = false;
    for (const id of store.orchestratorThreadIds()) {
      if (orphanSet?.has(id)) continue;
      if (store.byThreadId(id) != null || store.helperByThreadId(id) != null) continue;
      // §59.3 п.4: an unconfirmed failover successor is not a coordinator yet.
      if (store.pendingFailoverSource(id) != null) continue;
      const knownPid = store.threadFacts(id)?.projectId?.trim() || null;
      if (knownPid && knownPid !== projectId) continue;
      let dto: ThreadDto | null;
      try {
        dto = await getThread(id);
      } catch (e) {
        deps.log?.warn?.(
          `orchestrator: rebind candidate read ${id}: ${describeError(e)}`,
        );
        deferred = true;
        break;
      }
      if (!dto) continue;
      if (
        !coordinatorAllowed(
          { threadId: id, parentThreadId: dto.parentThreadId ?? null },
          rpcRoleProbes(store),
        )
      ) {
        continue;
      }
      if (
        !isVisibleRootDto(dto, {
          allowOwnRootOrchestrator: true,
          allowHandoffSuccessor: store.handoffInherited(id),
        })
      ) {
        continue;
      }
      if (dto.projectId !== projectId) continue;
      candidates.push({ id, dto });
    }

    return { candidates, deferred };
  };

  const cachedGetter = (cache: ThreadReadCache) => async (id: string) => {
    const read = await readThread(id, cache);
    if (read.state === "transient") throw read.error;
    return read.state === "ok" ? read.dto : null;
  };

  const resolveProjectCoordinatorTarget = async (projectId: string): Promise<string | null> => {
    const { candidates, deferred } = await projectCoordinatorCandidates(
      projectId,
      cachedGetter(new Map()),
    );
    return !deferred && candidates.length === 1 ? candidates[0]!.id : null;
  };

  /** §47.1 п.3: a live orchestrator without the project condition. */
  const liveOrchestrator = async (
    threadId: string,
    cache: ThreadReadCache,
  ): Promise<boolean | "transient"> => {
    if (store.threadRole(threadId)?.role !== "orchestrator") return false;
    if (store.byThreadId(threadId) != null || store.helperByThreadId(threadId) != null) {
      return false;
    }
    const read = await readThread(threadId, cache);
    if (read.state === "transient") {
      deps.log?.warn?.(
        `orchestrator: rebind candidate read ${threadId}: ${describeError(read.error)}`,
      );
      return "transient";
    }
    if (read.state !== "ok") return false;
    if (
      !coordinatorAllowed(
        { threadId, parentThreadId: read.dto.parentThreadId ?? null },
        rpcRoleProbes(store),
      )
    ) {
      return false;
    }
    return isVisibleRootDto(read.dto, {
      allowOwnRootOrchestrator: true,
      allowHandoffSuccessor: store.handoffInherited(threadId),
    });
  };

  /** One log line per broken chain, not one a minute. */
  const loggedBrokenChains = new Set<string>();

  /** §60.5 п.1: follow `takeover:` from the old thread to whoever holds its
   * work now. A transient read is «unknown», never a broken chain. */
  const resolveTakeoverChain = async (
    threadId: string,
    cache: ThreadReadCache,
  ): Promise<TakeoverChain> => {
    const seen = new Set([threadId]);
    const broken = (why: string): TakeoverChain => {
      const signature = [...seen, why].join(">");
      if (!loggedBrokenChains.has(signature)) {
        loggedBrokenChains.add(signature);
        deps.log?.warn?.(`orchestrator: takeover chain of ${threadId} is broken: ${why}`);
      }
      return { kind: "broken" };
    };
    let current = threadId;
    for (;;) {
      const mark = parseHolderMark(store.metaGet(`takeover:${current}`));
      if (!mark) return current === threadId ? { kind: "none" } : broken(`${current} has no mark`);
      const next = mark.toThreadId;
      if (seen.has(next)) return broken(`${next} repeats`);
      if (seen.size > TAKEOVER_CHAIN_MAX) return broken(`longer than ${TAKEOVER_CHAIN_MAX}`);
      seen.add(next);
      const live = await liveOrchestrator(next, cache);
      if (live === "transient") return { kind: "transient" };
      // §59.3 п.4: an unconfirmed failover successor holds nothing yet.
      if (live) {
        return store.pendingFailoverSource(next) != null
          ? { kind: "transient" }
          : { kind: "live", id: next };
      }
      const withdrawn =
        store.isRoleDetached(next) || (await readThread(next, cache)).state === "gone";
      if (!withdrawn) return broken(`${next} is not an orchestrator`);
      current = next;
    }
  };

  /** §60.6 п.1: did the orphan ever coordinate? If not, its helpers do not go
   * to the project's only orchestrator, who never asked for them. */
  const wasCoordinator = (threadId: string): boolean =>
    store.metaGet(`role_before_none:${threadId}`) === "orchestrator" ||
    store.hasCoordinatorRows(threadId);

  /** §47.5 / §60.3 шаг 9, inside the caller's transaction: move the work,
   * note the helpers whose child threads need a new parent, and record who
   * got it (§60.5 п.4). */
  const moveWork = (
    from: string,
    to: string,
    via: RebindVia,
    excludeTaskKeys: string[],
    home: string | null,
  ) => {
    const part = store.rebindCoordinatorDetailed(from, to, {
      allProjects: true,
      worktrees: false,
      excludeTaskKeys,
    });
    for (const h of part.movedHelpers) {
      if (!h.thread_id || h.caller_thread_id !== from) continue;
      const metaKey = `rebind_helper_pending:${h.id}`;
      let fromThreadId = from;
      const existingRaw = store.metaGet(metaKey);
      if (existingRaw) {
        try {
          const existing = JSON.parse(existingRaw) as Partial<PendingHelperRebindMark>;
          if (typeof existing.fromThreadId === "string" && existing.toThreadId === from) {
            fromThreadId = existing.fromThreadId;
          }
        } catch {}
      }
      const mark: PendingHelperRebindMark = {
        helperId: h.id,
        threadId: h.thread_id,
        fromThreadId,
        toThreadId: to,
        projectId: store.helper(h.id)?.project_id || home,
      };
      store.metaSet(metaKey, JSON.stringify(mark));
    }
    const rebound = {
      delegations: part.delegations,
      releases: part.releases,
      helpers: part.helpers,
      tasks: part.tasks,
    };
    if (totalWork(rebound) > 0) {
      store.metaSet(`rebound_to:${from}`, JSON.stringify({ toThreadId: to, via, at: now() }));
    }
    return { rebound, taskKeys: part.taskKeys };
  };

  /** §47.4 п.2 б (решение В2): the single home candidate qualifies only when
   * it got the role no earlier than a day before the old one lost it, or it
   * already works in one of the orphan's work projects. SQLite only. */
  const candidateProven = (
    orphanThreadId: string,
    candidateId: string,
    waiting: OrphanWorkRow[],
  ): boolean => {
    const decidedAt = store.threadRole(candidateId)?.decided_at ?? 0;
    const removedRaw = store.metaGet(`role_removed:${orphanThreadId}`);
    const removedAt = removedRaw === undefined ? Number.NaN : Number(removedRaw);
    if (Number.isFinite(removedAt) && decidedAt >= removedAt - ORPHAN_ROLE_WINDOW_MS) {
      return true;
    }
    const work = new Set<string>();
    for (const r of waiting) if (r.projectId) work.add(r.projectId);
    if (!work.size) return false;
    const freshAfter = now() - ORPHAN_FRESH_MS;
    if (
      store
        .orphanWorkRows(candidateId)
        .some(
          (r) =>
            r.projectId &&
            work.has(r.projectId) &&
            (r.live || r.freshAt >= freshAfter),
        )
    ) {
      return true;
    }
    return store.hasRecentDelegationInProjects(
      candidateId,
      [...work],
      freshAfter,
    );
  };

  /** §47.4: the target — the holder of the last takeover (§60.5 п.3), the
   * `bb handoff` pair, then «home project unknown», then the home-project
   * rule with the owner's condition. */
  const chooseTarget = async (
    orphanThreadId: string,
    home: string | null,
    readState: ThreadRead["state"],
    waiting: OrphanWorkRow[],
    cache: ThreadReadCache,
  ): Promise<TargetChoice> => {
    const chain = await resolveTakeoverChain(orphanThreadId, cache);
    if (chain.kind === "live") {
      return { kind: "target", id: chain.id, via: "takeover-marker", candidates: 1 };
    }
    if (chain.kind === "transient") return { kind: "none", outcome: "deferred", candidates: 0 };
    const successors: string[] = [];
    let pairTransient = false;
    for (const entry of store.metaListByPrefix("handoff_role:")) {
      const successor = entry.key.slice("handoff_role:".length);
      if (!successor || successor === orphanThreadId) continue;
      let mark: { source?: unknown; via?: unknown };
      try {
        mark = JSON.parse(entry.value) as typeof mark;
      } catch {
        continue;
      }
      if (mark?.source !== orphanThreadId || mark.via === "unresolved") continue;
      if (store.pendingFailoverSource(successor) != null) continue; // §59.3 п.4
      const live = await liveOrchestrator(successor, cache);
      if (live === "transient") pairTransient = true;
      else if (live) successors.push(successor);
    }
    // §47.4 п.2 (а): two live successors — ambiguous; a transient read of
    // any successor — deferred (never «the other one is the only one»).
    if (successors.length > 1) {
      return { kind: "none", outcome: "ambiguous", candidates: successors.length };
    }
    if (pairTransient) {
      return { kind: "none", outcome: "deferred", candidates: successors.length };
    }
    if (successors.length === 1) {
      return { kind: "target", id: successors[0]!, via: "handoff-pair", candidates: 1 };
    }
    if (!home) {
      return {
        kind: "none",
        outcome: readState === "transient" ? "deferred" : "no-coordinator",
        reason: "home-unknown",
        candidates: 0,
      };
    }
    // §60.6 п.3: in place of the home-project rule.
    if (!wasCoordinator(orphanThreadId)) {
      return { kind: "none", outcome: "needs-owner", reason: "not-coordinator", candidates: 0 };
    }
    const { candidates, deferred } = await projectCoordinatorCandidates(
      home,
      cachedGetter(cache),
      new Set([orphanThreadId]),
    );
    if (deferred) return { kind: "none", outcome: "deferred", candidates: candidates.length };
    if (candidates.length === 0) return { kind: "none", outcome: "no-coordinator", candidates: 0 };
    if (candidates.length > 1) {
      return { kind: "none", outcome: "ambiguous", candidates: candidates.length };
    }
    const only = candidates[0]!.id;
    if (candidateProven(orphanThreadId, only, waiting)) {
      return { kind: "target", id: only, via: "home-single", candidates: 1 };
    }
    return {
      kind: "none",
      outcome: "needs-owner",
      reason: "candidate-unproven",
      candidates: 1,
    };
  };

  /** §47.6 п.1: write (or refresh) the orphan mark; `since` never moves. */
  const writeOrphanMark = (
    orphanThreadId: string,
    fields: {
      outcome: OrphanMark["outcome"];
      reason?: RebindReason;
      candidates: number;
      waiting: OrphanWorkRow[];
      title?: string | null;
      deleted?: boolean;
      archived: boolean | null;
    },
  ): void => {
    const key = `orphan_since:${orphanThreadId}`;
    const prev = parseOrphanMark(store.metaGet(key));
    const mark: OrphanMark = {
      since: prev?.since ?? now(),
      outcome: fields.outcome,
      ...(fields.reason ? { reason: fields.reason } : {}),
      candidates: fields.candidates,
      ...countWork(fields.waiting),
      title: fields.title === undefined ? (prev?.title ?? null) : fields.title,
      deleted: fields.deleted === undefined ? (prev?.deleted ?? false) : fields.deleted,
      archived: fields.archived,
    };
    store.metaSet(key, JSON.stringify(mark));
  };

  const readTrackerStatuses = async (
    keys: string[],
  ): Promise<Map<string, "closed" | "open" | "unknown">> => {
    if (!keys.length) return new Map();
    if (!deps.trackerTaskStatuses) return new Map(keys.map((k) => [k, "open" as const]));
    try {
      return await deps.trackerTaskStatuses(keys);
    } catch (e) {
      deps.log?.warn?.(`orchestrator: rebind tracker read: ${describeError(e)}`);
      return new Map(keys.map((k) => [k, "unknown" as const]));
    }
  };

  /** §47.2 п.3: one orphan — tails, the thread, the target, the transfer
   * (or the orphan mark) and the event. */
  const runOrphanOnce = async (
    input: { orphanThreadId: string; trigger: RebindTrigger; threadId: string | null },
    cache: ThreadReadCache,
  ): Promise<RebindOutcome> => {
    const orphan = input.orphanThreadId;
    const { trigger } = input;
    const base = {
      toThreadId: null,
      fromThreadIds: [orphan],
      rebound: { ...ZERO_REBOUND },
      skippedNoProject: 0,
    };
    let home: string | null = null;
    // §47.6 п.1: what a `deferred` mark needs if the pass fails midway.
    let markWaiting: OrphanWorkRow[] | null = null;
    let markView: { title?: string | null; deleted?: boolean; archived: boolean | null } = {
      archived: null,
    };
    let transferred = false;
    const writeDeferredMark = (candidates: number): void => {
      try {
        if (transferred || !store.isRoleDetached(orphan)) return;
        writeOrphanMark(orphan, {
          outcome: "deferred",
          candidates,
          waiting: markWaiting ?? store.orphanWorkRows(orphan),
          ...markView,
        });
      } catch (e) {
        deps.log?.warn?.(`orchestrator: orphan mark: ${describeError(e)}`);
      }
    };
    try {
      if (!store.isRoleDetached(orphan)) {
        return { ...base, fromThreadIds: [], outcome: "nothing" };
      }
      const rows = store.orphanWorkRows(orphan);
      // Step 1 (§47.3): closed-task tails — a key only when no row of it is
      // live or holds an undelivered result; such keys are never read.
      const { tails, unknown, waiting, movable, excluded } = splitOrphanWork(
        rows,
        await readTrackerStatuses(quietTaskKeys(rows)),
      );
      const counters = { skippedClosed: tails.size, trackerUnknown: unknown.size };
      markWaiting = waiting;
      if (!waiting.length) {
        // §47.3 п.4: only tails (or nothing at all) — no event, no line.
        clearOrphanMarks(orphan);
        lastOrphanSignature.delete(orphan);
        return { ...base, outcome: "nothing", ...counters };
      }
      // Step 2: the orphan's thread — home project, archive flag, title.
      const read = await readThread(orphan, cache);
      const dtoPid = read.state === "ok" ? read.dto.projectId?.trim() || null : null;
      home = dtoPid ?? (store.threadFacts(orphan)?.projectId?.trim() || null);
      const view =
        read.state === "ok"
          ? {
              title: read.dto.title?.trim() || null,
              deleted: false,
              archived: read.dto.archivedAt != null,
            }
          : read.state === "gone" && read.confirmedDeleted
            ? { title: read.dto?.title?.trim() || null, deleted: true, archived: false }
            : { archived: null };
      markView = view;
      if (!movable.length) {
        // §47.3 п.3: only quiet keys with an unknown tracker status — they
        // wait for the next pass; the mark is written, no event, no push.
        writeOrphanMark(orphan, {
          outcome: "deferred",
          reason: "tracker-unknown",
          candidates: 0,
          waiting,
          ...view,
        });
        return {
          ...base,
          outcome: "deferred",
          reason: "tracker-unknown",
          projectId: home,
          candidates: 0,
          ...counters,
        };
      }
      // Step 3 (§47.4): the target.
      const choice = await chooseTarget(orphan, home, read.state, waiting, cache);
      if (choice.kind === "none") {
        writeOrphanMark(orphan, {
          outcome: choice.outcome,
          reason: choice.reason,
          candidates: choice.candidates,
          waiting,
          ...view,
        });
        emitOrphanEvent(orphan, home, trigger, choice.outcome, {
          candidates: choice.candidates,
          reason: choice.reason,
          ...counters,
        });
        return {
          ...base,
          outcome: choice.outcome,
          ...(choice.reason ? { reason: choice.reason } : {}),
          candidates: choice.candidates,
          projectId: home,
          ...counters,
        };
      }
      const target = choice.id;
      // §47.5: one transaction — re-check, count, move everything but the
      // excluded keys in every project.
      const tx = store.inTransaction(() => {
        if (
          !store.isRoleDetached(orphan) ||
          store.threadRole(target)?.role !== "orchestrator" ||
          store.byThreadId(target) != null ||
          store.helperByThreadId(target) != null
        ) {
          return { deferred: true as const };
        }
        const excludedSet = new Set(excluded);
        const noProject = store
          .orphanWorkRows(orphan)
          .filter((r) => (!r.taskKey || !excludedSet.has(r.taskKey)) && !r.projectId).length;
        return {
          deferred: false as const,
          ...moveWork(orphan, target, choice.via, excluded, home),
          noProject,
        };
      });
      if (tx.deferred) {
        writeDeferredMark(1);
        emitOrphanEvent(orphan, home, trigger, "deferred", {
          candidates: 1,
          ...counters,
        });
        return { ...base, outcome: "deferred", candidates: 1, projectId: home, ...counters };
      }
      transferred = true;
      // §47.5 п.4: helper child threads, one summary line, event, marks.
      await reparentPendingHelpers(listPendingHelperRebinds({ toThreadId: target }));
      const totalMoved = totalWork(tx.rebound);
      if (totalMoved > 0 && !store.isRoleDetached(target)) {
        const fromLabel =
          (read.state === "ok" || read.state === "gone" ? read.dto?.title?.trim() : "") ||
          t()("rebind.fromFallback");
        const keysLabel = [...tx.taskKeys].sort().slice(0, 10).join(", ") || "—";
        let summary = t()("rebind.summary", {
          from: fromLabel,
          delegations: tx.rebound.delegations,
          releases: tx.rebound.releases,
          helpers: tx.rebound.helpers,
          tasks: tx.rebound.tasks,
          keys: keysLabel,
        }).slice(0, 400);
        if (tx.noProject > 0) {
          summary += `\n${t()("rebind.summaryNoProject", { n: tx.noProject })}`;
        }
        try {
          await threads.send({
            threadId: target,
            mode: "queue-if-active",
            input: [{ type: "text", text: `[orchestrator] ${summary}`, mentions: [] }],
          });
        } catch (e) {
          deps.log?.warn?.(
            `orchestrator: rebind summary send to ${target}: ${describeError(e)}`,
          );
        }
      }
      emitOrphanEvent(orphan, home, trigger, "rebound", {
        toThreadId: target,
        rebound: tx.rebound,
        candidates: choice.candidates,
        via: choice.via,
        ...counters,
      });
      clearOrphanMarks(orphan);
      return {
        ...base,
        outcome: "rebound",
        toThreadId: target,
        rebound: tx.rebound,
        via: choice.via,
        candidates: choice.candidates,
        projectId: home,
        ...counters,
      };
    } catch (e) {
      deps.log?.warn?.(`orchestrator: rebindOrphan: ${describeError(e)}`);
      writeDeferredMark(0);
      emitOrphanEvent(orphan, home, trigger, "deferred", {
        candidates: 0,
        skippedClosed: 0,
        trackerUnknown: 0,
      });
      return { ...base, outcome: "deferred", projectId: home };
    }
  };

  /** §47.2 п.4: one lock per orphan — a call during the orphan's running
   * pass queues exactly one repeat after it. */
  const rebindOrphan = (
    input: { orphanThreadId: string; trigger: RebindTrigger; threadId: string | null },
    cache?: ThreadReadCache,
  ): Promise<RebindOutcome> => {
    const key = input.orphanThreadId;
    const existing = orphanInFlight.get(key);
    if (existing) {
      orphanPendingAgain.set(key, { trigger: input.trigger, threadId: input.threadId });
      return existing;
    }
    const run = (async (): Promise<RebindOutcome> => {
      try {
        let outcome = await runOrphanOnce(input, cache ?? new Map());
        while (orphanPendingAgain.has(key)) {
          const next = orphanPendingAgain.get(key)!;
          orphanPendingAgain.delete(key);
          const follow = await runOrphanOnce(
            { orphanThreadId: key, trigger: next.trigger, threadId: next.threadId },
            new Map(),
          );
          if (outcome.outcome !== "rebound" || follow.outcome === "rebound") {
            outcome = follow;
          }
        }
        return outcome;
      } finally {
        orphanInFlight.delete(key);
      }
    })();
    orphanInFlight.set(key, run);
    return run;
  };

  /** §60.4: a refusal with its own code; the text comes from the catalog. */
  const refuse = (reason: string, params?: Record<string, string | number>): OrchestratorError =>
    new OrchestratorError(
      `takeover-${reason}`,
      t()(`takeover.refuse.${reason}`, params),
      TAKEOVER_RETRYABLE.has(reason) ? t()("takeover.retryHint") : undefined,
    );

  /** §60.3 «Слово владельца»: when the owner last named `oldThreadId` to the
   * successor, or null. Reads the successor's journal, newest first. */
  const findOwnerWord = async (
    seams: TakeoverDeps,
    callerThreadId: string,
    oldThreadId: string,
  ): Promise<number | null> => {
    const since = now() - OWNER_WORD_TTL_MS;
    const roleAt = store.threadRole(oldThreadId)?.decided_at ?? 0;
    let beforeSeq: string | undefined;
    for (let page = 0; page < OWNER_WORD_MAX_PAGES; page++) {
      let events: KeepAliveJournalEvent[];
      try {
        events = await seams.turnRequests({
          threadId: callerThreadId,
          limit: String(OWNER_WORD_PAGE),
          ...(beforeSeq ? { beforeSeq } : {}),
        });
      } catch (e) {
        deps.log?.warn?.(`orchestrator: takeover journal ${callerThreadId}: ${describeError(e)}`);
        throw refuse("read-failed");
      }
      for (const ev of events) {
        if (ev.createdAt < since) return null;
        if (
          ev.createdAt > roleAt &&
          isOwnerTurnRequest(ev, { requireInitiator: true }) &&
          turnRequestNamesThread(ev, oldThreadId)
        ) {
          return ev.createdAt;
        }
      }
      if (events.length < OWNER_WORD_PAGE) return null;
      beforeSeq = String(Math.min(...events.map((ev) => ev.seq)));
    }
    return null;
  };

  /** §47.2 п.4 / §60.3 шаг 6: the orphan's lock for a takeover. A running pass
   * is waited for; `rebindOrphan` called meanwhile runs once afterwards. */
  const lockOrphan = async (threadId: string): Promise<() => void> => {
    for (let running; (running = orphanInFlight.get(threadId)); ) await running.catch(() => {});
    let finish!: (outcome: RebindOutcome | Promise<RebindOutcome>) => void;
    orphanInFlight.set(threadId, new Promise((resolve) => (finish = resolve)));
    return () => {
      orphanInFlight.delete(threadId);
      const again = orphanPendingAgain.get(threadId);
      orphanPendingAgain.delete(threadId);
      finish(
        again
          ? rebindOrphan({ orphanThreadId: threadId, ...again })
          : {
              outcome: "nothing",
              toThreadId: null,
              fromThreadIds: [],
              rebound: { ...ZERO_REBOUND },
              skippedNoProject: 0,
            },
      );
    };
  };

  const takeOver = async (
    input: TakeoverInput,
    facts: {
      projectId: string | null;
      retryCancelled: boolean;
      stoppedOld: boolean;
      queuedDeleted: number;
    },
  ): Promise<TakeoverResult> => {
    const seams = deps.takeover;
    if (!seams) throw new Error("takeover is not configured");
    const { hold } = seams;
    const old = input.oldThreadId;
    const stopOld = input.stopOld === true;
    const cache: ThreadReadCache = new Map();
    const threadLabel = (read: ThreadRead, id: string): string =>
      (read.state === "transient" ? null : read.dto?.title?.trim()) || id;

    // Step 1: the successor, SQLite only.
    const caller = input.callerThreadId;
    if (!caller) throw refuse("no-caller");
    facts.projectId = store.threadFacts(caller)?.projectId?.trim() || null;
    if (caller === old) throw refuse("self");
    const assertCallerRole = (): void => {
      if (store.byThreadId(caller) != null) throw refuse("caller-executor");
      if (store.helperByThreadId(caller) != null) throw refuse("caller-helper");
      if (
        store.threadRole(caller)?.role !== "orchestrator" ||
        store.pendingFailoverSource(caller) != null // §59.3 п.4: not a coordinator yet
      ) {
        throw refuse("caller-not-orchestrator");
      }
    };
    assertCallerRole();

    // Step 2: the successor's thread.
    const callerRead = await readThread(caller, cache);
    if (callerRead.state === "transient") throw refuse("read-failed");
    facts.projectId = callerRead.dto?.projectId?.trim() || facts.projectId;
    if (callerRead.state === "gone" || callerRead.dto.archivedAt != null) {
      throw refuse("caller-inactive");
    }
    if (callerRead.dto.visibility === "hidden") throw refuse("caller-hidden");
    const callerIsRoot = await liveOrchestrator(caller, cache);
    if (callerIsRoot !== true) throw refuse("caller-not-root");

    // Step 3: the old thread, SQLite only (and the holder of its last takeover).
    const assertOldKind = (): void => {
      if (store.byThreadId(old) != null) throw refuse("old-executor");
      if (store.helperByThreadId(old) != null) throw refuse("old-helper");
    };
    assertOldKind();
    const markKey = `takeover:${old}`;
    const seenMark = store.metaGet(markKey);
    const chain = await resolveTakeoverChain(old, cache);
    if (chain.kind === "transient") throw refuse("read-failed");
    const alreadyTaken = async (holder: string): Promise<OrchestratorError> =>
      refuse("already-taken", { holder: threadLabel(await readThread(holder, cache), holder) });
    if (chain.kind === "live" && chain.id !== caller) throw await alreadyTaken(chain.id);
    const repeat = chain.kind === "live";

    let deleted = false;
    let oldDto: ThreadDto | undefined;
    const isDetached = (): boolean => store.isRoleDetached(old);
    const oldTitle = (): string =>
      oldDto?.title?.trim() ||
      t()(deleted ? "orphan.deletedThread" : "orphan.untitledThread");
    const result = (fields: Partial<TakeoverResult> = {}): TakeoverResult => ({
      outcome: "taken",
      dryRun: input.dryRun === true,
      repeat,
      fromThreadId: old,
      fromTitle: oldTitle(),
      toThreadId: caller,
      roleRemoved: false,
      rebound: { ...ZERO_REBOUND },
      projects: [],
      skippedClosed: 0,
      trackerUnknown: 0,
      retryCancelled: facts.retryCancelled,
      stoppedOld: facts.stoppedOld,
      queuedDeleted: facts.queuedDeleted,
      copies: [],
      waits: [],
      handedTo: null,
      ...fields,
    });
    /** §60.2 п.6: success without a single write. */
    const nothing = async (skippedClosed = 0): Promise<TakeoverResult> => {
      const marks = [parseHolderMark(store.metaGet(`rebound_to:${old}`))];
      try {
        const failover = JSON.parse(store.metaGet(`coord_failover:${old}`) ?? "null") as {
          state?: string; targetThreadId?: string; at?: number;
        } | null;
        if (failover?.state === "done" && failover.targetThreadId) {
          marks.push({ toThreadId: failover.targetThreadId, at: failover.at ?? 0, via: "failover" });
        }
      } catch {}
      const last = marks.filter((m) => m !== null).sort((a, b) => b.at - a.at)[0];
      return result({
        outcome: "nothing",
        skippedClosed,
        handedTo: last
          ? {
              threadId: last.toThreadId,
              title: threadLabel(await readThread(last.toThreadId, cache), last.toThreadId),
              via: last.via,
            }
          : null,
      });
    };

    if (!store.orphanWorkRows(old).length) {
      if (isDetached()) {
        const read = await readThread(old, cache);
        oldDto = read.state === "transient" ? undefined : read.dto;
        deleted = read.state === "gone" && read.confirmedDeleted;
        return nothing();
      }
      if (store.threadRole(old)?.role !== "orchestrator") throw refuse("not-coordinator");
    }

    // Step 4: the old thread and the owner's word.
    const oldRead = await readThread(old, cache);
    if (
      oldRead.state === "transient" ||
      (oldRead.state === "gone" && !oldRead.confirmedDeleted)
    ) {
      throw refuse("read-failed");
    }
    deleted = oldRead.state === "gone" && oldRead.confirmedDeleted;
    oldDto = oldRead.dto;
    const home =
      oldDto?.projectId?.trim() || store.threadFacts(old)?.projectId?.trim() || null;
    let wordAt: number | null = null;
    if (!deleted && !isDetached()) {
      if (
        store.threadRole(old)?.role !== "orchestrator" &&
        !store.orphanWorkRows(old).some((r) => r.kind !== "helper")
      ) {
        throw refuse("not-coordinator");
      }
      wordAt = await findOwnerWord(seams, caller, old);
      if (wordAt === null) throw refuse("owner-word-missing");
    }

    // Step 5: may the work be taken right now?
    const isWorking = (): boolean => !deleted && !isDetached();
    const assertFailoverAllows = (): void => {
      if (store.isFailoverHandingOff(old) || store.pendingFailoverSource(old) != null) {
        throw refuse("failover-handing-off");
      }
      if (!stopOld && failoverDetected()) throw refuse("failover-detected");
    };
    const failoverDetected = (): boolean => {
      try {
        const raw = store.metaGet(`coord_failover:${old}`);
        return raw !== undefined && (JSON.parse(raw) as { state?: string }).state === "detected";
      } catch {
        return false;
      }
    };
    /** Fresh facts of a working old thread; a gone one turns into `deleted`. */
    const readOldWork = async (withRetries: boolean) => {
      try {
        // The turn last: a queued message or a retry that fires meanwhile
        // shows up as one.
        const [queue, retries] = await Promise.all([
          seams.queuedMessages.list({ threadId: old }),
          withRetries ? seams.providerRetry.pending(old) : [],
        ]);
        const dto = await threads.get({ threadId: old });
        if (dto?.deletedAt != null) {
          deleted = true;
          return { busy: false, queue: [], retries: [] };
        }
        oldDto = dto;
        const running = dto.archivedAt == null && RUNNING_THREAD_STATUSES.has(dto.status);
        return { busy: running || queue.length > 0, queue, retries };
      } catch (e) {
        if (isThreadDeletedError(e)) {
          deleted = true;
          return { busy: false, queue: [], retries: [] };
        }
        deps.log?.warn?.(`orchestrator: takeover read ${old}: ${describeError(e)}`);
        throw refuse("read-failed");
      }
    };
    assertFailoverAllows();
    if (isWorking() && (await readOldWork(false)).busy && !stopOld) throw refuse("old-running");
    const statuses = await readTrackerStatuses(quietTaskKeys(store.orphanWorkRows(old)));
    /** The work as the base has it at this moment. */
    const plan = () => {
      const split = splitOrphanWork(store.orphanWorkRows(old), statuses);
      const byProject = new Map<string | null, OrphanWorkRow[]>();
      for (const row of split.movable) {
        byProject.set(row.projectId, [...(byProject.get(row.projectId) ?? []), row]);
      }
      const projects = [...byProject].map(([projectId, rows]) => {
        const { counts, taskKeys } = countWork(rows);
        return { projectId, counts, taskKeys };
      }).sort((a, b) => (a.projectId ?? "\uffff").localeCompare(b.projectId ?? "\uffff"));
      return {
        ...split,
        fields: {
          projects,
          rebound: countWork(split.movable).counts,
          skippedClosed: split.tails.size,
          trackerUnknown: split.unknown.size,
          roleRemoved: !isDetached(),
        },
      };
    };
    const ahead = plan();
    if (isDetached() && !ahead.waiting.length) return nothing(ahead.tails.size);
    if (input.dryRun) return result(ahead.fields);

    /** §60.3 шаг 7 with the flag, §16.1 п.2: retry (already cancelled) → queue
     * → stop, then confirm all three every 3 s for at most 30 s. */
    const stopOldThread = async (): Promise<void> => {
      const dropQueue = async (rows: unknown[]): Promise<void> => {
        for (const row of rows) {
          const id = (row as { id?: unknown } | null)?.id;
          if (typeof id !== "string" || !id) continue;
          try {
            await seams.queuedMessages.delete({ threadId: old, queuedMessageId: id });
            facts.queuedDeleted++;
          } catch (e) {
            deps.log?.warn?.(`orchestrator: takeover queue of ${old}: ${describeError(e)}`);
          }
        }
      };
      await dropQueue((await readOldWork(false)).queue);
      if (deleted) return;
      if (oldDto?.archivedAt == null) {
        try {
          await seams.stop({ threadId: old });
          facts.stoppedOld = true;
        } catch (e) {
          deps.log?.warn?.(`orchestrator: takeover stop ${old}: ${describeError(e)}`);
        }
      }
      const deadline = now() + TAKEOVER_WAIT_MS;
      const polls = TAKEOVER_WAIT_MS / TAKEOVER_STOP_POLL_MS;
      for (let poll = 0; ; poll++) {
        const seen = await readOldWork(true).catch(() => null);
        if (deleted || (seen && !seen.busy && !seen.retries.length)) return;
        if (seen?.queue.length) await dropQueue(seen.queue);
        if (poll >= polls || now() >= deadline) throw refuse("stop-failed");
        await (seams.sleep ?? unrefTimeout)(TAKEOVER_STOP_POLL_MS);
      }
    };

    /** Also after any wait: the role may have come back meanwhile. */
    const assertOwnerWord = (): void => {
      if (isWorking() && (wordAt === null || wordAt <= (store.threadRole(old)?.decided_at ?? 0))) {
        throw refuse("owner-word-missing");
      }
    };

    // Step 6: the lock and the holds; `finally` drops them on any outcome.
    const unlock = await lockOrphan(old);
    let failoverHeld = false;
    let deliveriesHeld = false;
    let done: TakeoverResult | null;
    let moved: string[] = [];
    let previousRole: string | null = null;
    try {
      failoverHeld = seams.holdFailover(old);
      if (!failoverHeld) throw refuse("failover-busy");
      deliveriesHeld = hold.holdDeliveries(old);
      if (hold.inFlight(old) > 0) {
        await Promise.race([hold.settled(old), (seams.sleep ?? unrefTimeout)(TAKEOVER_WAIT_MS)]);
        if (hold.inFlight(old) > 0) throw refuse("send-inflight");
      }

      assertOwnerWord();

      // Step 7: the automatic retry always, the turn and the queue by the flag.
      if (isWorking()) {
        const retries = {
          pending: seams.providerRetry.pending,
          cancel: async (id: string) => {
            await seams.providerRetry.cancel(id);
            facts.retryCancelled = true;
          },
        };
        const stopNeeded = stopOld && (await readOldWork(false)).busy;
        const cancelled = deleted || (await cancelProviderRetries(retries, old));
        if (cancelled !== true) {
          deps.log?.warn?.(`orchestrator: takeover ${old}: ${cancelled}`);
          throw refuse("retry-cancel-failed");
        }
        if (stopNeeded && !deleted) await stopOldThread();
      }

      // Step 8: the last look; from here to the transaction nothing awaits.
      if (isWorking()) {
        const last = await readOldWork(true);
        if (last.busy || last.retries.length > 0) {
          throw refuse(stopOld ? "stop-failed" : "old-running");
        }
      }

      // Step 9: everything is written at once or not at all.
      done = store.inTransaction(() => {
        const holder = parseHolderMark(store.metaGet(markKey))?.toThreadId;
        if (store.metaGet(markKey) !== seenMark && holder && holder !== caller) {
          throw new TakenMeanwhile(holder);
        }
        assertCallerRole();
        assertOldKind();
        assertFailoverAllows();
        const detached = isDetached();
        assertOwnerWord();
        const { waiting, excluded, fields } = plan();
        if (detached && !waiting.length) return null;
        const installedAt = Number(store.metaGet(META_INSTALLED_AT) ?? 0) || 0;
        const waits = [...store.coordinatorWaitKeys(old, installedAt)].map((taskKey) => ({
          taskKey,
          reason: store.coordinatorWait(taskKey, installedAt)?.reason ?? "",
        }));
        previousRole = store.threadRole(old)?.role ?? null;
        if (!detached) {
          store.setRoleManual(old, "none", "takeover", "delegate");
          store.metaSet(`role_removed:${old}`, String(now()));
        }
        const { rebound, taskKeys } = moveWork(old, caller, "takeover", excluded, home);
        moved = taskKeys;
        if (!repeat) {
          store.metaSet(
            markKey,
            JSON.stringify({ toThreadId: caller, at: now(), stoppedOld: facts.stoppedOld }),
          );
        }
        if (failoverDetected()) store.metaDelete(`coord_failover:${old}`);
        clearOrphanMarks(old);
        store.metaDelete(`archived_work:${old}`);
        if (!detached || totalWork(rebound) > 0) {
          emitOrphanEvent(old, home, "takeover", "rebound", {
            toThreadId: caller,
            rebound,
            candidates: 1,
            via: "takeover",
            skippedClosed: fields.skippedClosed,
            trackerUnknown: fields.trackerUnknown,
            takeover: {
              actorThreadId: caller,
              stoppedOld: facts.stoppedOld,
              retryCancelled: facts.retryCancelled,
              queuedDeleted: facts.queuedDeleted,
            },
          });
        }
        return result({ ...fields, rebound, waits });
      });

      // Step 10, the part that must come before the holds are dropped.
      if (done?.roleRemoved) {
        try {
          afterRoleWrite({
            threadId: old, previous: previousRole, role: "none", actor: "takeover", rebind: false,
          });
        } catch (e) {
          deps.log?.warn?.(`orchestrator: takeover ${old} role tail: ${describeError(e)}`);
        }
      }
    } catch (e) {
      if (e instanceof TakenMeanwhile) throw await alreadyTaken(e.holder);
      throw e;
    } finally {
      if (deliveriesHeld) hold.releaseDeliveries(old);
      if (failoverHeld) seams.releaseFailoverHold(old);
      unlock();
    }
    if (!done) return nothing(plan().tails.size);

    // Step 10: nothing below can undo the transfer.
    const attempt = async (what: string, step: () => Promise<unknown>): Promise<void> => {
      try {
        await step();
      } catch (e) {
        if (isPluginDisposedError(e)) return;
        deps.log?.warn?.(`orchestrator: takeover ${old} ${what}: ${describeError(e)}`);
      }
    };
    if (done.roleRemoved && !deleted && oldDto?.archivedAt == null) {
      await attempt("metadata", () => seams.removeRoleMetadata(old));
    }
    await attempt("helpers", () =>
      reparentPendingHelpers(listPendingHelperRebinds({ toThreadId: caller })));
    const total = totalWork(done.rebound);
    if (done.roleRemoved || total > 0) {
      await attempt("push", () =>
        runChecked(bbCli, [
          "push-notifications", "send",
          "--title", t()("takeover.pushTitle"),
          "--body", t()("takeover.push", {
            to: threadLabel(callerRead, caller),
            from: done.fromTitle,
            rows: total,
            keys: [...moved].sort().slice(0, 10).join(", ") || "—",
            stopped: done.stoppedOld ? t()("takeover.pushStopped") : "",
            toThreadId: caller,
          }),
          "--thread", caller,
        ], { timeoutMs: 10_000 }));
    }
    await attempt("copies", async () => {
      done.copies = await seams.copies(old);
    });
    return done;
  };

  /** §60.3 (PLUG-565): the caller takes over all unfinished work of another
   * coordinator, in every project, and that one loses the role. A refusal
   * leaves the base as it was; its event says what step 7 has already done. */
  const runTakeover = async (input: TakeoverInput): Promise<TakeoverResult> => {
    const facts = {
      projectId: null as string | null, retryCancelled: false, stoppedOld: false, queuedDeleted: 0,
    };
    try {
      return await takeOver(input, facts);
    } catch (e) {
      if (!(e instanceof OrchestratorError) || !e.code.startsWith("takeover-")) throw e;
      const { projectId, ...done } = facts;
      if (!input.dryRun) {
        store.recordTaskEvent(
          "coordinator.takeover_refused",
          {
            projectId,
            project: projectId,
            fromThreadId: input.oldThreadId,
            actorThreadId: input.callerThreadId ?? null,
            code: e.code,
            ...done,
          },
          now(),
        );
      }
      const notes = [
        ...(done.stoppedOld ? [t()("takeover.stopAskedNote")] : []),
        ...(done.queuedDeleted ? [t()("takeover.queuedDeletedNote", { n: done.queuedDeleted })] : []),
        ...(done.retryCancelled ? [t()("takeover.retryCancelledNote")] : []),
      ];
      throw notes.length
        ? new OrchestratorError(e.code, [e.message, ...notes].join(" "), e.hint, done)
        : e;
    }
  };

  /** §47.6 п.5 (решение В1): one push per set (orphan + sorted task keys)
   * after 10 minutes, only for fresh work of a non-archived thread. */
  const pushOrphanWork = async (): Promise<void> => {
    const marks = store.metaListByPrefix("orphan_since:");
    if (!marks.length) return;
    let target: string | undefined | null = null;
    for (const entry of marks) {
      const orphan = entry.key.slice("orphan_since:".length);
      const mark = parseOrphanMark(entry.value);
      if (!mark) continue;
      const at = now();
      if (at - mark.since < ORPHAN_WAIT_MS) continue;
      if (mark.reason === "tracker-unknown") continue;
      if (mark.archived !== false) continue;
      if (at - orphanFreshAt(store, orphan, mark) > ORPHAN_FRESH_MS) continue;
      const setKey = `${orphan}:${mark.taskKeys.join(",")}`;
      const pushedRaw = store.metaGet(`orphan_pushed:${orphan}`);
      if (pushedRaw) {
        try {
          if ((JSON.parse(pushedRaw) as { setKey?: string }).setKey === setKey) continue;
        } catch {}
      }
      const lastFailure = orphanPushAttemptAt.get(orphan);
      if (lastFailure !== undefined && at - lastFailure < ORPHAN_WAIT_MS) continue;
      if (target === null) {
        target = await deps.resolveAlertThreadId?.().catch(() => undefined);
      }
      const args = [
        "push-notifications",
        "send",
        "--title",
        t()("orphan.push"),
        "--body",
        orphanPushBody(orphan, mark, t()),
        ...(target ? ["--thread", target] : []),
      ];
      try {
        await runChecked(bbCli, args, { timeoutMs: 10_000 });
        store.metaSet(`orphan_pushed:${orphan}`, JSON.stringify({ setKey, at }));
        orphanPushAttemptAt.delete(orphan);
        deps.log?.info?.("orchestrator: orphan work push sent");
      } catch (e) {
        // A failed push retries on a later pass, no more than once per 10
        // minutes per orphan (the failure time lives in memory).
        orphanPushAttemptAt.set(orphan, at);
        deps.log?.warn?.(`orchestrator: orphan work push: ${describeError(e)}`);
      }
    }
  };

  /** §47.2 п.6: the pass over all orphans — a cheap SQLite prefilter first
   * (0 SDK calls when empty), stale marks dropped, every orphan once,
   * pending helper reparents, then (60 s pass only) the owner push. */
  const passOrphans = async (
    trigger: RebindTrigger,
    threadId: string | null,
    push: boolean,
  ): Promise<void> => {
    const orphans = store.detachedOrphanIds();
    const pending = listPendingHelperRebinds();
    const marks = store.metaListByPrefix("orphan_since:");
    if (trigger === "startup") {
      deps.log?.info?.(`orchestrator: rebind pass (trigger: "startup"): orphans ${orphans.length}`);
    }
    if (!orphans.length && !pending.length && !marks.length) return;
    const orphanSet = new Set(orphans);
    for (const entry of [...marks, ...store.metaListByPrefix("orphan_pushed:")]) {
      const id = entry.key.slice(entry.key.indexOf(":") + 1);
      if (!orphanSet.has(id)) clearOrphanMarks(id);
    }
    const cache: ThreadReadCache = new Map();
    for (const orphan of orphans) {
      await rebindOrphan({ orphanThreadId: orphan, trigger, threadId }, cache).catch((e) => {
        if (isPluginDisposedError(e)) return;
        deps.log?.warn?.(`orchestrator: reconcile rebind: ${describeError(e)}`);
      });
    }
    const left = listPendingHelperRebinds();
    if (left.length) await reparentPendingHelpers(left);
    if (push) await pushOrphanWork();
  };

  const reconcileCoordinatorRebinds = (trigger: "startup" | "reconcile"): Promise<void> =>
    passOrphans(trigger, null, true);

  /** §47.2 п.7: the thin per-project wrapper — orphans with work in the
   * project or whose home it is; the last `rebound` outcome, else the last. */
  const rebindProjectCoordinatorWork = async (input: {
    projectId: string;
    trigger: RebindTrigger;
    threadId: string | null;
  }): Promise<RebindOutcome> => {
    const { projectId, trigger, threadId } = input;
    const cache: ThreadReadCache = new Map();
    const selected: string[] = [];
    for (const orphan of store.detachedOrphanIds()) {
      if (
        store.orphanWorkRows(orphan).some((r) => r.projectId === projectId) ||
        store.threadFacts(orphan)?.projectId === projectId
      ) {
        selected.push(orphan);
        continue;
      }
      const read = await readThread(orphan, cache);
      if (read.state === "ok" && read.dto.projectId === projectId) selected.push(orphan);
    }
    if (!selected.length) {
      const marks = listPendingHelperRebinds({ projectId });
      if (marks.length) await reparentPendingHelpers(marks);
      return {
        outcome: "nothing",
        toThreadId: null,
        fromThreadIds: [],
        rebound: { ...ZERO_REBOUND },
        skippedNoProject: 0,
        projectId,
      };
    }
    let last: RebindOutcome | null = null;
    let lastRebound: RebindOutcome | null = null;
    for (const orphan of selected) {
      const res = await rebindOrphan({ orphanThreadId: orphan, trigger, threadId }, cache);
      last = res;
      if (res.outcome === "rebound") lastRebound = res;
    }
    return lastRebound ?? last!;
  };

  const afterRoleWrite = (input: AfterRoleWriteInput): void => {
    const { threadId, previous, role, actor } = input;
    const at = now();
    if (role === "none") {
      store.metaSet(`role_removed:${threadId}`, String(at));
      deps.onRoleRemoved?.(threadId, at);
      for (const d of store.listActive()) {
        if (d.coordinator_thread_id === threadId) {
          store.clearSetupError(d.id, "attach-verified");
        }
      }
      if (input.rebind !== false && (previous === "orchestrator" || actor === "gone")) {
        trackBg(
          rebindOrphan({ orphanThreadId: threadId, trigger: "role-removed", threadId }).catch(
            (e) => {
              if (isPluginDisposedError(e)) return;
              deps.log?.warn?.(
                `orchestrator: afterRoleWrite role-removed(${threadId}): ${describeError(e)}`,
              );
            },
          ),
        );
      }
      return;
    }
    if (role === "orchestrator" && actor !== "failover") {
      trackBg(
        passOrphans("role-assigned", threadId, false).catch((e) => {
          if (isPluginDisposedError(e)) return;
          deps.log?.warn?.(
            `orchestrator: afterRoleWrite role-assigned(${threadId}): ${describeError(e)}`,
          );
        }),
      );
    }
  };

  /** §47.7 п.1 (PLUG-558): a coordinator thread confirmed gone (§46.1 or
   * `deletedAt`) becomes detached by the §43 rules. Never for executors and
   * helpers. Returns true when the role was written. */
  const markCoordinatorGone = (threadId: string): boolean => {
    if (!threadId) return false;
    if (store.byThreadId(threadId) != null || store.helperByThreadId(threadId) != null) {
      return false;
    }
    if (store.isRoleDetached(threadId)) return false;
    const previous = store.threadRole(threadId)?.role ?? null;
    store.setRoleManual(threadId, "none", "plugin", "delegate");
    deps.log?.info?.("orchestrator: markCoordinatorGone: coordinator thread is gone, role removed");
    afterRoleWrite({ threadId, previous, role: "none", actor: "gone" });
    return true;
  };

  /** §60.7 п.1: keep `archived_work:<C>` in step with an archived coordinator;
   * closed-task tails and helpers alone are not a coordinator's work. */
  const noteArchivedWork = async (threadId: string, title: string | null): Promise<void> => {
    const key = `archived_work:${threadId}`;
    const rows = store.orphanWorkRows(threadId);
    const { waiting } = splitOrphanWork(rows, await readTrackerStatuses(quietTaskKeys(rows)));
    if (store.isRoleDetached(threadId) || !waiting.some((r) => r.kind !== "helper")) {
      store.metaDelete(key);
      return;
    }
    const mark: ArchivedWorkMark = {
      since: parseWorkMark(store.metaGet(key))?.since ?? now(),
      title,
      ...countWork(waiting),
    };
    store.metaSet(key, JSON.stringify(mark));
  };

  /** §47.6 п.2 (PLUG-558): every 10 minutes read the NOT detached
   * coordinators with work; a deleted one becomes an orphan. Live — nothing;
   * archived — a mark for `status` (§60.7 п.1), never a transfer, an event or
   * a push; a transient error — nothing until the next pass. */
  const orphanAuditPass = async (): Promise<void> => {
    const at = now();
    if (at - lastOrphanAuditAt < ORPHAN_WAIT_MS) return;
    lastOrphanAuditAt = at;
    const withWork = new Set(store.undetachedCoordinatorIdsWithWork());
    for (const { key } of store.metaListByPrefix("archived_work:")) {
      if (!withWork.has(key.slice("archived_work:".length))) store.metaDelete(key);
    }
    for (const id of withWork) {
      if (store.byThreadId(id) != null || store.helperByThreadId(id) != null) continue;
      try {
        const dto = await threads.get({ threadId: id });
        if (dto?.deletedAt == null && dto?.archivedAt != null) {
          await noteArchivedWork(id, dto.title?.trim() || null);
          continue;
        }
        store.metaDelete(`archived_work:${id}`);
        if (dto?.deletedAt != null) markCoordinatorGone(id);
      } catch (e) {
        if (!isThreadDeletedError(e)) continue;
        store.metaDelete(`archived_work:${id}`);
        markCoordinatorGone(id);
      }
    }
  };

  const waitForBackground = async (): Promise<void> => {
    while (backgroundTasks.size > 0) {
      await Promise.allSettled([...backgroundTasks]);
    }
  };

  return {
    rebindProjectCoordinatorWork,
    rebindOrphan,
    runTakeover,
    resolveTakeoverChain: (threadId: string) => resolveTakeoverChain(threadId, new Map()),
    resolveProjectCoordinatorTarget,
    reconcileCoordinatorRebinds,
    pushOrphanWork,
    orphanAuditPass,
    markCoordinatorGone,
    afterRoleWrite,
    waitForBackground,
  };
}

export function threadRoleRpc(
  store: DelegationStore,
  deps?: {
    updatePluginMetadata?(args: {
      threadId: string;
      set?: Record<string, unknown>;
      remove?: string[];
    }): Promise<unknown>;
    /** custom-roles §9 п.1: the thread DTO (`bb.sdk.threads.get`); a read
     * error refuses a coordinator pick. Absent — `thread_facts`. */
    getThread?(threadId: string): Promise<RoleThreadFacts>;
    userThreadPlugins?: ExecutorProbes["userThreadPlugins"];
    afterRoleWrite?(input: AfterRoleWriteInput): void;
    log?: { warn?(message: string): void };
  },
) {
  return {
    threadRole({ threadId }: { threadId: string }, facts?: RoleThreadFacts): {
      role: string;
      source: string | null;
      base?: string;
      rolePackRev?: number | null;
      rolePackActive?: boolean | null;
      rolePackName?: string | null;
    } {
      const raw = store.threadRole(threadId);
      const hadPack = raw?.role_pack != null || raw?.role_pack_rev != null;
      const { roleId, rev, projectId } = effectiveThreadRoleView(
        store, threadId, facts, deps?.userThreadPlugins,
      );
      const source = store.threadRole(threadId)?.source ?? null;
      const base = roleId ?? "none";
      // §7.2 п.4: the pack fields are part of the answer shape even
      // without a binding (`null` each); `role` itself stays the r34.57
      // built-in token in that case.
      if (!hadPack || !rev) {
        return { role: base, source, base, rolePackRev: null, rolePackActive: null, rolePackName: null };
      }
      const resolved = resolveRolePack(store, rev.pack_id, projectId);
      return {
        role: `pack:${rev.pack_id}`,
        source,
        base,
        rolePackRev: rev.id,
        rolePackActive:
          resolved !== undefined && resolved.scope === rev.scope && resolved.packId === rev.pack_id,
        rolePackName: rev.name,
      };
    },
    availableRoles({
      projectId,
      threadId,
    }: {
      projectId?: string | null;
      threadId?: string | null;
    }): { roles: AvailableRole[] } {
      const project =
        projectId ?? (threadId ? store.threadFacts(threadId)?.projectId ?? null : null);
      const roles: AvailableRole[] = WINDOW_ROLE_IDS.map((id) => ({
        token: id,
        kind: "builtin" as const,
        base: id,
      }));
      const view = threadId ? effectiveThreadRoleView(store, threadId) : undefined;
      const delegated = threadId ? store.byThreadId(threadId) != null : false;
      const coordinatorOk = threadId
        ? coordinatorAllowed(
            {
              threadId,
              parentThreadId: store.threadFacts(threadId)?.parentThreadId ?? null,
            },
            rpcRoleProbes(store),
          )
        : true;
      for (const p of listResolvedRolePacks(store, project)) {
        const entry: AvailableRole = {
          token: `pack:${p.packId}`,
          kind: "pack",
          base: p.extends,
          name: p.name,
          description: p.description,
          scope: p.scope,
          revId: p.revId,
        };
        if (delegated || (p.extends === "orchestrator" && !coordinatorOk)) entry.disabled = true;
        if (view?.rev && view.rev.pack_id === p.packId && view.rev.scope === p.scope) {
          entry.pinned = { rev: view.rev.id, active: true };
        }
        roles.push(entry);
      }
      const pinnedRev = view?.rev;
      if (pinnedRev && !roles.some((r) => r.token === `pack:${pinnedRev.pack_id}`)) {
        roles.push({
          token: `pack:${pinnedRev.pack_id}`,
          kind: "pack",
          base: pinnedRev.extends,
          name: pinnedRev.name,
          description: pinnedRev.description,
          scope: pinnedRev.scope,
          revId: pinnedRev.id,
          disabled: true,
          pinned: { rev: pinnedRev.id, active: false },
        });
      }
      return { roles };
    },
    async setThreadRole({
      threadId,
      role,
    }: {
      threadId: string;
      role: string;
    }) {
      const packToken = isRolePackToken(role);
      if (!isWindowRoleId(role) && !packToken) {
        if (role.startsWith("pack:")) {
          throw new OrchestratorError("role-pack-not-found", `invalid role pack token "${role}"`);
        }
        throw new OrchestratorError(
          "role-not-allowed",
          `role "${role}" is not a pickable role`,
          "the pickable roles are: none, orchestrator, executor, auditor, researcher, architect, pack:<id>",
        );
      }
      const known = store.threadFacts(threadId);
      let dto: RoleThreadFacts | undefined;
      let dtoRead = false;
      let dtoError: unknown;
      const readDto = async () => {
        if (!deps?.getThread) return undefined;
        if (!dtoRead) {
          dtoRead = true;
          try {
            dto = await deps.getThread(threadId);
          } catch (e) {
            dtoError = e;
          }
        }
        return dto;
      };
      // §7.2 п.5 order: helper first, then a pack on a delegated thread —
      // both BEFORE pack resolution and any DTO read.
      if (store.threadRole(threadId)?.role === "helper") {
        throw new OrchestratorError(
          "role-not-allowed",
          "a helper thread's role is plugin-managed — it cannot be changed",
        );
      }
      if (packToken && store.byThreadId(threadId) != null) {
        throw new OrchestratorError(
          "role-not-allowed",
          "a delegated thread cannot take a role pack — the dispatch pins it",
        );
      }
      let resolved: ReturnType<typeof resolveRolePack> | undefined;
      if (packToken) {
        await readDto();
        // §7.2 п.5: a DTO failure is fatal only for the coordinator
        // archetype (§9 п.1); other packs fall back to thread_facts for
        // the project-scoped resolution.
        const project = dto?.projectId ?? known?.projectId ?? null;
        resolved = resolveRolePack(store, role, project);
        if (!resolved) {
          throw new OrchestratorError(
            "role-pack-not-found",
            `role pack ${role} is not active for this thread's project`,
          );
        }
      }
      const base = resolved ? resolved.extends : role;
      // custom-roles §9 п.1: the coordinator archetype only on a root,
      // non-delegated, non-helper thread.
      if (base === "orchestrator") {
        await readDto();
        if (deps?.getThread && dtoError !== undefined) {
          throw new OrchestratorError(
            "role-not-allowed",
            `thread ${threadId} could not be read: ${describeError(dtoError)}`,
          );
        }
        const parentThreadId = dto ? dto.parentThreadId : (known?.parentThreadId ?? null);
        if (!coordinatorAllowed({ threadId, parentThreadId }, rpcRoleProbes(store))) {
          throw new OrchestratorError(
            "role-not-allowed",
            "only a root thread without a delegation or helper row can be a coordinator",
          );
        }
      }
      const pack = resolved ? { packId: resolved.packId, rev: resolved.revId } : null;
      const previous = store.threadRole(threadId)?.role ?? null;
      if (dto) {
        store.noteThreadSeen(
          threadId, undefined, dto.projectId ?? known?.projectId ?? null, dto.parentThreadId,
        );
      }
      store.setRoleManual(threadId, base, "ui", "owner", pack);
      if (deps?.updatePluginMetadata) {
        const update: { threadId: string; set?: Record<string, unknown>; remove?: string[] } =
          isRoleId(base)
            ? pack
              ? { threadId, set: { role: base, rolePack: pack.packId } }
              : { threadId, set: { role: base }, remove: ["rolePack"] }
            : { threadId, remove: ["role", "rolePack"] };
        await deps
          .updatePluginMetadata(update)
          .catch((e) => {
            if (isPluginDisposedError(e)) return;
            deps.log?.warn?.(
              `orchestrator: role badge: ${describeError(e)}`,
            );
          });
      }
      deps?.afterRoleWrite?.({
        threadId,
        previous,
        role: base,
        actor: "ui",
      });
      return { ok: true as const };
    },
  };
}

/** custom-roles §6 п.4: the `orchestrator_role_doc` answer for a thread
 * (its effective binding after the §9 read-side reset). */
export function roleDocForThread(
  store: DelegationStore,
  threadId: string,
  path: string | undefined,
  facts?: RoleThreadFacts,
  userThreadPlugins?: ExecutorProbes["userThreadPlugins"],
) {
  const { rev } = effectiveThreadRoleView(store, threadId, facts, userThreadPlugins);
  return roleDocResult(rev, path, (revId, rel) => store.rolePackFile(revId, rel));
}

export interface OrchestratorDeps {
  bbCli?: BbCli;
  cmd?: ReturnType<typeof createCmd>;
  /** Clock for the §2 preset-check throttle; tests inject a fake. */
  now?: () => number;
  /** §49.1: retry-delay sleep override for tests. */
  sleep?: (ms: number) => Promise<void>;
  handoffRoleSleep?: (ms: number) => Promise<void>;
  /** PR provider stub/counter for tests (§29.9 п.6) */
  prProvider?: any;
  /** Optional `bb.host` client override for worker-pool tests (§38). */
  workerPoolHostClient?: WorkerPoolHostClient | null;
  /** Optional monotonic clock override for worker-pool tests (§38). */
  workerPoolMonotonicNowMs?: () => number;
}

interface PresetListEntry {
  id?: string;
  name?: string;
  /** §2.3 one-off presets + §16.8 worktree check need provider/env kind. */
  providerId?: string;
  environmentKind?: string;
  baseBranch?: string | null;
}

const describeError = (e: unknown) =>
  e instanceof Error ? e.message : String(e);

/** §18.6: refuse a multi-line or over-limit `handoffPath` at write time. */
const handoffPathSchema: StandardSchemaV1<string, string> = {
  "~standard": {
    version: 1,
    vendor: "orchestrator",
    validate: (v) =>
      typeof v === "string" && !handoffPathError(v)
        ? { value: v }
        : {
            issues: [
              {
                message: `one line, at most ${HANDOFF_PATH_MAX} characters`,
              },
            ],
          },
  },
};

/** §18.1 (PLUG-247a): the UI/log language — `en` (default) or `ru`. */
const languageSchema: StandardSchemaV1<string, string> = {
  "~standard": {
    version: 1,
    vendor: "orchestrator",
    validate: (v) =>
      v === "en" || v === "ru"
        ? { value: v }
        : { issues: [{ message: '"en" or "ru"' }] },
  },
};

/** §2.2: refuse over-limit `gitInstructions` at write time. */
const gitInstructionsSchema: StandardSchemaV1<string, string> = {
  "~standard": {
    version: 1,
    vendor: "orchestrator",
    validate: (v) =>
      typeof v === "string" && v.length <= GIT_INSTRUCTIONS_MAX
        ? { value: v }
        : {
            issues: [
              { message: `at most ${GIT_INSTRUCTIONS_MAX} characters` },
            ],
          },
  },
};

export async function createPlugin(
  bb: BbPluginApi,
  deps: OrchestratorDeps = {},
) {
  // §48.1 п.2, §48.3 п.7: bornAt и регистрация живого экземпляра — первыми
  // строками фабрики; отдельный onDispose и catch вокруг фабрики снимают запись
  // безусловно (включая отброшенного кандидата и сбой остальной уборки).
  const now = deps.now ?? Date.now;
  const bornAt = now();
  const orchInstanceId = `orch-${process.pid}-${randomBytes(6).toString("hex")}`;
  const instanceState = createInstanceState(orchInstanceId, bornAt);
  registerLiveInstance(orchInstanceId);
  try {
    bb.onDispose(() => {
      unregisterLiveInstance(orchInstanceId);
    });
    const processStartTime = Date.now();
    // §4 r33.10 (PLUG-158/NET-36): every `bb` CLI call must reach THIS
    // server — `bb.server.loopbackBaseUrl` is bind-gated (throws until
    // the server listens), so it is resolved lazily inside each run.
    // §60.9: the only ways this plugin starts a turn in a thread. Every
    // module gets these, never `bb.sdk.threads.send` or a bare CLI.
    const coordinatorHold = createCoordinatorHold(() => bb.log);
    const bbCli = holdBbCli(
      deps.bbCli ??
        createBbCli(undefined, () => {
          try {
            return bb.server.loopbackBaseUrl;
          } catch {
            return undefined;
          }
        }),
      coordinatorHold,
    );
    const sendToThread = <A extends { threadId: string }>(a: A) =>
      coordinatorHold.trackSend(a.threadId, () => bb.sdk.threads.send(a as never));
    const compactThread = <A extends { threadId: string }>(a: A) =>
      coordinatorHold.trackSend(a.threadId, () => bb.sdk.threads.compact(a as never));
    const sleep = deps.sleep;

  const settings = bb.settings.define({
    // §18.1 (PLUG-247a): UI/log language — catalog `src/i18n/<lang>.ts`.
    language: {
      type: "string",
      label: "Language",
      description:
        "Interface language for coordinator messages, CLI output, " +
        "instructions and the pre-push hook: `en` (default) or `ru`. " +
        "Missing strings fall back to English with a log warning.",
      experimental_schema: languageSchema,
      default: "en",
    },
    policy: {
      type: "string",
      label: "Policy",
      description:
        "Routing policy JSON (spec §2): version, limits, levels with route chains, routes naming bb tasks presets. Empty or invalid — plugin reports needs-configuration and delegate refuses calls.",
      experimental_multiline: true,
      default: "",
    },
    projectConfigs: {
      type: "string",
      label: "Per-project overrides",
      description:
        'Per-project configuration overrides JSON (spec §41, ADR-0080): { "<projectId>": ProjectConfigLayer } — policy delta (routes, levels, timing, limits, public, etc.) and maxActiveTasks. Empty or {} disables overrides.',
      experimental_multiline: true,
      default: "",
    },
    injectInstructions: {
      type: "boolean",
      label: "Inject coordinator instructions",
      description:
        "Give coordinator threads the generated routing rule (§3). When off, all plugin texts are silenced; tools stay.",
      default: true,
    },
    release: {
      type: "string",
      label: "Release config",
      description:
        "Release pipeline JSON (orchestrator-release §6): commitIdentity, defaults and per-project overrides (target, sync, checks, public, docsMap, leaks, excluded, threadIds). Empty — `release` disabled.",
      experimental_multiline: true,
      default: "",
    },
    coordinatorWorktrees: {
      type: "string",
      label: "Coordinator worktrees",
      description:
        "§13.5 (PLUG-392, ADR-0024): `off` (default) — coordinators " +
        "share the checkout and binding checks never refuse an " +
        "operation; `on` — owner-only switch after BB env-retention " +
        "is confirmed: coordinator operations require a registered " +
        "integration copy. Binding registration and the §16.9 " +
        "archive-admission ledger run in both modes.",
      default: "off",
    },
    gitInstructions: {
      type: "string",
      label: "Working with git",
      description:
        '"Working with git" section (§2.2) prepended to every dispatch\'s --instructions. Empty disables the section.',
      experimental_multiline: true,
      experimental_schema: gitInstructionsSchema,
      default: DEFAULT_GIT_INSTRUCTIONS,
    },
    mergeAutofix: {
      type: "boolean",
      label: "Auto-delegate merge conflicts",
      description:
        "§14/§16.6: on a merge conflict, delegate a fix round to the same task and level. Off — only report the conflict to the coordinator.",
      default: false,
    },
    userThreadPlugins: {
      type: "string",
      label: "User thread plugins",
      description:
        "§17.1: plugin ids whose threads continue a human chat (session handoff, chat compaction into a new thread) — they keep the coordinator role instead of the plugin `none`. Comma/space-separated; default EMPTY — only an explicitly saved value is kept (the author's sets `handoff, external-compact`).",
      default: "",
    },
    roleTexts: {
      type: "string",
      label: "Role texts",
      description:
        "§18.6: JSON {orchestrator|executor|auditor: string} — text APPENDED to the built-in role instructions; the mandatory tails (sudo/packages ban, auditor JSON verdict) always stay and `release-auditor` cannot be changed. The composed text must stay within 2500 characters per role. Empty — built-in texts only.",
      experimental_multiline: true,
      default: "",
    },
    handoffPath: {
      type: "string",
      label: "Handoff path",
      description:
        "§18.6: the handoff file path shown in role texts and the §16.5 compaction reminder — one line, at most 256 characters. Empty — the default `$BB_THREAD_STORAGE/HANDOFF.md`.",
      experimental_schema: handoffPathSchema,
      default: DEFAULT_HANDOFF_PATH,
    },
    maxConcurrentCommands: {
      type: "string",
      label: "Max concurrent commands",
      description:
        "§18.2: cap on simultaneously running journaled commands (postPublish/event hooks). Default 4.",
      default: "4",
    },
    retentionDays: {
      type: "string",
      label: "Command journal retention (days)",
      description:
        "§18.2: command_runs and events entries older than this are pruned. Default 30.",
      default: "30",
    },
    eventHooks: {
      type: "string",
      label: "Event hooks",
      description:
        "§18.5: JSON array of event hooks — [{name, on:[<event>…], run:[argv…], projects?:[proj_…], timeoutSec?:120, notifyOnFail?:false}]. Hook commands run via the shared command runner from the plugin data dir; the v1 event JSON goes to stdin, ORCH_EVENT/ORCH_TASK/ORCH_PROJECT to the env. Empty — no hooks.",
      experimental_multiline: true,
      default: "",
    },
    janitor: {
      type: "string",
      label: "Janitor",
      description:
        "Janitor JSON (spec §15-16): enabled, mode apply|report, afterMerge, abandonedAfter, intervalMinutes, excludeProjects, protectedBranches, deleteBranches, scope workers|all. Disabled by default; an invalid document warns in the journal and keeps the janitor off.",
      experimental_multiline: true,
      default: '{"enabled": false}',
    },
    // §19.3 (r33): the role a root chat gets when the window never
    // picked — executor by default, `none` allowed, never orchestrator
    // silently.
    defaultRole: {
      type: "string",
      label: "Default role",
      description:
        "§19.3: the role applied to a new-chat/app thread without a remembered pick — `executor` (default), `orchestrator`, `auditor` or `none`. Anything else is a needs-configuration state (no role assigned).",
      default: "executor",
    },
    // §19.1 (r33): the per-caller helper cap and the default level.
    helpers: {
      type: "string",
      label: "Helpers",
      description:
        "§19.1: helpers JSON {maxActive?, defaultLevel?} — maxActive is the PER-CALLER cap (default 3); helpers also count inside the policy limits.maxActive. An invalid document warns in the journal and uses defaults.",
      default: "",
    },
    // §19.5 (r33): manual children of role threads pass only for the
    // listed origin plugin ids.
    allowForeignChildren: {
      type: "string",
      label: "Allow foreign children",
      description:
        "§19.5: comma-separated originPluginId allowlist whose threads may run as children of threads with any plugin role except `none` (empty — the message.dispatch hook refuses their first message and archives the thread). `true` accepts a legacy boolean as allow-all.",
      default: "",
    },
    // §26 (r33.8, ADR-0028): knowledge base setting.
    kb: {
      type: "string",
      label: "Knowledge base (KB)",
      description:
        "§26 (r33.8, ADR-0028): KB JSON {enabled?: boolean, path?: string, autoSync?: boolean, requireCleanOnRelease?: boolean}. Empty or invalid uses defaults.",
      experimental_multiline: true,
      default: "",
    },
    // §32 (r34, ADR-0032): task work graph mode.
    workGraph: {
      type: "string",
      label: "Work graph mode",
      description:
        "§32 (r34): Task work-graph mode: `off` (default, r33 compatibility), `shadow` (audit/DB tracking, CLI queue commands enabled), or `strict` (graph-managed tasks, direct delegate/merge/release blocked outside run-queue).",
      default: "off",
    },
    // §32.2 (PLUG-361): task work graph mode per project.
    workGraphProjects: {
      type: "string",
      label: "Work graph mode per project",
      description:
        "§32.2 (PLUG-361) + §32.5.6 (PLUG-398): JSON mapping of project IDs to work graph mode: {\"<projectId>\": \"off\" | \"shadow\" | \"strict\"} (permanent) or {\"<projectId>\": {\"mode\": \"off\", \"until\": \"<ISO-8601 UTC>\", \"reason\": \"…\"}} (expires automatically; off — at most 24 h).",
      experimental_multiline: true,
      default: "",
    },
    // §28.2 (r34, ADR-0032): maximum concurrent running tasks in task_queue.
    maxActiveTasks: {
      type: "number",
      label: "Max active graph tasks",
      description:
        "§28.2: Maximum concurrently running tasks in task_queue (default 1).",
      default: 1,
    },
    // §36.2 (PLUG-433, ADR-0057): owner-only keepalive switch and limit thresholds.
    keepAlive: {
      type: "string",
      label: "KeepAlive",
      description:
        "§36.2: KeepAlive JSON {enabled: boolean, limitCompactPercent?: number|null, limitSkipPercent?: number}. Empty: disabled.",
      experimental_multiline: true,
      default: "",
    },
    cacheProfiles: {
      type: "string",
      label: "Cache profiles",
      description:
        "§36.2: cache profiles JSON {<provider[/model]>: {ttlMinutes, marginMinutes, minContextTokens, maxWarmHours, compactAtTokens?, compactOnSleep?}}.",
      experimental_multiline: true,
      default: "",
    },
    // §36.15 п.2 (PLUG-630, ADR-0100): the size-compaction judge, outside CRITICAL_SETTINGS.
    decisionGatewayUrl: {
      type: "string",
      label: "Compaction judge: address",
      description:
        "§36.15: full Decision API address. Default: Google. A gateway of your own with the same format also works; http is allowed only for a local address.",
      default: JUDGE_DEFAULT_URL,
    },
    decisionApiKey: {
      type: "string",
      secret: true,
      label: "Compaction judge: key",
      description:
        "§36.15: Google AI Studio key, or the client key of your own gateway. With a key, the redacted tail of a large chat (title and up to 6 messages) is sent to the address above before size compaction. Empty: nothing is sent.",
    },
    // §36.2а (PLUG-568): per-role keep-warm switches, plain booleans outside CRITICAL_SETTINGS.
    warmOrchestrator: {
      type: "boolean",
      label: "Keep cache warm: orchestrator",
      description:
        "Applies only to visible root chats. The plugin posts a service message into the chat so the provider cache does not expire.",
      default: true,
    },
    warmArchitect: {
      type: "boolean",
      label: "Keep cache warm: architect",
      description:
        "Applies only to visible root chats. The plugin posts a service message into the chat so the provider cache does not expire.",
      default: true,
    },
    warmExecutor: {
      type: "boolean",
      label: "Keep cache warm: executor",
      description:
        "Applies only to visible root chats. The plugin posts a service message into the chat so the provider cache does not expire.",
      default: false,
    },
    warmAuditor: {
      type: "boolean",
      label: "Keep cache warm: auditor",
      description:
        "Applies only to visible root chats. The plugin posts a service message into the chat so the provider cache does not expire.",
      default: false,
    },
    warmResearcher: {
      type: "boolean",
      label: "Keep cache warm: researcher",
      description:
        "Applies only to visible root chats. The plugin posts a service message into the chat so the provider cache does not expire.",
      default: false,
    },
    warmNoRole: {
      type: "boolean",
      label: "Keep cache warm: chats without a role",
      description:
        "Applies only to visible root chats. The plugin posts a service message into the chat so the provider cache does not expire. BB cannot tell messages from external scripts apart from the owner's, so they also extend warming.",
      default: false,
    },
    // §38 (PLUG-485, ADR-0062): external worker pool and per-project remote gate (fail-closed off by default).
    workerPool: {
      type: "string",
      label: "Worker pool",
      description:
        "§38: External worker pool JSON {enabled: boolean, nodes: [...], thresholds?: {...}, bundleMaxBytes?: number}. Empty: disabled.",
      experimental_multiline: true,
      default: "",
    },
    allowRemoteWorkers: {
      type: "string",
      label: "Allow remote workers",
      description:
        "§38: Per-project remote worker gate JSON {<projectId>: boolean}. Empty or missing project: false (local only).",
      experimental_multiline: true,
      default: "",
    },
    // §29 (r34, ADR-0032): approvalMode for owner gate.
    approvalMode: {
      type: "string",
      label: "Approval mode",
      description:
        "§29: Approval mode for owner gate: 'auto' | 'manual' | '' (default empty/null, auto-resolved per route).",
      default: "",
    },
  });

  let currentSettings = await settings.get();
  // §32.5.6 (PLUG-398) + §41.9 п.1 (PLUG-533): склеенная карта режимов графа:
  // активные переопределения `workGraphProjects` поверх постоянных режимов слоёв `projectConfigs`.
  const getWorkGraphProjectsMap = (): Record<string, WorkGraphMode> => {
    const parsed = getParsedProjectConfigs();
    const layerModes: Record<string, WorkGraphMode> = {};
    if (parsed.valid) {
      for (const [pid, entry] of parsed.projects.entries()) {
        if (entry.load.policy && entry.layer?.workGraph) {
          layerModes[pid] = entry.layer.workGraph;
        }
      }
    }
    return effectiveWorkGraphProjectsMap(
      layerModes,
      parseWorkGraphProjects(currentSettings.workGraphProjects, now()),
    );
  };
  const getWorkGraphMode = (projectId?: string | null): WorkGraphMode =>
    resolveWorkGraphMode(
      projectId,
      normalizeWorkGraphMode(currentSettings.workGraph),
      getWorkGraphProjectsMap(),
    );
  const getMaxActiveTasks = (): number =>
    Math.max(1, Number(currentSettings.maxActiveTasks) || 1);
  const globalApprovalMode = (): "auto" | "manual" | null => {
    const raw = currentSettings.approvalMode;
    if (raw === "auto" || raw === "manual") return raw;
    return null;
  };
  const getApprovalMode = (projectId?: string | null): "auto" | "manual" | null => {
    if (typeof projectId === "string" && projectId.trim()) {
      return projectBehavior(projectId).approvalMode;
    }
    return globalApprovalMode();
  };

  // §32.3 (PLUG-360) + §41.9 п.8 (PLUG-533): Отслеживание критических настроек и защита шлюзов
  const CRITICAL_SETTINGS = [
    "workGraph",
    "workGraphProjects",
    "approvalMode",
    "keepAlive",
    "cacheProfiles",
    "workerPool",
    "allowRemoteWorkers",
    "projectConfigs",
  ] as const;
  type CriticalSetting = (typeof CRITICAL_SETTINGS)[number];

  interface ValueBoundMenuIntent {
    expected: string;
    expiresAt: number;
    revert: boolean;
  }
  const menuIntents = new Map<CriticalSetting, number>();
  const projectConfigsMenuIntents: ValueBoundMenuIntent[] = [];
  const revertIntents = new Set<CriticalSetting>();
  let lastConsumedProjectConfigsRevert = false;
  let projectConfigsRevertCreatedFollowUp = false;
  /** §32.5.6: причина собственной смены настройки для события §32.3 п. 4. */
  const pendingSettingReasons = new Map<CriticalSetting, string>();

  function recordMenuIntent(
    setting: CriticalSetting,
    ttlMs: number = 10_000,
    expected?: string,
    opts?: { revert?: boolean },
  ): void {
    const expiresAt = now() + ttlMs;
    if (setting === "projectConfigs") {
      const currentNow = now();
      for (let i = projectConfigsMenuIntents.length - 1; i >= 0; i--) {
        if (projectConfigsMenuIntents[i]!.expiresAt < currentNow) {
          projectConfigsMenuIntents.splice(i, 1);
        }
      }
      projectConfigsMenuIntents.push({
        expected: expected ?? "",
        expiresAt,
        revert: opts?.revert === true,
      });
      return;
    }
    menuIntents.set(setting, expiresAt);
  }

  function checkAndConsumeMenuIntent(
    setting: CriticalSetting,
    nextVal?: unknown,
  ): "menu" | "outside_menu" {
    if (setting === "projectConfigs") {
      lastConsumedProjectConfigsRevert = false;
      const currentNow = now();
      for (let i = projectConfigsMenuIntents.length - 1; i >= 0; i--) {
        if (projectConfigsMenuIntents[i]!.expiresAt < currentNow) {
          projectConfigsMenuIntents.splice(i, 1);
        }
      }
      const target = String(nextVal ?? "");
      const idx = projectConfigsMenuIntents.findIndex(
        (e) => e.expected === target,
      );
      if (idx !== -1) {
        const matched = projectConfigsMenuIntents.splice(idx, 1)[0]!;
        lastConsumedProjectConfigsRevert = matched.revert;
        return "menu";
      }
      return "outside_menu";
    }
    const expiresAt = menuIntents.get(setting);
    if (expiresAt !== undefined && expiresAt >= now()) {
      menuIntents.delete(setting);
      return "menu";
    }
    menuIntents.delete(setting);
    return "outside_menu";
  }

  type AlertThreadOpts = {
    projectId?: string | null;
    repoRoot?: string | null;
    activeOnly?: boolean;
    excludeThreadIds?: Iterable<string>;
    /** PLUG-457: готовый снимок активных координаторов — чтобы вызывающий
     * (`runCheckoutNotice`) не запрашивал его дважды за одно уведомление. */
    activeCandidates?: readonly string[];
    /** PLUG-457: проверка живости с кэшем вызывающего — один `threads.get`
     * на тред за уведомление, даже если тред встретился в обоих путях. */
    isLive?: (threadId: string) => Promise<boolean>;
  } & RepoHostScope;

  const threadIsLive = async (threadId: string): Promise<boolean> => {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      const tombstones = thread as {
        archivedAt?: number | null;
        deletedAt?: number | null;
      } | null;
      return Boolean(
        tombstones && tombstones.archivedAt == null && tombstones.deletedAt == null,
      );
    } catch {
      return false;
    }
  };

  const firstLiveThreadId = async (
    candidates: readonly string[],
    isLive: (threadId: string) => Promise<boolean> = threadIsLive,
  ): Promise<string | undefined> => {
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      if (await isLive(candidate)) return candidate;
    }
    return undefined;
  };

  const ownerThreadIsLive = async (threadId: string): Promise<boolean> => {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      const allowOwnRootOrchestrator =
        resolveLocalRootRole(store, threadId) === "orchestrator";
      return isVisibleRootDto(thread as KeepAliveThreadDto | null | undefined, {
        allowOwnRootOrchestrator,
        allowHandoffSuccessor: store.handoffInherited(threadId),
      });
    } catch {
      return false;
    }
  };

  function isRealOwnerDispatchedEntry(entry: unknown): entry is { threadId: string } {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const e = entry as Record<string, unknown>;
    if (typeof e.threadId !== "string" || e.threadId.trim().length === 0) return false;
    if (e.initiator !== "user") return false;
    if (e.systemNotice != null) return false;
    if (e.originPluginId != null) return false;
    const parts = Array.isArray(e.content)
      ? e.content
      : Array.isArray(e.input)
        ? e.input
        : [];
    const textChunks: string[] = [];
    const isCompactMention = (m: unknown): boolean => {
      if (!m || typeof m !== "object" || Array.isArray(m)) return false;
      const mo = m as Record<string, unknown>;
      if (mo.kind === "command" && mo.name === "compact") return true;
      const res = mo.resource;
      if (res && typeof res === "object" && !Array.isArray(res)) {
        const ro = res as Record<string, unknown>;
        if (ro.kind === "command" && ro.name === "compact") return true;
      }
      return false;
    };
    let hasCompactMention = false;
    for (const part of parts) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const p = part as Record<string, unknown>;
      if (typeof p.text === "string") textChunks.push(p.text);
      if (Array.isArray(p.mentions) && p.mentions.some(isCompactMention)) {
        hasCompactMention = true;
      }
    }
    if (Array.isArray(e.mentions) && e.mentions.some(isCompactMention)) {
      hasCompactMention = true;
    }
    if (hasCompactMention) return false;
    const trimmed = textChunks.join("").trim();
    if (trimmed.startsWith("[orchestrator")) return false;
    if (/^\/compact(?:\s|$)/i.test(trimmed)) return false;
    return true;
  }

  const isShadowProjectId = (pid: string | null): boolean =>
    Boolean(pid && getWorkGraphMode(pid) === "shadow");

  async function resolveAlertThreadId(
    opts: AlertThreadOpts = {},
  ): Promise<string | undefined> {
    const projectId = opts.projectId || null;
    const repoRoot = opts.repoRoot || null;
    const scoped = Boolean(projectId || repoRoot);
    const hostScope = {
      hostId: opts.hostId ?? null,
      localHostId: opts.localHostId ?? null,
      canonicalPaths: opts.canonicalPaths ?? null,
      legacyMetaCanonicalPaths: opts.legacyMetaCanonicalPaths ?? null,
    };
    const excluded = new Set(opts.excludeThreadIds ?? []);
    const eligible = (candidates: readonly string[]): string[] =>
      excluded.size ? candidates.filter((candidate) => !excluded.has(candidate)) : [...candidates];
    const checkLive = opts.isLive ?? threadIsLive;
    if (!scoped && opts.hostId == null) {
      const lastOwner = store.metaGet("last_owner_thread_id")?.trim() || "";
      if (lastOwner) {
        if (store.isRoleDetached(lastOwner)) {
          store.metaDelete("last_owner_thread_id");
          store.metaDelete("last_owner_message_at");
        } else if (!excluded.has(lastOwner)) {
          const ownerLive = opts.isLive
            ? await opts.isLive(lastOwner)
            : await ownerThreadIsLive(lastOwner);
          if (ownerLive) return lastOwner;
        }
      }
    }
    const activeCandidates =
      opts.activeCandidates ??
      store.alertActiveCoordinatorThreadIds({
        projectId,
        repoRoot,
        ...hostScope,
        now: now(),
        isShadowProject: isShadowProjectId,
      });
    const active = await firstLiveThreadId(eligible(activeCandidates), checkLive);
    if (active) return active;
    if (opts.activeOnly === true) return undefined;
    if (scoped) {
      return firstLiveThreadId(
        eligible(store.projectCoordinatorThreadIds({ projectId, repoRoot, ...hostScope })),
        checkLive,
      );
    }
    const byRole = await firstLiveThreadId(eligible(store.orchestratorThreadIds()), checkLive);
    if (byRole) return byRole;
    return firstLiveThreadId(eligible(store.coordinatorThreadIdsByRecency()), checkLive);
  }

  function isKeepAliveSetting(setting: CriticalSetting): boolean {
    return setting === "keepAlive" || setting === "cacheProfiles";
  }

  function isWorkerPoolSetting(setting: CriticalSetting): boolean {
    return setting === "workerPool" || setting === "allowRemoteWorkers";
  }

  function isProjectConfigsSetting(setting: CriticalSetting): boolean {
    return setting === "projectConfigs";
  }

  function settingRevMetaKey(setting: CriticalSetting): string {
    if (isProjectConfigsSetting(setting)) {
      return `projectconfigs_setting_rev:${setting}`;
    }
    return isWorkerPoolSetting(setting)
      ? `workerpool_setting_rev:${setting}`
      : `keepalive_setting_rev:${setting}`;
  }

  const ACCEPTED_PROJECT_CHECKS_KEY = "projectconfigs_accepted_checks";

  function settingAcceptedMetaKey(setting: CriticalSetting): string {
    return `workerpool_accepted:${setting}`;
  }

  function settingRevision(setting: CriticalSetting): number {
    return Number(store?.metaGet(settingRevMetaKey(setting)) ?? 0) || 0;
  }

  function bumpSettingRevision(setting: CriticalSetting): number {
    const next = settingRevision(setting) + 1;
    store?.metaSet(settingRevMetaKey(setting), String(next));
    return next;
  }

  function settingValueHash(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  function readAcceptedProjectChecks(): Record<string, string[]> | null {
    const raw = store?.metaGet(ACCEPTED_PROJECT_CHECKS_KEY);
    if (raw === undefined) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const out: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          Array.isArray(v) &&
          v.every((s): s is string => typeof s === "string")
        ) {
          out[k] = [...v];
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  function writeAcceptedProjectChecks(
    map: Readonly<Record<string, readonly string[]>>,
  ): void {
    store?.metaSet(
      ACCEPTED_PROJECT_CHECKS_KEY,
      JSON.stringify(canonicalProjectChecksMap(map)),
    );
  }

  function validProjectChecksMap(
    parsed: ParsedProjectConfigs,
  ): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    if (!parsed.valid) return out;
    for (const [pid, entry] of parsed.projects.entries()) {
      if (!entry.load.policy) continue;
      const cmds = extractLayerChecksCommands(entry.rawLayer);
      if (cmds !== undefined) {
        out[pid] = cmds;
      }
    }
    return canonicalProjectChecksMap(out);
  }

  function projectChecksHash(
    checksMap: Readonly<Record<string, readonly string[]>>,
  ): string {
    return settingValueHash(
      JSON.stringify(canonicalProjectChecksMap(checksMap)),
    );
  }

  function listUntrustedCheckProjects(
    parsed: ParsedProjectConfigs,
    accepted: Record<string, string[]> | null,
  ): string[] {
    if (!parsed.valid) return [];
    const out: string[] = [];
    for (const [pid, entry] of parsed.projects.entries()) {
      if (!entry.load.policy) continue;
      if (isProjectChecksUntrusted(entry, accepted, pid)) {
        out.push(pid);
      }
    }
    return out.sort();
  }

  function buildRevertedChecksProjectConfigs(
    rawText: string,
    untrustedPids: readonly string[],
    accepted: Record<string, string[]> | null,
  ): string {
    const trimmed = rawText.trim();
    if (!trimmed) return "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return rawText;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return rawText;
    }
    const dict: Record<string, unknown> = structuredClone(
      parsed as Record<string, unknown>,
    );
    for (const pid of untrustedPids) {
      const layer = dict[pid];
      if (!layer || typeof layer !== "object" || Array.isArray(layer)) continue;
      const acc = accepted?.[pid];
      if (acc !== undefined) {
        dict[pid] = setLayerPath(
          layer as Record<string, unknown>,
          "policy.checks.commands",
          [...acc],
        );
      } else {
        const nextLayer = unsetLayerPath(
          layer as Record<string, unknown>,
          "policy.checks.commands",
        );
        if (nextLayer === null) {
          delete dict[pid];
        } else {
          dict[pid] = nextLayer;
        }
      }
    }
    return Object.keys(dict).length ? JSON.stringify(dict, null, 2) : "";
  }

  // §51.3 п.2: up to four live keys per record, oldest first, so the card and
  // the settings window can be open at the same time.
  const confirmationKeys = new Map<number, {
    hash: Buffer;
    revision: number;
    newHash: string;
    checksHash: string | null;
    expiresAt: number;
  }[]>();
  const settingDecisionsInFlight = new Set<number>();
  const settingCardsInFlight = new Set<number>();
  const settingPushesInFlight = new Set<string>();
  const settingPushFailedAt = new Map<string, number>();
  /** §51.4 п.1: cards currently open in a chat, by registry record id. */
  interface SettingCardRequest {
    controller: AbortController;
    threadId: string;
    settled: boolean;
    kind: SettingConfirmationRow["kind"];
    setting: string;
    closed: Promise<void>;
    markClosed: () => void;
    graceTimer?: ReturnType<typeof setTimeout>;
    /** A newer record of the same setting waits for this card to close. */
    replacementWaiting: boolean;
  }
  const settingCardRequests = new Map<number, SettingCardRequest>();
  const confirmationKeyHash = (token: string) => createHash("sha256").update(token).digest();
  const confirmationRefusal = () => new experimental_PluginRpcRefusal({
    code: "forbidden", message: t("keepalive.settingCard.refused"),
  });

  function recordConfirmationRefusal(
    row: SettingConfirmationRow | undefined,
    via: "rpc" | "thread-card",
    action: unknown,
    reason?: "caller" | "token" | "expired" | "binding" | "state" | "action",
  ) {
    // Invalid RPC input is arbitrary data. Keep only the known action
    // names so it cannot put a confirmation key or a value into events.
    const knownAction = ["keep", "revert", "accept", "accepted", "reverted"].find((v) => v === action);
    store.recordTaskEvent("setting.confirm_refused", {
      setting: row?.setting ?? null, kind: row?.kind ?? null,
      via, action: knownAction ?? null, ...(reason ? { reason } : {}),
    }, now());
  }

  const settingCardRecord = (row: SettingConfirmationRow): SettingCardRecord => ({
    id: row.id, kind: row.kind, setting: row.setting,
    revision: row.revision, newHash: row.new_hash, state: row.state,
  });

  /** §51.4 п.2–3: closes the card of a finished record after the grace
   * period, unless the form has closed itself by then. */
  function scheduleSettingCardClose(id: number): void {
    const request = settingCardRequests.get(id);
    if (!request || request.graceTimer) return;
    request.graceTimer = setTimeout(() => request.controller.abort(), SETTING_CARD_CLOSE_GRACE_MS);
    request.graceTimer.unref?.();
  }

  /** §51.4 п.3: compares open cards with the registry. A card whose decision
   * is being applied, or is in its grace period, stays open. */
  function sweepSettingCards(): void {
    for (const [id, request] of [...settingCardRequests]) {
      if (request.graceTimer || settingDecisionsInFlight.has(id)) continue;
      const state = store.getSettingConfirmation(id)?.state;
      if (state === "superseded") request.controller.abort();
      else if (state !== "pending") scheduleSettingCardClose(id);
    }
  }

  function settleSettingCard(id: number, request: SettingCardRequest): void {
    request.settled = true;
    clearTimeout(request.graceTimer);
    settingCardRequests.delete(id);
    request.markClosed();
    if (!request.replacementWaiting) return;
    const next = store.undeliveredSettingCard(request.kind, request.setting);
    if (next) void deliverSettingCard(next);
  }

  /** Waits for the open card of an older record of the same setting. `false`
   * means it is still open: its closing will trigger the delivery. */
  async function previousSettingCardClosed(row: SettingConfirmationRow): Promise<boolean> {
    const previous = [...settingCardRequests.values()].find(
      (request) => request.kind === row.kind && request.setting === row.setting,
    );
    if (!previous) return true;
    if (previous.replacementWaiting) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      previous.closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SETTING_CARD_REPLACE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (previous.settled) return true;
    previous.replacementWaiting = true;
    return false;
  }

  /** §51.5–§51.6: one push per decision and one per expired card. It never
   * writes to the thread, because `threads.send` would start an agent turn. */
  async function pushSettingNotice(id: number): Promise<void> {
    const pushable = () => {
      const row = store.getSettingConfirmation(id);
      if (!row) return null;
      if (row.state === "kept" || row.state === "reverted") {
        return row.confirmed_line_at === null ? { row, notice: "confirmed" as const } : null;
      }
      return row.state === "pending" && row.card_expired_at !== null &&
          row.expired_push_at === null && !settingDecisionsInFlight.has(id)
        ? { row, notice: "expired" as const }
        : null;
    };
    let key: string | undefined;
    try {
      const due = pushable();
      if (!due) return;
      const dueKey = `${id}:${due.notice}`;
      const failedAt = settingPushFailedAt.get(dueKey);
      if (settingPushesInFlight.has(dueKey) ||
          (failedAt !== undefined && now() - failedAt < SETTING_PUSH_RETRY_MS)) return;
      key = dueKey;
      settingPushesInFlight.add(key);
      const threadId = due.row.card_thread_id ??
        await resolveAlertThreadId().catch(() => undefined);
      // The record may have been decided while the recipient was resolved.
      if (pushable()?.notice !== due.notice) return;
      const { setting, kind, state } = due.row;
      const action = kind === "exec" ? "accept" : state === "reverted" ? "revert" : "keep";
      const [title, body] = due.notice === "confirmed"
        ? [
            t("keepalive.settingCard.confirmedPushTitle"),
            t("keepalive.settingCard.confirmedLine", { setting, action: t(`keepalive.settingCard.${action}`) }),
          ]
        : [
            t("keepalive.settingCard.pendingPushTitle"),
            t("keepalive.settingCard.pendingPush", { setting }),
          ];
      await runChecked(
        bbCli,
        ["push-notifications", "send", "--title", title, "--body", body,
          ...(threadId ? ["--thread", threadId] : [])],
        { timeoutMs: 10_000 },
      );
      settingPushFailedAt.delete(key);
      if (due.notice === "confirmed") store.markSettingConfirmationLineDelivered(id, now());
      else store.markSettingExpiredPushDelivered(id, now());
    } catch (err) {
      if (isPluginDisposedError(err)) return;
      if (key) settingPushFailedAt.set(key, now());
      bb.log.warn(`orchestrator: setting confirmation push failed: ${describeError(err)}`);
    } finally {
      if (key) settingPushesInFlight.delete(key);
    }
  }

  async function deliverSettingCard(
    row: SettingConfirmationRow,
    target?: string,
    warnIfMissing = false,
  ): Promise<void> {
    if (settingCardsInFlight.has(row.id)) return;
    settingCardsInFlight.add(row.id);
    try {
      sweepSettingCards();
      if (!await previousSettingCardClosed(row)) return;
      const threadId = target ?? await resolveAlertThreadId();
      if (!threadId || store.isRoleDetached(threadId)) {
        if (warnIfMissing) {
          bb.log.warn(
            `orchestrator: cannot deliver critical setting alert card for ${row.setting}: no active orchestrator or coordinator thread found`,
          );
        }
        return;
      }
      const current = store.getSettingConfirmation(row.id);
      if (!current || current.state !== "pending" || current.card_delivered_at !== null) return;

      const setting = current.setting;
      const criticalSetting = setting as CriticalSetting;
      const poolSetting = isWorkerPoolSetting(criticalSetting);
      const projectConfig = isProjectConfigsSetting(criticalSetting);
      const versioned = poolSetting || projectConfig || isKeepAliveSetting(criticalSetting);
      const display = (value: string, limit: number) => value.length > limit ? value.slice(0, limit) + "…" : value;
      const title = current.kind === "exec"
        ? t("keepalive.settingCard.execTitle", { setting })
        : poolSetting
          ? t("pool.settingCard.title", { setting })
          : versioned
            ? t("keepalive.settingCard.title", { setting })
            : t("keepalive.settingCard.simpleTitle", {
                setting, oldValue: display(current.old_display, 40), newValue: display(current.new_display, 40),
              });
      const ref: SettingCardRef = {
        recordId: current.id, kind: current.kind, setting,
        revision: current.revision, newValueHash: current.new_hash,
      };
      const controller = new AbortController();
      const result = bb.ui.requestInput({
        threadId,
        rendererId: "orchestrator-settings-alert",
        title,
        payload: {
          cardVersion: 2,
          ...ref,
          ...(current.kind === "exec" ? {} : {
            source: "outside_menu",
            oldValue: display(current.old_display, 1200), newValue: display(current.new_display, 1200),
          }),
          ...(projectConfig ? {
            checksHash: current.checks_hash,
            untrustedProjects: JSON.parse(current.untrusted_projects ?? "[]") as string[],
          } : {}),
        },
        timeoutMs: SETTING_CARD_TIMEOUT_MS,
        // §51.3 п.4: the timeline row states what the registry says. The
        // submitted value has no effect on it.
        describeSubmission: () => {
          const record = store.getSettingConfirmation(ref.recordId);
          const outcome = settingCardOutcome(ref, record ? settingCardRecord(record) : null);
          return { title: t(`keepalive.settingCard.outcome.${outcome}`, { setting }) };
        },
      }, { signal: controller.signal });
      let markClosed = () => {};
      const closed = new Promise<void>((resolve) => { markClosed = resolve; });
      const request: SettingCardRequest = {
        controller, threadId, settled: false, kind: current.kind, setting,
        closed, markClosed, replacementWaiting: false,
      };
      settingCardRequests.set(current.id, request);
      const deliveredAt = now();
      store.markSettingCardDelivered(row.id, threadId, deliveredAt);
      void result.then((outcome) => {
        if (outcome.outcome === "cancelled") {
          if (outcome.reason === "thread-deleted") store.retrySettingCard(row.id, threadId, deliveredAt);
          if (outcome.reason === "timeout") {
            store.markSettingCardExpired(row.id, now());
            void pushSettingNotice(row.id);
          }
          return;
        }
        const value = outcome.value;
        const action = value && typeof value === "object" && !Array.isArray(value) ? value.action : null;
        if (action === "keep" || action === "accepted" || action === "revert" || action === "reverted") {
          recordConfirmationRefusal(current, "thread-card", action);
        } else if (action === "dismiss") {
          // Only the card from before PLUG-581 sends this value: the window
          // still runs the old UI bundle.
          store.recordTaskEvent("setting.card_legacy_renderer", { setting, kind: current.kind }, now());
        }
      }).catch((e) => {
        if (isPluginDisposedError(e)) return;
        store.retrySettingCard(row.id, threadId, deliveredAt);
        bb.log.warn(`orchestrator: settings alert interaction failed for ${setting}`);
      }).finally(() => settleSettingCard(current.id, request)).catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(`orchestrator: settings alert cleanup failed for ${setting}: ${describeError(e)}`);
      });
    } catch (err) {
      if (isPluginDisposedError(err)) return;
      bb.log.warn(`orchestrator: setting confirmation delivery failed for ${row.setting}: ${describeError(err)}`);
    } finally {
      settingCardsInFlight.delete(row.id);
    }
  }

  async function reconcileSettingConfirmations(): Promise<void> {
    sweepSettingCards();
    const pushes = store.undeliveredSettingPushes();
    const cards = store.undeliveredSettingCards();
    // Independent queues: a slow push must not delay a card.
    await Promise.all([
      (async () => {
        for (const row of pushes) await pushSettingNotice(row.id);
      })(),
      (async () => {
        if (!cards.length) return;
        const target = await resolveAlertThreadId();
        if (!target) return;
        for (const row of cards) await deliverSettingCard(row, target);
      })(),
    ]);
  }

  async function createCriticalSettingAlertCard(
    setting: CriticalSetting,
    oldValue: unknown,
    newValue: unknown,
    revision?: number,
    extra?: { checksHash?: string; untrustedProjects?: string[] },
  ): Promise<void> {
    const oldDisplay = String(oldValue ?? "");
    const newDisplay = String(newValue ?? "");
    const projectConfigs = isProjectConfigsSetting(setting);
    const versioned = projectConfigs || isKeepAliveSetting(setting) || isWorkerPoolSetting(setting);
    const parsed = projectConfigs ? parseProjectConfigsForRaw(newDisplay) : null;
    const id = store.recordSettingConfirmation({
      kind: "critical", setting,
      revision: versioned ? (revision ?? bumpSettingRevision(setting)) : 0,
      oldDisplay, newDisplay,
      oldHash: settingValueHash(oldDisplay), newHash: settingValueHash(newDisplay),
      ...(parsed ? {
        checksHash: extra?.checksHash ?? projectChecksHash(validProjectChecksMap(parsed)),
        untrustedProjects: extra?.untrustedProjects ?? listUntrustedCheckProjects(parsed, readAcceptedProjectChecks()),
      } : {}),
      at: now(),
    });
    await deliverSettingCard(store.getSettingConfirmation(id)!, undefined, true);
  }

  async function applySettingDecision(
    row: SettingConfirmationRow, action: SettingDecision, activeAgentTurns: number | null,
  ) {
    const stale = (currentRevision: number) => {
      const at = now();
      store.inTransaction(() => {
        store.resolveSettingConfirmation(row.id, "stale", at);
        store.recordTaskEvent("setting.card_stale", {
          setting: row.setting, cardRevision: row.revision, currentRevision, action,
        }, at);
      });
      return { ok: false as const, reason: "stale" as const };
    };
    const confirmed = (currentRevision: number, allowSupersededRevert = false) => {
      const at = now();
      const updated = store.inTransaction(() => {
        const changed = store.resolveSettingConfirmation(
          row.id,
          action === "revert" ? "reverted" : "kept",
          at,
          { allowSupersededRevert },
        );
        if (!changed) {
          store.resolveSettingConfirmation(row.id, "stale", at);
          store.recordTaskEvent("setting.card_stale", {
            setting: row.setting, cardRevision: row.revision, currentRevision, action,
          }, at);
          return false;
        }
        store.recordTaskEvent("setting.confirmed", {
          setting: row.setting, kind: row.kind, action, recordId: row.id,
          via: "rpc-client", activeAgentTurns,
        }, at);
        return true;
      });
      return updated
        ? { ok: true as const }
        : { ok: false as const, reason: "stale" as const };
    };
    if (store.getSettingConfirmation(row.id)?.state !== "pending") return stale(row.revision);
    if (row.kind === "exec") {
      if (execSettingSnapshotHash(store, row.setting) !== row.new_hash) return stale(0);
      return confirmed(0);
    }

    const setting = row.setting as CriticalSetting;
    const fresh = await settings.get();
    const fallback = setting === "workGraph" ? "off" : "";
    const currentValue = String((fresh as Record<string, unknown>)[setting] ?? fallback);
    const currentRevision = settingRevision(setting);
    const projectConfigs = isProjectConfigsSetting(setting);
    const checks = projectConfigs && action === "keep"
      ? validProjectChecksMap(parseProjectConfigsForRaw(currentValue))
      : null;
    if (store.getSettingConfirmation(row.id)?.state !== "pending" ||
        (checks
          ? projectChecksHash(checks) !== row.checks_hash
          : currentRevision !== row.revision || settingValueHash(currentValue) !== row.new_hash)) {
      return stale(currentRevision);
    }
    let allowSupersededRevert = false;
    if (action === "keep") {
      if (checks) writeAcceptedProjectChecks(checks);
      if (isWorkerPoolSetting(setting)) {
        store.metaSet(settingAcceptedMetaKey(setting), currentValue);
        workerPoolHealth?.reloadConfig();
        if (workerPoolHealth?.getConfig().enabled) workerPoolHealth.startPolling();
        else workerPoolHealth?.stopPolling();
      }
    } else {
      revertIntents.add(setting);
      if (projectConfigs) {
        projectConfigsRevertCreatedFollowUp = false;
        recordMenuIntent(setting, 10_000, row.old_display, { revert: true });
      } else {
        recordMenuIntent(setting);
      }
      try {
        await settings.experimental_set({
          [setting]: row.old_display || (setting === "workGraph" ? "off" : null),
        });
        if (projectConfigs || isKeepAliveSetting(setting)) {
          (currentSettings as Record<string, unknown>)[setting] = row.old_display;
        }
        allowSupersededRevert = projectConfigs && projectConfigsRevertCreatedFollowUp;
      } finally {
        revertIntents.delete(setting);
        if (projectConfigs) projectConfigsRevertCreatedFollowUp = false;
      }
    }
    return confirmed(settingRevision(setting), allowSupersededRevert);
  }

  async function countActiveAgentTurns(): Promise<number | null> {
    let count = 0;
    try {
      for (let offset = 0; offset < 1000; offset += 100) {
        const threads = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 100, offset });
        count += threads.filter((thread) =>
          thread.archivedAt == null && (thread.status === "active" || thread.status === "starting"),
        ).length;
        if (threads.length < 100) break;
      }
      return count;
    } catch {
      return null;
    }
  }
  /** §18.1 (PLUG-247a): the selected language and its translator.
   * `t` is a STABLE forwarding wrapper — deps objects capture it once,
   * a `language` change only rebinds `currentT`, and every later call
   * picks up the new language. Missing keys fall back to English with
   * a one-time warning each. */
  let lang = resolveLang(currentSettings.language);
  let currentT = createT(lang, (m) => bb.log.warn(m));
  const t: T = Object.assign(
    (key: string, params?: Params) => currentT(key, params),
    { get lang() { return currentT.lang; } },
  );

  /** §17.1 r26 (PLUG-211 Б2): plugin ids continuing a human chat —
   * comma/space-separated in the `userThreadPlugins` setting. */
  const userPlugins = (): readonly string[] =>
    (
      currentSettings.userThreadPlugins ??
      DEFAULT_USER_THREAD_PLUGINS.join(" ")
    )
      .split(/[\s,]+/)
      .filter(Boolean);

  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const store = new DelegationStore(db);
  migrateExecSettingConfirmations(store, now());
  // §35.7 п.2 (PLUG-509): top-level message.dispatched listener records the
  // owner's latest live visible root thread for global critical alert routing,
  // and keeps Class A keepalive_state.last_human_turn_at in sync.
  let ownerDispatchSeq = 0;
  let appliedOwnerDispatchSeq = 0;
  bb.events.on("message.dispatched", ({ entry }) => {
    if (pluginDisposed) return;
    if (!isRealOwnerDispatchedEntry(entry)) return;
    const threadId = entry.threadId.trim();
    try {
      if (store.isRoleDetached(threadId)) return;
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      throw e;
    }
    const seq = ++ownerDispatchSeq;
    const at = now();
    void bb.sdk.threads
      .get({ threadId })
      .then((dto) => {
        if (seq < appliedOwnerDispatchSeq) return;
        if (store.isRoleDetached(threadId)) return;
        const allowOwnRootOrchestrator =
          resolveLocalRootRole(store, threadId) === "orchestrator";
        if (
          !isVisibleRootDto(dto as KeepAliveThreadDto | null | undefined, {
            allowOwnRootOrchestrator,
            allowHandoffSuccessor: store.handoffInherited(threadId),
          })
        ) {
          return;
        }
        appliedOwnerDispatchSeq = seq;
        store.metaSet("last_owner_thread_id", threadId);
        store.metaSet("last_owner_message_at", String(at));
        const existingKa = store.keepAliveGet(threadId);
        if (existingKa && isClassARole(existingKa.role)) {
          store.keepAliveUpsert(
            {
              thread_id: threadId,
              last_human_turn_at: Math.max(existingKa.last_human_turn_at ?? 0, at),
            },
            at,
          );
        }
      })
      .catch(() => {
        // best-effort: thread missing or transient read failure
      });
  });
  if (store.metaGet("workerpool_accepted:workerPool") === undefined) {
    const rawPool = currentSettings.workerPool ?? "";
    store.metaSet(
      "workerpool_accepted:workerPool",
      rawPool.trim() ? rawPool : WORKER_POOL_DEFAULT_ACCEPTED_JSON,
    );
  }
  if (store.metaGet("workerpool_accepted:allowRemoteWorkers") === undefined) {
    const rawAllow = currentSettings.allowRemoteWorkers ?? "";
    store.metaSet(
      "workerpool_accepted:allowRemoteWorkers",
      rawAllow.trim() ? rawAllow : ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON,
    );
  }
  let workerPoolHostClient: WorkerPoolHostClient | null = null;
  if (deps.workerPoolHostClient !== undefined) {
    workerPoolHostClient = deps.workerPoolHostClient;
  } else {
    try {
      const hostsApi = (bb as unknown as {
        hosts?: {
          experimental_client?: (args: {
            contract: typeof workerPoolHostContract;
          }) => WorkerPoolHostClient;
        };
      }).hosts;
      if (typeof hostsApi?.experimental_client === "function") {
        workerPoolHostClient = hostsApi.experimental_client({
          contract: workerPoolHostContract,
        });
      }
    } catch (e) {
      bb.log.warn(
        `orchestrator: bb.hosts.experimental_client unavailable: ${describeError(e)}`,
      );
      workerPoolHostClient = null;
    }
  }
  const workerPoolHealth = new WorkerPoolHealth({
    hostClient: workerPoolHostClient,
    readAcceptedPoolRaw: () => store.metaGet("workerpool_accepted:workerPool"),
    readAcceptedAllowRaw: () =>
      store.metaGet("workerpool_accepted:allowRemoteWorkers"),
    readCurrentSettingsRaw: () => ({
      workerPool: currentSettings.workerPool ?? "",
      allowRemoteWorkers: currentSettings.allowRemoteWorkers ?? "",
    }),
    listActiveRemoteDelegations: () => store.listActiveRemoteDelegations(),
    recordEvent: (kind, payload) => {
      store.recordTaskEvent(kind, payload, now());
    },
    ...(deps.workerPoolMonotonicNowMs
      ? { monotonicNowMs: deps.workerPoolMonotonicNowMs }
      : {}),
    log: bb.log,
  });
  workerPoolHealth.syncActiveDelegations(store.listActiveRemoteDelegations());
  let pluginDisposed = false;
  // §8.2 п.3 (PLUG-487): event-driven drainage of `remote_cleanup_queue` when a
  // worker transitions from cooldown/initial state into `healthy` or `busy`
  // (runs independently of `janitor` settings).
  const unsubscribeNodeHealthy = workerPoolHealth.onNodeHealthy(({ hostId }) => {
    if (pluginDisposed) return;
    const at = now();
    try {
      store.resetRemoteCleanupRetryForHost(hostId, at);
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      throw e;
    }
    void drainRemoteCleanupQueue({
      store,
      workerPoolHealth,
      hostId,
      now: at,
      recordEvent: (kind, payload) => store.recordTaskEvent(kind, payload, now()),
      log: bb.log,
    }).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(
        `orchestrator: onNodeHealthy remote_cleanup_queue drain for ${hostId}: ${describeError(e)}`,
      );
    });
  });
  // §8.2 п.4 (PLUG-487): immediately purge queued cleanups for a deleted BB host.
  bb.events.on("experimental_host.deleted", ({ host }) => {
    if (pluginDisposed) return;
    if (host?.id) {
      try {
        store.deleteRemoteCleanupByHost(host.id);
      } catch (e) {
        if (isPluginDisposedError(e)) return;
        throw e;
      }
    }
  });
  if (workerPoolHealth.getConfig().enabled) {
    workerPoolHealth.startPolling();
  }
  // §48.5 п.1: сброс interaction_id ждущих задач, commandRunner.recover(),
  // recoverLiveCopiesAtStartup и reclaimOrphanBootstrapScanDirs перенесены в
  // первый start() службы, чтобы кандидат при загрузке не трогал работу старого экземпляра.
  // §24.3: verify installed build matches repo code at startup
  verifyInstalledBuild().then((buildCheck) => {
    if (buildCheck.outcome !== "MATCH") {
      bb.log.warn(`orchestrator: installed build check [${buildCheck.outcome}]: ${buildCheck.details}`);
    } else {
      bb.log.info?.(`orchestrator: installed build matches code (${buildCheck.expectedCommit?.slice(0, 8)})`);
    }
  }).catch(() => {});
  const janitorStore = new JanitorStore(db);
  const worktreeStore = new CoordinatorWorktreeStore(db);
  const enqueue = createDelegateQueue();
  const positiveInt = (v: string | undefined, dflt: number): number => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 ? n : dflt;
  };
  // §18.2 (PLUG-245) + §48.5 п.1: общий запускатель журнальных команд;
  // recover() выполняется однократно при первом start() службы.
  // §18.5 (PLUG-246): хуки событий — разбор настройки `eventHooks`;
  // сопоставление — синхронно внутри транзакции перехода, поэтому
  // провайдер отдаёт последний разобранный список.
  let hooksLoad = parseEventHooks(currentSettings.eventHooks ?? "", t);
  for (const e of hooksLoad.errors) {
    bb.log.warn(`orchestrator eventHooks: ${e.path}: ${e.message}`);
  }
  // §18.5 (ревью Б2): ошибка разбора eventHooks — хуки не запускаются
  // вовсе (действующий список пуст, события в `events` пишутся всё
  // равно).
  store.eventHooksProvider = () => ({
    hooks: effectiveHooks(hooksLoad),
    cwd: pluginDataDir(),
  });
  const commandRunner = createCommandRunner({
    store,
    maxConcurrent: () =>
      positiveInt(currentSettings.maxConcurrentCommands, 4),
    warn: (m) => bb.log.warn(m),
    t,
    now,
    // §18.5 notifyOnFail: строка координатору на серию сбоев хука.
    onFinish: (row, status, _code, tail) => {
      try {
        onHookRunFinished(
          {
            store,
            send: async (threadId, text) => {
              if (store.isRoleDetached(threadId)) return;
              await sendToThread({
                threadId,
                mode: "queue-if-active",
                input: [
                  { type: "text", text: `[orchestrator] ${text}`, mentions: [] },
                ],
              });
            },
            warn: (m) => bb.log.warn(m),
            t,
          },
          row,
          status,
          tail,
        );
      } catch (e) {
        if (isPluginDisposedError(e)) return;
        throw e;
      }
    },
  });

  // The probes behind the §3 executor heuristics; one implementation for
  // `configure`, `delegate`, and the CLI caller check.
  const probes: ExecutorProbes = {
    delegationByThreadId: (threadId) => store.byThreadId(threadId),
    hasFreshDispatching: (freshSince, scope) =>
      store.hasFreshDispatching(freshSince, scope),
    roleByThreadId: (threadId) => store.threadRole(threadId)?.role,
    // §17.1 r26 (PLUG-211 Б1): the configure-time lazy rewrite of a
    // stale `orchestrator` row on a plugin-born thread.
    writeRole: (threadId, role) =>
      store.setThreadRole(threadId, role, "hook"),
    // §17.1 r26 (PLUG-211 Б2): plugins continuing a human chat.
    userThreadPlugins: () => userPlugins(),
    // §19.3.6 (r33): the old/new cutoff for the §3 fallback criterion.
    threadCreatedAt: (threadId) => store.threadCreatedAt(threadId),
    r33Mark: () => Number(store.metaGet("migration-r33")) || undefined,
    // §39.2 Trap B (PLUG-510): preserve auto-spawned root coordinators.
    roleSourceByThreadId: (threadId) => store.threadRole(threadId)?.source,
    handoffInherited: (threadId) => store.handoffInherited(threadId),
    helperByThreadId: (threadId) => store.helperByThreadId(threadId),
    // custom-roles §6 п.1 (PLUG-539): the pack binding and its revision.
    threadRolePack: (threadId) => store.threadRolePack(threadId),
    rolePackRevision: (rev) => store.rolePackRevision(rev),
    log: (m) => bb.log.warn(m),
  };

  // §19.3 (r33) + §41.9 п.3 (PLUG-533): the configurable default — `executor`
  // when unset, `none` allowed; an INVALID global value is `undefined` — the
  // needs-configuration state (no role is written, the journal warns).
  const globalDefaultRole = (): RoleId | "none" | RolePackTokenString | undefined => {
    const v = currentSettings.defaultRole;
    if (v === undefined || v === "") return "executor";
    if (v === NO_ROLE) return NO_ROLE;
    // custom-roles §7.3 (PLUG-539): a syntactically valid pack token is
    // valid; it resolves (or falls back to executor) at decision time.
    if (isRolePackToken(v)) return v;
    return isRoleId(v) && v !== "helper" && v !== "release-auditor"
      ? v
      : undefined;
  };
  const defaultRole = (projectId?: string | null): RoleId | "none" | RolePackTokenString | undefined => {
    if (typeof projectId === "string" && projectId.trim()) {
      return projectBehavior(projectId).defaultRole;
    }
    return globalDefaultRole();
  };

  // §13.2 п.1-2: the role decision's read side — synchronous SQLite only,
  // the `message.dispatch` hook may not call out anywhere.
  const roleProbes: RoleDecisionProbes = {
    threadRole: (threadId) => store.threadRole(threadId),
    pendingRole: (projectId) => store.pendingRole(projectId),
    // custom-roles §8 п.2 (PLUG-539): pack-aware reads (sync SQLite only).
    pendingRoleRow: (projectId) => store.pendingRoleRow(projectId),
    rolePackRevision: (rev) => store.rolePackRevision(rev),
    resolveRolePack: (token, projectId) => resolveRolePack(store, token, projectId),
    log: (m) => bb.log.warn(m),
    activeDelegationByTaskKey: (taskKey) =>
      store.activeByTaskKey(taskKey),
    // §16.7, §41.7: level→role map (project effective policy with global fallback) +
    // "invalid policy → root chat gets no role".
    policy: (projectId?: string | null) => policyForProject(projectId),
    // §17.1 r26 (PLUG-211 Б2): plugins continuing a human chat.
    userThreadPlugins: () => userPlugins(),
    // §19.3-19.5 (r33): configured default, helper titles, the foreign
    // children opt-in, and the configure-time age probe.
    defaultRole,
    helperById: (id) => store.helper(id),
    // §19.5: the allowlist of origin plugin ids; a legacy boolean
    // `true` keeps working as allow-all.
    allowForeignChildren: (pluginId) => {
      const v = currentSettings.allowForeignChildren;
      if ((v as unknown) === true) return true;
      if (pluginId === null) return false;
      const list = String(v ?? "")
        .split(/[\s,]+/)
        .filter(Boolean);
      return list.includes(pluginId) || list.includes("*");
    },
    noteThreadSeen: (...args) => store.noteThreadSeen(...args),
    byThreadId: (id) => store.byThreadId(id),
    helperByThreadId: (id) => store.helperByThreadId(id),
    threadFacts: (id) => store.threadFacts(id),
  };

  // §17.1 r26 (PLUG-211 Б1): one-time rewrite — hook-decided
  // `orchestrator` rows on plugin-born threads outside
  // `userThreadPlugins` become `none`; `configure`'s lazy fix covers
  // what this pass cannot reach.
  const ROLE_MIGRATION_KEY = "role-migration-r26";
  if (store.metaGet(ROLE_MIGRATION_KEY) === undefined) {
    void migratePluginThreadRoles(store, {
      threadOriginPluginId: async (threadId) =>
        (await bb.sdk.threads.get({ threadId })).originPluginId,
      userThreadPlugins: userPlugins(),
      log: bb.log,
    })
      .then((moved) => {
        if (moved > 0) {
          bb.log.info(
            `orchestrator: role migration r26 rewrote ${moved} thread_roles`,
          );
        }
        store.metaSet(ROLE_MIGRATION_KEY, "1");
      })
      .catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(`orchestrator: role migration r26: ${describeError(e)}`);
      });
  }

  /**
   * Load + validate the configured policy. The structural parse never
   * touches the CLI; rule 2's preset-existence check (`bb tasks preset
   * list`) runs only when `checkPresets` — at `policy validate`, at each
   * delegate, and in the background on the §2 schedule. An unreadable
   * preset list degrades to a warning so a CLI hiccup cannot make a good
   * policy look invalid (§2).
   */
  // §18.6 + §41.9 п.4: handoffPath — одна строка ≤ 256 символов; невалидное
  // значение игнорируется (действует умолчание) и видно в status.
  const globalHandoffPath = (): string => {
    const p = currentSettings.handoffPath?.trim();
    return p && !handoffPathError(p) ? p : DEFAULT_HANDOFF_PATH;
  };
  const handoffPath = (projectId?: string | null): string => {
    if (typeof projectId === "string" && projectId.trim()) {
      return projectBehavior(projectId).handoffPath;
    }
    return globalHandoffPath();
  };

  // §18.6 (PLUG-249) + §41.9 п.5: parse global `roleTexts` and `helpers` before
  // `parseProjectConfigs` so per-project budget & behavior resolution always see them.
  const parseRoleTextsNow = (policyForReview?: Policy | null) =>
    parseRoleTexts(currentSettings.roleTexts ?? "", {
      handoffPath: globalHandoffPath(),
      reviewLevel: reviewLevelName(
        policyForReview !== undefined ? policyForReview : policyLoad?.policy,
      ),
      t,
      approvalMode: globalApprovalMode(),
    });
  const initialGlobalPolicy = parsePolicy(
    currentSettings.policy ?? "",
    undefined,
    undefined,
    t,
  );
  let roleTextsLoad = parseRoleTextsNow(initialGlobalPolicy.policy);
  for (const e of roleTextsLoad.errors) {
    bb.log.warn(`orchestrator roleTexts: ${e.path}: ${e.message}`);
  }
  let helpersLoad = parseHelpersSettings(
    currentSettings.helpers ?? "",
    t,
  );
  for (const e of helpersLoad.errors) {
    bb.log.warn(`orchestrator helpers: ${e.path}: ${e.message}`);
  }

  let cachedProjectConfigsKey = "";
  let cachedProjectConfigs: ParsedProjectConfigs | null = null;
  let presetCheckedProjectConfigsKey = "";
  let presetCheckedProjectConfigs: ParsedProjectConfigs | null = null;
  let lastLoggedProjectConfigsKey = "";
  let untrustedChecksLoggedKey = "";
  let untrustedChecksLoggedPids = new Set<string>();

  const projectConfigsCacheKey = (): string =>
    `${currentSettings.policy ?? ""}\0${currentSettings.projectConfigs ?? ""}\0${currentSettings.handoffPath ?? ""}\0${currentSettings.approvalMode ?? ""}\0${currentSettings.roleTexts ?? ""}`;

  const buildParsedProjectConfigs = (
    globalLoad: PolicyLoad,
    opts?: {
      knownPresets?: ReadonlySet<string>;
      presetDetails?: ReadonlyMap<string, PresetDetail>;
      knownProjectIds?: ReadonlySet<string>;
      rawOverride?: string;
    },
  ): ParsedProjectConfigs =>
    parseProjectConfigs(
      opts?.rawOverride ?? (currentSettings.projectConfigs ?? ""),
      globalLoad,
      {
        globalRawText: currentSettings.policy ?? "",
        knownPresets: opts?.knownPresets,
        presetDetails: opts?.presetDetails,
        knownProjectIds: opts?.knownProjectIds,
        t,
        handoffPath: globalHandoffPath(),
        approvalMode: globalApprovalMode(),
        globalRoleTexts: roleTextsLoad.texts,
      },
    );

  const parseProjectConfigsForRaw = (raw: string): ParsedProjectConfigs => {
    const baseGlobal = parsePolicy(
      currentSettings.policy ?? "",
      undefined,
      undefined,
      t,
    );
    return buildParsedProjectConfigs(baseGlobal, { rawOverride: raw });
  };

  const getParsedProjectConfigs = (): ParsedProjectConfigs => {
    const key = projectConfigsCacheKey();
    if (
      presetCheckedProjectConfigs &&
      presetCheckedProjectConfigsKey === key
    ) {
      return presetCheckedProjectConfigs;
    }
    if (cachedProjectConfigs && cachedProjectConfigsKey === key) {
      return cachedProjectConfigs;
    }
    const baseGlobal = parsePolicy(
      currentSettings.policy ?? "",
      undefined,
      undefined,
      t,
    );
    cachedProjectConfigs = buildParsedProjectConfigs(baseGlobal);
    cachedProjectConfigsKey = key;
    if (lastLoggedProjectConfigsKey !== key) {
      lastLoggedProjectConfigsKey = key;
      for (const e of cachedProjectConfigs.layerErrors) {
        bb.log.warn(`orchestrator projectConfigs: ${e.path}: ${e.message}`);
      }
    }
    return cachedProjectConfigs;
  };

  const projectBehavior = (
    projectId: string | null | undefined,
  ): ProjectBehavior =>
    resolveProjectBehavior(getParsedProjectConfigs(), projectId, {
      approvalMode: globalApprovalMode(),
      defaultRole: globalDefaultRole(),
      roleTexts: roleTextsLoad.texts,
      gitInstructions: currentSettings.gitInstructions,
      handoffPath: globalHandoffPath(),
      mergeAutofix: currentSettings.mergeAutofix === true,
      helpers: helpersLoad.config,
    });

  const logUntrustedProjectChecksOnce = (pid: string): void => {
    const key = `${currentSettings.policy ?? ""}\0${currentSettings.projectConfigs ?? ""}\0${store.metaGet(ACCEPTED_PROJECT_CHECKS_KEY) ?? ""}`;
    if (untrustedChecksLoggedKey !== key) {
      untrustedChecksLoggedKey = key;
      untrustedChecksLoggedPids = new Set<string>();
    }
    if (!untrustedChecksLoggedPids.has(pid)) {
      untrustedChecksLoggedPids.add(pid);
      bb.log.warn(
        `orchestrator projectConfigs: ${pid}: policy.checks.commands not confirmed by owner; using last accepted commands`,
      );
    }
  };

  /** §41.9 п.9: resolve effective project policy and enforce owner-accepted `policy.checks.commands`. */
  const resolveTrustedProjectPolicy = (
    parsed: ParsedProjectConfigs,
    projectId: string | null | undefined,
  ): ProjectPolicyLoad => {
    const resolved = resolveProjectPolicyFromParsed(parsed, projectId);
    if (!resolved.policy || !resolved.projectId) return resolved;
    const entry = parsed.projects.get(resolved.projectId);
    if (!entry) return resolved;
    const accepted = readAcceptedProjectChecks();
    if (accepted === null) return resolved;
    if (isProjectChecksUntrusted(entry, accepted, resolved.projectId)) {
      logUntrustedProjectChecksOnce(resolved.projectId);
    }
    return applyAcceptedProjectChecks(
      resolved,
      entry,
      accepted,
      parsed.globalLoad.policy,
    );
  };

  const hasAnyCoordinatorFailoverEnabled = (): boolean => {
    const parsed = getParsedProjectConfigs();
    if (parsed.globalLoad.policy?.coordinatorFailover?.enabled) return true;
    for (const entry of parsed.projects.values()) {
      if (entry.load.policy?.coordinatorFailover?.enabled) return true;
    }
    return false;
  };

  /** §59.5 п.3: a policy that failed to parse may be the one enabling the
   * failover — the epoch must outlive the repair. */
  const hasBrokenFailoverPolicy = (): boolean => {
    const parsed = getParsedProjectConfigs();
    return parsed.globalLoad.policy === null || !parsed.valid ||
      [...parsed.projects.values()].some((entry) => entry.load.policy === null);
  };

  const hasAnyCoordinatorWatchdogEnabled = (): boolean => {
    const parsed = getParsedProjectConfigs();
    if (parsed.globalLoad.policy?.timing?.coordinatorWatchdogEnabled !== false) {
      return true;
    }
    for (const entry of parsed.projects.values()) {
      if (entry.load.policy?.timing?.coordinatorWatchdogEnabled === true) {
        return true;
      }
    }
    return false;
  };

  let runQueueWarnedInvalidProjects = new Set<string>();
  let runQueueWarnedRevisionKey = "";
  const getRunQueueWarnedInvalidProjects = (): Set<string> => {
    const key = projectConfigsCacheKey();
    if (runQueueWarnedRevisionKey !== key) {
      runQueueWarnedRevisionKey = key;
      runQueueWarnedInvalidProjects = new Set<string>();
    }
    return runQueueWarnedInvalidProjects;
  };

  const currentRoutePolicy = () => getParsedProjectConfigs().globalLoad;

  /** §41.7 + §41.9 п.9: sync effective policy for a project; falls back to global policy
   * when a project's layer is invalid (timers/timeout resolver keep running). */
  const policyForProject = (projectId: string | null | undefined): Policy | null => {
    const parsed = getParsedProjectConfigs();
    const resolved = resolveTrustedProjectPolicy(parsed, projectId);
    return resolved.policy ?? parsed.globalLoad.policy;
  };

  /** §41.4 п.2 + §41.9 п.9: strict sync effective policy for admission/dispatch gates;
   * returns `null` when the project's own layer is invalid (fail-closed). */
  const strictPolicyForProject = (
    projectId: string | null | undefined,
  ): Policy | null =>
    resolveTrustedProjectPolicy(getParsedProjectConfigs(), projectId).policy;

  const readPresetCatalog = async (): Promise<{
    knownPresets?: Set<string>;
    presetDetails?: Map<string, PresetDetail>;
    presetWarning?: string;
  }> => {
    try {
      const res = await runJson<{ presets?: PresetListEntry[] }>(
        bbCli,
        ["tasks", "preset", "list", "--json"],
        { timeoutMs: 15_000 },
      );
      const knownPresets = new Set(
        (res.presets ?? []).flatMap((p) =>
          [p.name, p.id].filter((x): x is string => typeof x === "string"),
        ),
      );
      const presetDetails = new Map(
        (res.presets ?? []).flatMap((p) =>
          [p.name, p.id]
            .filter((x): x is string => typeof x === "string")
            .map(
              (key) =>
                [
                  key,
                  {
                    environmentKind: p.environmentKind ?? null,
                    baseBranch: p.baseBranch ?? null,
                    providerId: p.providerId ?? null,
                  },
                ] as const,
            ),
        ),
      );
      return { knownPresets, presetDetails };
    } catch (e) {
      return { presetWarning: `preset check skipped: ${describeError(e)}` };
    }
  };

  const loadParsedProjectConfigs = async (
    checkPresets = false,
    knownProjectIds?: ReadonlySet<string>,
  ): Promise<ParsedProjectConfigs> => {
    if (!checkPresets && !knownProjectIds) return getParsedProjectConfigs();
    const key = projectConfigsCacheKey();
    const catalog = checkPresets ? await readPresetCatalog() : {};
    const baseGlobal = parsePolicy(
      currentSettings.policy ?? "",
      catalog.knownPresets,
      catalog.presetDetails,
      t,
    );
    if (catalog.presetWarning) {
      baseGlobal.warnings.push({ path: "policy", message: catalog.presetWarning });
    }
    const parsed = buildParsedProjectConfigs(baseGlobal, {
      knownPresets: catalog.knownPresets,
      presetDetails: catalog.presetDetails,
      knownProjectIds,
    });
    if (checkPresets && !knownProjectIds) {
      presetCheckedProjectConfigs = parsed;
      presetCheckedProjectConfigsKey = key;
    }
    return parsed;
  };

  const loadPolicy = async (checkPresets = false): Promise<PolicyLoad> => {
    const parsed = await loadParsedProjectConfigs(checkPresets);
    return parsed.globalLoad;
  };

  const loadPolicyForProject = async (
    projectId: string | null | undefined,
    checkPresets = false,
  ): Promise<ProjectPolicyLoad> => {
    const parsed = await loadParsedProjectConfigs(checkPresets);
    return resolveTrustedProjectPolicy(parsed, projectId);
  };

  // Structural validation only — nothing may block plugin load on the CLI.
  let policyLoad = getParsedProjectConfigs().globalLoad;
  noteCoordinatorFailoverPolicy(
    store,
    policyLoad.policy,
    now(),
    hasAnyCoordinatorFailoverEnabled(),
    hasBrokenFailoverPolicy(),
  );
  store.setNodeTimeoutResolver((node, projectId) =>
    getNodeTimeoutSeconds(policyForProject(projectId), node),
  );
  const loadReleaseSettings = (): ReleaseConfigLoad => {
    const release = parseReleaseConfig(currentSettings.release ?? "", t);
    for (const w of release.warnings) {
      bb.log.warn(`orchestrator release config: ${w.path}: ${w.message}`);
    }
    return release;
  };
  let releaseConfig = loadReleaseSettings();
  /** §18.6 + §41.9 п.4: эффективный текст роли — тело + слитые roleTexts + обязательный
   * хвост; {handoff}, {review} и approvalMode — по проекту треда с фоллбэком на глобальные. */
  const roleTextFor = (id: RoleId, projectId?: string | null): string => {
    const behavior =
      typeof projectId === "string" && projectId.trim()
        ? projectBehavior(projectId)
        : null;
    const effPolicy =
      typeof projectId === "string" && projectId.trim()
        ? policyForProject(projectId)
        : policyLoad.policy;
    const opts = {
      handoffPath: behavior ? behavior.handoffPath : globalHandoffPath(),
      reviewLevel: reviewLevelName(effPolicy),
      approvalMode: behavior ? behavior.approvalMode : globalApprovalMode(),
    };
    const texts = behavior ? behavior.roleTexts : roleTextsLoad.texts;
    const extra =
      id === "release-auditor" || id === "helper" || id === "researcher"
        ? undefined
        : (texts as Record<string, string | undefined>)[id];
    const text = roleInstructions(id, { extra, ...opts, t });
    // Подстановки могли вырасти уже после разбора (смена политики,
    // handoffPath) — текст за пределом 2500 теряет дополнение, чтобы
    // обязательный хвост не обрезался лимитом SDK (роль+правило ≤ 4096).
    return extra && text.length > ROLE_INSTRUCTIONS_MAX
      ? roleInstructions(id, { ...opts, t })
      : text;
  };
  const janitorConfig = (): JanitorConfigLoad =>
    parseJanitorConfig(currentSettings.janitor ?? "");
  {
    const l = janitorConfig();
    for (const e of l.errors) {
      bb.log.warn(`orchestrator janitor: ${e.path}: ${e.message}`);
    }
  }
  /**
   * §2 (rev 13): the background preset check runs at most once per ten
   * minutes, only when the policy text changed since the last check or
   * delegations are active — and outside the `delegate` queue, so a slow
   * `bb tasks preset list` cannot stall dispatches.
   */
  const PRESET_CHECK_INTERVAL_MS = 10 * 60 * 1000;
  let lastPresetCheckAt = 0;
  let lastPresetCheckPolicy: string | undefined;
  let presetCheckInFlight = false;
  const maybeCheckPresets = () => {
    const text = `${currentSettings.policy ?? ""}\0${currentSettings.projectConfigs ?? ""}`;
    const due =
      !presetCheckInFlight &&
      now() - lastPresetCheckAt >= PRESET_CHECK_INTERVAL_MS &&
      (lastPresetCheckPolicy !== text || store.activeCount() > 0);
    if (!due) return;
    presetCheckInFlight = true;
    lastPresetCheckAt = now();
    lastPresetCheckPolicy = text;
    void loadParsedProjectConfigs(true)
      .then((parsed) => {
        policyLoad = parsed.globalLoad;
        void publicEgressRuntime.syncPolicy(policyLoad.policy).catch(() => undefined);
        for (const w of parsed.globalLoad.warnings) {
          bb.log.warn(`orchestrator: ${w.path}: ${w.message}`);
        }
        for (const w of parsed.warnings) {
          bb.log.warn(`orchestrator projectConfigs: ${w.path}: ${w.message}`);
        }
        // §18.6: имя уровня ревью входит в текст оркестратора — смена
        // политики перепроверяет roleTexts на новых подстановках.
        roleTextsLoad = parseRoleTextsNow();
        for (const e of roleTextsLoad.errors) {
          bb.log.warn(`orchestrator roleTexts: ${e.path}: ${e.message}`);
        }
        refreshStatus();
      })
      .catch(() => undefined)
      .finally(() => {
        presetCheckInFlight = false;
      });
  };

  const refreshStatus = () => {
    // §18.6 (ревью Н3): проблемы не прячут друг друга — все битые
    // настройки перечисляются одной строкой, а не только первая.
    const problems: string[] = [];
    const first = policyLoad.errors[0];
    if (first) {
      const rest =
        policyLoad.errors.length > 1
          ? t("status.moreErrs", { n: policyLoad.errors.length - 1 })
          : "";
      problems.push(
        `${first.path}: ${first.message}${rest} — ` +
          t("status.fixSetting", { name: "policy" }),
      );
    }
    if (releaseConfig.errors.length) {
      const e = releaseConfig.errors[0]!;
      problems.push(
        `release: ${e.path}: ${e.message}` +
          (releaseConfig.errors.length > 1
            ? t("status.moreErrs", {
                n: releaseConfig.errors.length - 1,
              })
            : "") +
          " — " +
          t("status.fixSetting", { name: "release" }),
      );
    }
    const gitError = gitInstructionsError(
      currentSettings.gitInstructions,
      t,
    );
    if (gitError) {
      problems.push(
        `${gitError} — ` +
          t("status.fixSetting", { name: "gitInstructions" }),
      );
    }
    const hpError = handoffPathError(currentSettings.handoffPath, t);
    if (hpError) {
      problems.push(
        `${hpError} — ` + t("status.fixSetting", { name: "handoffPath" }),
      );
    }
    const textsError = roleTextsError(roleTextsLoad, t);
    if (textsError) {
      problems.push(
        `${textsError} — ` +
          t("status.fixSetting", { name: "roleTexts" }),
      );
    }
    // §41.4 п.4: only top-level syntax/type error in `projectConfigs` triggers
    // `needsConfiguration`; individual layer errors stay isolated.
    const pc = getParsedProjectConfigs();
    if (!pc.valid && pc.jsonError) {
      problems.push(
        `projectConfigs: ${pc.jsonError.message} — ` +
          t("status.fixSetting", { name: "projectConfigs" }),
      );
    }
    // needs-configuration clears only on plugin reload (SDK V1), so the
    // message tells the user how to re-check after fixing the setting.
    if (problems.length) {
      bb.status.needsConfiguration(
        `orchestrator: ${problems.join("; ")}` +
          t("status.reloadHint"),
      );
    }
  };
  // §41.9 п.10: extract raw `policy.checks.commands` from all layers (including invalid layers)
  // for `checkExecSettings`, flagging syntax/shape errors via `broken`.
  const extractRawProjectChecks = (
    raw: string | undefined,
  ): { checks: Record<string, string[]>; broken: boolean } => {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return { checks: {}, broken: false };
    let doc: unknown;
    try {
      doc = JSON.parse(trimmed);
    } catch {
      return { checks: {}, broken: true };
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { checks: {}, broken: true };
    }
    const checks: Record<string, string[]> = {};
    for (const [pid, rawLayer] of Object.entries(doc as Record<string, unknown>)) {
      const cmds = extractLayerChecksCommands(rawLayer);
      if (cmds !== undefined) {
        checks[pid] = cmds;
      }
    }
    return { checks, broken: false };
  };

  // §18.4 (PLUG-245) + §41.9 п.10: доверие по снимку исполняемых настроек —
  // первый снимок молча, расхождение — строка координаторам с
  // незавершённой работой + список ключей в plugin_meta (значений нет).
  const execSettingsCheck = () => {
    const pcChecks = extractRawProjectChecks(currentSettings.projectConfigs);
    const checked = checkExecSettings({
      store,
      cfg: releaseConfig.config,
      hooks: hooksLoad.hooks,
      projectChecks: pcChecks.checks,
      // §18.5 (ревью Б2) + §41.9 п.10: сверка идёт по частям — битый `release` не
      // отключает проверку хуков/projectConfigs и наоборот.
      cfgBroken: releaseConfig.errors.length > 0,
      projectConfigsBroken: pcChecks.broken,
      hooksBroken: hooksLoad.errors.length > 0,
      // §18.5 (ревью заход 3): сырая строка — хеш маркера битого
      // документа в снимке доверия.
      hooksRaw: currentSettings.eventHooks ?? "",
      send: async (threadId, text) => {
        if (store.isRoleDetached(threadId)) return;
        await sendToThread({
          threadId,
          mode: "queue-if-active",
          input: [{ type: "text", text: `[orchestrator] ${text}`, mentions: [] }],
        });
      },
      now,
      warn: (m) => bb.log.warn(m),
      t,
    }).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator exec-settings: ${describeError(e)}`);
    });
    // The fingerprint and registry update run before the first send await.
    void reconcileSettingConfirmations().catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator setting confirmations: ${describeError(e)}`);
    });
    return checked;
  };

  // §41.9 п.8 «Старт плагина»: инициализация принятой копии `projectconfigs_accepted_checks`
  // (молча при первом старте) или одна стартовая карточка при наличии недоверенных слоёв.
  {
    const parsedAtStart = getParsedProjectConfigs();
    const existingAccepted = readAcceptedProjectChecks();
    if (existingAccepted === null) {
      writeAcceptedProjectChecks(validProjectChecksMap(parsedAtStart));
    } else {
      const untrustedAtStart = listUntrustedCheckProjects(
        parsedAtStart,
        existingAccepted,
      );
      if (untrustedAtStart.length > 0) {
        const currentRaw = currentSettings.projectConfigs ?? "";
        const revertedRaw = buildRevertedChecksProjectConfigs(
          currentRaw,
          untrustedAtStart,
          existingAccepted,
        );
        const startChecksHash = projectChecksHash(
          validProjectChecksMap(parsedAtStart),
        );
        void createCriticalSettingAlertCard(
          "projectConfigs",
          revertedRaw,
          currentRaw,
          settingRevision("projectConfigs"),
          {
            checksHash: startChecksHash,
            untrustedProjects: untrustedAtStart,
          },
        );
      }
    }
  }

  refreshStatus();
  maybeCheckPresets();
  void execSettingsCheck();

  let lastKnownSettings: Record<string, unknown> = {
    workGraph: currentSettings.workGraph ?? "off",
    workGraphProjects: currentSettings.workGraphProjects ?? "",
    approvalMode: currentSettings.approvalMode ?? "",
    keepAlive: currentSettings.keepAlive ?? "",
    cacheProfiles: currentSettings.cacheProfiles ?? "",
    workerPool: currentSettings.workerPool ?? "",
    allowRemoteWorkers: currentSettings.allowRemoteWorkers ?? "",
    projectConfigs: currentSettings.projectConfigs ?? "",
  };

  // §36.10 п.3 (PLUG-564): size compaction readiness at start and on change.
  bb.log.info?.(formatSizeReadyLine(currentSettings.cacheProfiles));
  settings.onChange((next: any, prev?: any) => {
    const keepAliveChanged =
      String(next?.keepAlive ?? "") !== String(lastKnownSettings.keepAlive ?? "") ||
      String(next?.cacheProfiles ?? "") !== String(lastKnownSettings.cacheProfiles ?? "");
    currentSettings = next;
    if (keepAliveChanged) bb.log.info?.(formatSizeReadyLine(next?.cacheProfiles));
    // §32.3 (PLUG-360) + §41.9 п.8 (PLUG-533): Отслеживание критических настроек
    for (const key of CRITICAL_SETTINGS) {
      const prevVal =
        prev && prev[key] !== undefined
          ? prev[key]
          : (lastKnownSettings[key] ?? (key === "workGraph" ? "off" : ""));
      const nextVal = next[key] ?? (key === "workGraph" ? "off" : "");
      if (String(prevVal ?? "") !== String(nextVal ?? "")) {
        const source = checkAndConsumeMenuIntent(key, nextVal);
        const wasRevert =
          revertIntents.delete(key) ||
          (isProjectConfigsSetting(key) && lastConsumedProjectConfigsRevert);
        const at = now();
        const reason = source === "menu" ? pendingSettingReasons.get(key) : undefined;
        pendingSettingReasons.delete(key);
        store.recordSettingChangeEvent(key, prevVal, nextVal, source, at, reason ? { reason } : undefined);
        if (isKeepAliveSetting(key) || isWorkerPoolSetting(key) || isProjectConfigsSetting(key)) {
          bumpSettingRevision(key);
        }
        if (source === "menu" && !wasRevert && isWorkerPoolSetting(key)) {
          const valStr = String(nextVal ?? "");
          store.metaSet(
            settingAcceptedMetaKey(key),
            valStr.trim()
              ? valStr
              : key === "workerPool"
                ? WORKER_POOL_DEFAULT_ACCEPTED_JSON
                : ALLOW_REMOTE_WORKERS_DEFAULT_ACCEPTED_JSON,
          );
          workerPoolHealth.reloadConfig();
          if (workerPoolHealth.getConfig().enabled) {
            workerPoolHealth.startPolling();
          } else {
            workerPoolHealth.stopPolling();
          }
        }
        if (isProjectConfigsSetting(key)) {
          const prevStr = String(prevVal ?? "");
          const nextStr = String(nextVal ?? "");
          const prevChecksHash = projectChecksHash(
            validProjectChecksMap(parseProjectConfigsForRaw(prevStr)),
          );
          const nextParsed = parseProjectConfigsForRaw(nextStr);
          const nextChecksHash = projectChecksHash(
            validProjectChecksMap(nextParsed),
          );
          const checksHashChanged = prevChecksHash !== nextChecksHash;
          const accepted = readAcceptedProjectChecks();
          const untrusted = listUntrustedCheckProjects(nextParsed, accepted);
          if (source === "outside_menu" || (!wasRevert && checksHashChanged)) {
            void createCriticalSettingAlertCard(
              key,
              prevVal,
              nextVal,
              settingRevision(key),
              { checksHash: nextChecksHash, untrustedProjects: untrusted },
            );
          } else if (wasRevert && untrusted.length > 0) {
            // §41.9 п.8: after revert, untrusted projects still remain → one startup-style card.
            const revertedRaw = buildRevertedChecksProjectConfigs(
              nextStr,
              untrusted,
              accepted,
            );
            projectConfigsRevertCreatedFollowUp = true;
            void createCriticalSettingAlertCard(
              key,
              revertedRaw,
              nextVal,
              settingRevision(key),
              { checksHash: nextChecksHash, untrustedProjects: untrusted },
            );
          }
        } else if (source === "outside_menu") {
          void createCriticalSettingAlertCard(key, prevVal, nextVal, settingRevision(key));
        }
      }
    }
    lastKnownSettings = {
      workGraph: next.workGraph ?? "off",
      workGraphProjects: next.workGraphProjects ?? "",
      approvalMode: next.approvalMode ?? "",
      keepAlive: next.keepAlive ?? "",
      cacheProfiles: next.cacheProfiles ?? "",
      workerPool: next.workerPool ?? "",
      allowRemoteWorkers: next.allowRemoteWorkers ?? "",
      projectConfigs: next.projectConfigs ?? "",
    };

    // §32.5.6 п. 4: срок off не дольше 24 ч от записи.
    try {
      void capOffOverrides().catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(`orchestrator: workGraphProjects cap: ${describeError(e)}`);
      });
    } catch {
      // ещё не инициализировано (смена настроек во время старта)
    }
    // §18.1 (PLUG-247a): a language change rebuilds the translator and
    // rewrites the installed pre-push (its texts are versioned with the
    // language); everything below re-parses under the new `t`.
    const nextLang = resolveLang(currentSettings.language);
    if (nextLang !== lang) {
      lang = nextLang;
      currentT = createT(lang, (m) => bb.log.warn(m));
      try {
        if (
          syncInstalledGateHooks(
            defaultHooksDir(),
            t,
          )
        ) {
          bb.log.warn(
            "orchestrator: pre-push rewritten for the new language",
          );
        }
      } catch (e) {
        bb.log.warn(
          `orchestrator: pre-push sync: ${describeError(e)}`,
        );
      }
    }
    const freshBaseGlobal = parsePolicy(
      currentSettings.policy ?? "",
      undefined,
      undefined,
      t,
    );
    roleTextsLoad = parseRoleTextsNow(freshBaseGlobal.policy);
    for (const e of roleTextsLoad.errors) {
      bb.log.warn(`orchestrator roleTexts: ${e.path}: ${e.message}`);
    }
    helpersLoad = parseHelpersSettings(currentSettings.helpers ?? "", t);
    for (const e of helpersLoad.errors) {
      bb.log.warn(`orchestrator helpers: ${e.path}: ${e.message}`);
    }
    cachedProjectConfigs = null;
    cachedProjectConfigsKey = "";
    presetCheckedProjectConfigs = null;
    presetCheckedProjectConfigsKey = "";
    runQueueWarnedInvalidProjects = new Set<string>();
    runQueueWarnedRevisionKey = "";
    untrustedChecksLoggedKey = "";
    untrustedChecksLoggedPids = new Set<string>();
    policyLoad = getParsedProjectConfigs().globalLoad;
    void publicEgressRuntime.syncPolicy(policyLoad.policy).catch(() => undefined);
    noteCoordinatorFailoverPolicy(
      store,
      policyLoad.policy,
      now(),
      hasAnyCoordinatorFailoverEnabled(),
      hasBrokenFailoverPolicy(),
    );
    store.setNodeTimeoutResolver((node, projectId) =>
      getNodeTimeoutSeconds(policyForProject(projectId), node),
    );
    releaseConfig = loadReleaseSettings();
    currentKb = parseKbConfig(currentSettings.kb, t);
    for (const w of currentKb.errors) {
      bb.log.warn(`orchestrator kb config: ${w.path}: ${w.message}`);
    }
    // §22.1 (ревью): a settings save rewrites every configured
    // project's leaks snapshot — the pre-commit gate tracks the
    // change without waiting for a release or a delegation. Deferred:
    // this handler can fire before `syncLeaksSnapshots` is initialized.
    void Promise.resolve()
      .then(() => syncLeaksSnapshots())
      .catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(`orchestrator: leaks snapshot sync: ${describeError(e)}`);
      });
    hooksLoad = parseEventHooks(currentSettings.eventHooks ?? "", t);
    for (const e of hooksLoad.errors) {
      bb.log.warn(`orchestrator eventHooks: ${e.path}: ${e.message}`);
    }
    // §19.3: an unnameable defaultRole is a needs-configuration state —
    // no role is assigned while it stands.
    if (
      currentSettings.defaultRole !== undefined &&
      currentSettings.defaultRole !== "" &&
      defaultRole() !== currentSettings.defaultRole
    ) {
      bb.log.warn(
        `orchestrator defaultRole: "${currentSettings.defaultRole}" ` +
          `is not a pickable role — needs-configuration (no role assigned)`,
      );
    }
    void execSettingsCheck();
    for (const e of janitorConfig().errors) {
      bb.log.warn(`orchestrator janitor: ${e.path}: ${e.message}`);
    }
    refreshStatus();
    maybeCheckPresets();
  });

  const instructionsText = (projectId?: string | null) => {
    const resolved = resolveTrustedProjectPolicy(
      getParsedProjectConfigs(),
      projectId,
    );
    const effective = resolved.policy ?? policyLoad.policy;
    return effective
      ? generateRoutingRule(effective, t, {
          workGraphMode: getWorkGraphMode(projectId),
        })
      : t("instr.setupHint");
  };

  const delegateParamsSchema = z.object({
      taskKey: z.string().min(1).describe(t("tool.delTaskKey")),
      level: z
        .string()
        .min(1)
        .optional()
        .describe(t("tool.delLevel")),
      role: z
        .string()
        .min(1)
        .optional()
        .describe(t("tool.delRole")),
      route: z
        .string()
        .optional()
        .describe(t("tool.delRoute")),
      preset: z
        .string()
        .optional()
        .describe(t("tool.delPreset")),
      instructions: z
        .string()
        .optional()
        .describe(t("tool.delInstructions")),
      from: z
        .string()
        .optional()
        .describe(t("tool.delFrom")),
      fresh: z
        .boolean()
        .optional()
        .describe(t("tool.delFresh")),
      noCode: z
        .boolean()
        .optional()
        .describe(t("cli.noCodeDescribe")),
      attach: z
        .array(z.string().min(1))
        .optional()
        .describe(t("tool.delAttach")),
      kind: z
        .string()
        .optional()
        .describe(t("tool.delKind")),
      baseSha: z
        .string()
        .optional()
        .describe(t("tool.delBaseSha")),
      headSha: z
        .string()
        .optional()
        .describe(t("tool.delHeadSha")),
      privacy: z
        .enum(["normal", "strict"])
        .optional()
        .describe(t("tool.delPrivacy")),
    });

  const delegateBaseParameters = () =>
    z.toJSONSchema(delegateParamsSchema) as Record<string, unknown>;
  const delegateToolSelection = (projectId: string | null | undefined) => {
    const effective = strictPolicyForProject(projectId) ?? policyLoad.policy;
    const all = delegableRolePacks(store, effective, projectId, Number.MAX_SAFE_INTEGER);
    const packs = all.slice(0, ROLE_PACK_ADVERT_MAX);
    return buildDelegateToolSelection({
      baseParameters: delegateBaseParameters(),
      packs,
      moreCount: Math.max(0, all.length - packs.length),
      t,
      log: (m) => bb.log.warn(m),
    });
  };

  // §3: one configure handler, the choice delegated to agent-config.ts. A
  // throw inside must not silence the plugin (SDK fail-closed), so it falls
  // back to static facts and warns.
  bb.agents.configure((context) => {
    try {
      const config = buildAgentConfiguration(context, {
        injectInstructions: currentSettings.injectInstructions ?? true,
        instructionsText: instructionsText(context.project?.id),
        probes,
        // §19.3.5/§19.3.8 (r33): an INVALID defaultRole is also a
        // needs-configuration state — it narrows configure like an
        // invalid policy.
        policyOk:
          policyLoad.policy !== null && defaultRole() !== undefined,
        roleInstructions: roleTextFor,
        // custom-roles §6 п.2: pack text in the plugin language and the
        // thread project's approval mode.
        delegateToolSelection,
        rolePackInstructions: (rev, projectId) =>
          composeRolePackInstructions(rev, {
            t,
            approvalMode:
              typeof projectId === "string" && projectId.trim()
                ? projectBehavior(projectId).approvalMode
                : globalApprovalMode(),
          }),
        skills: skillSet(lang),
        warn: (m) => bb.log.warn(m),
      });
      // §13.2 п.4: reflect the decided role into display metadata. The
      // hook itself may not touch the network, so the write rides on the
      // first session build after the decision — display-only either way.
      const decided = store.threadRole(context.thread.id)?.role;
      if (
        process.env.NODE_ENV !== "test" &&
        decided === "orchestrator" &&
        context.project?.id
      ) {
        void ensureTrackerProjectLinked(context.project.id, {
          bbCli,
          localHostId,
          onLinked: () => syncHookRegistries(),
          log: bb.log,
        })
          .then((res) => {
            if (
              !res.ok &&
              res.reason &&
              res.reason !== "project-not-standard" &&
              res.reason !== "no-local-source"
            ) {
              bb.log.warn(
                `orchestrator: tracker project auto-link failed: ${res.reason}`,
              );
            }
          })
          .catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(
              `orchestrator: tracker project auto-link error: ${describeError(e)}`,
            );
          });
      }
      // §17.1: the `none` verdict is not a role — nothing to display.
      const decidedPack = store.threadRolePack(context.thread.id)?.packId;
      if (
        decided &&
        isRoleId(decided) &&
        (context.pluginMetadata.role !== decided ||
          (decidedPack !== undefined && context.pluginMetadata.rolePack !== decidedPack))
      ) {
        void bb.sdk.threads
          .updatePluginMetadata({
            threadId: context.thread.id,
            set: decidedPack !== undefined
              ? { role: decided, rolePack: decidedPack }
              : { role: decided },
          })
          .catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(
              `orchestrator: role metadata: ${describeError(e)}`,
            );
          });
      }
      return config;
    } catch (e) {
      bb.log.warn(
        `orchestrator: configure fell back to static facts: ${describeError(e)}`,
      );
      return fallbackAgentConfiguration(
        context,
        currentSettings.injectInstructions ?? true,
        instructionsText(context.project?.id),
        policyLoad.policy !== null && defaultRole() !== undefined,
        userPlugins(),
        roleTextFor("orchestrator", context.project?.id),
        skillSet(lang),
      );
    }
  });

  const recordInheritedRole = (
    threadId: string,
    role: HandoffRole,
    mark: HandoffRoleMark,
    pack: { packId: string; rev: number } | null = null,
  ) => {
    store.inTransaction(() => {
      // custom-roles §8 п.2: role and binding of the source in one write.
      store.setThreadRole(threadId, role, "owner", pack);
      const packFields = pack ? { rolePack: pack.packId, rolePackRev: pack.rev } : {};
      store.metaSet(`handoff_role:${threadId}`, JSON.stringify({ ...mark, ...packFields }));
      store.recordTaskEvent("role.inherited", {
        thread: threadId, source: mark.source, role, via: mark.via, ...packFields,
      }, mark.at);
    });
  };

  const updateInheritedMetadata = (threadId: string, role: string, packId?: string | null) =>
    bb.sdk.threads.updatePluginMetadata({
      threadId,
      pluginId: "orchestrator",
      ...(role === NO_ROLE
        ? { remove: ["role"] }
        : { set: packId ? { role, rolePack: packId } : { role } }),
    });

  const handoffRoleInFlight = new Set<string>();
  const resolveHandoffRole = async (threadId: string): Promise<void> => {
    if (handoffRoleInFlight.has(threadId)) return;
    const key = `handoff_role:${threadId}`;
    const initial = store.metaGet(key);
    const mark = store.handoffRoleMark(threadId);
    if (mark && (mark.via !== "attachment" || mark.listChecked)) return;
    const unchanged = () => store.metaGet(key) === initial &&
      (mark !== undefined || store.threadRole(threadId)?.source !== "owner");
    if (!unchanged()) return;
    handoffRoleInFlight.add(threadId);
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.originPluginId !== "handoff" || thread.parentThreadId != null ||
          thread.visibility === "hidden" || thread.archivedAt != null || thread.deletedAt != null) return;
      let entry: Awaited<ReturnType<typeof handoffHistory>>[number] | undefined;
      for (const wait of [0, 5_000, 15_000]) {
        if (wait) await (deps.handoffRoleSleep?.(wait) ?? delay(wait, undefined, { ref: false }));
        if (!unchanged()) return;
        try {
          entry = (await handoffHistory(bbCli)).find((candidate) =>
            candidate.targetThreadId === threadId &&
            Math.abs(candidate.at - thread.createdAt) <= 10 * 60_000);
        } catch {
          // A transient history failure leaves the synchronous role intact.
        }
        if (entry) break;
      }
      if (!unchanged()) return;
      if (!entry) {
        bb.log.warn("orchestrator: handoff history could not confirm the source");
        store.metaSet(key, JSON.stringify(mark
          ? { ...mark, listChecked: true }
          : { via: "unresolved", at: now(), listChecked: true }));
        return;
      }
      const source = await bb.sdk.threads.get({ threadId: entry.sourceThreadId }).catch((e) => {
        if (isThreadGoneError(e)) return null;
        throw e;
      });
      if (!unchanged()) return;
      const inherited = source && source.deletedAt == null
        ? handoffSourceBinding(threadId, thread.projectId, entry.sourceThreadId, {
            ...roleProbes, threadFacts: () => source,
          })
        : undefined;
      // custom-roles §8 п.2 / §9 п.3: the successor must pass the
      // coordinator condition (DTO parent, delegation, helper, source)
      // before an `orchestrator` archetype is written.
      if (
        inherited?.role === "orchestrator" &&
        !coordinatorAllowed(
          { threadId, parentThreadId: thread.parentThreadId ?? null },
          probes,
        )
      ) {
        bb.log.warn(`orchestrator: inherited coordinator refused on ${threadId}`);
        store.metaSet(key, JSON.stringify(mark
          ? { ...mark, listChecked: true }
          : { via: "unresolved", at: now(), listChecked: true }));
        return;
      }
      const role = inherited?.role;
      if (mark && entry.sourceThreadId === mark.source && role !== undefined) {
        store.metaSet(key, JSON.stringify({ ...mark, listChecked: true }));
        if (mark.role) {
          await updateInheritedMetadata(threadId, mark.role, store.threadRolePack(threadId)?.packId);
        }
        return;
      }
      const replacement: HandoffRoleMark = {
        source: entry.sourceThreadId,
        ...(role === undefined ? {} : { role }),
        via: role === undefined ? "unresolved" : "handoff-list",
        at: now(),
        listChecked: true,
      };
      const fallback = decideRole({
        threadId, status: "pending", originPluginId: "handoff",
        title: thread.title, sourceThreadId: null, parentThreadId: null,
        attempt: "start-turn", origin: null, projectId: thread.projectId,
      }, { ...roleProbes, threadRole: () => undefined }, null) ?? NO_ROLE;
      store.inTransaction(() => {
        if (mark) {
          store.recordTaskEvent("role.inherit_revoked", {
            thread: threadId, source: mark.source, replacement: entry.sourceThreadId, role: role ?? fallback,
          }, replacement.at);
        }
        if (role !== undefined) {
          recordInheritedRole(threadId, role, replacement, inherited?.pack ?? null);
        } else {
          if (mark) store.setThreadRole(threadId, fallback, "hook");
          store.metaSet(key, JSON.stringify(replacement));
        }
      });
      if (role !== undefined || mark) {
        await updateInheritedMetadata(threadId, role ?? fallback, role !== undefined ? inherited?.pack?.packId : null);
      }
    } finally {
      handoffRoleInFlight.delete(threadId);
    }
  };

  const scheduleHandoffRole = (threadId: string) => {
    void resolveHandoffRole(threadId).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: handoff role: ${describeError(e)}`);
    });
  };
  bb.events.on("message.dispatched", ({ entry }) => scheduleHandoffRole(entry.threadId));
  bb.events.on("thread.active", ({ thread }) => {
    if (thread.originPluginId === "handoff") scheduleHandoffRole(thread.id);
  });

  // §13.2 п.2 — the role decision hook; the handler lives in roles.ts so
  // its decision and fail-closed path stay unit-testable.
  bb.experimental_hooks.on("message.dispatch", (context) =>
    handleMessageDispatch(
      context,
      roleProbes,
      // custom-roles §8 п.1: one write of role + binding before configure.
      (threadId, role, pack) => store.setThreadRole(threadId, role, "hook", pack ?? null),
      (m) => bb.log.warn(`orchestrator: role hook skipped: ${m}`),
      {
        recordInherited: (threadId, role, source, via, pack) =>
          recordInheritedRole(threadId, role, { source, role, via, at: now() }, pack ?? null),
        logHandoffHint: (header) => bb.log.info(`orchestrator: handoff hint: ${header}`),
        // §19.5: the refused manual child is archived in the background —
        // deferred so the hook's own decision lands before the archival.
        onRejectedChild: (threadId) => {
          setTimeout(() => {
            void bb.sdk.threads
              .archive({ threadId })
              .catch((e) => {
                if (isPluginDisposedError(e)) return;
                bb.log.warn(
                  `orchestrator: rejected child archive: ${describeError(e)}`,
                );
              });
          }, 0);
        },
        rejectMessage: t("role.foreignChild"),
      },
    ),
  );

  /** §4 caller facts: the invoking thread's identity for the coordinator gate. */
  const callerFacts = async (threadId: string): Promise<ThreadFacts> => {
    const thread = await bb.sdk.threads.get({ threadId });
    return {
      threadId,
      parentThreadId: thread.parentThreadId,
      title: thread.title ?? thread.titleFallback,
      originPluginId: thread.originPluginId,
      projectId: thread.projectId,
    };
  };

  /** §19.1: the helper gate's caller facts — additionally the fork
   * source and the reuse environment target. */
  const helperCallerFacts = async (
    threadId: string,
  ): Promise<HelperCallerFacts> => {
    const thread = await bb.sdk.threads.get({ threadId });
    return {
      threadId,
      parentThreadId: thread.parentThreadId,
      sourceThreadId: thread.sourceThreadId,
      originPluginId: thread.originPluginId,
      projectId: thread.projectId,
      environmentId: thread.environmentId ?? null,
      status: thread.status ?? null,
      title: thread.title ?? thread.titleFallback ?? null,
    };
  };

  let keepAliveServiceRef: KeepAliveService | undefined;
  /** §60.12 п.1: the old coordinator's live copies, read where they are —
   * only on this host, at most 10 s each. */
  const takeoverCopies = async (threadId: string): Promise<TakeoverCopy[]> => {
    const localHost = await localHostId().catch(() => null);
    return Promise.all(
      worktreeStore.liveListByThread(threadId).map(async (copy): Promise<TakeoverCopy> => {
        const cfg = releaseConfig.config;
        const target = (cfg && resolveProject(cfg, copy.project_id).target.branch) || null;
        const unchecked = { branch: copy.branch, target, commits: null, dirty: null };
        if (!copy.worktree_path || (copy.host_id && copy.host_id !== localHost)) return unchecked;
        const git = async (args: string[]): Promise<string | null> => {
          const res = await cmdRunner
            .run("git", ["-C", copy.worktree_path!, ...args], { timeoutMs: 10_000 })
            .catch(() => null);
          return res?.exitCode === 0 ? res.stdout.trim() : null;
        };
        const [ahead, changes] = await Promise.all([
          git(["rev-list", "--count", `origin/${target ?? "HEAD"}..${copy.branch ?? "HEAD"}`]),
          git(["--no-optional-locks", "status", "--porcelain"]),
        ]);
        return {
          ...unchecked,
          commits: ahead !== null && /^\d+$/.test(ahead) ? Number(ahead) : null,
          dirty: changes === null ? null : changes !== "",
        };
      }),
    );
  };
  // §60.3: the watchdog is created later — read lazily.
  const takeoverDeps: TakeoverDeps = {
    hold: coordinatorHold,
    holdFailover: (id) => watchdog.holdFailover(id),
    releaseFailoverHold: (id) => watchdog.releaseFailoverHold(id),
    providerRetry: providerRetryCli(bbCli),
    queuedMessages: {
      list: async (a) => (await bb.sdk.threads.queuedMessages.list(a)) as unknown[],
      delete: (a) => bb.sdk.threads.queuedMessages.delete(a),
    },
    stop: (a) => bb.sdk.threads.stop(a),
    turnRequests: (a) =>
      bb.sdk.threads.events.list({
        ...a, order: "desc", types: ["client/turn/requested"],
      } as never) as Promise<never>,
    removeRoleMetadata: (threadId) =>
      bb.sdk.threads.updatePluginMetadata({
        threadId, pluginId: "orchestrator", remove: ["role", "rolePack"],
      } as never),
    copies: takeoverCopies,
    ...(sleep ? { sleep } : {}),
  };
  const coordinatorRebinder = createCoordinatorRebinder({
    store,
    bbCli,
    threads: {
      get: (a) => bb.sdk.threads.get(a as never) as Promise<never>,
      send: (a) => sendToThread(a) as Promise<unknown>,
    },
    // §47.3 п.2: the watchdog owns the tracker cache; created later, read lazily.
    trackerTaskStatuses: (keys) => watchdog.trackerTaskStatuses(keys),
    takeover: takeoverDeps,
    // §47.6 п.5: the push only opens the owner's window.
    resolveAlertThreadId: () => resolveAlertThreadId(),
    onRoleRemoved: (threadId, at) => keepAliveServiceRef?.onRoleRemoved(threadId, at),
    t: () => t,
    now,
    log: bb.log,
  });
  const afterRoleWrite = coordinatorRebinder.afterRoleWrite;

  const helperThreads: HelperThreads = {
    get: (a) => bb.sdk.threads.get(a),
    spawn: (a) =>
      bb.sdk.threads.spawn(a as never) as never,
    send: (a) => sendToThread(a),
    stop: (a) => bb.sdk.threads.stop(a),
    list: (a) => bb.sdk.threads.list(a) as never,
    getPluginMetadata: (a) => bb.sdk.threads.getPluginMetadata(a),
    updatePluginMetadata: (a) =>
      bb.sdk.threads.updatePluginMetadata(a as never),
    archive: (a) => bb.sdk.threads.archive(a),
    events: {
      list: (a) => bb.sdk.threads.events.list(a as never) as never,
    },
  };
  const helperDeps = {
    store,
    threads: helperThreads,
    enqueue,
    loadPolicy: () => loadPolicy(true),
    loadPolicyForProject: (pid: string | null | undefined) =>
      loadPolicyForProject(pid, true),
    policyForProject: strictPolicyForProject,
    helpers: (pid?: string | null): HelpersSettings =>
      projectBehavior(pid).helpers,
    callerFacts: helperCallerFacts,
    // Zero-Leak §3.2 п.1 / Б4: the reused environment's host for the
    // host-bound live probe (`null` when it cannot be read → fail-closed).
    environmentHostId: async (environmentId: string) => {
      const env = await bb.sdk.environments.get({ environmentId });
      const host = (env as { hostId?: string | null } | null)?.hostId;
      return typeof host === "string" && host.trim() ? host.trim() : null;
    },
    // Zero-Leak §3.2 п.3: the caller delegation's task diff joins the
    // confidential touch (resolved lazily — both are declared below).
    cmd: {
      run: (...a: Parameters<typeof cmdRunner.run>) => cmdRunner.run(...a),
      get pipe() {
        return cmdRunner.pipe
          ? (...a: Parameters<NonNullable<typeof cmdRunner.pipe>>) =>
              cmdRunner.pipe!(...a)
          : undefined;
      },
    },
    resolveRepoRoot: async (row: DelegationRow) =>
      (await resolveWorktreeContext(row.coordinator_thread_id, row.project_id ?? undefined, undefined)
        .catch(() => null))?.repoRoot,
    // §19.1: the route's preset resolves into the spawn's provider/model
    // fields through `bb tasks preset show` — the spawn schema carries
    // no `preset` field.
    presetShow: async (preset: string) => {
      const shown = await runJson<{
        preset?: {
          providerId?: string;
          modelId?: string | null;
          reasoningLevel?: string | null;
          serviceTier?: string | null;
          permissionMode?: string;
          instructions?: string;
        };
      }>(bbCli, ["tasks", "preset", "show", preset, "--json"]);
      return shown.preset;
    },
    // §19.1 pre-r33 compatibility: a row-less thread that the §3
    // criterion still recognizes as a coordinator keeps the helper.
    isCoordinatorFallback: (c: HelperCallerFacts) =>
      isCoordinator(
        {
          threadId: c.threadId,
          parentThreadId: c.parentThreadId ?? null,
          title: c.title ?? null,
          originPluginId: c.originPluginId,
          projectId: c.projectId,
        },
        probes,
      ),
    afterRoleWrite,
    t,
  };
  const helper = (input: Parameters<typeof runHelper>[0]) =>
    runHelper(input, helperDeps);
  const helperCancel = (ref: string, callerThreadId?: string) =>
    cancelHelper(ref, helperDeps, callerThreadId);
  const roleSet = (input: Parameters<typeof runRoleSet>[0]) =>
    runRoleSet(input, helperDeps);
  const helperWatchdog = createHelperWatchdog({
    ...helperDeps,
    loadPolicy: () => loadPolicy(false),
    loadPolicyForProject: (pid: string | null | undefined) =>
      loadPolicyForProject(pid, false),
    policyForProject,
    callerSend: async (threadId, text) => {
      if (store.isRoleDetached(threadId)) return;
      try {
        return await sendToThread({
          threadId,
          mode: "queue-if-active",
          input: [
            { type: "text", text: `[orchestrator] ${text}`, mentions: [] },
          ],
        });
      } catch (e) {
        // §61.1 п.3 (PLUG-578): only confirmed deletion detaches a caller
        // coordinator (never an executor or helper caller — the rebinder
        // refuses those); this helper's own line is not re-sent.
        if (isThreadDeletedError(e)) coordinatorRebinder.markCoordinatorGone(threadId);
        throw e;
      }
    },
  });
  // §64 (PLUG-648): local egress guard runtime (listens ONLY when `policy.publicEgress.gateways` is non-empty).
  const publicEgressRuntime = createPublicEgressRuntime({
    log: bb.log,
    serverUrl: () => {
      try {
        return bb.server.loopbackBaseUrl;
      } catch {
        return process.env.BB_SERVER_URL; // bind-gated until the server listens
      }
    },
  });
  // §64.5 п.8: status first, then the stop and the reissue on a trusted route.
  const onPublicEgressDenied = (delegationId: number) => {
    void watchdog.onPublicEgressDenied(delegationId).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: public-egress denied #${delegationId}: ${describeError(e)}`);
    });
  };
  void publicEgressRuntime.syncPolicy(policyLoad.policy).catch(() => undefined);
  void publicEgressRuntime.cleanupOrphanedSnapshots().catch(() => undefined);

  // §19.1 cascade & §6.1 п.1 (PLUG-486): a delegation leaving the active statuses
  // releases its remote delegate slot idempotently and cancels its helpers.
  store.onDelegationFinished = (id) => {
    workerPoolHealth.releaseDelegateSlot(id);
    // §64.5 п.1: every terminal transition ends the guarded round, whoever
    // made it (cancel, `markFailedFinal`, a removed row).
    void cleanupActivePublicRound(publicEgressRuntime, id).catch(() => undefined);
    void helperWatchdog
      .cancelHelpersOfDelegation(id)
      .catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(
          `orchestrator: delegation#${id} helper cascade: ${describeError(e)}`,
        );
      });
  };

  const makeDelegateDeps = (taskPid: string | null | undefined, wtCtx: { repoRoot?: string } | null) => ({
    store,
    bbCli,
    notifyCoordinator: notifyTaskCoordinator,
    threads: bb.sdk.threads as unknown as DelegateThreads,
    loadPolicy: () => loadPolicy(true),
    loadPolicyForProject: (pid: string | null | undefined) => loadPolicyForProject(pid, true),
    policyForProject: strictPolicyForProject,
    probes,
    primaryHostId,
    gitInstructions: (pid?: string | null) =>
      effectiveGitInstructions(projectBehavior(pid ?? taskPid).gitInstructions, t),
    cmd,
    localHostId,
    leaksSnapshot,
    t,
    now: stepsDeps.now,
    sleep,
    policy: stepsDeps.policy,
    unavailableRoutes: stepsDeps.unavailableRoutes,
    log: bb.log,
    workGraphMode: (pid?: string) => getWorkGraphMode(pid ?? taskPid ?? undefined),
    approvalMode: getApprovalMode,
    repoRoot: wtCtx?.repoRoot,
    resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
    publicEgress: publicEgressRuntime,
    onPublicEgressDenied,
    workerPoolHealth,
    onRemoteDelegationStarted: (row: DelegationRow) => {
      watchdog.startRemoteLease(row);
      watchdog.startRemoteCheckpoints(row);
    },
  });

  const delegateCore = (input: {
    taskKey: string;
    level?: string;
    role?: string;
    route?: string;
    preset?: string;
    instructions?: string;
    from?: string;
    fresh?: boolean;
    noCode?: boolean;
    attach?: string[];
    threadId?: string;
    kind?: string;
    baseSha?: string;
    headSha?: string;
    privacy?: string;
    projectId?: string | null;
    plan?: DelegatePlan;
    confirmedProject?: ConfirmedTaskProject;
    /** §58.2 п.6: the handler already settled `confirmedProject`. */
    projectSettled?: boolean;
  }) =>
    enqueue(async () => {
      // §33.0 п.3: an invalid `--privacy` fails before any read or write.
      const privacy = parseZeroLeakPrivacy(input.privacy);
      if (!input.threadId) {
        throw new OrchestratorError(
          "no-caller-thread",
          "delegate works only from a bb thread (BB_THREAD_ID is absent)",
          "run it inside a thread, or via the orchestrator_delegate tool",
        );
      }
      let caller: ThreadFacts;
      try {
        caller = await callerFacts(input.threadId);
      } catch (e) {
        throw new OrchestratorError(
          "not-a-coordinator",
          `calling thread ${input.threadId} is not readable: ${describeError(e)}`,
        );
      }
      if (input.role !== undefined) {
        // custom-roles §12.1 п.4 + §49.2: authority first (pure, no writes),
        // then confirmTaskProject, then watchdog action mark, then one plan,
        // the graph gate, and runDelegate with confirmedProject propagated.
        assertCallerMayDelegate(caller, probes, t);
        const confirmedProject =
          input.confirmedProject ??
          (await confirmTaskProjectOrThrow(bbCli, input.taskKey, {
            store,
            caller: "delegate",
            log: bb.log,
            now,
            sleep,
            t,
          }));
        watchdog.markCoordinatorAction(input.threadId);
        await settleTaskProject(taskProjectDeps(), {
          taskKey: confirmedProject.taskKey,
          caller: "delegate",
          outcome: confirmedProject,
        });
        const baseDeps = makeDelegateDeps(caller.projectId, null);
        const plan =
          input.plan ??
          (await resolveDelegatePlan(
            { ...input, privacy, caller, confirmedProject, projectSettled: true },
            baseDeps,
          ));
        const taskPid = plan.projectId;
        const wtCtx = await resolveWorktreeContext(input.threadId, taskPid ?? undefined, undefined).catch(() => null);
        await assertGraphAllowsDirectAction(store, plan.taskKey, getWorkGraphMode, {
          command: "delegate",
          level: plan.level,
          route: input.route,
          actor: "shadow:coordinator",
          policyForProject,
          log: bb.log,
          resolvedProjectId: plan.projectId,
        });
        const result = await runDelegate(
          { ...input, privacy, caller, projectId: plan.projectId, plan, confirmedProject, projectSettled: true },
          makeDelegateDeps(taskPid, wtCtx),
        );
        return { result, confirmedProject };
      }
      const confirmedProject =
        input.confirmedProject ??
        (await confirmTaskProjectOrThrow(bbCli, input.taskKey, {
          store,
          caller: "delegate",
          log: bb.log,
          now,
          sleep,
          t,
        }));
      if (!input.projectSettled) {
        await settleTaskProject(taskProjectDeps(), {
          taskKey: confirmedProject.taskKey,
          caller: "delegate",
          outcome: confirmedProject,
        });
      }
      const taskPid = workingTaskProject(store, confirmedProject.taskKey, confirmedProject, {
        explicitProjectId: input.projectId,
        includeDelegations: true,
        callerProjectId: caller.projectId,
      }).projectId;
      const wtCtx = await resolveWorktreeContext(input.threadId, taskPid ?? undefined, undefined).catch(() => null);
      const result = await runDelegate(
        {
          ...input,
          privacy,
          caller,
          confirmedProject,
          projectSettled: true,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        },
        makeDelegateDeps(taskPid, wtCtx),
      );
      return { result, confirmedProject };
    });

  /** §58.2: what every command's project settlement needs. */
  const taskProjectDeps = () => ({
    store,
    bbCli,
    log: bb.log,
    now,
    sleep,
    t,
    notifyCoordinator: notifyTaskCoordinator,
  });
  /** §58.3 п.8: a detached coordinator or a failed send leaves the journal
   * record and the log line. */
  const notifyTaskCoordinator = async (threadId: string, text: string): Promise<void> => {
    if (store.isRoleDetached(threadId)) throw new Error("coordinator role is detached");
    await sendToThread({
      threadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: `[orchestrator] ${text}`, mentions: [] }],
    });
  };
  /** §58.4: `merge` settles once for the graph gate, the merge and the mirror.
   * `--dry-run` writes nothing and never asks the tracker. */
  const settleMergeProject = async (ref: string, dryRun: boolean) => {
    if (dryRun || /^\d+$/.test(ref)) {
      const projectId = recordedTaskProjectId(store, ref);
      return { projectId, graphProjectId: projectId, outcome: null };
    }
    const settled = await settleTaskProjectOrThrow(taskProjectDeps(), {
      taskKey: ref,
      caller: "merge",
    });
    return {
      projectId: settled.projectId,
      // §58.5: a task deleted from the tracker still merges by its record;
      // the graph mode is the global one and the mirror stays silent.
      graphProjectId: settled.outcome?.status === "not-found" ? null : settled.projectId,
      outcome: settled.outcome,
    };
  };
  /** §58.4: `approve`, `reject`, `resume`, `recover-spec-amend`. Without a
   * queue row the command's own refusal follows, no tracker request. */
  const settleGraphProject = async (
    taskKey: string,
    caller: "approve" | "reject" | "resume" | "recover-spec-amend",
  ): Promise<string | null> => {
    const task = store.getTask(taskKey);
    if (!task) return recordedTaskProjectId(store, taskKey);
    return (
      await settleTaskProjectOrThrow(taskProjectDeps(), { taskKey: task.task_key, caller })
    ).projectId;
  };

  const delegate = async (input: Parameters<typeof delegateCore>[0]) =>
    (await delegateCore(input)).result;

  const findDelegation = (ref: string): DelegationRow | undefined =>
    /^\d+$/.test(ref) ? store.get(Number(ref)) : store.byThreadId(ref);

  // ── Watchdog (§5) + reconcile (§7) ──────────────────────────────────
  //
  // The dispatch steps are the same functions `delegate` runs (§4.3–4.7),
  // so a reissued executor gets every later change to those steps for
  // free. `enqueue` serializes watchdog actions against delegate/cancel
  // calls in this process.
  /** This machine's bb hostId (release §6 r8; janitor host scoping) — a
   * `system.config` failure is not fatal there and degrades to "". */
  const localHostId = async () => {
    try {
      const sys = await (
        bb.sdk as unknown as {
          system?: { config?: () => Promise<{ primaryHostId?: string }> };
        }
      ).system?.config?.();
      return sys?.primaryHostId ?? "";
    } catch {
      return "";
    }
  };
  /** §4 r30 (в): the dispatch steps' host lookup must NOT swallow a
   * `system.config` failure — `dispatchViaSpawn` maps a throw to
   * `dispatch-unknown`; an empty id is an explicit refusal there. */
  const primaryHostId = async () => {
    const sys = await (
      bb.sdk as unknown as {
        system?: { config?: () => Promise<{ primaryHostId?: string }> };
      }
    ).system?.config?.();
    return sys?.primaryHostId ?? "";
  };
  const cmdRunner = deps.cmd ?? createCmd();
  const cmd = cmdRunner;
  let currentKb = parseKbConfig(currentSettings.kb, t);
  const kbService = new KbService({
    cmd,
    config: () => currentKb.config,
    t,
    now,
  });
  /** §22.1 (ревью): `<common>/.git/orchestrator-leaks.json` feeds the
   * shared `pre-commit` scan — refresh it on delegation too, not only
   * at release settings resolution. Best-effort at the call site. */
  const leaksSnapshot = async (repo: string, projectId: string) => {
    const config = releaseConfig.config;
    if (!config) return;
    await writeLeaksSnapshot(
      { cmd },
      repo,
      resolveProject(config, projectId),
    );
  };
  /** §6 r8 / PLUG-456: project settings for repository-bound workgraph
   * artifacts resolve by the repository (main checkout path, then origin),
   * not by the delegation project alone. */
  const resolveProjectForRepo = async (
    repoRoot: string,
    delegationProjectId?: string | null,
  ) => {
    const config = releaseConfig.config;
    if (!config) return null;
    const settingsPid = await settingsProjectId(
      { cmd: cmdRunner, bbCli, localHostId, t },
      repoRoot,
      delegationProjectId ?? "",
      config,
    );
    return resolveProject(config, settingsPid);
  };
  // orchInstanceId и instanceState созданы в начале фабрики (§48.1 п.2, п.5).

  /** §24.1: строка владельцу — через resolveAlertThreadId и в подходящие
   * дополнительные треды, без повторов. true — хотя бы одна доставка. */
  const notifyOwnerLine = async (
    line: string,
    extraThreads: string[] = [],
    opts: { projectId?: string | null } = {},
  ): Promise<boolean> => {
    const targets = new Set<string>();
    // §35.7 п.2: копия треда (живость + `projectId`) читается один раз
    // на адресата — из неё проверяются и архив/удаление, и привязка к
    // проекту заявки.
    const threadFact = async (
      threadId: string,
    ): Promise<{ archivedAt?: number | null; deletedAt?: number | null; projectId?: string | null } | undefined> => {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        const fact = thread as {
          archivedAt?: number | null;
          deletedAt?: number | null;
          projectId?: string | null;
        } | null;
        return fact && fact.archivedAt == null && fact.deletedAt == null
          ? fact
          : undefined;
      } catch {
        return undefined;
      }
    };
    // resolveAlertThreadId уже отдаёт только живой неархивный тред —
    // повторный threads.get не нужен (§35.7 п.2, живой select).
    const ownerThread = await resolveAlertThreadId(opts).catch(() => undefined);
    if (ownerThread) targets.add(ownerThread);
    // §35.7 п.2 (1)-(2): при заданном проекте заявки каждый дополнительный
    // адресат сверяется с `opts.projectId`. Координатор (роль `orchestrator`
    // ИЛИ история `coordinator_thread_id` в delegations/releases/task_queue/
    // coordinator_worktrees — даже без строки роли) допускается только при
    // подтверждённой активной привязке к проекту; обычный тред — только
    // своего проекта. Иначе завершённый/чужой координатор из
    // `req.requestedBy` проходил по одной проверке живости.
    let projectCoordinators: Set<string> | undefined;
    for (const threadId of new Set(extraThreads)) {
      if (!threadId || targets.has(threadId) || store.isRoleDetached(threadId)) continue;
      const fact = await threadFact(threadId);
      if (!fact) continue;
      const projectId = opts.projectId;
      if (projectId == null) {
        // без проекта заявки — как раньше, достаточно живости треда
        targets.add(threadId);
        continue;
      }
      const isCoordinator =
        store.threadRole(threadId)?.role === "orchestrator" ||
        store.isKnownCoordinatorThread(threadId);
      if (isCoordinator) {
        if (fact.projectId != null && fact.projectId !== projectId) continue;
        projectCoordinators ??= new Set(
          store.alertActiveCoordinatorThreadIds({
            projectId,
            now: now(),
            isShadowProject: isShadowProjectId,
          }),
        );
        if (!projectCoordinators.has(threadId)) continue;
      } else if (fact.projectId !== projectId) {
        // обычный тред чужого проекта или без проекта — не адресат
        continue;
      }
      targets.add(threadId);
    }
    if (!targets.size) {
      bb.log.warn(`orchestrator: строка владельцу не доставлена (нет треда владельца): ${line}`);
      return false;
    }
    let delivered = false;
    for (const threadId of targets) {
      if (store.isRoleDetached(threadId)) continue;
      try {
        await sendToThread({
          threadId,
          mode: "queue-if-active",
          input: [{ type: "text", text: `[orchestrator] ${line}`, mentions: [] }],
        } as never);
        delivered = true;
      } catch (e) {
        bb.log.warn(`orchestrator: строка в ${threadId} не доставлена: ${describeError(e)}`);
      }
    }
    return delivered;
  };

  /** §24.1 п.1: принятые `postPublish.checkout` проекта репозитория
   * (проект по путям из `bb project list`, иначе все проекты). */
  const liveCheckoutsForRepo = (_repo: string): string[] => {
    const cfg = releaseConfig.config;
    if (!cfg) return [];
    const out = new Set<string>();
    const ids = new Set<string>(Object.keys(cfg.projects ?? {}));
    if (cfg.defaults?.postPublish?.checkout) out.add(cfg.defaults.postPublish.checkout);
    for (const pid of ids) {
      const co = resolveProject(cfg, pid).postPublish?.checkout;
      if (co) out.add(co);
    }
    return [...out];
  };

  /** §24.1: реестры для хуков — целевые ветки всех проектов (pre-commit
   * видит их и в копии без снимка) и чистка реестра живых копий. */
  const syncHookRegistries = () => {
    const cfg = releaseConfig.config;
    if (!cfg) return;
    const dir = defaultHooksDir();
    const branches = new Set<string>();
    if (cfg.defaults?.target?.branch) branches.add(cfg.defaults.target.branch);
    for (const pid of Object.keys(cfg.projects ?? {})) {
      const b = resolveProject(cfg, pid).target?.branch;
      if (b) branches.add(b);
    }
    try {
      writeTargetsRegistry(dir, [...branches]);
    } catch (e) {
      bb.log.warn(`orchestrator: targets.json: ${describeError(e)}`);
    }
    try {
      // §24.1 п.1: реестр живых копий пишет только setup (каталог
      // успешной миграции с маркером); здесь — лишь чистка записей без
      // маркера. postPublish.checkout настройки в реестр не вносится.
      pruneLiveRegistry(dir);
    } catch (e) {
      bb.log.warn(`orchestrator: live-copies.json: ${describeError(e)}`);
    }
    // §24.4: асинхронный сбор реестра projects.json при загрузке и смене настроек
    syncProjectsRegistry().catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: projects.json: ${describeError(e)}`);
    });
  };

  /** §24.4: асинхронный сбор реестра projects.json (включая локальные git-проекты BB). */
  const syncProjectsRegistry = async () => {
    const cfg = releaseConfig.config;
    if (!cfg) return;
    const dir = defaultHooksDir();
    const res = await collectProjectsRegistry(cfg, {
      bbCli,
      localHostId,
      includeUnconfiguredGitProjects: process.env.NODE_ENV !== "test",
      asyncGit: async (repo, args) => {
        const r = await cmdRunner.run("git", ["-C", repo, ...args], { timeoutMs: 30_000 });
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
    });
    if (!res.ok) {
      const msg = res.failures.map((f) => `${f.project}: ${f.reason}`).join("; ");
      bb.log.warn(`orchestrator: projects.json: ${msg}`);
      return;
    }
    writeJsonAtomic(joinPath(dir, "projects.json"), res.registry);
    writeJsonAtomic(
      joinPath(dir, EXCLUDED_PROJECTS_REGISTRY_FILE),
      res.excludedRegistry,
    );
  };

  if (process.env.NODE_ENV !== "test" && releaseConfig.config) {
    void ensureHooksInstalledOnBoot({
      hooksDir: defaultHooksDir(),
      log: bb.log,
      install: () =>
        installHooks({
          hooksDir: defaultHooksDir(),
          releaseConfig: releaseConfig.config,
          bbCli,
          localHostId,
          includeUnconfiguredGitProjects: true,
          asyncGit: async (repo, args) => {
            const r = await cmdRunner.run("git", ["-C", repo, ...args], {
              timeoutMs: 30_000,
            });
            return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
          },
        }),
    });
  }

  /** §24.1 п.2 (г): одна подтверждённая запись postPublish.checkout в
   * сыром JSON настройки release (прочие ключи не трогаются). Проверка —
   * разбор записанного и чтение настройки обратно; расхождение или сбой
   * записи — прежнее значение возвращается, ошибка наверх (откат плагинов). */
  const writeReleaseCheckout = async (projectId: string, liveDir: string) => {
    const prevRaw = currentSettings.release ?? "";
    let doc: Record<string, any>;
    try {
      doc = prevRaw.trim() ? JSON.parse(prevRaw) : {};
    } catch (e) {
      throw new Error(`настройка release не JSON: ${describeError(e)}`);
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error("настройка release не объект");
    }
    doc.projects = doc.projects && typeof doc.projects === "object" ? doc.projects : {};
    const own = doc.projects[projectId] && typeof doc.projects[projectId] === "object"
      ? doc.projects[projectId]
      : {};
    const basePp = own.postPublish ?? doc.defaults?.postPublish ?? {};
    own.postPublish = { ...basePp, checkout: liveDir };
    doc.projects[projectId] = own;
    const nextRaw = JSON.stringify(doc, null, 2);
    const parsed = parseReleaseConfig(nextRaw, t);
    if (
      parsed.errors.length ||
      !parsed.config ||
      resolveProject(parsed.config, projectId).postPublish?.checkout !== liveDir
    ) {
      throw new Error(
        `новая настройка release не проходит проверку: ${parsed.errors.map((e) => e.message).join("; ") || "checkout не применился"}`,
      );
    }
    await settings.experimental_set({ release: nextRaw });
    const after = (await settings.get()) as { release?: string };
    if ((after.release ?? "") !== nextRaw) {
      try {
        await settings.experimental_set({ release: prevRaw || null });
      } catch (e) {
        bb.log.warn(`orchestrator: возврат release: ${describeError(e)}`);
      }
      throw new Error("записанная настройка release не совпала при чтении — прежнее значение возвращено");
    }
  };

  /** Корень этого экземпляра плагина: ближайший вверх каталог с
   * package.json bb-plugin-orchestrator (работает и из dist/, и из исходников). */
  const selfPluginRoot = (): string => {
    let dir = dirnamePath(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      try {
        const pkg = JSON.parse(readFileSync(joinPath(dir, "package.json"), "utf8"));
        if (pkg?.name === "bb-plugin-orchestrator") return dir;
      } catch {
        /* нет package.json — выше */
      }
      dir = dirnamePath(dir);
    }
    return dirnamePath(fileURLToPath(import.meta.url));
  };

  const migrationDeps = (): MigrationDeps => ({
    store,
    instanceId: orchInstanceId,
    instanceState,
    now,
    selfPluginId: "orchestrator",
    selfRoot: selfPluginRoot(),
    bbCli,
    writeCheckout: writeReleaseCheckout,
    notifyOwner: (line, extra, opts) => notifyOwnerLine(line, extra, opts),
    hooksDir: defaultHooksDir(),
  });

  /** §24.1 п.2 под §23: решение владельца по заявке (кнопка или CLI). */
  const decideLiveCheckout = async (
    req: LiveCheckoutRequest,
    decision: "approve" | "reject",
    source: "ui" | "cli",
  ): Promise<{ ok: boolean; message: string; request: LiveCheckoutRequest }> => {
    const cur = getLiveCheckoutRequest(store, req.id) ?? req;
    if (cur.status !== "pending") {
      return { ok: false, message: `заявка ${cur.id} уже в статусе ${cur.status}`, request: cur };
    }
    if (decision === "reject") {
      const next = { ...cur, status: "rejected" as const, decidedAt: Date.now(), result: `отклонена (${source})` };
      saveLiveCheckoutRequest(store, next);
      await notifyOwnerLine(
        `live-checkout ${cur.id} отклонена владельцем`,
        cur.requestedBy ? [cur.requestedBy] : [],
        { projectId: cur.projectId },
      );
      return { ok: true, message: `заявка ${cur.id} отклонена`, request: next };
    }
    const approved = { ...cur, status: "approved" as const, decidedAt: Date.now(), result: `одобрена (${source})` };
    saveLiveCheckoutRequest(store, approved);
    const deps = migrationDeps();
    deps.notifyOwner = (line, extra) =>
      notifyOwnerLine(line, extra, { projectId: approved.projectId });
    const res = await runLiveCheckoutMigration(deps, approved);
    return { ok: res.ok, message: res.message, request: getLiveCheckoutRequest(store, cur.id) ?? approved };
  };

  /** Карточка владельцу с двумя кнопками + строка (§23 п.2). */
  const askOwnerLiveCheckout = async (req: LiveCheckoutRequest) => {
    const line =
      `заявка live-checkout ${req.id}: перевести живые плагины проекта ${req.projectId} на служебную копию ${req.liveDir} (ветка ${req.targetBranch}); ` +
      `применить — кнопка или \`bb orchestrator live-checkout approve ${req.id}\`, отклонить — \`… reject ${req.id}\``;
    await notifyOwnerLine(line, req.requestedBy ? [req.requestedBy] : [], {
      projectId: req.projectId,
    });
    const threadId = await resolveAlertThreadId({ projectId: req.projectId }).catch(
      () => undefined,
    );
    if (!threadId) return;
    try {
      const result = await bb.ui.requestInput({
        threadId,
        rendererId: "orchestrator-live-checkout",
        title: `Перевести живые плагины проекта ${req.projectId} на ${req.liveDir}?`,
        payload: { requestId: req.id, projectId: req.projectId, liveDir: req.liveDir, targetBranch: req.targetBranch },
        timeoutMs: 24 * 3_600_000,
      });
      if (result.outcome !== "submitted") return;
      const v = result.value && typeof result.value === "object" ? (result.value as Record<string, unknown>) : {};
      const decision = v.action === "approve" ? "approve" : v.action === "reject" ? "reject" : null;
      if (!decision) return;
      await decideLiveCheckout(req, decision, "ui").catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(`orchestrator: live-checkout ${req.id}: ${describeError(e)}`);
      });
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: карточка live-checkout ${req.id}: ${describeError(e)}`);
    }
  };

  /** §24 п.3: строка владельцу и вызвавшему о чужом checkout. */
  const checkoutNoticeSeen = new Map<string, number>();
  type CheckoutNoticeResult = {
    delivered: boolean;
    line: string;
    targets: string[];
    duplicate?: boolean;
    reason?: string;
    suppressed?: boolean;
    ownCopyHint?: string;
  };
  const checkoutNoticeInFlight = new Map<string, Promise<CheckoutNoticeResult>>();

  // §35.7 п.3 (аудит выкладки PLUG-457 #655): единый однозначный ключ
  // дедупликации для обоих кэшей. Строковая склейка через `|` неоднозначна:
  // пара «копия `/example/work`, ветка `topic|ready`» и пара «копия
  // `/example/work|topic`, ветка `ready`» давала один и тот же ключ, и второй
  // checkout получал `duplicate: true` без фактической доставки.
  const checkoutNoticeKey = (
    threadId: string,
    copy: string,
    branch: string,
    hostId?: string | null,
  ): string => JSON.stringify([threadId, copy, branch, hostIdOrNull(hostId)]);

  // §35.7 п.3 (аудит выкладки PLUG-457 #648): один кэш `realpath` на одно
  // уведомление. Хранит и успешный результат, и ошибку, поэтому повторное
  // обращение к тому же пути (в том числе уже каноническому) не делает второго
  // системного вызова.
  type RealpathOutcome = { ok: true; value: string } | { ok: false; error: unknown };
  type RealpathCache = Map<string, Promise<RealpathOutcome>>;

  // §35.7 п.3 / аудит выкладки PLUG-457 #649: кэшируем ТОЛЬКО по исходному
  // пути `raw` и подтверждённому алиасу ФС `resolved` (результат `realpathFs`).
  // Ключ `normalizeRepoRoot(raw)`/`normalizeRepoRoot(resolved)` здесь запрещён:
  // рабочий каталог `/repo` и путь `/repo/.git` дают один и тот же
  // нормализованный ключ. Если `.git` — внешний симлинк на каталог метаданных,
  // сохранённая привязка `repo_root = /repo/.git` заполняла бы кэш до зонда Git
  // и подменяла корень `/repo` путём `/external-meta`, уводя уведомление
  // чужому проекту.
  const cachedRealpath = (
    cache: RealpathCache,
    raw: string,
  ): Promise<RealpathOutcome> => {
    const hit = cache.get(raw);
    if (hit) return hit;
    const execution = realpathFs(raw).then(
      (resolved): RealpathOutcome => {
        const outcome: RealpathOutcome = { ok: true, value: resolved };
        const stored = Promise.resolve(outcome);
        if (!cache.has(resolved)) cache.set(resolved, stored);
        return outcome;
      },
      (error): RealpathOutcome => ({ ok: false, error }),
    );
    cache.set(raw, execution);
    return execution;
  };

  const canonicalExistingPath = async (
    raw: string,
    realpathCache: RealpathCache,
  ): Promise<string | undefined> => {
    try {
      await statFs(raw);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw e;
    }
    const outcome = await cachedRealpath(realpathCache, raw);
    if (!outcome.ok) throw outcome.error;
    return normalizeWorktreePath(outcome.value);
  };

  // §35.7 / ADR-0051: единая проверка рабочего корня (src/repo-root.ts).
  // Сервер передаёт per-notice кэш `cachedRealpath`, чтобы каждая точка
  // проверки разрешала симлинки один раз за уведомление.
  const resolveCopyRepoRoot = async (
    copy: string,
    realpathCache: RealpathCache,
  ): Promise<{ repoRoot?: string; notRepo: boolean; failed: boolean }> => {
    const resolved = await resolveGitWorktreeRoot(cmdRunner, copy, {
      realpath: (raw) => cachedRealpath(realpathCache, raw),
    });
    return {
      ...resolved,
      repoRoot: resolved.repoRoot
        ? normalizeWorktreePath(resolved.repoRoot)
        : undefined,
    };
  };

  const hostIdOrNull = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value : null;

  /** §35.7 / §24.1 п.7: канонизация путей один раз за уведомление.
   * Хранилище отдаёт сырые пути, уже отфильтрованные по хосту; сервер
   * разрешает симлинки асинхронно и передаёт карты обратно в store, чтобы
   * там не было синхронных `realpathSync`/`existsSync`. */
  const canonicalRepoPathMap = async (
    hostScope: RepoHostScope,
    realpathCache: RealpathCache,
  ): Promise<{
    map: Map<string, string>;
    legacyMetaMap: Map<string, string>;
    failed: boolean;
  }> => {
    const map = new Map<string, string>();
    const legacyMetaMap = new Map<string, string>();
    const seenExact = new Set<string>();
    const seenLegacy = new Set<string>();
    let failed = false;
    const canonicalize = async (
      target: string,
      key: string,
      dest: Map<string, string>,
      fallbackValue: string,
    ): Promise<void> => {
      const outcome = await cachedRealpath(realpathCache, target);
      if (outcome.ok) {
        dest.set(key, normalizeWorktreePath(outcome.value));
        return;
      }
      // §35.7 п.3 / ADR-0051: исчезнувший путь (`ENOENT`/`ENOTDIR`) — не сбой
      // доступа, сравниваем нормализованную строку. #660: ключ обязан попасть
      // в карту, иначе `canonicalExactRepoRoot`/`canonicalStoredRepoRoot`
      // свалятся на другой путь и склеят вложенный репозиторий с родительским.
      // Любая другая ошибка ФС (`EACCES`, `EIO`, `ELOOP`, …) скрывает
      // симлинк-конфликт проектов: маршрутизацию координаторов надо
      // заблокировать, а не оставлять сравнение по строке.
      const code = (outcome.error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        dest.set(key, fallbackValue);
        return;
      }
      bb.log.warn(
        `orchestrator: checkout-notice canonical repo path ${key}: ${describeError(outcome.error)}`,
      );
      failed = true;
    };
    // Цикл 1 (#660): точные сохранённые пути — `releases.repo_root`,
    // `repo_path` активных выкладок и `worktree_path`. Суффикс `/.git`
    // НИКОГДА не снимаем: репозиторий может сам называться `.git`.
    for (const raw of store.exactStoredPathsForHostScope(hostScope)) {
      const exactKey = normalizeWorktreePath(raw);
      if (seenExact.has(exactKey)) continue;
      seenExact.add(exactKey);
      await canonicalize(exactKey, exactKey, map, exactKey);
    }
    // Цикл 2 (#660): старые `coordinator_worktrees.repo_root`, где `/.git`
    // исторически мог обозначать каталог метаданных. Суффикс снимаем ТОЛЬКО
    // у подтверждённого каталога метаданных, а не у рабочего дерева
    // `<parent>/.git`, которому удалили внутренние метаданные.
    for (const raw of store.legacyMetaRepoRootCandidatesForHostScope(hostScope)) {
      const exactKey = normalizeWorktreePath(raw);
      if (seenLegacy.has(exactKey)) continue;
      seenLegacy.add(exactKey);
      if (!exactKey.endsWith(`${sepPath}.git`)) {
        if (!map.has(exactKey)) {
          await canonicalize(exactKey, exactKey, map, exactKey);
        }
        continue;
      }
      // `<key>/.git` существует → самостоятельное рабочее дерево с именем
      // `.git` (#649): остаётся точным путём.
      let hasInnerGit = false;
      try {
        await lstatFs(joinPath(exactKey, ".git"));
        hasInnerGit = true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          bb.log.warn(
            `orchestrator: checkout-notice canonical repo path ${exactKey}/.git: ${describeError(e)}`,
          );
          failed = true;
          continue;
        }
      }
      if (hasInnerGit) {
        await canonicalize(exactKey, exactKey, map, exactKey);
        continue;
      }
      let st: Awaited<ReturnType<typeof lstatFs>>;
      try {
        st = await lstatFs(exactKey);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          bb.log.warn(
            `orchestrator: checkout-notice canonical repo path ${exactKey}: ${describeError(e)}`,
          );
          failed = true;
          continue;
        }
        // Путь исчез — метаданные не подтверждены: сравниваем строкой.
        map.set(exactKey, exactKey);
        continue;
      }
      if (st.isFile() || st.isSymbolicLink()) {
        // Файл `gitdir:` или внешний симлинк `.git` (#649) — подтверждённая
        // запись метаданных: сравниваем с родительским рабочим деревом.
        const parent = dirnamePath(exactKey);
        await canonicalize(parent, exactKey, legacyMetaMap, parent);
        continue;
      }
      if (st.isDirectory()) {
        let headStat: Awaited<ReturnType<typeof statFs>> | undefined;
        let objectsStat: Awaited<ReturnType<typeof statFs>> | undefined;
        let statFailed = false;
        try {
          headStat = await statFs(joinPath(exactKey, "HEAD"));
          objectsStat = await statFs(joinPath(exactKey, "objects"));
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            bb.log.warn(
              `orchestrator: checkout-notice canonical repo path ${exactKey}: ${describeError(e)}`,
            );
            failed = true;
            statFailed = true;
          }
        }
        if (statFailed) continue;
        if (headStat?.isFile() && objectsStat?.isDirectory()) {
          // Подтверждённый каталог метаданных `/repo/.git`.
          const parent = dirnamePath(exactKey);
          await canonicalize(parent, exactKey, legacyMetaMap, parent);
        } else {
          // Обычный каталог без `.git` и без `HEAD`+`objects` — не метаданные.
          await canonicalize(exactKey, exactKey, map, exactKey);
        }
      }
    }
    return { map, legacyMetaMap, failed };
  };

  const canonicalPath = async (
    raw: string,
    hostScope: RepoHostScope,
    realpathCache: RealpathCache,
    allowLegacyMeta = false,
  ): Promise<{ path: string; failed: boolean }> => {
    const normalized = normalizeWorktreePath(raw);
    // §35.7 п.3 (#661): старые `coordinator_worktrees.repo_root = "/repo/.git"`
    // лежат в `legacyMetaCanonicalPaths` под ключом с суффиксом `.git`.
    // Без этой ветки `canonicalPath` снова зондировал бы `/repo/.git`
    // (или внешний симлинк `.git -> /external-meta`) и ослаблял owner-copy.
    const legacyMapped = allowLegacyMeta
      ? hostScope.legacyMetaCanonicalPaths?.get(normalized)
      : undefined;
    if (legacyMapped) return { path: legacyMapped, failed: false };
    const mapped = hostScope.canonicalPaths?.get(normalized);
    if (mapped) return { path: mapped, failed: false };
    // #649: и зонд Git, и привязки резолвятся по нормализованному рабочему
    // каталогу (без `/.git`), чтобы внешний симлинк `.git` не подменял корень.
    const outcome = await cachedRealpath(realpathCache, normalized);
    if (outcome.ok) {
      return { path: normalizeWorktreePath(outcome.value), failed: false };
    }
    // §35.7 п.3 / ADR-0051: `ENOENT`/`ENOTDIR` — исчезнувший путь, сравниваем
    // нормализованную строку. Любая другая ошибка ФС скрывает симлинк-конфликт
    // проектов, поэтому её нельзя проглатывать: возвращаем `failed`, чтобы
    // вызывающий отключил подавление и оба пути доставки координаторам.
    const code = (outcome.error as NodeJS.ErrnoException | undefined)?.code;
    const isFsError = code !== "ENOENT" && code !== "ENOTDIR";
    if (isFsError) {
      bb.log.warn(
        `orchestrator: checkout-notice canonical path ${normalized}: ${describeError(outcome.error)}`,
      );
    }
    return { path: normalized, failed: isFsError };
  };

  const defaultLocalPathOnHost = (
    project: BbProjectListItem,
    hostId: string | null,
    localHost: string | null,
  ): string | null => {
    const sources = (project.sources ?? []).filter(
      (source) =>
        source.type === "local_path" &&
        source.path &&
        source.isDefault === true,
    );
    const onHost = sources.filter((source) => {
      const sourceHost = hostIdOrNull(source.hostId);
      if (sourceHost) return hostId !== null && sourceHost === hostId;
      return hostId !== null && hostId === localHost;
    });
    const exact = onHost.find((source) => hostIdOrNull(source.hostId));
    if (exact?.path) return exact.path;
    return onHost[0]?.path ?? null;
  };

  const resolveCopyProject = async (
    copyRepoRoot: string,
    hostScope: RepoHostScope,
    realpathCache: RealpathCache,
    loadProjectsList: () => Promise<BbProjectListItem[]>,
  ): Promise<{
    projectId?: string;
    routingRepoRoot?: string;
    resolutionBlocked?: boolean;
  }> => {
    let projects: BbProjectListItem[];
    try {
      projects = await loadProjectsList();
    } catch (e) {
      bb.log.warn(`orchestrator: checkout-notice projects.list: ${describeError(e)}`);
      return { resolutionBlocked: true };
    }

    const copyHost = hostIdOrNull(hostScope.hostId);
    const localHost = hostIdOrNull(hostScope.localHostId);
    const matches = new Set<string>();
    let resolutionFailed = false;
    for (const project of projects) {
      if (!project.id) continue;
      const rawPath = defaultLocalPathOnHost(project, copyHost, localHost);
      if (!rawPath) continue;
      try {
        const canonical = await canonicalExistingPath(rawPath, realpathCache);
        if (canonical === copyRepoRoot) matches.add(project.id);
      } catch (e) {
        bb.log.warn(
          `orchestrator: checkout-notice project path ${project.id}: ${describeError(e)}`,
        );
        resolutionFailed = true;
      }
    }
    if (resolutionFailed) return { resolutionBlocked: true };
    if (matches.size > 1) return { resolutionBlocked: true };
    if (matches.size === 1) {
      return { projectId: [...matches][0], routingRepoRoot: copyRepoRoot };
    }

    const fallback = store.projectIdForNormalizedRepoRoot(copyRepoRoot, hostScope);
    if (fallback.ambiguous) return { resolutionBlocked: true };
    if (fallback.projectId) {
      return { projectId: fallback.projectId, routingRepoRoot: copyRepoRoot };
    }
    return { routingRepoRoot: copyRepoRoot };
  };

  /** §24 п.3: вложенность с учётом границ каталогов — `/a/wt` не матчит
   * `/a/wt2` и `/a/wt `, но матчит `/a/wt` и `/a/wt/sub`. Прежний хук
   * подавлял собственные копии по вложенности; сервер обязан делать так же. */
  const pathInside = (child: string, parent: string): boolean =>
    child === parent ||
    child.startsWith(parent.endsWith(sepPath) ? parent : `${parent}${sepPath}`);

  const runCheckoutNotice = async (
    threadId: string,
    copy: string,
    branch: string,
    opts?: { hostId?: string | null },
  ): Promise<CheckoutNoticeResult> => {
    const line = `тред ${threadId} переключил копию ${copy} на ${branch}`;
    // §24 п.3 (PLUG-439): тред-источник не существует в BB (тест, чужой
    // BB_THREAD_ID) — строка не доставляется никому.
    let thr: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try {
      thr = await bb.sdk.threads.get({ threadId });
    } catch (e) {
      const reason = `тред-источник ${threadId} не найден в BB: ${describeError(e)}`;
      bb.log.warn(`orchestrator: checkout-notice не доставлена: ${reason}`);
      return { delivered: false, line, targets: [], reason };
    }
    const key = checkoutNoticeKey(threadId, copy, branch, opts?.hostId);
    const seen = checkoutNoticeSeen.get(key);
    if (seen !== undefined && Date.now() - seen < 60_000) {
      return { delivered: true, line, targets: [], duplicate: true };
    }

    const realpathCache: RealpathCache = new Map();
    let projectsListPromise: Promise<BbProjectListItem[]> | undefined;
    const loadProjectsListOnce = (): Promise<BbProjectListItem[]> => {
      if (!projectsListPromise) {
        projectsListPromise = (async () => {
          const listed = await bb.sdk.projects.list();
          if (!Array.isArray(listed)) {
            throw new Error("projects.list returned a non-array");
          }
          return listed as BbProjectListItem[];
        })();
      }
      return projectsListPromise;
    };
    // §35.7 / ADR-0051: сервер проверяет копию только на своём хосте.
    // Хук `post-checkout` передаёт свой хост через `--host`; тред-источник
    // знает хост через свою среду. Пока хост источника не подтверждён
    // (неизвестен, конфликтует с `--host` или отличается от хоста сервера),
    // локальный Git-зонд по пути копии запрещён: на этом хосте по тому же
    // пути может лежать другой репозиторий. Координаторы в таком случае не
    // маршрутизируются и не подавляются — живые обычные `callers` получают
    // уведомление.
    const serverHostId = hostIdOrNull(await localHostId());
    const srcFacts = thr as {
      environmentId?: string | null;
      hostId?: string | null;
      environmentHostId?: string | null;
      environment?: { id?: string | null; hostId?: string | null } | null;
    };
    const directSourceHost =
      hostIdOrNull(srcFacts.environment?.hostId) ??
      hostIdOrNull(srcFacts.environmentHostId) ??
      hostIdOrNull(srcFacts.hostId);
    const sourceEnvId =
      srcFacts.environmentId ??
      srcFacts.environment?.id ??
      store.byThreadId(threadId)?.result_env_id ??
      null;
    let envSourceHost: string | null = null;
    let sourceEnvPath: string | null = null;
    let sourceEnvFailed = false;
    if (sourceEnvId) {
      try {
        const env = await bb.sdk.environments.get({ environmentId: sourceEnvId });
        sourceEnvPath = typeof env?.path === "string" ? env.path : null;
        envSourceHost = hostIdOrNull(
          (env as { hostId?: string | null } | null)?.hostId,
        );
      } catch {
        // PLUG-457 / аудит #670: среда задана, но прочитать её не удалось —
        // это сбой проверки, а не подтверждение: устаревший локальный хост
        // треда не авторитетен, координаторы не маршрутизируются.
        envSourceHost = null;
        sourceEnvFailed = true;
      }
    }
    const threadSourceHost = directSourceHost ?? envSourceHost;
    // PLUG-457/#668: устаревший локальный хост треда не авторитетен, когда
    // его же среда живёт на другом хосте — такой источник не подтверждён.
    const staleSourceHostConflict = Boolean(
      directSourceHost && envSourceHost && directSourceHost !== envSourceHost,
    );
    const explicitSourceHost = hostIdOrNull(opts?.hostId);
    const sourceHostConflict =
      sourceEnvFailed ||
      staleSourceHostConflict ||
      (explicitSourceHost !== null &&
        threadSourceHost !== null &&
        explicitSourceHost !== threadSourceHost);
    const sourceHostId = sourceHostConflict
      ? null
      : (explicitSourceHost ?? threadSourceHost);
    const hostVerified =
      serverHostId !== null &&
      sourceHostId !== null &&
      sourceHostId === serverHostId;

    let checkedCopyHostId: string | null = null;
    let copyHostScope: RepoHostScope = { hostId: null, localHostId: null };
    let copyProjectId: string | undefined;
    let routingRepoRoot: string | undefined;
    let resolutionBlocked = true;

    if (!hostVerified) {
      bb.log.warn(
        `orchestrator: checkout-notice ${copy}: хост источника не подтверждён` +
          ` (сервер ${serverHostId ?? "неизвестен"}, источник ${sourceHostId ?? "неизвестен"}` +
          `${sourceHostConflict ? ", конфликт с --host" : ""}); координаторы не маршрутизируются`,
      );
    } else {
    checkedCopyHostId = serverHostId;
    const baseCopyHostScope: RepoHostScope = {
      hostId: checkedCopyHostId,
      localHostId: checkedCopyHostId,
    };
    // PLUG-457 (заход 50, блокер #1): ровно ОДИН `realpath(copy)` на
    // уведомление. Результат сразу кладём под оба ключа (`copy` и
    // подтверждённый алиас ФС), поэтому ни Git-зонд, ни карты сохранённых
    // путей, ни `delegationRefs`/`ownerCopyRoots` не канонизируют копию
    // повторно — даже если `copy` зарегистрированный симлинк.
    const copyOutcome: RealpathOutcome = await realpathFs(copy).then(
      (value): RealpathOutcome => ({ ok: true, value }),
      (error): RealpathOutcome => ({ ok: false, error }),
    );
    const storedCopy = Promise.resolve(copyOutcome);
    realpathCache.set(copy, storedCopy);
    if (copyOutcome.ok && !realpathCache.has(copyOutcome.value)) {
      realpathCache.set(copyOutcome.value, storedCopy);
    }
    let rootResolution: {
      repoRoot?: string;
      notRepo: boolean;
      failed: boolean;
      failureReason?: string;
    };
    if (copyOutcome.ok) {
      rootResolution = await resolveCopyRepoRoot(
        copyOutcome.value,
        realpathCache,
      );
    } else {
      // `realpath` копии не удался: зонд Git по неизвестному пути не нужен.
      // `ENOENT`/`ENOTDIR` — исчезнувший путь, иначе — сбой проверки.
      const copyCode = (copyOutcome.error as NodeJS.ErrnoException | undefined)
        ?.code;
      rootResolution =
        copyCode === "ENOENT" || copyCode === "ENOTDIR"
          ? { notRepo: true, failed: false }
          : { notRepo: false, failed: true, failureReason: "git-error" };
    }
    const canonicalRepoPaths = await canonicalRepoPathMap(
      baseCopyHostScope,
      realpathCache,
    );
    copyHostScope = {
      ...baseCopyHostScope,
      canonicalPaths: canonicalRepoPaths.map,
      legacyMetaCanonicalPaths: canonicalRepoPaths.legacyMetaMap,
    };
    if (rootResolution.failed) {
      bb.log.warn(`orchestrator: checkout-notice git probe failed for ${copy}`);
    }
    // PLUG-457 (правка 2): ошибка `realpath` самой копии при подтверждённом
    // корне Git так же скрывает симлинк-конфликт проектов, как и ошибка
    // канонизации сохранённых путей. Считаем её ДО отбора обоих путей
    // доставки координаторам (owner-copy и `callers`).
    const copyRealpathFailed =
      !copyOutcome.ok &&
      (copyOutcome.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT" &&
      (copyOutcome.error as NodeJS.ErrnoException | undefined)?.code !== "ENOTDIR";
    if (copyRealpathFailed) {
      bb.log.warn(
        `orchestrator: checkout-notice realpath copy ${copy}: ${describeError(
          copyOutcome.ok ? undefined : copyOutcome.error,
        )}`,
      );
    }
    // §35.7 п.3 / ADR-0051: ошибка канонизации сохранённых путей или самой
    // копии (`EACCES`/`EIO`/`ELOOP`, не `ENOENT`/`ENOTDIR`) скрывает возможный
    // симлинк-конфликт проектов. Любая ошибка `realpath` копии, включая
    // исчезнувшую, исключает координаторов из обоих путей доставки.
    resolutionBlocked = rootResolution.failed || canonicalRepoPaths.failed || !copyOutcome.ok;
    if (rootResolution.repoRoot) {
      const projectResolution = await resolveCopyProject(
        rootResolution.repoRoot,
        copyHostScope,
        realpathCache,
        loadProjectsListOnce,
      );
      resolutionBlocked = resolutionBlocked || projectResolution.resolutionBlocked === true;
      copyProjectId = projectResolution.projectId;
      routingRepoRoot = projectResolution.routingRepoRoot;
    }
    // §35.7 п.3 / ADR-0051: при любом неподтверждённом репозитории
    // (`notRepo`, исчезнувший/недоступный путь, `bare`, `git-error`)
    // фоллбэк на `thr.projectId` запрещён — `copyProjectId`/`routingRepoRoot`
    // остаются пустыми, поэтому координаторы исключаются из обоих путей
    // доставки, а живые не-координаторские `callers` сохраняются.
    if (resolutionBlocked) {
      copyProjectId = undefined;
      routingRepoRoot = undefined;
    }

    const canonicalCopy = copyOutcome.ok
      ? normalizeWorktreePath(copyOutcome.value)
      : normalizeWorktreePath(copy);
    const sourceIsOrchestrator = store.threadRole(threadId)?.role === "orchestrator";
    if (sourceIsOrchestrator) {
      const owned = store.coordinatorWorktreeAndReleasePaths(threadId, copyHostScope);
      // §35.7 п.3 / ADR-0051 (аудит выкладки PLUG-457): ошибка канонизации
      // любого сохранённого пути (`EACCES`/`EIO`/`ELOOP`, не `ENOENT`/`ENOTDIR`)
      // скрывает возможный симлинк-конфликт. Она должна отключать подавление и
      // оба пути доставки координаторам ДО их выбора, сохраняя живых обычных
      // `callers`. Флаг собираем со всех вызовов `canonicalPath` ниже.
      let canonicalizationFailed = false;
      // §24 п.3 / §35.7 (аудит выкладки PLUG-457): собственные ворктри
      // координатора канонизируются ДО расчёта owner-copy. Вложенный
      // самостоятельный репозиторий `<coord-wt>/subrepo` не должен считаться
      // основной копией владельца только потому, что Git вернул его корень.
      const ownedWorktreeEntries = await Promise.all(
        owned.worktreePaths.map((p) =>
          canonicalPath(p, copyHostScope, realpathCache),
        ),
      );
      if (ownedWorktreeEntries.some((entry) => entry.failed)) {
        canonicalizationFailed = true;
      }
      const ownedWorktreePaths = new Set<string>(
        ownedWorktreeEntries.map((entry) => entry.path),
      );
      const insideOwnedWorktree = [...ownedWorktreePaths].some((wt) =>
        pathInside(canonicalCopy, wt),
      );
      // §35.7: основная копия владельца (owner-copy) никогда не подавляется.
      // Это `repo_root` собственных `coordinator_worktrees` координатора,
      // `repo_root` активных локальных выкладок и основной локальный путь
      // проекта на текущем хосте из `projects.list()`.
      const ownerCopyEntries = await Promise.all([
        // §35.7 п.3 (#661): старые записи `coordinator_worktrees.repo_root`
        // с суффиксом `/repo/.git` — подтверждённый каталог метаданных;
        // канонизируем через `legacyMetaCanonicalPaths` (снятие `/.git`).
        ...owned.worktreeRepoRoots
          .filter((root): root is string => Boolean(root))
          .map((root) =>
            canonicalPath(root, copyHostScope, realpathCache, true),
          ),
        // §35.7 п.3: `repo_root` активных локальных выкладок координатора
        // тоже защищает owner-copy — даже при ошибке зонда Git и доступе
        // к основной копии через симлинк. Новые выкладки с `host_id` хранят
        // точный рабочий корень, поэтому `/.git` здесь не снимаем.
        ...owned.activeReleaseRepoRoots
          .filter((root): root is string => Boolean(root))
          .map((root) =>
            canonicalPath(root, copyHostScope, realpathCache, false),
          ),
      ]);
      if (ownerCopyEntries.some((entry) => entry.failed)) {
        canonicalizationFailed = true;
      }
      const ownerCopyRoots = new Set<string>(
        ownerCopyEntries.map((entry) => entry.path),
      );
      // §35.7 п.3 (аудит выкладки PLUG-457): канонический основной путь проекта
      // на локальном хосте подсказывает только `projects.list()`. Загружается
      // всегда при проверке `sourceIsOrchestrator`, не только на сбое зонда Git.
      // Не удалось подтвердить список путей (ошибка или неизвестный хост) —
      // fail-closed: не подавляем вообще, чтобы не скрыть неизвестную owner-copy.
      // §35.7 п.3 (аудит выкладки PLUG-457 #655): ошибка доступа/ФС при
      // канонизации сохранённых путей (`canonicalRepoPaths.failed`) или самой
      // проверяемой копии (`EACCES`/`EIO`/`ELOOP`, не `ENOENT`/`ENOTDIR`)
      // скрывает возможный симлинк-конфликт owner-copy — подавление запрещено.
      let suppressionBlocked = canonicalRepoPaths.failed || copyRealpathFailed;
      const localHost = hostIdOrNull(copyHostScope.localHostId);
      if (!localHost) {
        suppressionBlocked = true;
      } else {
        try {
          const listed = await loadProjectsListOnce();
          for (const project of listed) {
            const rawPath = defaultLocalPathOnHost(project, localHost, localHost);
            if (!rawPath) continue;
            // §35.7 п.3 (#655): `canonicalPath` проглатывал ошибку доступа и
            // возвращал исходную строку. `canonicalExistingPath` игнорирует
            // только `ENOENT`/`ENOTDIR`, а `EACCES`/`EIO`/`ELOOP` пробрасывает
            // наружу — внешний `catch` заблокирует подавление.
            const canonical = await canonicalExistingPath(rawPath, realpathCache);
            if (canonical) ownerCopyRoots.add(canonical);
          }
        } catch (e) {
          bb.log.warn(
            `orchestrator: checkout-notice projects.list: ${describeError(e)}`,
          );
          suppressionBlocked = true;
        }
      }
      // §35.7 п.3 (аудит выкладки PLUG-457 #648): `ownerCopyRoots` — только
      // ПОДТВЕРЖДЁННЫЕ основные пути: зарегистрированные корни ворктри/выкладок
      // координатора и основной локальный путь проекта из `projects.list()`.
      // Корень проверяемой копии сюда не добавляется: локальная среда делегации
      // может сама быть отдельным Git-репозиторием, и её корень не делает копию
      // основной — такую копию подавляет проверка `delegationRefs` ниже.
      const isConfirmedOwnerCopy = ownerCopyRoots.has(canonicalCopy);
      const releaseServiceEntries = await Promise.all(
        owned.activeReleaseServicePaths.map((p) =>
          canonicalPath(p, copyHostScope, realpathCache),
        ),
      );
      if (releaseServiceEntries.some((entry) => entry.failed)) {
        canonicalizationFailed = true;
      }
      const ownedReleaseServicePaths = new Set<string>(
        releaseServiceEntries
          .map((entry) => entry.path)
          .filter((p) => !ownerCopyRoots.has(p)),
      );
      // §24 п.3: собственные копии координатора подавляются и по вложенности
      // (например `<coord-wt>/nested-wt` до записи среды делегации) — так же,
      // как это делал прежний хук. `ownedWorktreePaths` уже отфильтрованы по
      // хосту проверки; исключение для основной копии владельца сохраняется.
      // §35.7 п.3 (аудит выкладки PLUG-457 #659): обход `delegationRefs`
      // выполняется ПОЛНОСТЬЮ, без остановки на первом совпадении. Иначе
      // совпавшая делегация, стоящая перед недоступной (`EACCES`), скрывала
      // ошибку канонизации — и живой обычный `caller` терял уведомление.
      let matchedDelegationCopy = false;
      {
        // PLUG-457/#668: одна среда запрашивается один раз на уведомление —
        // её хост сверяется с `environmentHostId` дочернего треда.
        const envCache = new Map<
          string,
          Promise<
            | { ok: true; hostId: string | null; path: string | null }
            | { ok: false }
          >
        >();
        const loadEnvironment = (envId: string) => {
          const hit = envCache.get(envId);
          if (hit) return hit;
          const p = bb.sdk.environments.get({ environmentId: envId }).then(
            (env) => ({
              ok: true as const,
              hostId: hostIdOrNull(
                (env as { hostId?: string | null } | null)?.hostId,
              ),
              path: typeof env?.path === "string" ? env.path : null,
            }),
            () => ({ ok: false as const }),
          );
          envCache.set(envId, p);
          return p;
        };
        for (const ref of owned.delegationRefs) {
          const candidates = new Set<string>();
          if (ref.threadId) {
            try {
              // PLUG-457: карточку дочернего треда читаем ДО среды — её
              // актуальный `environmentId` авторитетен, и устаревший
              // `result_env_id` (`ref.envId`) не должен запрашиваться вовсе,
              // если тред уже переехал на другую среду.
              const child = await bb.sdk.threads.get({ threadId: ref.threadId });
              const facts = child as {
                environmentId?: string | null;
                environmentPath?: string | null;
                hostId?: string | null;
                environmentHostId?: string | null;
                environment?: {
                  id?: string | null;
                  path?: string | null;
                  hostId?: string | null;
                } | null;
              };
              const childEnvId = facts.environmentId ?? facts.environment?.id ?? null;
              const directHost =
                hostIdOrNull(facts.environment?.hostId) ??
                hostIdOrNull(facts.environmentHostId) ??
                hostIdOrNull(facts.hostId);
              const boundEnvId = childEnvId ?? ref.envId ?? null;
              // Аудит выкладки PLUG-457 (#672): актуальный `childEnvId`
              // авторитетен — прежняя среда из `result_env_id` (`ref.envId`)
              // не подмешивается, когда тред уже переехал. `ref.envId` остаётся
              // резервом только при отсутствии актуального идентификатора.
              const boundEnv = boundEnvId !== null ? await loadEnvironment(boundEnvId) : null;
              const boundEnvHost = boundEnv?.ok ? boundEnv.hostId : null;
              // §35.7 п.3 / ADR-0051 (аудит #670): если идентификатор среды
              // известен, ошибка её чтения — сбой проверки, а не подтверждение
              // локальности: устаревший локальный `environmentHostId` не должен
              // подавлять уведомление. Такая привязка целиком исключается.
              const envReadFailed = boundEnvId !== null && !boundEnv?.ok;
              // §35.7 п.3 / ADR-0051 (аудит #668): устаревший локальный
              // `environmentHostId` дочернего треда не должен подавлять
              // уведомление, когда среда той же копии живёт на другом хосте.
              const hostConflict = Boolean(
                directHost && boundEnvHost && directHost !== boundEnvHost,
              );
              if (!envReadFailed && !hostConflict) {
                // PLUG-457 (аудит выкладки #673): `hostId = null` у среды не
                // значит «локальный хост». Если дочерний тред указывает на
                // удалённый хост, подтверждение берётся от него, иначе путь
                // среды удалённого треда подавил бы локальный checkout.
                const effectiveHost =
                  boundEnv?.ok && boundEnv.hostId ? boundEnv.hostId : directHost;
                if (
                  boundEnv?.ok &&
                  boundEnv.path &&
                  hostScopeIncludesHost(effectiveHost, copyHostScope)
                ) {
                  candidates.add(boundEnv.path);
                }
                // Аудит #670: старая запись БЕЗ идентификатора среды
                // (`boundEnvId === null`) сохраняет прежнюю обработку
                // `directPaths`; при известной среде подтверждение берётся
                // только с хоста среды (или подтверждённого `directHost`).
                // Аудит выкладки PLUG-457 (#671): подтверждённый путь среды
                // из SDK (`boundEnv.path`) авторитетнее устаревшего пути из
                // карточки дочернего треда. Пути карточки добавляем только при
                // отсутствии подтверждённого пути среды.
                const hasConfirmedEnvPath = Boolean(boundEnv?.ok && boundEnv.path);
                const useDirectPaths =
                  !hasConfirmedEnvPath &&
                  (boundEnvId !== null
                    ? Boolean(
                        effectiveHost &&
                          hostScopeIncludesHost(effectiveHost, copyHostScope),
                      )
                    : directHost
                      ? hostScopeIncludesHost(directHost, copyHostScope)
                      : hostScopeIncludesHost(null, copyHostScope));
                if (useDirectPaths) {
                  if (typeof facts.environmentPath === "string") {
                    candidates.add(facts.environmentPath);
                  }
                  if (typeof facts.environment?.path === "string") {
                    candidates.add(facts.environment.path);
                  }
                }
              }
            } catch {
              // Если карточку дочернего треда прочитать не удалось, прежнее
              // поведение для среды делегации сохраняется (§35.7 п.3).
              const refEnv = ref.envId ? await loadEnvironment(ref.envId) : null;
              if (
                refEnv?.ok &&
                refEnv.path &&
                hostScopeIncludesHost(refEnv.hostId, copyHostScope)
              ) {
                candidates.add(refEnv.path);
              }
            }
          } else if (ref.envId) {
            const refEnv = await loadEnvironment(ref.envId);
            if (
              refEnv.ok &&
              refEnv.path &&
              hostScopeIncludesHost(refEnv.hostId, copyHostScope)
            ) {
              candidates.add(refEnv.path);
            }
          }
          const canonicalCandidates = await Promise.all(
            [...candidates].map((candidate) =>
              canonicalPath(candidate, copyHostScope, realpathCache),
            ),
          );
          if (canonicalCandidates.some((entry) => entry.failed)) {
            canonicalizationFailed = true;
          }
          if (canonicalCandidates.some((entry) => entry.path === canonicalCopy)) {
            matchedDelegationCopy = true;
          }
        }
      }
      // §35.7 п.3 / ADR-0051: неподтверждённая канонизация сохранённого пути
      // отключает подавление и оба пути доставки координаторам ДО возврата.
      // Обычные живые `callers` при этом сохраняются.
      if (canonicalizationFailed) {
        suppressionBlocked = true;
        resolutionBlocked = true;
        copyProjectId = undefined;
        routingRepoRoot = undefined;
      }
      const suppressed =
        !suppressionBlocked &&
        !isConfirmedOwnerCopy &&
        (insideOwnedWorktree ||
          ownedReleaseServicePaths.has(canonicalCopy) ||
          matchedDelegationCopy);
      if (suppressed) {
        return { delivered: false, line, targets: [], suppressed: true };
      }
    }
    }

    const callerCandidates = new Set<string>();
    // PLUG-457 (правка 1): кандидатов из `coordinator_thread_id` делегации/помощника
    // отмечаем отдельно — координаторство не обязано иметь строку в `thread_roles`,
    // а значит фильтр активности и проекта надо применять и к ним.
    const coordinatorCallers = new Set<string>();
    const helper = store.helperByThreadId(threadId);
    if (helper) {
      if (helper.caller_thread_id) callerCandidates.add(helper.caller_thread_id);
      if (helper.coordinator_thread_id) {
        callerCandidates.add(helper.coordinator_thread_id);
        coordinatorCallers.add(helper.coordinator_thread_id);
      }
    }
    const del = store.byThreadId(threadId);
    if (del?.coordinator_thread_id) {
      callerCandidates.add(del.coordinator_thread_id);
      coordinatorCallers.add(del.coordinator_thread_id);
    }
    if (thr.parentThreadId) callerCandidates.add(thr.parentThreadId);
    callerCandidates.delete(threadId);
    coordinatorCallers.delete(threadId);
    const coordinatorRoutingConfirmed =
      !resolutionBlocked &&
      checkedCopyHostId !== null &&
      Boolean(copyProjectId || routingRepoRoot);
    // PLUG-457: один снимок активных координаторов и одна проверка живости на
    // тред за уведомление — `callers` и `ownerThread` делят их, поэтому
    // `threads.get` для треда-координатора вызывается ровно один раз.
    const threadFactsCache = new Map<string, Promise<any | null>>();
    const threadFactsOnce = (id: string): Promise<any | null> => {
      const hit = threadFactsCache.get(id);
      if (hit) return hit;
      const p = bb.sdk.threads.get({ threadId: id }).then(
        (thread) => thread ?? null,
        () => null,
      );
      threadFactsCache.set(id, p);
      return p;
    };
    const threadIsLiveOnce = async (id: string): Promise<boolean> => {
      const thread = await threadFactsOnce(id);
      return Boolean(thread && thread.archivedAt == null && thread.deletedAt == null);
    };
    const activeCoordinatorList = coordinatorRoutingConfirmed
      ? store.alertActiveCoordinatorThreadIds({
          projectId: copyProjectId ?? null,
          repoRoot: routingRepoRoot ?? null,
          hostId: copyHostScope.hostId,
          localHostId: copyHostScope.localHostId,
          canonicalPaths: copyHostScope.canonicalPaths ?? null,
          legacyMetaCanonicalPaths: copyHostScope.legacyMetaCanonicalPaths ?? null,
          now: now(),
          isShadowProject: isShadowProjectId,
        })
      : [];
    const activeCoordinatorIds = new Set(activeCoordinatorList);
    const isCoordinatorThread = (id: string): boolean =>
      store.threadRole(id)?.role === "orchestrator" ||
      coordinatorCallers.has(id) ||
      store.isKnownCoordinatorThread(id);
    const callers = new Set<string>();
    for (const caller of callerCandidates) {
      // PLUG-457 (правка 2): координатор определяется строкой роли, отметкой
      // из `del/helper.coordinator_thread_id` ИЛИ историей `store` —
      // `isKnownCoordinatorThread` ловит случай, когда кандидат попал в
      // `callers` только через `parentThreadId`, а координаторство видно
      // лишь по другой делегации/выкладке/очереди без строки в
      // `thread_roles`; без этого такой завершённый координатор обходил бы
      // проверку активности и проекта (§35.7 п.3).
      if (
        isCoordinatorThread(caller) &&
        (!coordinatorRoutingConfirmed || !activeCoordinatorIds.has(caller))
      ) {
        continue;
      }
      if (!(await threadIsLiveOnce(caller))) continue;
      callers.add(caller);
    }

    // §35.8 п.4: the source thread's own copy is reported separately from
    // the factual notice parents receive. A candidate equal to the switched
    // copy is not a separate copy.
    const copyForHint = (await canonicalPath(copy, copyHostScope, realpathCache)).path;
    const sourceCopyCandidates: string[] = [];
    const pushSourceCopy = (value: unknown) => {
      if (typeof value === "string" && value.trim() && !sourceCopyCandidates.includes(value)) {
        sourceCopyCandidates.push(value);
      }
    };
    const readEnvPath = async (envId: string | null | undefined): Promise<string | null> => {
      if (!envId) return null;
      if (envId === sourceEnvId) return sourceEnvPath;
      try {
        const env = await bb.sdk.environments.get({ environmentId: envId });
        return typeof env?.path === "string" ? env.path : null;
      } catch {
        return null;
      }
    };
    pushSourceCopy(await readEnvPath(del?.result_env_id ?? null));
    pushSourceCopy(await readEnvPath(sourceEnvId));
    pushSourceCopy((thr as { environmentPath?: string | null }).environmentPath);
    pushSourceCopy((thr as { environment?: { path?: string | null } | null }).environment?.path);
    pushSourceCopy(worktreeStore.liveByThread(threadId)?.worktree_path ?? null);
    let sourceOwnCopy: string | null = null;
    for (const candidate of sourceCopyCandidates) {
      const canonical = await canonicalPath(candidate, copyHostScope, realpathCache);
      if (canonical.path !== copyForHint) {
        sourceOwnCopy = candidate;
        break;
      }
    }
    const sourceRole = store.threadRole(threadId)?.role;
    const ownCopyHint = sourceOwnCopy
      ? t("chk.ownCopy", { path: sourceOwnCopy })
      : sourceRole === "orchestrator"
        ? t("chk.ownCopyOrchestrator")
        : t("chk.ownCopyExecutor");

    // §35.8 п.4: owner notification only to a live orchestrator of the same
    // project. Active candidates retain the store's routing order; a role or
    // project conflict rejects the candidate instead of widening the search.
    let ownerThread: string | undefined;
    if (coordinatorRoutingConfirmed) {
      for (const candidate of activeCoordinatorList) {
        if (candidate === threadId) continue;
        const facts = await threadFactsOnce(candidate);
        if (!facts || facts.archivedAt != null || facts.deletedAt != null) continue;
        const candidateRole = store.threadRole(candidate)?.role;
        if (candidateRole && candidateRole !== "orchestrator") continue;
        if (
          copyProjectId &&
          typeof facts.projectId === "string" &&
          facts.projectId &&
          facts.projectId !== copyProjectId
        ) {
          continue;
        }
        ownerThread = candidate;
        break;
      }
    }
    const targets = [...new Set([...(ownerThread ? [ownerThread] : []), ...callers])].filter(
      (x) => x !== threadId && !store.isRoleDetached(x),
    );
    if (!targets.length) {
      bb.log.warn(`orchestrator: checkout-notice не доставлена без живых адресатов: ${line}`);
      return { delivered: false, line, targets: [], ownCopyHint };
    }
    let delivered = false;
    for (const target of targets) {
      try {
        await sendToThread({
          threadId: target,
          mode: "queue-if-active",
          input: [{
            type: "text",
            text: `[orchestrator] ${line}` +
              (callers.has(target)
                ? ` ${sourceOwnCopy
                    ? t("chk.callerOwnCopy", { thread: threadId, path: sourceOwnCopy })
                    : t("chk.callerNoCopy", { thread: threadId })}`
                : ""),
            mentions: [],
          }],
        } as never);
        delivered = true;
      } catch (e) {
        bb.log.warn(`orchestrator: checkout-notice → ${target}: ${describeError(e)}`);
      }
    }
    if (delivered) checkoutNoticeSeen.set(key, Date.now());
    if (!delivered) bb.log.warn(`orchestrator: checkout-notice не доставлена: ${line}`);
    return { delivered, line, targets, ownCopyHint };
  };

  const checkoutNotice = (
    threadId: string,
    copy: string,
    branch: string,
    opts?: { hostId?: string | null },
  ): Promise<CheckoutNoticeResult> => {
    const key = checkoutNoticeKey(threadId, copy, branch, opts?.hostId);
    const line = `тред ${threadId} переключил копию ${copy} на ${branch}`;
    const running = checkoutNoticeInFlight.get(key);
    if (running) {
      return running.then(
        (first) =>
          first.delivered
            ? { delivered: true, line, targets: [], duplicate: true, ...(first.ownCopyHint ? { ownCopyHint: first.ownCopyHint } : {}) }
            : checkoutNotice(threadId, copy, branch, opts),
        () => checkoutNotice(threadId, copy, branch, opts),
      );
    }
    const execution = runCheckoutNotice(threadId, copy, branch, opts).finally(() => {
      checkoutNoticeInFlight.delete(key);
    });
    checkoutNoticeInFlight.set(key, execution);
    return execution;
  };

  /** §22.1 (ревью): write the leaks snapshot for EVERY configured
   * project on settings load and on every settings save — a fresh
   * worktree scans staged diffs against current rules before any
   * release ever ran. Best-effort throughout. */
  const syncLeaksSnapshots = async () => {
    syncHookRegistries();
    const config = releaseConfig.config;
    if (!config?.projects || !Object.keys(config.projects).length) return;
    const list = await bbCli.run(["project", "list", "--json"], {
      timeoutMs: 30_000,
    });
    if (list.exitCode !== 0) return;
    let projects: BbProjectListItem[];
    try {
      const parsed: unknown = JSON.parse(list.stdout);
      if (!Array.isArray(parsed)) return;
      projects = parsed as BbProjectListItem[];
    } catch {
      return;
    }
    const localHost = String((await localHostId()) ?? "");
    for (const pid of Object.keys(config.projects)) {
      const repo = projectRepoPath(projects, pid, localHost, localHost);
      if (!repo) continue;
      try {
        await leaksSnapshot(repo, pid);
      } catch {
        // one project's write must not starve the rest
      }
    }
  };
  // ADR-0049: the step-1 gate and exact-negative scan need the server's
  // own write-once/atomic-spawn contract. BB >=0.50.0 is the versioned
  // proof; newer servers may additionally expose explicit capability
  // flags in system.config.
  const serverCapabilities = async () => {
    const system = bb.sdk.system as unknown as {
      config?: () => Promise<Record<string, unknown>>;
      version?: () => Promise<{ currentVersion?: string }>;
    };
    const cfg = (await system.config?.().catch(() => undefined)) ?? {};
    const ver = await system.version?.().catch(() => undefined);
    const caps =
      cfg.serverCapabilities && typeof cfg.serverCapabilities === "object"
        ? (cfg.serverCapabilities as Record<string, unknown>)
        : cfg.capabilities && typeof cfg.capabilities === "object"
          ? (cfg.capabilities as Record<string, unknown>)
          : {};
    const version =
      ver?.currentVersion ??
      (typeof cfg.bbVersion === "string" ? cfg.bbVersion : undefined) ??
      (typeof cfg.serverVersion === "string" ? cfg.serverVersion : undefined) ??
      (typeof cfg.version === "string" ? cfg.version : undefined) ??
      null;
    return {
      atomicThreadSpawnMetadata: caps.atomicThreadSpawnMetadata === true,
      immutablePluginMetadata: caps.immutablePluginMetadata === true,
      version,
    };
  };
  const stepsDeps = {
    store,
    serverCapabilities,
    bbCli,
    threads: bb.sdk.threads as unknown as DelegateThreads,
    primaryHostId,
    // §22.2: the published-base check needs git (cmd) and the local
    // host id to skip worktrees spawned on another machine.
    cmd,
    localHostId,
    leaksSnapshot,
    gitInstructions: (pid?: string | null) =>
      effectiveGitInstructions(projectBehavior(pid).gitInstructions, t),
    policy: () => currentRoutePolicy().policy,
    loadPolicyForProject: (pid: string | null | undefined) =>
      loadPolicyForProject(pid, false),
    policyForProject: strictPolicyForProject,
    t,
    now,
    sleep,
    unavailableRoutes: () => new Set(policyLoad.unavailableRoutes),
    workGraphMode: (pid?: string) => getWorkGraphMode(pid),
    approvalMode: getApprovalMode,
    resolveRepoRoot: async (row: DelegationRow) => {
      const wt = await resolveWorktreeContext(row.coordinator_thread_id, row.project_id ?? undefined, undefined).catch(() => null);
      return wt?.repoRoot;
    },
    resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
    publicEgress: publicEgressRuntime,
    onPublicEgressDenied,
    workerPoolHealth,
    onRemoteDelegationStarted: (row: DelegationRow) => {
      watchdog.startRemoteLease(row);
      watchdog.startRemoteCheckpoints(row);
    },
    log: bb.log,
  };
  const watchdogThreads: WatchdogThreads = {
    get: (a) => bb.sdk.threads.get(a),
    events: {
      list: (a) =>
        bb.sdk.threads.events.list(a as never) as never,
    },
    queuedMessages: {
      list: (a) => bb.sdk.threads.queuedMessages.list(a),
      delete: (a) => bb.sdk.threads.queuedMessages.delete(a),
    },
    send: (a) => sendToThread(a),
    stop: (a) => bb.sdk.threads.stop(a),
    archive: (a) => bb.sdk.threads.archive(a),
    updatePluginMetadata: (a) => bb.sdk.threads.updatePluginMetadata(a as never),
    output: (a) => bb.sdk.threads.output(a),
    update: (a) => bb.sdk.threads.update(a as never),
    // §4 r30 (е 4): the own-spawn label lookup for `dispatching` rows
    // without `thread_id` — children of the coordinator + the
    // `pluginMetadata.delegationId` read per candidate.
    list: (a) => bb.sdk.threads.list(a) as never,
    getPluginMetadata: (a: { threadId: string }) =>
      bb.sdk.threads.getPluginMetadata(a),
  };
  const pluginDataDir = () => {
    try {
      return joinPath(
        bb.server.experimental_dataDir,
        "plugins",
        bb.pluginId,
      );
    } catch {
      // §17.3 (мелко 9): the token dir must be ONE path the plugin and
      // hooks/install.mjs both know — the installer's default
      // `~/.bb/plugins/orchestrator`, never a per-boot /tmp a reinstalled
      // hook would not find tokens in.
      return joinPath(homedir(), ".bb", "plugins", "orchestrator");
    }
  };
  /** `bb environment show <id> --json` — the env's own facts (§4.1,
   * §14). Shared by `environmentOf` below and release's copy lookup
   * (PLUG-229): an SDK thread has `environmentId` only, so
   * `releaseThreadsGet` fills `environmentPath`/`environmentBranchName`
   * from here — for the executor's copy and, on a merged round, the
   * coordinator's. */
  const environmentFacts = (envId: string) =>
    runJson<{
      id?: string;
      path?: string;
      hostId?: string | null;
      branchName?: string;
      mergeBaseBranch?: string | null;
      baseBranch?: string | { name?: string } | null;
    }>(bbCli, ["environment", "show", envId, "--json"]);
  // Janitor is created after releaseDeps — the lazy taskCleanup
  // seam above reads this binding on each pump tick.
  let janitor: ReturnType<typeof createJanitor> | undefined;
  const releaseDeps = {
    store,
    // §36.4а HANDOFF п.3 (PLUG-564): reminder line on the release line.
    handoffReminder: (threadId: string, text: string) =>
      keepAliveServiceRef?.decorateHandoffReminder(threadId, text) ?? { text, accepted: () => {} },
    markCoordinatorGone: coordinatorRebinder.markCoordinatorGone,
    deliveriesHeld: coordinatorHold.deliveriesHeld,
    notifyCoordinator: notifyTaskCoordinator,
    workerPoolHealth,
    serverCapabilities,
    bbCli,
    cmd,
    localHostId,
    threads: {
      get: releaseThreadsGet(
        (a: { threadId: string }) => bb.sdk.threads.get(a),
        environmentFacts,
      ),
      send: (a: never) => sendToThread(a) as never,
      output: (a: { threadId: string }) =>
        bb.sdk.threads.output(a) as never,
      events: {
        list: (a: never) => bb.sdk.threads.events.list(a) as never,
      },
    },
    stepsDeps,
    loadPolicy: async () => policyLoad,
    loadPolicyForProject: (pid: string | null | undefined) =>
      loadPolicyForProject(pid, false),
    loadReleaseConfig: () => releaseConfig,
    probes,
    hooksDir: () => defaultHooksDir(),
    packetDir: () => joinPath(pluginDataDir(), "release-audit"),
    // §17.3 (С1): only the release-auditor dispatch goes through the
    // delegate queue — the outer release flow runs outside it.
    enqueue,
    commandRunner,
    commandRetentionDays: () =>
      positiveInt(currentSettings.retentionDays, 30),
    // PLUG-245 Б2 / §48.1 п.5: владелец замков и состояние этого экземпляра.
    instanceId: orchInstanceId,
    instanceState,
    now,
    // §24.1 п.1: doctor проверяет и служебную живую копию проекта,
    // строка владельцу о локальном core.hooksPath — фактическому адресату.
    liveCheckoutsFor: (repo: string) => liveCheckoutsForRepo(repo),
    notifyOwner: (line: string) => notifyOwnerLine(line),
    // §15 (r33.7) + release §2 п.2: автоочистка копий задачи. Уборщик
    // создаётся ниже — замыкание ленивое: пока его нет, метка уборки
    // ждёт следующего такта (release r11.39 п.2).
    taskCleanupReady: () => janitor !== undefined,
    taskCleanup: async (a: TaskCleanupArgs): Promise<TaskCleanupSummary> => {
      if (!janitor) throw new Error("janitor is not ready");
      return janitor.taskCleanup(a);
    },
    kbConfig: () => currentKb.config,
    markCoordinatorAction: (threadId: string | undefined | null) =>
      watchdog.markCoordinatorAction(threadId),
    workGraphMode: (pid?: string) => getWorkGraphMode(pid),
    log: bb.log,
    t,
  };
  // §18.1 (PLUG-247a): an installed pre-push is language-versioned —
  // sync it at startup too (a plugin update may have added MESSAGES).
  try {
    syncInstalledGateHooks(releaseDeps.hooksDir(), t);
  } catch (e) {
    bb.log.warn(`orchestrator: pre-push sync: ${describeError(e)}`);
  }
  // §48.5 п.1: recoverLiveCopiesAtStartup, reclaimOrphanBootstrapScanDirs и
  // resumeLiveCheckout перенесены в start() службы (первый такт и далее).
  void syncLeaksSnapshots().catch((e) => {
    if (isPluginDisposedError(e)) return;
    bb.log.warn(`orchestrator: leaks snapshot sync: ${describeError(e)}`);
  });
  const pumpRelease = async () => {
    await resumeLiveCheckout(migrationDeps()).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: live-checkout resume: ${describeError(e)}`);
    });
    await pumpReleases(releaseDeps).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator release pump: ${describeError(e)}`);
    });
  };

  const requestOwnerGateInteraction = async (
    task: TaskQueueRow,
    gateStage: "pre_code" | "pre_release",
  ): Promise<string | void> => {
    let threadId = task.coordinator_thread_id;
    if (!threadId) {
      const delegations = store.delegationsByTask(task.task_key);
      const active = delegations.find((d) => d.thread_id || d.coordinator_thread_id);
      if (active?.thread_id) {
        threadId = active.thread_id;
      } else if (active?.coordinator_thread_id) {
        threadId = active.coordinator_thread_id;
      }
    }
    if (!threadId) return;

    const title =
      gateStage === "pre_code"
        ? `[${task.task_key}] ${t("app.gatePreCode")}`
        : `[${task.task_key}] ${t("app.gatePreRelease")}`;

    const interactionId = `interaction-${task.task_key}-${gateStage}-${Date.now()}`;

    let taskPayload: Record<string, unknown> = {};
    try {
      if (task.payload) taskPayload = JSON.parse(task.payload);
    } catch {}
    const preSpecAmendSha =
      typeof taskPayload.pre_spec_amend_sha === "string" ? taskPayload.pre_spec_amend_sha : null;
    let specAmendContractBaseSha: string | undefined;
    let specAmendDriftPaths: string[] = [];
    if (preSpecAmendSha) {
      for (const row of store.delegationsByTask(task.task_key)) {
        try {
          const attach = row.attach ? JSON.parse(row.attach) : null;
          if (
            attach?.kind === "spec_review" &&
            attach.baseSha === preSpecAmendSha &&
            attach.headSha === task.spec_sha &&
            Array.isArray(attach.driftPaths)
          ) {
            specAmendDriftPaths = attach.driftPaths.filter((x: unknown) => typeof x === "string");
            specAmendContractBaseSha = typeof attach.contractBaseSha === "string" ? attach.contractBaseSha : undefined;
            break;
          }
        } catch {}
      }
    }

    const payload = {
      taskKey: task.task_key,
      gateStage,
      route: task.route,
      level: task.level,
      branch: task.branch,
      acceptanceSha: task.acceptance_sha,
      specSha: task.spec_sha,
      resultSha: task.result_sha,
      ...(specAmendContractBaseSha ? { specAmendContractBaseSha } : {}),
      ...(specAmendDriftPaths.length > 0 ? { specAmendDriftPaths } : {}),
      interactionId,
    };

    try {
      const reqPromise = bb.ui.requestInput({
        threadId,
        rendererId: "orchestrator-owner-gate",
        title,
        payload,
        timeoutMs: 3_600_000,
      });

      reqPromise
        .then((result) => {
          const current = store.getTask(task.task_key);
          if (
            current &&
            current.node === "owner_gate" &&
            current.status === "waiting_approval" &&
            current.interaction_id === interactionId
          ) {
            if (result.outcome === "cancelled") {
              const resolution = resolveTransition({
                route: task.route,
                node: "owner_gate",
                status: "waiting_approval",
                event: {
                  type: "owner_gate_timeout",
                  reason: `card cancelled (${result.reason})`,
                },
                mode: task.confirmation_mode,
                counters: extractCounters(task),
              });
              store.transitionTask({
                taskKey: task.task_key,
                expectedNode: "owner_gate",
                expectedStatus: "waiting_approval",
                toNode: resolution.toNode,
                toStatus: resolution.toStatus,
                actor: "orchestrator",
                reason: resolution.reason,
                updates: { interaction_id: null },
              });
            } else {
              store.transitionTask({
                taskKey: task.task_key,
                expectedNode: "owner_gate",
                expectedStatus: "waiting_approval",
                toNode: "owner_gate",
                toStatus: "waiting_approval",
                actor: "orchestrator",
                reason: "gate-submitted: card completed",
                updates: { interaction_id: null },
              });
            }
          }
        })
        .catch((err) => {
          if (isPluginDisposedError(err)) return;
          bb.log.warn(`orchestrator: owner gate interaction error: ${describeError(err)}`);
          try {
            const current = store.getTask(task.task_key);
            if (
              current &&
              current.node === "owner_gate" &&
              current.status === "waiting_approval" &&
              current.interaction_id === interactionId
            ) {
              store.transitionTask({
                taskKey: task.task_key,
                expectedNode: "owner_gate",
                expectedStatus: "waiting_approval",
                toNode: "owner_gate",
                toStatus: "waiting_approval",
                actor: "orchestrator",
                reason: `gate-error: card failed (${describeError(err)})`,
                updates: { interaction_id: null },
              });
            }
          } catch (e) {
            if (!isPluginDisposedError(e)) throw e;
          }
        });

      return interactionId;
    } catch (err) {
      bb.log.warn(`orchestrator: requestOwnerGateInteraction failed: ${describeError(err)}`);
    }
  };

  // ── §32.5 (PLUG-398): наблюдатель-сверка shadow ─────────────────────
  const trackerStatusClient = createTrackerStatusClient({
    plugins: () => bb.sdk?.plugins,
    cli: bbCli,
    log: bb.log,
  });
  const getTrackerStatus = trackerStatusFn(trackerStatusClient);
  const getTrackerStatuses = trackerStatusBatchFn(trackerStatusClient);
  const shadowSyncLastChecked = new Map<string, number>();
  const shadowEvalMemo = new Map<string, ShadowEvalMemoEntry>();
  store.eventObserver = (kind, doc) =>
    shadowObserveStoreEvent(store, kind, doc, {
      getMode: getWorkGraphMode,
      policy: (pid) => policyForProject(pid),
      now,
    });

  /** §32.5.1–§32.5.2 + §49.2 п.6: приём или следование после успешной ручной раздачи. */
  const observeShadowDelegate = async (input: {
    taskKey: string;
    level: string;
    kind?: string;
    noCode?: boolean;
    delegationId: number;
    coordinatorThreadId?: string;
    confirmedProject: ConfirmedTaskProject;
  }): Promise<void> => {
    try {
      const row = store.get(input.delegationId);
      const existing = store.getTask(input.taskKey);
      // §49.2 п.6–7: shadow observer derives working project via
      // `workingTaskProject` (`unlinked` never opens a new row).
      const projectId = workingTaskProject(store, input.taskKey, input.confirmedProject, {
        taskRow: existing,
      }).projectId;
      if (!projectId) return;
      const mode = getWorkGraphMode(projectId);
      if (mode !== "shadow") return;
      let attach: { kind?: string; specPaths?: string[] } = {};
      try {
        attach = row?.attach ? JSON.parse(row.attach) : {};
      } catch {}
      const reviewKind =
        input.kind === "review"
          ? ("review" as const)
          : input.kind === "spec_review" ||
              attach.kind === "spec_review" ||
              existing?.node === "spec_review"
            ? ("spec_review" as const)
            : ("review" as const);
      const closed =
        !!existing && (existing.status === "done" || existing.status === "cancelled");
      const adopting = !existing || closed;
      // §32.5.4 п. 3: по закрытой записи решает трекер — открыта (доработка)
      // → переоткрытие, закрыта или неизвестно → `closed-task-action`.
      let trackerStatus: string | null = null;
      if (closed) {
        try {
          trackerStatus = (await getTrackerStatus(input.taskKey)) ?? null;
        } catch (e) {
          bb.log.warn(`orchestrator: shadow observe delegate tracker: ${describeError(e)}`);
        }
      }
      const trackerRoute =
        !existing || trackerStatusIsOpen(trackerStatus)
          ? await trackerRouteViaCli(bbCli, input.taskKey)
          : null;
      // PLUG-480 §31.9 п.3.2: the async observer proves the code tip before
      // the synchronous mirror opens a post-code amendment.  continue_from
      // is evidence for the writer only, never for pre_spec_amend_sha.
      let verifiedCodeTip: string | null | undefined;
      let specAmendOpenFailure: "git-error" | "ambiguous" | "no-code" | undefined;
      const reopening = closed && trackerStatusIsOpen(trackerStatus);
      const coordinatorThreadId = row?.coordinator_thread_id ?? input.coordinatorThreadId ?? "";
      // A missing queue row is only treated as post-code when an accepted
      // contract S1 survives in task_spec_contracts (§31.9 PLUG-480 п.3.3);
      // executor evidence alone keeps the regular first adoption.  An
      // existing row follows applyShadowSpecAmendLifecycle (п.3.2): the tip is
      // proven whenever the task carries any post-code evidence.
      const effPolicy = policyForProject(projectId);
      const synthesizedOpening = existing ? null : synthesizeSpecEvidenceTask(store, input.taskKey, {
        policy: effPolicy,
        projectId,
        coordinatorThreadId,
      })?.task ?? null;
      const openingTask = existing ??
        (synthesizedOpening && resolveSpecAmendBaselineSha(store, synthesizedOpening) ? synthesizedOpening : null);
      const openingEvidence = collectSpecPostCodeEvidence(store, input.taskKey, effPolicy, existing);
      if (
        openingTask &&
        openingEvidence.anyEvidence &&
        isSpecLevel(effPolicy, input.level) &&
        (openingTask.node !== "spec" || reopening)
      ) {
        let openingPayload: Record<string, unknown> = {};
        try {
          openingPayload = openingTask.payload ? JSON.parse(openingTask.payload) : {};
        } catch {}
        if (!openingPayload.pre_spec_amend_sha || reopening) {
          // No process.cwd fallback here: adoption evidence must be checked in
          // the task project repository, never in whichever repository happened
          // to host the server process.
          const wt = await resolveWorktreeContext(coordinatorThreadId, projectId, undefined).catch(() => null);
          if (!wt?.repoRoot) {
            specAmendOpenFailure = "git-error";
          } else {
            const tip = await findVerifiedCodeTip(store, cmdRunner, wt.repoRoot, openingTask, effPolicy);
            if (!tip.ok) {
              specAmendOpenFailure = tip.reason === "ambiguous" ? "ambiguous" : "git-error";
            } else {
              verifiedCodeTip = tip.sha;
              if (!tip.sha) specAmendOpenFailure = "no-code";
            }
          }
        }
      }
      shadowObserveDelegate(store, {
        taskKey: input.taskKey,
        projectId,
        projectSource:
          input.confirmedProject.status === "confirmed" &&
          input.confirmedProject.projectId === projectId
            ? "tracker"
            : "unknown",
        coordinatorThreadId,
        level: input.level,
        reviewKind,
        noCode: input.noCode,
        docsOnlyRange: attach.kind === "spec_review" && (attach.specPaths?.length ?? 0) > 0,
        delegationId: input.delegationId,
        branch: row?.result_branch ?? null,
        trackerRoute,
        trackerStatus,
        approvalMode: getApprovalMode(projectId),
        policy: effPolicy,
        mode,
        now: now(),
        verifiedCodeTip,
        specAmendOpenFailure,
      });
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: shadow observe delegate: ${describeError(e)}`);
    }
  };

  const observeShadowMerge = async (
    ref: string,
    delegationId: number | null | undefined,
    projectId: string | null,
  ) => {
    if (!projectId) return;
    try {
      shadowObserveMerge(store, {
        taskKey: ref,
        projectId,
        delegationId: delegationId ?? null,
        mode: getWorkGraphMode(projectId),
        policy: policyForProject(projectId),
        now: now(),
      });
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: shadow observe merge: ${describeError(e)}`);
    }
  };

  /** §32.5.2: merge состоялся — только `merged`/`merged-upstream`. */
  const mergeLanded = (
    res: Awaited<ReturnType<typeof mergeDelegation>>,
  ): res is Extract<typeof res, { mergeStatus: string }> =>
    "mergeStatus" in res &&
    (res.mergeStatus === "merged" || res.mergeStatus === "merged-upstream");

  const observeShadowReleaseOutcome = async (
    taskKey: string,
    outcome: "auditing" | "refused",
  ) => {
    try {
      const task = store.getTask(taskKey);
      if (!task) return;
      shadowObserveRelease(store, {
        taskKey,
        outcome,
        mode: getWorkGraphMode(task.project_id),
        policy: policyForProject(task.project_id),
        now: now(),
      });
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator: shadow observe release: ${describeError(e)}`);
    }
  };

  const runShadowSync = (throttled: boolean) =>
    syncShadowTerminalStatuses(store, {
      getMode: getWorkGraphMode,
      getTrackerStatus,
      getTrackerStatuses,
      now,
      log: bb.log,
      ...(throttled
        ? { minIntervalMs: 60_000, lastChecked: shadowSyncLastChecked }
        : {}),
    });

  /** Координатор проекта для сообщений об истечении переопределения. */
  const projectCoordinatorThread = (projectId: string): string | undefined => {
    const tasks = store
      .listAllTasks()
      .filter((t) => t.project_id === projectId && t.coordinator_thread_id)
      .sort((a, b) => b.updated_at - a.updated_at);
    if (tasks[0]) return tasks[0].coordinator_thread_id;
    return store.latestCoordinatorThreadIdForProject(projectId);
  };

  /**
   * §32.5.6 п. 2: истёкшее переопределение удаляется через собственное
   * меню-намерение (source: menu, reason: override-expired), координатор
   * проекта получает сообщение с прежним и новым режимом.
   */
  let expiringOverrides = false;
  const expireWorkGraphOverrides = async (): Promise<void> => {
    if (expiringOverrides) return;
    const raw = currentSettings.workGraphProjects;
    const expired = expiredWorkGraphOverrides(raw, now());
    if (!expired.length) return;
    expiringOverrides = true;
    try {
      const rewritten = rewriteWorkGraphProjects(raw, {
        remove: expired.map((e) => e.projectId),
        now: now(),
      });
      if (!rewritten) return;
      pendingSettingReasons.set("workGraphProjects", "override-expired");
      recordMenuIntent("workGraphProjects");
      await settings.experimental_set({ workGraphProjects: rewritten.value });
      currentSettings = { ...currentSettings, workGraphProjects: rewritten.value };
      for (const e of expired) {
        const next = getWorkGraphMode(e.projectId);
        const thread = projectCoordinatorThread(e.projectId);
        const text =
          `[orchestrator] Срок переопределения режима графа для проекта ${e.projectId} истёк ` +
          `(${new Date(e.override.until!).toISOString()}${e.override.reason ? `, причина: ${e.override.reason}` : ""}): ` +
          `было ${e.override.mode}, стало ${next}.`;
        bb.log.warn(text);
        if (thread) pushToThread(thread, text);
      }
    } catch (err) {
      if (isPluginDisposedError(err)) return;
      bb.log.warn(`orchestrator: workGraphProjects expiry: ${describeError(err)}`);
    } finally {
      expiringOverrides = false;
    }
  };

  /** §32.5.6 п. 4: срок `off` дальше 24 ч от записи — обрезка с предупреждением. */
  const capOffOverrides = async (): Promise<void> => {
    // §32.5.6 п. 3: невалидный объект — предупреждение, режим наследуется
    parseWorkGraphOverrides(currentSettings.workGraphProjects, bb.log);
    const rewritten = rewriteWorkGraphProjects(currentSettings.workGraphProjects, {
      now: now(),
    });
    if (!rewritten || !rewritten.capped.length) return;
    bb.log.warn(
      `orchestrator: workGraphProjects: off override for ${rewritten.capped.join(", ")} exceeds 24 h; capped to 24 h`,
    );
    pendingSettingReasons.set("workGraphProjects", "off-override-capped");
    recordMenuIntent("workGraphProjects");
    await settings.experimental_set({ workGraphProjects: rewritten.value });
    currentSettings = { ...currentSettings, workGraphProjects: rewritten.value };
  };

  let cachedPumpRepoRoot: string | null = null;
  const pumpRunQueue = async () => {
    await expireWorkGraphOverrides();
    const projectsMap = getWorkGraphProjectsMap();
    const hasActiveProject = Object.values(projectsMap).some(
      (m) => m === "shadow" || m === "strict",
    );
    const mode = getWorkGraphMode();
    if (mode === "off" && !hasActiveProject) return;
    let repoRoot = cachedPumpRepoRoot ?? process.cwd();
    if (!cachedPumpRepoRoot || !existsSync(cachedPumpRepoRoot)) {
      try {
        const wt = await resolveWorktreeContext(undefined, undefined, process.cwd()).catch(() => null);
        if (wt?.repoRoot) {
          cachedPumpRepoRoot = wt.repoRoot;
          repoRoot = wt.repoRoot;
        }
      } catch {}
    }
    return runRunQueue({
      store,
      policy: policyLoad.policy,
      routePolicy: currentRoutePolicy,
      loadPolicyForProject: (pid) => loadPolicyForProject(pid, false),
      warnedInvalidProjects: getRunQueueWarnedInvalidProjects(),
      projectMaxActiveTasks: (pid) =>
        pid ? getParsedProjectConfigs().projects.get(pid)?.load.maxActiveTasks : undefined,
      getThread: async (threadId) => {
        try {
          const t = (await bb.sdk.threads.get({ threadId })) as {
            status?: string;
          };
          return { status: t.status };
        } catch {
          return null;
        }
      },
      stopThread: async (threadId) => {
        await bb.sdk.threads.stop({ threadId });
      },
      workGraphMode: mode,
      workGraphProjects: projectsMap,
      getWorkGraphMode: getWorkGraphMode,
      maxActiveTasks: getMaxActiveTasks(),
      repoRoot,
      cmd,
      bbCli,
      publicEgress: publicEgressRuntime,
      getTrackerStatus,
      getTrackerStatuses,
      trackerSyncMinIntervalMs: 60_000,
      trackerSyncLastChecked: shadowSyncLastChecked,
      shadowEvalMemo,
      shadowEvalMinIntervalMs: 60_000,
      now,
      resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
      resolveProjectForRepo,
      t,
      approvalMode: getApprovalMode() ?? undefined,
      approvalModeForProject: (pid) => getApprovalMode(pid),
      requestOwnerGateInteraction,
      log: bb.log,
      resolveTaskRepoContext: async (task) => {
        try {
          return await resolveWorktreeContext(
            task.coordinator_thread_id || undefined,
            task.project_id || undefined,
            undefined,
          );
        } catch {
          return null;
        }
      },
    }).catch((e) => {
      if (isPluginDisposedError(e)) return;
      bb.log.warn(`orchestrator run-queue: ${describeError(e)}`);
    });
  };

  /**
   * A thread's worktree: `threads.get` gives the environment id, `bb
   * environment show` its facts (§4.1, §14). Shared by the watchdog's
   * round-result reader and `merge`'s coordinator copy.
   */
  const configuredMergeBaseBranch = (projectId?: string): string | undefined => {
    if (!projectId || !releaseConfig.config) return undefined;
    try {
      const own = releaseConfig.config.projects?.[projectId]?.target?.branch;
      const inherited = releaseConfig.config.defaults?.target?.branch;
      return normalizeMergeBaseBranchName(own) ?? normalizeMergeBaseBranchName(inherited);
    } catch {
      return undefined;
    }
  };

  const environmentOf = async (threadId: string) => {
    const t = (await bb.sdk.threads.get({ threadId })) as {
      environmentId?: string | null;
    };
    if (!t.environmentId) return null;
    const env = await environmentFacts(t.environmentId);
    const envBaseBranch =
      typeof env.baseBranch === "string" ? env.baseBranch : env.baseBranch?.name;
    const mergeBase =
      normalizeMergeBaseBranchName(env.mergeBaseBranch) ??
      normalizeMergeBaseBranchName(envBaseBranch) ??
      null;
    return {
      id: env.id ?? t.environmentId,
      path: env.path,
      branchName: env.branchName,
      mergeBaseBranch: mergeBase,
    };
  };

  const resolveWorktreeContext = async (
    threadId?: string,
    projectId?: string,
    callCwd?: string,
  ) => {
    let repoRoot: string | null = null;
    let mergeBaseBranch: string | undefined;
    if (threadId) {
      let matchesProject = !projectId;
      if (projectId) {
        try {
          const t = (await bb.sdk.threads.get({ threadId })) as {
            projectId?: string | null;
          };
          matchesProject = Boolean(t?.projectId && t.projectId === projectId);
        } catch {
          matchesProject = false;
        }
      }
      if (matchesProject) {
        const env = await environmentOf(threadId).catch(() => null);
        if (env?.path) {
          repoRoot = env.path;
          mergeBaseBranch = normalizeMergeBaseBranchName(env.mergeBaseBranch);
        }
      }
    }
    if (projectId) {
      if (!repoRoot) {
        try {
          const projects = (await bb.sdk.projects.list().catch(() => [])) as BbProjectListItem[];
          const localHost = String((await localHostId()) ?? "");
          const projRepo = projectRepoPath(projects, projectId, localHost, localHost);
          if (projRepo) {
            repoRoot = projRepo;
          }
        } catch {}
      }
      const configured = configuredMergeBaseBranch(projectId);
      if (configured) {
        mergeBaseBranch = configured;
      }
    }
    const cwdToCheck = callCwd;
    if (!repoRoot && cwdToCheck) {
      const rev = await cmd
        .run("git", ["rev-parse", "--show-toplevel"], { cwd: cwdToCheck })
        .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      if (rev.exitCode === 0 && rev.stdout.trim()) {
        repoRoot = rev.stdout.trim();
      }
    }
    if (!repoRoot) {
      throw new OrchestratorError(
        "no-repo",
        `не найден репозиторий проекта ${projectId ?? ""}`,
      );
    }
    return {
      repoRoot,
      mergeBaseBranch,
    };
  };

  /** §58.5: `dequeue` runs Git only in a copy of the recorded project — its
   * local path, else the coordinator's worktree of the same project. */
  const recordedProjectCopy = async (
    taskKey: string,
    projectId: string | null,
  ): Promise<string | null> => {
    if (!projectId) return null;
    const coordinator = store.getTask(taskKey)?.coordinator_thread_id || undefined;
    for (const threadId of [undefined, coordinator]) {
      const ctx = await resolveWorktreeContext(threadId, projectId, undefined).catch(() => null);
      if (ctx) return ctx.repoRoot;
    }
    return null;
  };

  /**
   * PLUG-480: recovery is a real CAS write, so an unverified cwd is not a
   * repository context.  Prefer the thread/project resolution without the cwd
   * fallback.  A caller cwd is accepted only when its git common-dir identity
   * is identical to the coordinator worktree binding recorded for this task.
   */
  const resolveSpecAmendRecoveryRepoContext = async (
    task: TaskQueueRow,
    projectId?: string | null,
    callCwd?: string | null,
  ): Promise<{ repoRoot: string; mergeBaseBranch?: string } | null> => {
    const trusted = await resolveWorktreeContext(
      task.coordinator_thread_id,
      projectId ?? undefined,
      undefined,
    ).catch(() => null);
    if (trusted?.repoRoot && await resolveRepoIdentity(cmdRunner, trusted.repoRoot)) return trusted;
    if (!callCwd) return null;
    const binding = worktreeStore.liveByThread(task.coordinator_thread_id);
    const references = new Set<string>();
    if (binding && (!projectId || binding.project_id === projectId)) {
      if (binding.worktree_path) references.add(binding.worktree_path);
      if (binding.repo_root) references.add(binding.repo_root);
    }
    if (references.size === 0) return null;
    const rev = await cmdRunner
      .run("git", ["rev-parse", "--show-toplevel"], { cwd: callCwd })
      .catch(() => null);
    const cwdRepoRoot = rev && rev.exitCode === 0 ? rev.stdout.trim() : "";
    if (!cwdRepoRoot) return null;
    const cwdIdentity = await resolveRepoIdentity(cmdRunner, cwdRepoRoot);
    if (!cwdIdentity) return null;
    for (const reference of references) {
      const referenceIdentity = await resolveRepoIdentity(cmdRunner, reference);
      if (referenceIdentity && referenceIdentity === cwdIdentity) {
        return { repoRoot: cwdRepoRoot };
      }
    }
    return null;
  };

  /**
   * PLUG-480 §31.9 п.6.1: common handler for CLI and RPC `recover-spec-amend`
   * (following the `runReroute` §29.9 pattern). Normalizes the key, validates
   * graph mode, caller role, active delegation, and repository binding, and
   * returns the unified camelCase payload without undefined keys.
   */
  const runRecoverSpecAmend = async (input: {
    taskKey: string;
    codeTip?: string;
    callerThreadId?: string | null;
    callCwd?: string | null;
  }) => {
    const taskKey = normalizeTaskKey(input.taskKey);
    if (!store.getTask(taskKey)) {
      throw new OrchestratorError("task-not-found", `задача ${taskKey} не найдена в очереди`);
    }
    const taskPid = await settleGraphProject(taskKey, "recover-spec-amend");
    // Re-read: the settlement may have moved the row to another project.
    const task = store.getTask(taskKey)!;
    const mode = getWorkGraphMode(taskPid);
    if (mode === "off") {
      throw new OrchestratorError(
        "graph-disabled",
        "graph-disabled: управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
      );
    }
    const callerThreadId = input.callerThreadId ?? null;
    const isOwner = callerThreadId === null;
    if (!isOwner && callerThreadId !== task.coordinator_thread_id) {
      throw new OrchestratorError("permission-denied", "permission-denied: owner-or-coordinator-only");
    }
    const active = store.activeByTaskKey(taskKey);
    if (active) {
      throw new OrchestratorError(
        "task-busy",
        `task-busy: по задаче ${taskKey} уже выполняется раздача #${active.id}; сначала отмени её: bb orchestrator cancel ${active.id}`,
      );
    }
    const recoveryRepoCtx = await resolveSpecAmendRecoveryRepoContext(
      task,
      taskPid,
      input.callCwd ?? null,
    );
    if (!recoveryRepoCtx?.repoRoot) {
      throw new OrchestratorError(
        "git-error",
        `git-error: невозможно восстановить amendment задачи ${taskKey}: репозиторий проекта недоступен или cwd не подтверждён как репозиторий задачи; восстановление не выполнялось`,
        `Запусти команду из подтверждённой рабочей копии проекта задачи или восстанови координаторский worktree и повтори: bb orchestrator recover-spec-amend ${taskKey}; запись не выполнялась`,
      );
    }
    let previousPreSpecAmendSha: string | undefined;
    try {
      const payload = task.payload ? JSON.parse(task.payload) : null;
      if (payload && typeof payload.pre_spec_amend_sha === "string") {
        previousPreSpecAmendSha = payload.pre_spec_amend_sha;
      }
    } catch {}
    const result = await recoverSpecAmendState(
      { store, cmd: cmdRunner, repoRoot: recoveryRepoCtx.repoRoot, policy: policyForProject(taskPid), mode, now },
      task,
      { actor: isOwner ? "owner" : `coordinator:${callerThreadId}`, codeTip: input.codeTip },
    );
    if (!result.ok) {
      throw new OrchestratorError(
        result.reason,
        result.nextStep,
        result.nextCommand,
        result.candidates ? { candidates: result.candidates } : undefined,
      );
    }
    return {
      ok: true as const,
      outcome: result.outcome,
      ...(result.preSpecAmendSha ? { preSpecAmendSha: result.preSpecAmendSha } : {}),
      ...(previousPreSpecAmendSha ? { previousPreSpecAmendSha } : {}),
      ...(result.nextCommand ? { nextCommand: result.nextCommand } : {}),
      nextStep: result.nextStep,
    };
  };

  // §14 merge — deliberately NOT on the `delegate` queue (§16.8): the
  // autofix path calls `delegate`, which is queued itself; queuing the
  // outer merge would deadlock. The per-copy lock lives in merge.ts.
  const mergeDelegation = (input: {
    ref: string;
    into?: string;
    noAutofix?: boolean;
    dryRun?: boolean;
    markMerged?: boolean | string;
    callerThreadId: string;
    taskProjectId: string | null;
    /** The tracker's answer of this very command, for the conflict-fix round. */
    taskOutcome: TaskProjectOutcome | null;
  }) =>
    runMerge(input, {
      store,
      bbCli,
      markCoordinatorGone: coordinatorRebinder.markCoordinatorGone,
      git: async (repo, args, opts) => {
        const res = await cmd.run("git", ["-C", repo, ...args], {
          timeoutMs: opts?.timeoutMs,
        });
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        };
      },
      environment: environmentOf,
      // §14: a deleted executor environment (404) answers null — the
      // §16.2 check is skipped, a gone copy's result cannot change.
      environmentById: async (envId) => {
        try {
          const env = await runJson<{ path?: string }>(bbCli, [
            "environment",
            "show",
            envId,
            "--json",
          ]);
          return { path: env.path };
        } catch (e) {
          if (isEnvironmentGone(e)) return null;
          throw e;
        }
      },
      threads: {
        send: (a) => sendToThread(a) as Promise<unknown>,
      },
      // §25 (r33.4): the caller's orchestrator role gates merge — not the
      // delegation's `coordinator_thread_id`; any orchestrator thread may
      // merge another coordinator's result into its own copy.
      callerIsCoordinator: async (threadId) => {
        try {
          return isCoordinator(await callerFacts(threadId), probes);
        } catch {
          return false;
        }
      },
      delegate: (d) =>
        delegate({
          ...d,
          threadId: input.callerThreadId,
          ...(input.taskOutcome?.status === "confirmed" || input.taskOutcome?.status === "unlinked"
            ? { confirmedProject: input.taskOutcome, projectSettled: true }
            : {}),
        }),
      hasProjectConfigs: () => getParsedProjectConfigs().hasAnyLayer,
      resolveRepoProject: (repoPath, delegationProjectId) =>
        resolveRepoProjectId(
          { cmd, bbCli, localHostId, t },
          repoPath,
          delegationProjectId,
          releaseConfig.config,
        ),
      // §17.2 (e2e 1): BB's notice can outrun the watchdog's `done` —
      // merge forces the row's sync before judging its status.
      syncRow: (row) => watchdog.syncDelegation(row),
      // §17.2 r26 (PLUG-211 Б3): a task ref resolves by the newest
      // EXECUTOR delegation — review/release-audit rows share the
      // task's delegation list but are never merge targets.
      isExecutorLevel: (level, projectId) =>
        roleForLevel(level, policyForProject(projectId)) === "executor",
      // §17.3 (мелко 2): the protected list is the janitor's
      // `protectedBranches` setting, not the hardcoded default.
      protectedBranches:
        janitorConfig().config?.protectedBranches ?? undefined,
      mergeAutofix: (pid?: string | null) => projectBehavior(pid).mergeAutofix,
      instanceId: orchInstanceId,
      instanceState,
      now,
      // §14 `--mark-merged` (r34.1): the upstream seams.
      upstream: {
        projects: async () =>
          (await bb.sdk.projects.list().catch(() => [])) as BbProjectListItem[],
        localHostId,
        releaseConfig: () => releaseConfig,
        settingsProjectId: (repo, pid, config) =>
          settingsProjectId(
            { cmd, bbCli, localHostId },
            repo,
            pid ?? "",
            config as never,
          ),
      },
      // §16.6 `threadIds`: off → merge commits drop the task key.
      // §6 (r8) п.7: the settings project is the repository's bb
      // project; a resolver error or ambiguity counts `threadIds:
      // false` — stricter, never the delegation's project.
      releaseThreadIds: async (repoPath, projectId) => {
        if (!releaseConfig.config) return true;
        try {
          const resolved = await resolveRepoProjectId(
            { cmd, bbCli, localHostId, t },
            repoPath,
            projectId ?? "",
            releaseConfig.config,
          );
          if (!resolved.ok) return false;
          return resolveProject(releaseConfig.config, resolved.projectId).threadIds;
        } catch {
          return false;
        }
      },
      markCoordinatorAction: (threadId) =>
        watchdog.markCoordinatorAction(threadId),
      log: bb.log,
      t,
    });

  /** §57.5: `resolve-header` works in the caller thread's own copy. */
  const resolveHeader = (threadId: string) =>
    runResolveHeader(threadId, {
      cmd,
      store,
      environment: async (id) => {
        const thread = (await bb.sdk.threads.get({ threadId: id })) as {
          environmentId?: string | null;
        };
        return thread.environmentId ? await environmentFacts(thread.environmentId) : null;
      },
      localHostId,
      targetBranch: async (id) => {
        const thread = (await bb.sdk.threads.get({ threadId: id }).catch(() => null)) as {
          projectId?: string | null;
        } | null;
        const projectId = store.byThreadId(id)?.project_id ?? thread?.projectId;
        const project =
          projectId && releaseConfig.config
            ? resolveProject(releaseConfig.config, projectId)
            : null;
        return gateTargetBranch(project);
      },
      instanceId: orchInstanceId,
      instanceState,
      now,
      t,
    });

  const watchdog = createWatchdog({
    t,
    now,
    sleep,
    coordinatorWorktreeStore: worktreeStore,
    afterRoleWrite,
    markCoordinatorGone: coordinatorRebinder.markCoordinatorGone,
    deliveriesHeld: coordinatorHold.deliveriesHeld,
    serverCapabilities,
    store,
    publicEgress: publicEgressRuntime,
    resolveRepoRoot: stepsDeps.resolveRepoRoot,
    workerPoolHealth,
    bbCli,
    threads: watchdogThreads,
    // The §2 schedule keeps `policyLoad` fresh; the watchdog must not run
    // `bb tasks preset list` on every timer/event.
    loadPolicy: async () => policyLoad,
    loadPolicyForProject: (pid) => loadPolicyForProject(pid, false),
    policyForProject,
    hasAnyCoordinatorFailoverEnabled,
    hasBrokenFailoverPolicy,
    hasAnyCoordinatorWatchdogEnabled,
    dispatch: (row, opts) => dispatchToRoute(row, opts ?? {}, stepsDeps),
    finalize: (row) => finishDispatchSteps(row, stepsDeps),
    retrySetup: (row) => retrySetupSteps(row, stepsDeps),
    // §16.1: BB's own auto-retry queue via the CLI — `status` answers the
    // thread's pending retry rows, `cancel` drops them before an own stop.
    providerRetry: providerRetryCli(bbCli),
    round: {
      // §4.1: the executor's environment from its thread, then the env's
      // own facts via `bb environment show`.
      environment: environmentOf,
      git: async (repo, args) => {
        const res = await cmd.run("git", ["-C", repo, ...args]);
        if (res.exitCode !== 0) {
          throw new Error(
            `git ${args.join(" ")}: ${(res.stderr || res.stdout).trim()}`,
          );
        }
        return res.stdout;
      },
      // §50.2 п.1: the exit code is the answer. The runner reports a
      // timeout, a signal and a failed spawn as code 1 — git's own «no» —
      // so those become a code no git check reads as an answer.
      gitResult: async (repo, args) => {
        const res = await cmd.run("git", ["-C", repo, ...args]);
        const broken = Boolean(res.timedOut || res.signal || res.spawnError);
        return {
          exitCode: broken ? 124 : res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        };
      },
    },
    // §5.6 (r34.1): upstream/tracker reconcile seams — bb projects for
    // `projectRepoPath`, the host id, the release config, non-throwing
    // git (cmd.run already returns {exitCode,stdout,stderr}).
    upstream: {
      projects: async () =>
        (await bb.sdk.projects.list().catch(() => [])) as BbProjectListItem[],
      localHostId,
      releaseConfig: () => releaseConfig,
      git: async (repo, args, opts) => {
        const res = await cmd.run("git", ["-C", repo, ...args], {
          timeoutMs: opts?.timeoutMs,
        });
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        };
      },
    },
    workGraphMode: getWorkGraphMode,
    resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
    // §31.9 (r34.24, PLUG-447): the contract fixation on an approved spec
    // review needs git for the range checks, the real approval mode and
    // the live policy (`specBeforeCode`).
    cmd,
    approvalMode: getApprovalMode,
    policy: () => policyLoad.policy,
    trackerStatusClient,
    experimentalDataDir: bb.server?.experimental_dataDir,
    enqueue,
    // §52.1 п.5 (PLUG-591): the same source the keepalive reads.
    usageLimits: (a) => bb.sdk.system.usageLimits(a as never) as Promise<never>,
    handoffPath,
    // §36.4а HANDOFF п.3 (PLUG-564): reminder line on delegation results.
    handoffReminder: (threadId: string, text: string) =>
      keepAliveServiceRef?.decorateHandoffReminder(threadId, text) ?? { text, accepted: () => {} },
    log: bb.log,
  });

  // §36.15 п.2.1 (PLUG-630): read at every decision, never logged.
  const judgeSettings = () => ({
    url: currentSettings.decisionGatewayUrl ?? "",
    apiKey: currentSettings.decisionApiKey ?? "",
  });
  const keepAliveService = new KeepAliveService({
    store,
    deliveriesHeld: coordinatorHold.deliveriesHeld,
    threads: {
      get: (a) => bb.sdk.threads.get(a as never) as Promise<never>,
      context: (a) => bb.sdk.threads.context(a as never) as Promise<never>,
      defaultExecutionOptions: (a) =>
        bb.sdk.threads.defaultExecutionOptions(a as never) as Promise<never>,
      compact: (a) => compactThread(a) as Promise<never>,
      markRead: (a) => bb.sdk.threads.markRead(a as never) as Promise<never>,
      send: (a) => sendToThread(a) as Promise<never>,
      // §36.4а «Простой» (PLUG-564): a pending owner question blocks Р1/Р3.
      interactions: {
        list: (a) => bb.sdk.threads.interactions.list(a as never) as Promise<never>,
      },
      events: {
        list: (a) => bb.sdk.threads.events.list(a as never) as Promise<never>,
      },
    },
    usageLimits: (a) => bb.sdk.system.usageLimits(a as never) as Promise<never>,
    trackerTaskClosed: (key) => watchdog.trackerTaskClosed(key),
    keepAliveRaw: () => currentSettings.keepAlive,
    cacheProfilesRaw: () => currentSettings.cacheProfiles,
    warmSettingsRaw: () => currentSettings as Record<string, unknown>,
    judgeSettings,
    runExclusive: (fn) =>
      enqueue(fn).catch((e) => {
        if (isPluginDisposedError(e)) return undefined as never;
        throw e;
      }),
    // §36.4а HANDOFF п.1 (PLUG-564): file name from the project's handoffPath.
    handoffPath,
    // §36.4а С8 пп.5, 8 (PLUG-564): the watchdog escalation path.
    notifyOwner: async (threadId, title, body) => {
      await runChecked(
        bbCli,
        ["push-notifications", "send", "--title", title, "--body", body, "--thread", threadId],
        { timeoutMs: 10_000 },
      );
    },
    t,
    now,
    log: bb.log,
  });
  keepAliveServiceRef = keepAliveService;

  let watchdogSubscribed = false;
  let serviceRunning = false;
  let startupRecovered = false;
  let serviceEverStarted = false;
  bb.background.service("orchestrator-watchdog", {
    start(signal) {
      serviceEverStarted = true;
      // §48.5 пп. 1–2: восстановление — один раз на экземпляр при первом старте
      // службы (не в фабрике!). Первым синхронным шагом до любого await —
      // осиротевшие auditing без audit_delegation_id, созданные раньше bornAt.
      if (!startupRecovered) {
        startupRecovered = true;
        try {
          for (const rel of store.releasesByStatuses(["auditing"])) {
            if (rel.audit_delegation_id !== null) continue;
            if (rel.created_at >= bornAt) continue;
            store.transitionReleaseWatchdog(
              rel.id,
              rel.stage_version ?? null,
              (r) => {
                const details = {
                  stage: formatStageName(t, r),
                  duration: t("rel.restartInterrupted"),
                  output: formatOutputPart(t, r),
                };
                return {
                  error: t("rel.stoppedBeforeAudit", details),
                  notice: {
                    kind: "failed",
                    text: t("rel.stoppedBeforeAuditNotice", {
                      taskKey: r.task_key,
                      ...details,
                    }),
                  },
                };
              },
            );
          }
        } catch (e) {
          if (!isPluginDisposedError(e)) {
            bb.log.warn(
              `orchestrator: startup orphan auditing recovery: ${describeError(e)}`,
            );
          }
        }
        try {
          const waitingAtStartup = store.listWaitingApprovalTasks();
          for (const wt of waitingAtStartup) {
            if (wt.interaction_id) {
              const resolution = resolveTransition({
                route: wt.route,
                node: "owner_gate",
                status: "waiting_approval",
                event: {
                  type: "owner_gate_timeout",
                  reason: "server restart / stale interaction cleared",
                },
                mode: wt.confirmation_mode,
                counters: extractCounters(wt),
              });
              store.transitionTask({
                taskKey: wt.task_key,
                expectedNode: "owner_gate",
                expectedStatus: "waiting_approval",
                toNode: resolution.toNode,
                toStatus: resolution.toStatus,
                actor: "orchestrator",
                reason: resolution.reason,
                updates: { interaction_id: null },
              });
            }
          }
        } catch (e) {
          if (!isPluginDisposedError(e)) {
            bb.log.warn(
              `orchestrator: startup waiting_approval recovery: ${describeError(e)}`,
            );
          }
        }
        void commandRunner
          .recover()
          .catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator commands recover: ${describeError(e)}`);
          });
        void Promise.resolve()
          .then(() =>
            recoverLiveCopiesAtStartup({
              hooksDir: defaultHooksDir(),
              configuredCheckouts: liveCheckoutsForRepo(""),
              instanceId: orchInstanceId,
              instanceState,
              store,
              notifyOwner: (line) => notifyOwnerLine(line),
            }),
          )
          .then((r) => {
            if (r.errors.length) {
              bb.log.warn(
                `orchestrator: live-checkout startup recovery: ${r.errors.join("; ")}`,
              );
            }
          })
          .catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(
              `orchestrator: live-checkout startup recovery: ${describeError(e)}`,
            );
          });
        void reclaimOrphanBootstrapScanDirs({ log: bb.log }).catch((e) => {
          if (isPluginDisposedError(e)) return;
          bb.log.warn(`orchestrator: bootstrap reclaim: ${describeError(e)}`);
        });
      }
      // `bb.events.on` has no unsubscribe: handlers check the flag, so a
      // stopped service is inert even though registrations stay.
      const run = (p: Promise<unknown>) =>
        void p.catch((e) => {
          if (isPluginDisposedError(e)) return;
          bb.log.warn(`orchestrator watchdog: ${describeError(e)}`);
        });
      const live = <T>(fn: () => Promise<T>): Promise<T | undefined> =>
        serviceRunning ? fn() : Promise.resolve(undefined);
      // `bb.events.on` has no unsubscribe; guard so a service crash
      // restart does not stack duplicate handlers.
      const coordBypassSeen = new Set<string>();
      const checkCoordinatorBypass = async (threadId: string) => {
        if (!threadId || store.threadRole(threadId)?.role !== "orchestrator") {
          return;
        }
        const events = (await bb.sdk.threads.events
          .list({
            threadId,
            order: "desc",
            limit: "5",
            types: ["item/started"],
          } as never)
          .catch(() => [])) as CoordinatorBypassEvent[];
        const hits = filterCoordinatorBypassEvents(
          events,
          processStartTime,
          coordBypassSeen,
        );
        for (const hit of hits) {
          await bb.sdk.threads.stop({ threadId }).catch(() => {});
          await sendToThread({
              threadId,
              mode: "queue-if-active",
              input: [
                {
                  type: "text",
                  text: `[orchestrator] ЗАБЛОКИРОВАНО (${hit.rule}): прямое слияние/обход хуков запрещены для координатора — используй исключительно \`bb orchestrator release <KEY>\`.`,
                  mentions: [],
                },
              ],
            } as never)
            .catch(() => {});
          bb.log.warn?.(
            `orchestrator: coordinator bypass detected in thread ${threadId}: ${hit.rule}`,
          );
          break;
        }
      };
      if (!watchdogSubscribed) {
        watchdogSubscribed = true;
        bb.events.on("experimental_thread.events", (p) => {
          run(live(() => watchdog.onThreadEvents(p)));
          if (p?.thread?.id) {
            run(live(() => checkCoordinatorBypass(p.thread.id)));
          }
        });
        bb.events.on("thread.active", ({ thread }) =>
          run(live(() => watchdog.onThreadActive(thread))),
        );
        bb.events.on("thread.idle", ({ thread }) =>
          run(
            live(async () => {
              await watchdog.onThreadIdle(thread);
              await enqueue(() => keepAliveService.onThreadIdle(thread));
            }),
          ),
        );
        bb.events.on("thread.failed", ({ thread, error }) =>
          run(
            live(async () => {
              await watchdog.onThreadFailed(thread, error);
              await enqueue(() => keepAliveService.onThreadFailed(thread));
            }),
          ),
        );
        bb.events.on("turn.failed", (e) =>
          run(
            live(async () => {
              // §36.4а С8 (PLUG-564): after the watchdog, inside enqueue,
              // even if the watchdog threw.
              await runTurnFailedChain(
                () => watchdog.onTurnFailed(e),
                () => enqueue(() => keepAliveService.onTurnFailed(e)),
              );
            }),
          ),
        );
        bb.events.on("interaction.pending", ({ thread, interaction }) =>
          run(live(() => watchdog.onInteractionPending(thread, interaction))),
        );
        bb.events.on("thread.archived", ({ thread }) =>
          run(
            live(async () => {
              await watchdog.onThreadGone(thread, "archived");
              await enqueue(() => keepAliveService.onThreadGone(thread));
            }),
          ),
        );
        bb.events.on("thread.deleted", ({ thread }) =>
          run(
            live(async () => {
              await watchdog.onThreadGone(thread, "deleted");
              await enqueue(() => keepAliveService.onThreadGone(thread));
            }),
          ),
        );
        // §19.1 (r33): the helper watchdog rides the same events — its
        // rows live in `helpers`, disjoint from `delegations`.
        bb.events.on("thread.active", ({ thread }) =>
          run(live(() => helperWatchdog.onThreadActive(thread))),
        );
        bb.events.on("thread.idle", ({ thread }) =>
          run(live(() => helperWatchdog.onThreadIdle(thread))),
        );
        bb.events.on("thread.failed", ({ thread, error }) =>
          run(
            live(() =>
              helperWatchdog.onThreadFailed(
                thread,
                error === null ? undefined : { message: error },
              ),
            ),
          ),
        );
        bb.events.on("turn.failed", (e) =>
          run(live(() => helperWatchdog.onTurnFailed(e))),
        );
        bb.events.on("interaction.pending", ({ thread }) =>
          run(live(() => helperWatchdog.onInteractionPending(thread))),
        );
        bb.events.on("thread.archived", ({ thread }) =>
          run(live(() => helperWatchdog.onThreadGone(thread, "archived"))),
        );
        bb.events.on("thread.deleted", ({ thread }) =>
          run(live(() => helperWatchdog.onThreadGone(thread, "deleted"))),
        );
      }
      // §7: a reconcile pass at start, then every 60 s; the §5.1/§5.3
      // timers run on a shorter beat. Busy guards keep a slow pass from
      // piling up queued copies of itself.
      serviceRunning = true;
      let busy = false;
      const beat = (fn: () => Promise<unknown>) => {
        if (busy) return;
        busy = true;
        void live(fn)
          ?.catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator watchdog: ${describeError(e)}`);
          })
          .finally(() => {
            busy = false;
          });
      };
      beat(async () => {
        // Zero-Leak §3.2 п.1 / Б4: the boevoy Sandbox Preflight Probe runs
        // at plugin start, BEFORE the first reconcile can relaunch a parked
        // public row; a failure holds every public route in the `sandbox`
        // scope (`sandbox-unavailable:`), a success lifts only those holds
        // — quota holds are never touched. While the sandbox is not
        // implemented the result is diagnostics only (`policy show`).
        // Under `node --test` no real bwrap runs.
        if (process.env.NODE_ENV !== "test") {
          // Б4 & §5.2–§5.3 (PLUG-486): local targets run local `probeSandbox`;
          // remote targets run `worker-pool.probeSandbox` via `createRemoteSandboxProber`
          // with fail-closed `allowRemoteWorkers` and accepted `workerPool.nodes` gates.
          const remoteProber = createRemoteSandboxProber(workerPoolHealth);
          const resolvedLocalHostId = await localHostId().catch(() => null);
          registerSandboxProber(
            async (target) =>
              probeSandboxForTarget(
                target,
                resolvedLocalHostId ?? (await localHostId()),
                () => probeSandbox(),
                { remoteProber },
              ),
            { localHostId: resolvedLocalHostId },
          );
          const probe = await runLiveSandboxProbe().catch(() => null);
          if (probe) {
            try {
              syncSandboxRouteHolds(store, policyLoad.policy, probe);
            } catch {
              // a failed hold sync is retried by the next live check
            }
            if (probe.available === false) {
              bb.log.warn(`orchestrator: sandbox-unavailable: ${probe.reason}`);
            }
          }
        }
        // ADR-0049: terminal-release safety cleanup strictly precedes
        // queue advancement, so a queued audit row is cancelled before the
        // watchdog can move it into spawn.
        await pumpRelease();
        await watchdog.reconcile();
        await helperWatchdog.reconcile();
        // §32.5.4 п. 3 (PLUG-398): однократная стартовая метка сверки и
        // синхронизация существующих записей очереди.
        await ensureShadowReconcileStarted(store, {
          getMode: getWorkGraphMode,
          getTrackerStatus,
          getTrackerStatuses,
          now,
          log: bb.log,
        }).catch((e) => {
          if (isPluginDisposedError(e)) return;
          bb.log.warn(`orchestrator: shadow-reconcile start: ${describeError(e)}`);
        });
        await capOffOverrides().catch((e) => {
          if (isPluginDisposedError(e)) return;
          bb.log.warn(`orchestrator: workGraphProjects cap: ${describeError(e)}`);
        });
        await pumpRunQueue();
        await enqueue(() => keepAliveService.keepAlivePass()).catch((e) => {
          if (isPluginDisposedError(e)) return;
          bb.log.warn(`orchestrator: keepalive pass: ${describeError(e)}`);
        });
      });
      // §5.6 п.9 (r34.1): the one-time historical upstream sweep at
      // plugin start — outside `beat`/`enqueue`: git+network must not
      // serialize against dispatch/finalize.
      run(live(() => watchdog.reconcileHistory()));
      run(live(() => coordinatorRebinder.reconcileCoordinatorRebinds("startup")));
      run(live(() => coordinatorRebinder.orphanAuditPass()));
      maybeCheckPresets();
      const reconcileTimer = setInterval(() => {
        void keepAliveService.keepAliveUsageRefresh().catch((e) => {
          if (isPluginDisposedError(e)) return;
          bb.log.warn(`orchestrator: keepalive usage: ${describeError(e)}`);
        });
        beat(async () => {
          // ADR-0049: safety cleanup first, queue advancement second.
          await pumpRelease();
          await watchdog.reconcile();
          await helperWatchdog.reconcile();
          // §32.5.4: проход reconcile — синхронизация shadow-очереди
          await runShadowSync(true).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator: shadow-sync: ${describeError(e)}`);
          });
          await pumpRunQueue();
          await enqueue(() => keepAliveService.keepAlivePass()).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator: keepalive pass: ${describeError(e)}`);
          });
        });
        // §5.6 (r34.1): the 60 s tracker+git fact-check — OFF
        // `enqueue`, single-flight inside the watchdog.
        run(live(() => watchdog.reconcileUpstream()));
        run(live(() => watchdog.reconcileCoordinatorFailovers()));
        run(live(() => watchdog.probeQuotaHolds()));
        run(live(() => coordinatorRebinder.reconcileCoordinatorRebinds("reconcile")));
        run(live(() => coordinatorRebinder.orphanAuditPass()));
        run(live(reconcileSettingConfirmations));
        maybeCheckPresets();
      }, 60_000);
      const timersTimer = setInterval(
        () =>
          beat(() =>
            runFastServiceTick({
              checkWatchdogTimers: () => watchdog.checkTimers(),
              checkHelperTimers: () => helperWatchdog.checkTimers(),
              pumpRelease,
              pumpRunQueue,
              hasStrict: () =>
                hasStrictWorkGraph(
                  normalizeWorkGraphMode(currentSettings.workGraph),
                  getWorkGraphProjectsMap(),
                ),
            }),
          ),
        5_000,
      );
      // §48.3 п.9: проход проверки потолка ожидания самоперезагрузки — раз в 60 с,
      // вне такта насоса и не чаще одного одновременно.
      let ceilingBusy = false;
      const runSelfReloadCeiling = () => {
        if (!serviceRunning || ceilingBusy) return;
        ceilingBusy = true;
        void checkSelfReloadCeiling(releaseDeps)
          .catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(
              `orchestrator: self-reload ceiling check: ${describeError(e)}`,
            );
          })
          .finally(() => {
            ceilingBusy = false;
          });
      };
      const selfReloadCeilingTimer = setInterval(runSelfReloadCeiling, 60_000);
      selfReloadCeilingTimer.unref?.();
      return new Promise<void>((resolve) => {
        const stop = () => {
          serviceRunning = false;
          clearInterval(reconcileTimer);
          clearInterval(timersTimer);
          clearInterval(selfReloadCeilingTimer);
          // §18.2 / §48.1 п.5: живым группам SIGTERM, записи — interrupted;
          // только состояние своего экземпляра.
          abortActiveReleaseChecks(instanceState);
          workerPoolHealth.stopPolling();
          keepAliveService.stop();
          void commandRunner.stopAll().catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator: commandRunner.stopAll: ${describeError(e)}`);
          });
          // §18.5 / §48.1 п.5: замки копий postPublish не переживают экземпляр.
          void releaseAllPostPublishLocks(instanceState).catch(() => {});
          resolve();
        };
        if (signal.aborted) {
          stop();
          return;
        }
        signal.addEventListener("abort", stop);
      });
    },
  });

  // ── Janitor (§15) ──────────────────────────────────────────────────
  //
  // A second background service: the watchdog owns delegation lifecycle,
  // the janitor owns disk. It ticks every minute and runs a pass when the
  // configured interval elapsed; the first pass goes right away so a
  // plugin restart never postpones a due cleanup.
  janitor = createJanitor({
    store,
    janitor: janitorStore,
    bbCli,
    cmd,
    threads: {
      send: (a) => sendToThread(a) as never,
      // §17.4 (С7): paged SDK list — the one-shot CLI dump overflowed
      // its buffer at ~5700 threads. No `count`: the SDK wrapper drops
      // includeArchived/includeHidden, so the janitor proves the list
      // by reading it twice and comparing id sets (PLUG-213).
      list: (a) => bb.sdk.threads.list(a) as Promise<unknown>,
    },
    loadConfig: janitorConfig,
    projectCoordinator: coordinatorRebinder.resolveProjectCoordinatorTarget,
    localHostId,
    worktrees: worktreeStore,
    workerPoolHealth,
    log: bb.log,
    t,
  });
  // §13.5/§16.9 (r34.8, PLUG-392): coordinator worktree bindings —
  // lazy registration on thread events and the archive-admission
  // ledger that decides `held`/`remove_pending`/`env-removed`.
  const coordWorktrees = createCoordinatorWorktrees({
    store: worktreeStore,
    threadRole: (id) => store.threadRole(id),
    cmd,
    showEnvironment: async (envId) => {
      // §7/§16.9: «env removed» is a verdict only for the structured
      // BB answer (exit 1 + error.code environment_not_found); any
      // other failure — including «bb CLI not found» (exit 127) —
      // throws so a transient hiccup never reads as «env removed».
      const res = await bbCli.run([
        "environment",
        "show",
        envId,
        "--json",
      ]);
      const verdict = environmentShowVerdict(res);
      if (verdict === "ok") {
        return JSON.parse(res.stdout) as CoordinatorEnvDto;
      }
      if (verdict === "gone") {
        return null;
      }
      throw new OrchestratorError(
        "bb-cli-failed",
        `bb environment show ${envId} failed (exit ${res.exitCode}): ` +
          `${res.stderr.trim() || res.stdout.trim() || "no output"}`,
      );
    },
    showThread: async (threadId) => {
      try {
        return await bb.sdk.threads.get({ threadId });
      } catch (e) {
        if (isThreadGoneError(e)) return null;
        throw e;
      }
    },
    listEnvThreads: async (envId) => {
      try {
        return await runJson(bbCli, [
          "thread",
          "list",
          "--environment",
          envId,
          "--include-archived",
          "--include-hidden",
          "--json",
        ]);
      } catch {
        return null;
      }
    },
    // §13.5 п.2: an env serving a delegation is an executor round —
    // it must never register as a coordinator integration copy. The
    // index feeds the module's own check (env id, executor thread id
    // while result_env_id is still NULL, live delegation threads).
    delegationIndex: () => store.delegationTaskIndex(),
    hasProcessIn: async (p, opts) => defaultHasProcessIn(p, opts),
    log: bb.log,
  });
  let janitorBusy = false;
  let lastJanitorRunAt = 0;
  const janitorTick = () => {
    const cfg = janitorConfig().config;
    if (!cfg?.enabled || janitorBusy) return;
    if (now() - lastJanitorRunAt < cfg.intervalMinutes * 60_000) return;
    janitorBusy = true;
    lastJanitorRunAt = now();
    void janitor
      .run()
      .catch((e) => {
        if (isPluginDisposedError(e)) return;
        bb.log.warn(`orchestrator janitor: ${describeError(e)}`);
      })
      .finally(() => {
        janitorBusy = false;
      });
  };
  // §16.4: while the service runs, an archived executor with a dirty
  // copy gets a rescue ref before BB frees it (the ~5-minute window).
  let janitorLive = false;
  let janitorSubscribed = false;
  bb.background.service("orchestrator-janitor", {
    start(signal) {
      // A plugin restart must not replay a due-early pass: the last run's
      // timestamp survives in janitor_runs.
      try {
        lastJanitorRunAt = Math.max(
          lastJanitorRunAt,
          janitorStore.latestRun()?.started_at ?? 0,
        );
      } catch (e) {
        if (!isPluginDisposedError(e)) throw e;
      }
      // `bb.events.on` has no unsubscribe; guard so a service restart
      // does not stack duplicate handlers.
      if (!janitorSubscribed) {
        janitorSubscribed = true;
        bb.events.on("thread.archived", ({ thread }) =>
          void (janitorLive
            ? janitor.onThreadArchived(thread)
            : Promise.resolve(undefined)
          ).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator janitor: ${describeError(e)}`);
          }),
        );
        // §16.4 r29: the same rescue on `thread.deleted` — BB retires
        // the copy identically (~5 min after the first of the two
        // events), the reason word is the only difference.
        bb.events.on("thread.deleted", ({ thread }) =>
          void (janitorLive
            ? janitor.onThreadDeleted(thread)
            : Promise.resolve(undefined)
          ).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator janitor: ${describeError(e)}`);
          }),
        );
        // §13.5/§16.9 (PLUG-392): coordinator worktree lifecycle —
        // lazy binding on activity (`message.dispatched` ships only
        // `entry.threadId`, the env is resolved inside), archive
        // admission, and unarchive cancellation. All async — never
        // the synchronous `message.dispatch` pass.
        bb.events.on("thread.active", ({ thread }) =>
          void coordWorktrees.onThreadActive(thread).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator worktrees: ${describeError(e)}`);
          }),
        );
        bb.events.on("message.dispatched", ({ entry }) =>
          void coordWorktrees
            .onThreadActive({ id: entry.threadId })
            .catch((e) => {
              if (isPluginDisposedError(e)) return;
              bb.log.warn(`orchestrator worktrees: ${describeError(e)}`);
            }),
        );
        bb.events.on("thread.archived", ({ thread }) =>
          void coordWorktrees.onThreadArchived(thread).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator worktrees: ${describeError(e)}`);
          }),
        );
        bb.events.on("thread.unarchived", ({ thread }) =>
          void coordWorktrees.onThreadUnarchived(thread).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator worktrees: ${describeError(e)}`);
          }),
        );
        bb.events.on("thread.deleted", ({ thread }) =>
          void coordWorktrees.onThreadDeleted(thread).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator worktrees: ${describeError(e)}`);
          }),
        );
      }
      const timer = setInterval(janitorTick, 60_000);
      janitorLive = true;
      janitorTick();
      return new Promise<void>((resolve) => {
        const stop = () => {
          janitorLive = false;
          clearInterval(timer);
          resolve();
        };
        if (signal.aborted) {
          stop();
          return;
        }
        signal.addEventListener("abort", stop);
      });
    },
  });

  // ── RPC (§13.2 п.1 + §25 + §29.4 п.4): Owner UI controls & confirmation mode ──
  // Per §29.4 п.4 & §23.3: In local single-user OS, SDK plugin RPC handlers execute
  // in the bb-server process and handle browser UI actions. Direct CLI `bb plugin rpc call`
  // invocation is documented as residual risk; security relies on tools exclusion (agents
  // have tools: []), ignoring programmatic interaction responses, and end-to-end immutable
  // audit in task_transitions with push notifications to the owner's chat thread.
  const pushToThread = (threadId: string, text: string) => {
    if (store.isRoleDetached(threadId)) return;
    void sendToThread({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text, mentions: [] }],
      })
      .catch(() => {});
  };

  const roleThreadFacts = async (threadId: string): Promise<RoleThreadFacts> => {
    const dto = await bb.sdk.threads.get({ threadId });
    return {
      parentThreadId: dto.parentThreadId ?? null,
      projectId: dto.projectId ?? null,
      originPluginId: dto.originPluginId ?? null,
      title: dto.title ?? null,
    };
  };
  const roleRpc = threadRoleRpc(store, {
    updatePluginMetadata: (a) => bb.sdk.threads.updatePluginMetadata(a as never),
    getThread: roleThreadFacts,
    userThreadPlugins: userPlugins,
    afterRoleWrite,
    log: bb.log,
  });
  bb.rpc.register(rpcContract, {
    listSettingConfirmations({ recordId, peek }, ctx) {
      if (ctx?.experimental_caller?.kind !== "client") {
        recordConfirmationRefusal(undefined, "rpc", undefined, "caller");
        throw confirmationRefusal();
      }
      const at = now();
      const pending = store.pendingSettingConfirmations();
      const pendingIds = new Set(pending.map((row) => row.id));
      for (const [id, keys] of confirmationKeys) {
        const live = pendingIds.has(id) ? keys.filter((key) => key.expiresAt > at) : [];
        if (live.length) confirmationKeys.set(id, live);
        else confirmationKeys.delete(id);
      }
      const selected = recordId === undefined ? pending : pending.filter((row) => row.id === recordId);
      const items = selected.map((row) => {
        const item = {
          id: row.id, kind: row.kind, setting: row.setting, createdAt: row.created_at,
          revision: row.revision, newHash: row.new_hash,
          oldDisplay: row.old_display, newDisplay: row.new_display,
        };
        if (peek) return item;
        const confirmToken = randomBytes(32).toString("base64url");
        confirmationKeys.set(row.id, [...(confirmationKeys.get(row.id) ?? []), {
          hash: confirmationKeyHash(confirmToken),
          revision: row.revision, newHash: row.new_hash, checksHash: row.checks_hash,
          expiresAt: at + SETTING_CONFIRMATION_KEY_TTL_MS,
        }].slice(-SETTING_CONFIRMATION_KEYS_PER_RECORD));
        return { ...item, confirmToken };
      });
      if (recordId === undefined) return { items };
      const record = store.getSettingConfirmation(recordId);
      return { items, record: record ? settingCardRecord(record) : null };
    },
    async confirmSettingChange({ id, action, confirmToken }, ctx) {
      const row = store.getSettingConfirmation(id);
      const refuse = (reason: "caller" | "token" | "expired" | "binding" | "state" | "action"): never => {
        recordConfirmationRefusal(row, "rpc", action, reason);
        throw confirmationRefusal();
      };
      if (ctx?.experimental_caller?.kind !== "client") return refuse("caller");
      const keys = confirmationKeys.get(id) ?? [];
      const presented = typeof confirmToken === "string" && confirmToken.length === 43
        ? confirmationKeyHash(confirmToken)
        : null;
      const key = presented && keys.find((candidate) => timingSafeEqual(candidate.hash, presented));
      if (!key) return refuse("token");
      // A matching key is spent even if a later check refuses the decision.
      confirmationKeys.set(id, keys.filter((candidate) => candidate !== key));
      if (key.expiresAt <= now()) return refuse("expired");
      if (!row || row.revision !== key.revision || row.new_hash !== key.newHash ||
          row.checks_hash !== key.checksHash) return refuse("binding");
      if (row.state === "superseded") return refuse("binding");
      if (row.state !== "pending" || settingDecisionsInFlight.has(id)) return refuse("state");
      const parsed = settingDecision.safeParse(action);
      if (!parsed.success || (row.kind === "exec") !== (parsed.data === "accept")) return refuse("action");

      settingDecisionsInFlight.add(id);
      try {
        const activeAgentTurns = await countActiveAgentTurns();
        const result = await applySettingDecision(row, parsed.data, activeAgentTurns);
        if (result.ok) confirmationKeys.delete(id);
        return result;
      } finally {
        settingDecisionsInFlight.delete(id);
        try {
          if (store.getSettingConfirmation(id)?.state !== "pending") scheduleSettingCardClose(id);
          // Not awaited: the open card must not wait for the push to be sent.
          void pushSettingNotice(id);
        } catch (e) {
          if (!isPluginDisposedError(e)) {
            bb.log.warn(`orchestrator: closing the card of a decided setting failed: ${describeError(e)}`);
          }
        }
      }
    },

    ...pendingRoleRpc(store, defaultRole, { log: (m) => bb.log.warn(m) }),
    ...roleRpc,
    async threadRole(input) {
      const known = store.threadFacts(input.threadId);
      if (known !== undefined) {
        return roleRpc.threadRole(input);
      }
      if (store.threadRole(input.threadId)?.role !== "orchestrator") {
        return roleRpc.threadRole(input);
      }
      const facts = await roleThreadFacts(input.threadId).catch(() => undefined);
      if (facts !== undefined) {
        store.noteThreadSeen(
          input.threadId,
          undefined,
          facts.projectId ?? null,
          facts.parentThreadId,
        );
      }
      return roleRpc.threadRole(input, facts);
    },
    async housekeepingProtection(input) {
      const requested = input.threadIds?.length ? new Set(input.threadIds) : null;
      const { undeliveredRescueThreadIds, undeliveredRescueRecordedAtMs } =
        await evaluateRescueProtection(
          () => janitorStore.pendingRescues(requested),
          cmdRunner,
          { now },
        );
      const cfg = janitorConfig().config;
      return {
        undeliveredRescueThreadIds,
        undeliveredRescueRecordedAtMs,
        janitorConfigured: Boolean(cfg),
        janitorEnabled: Boolean(cfg?.enabled),
        janitorExcludedProjectIds: cfg?.excludeProjects ?? [],
      };
    },
    async projectApprovalMode(input) {
      let pid = input?.projectId || undefined;
      if (!pid && input?.threadId) {
        const known = store.threadFacts(input.threadId);
        pid = known?.projectId || undefined;
        if (!pid) {
          try {
            const t = (await bb.sdk.threads.get({ threadId: input.threadId })) as {
              projectId?: string | null;
              parentThreadId?: string | null;
            } | null | undefined;
            if (t) {
              store.noteThreadSeen(
                input.threadId,
                undefined,
                t.projectId ?? known?.projectId ?? null,
                t.parentThreadId !== undefined
                  ? t.parentThreadId
                  : (known?.parentThreadId ?? null),
              );
              if (t.projectId) pid = t.projectId;
            }
          } catch {}
        }
      }
      const behavior = projectBehavior(pid);
      return {
        mode: behavior.approvalMode,
        workGraph: getWorkGraphMode(pid),
        projectId: pid ?? null,
        source: behavior.approvalModeSource,
      };
    },
    async setProjectApprovalMode(input) {
      const pid =
        typeof input.projectId === "string" && input.projectId.trim()
          ? input.projectId.trim()
          : null;
      if (!pid) {
        recordMenuIntent("approvalMode");
        const modeVal = input.mode ?? "";
        await settings.experimental_set({ approvalMode: modeVal || null });
        currentSettings.approvalMode = modeVal;
        return { ok: true as const };
      }
      return await enqueue(async () => {
        const rawCurrent = currentSettings.projectConfigs ?? "";
        const trimmed = rawCurrent.trim();
        let dict: Record<string, unknown> = {};
        if (trimmed) {
          let parsedRaw: unknown;
          try {
            parsedRaw = JSON.parse(trimmed);
          } catch (e) {
            throw new OrchestratorError(
              "project-policy-invalid",
              `project-policy-invalid: projectConfigs: ${describeError(e)}`,
              "run `bb orchestrator project-config reset --all` to clear broken JSON",
            );
          }
          if (
            typeof parsedRaw !== "object" ||
            parsedRaw === null ||
            Array.isArray(parsedRaw)
          ) {
            throw new OrchestratorError(
              "project-policy-invalid",
              "project-policy-invalid: projectConfigs: must be a JSON object",
              "run `bb orchestrator project-config reset --all` to clear broken JSON",
            );
          }
          dict = { ...(parsedRaw as Record<string, unknown>) };
        }
        const existingLayer = dict[pid];
        if (
          existingLayer !== undefined &&
          (typeof existingLayer !== "object" ||
            existingLayer === null ||
            Array.isArray(existingLayer))
        ) {
          throw new OrchestratorError(
            "project-policy-invalid",
            `project-policy-invalid: projectConfigs.${pid}: must be an object`,
            `bb orchestrator project-config validate --project ${pid}`,
          );
        }
        if (input.mode === "auto" || input.mode === "manual") {
          dict[pid] = {
            ...((existingLayer as Record<string, unknown> | undefined) ?? {}),
            approvalMode: input.mode,
          };
        } else if (existingLayer !== undefined) {
          const nextLayer = { ...(existingLayer as Record<string, unknown>) };
          delete nextLayer.approvalMode;
          if (Object.keys(nextLayer).length === 0) {
            delete dict[pid];
          } else {
            dict[pid] = nextLayer;
          }
        }
        const nextText = Object.keys(dict).length
          ? JSON.stringify(dict, null, 2)
          : "";
        const baseGlobal = parsePolicy(
          currentSettings.policy ?? "",
          undefined,
          undefined,
          t,
        );
        const validated = buildParsedProjectConfigs(baseGlobal, {
          rawOverride: nextText,
        });
        const targetEntry = validated.projects.get(pid);
        if (targetEntry && targetEntry.load.errors.length > 0) {
          const first = targetEntry.load.errors[0]!;
          throw new OrchestratorError(
            "project-policy-invalid",
            `project-policy-invalid: ${first.path}: ${first.message}`,
            `bb orchestrator project-config validate --project ${pid}`,
          );
        }
        // §41.9 п.7 шаг 4: пропуск записи и метки, если канонический JSON не изменился.
        if (nextText === rawCurrent) {
          return { ok: true as const };
        }
        recordMenuIntent("projectConfigs", 10_000, nextText);
        await settings.experimental_set({ projectConfigs: nextText });
        currentSettings.projectConfigs = nextText;
        return { ok: true as const };
      });
    },
    async setSettingIntent(input) {
      revertIntents.delete(input.setting);
      recordMenuIntent(input.setting);
      return { ok: true as const };
    },
    async revertCriticalSetting(input) {
      revertIntents.add(input.setting);
      recordMenuIntent(input.setting);
      const val = input.oldValue || (input.setting === "workGraph" ? "off" : null);
      try {
        await settings.experimental_set({ [input.setting]: val });
        currentSettings[input.setting] = input.oldValue;
      } finally {
        revertIntents.delete(input.setting);
      }
      return { ok: true as const };
    },
    async taskConfirmationMode(input) {
      let key = input.taskKey ? normalizeTaskKey(input.taskKey) : undefined;
      let threadPid = input.projectId;
      if (input.threadId) {
        if (!key) {
          const del = store.byThreadId(input.threadId);
          if (del?.task_key) {
            key = del.task_key;
          } else {
            const t = store
              .listAllTasks()
              .find((r: TaskQueueRow) => r.coordinator_thread_id === input.threadId);
            if (t) key = t.task_key;
          }
        }
        if (!threadPid) {
          try {
            const t = (await bb.sdk.threads.get({ threadId: input.threadId })) as {
              projectId?: string | null;
            };
            if (t?.projectId) threadPid = t.projectId;
          } catch {}
        }
      }
      if (!key) {
        return {
          taskKey: null,
          mode: null,
          workGraph: getWorkGraphMode(threadPid),
          projectId: threadPid ?? null,
        };
      }
      const mode = store.getTaskConfirmationMode(key);
      const taskPid = recordedTaskProjectId(store, key);
      const finalPid = taskPid ?? threadPid;
      return {
        taskKey: key,
        mode,
        workGraph: getWorkGraphMode(finalPid),
        projectId: finalPid ?? null,
      };
    },
    async setTaskConfirmationMode(input) {
      let key = input.taskKey ? normalizeTaskKey(input.taskKey) : undefined;
      if (!key && input.threadId) {
        const del = store.byThreadId(input.threadId);
        if (del?.task_key) {
          key = del.task_key;
        } else {
          const t = store
            .listAllTasks()
            .find((r: TaskQueueRow) => r.coordinator_thread_id === input.threadId);
          if (t) key = t.task_key;
        }
      }
      if (!key) {
        throw new OrchestratorError("task-not-found", "Task not found");
      }
      const ok = store.setTaskConfirmationMode(key, input.mode);
      if (!ok) {
        throw new OrchestratorError("task-not-found", `Task ${key} not found`);
      }
      // §29.4 п.4: audit in task_transitions and push notification to owner
      const current = store.getTask(key);
      if (current) {
        store.transitionTask({
          taskKey: key,
          expectedNode: current.node,
          expectedStatus: current.status,
          toNode: current.node,
          toStatus: current.status,
          actor: "owner",
          reason: `rpc: confirmation_mode changed to ${input.mode}`,
          updates: {
            confirmation_mode: input.mode,
          },
        });
        if (current.coordinator_thread_id) {
          pushToThread(
            current.coordinator_thread_id,
            `[orchestrator] Режим задачи ${key} изменён на ${input.mode === "auto" ? "✅ Авто" : "👤 Сам"}.`,
          );
        }
      }
      return { ok: true as const };
    },
    async ownerApprove(input) {
      const taskPid = await settleGraphProject(input.taskKey, "approve");
      const queuedTask = store.getTask(input.taskKey.toUpperCase());
      const wtCtx = await resolveWorktreeContext(
        queuedTask?.coordinator_thread_id,
        taskPid ?? undefined,
        undefined,
      ).catch(() => null);
      const res = await runApprove(input.taskKey, input.comment, {
        store,
        ctx: {},
        workGraphMode: getWorkGraphMode(taskPid),
        now,
        policy: policyForProject(taskPid),
        cmd: cmdRunner,
        repoRoot: wtCtx?.repoRoot,
        resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
        log: bb.log,
        resolveTaskRepoContext: (task) => resolveSpecAmendRecoveryRepoContext(task, taskPid, null),
      });
      if (res.task?.coordinator_thread_id) {
        pushToThread(
          res.task.coordinator_thread_id,
          `[orchestrator] Задача ${res.task.task_key} одобрена владельцем (узел: ${res.task.node}, статус: ${res.task.status}).`,
        );
      }
      return {
        ok: true as const,
        taskKey: res.task.task_key,
        node: res.task.node,
        status: res.task.status,
      };
    },
    async ownerReject(input) {
      const taskPid = await settleGraphProject(input.taskKey, "reject");
      // PLUG-480: the code-tip proof for a return into spec runs only in the
      // task repository confirmed by the coordinator binding — never in the
      // server process cwd.
      const res = await runReject(input.taskKey, input.target, input.reason, {
        store,
        ctx: {},
        workGraphMode: getWorkGraphMode(taskPid),
        now,
        policy: policyForProject(taskPid),
        cmd: cmdRunner,
        resolveTaskRepoContext: (task) => resolveSpecAmendRecoveryRepoContext(task, taskPid, null),
      });
      if (res.task?.coordinator_thread_id) {
        pushToThread(
          res.task.coordinator_thread_id,
          `[orchestrator] Задача ${res.task.task_key} отклонена владельцем: ${input.reason} (возврат в ${res.task.node}).` +
            (res.nextStep ? ` ${res.nextStep}` : ""),
        );
      }
      return {
        ok: true as const,
        taskKey: res.task.task_key,
        node: res.task.node,
        status: res.task.status,
        ...(res.nextCommand ? { next_command: res.nextCommand } : {}),
      };
    },
    async ownerDefer(input) {
      const taskPid = recordedTaskProjectId(store, input.taskKey);
      const res = await runDefer(input.taskKey, input.reason, {
        store,
        ctx: {},
        workGraphMode: getWorkGraphMode(taskPid),
        now,
      });
      if (res.task?.coordinator_thread_id) {
        pushToThread(
          res.task.coordinator_thread_id,
          `[orchestrator] Задача ${res.task.task_key} отложена владельцем: ${input.reason}.`,
        );
      }
      return {
        ok: true as const,
        taskKey: res.task.task_key,
        status: res.task.status,
      };
    },
    async ownerResume(input) {
      const taskPid = await settleGraphProject(input.taskKey, "resume");
      // PLUG-480: same confirmed-repository rule as ownerReject (rule 76).
      const res = await runResume(input.taskKey, input.target, {
        store,
        ctx: {},
        workGraphMode: getWorkGraphMode(taskPid),
        now,
        policy: policyForProject(taskPid),
        cmd: cmdRunner,
        resolveTaskRepoContext: (task) => resolveSpecAmendRecoveryRepoContext(task, taskPid, null),
      });
      if (res.task?.coordinator_thread_id) {
        pushToThread(
          res.task.coordinator_thread_id,
          `[orchestrator] Задача ${res.task.task_key} возобновлена владельцем (узел: ${res.task.node}, статус: ${res.task.status}).`,
        );
      }
      return {
        ok: true as const,
        taskKey: res.task.task_key,
        node: res.task.node,
        status: res.task.status,
      };
    },
    async ownerDequeue(input) {
      const taskPid = recordedTaskProjectId(store, input.taskKey);
      const res = await runDequeue(input.taskKey, input.reason, {
        store,
        cmd: cmdRunner,
        ctx: {},
        workGraphMode: getWorkGraphMode(taskPid),
        repoRoot: await recordedProjectCopy(input.taskKey, taskPid),
        log: bb.log,
        now,
      });
      return {
        ok: true as const,
        taskKey: res.task.task_key,
        status: res.task.status,
      };
    },
    async reroute(input) {
      const taskKey = input.taskKey;
      const taskPid = recordedTaskProjectId(store, taskKey);
      const callerThreadId = input.callerThreadId ?? null;
      const res = await runReroute(
        taskKey,
        input.route,
        input.reason,
        callerThreadId,
        {
          store,
          workGraphMode: getWorkGraphMode(taskPid),
          now,
          notifyOwner: (line) => notifyOwnerLine(line),
          log: bb.log,
        },
      );
      return {
        ok: true as const,
        task: res.task,
      };
    },
    async "recover-spec-amend"(input) {
      return runRecoverSpecAmend({
        taskKey: input.taskKey,
        codeTip: input.codeTip,
        callerThreadId: input.callerThreadId ?? null,
        callCwd: null,
      });
    },
    async taskDetails(input) {
      const task = store.getTask(input.taskKey);
      return { task: task ?? null };
    },
  });

  // ── Agent tools (§6): coordinators only, via configure. ──────────────

  bb.agents.registerTool({
    name: "orchestrator_delegate",
    description: t("tool.delegate"),
    instructions: t("tool.delegateInstr"),
    parameters: delegateParamsSchema,
    async execute(params, ctx) {
      try {
        if (!params.level && !params.role) {
          throw new OrchestratorError("invalid-arguments", t("cli.delegateUsage"));
        }
        let confirmedProject: ConfirmedTaskProject | undefined;
        if (!params.role) {
          confirmedProject = await confirmTaskProjectOrThrow(bbCli, params.taskKey, {
            store,
            caller: "delegate",
            log: bb.log,
            now,
            sleep,
            t,
          });
          // §5.6 (r33.11) + §49.2 п.8: mark coordinator activity after confirmation.
          watchdog.markCoordinatorAction(ctx.threadId);
          const settled = await settleTaskProject(taskProjectDeps(), {
            taskKey: confirmedProject.taskKey,
            caller: "delegate",
            outcome: confirmedProject,
          });
          await assertGraphAllowsDirectAction(store, confirmedProject.taskKey, getWorkGraphMode, {
            command: "delegate",
            level: params.level,
            route: params.route,
            actor: "shadow:coordinator",
            policyForProject,
            log: bb.log,
            resolvedProjectId: settled.projectId,
          });
        }
        const { result: res, confirmedProject: finalConfirmed } = await delegateCore({
          ...params,
          confirmedProject,
          projectSettled: confirmedProject !== undefined,
          threadId: ctx.threadId,
        });
        // §32.5.1–§32.5.2 (PLUG-398) + §49.2 п.6: приём/следование зеркала после раздачи
        await observeShadowDelegate({
          taskKey: res.taskKey,
          level: res.level,
          kind: params.kind,
          noCode: params.noCode,
          delegationId: res.delegationId,
          coordinatorThreadId: ctx.threadId,
          confirmedProject: finalConfirmed,
        });
        return JSON.stringify({
          ...res,
          // §2.3 (PLUG-182): `res.note` carries the reviewByLevel mapping
          // («review → review-medium по сложности…») — the reminder must
          // not overwrite it.
          reminder: t("cli.reminder"),
        });
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orchestrator_status",
    description: t("tool.status"),
    parameters: z.object({
      all: z
        .boolean()
        .optional()
        .describe(t("tool.statusAll")),
    }),
    async execute(params, ctx) {
      try {
        const res = statusReport(
          params.all ? {} : { coordinatorThreadId: ctx.threadId },
        );
        return JSON.stringify({ ok: true, ...res });
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orchestrator_cancel",
    description: t("tool.cancel"),
    parameters: z.object({
      target: z
        .string()
        .optional()
        .describe(t("tool.cancelTarget")),
      helperId: z
        .number()
        .int()
        .optional()
        .describe(t("tool.cancelHelperId")),
    }),
    async execute(params, _ctx) {
      // §5.6 (r33.11): a productive call resets the idle nudge schedule.
      watchdog.markCoordinatorAction(_ctx.threadId);
      try {
        if (params.helperId !== undefined) {
          return JSON.stringify(
            await helperCancel(String(params.helperId), _ctx.threadId),
          );
        }
        if (params.target === undefined) {
          throw new OrchestratorError(
            "invalid-arguments",
            t("cli.cancelUsage"),
          );
        }
        return JSON.stringify(
          await cancelDelegation(params.target, _ctx.threadId),
        );
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  // §19.1: the plugin-owned helper spawn — hidden child in the caller's
  // OWN environment, no task, role `helper` fixed.
  bb.agents.registerTool({
    name: "orchestrator_helper",
    description: t("tool.helper"),
    instructions: t("tool.helperInstr"),
    parameters: z.object({
      prompt: z
        .string()
        .min(1)
        .describe(t("tool.helperPrompt")),
      title: z
        .string()
        .optional()
        .describe(t("tool.helperTitle")),
      level: z
        .string()
        .optional()
        .describe(t("tool.helperLevel")),
      preset: z
        .string()
        .optional()
        .describe(t("tool.helperPreset")),
    }),
    async execute(params, ctx) {
      // §5.6 (r33.11): a productive call resets the idle nudge schedule.
      watchdog.markCoordinatorAction(ctx.threadId);
      try {
        return JSON.stringify(
          await helper({ ...params, threadId: ctx.threadId, via: "tool" }),
        );
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orchestrator_merge",
    description:
      "Merge a finished delegation round's result into your worktree (spec §14): checks, `git merge --no-ff`, a conflict-fix round when mergeAutofix is on.",
    instructions:
      "Call after checking the executor's result. Only the delegation's own coordinator may merge. Protected branches (main/master/dev) are refused — use `bb orchestrator release` for those. --dry-run checks for conflicts without touching the copy.",
    parameters: z.object({
      ref: z
        .string()
        .min(1)
        .describe("Task key (latest done delegation) or delegation id"),
      into: z
        .string()
        .optional()
        .describe("Target branch; defaults to the worktree's current branch"),
      noAutofix: z
        .boolean()
        .optional()
        .describe("Never delegate a conflict-fix round, even with mergeAutofix on"),
      dryRun: z
        .boolean()
        .optional()
        .describe("Checks + merge-tree only; the worktree stays untouched"),
      markMerged: z
        .union([z.boolean(), z.string()])
        .optional()
        .describe(
          "§14 (r34.1): mark the round merged in upstream WITHOUT touching the copy — for external PR/squash/rebase merges. `true` verifies result_sha on origin/<targetBranch> (ancestor or merge-tree equal); a string names the explicit upstream commit.",
        ),
    }),
    async execute(params, ctx) {
      // §5.6 (r33.11): a productive call resets the idle nudge schedule.
      watchdog.markCoordinatorAction(ctx.threadId);
      try {
        let taskKey = params.ref;
        let mergeDelegationId: number | null = null;
        if (/^\d+$/.test(taskKey)) {
          const row = store.get(Number(taskKey));
          if (row) {
            taskKey = row.task_key;
            mergeDelegationId = row.id;
            if (row.coordinator_thread_id) {
              watchdog.markCoordinatorAction(row.coordinator_thread_id);
            }
          }
        } else {
          const row = store.latestDoneResultByTask(taskKey);
          mergeDelegationId = row?.id ?? null;
          if (row?.coordinator_thread_id) {
            watchdog.markCoordinatorAction(row.coordinator_thread_id);
          }
        }
        const settled = await settleMergeProject(taskKey, params.dryRun === true);
        await assertGraphAllowsDirectAction(store, taskKey, getWorkGraphMode, {
          command: "merge",
          dryRun: params.dryRun === true,
          delegationId: mergeDelegationId,
          actor: "shadow:coordinator",
          policyForProject,
          log: bb.log,
          resolvedProjectId: settled.graphProjectId,
        });
        const mergeRes = await mergeDelegation({
          ...params,
          callerThreadId: ctx.threadId,
          taskProjectId: settled.projectId,
          taskOutcome: settled.outcome,
        });
        // §32.5.2: следование только за состоявшимся merge — conflict и
        // fix-delegated возвращаются, а не бросаются, и узел не двигают
        if (mergeLanded(mergeRes)) {
          await observeShadowMerge(taskKey, mergeRes.delegationId, settled.graphProjectId);
        }
        return JSON.stringify(mergeRes);
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  const resolveTaskKey = (threadId: string | undefined): string | undefined => {
    if (!threadId) return undefined;
    const delegation = store.byThreadId(threadId);
    if (delegation?.task_key) return delegation.task_key;
    const helper = store.helperByThreadId(threadId);
    if (helper?.caller_delegation_id) {
      const parentDel = store.get(helper.caller_delegation_id);
      if (parentDel?.task_key) return parentDel.task_key;
    }
    return undefined;
  };

  bb.agents.registerTool({
    name: "orchestrator_kb",
    description: t("tool.kb"),
    instructions: t("tool.kbInstr"),
    parameters: z.object({
      action: z
        .enum(["list", "search", "read", "write", "append", "sync", "status"])
        .describe(t("tool.kbAction")),
      path: z.string().optional().describe(t("tool.kbPath")),
      content: z.string().optional().describe(t("tool.kbContent")),
      query: z.string().optional().describe(t("tool.kbQuery")),
      message: z.string().optional().describe(t("tool.kbMessage")),
      limit: z.number().int().positive().optional().describe(t("tool.kbLimit")),
    }),
    async execute(params, ctx) {
      // §5.6 (r33.11): a productive call resets the idle nudge schedule.
      watchdog.markCoordinatorAction(ctx.threadId);
      try {
        kbService.assertEnabled();

        const callerRole = ctx.threadId
          ? store.threadRole(ctx.threadId)?.role
          : undefined;
        const isMutation =
          params.action === "write" ||
          params.action === "append" ||
          params.action === "sync";
        if (isMutation) {
          const isAllowed =
            callerRole === "orchestrator" || callerRole === "executor";
          if (!isAllowed) {
            throw new OrchestratorError(
              "permission-denied",
              t("tool.kbPermissionDenied", { role: callerRole ?? "unknown" }),
            );
          }
        }

        switch (params.action) {
          case "list": {
            const files = await kbService.list();
            return JSON.stringify({ ok: true, files });
          }
          case "search": {
            if (!params.query) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbQueryRequired"),
              );
            }
            const results = await kbService.search(params.query, params.limit);
            return JSON.stringify({ ok: true, results });
          }
          case "read": {
            if (!params.path) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbPathRequired", { action: "read" }),
              );
            }
            const content = await kbService.read(params.path);
            return JSON.stringify({ ok: true, path: params.path, content });
          }
          case "write": {
            if (!params.path) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbPathRequired", { action: "write" }),
              );
            }
            const res = await kbService.write({
              path: params.path,
              content: params.content ?? "",
              message: params.message,
              taskKey: resolveTaskKey(ctx.threadId),
              actor: ctx.threadId,
            });
            return JSON.stringify(res);
          }
          case "append": {
            if (!params.path) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbPathRequired", { action: "append" }),
              );
            }
            const res = await kbService.append({
              path: params.path,
              content: params.content ?? "",
              message: params.message,
              taskKey: resolveTaskKey(ctx.threadId),
              actor: ctx.threadId,
            });
            return JSON.stringify(res);
          }
          case "sync": {
            const res = await kbService.sync();
            return JSON.stringify(res);
          }
          case "status": {
            const res = await kbService.status();
            return JSON.stringify(res);
          }
        }
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  const tellPeer = (input: {
    callerThreadId?: string | null;
    targetRole: TellRole;
    message: string;
    targetThreadId?: string | null;
  }) =>
    runOrchestratorTell(input, {
      store,
      threads: {
        get: (a) => bb.sdk.threads.get(a) as Promise<never>,
        spawn: (a) => bb.sdk.threads.spawn(a),
        send: (a) => sendToThread(a) as Promise<never>,
        defaultExecutionOptions: (a) =>
          bb.sdk.threads.defaultExecutionOptions(a) as Promise<never>,
        updatePluginMetadata: (a) => bb.sdk.threads.updatePluginMetadata(a as never),
      } satisfies TellDeps["threads"],
      t,
      now,
      isShadowProject: isShadowProjectId,
      onCoordinatorAction: (tid) => watchdog.markCoordinatorAction(tid),
      handoffReminder: (threadId: string, text: string) =>
        keepAliveServiceRef?.decorateHandoffReminder(threadId, text) ?? { text, accepted: () => {} },
      readPolicySettings: () => ({
        rawPolicy: currentSettings.policy ?? "",
        rawProjectConfigs: currentSettings.projectConfigs ?? "",
        handoffPath: globalHandoffPath(),
        approvalMode: globalApprovalMode(),
        globalRoleTexts: roleTextsLoad.texts,
      }),
      resolveCoordinatorPreset: async (_projectId, presetName) => {
        const shown = await runJson<PresetShowResponse>(
          bbCli,
          ["tasks", "preset", "show", presetName, "--json"],
          { timeoutMs: 15_000 },
        );
        return shown.preset;
      },
      primaryHostId,
    });

  // §39 (r34.43, PLUG-510): first-class architect ↔ orchestrator peer channel
  // custom-roles §6 п.3–п.4 (PLUG-539): registered ALWAYS (the SDK must
  // know the name), issued only to threads whose pinned revision has
  // materials; read-only, content from SQLite.
  bb.agents.registerTool({
    name: ROLE_DOC_TOOL,
    description: t("tool.roleDoc"),
    parameters: z.object({
      path: z.string().optional().describe(t("tool.roleDocPath")),
    }),
    async execute(params, ctx) {
      try {
        const facts = await roleThreadFacts(ctx.threadId).catch(() => undefined);
        return JSON.stringify(roleDocForThread(store, ctx.threadId, params.path, facts, userPlugins));
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orchestrator_tell",
    description: t("tool.tell"),
    instructions: t("tool.tellInstr"),
    parameters: z.object({
      targetRole: z
        .enum(["orchestrator", "architect"])
        .describe(t("tool.tellTargetRole")),
      message: z.string().describe(t("tool.tellMessage")),
      targetThreadId: z
        .string()
        .optional()
        .describe(t("tool.tellTargetThreadId")),
    }),
    async execute(params, ctx) {
      try {
        const res = await tellPeer({
          callerThreadId: ctx.threadId,
          targetRole: params.targetRole,
          message: params.message,
          targetThreadId: params.targetThreadId,
        });
        return JSON.stringify(res);
      } catch (e) {
        return JSON.stringify(errorJson(e));
      }
    },
  });

  // ── «Waiting for a human» marks (§53.4, PLUG-631) ───────────────────
  const WAIT_REASON_MAX = 300;
  const coordinatorInstalledAt = () =>
    Number(store.metaGet(META_INSTALLED_AT) ?? 0) || 0;
  /** The mark in force, or null. */
  const taskWait = (taskKey: string) =>
    store.coordinatorWait(taskKey, coordinatorInstalledAt());
  const renderWait = (taskKey: string, wait: CoordinatorWait) =>
    t("cli.waitLine", {
      task: taskKey,
      since: new Date(wait.set_at).toISOString(),
      reason: wait.reason,
    }) + "\n";
  /** One line per marked task among `rows`. */
  const renderWaits = (
    rows: readonly { task_key: string; wait: CoordinatorWait | null }[],
  ): string =>
    [...new Map(rows.map((r) => [r.task_key, r.wait]))]
      .map(([key, wait]) => (wait ? renderWait(key, wait) : ""))
      .join("");

  /** §53.4 п.2: `bb orchestrator wait` — the refusals in their fixed order,
   * then the mark is set or cleared. */
  const updateTaskWait = (input: {
    taskKey: string | undefined;
    /** `undefined` — no `--reason`; `""` — given without a value. */
    reason: string | undefined;
    clear: boolean;
    callerThreadId: string | undefined;
  }): { ok: true; task_key: string; wait: CoordinatorWait | null } => {
    const reason = input.reason?.trim();
    if (
      !input.taskKey ||
      (reason !== undefined) === input.clear ||
      (reason !== undefined &&
        (reason === "" ||
          [...reason].length > WAIT_REASON_MAX ||
          /[\r\n\u2028\u2029]/.test(reason)))
    ) {
      throw new OrchestratorError(
        "invalid-arguments",
        t("cli.waitUsage", { max: WAIT_REASON_MAX }),
        "bb orchestrator wait <KEY> --reason <text> | --clear [--json]",
      );
    }
    const key = normalizeTaskKey(input.taskKey);
    const newest = store.newestDelegation(key);
    const coordinator = store.taskWaitCoordinator(key, coordinatorInstalledAt());
    if (!newest || !coordinator) {
      throw new OrchestratorError(
        "no-delegation",
        t("cli.waitNoDelegation", { task: key }),
      );
    }
    if (input.callerThreadId && input.callerThreadId !== coordinator) {
      throw new OrchestratorError(
        "caller-not-allowed",
        t("cli.waitNotCoordinator", { thread: input.callerThreadId, task: key }),
        t("cli.waitNotCoordinatorHint"),
      );
    }
    if (reason === undefined) {
      store.clearCoordinatorWait(key);
      return { ok: true, task_key: key, wait: null };
    }
    if (isGraphDrivenTask(store, getWorkGraphMode, key)) {
      throw new OrchestratorError("graph-managed", t("cli.waitGraph", { task: key }));
    }
    if (newest.status === "dispatching" || newest.status === "running") {
      throw new OrchestratorError(
        "task-active",
        t("cli.waitActive", { task: key, id: newest.id, status: newest.status }),
        t("cli.waitActiveHint", { id: newest.id }),
      );
    }
    const wait: CoordinatorWait = {
      reason,
      set_at: now(),
      delegation_id: newest.id,
      coordinator_thread_id: coordinator,
    };
    store.setCoordinatorWait(key, wait);
    return { ok: true, task_key: key, wait };
  };

  const delegationStatus = (row: DelegationRow) => ({
    id: row.id,
    task_key: row.task_key,
    task_id: row.task_id,
    project_id: row.project_id,
    coordinator_thread_id: row.coordinator_thread_id,
    thread_id: row.thread_id,
    level: row.level,
    route: row.route,
    preset: row.preset,
    provider: row.provider,
    status: row.status,
    round: row.round,
    reissue_of: row.reissue_of,
    continue_from: row.continue_from,
    no_code: row.no_code,
    setup_errors: row.setup_errors,
    result_branch: row.result_branch,
    result_sha: row.result_sha,
    result_commits: row.result_commits,
    result_dirty: row.result_dirty,
    result_env_id: row.result_env_id,
    merge_status: row.merge_status,
    merged_into: row.merged_into,
    merged_sha: row.merged_sha,
    merged_at: row.merged_at,
    queued_at: row.queued_at,
    turn_started_at: row.turn_started_at,
    first_response_at: row.first_response_at,
    last_response_at: row.last_response_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at,
    /** §53.4 п.6: the TASK's mark — every delegation of the task has it. */
    wait: taskWait(row.task_key),
  });

  const statusReport = (
    filter: { coordinatorThreadId?: string },
    viewer: OrphanStatusViewer = "agent",
  ) => {
    const delegations = store.list(filter).map(delegationStatus);
    const counts = store.countsByStatus();
    return {
      // §19.1 (r33): helpers occupy the same limits.maxActive pool —
      // the active figure counts them together with delegations.
      active: store.activeCount() + store.helperActiveCount(),
      counts,
      limits: policyLoad.policy?.limits ?? null,
      delegations,
      // §19.6 (r33): the separate helpers block — id, caller, preset,
      // status, age.
      helpers: store.listHelpers({
        coordinatorThreadId: filter.coordinatorThreadId,
        limit: 50,
      }),
      helpersErrors: helpersLoad.errors,
      releaseWarnings: releaseConfig.warnings,
      releases: store.releasesForStatus(filter.coordinatorThreadId),
      // §18.4: изменённые исполняемые настройки — имена и хеши,
      // без значений.
      execSettingsChanges: execSettingsChanges(store),
      settingConfirmationsPending: store.pendingSettingConfirmations().map(({ kind, setting }) => ({ kind, setting })),
      // §18.6: предупреждение — ни верхний, ни defaults
      // `commitIdentity` не задан; подписи коммитов скан лишь
      // предупреждает (§4 r11), не блокирует.
      commitIdentityMissing:
        releaseConfig.config !== null &&
        commitIdentityMissing(releaseConfig.config),
      keepAlive: getKeepAliveStatus(
        store,
        currentSettings.keepAlive,
        currentSettings.cacheProfiles,
        keepAliveService.getUsageErrors(),
        t,
        currentSettings as Record<string, unknown>,
        now(),
        judgeSettings(),
      ),
      // §47.6 п.3 (PLUG-558) / §60.7 п.2: «Работа ждёт нового координатора»,
      // from the marks only (no SDK); the id and the command — for the owner.
      orphanWork: orphanStatusEntries(store, now(), t, viewer),
      // §48.3 п.10: видимость ожидания самоперезагрузки.
      selfReloadWaiting: selfReloadStatusLine(releaseDeps),
      // release r11.39 п.5: уборки копий после итога.
      cleanups: releaseCleanupStatus(releaseDeps, {
        coordinatorThreadId: filter.coordinatorThreadId,
      }),
    };
  };

  /** §35.8 п.3: one graph task plus its delegations and releases. */
  const taskStatusReport = async (taskKey: string) => {
    const key = taskKey.toUpperCase();
    const task = store.getTask(key);
    const delegations = store.delegationsByTask(key);
    if (!task && delegations.length === 0) {
      throw new OrchestratorError(
        "not-found",
        t("cli.noDelegation", { ref: taskKey }),
        t("cli.noDelegationHint"),
      );
    }
    const activeDelegation = store.activeByTaskKey(key) ?? null;
    return {
      task,
      activeDelegation: activeDelegation ? delegationStatus(activeDelegation) : null,
      delegations: delegations.map(delegationStatus),
      wait: taskWait(key),
      releases: store.releasesByTask(key),
      cleanups: releaseCleanupStatus(releaseDeps, { taskKey: key }),
    };
  };

  type CancelDelegationResult = {
    ok: true;
    delegationId: number;
    status: DelegationStatus;
    queueCancelled?: true;
    warning?: string;
  };

  const cancelDelegationInner = async (
    ref: string,
    callerThreadId?: string,
  ): Promise<CancelDelegationResult> => {
    const row = findDelegation(ref);
    if (!row) {
      throw new OrchestratorError(
        "not-found",
        t("cli.noDelegation", { ref }),
        t("cli.noDelegationHint"),
      );
    }
    // §6: from a thread, only the coordinator that owns this delegation.
    if (callerThreadId && callerThreadId !== row.coordinator_thread_id) {
      throw new OrchestratorError(
        "not-a-coordinator",
        `thread ${callerThreadId} is not the coordinator of delegation ${row.id}`,
        "only the delegating coordinator may cancel it",
      );
    }
    // §5.4: if delegation is already reissued, forward cancellation to the chain leaf
    if (row.status === "reissued") {
      const rootId = store.reissueChainRootId(row);
      const leaf = store.reissueChainLeaf(rootId);
      if (leaf && leaf.id !== row.id) {
        const res = await cancelDelegationInner(String(leaf.id), callerThreadId);
        const fwdMsg = `делегирование #${row.id} уже перевыпущено в #${leaf.id}; отмена переадресована преемнику #${leaf.id}`;
        return {
          ...res,
          warning: res.warning ? `${res.warning}; ${fwdMsg}` : fwdMsg,
        };
      }
      throw new OrchestratorError(
        "not-active",
        `delegation ${row.id} is already ${row.status}`,
      );
    }
    if (
      row.status !== "dispatching" &&
      row.status !== "running" &&
      row.status !== "failed" &&
      row.status !== "stalled" &&
      row.status !== "quota"
    ) {
      throw new OrchestratorError(
        "not-active",
        `delegation ${row.id} is already ${row.status}`,
      );
    }
    // §53.4 п.4 (PLUG-631): cancelling a round ends the task's «waiting for
    // a human» mark, whoever cancels.
    store.clearCoordinatorWait(row.task_key);
    const actor = callerThreadId ?? "cli";
    // ADR-0049: a busy-route row that still carries `queue-waiting` is
    // proven pre-spawn. Winning this CAS is the whole cancellation —
    // no thread lookup, no dispatch-unknown search, and the self-cancel
    // delivery marker is written in the same transaction.
    if (
      store.cancelQueuedPreSpawn(row.id, actor, {
        selfCancel: true,
      })
    ) {
      workerPoolHealth.releaseDelegateSlot(row.id);
      return {
        ok: true as const,
        delegationId: row.id,
        status: "cancelled" as const,
        queueCancelled: true as const,
        warning: undefined as string | undefined,
      };
    }
    // §6: a `dispatching` record without `thread_id` — the thread may
    // still exist (an uncertain spawn result); find it first so the
    // stop below can reach it — §4 r30 (е 4) the label lookup.
    let stopTarget = row.thread_id;
    let warning: string | undefined;
    if (!stopTarget && row.status === "dispatching") {
      try {
        stopTarget = await findDelegatedThreadId(row, {
          bbCli,
          threads: watchdogThreads,
        });
      } catch (e) {
        warning = `task thread lookup failed: ${describeError(e)}`;
      }
      if (stopTarget) store.setThreadInfo(row.id, stopTarget);
    }

    // ADR-0049 / §5.4 / §16.1 canonical cancel protocol:
    // If the row carries reissue-pending, execute atomic CAS in SQLite:
    // returns status to running/dispatching to hold partial unique index,
    // strips reissue-pending, sets coordinator-cancel + coordinator-cancel-pending,
    // and sets result_notice = 'self-cancel'.
    const cancelledReissuePending = store.cancelReissuePending(row.id, actor);
    if (!cancelledReissuePending) {
      store.addSetupError(row.id, "coordinator-cancel-pending", actor);
      if (stopTarget && row.status === "dispatching") {
        store.setStatus(row.id, "running");
      }
    }

    // §64.5 п.1: the guard serves a cancelled round no more, even when the
    // stop below is not confirmed.
    await cleanupActivePublicRound(publicEgressRuntime, row.id);

    let stopFailure: string | null = null;
    const noteFailure = (why: string) => {
      stopFailure ??= why;
      warning = warning ? `${warning}; ${why}` : why;
    };

    if (stopTarget) {
      // 1) Cancel provider-retry
      const retryCli = providerRetryCli(bbCli);
      const cancelled = await cancelProviderRetries(retryCli, stopTarget);
      if (cancelled !== true) {
        noteFailure(`auto-retry cancel failed: ${cancelled}`);
      }

      // 2) Delete queued messages
      const queue = watchdogThreads.queuedMessages;
      const isMissing = (e: unknown) =>
        /not.?found|does not exist|deleted|archiv|not stubbed/i.test(describeError(e));
      let queuedRows: unknown[] = [];
      try {
        queuedRows = (await queue?.list({ threadId: stopTarget })) ?? [];
      } catch (e) {
        if (!isMissing(e)) {
          noteFailure(`queuedMessages.list: ${describeError(e)}`);
        }
      }
      if (queuedRows.length > 0) {
        if (!queue?.delete) {
          noteFailure("queuedMessages.delete unavailable");
        } else {
          for (const entry of queuedRows) {
            const qid = (entry as { id?: unknown })?.id;
            if (typeof qid === "string" && qid) {
              try {
                await queue.delete({ threadId: stopTarget, queuedMessageId: qid });
              } catch (e) {
                if (!isMissing(e)) {
                  noteFailure(`queuedMessages.delete ${qid}: ${describeError(e)}`);
                }
              }
            } else {
              noteFailure("queuedMessages.list: row without id");
            }
          }
        }
      }

      // 3) Call threads.stop
      try {
        await bb.sdk.threads.stop({ threadId: stopTarget });
      } catch (e) {
        if (!isMissing(e)) {
          noteFailure(`thread stop failed: ${describeError(e)}`);
          store.addSetupError(row.id, "cancel-stop", describeError(e));
        }
      }

      // 4) Verify inactivity (status idle or error, or absent) and empty queues (§16.1)
      let inactive = false;
      try {
        const thread = await watchdogThreads.get({ threadId: stopTarget }).catch((e) => {
          if (isMissing(e)) return null;
          throw e;
        });
        inactive =
          thread == null ||
          (thread as { deletedAt?: unknown }).deletedAt != null ||
          (thread as { archivedAt?: unknown }).archivedAt != null ||
          thread.status === "idle" ||
          thread.status === "error" ||
          thread.status == null;
        if (!inactive) {
          noteFailure(`thread status is ${thread?.status ?? "?"}, not stopped`);
        }
      } catch (e) {
        noteFailure(`threads.get: ${describeError(e)}`);
      }

      const retriesAfter = await cancelProviderRetries(retryCli, stopTarget);
      if (retriesAfter !== true) {
        noteFailure(`auto-retry re-check failed: ${retriesAfter}`);
      }

      try {
        const remainingQueued = (await queue?.list({ threadId: stopTarget })) ?? [];
        if (remainingQueued.length > 0) {
          noteFailure(`queuedMessages: queue still non-empty (${remainingQueued.length})`);
        }
      } catch (e) {
        if (!isMissing(e)) {
          noteFailure(`queuedMessages re-read: ${describeError(e)}`);
        }
      }

      // 5) Only after simultaneous confirmation of all conditions, call completeCoordinatorCancel
      if (!stopFailure && inactive) {
        await watchdog.stopRemoteLeaseLoop(row.id);
        await watchdog.stopRemoteCheckpointLoop(row.id);
        store.completeCoordinatorCancel(row.id, actor);
        workerPoolHealth.releaseDelegateSlot(row.id);
        if (row.remote_host_id && row.remote_epoch) {
          store.closeRemoteEpoch(row.task_key);
          const nodeLookup = workerPoolHealth.getNodeByHostId(row.remote_host_id);
          const fenceRes = await fenceRemoteDelegationBestEffort(
            workerPoolHealth.getHostClient(),
            {
              hostId: row.remote_host_id,
              delegationId: row.id,
              epoch: row.remote_epoch,
              leaseId: formatDelegationLeaseId(row.id, row.remote_epoch),
              reason: `manual-cancel:${actor}`,
              cacheRoot: nodeLookup?.node.cacheRoot,
              log: bb.log,
            },
          );
          if (fenceRes.fenced) {
            store.recordTaskEvent(
              "worker-pool.lease-fenced",
              {
                taskKey: row.task_key,
                delegationId: row.id,
                epoch: row.remote_epoch,
                hostId: row.remote_host_id,
                nodeId: row.remote_node_id ?? nodeLookup?.node.id ?? null,
                reason: `manual-cancel:${actor}`,
                killedPids: fenceRes.killedPids,
              },
              now(),
            );
          }
          await cleanupRemoteDelegationOrEnqueue({
            store,
            workerPoolHealth,
            hostId: row.remote_host_id,
            nodeId: row.remote_node_id,
            repoKey: sha256Hex(`${row.project_id ?? ""}:${row.task_key}`),
            delegationId: row.id,
            epoch: row.remote_epoch,
            worktreePath: row.remote_workspace_path ?? "",
            branch: row.result_branch ?? null,
            cacheRoot: nodeLookup?.node.cacheRoot ?? null,
            now: now(),
            recordEvent: (kind, payload) =>
              store.recordTaskEvent(kind, payload, now()),
            log: bb.log,
          });
        }
      }
    } else if (
      row.status === "failed" ||
      row.status === "stalled" ||
      row.status === "quota"
    ) {
      // Pre-spawn failure without a thread on the server: stop is already complete
      store.completeCoordinatorCancel(row.id, actor);
      workerPoolHealth.releaseDelegateSlot(row.id);
    }

    const fresh = store.get(row.id) ?? row;
    return {
      ok: true as const,
      delegationId: row.id,
      status: fresh.status,
      ...(warning ? { warning } : {}),
    };
  };

  const cancelDelegation = async (
    ref: string,
    callerThreadId?: string,
  ): Promise<CancelDelegationResult> =>
    enqueue(() => cancelDelegationInner(ref, callerThreadId));

  // ── CLI (§6) ─────────────────────────────────────────────────────────

  const jsonOk = (value: unknown) => ({
    exitCode: 0,
    stdout: JSON.stringify(value, null, 2) + "\n",
  });
  const jsonFail = (error: unknown) => ({
    exitCode: 1,
    stdout: JSON.stringify(errorJson(error), null, 2) + "\n",
  });
  const textFail = (error: unknown) => {
    const body = toErrorBody(error);
    // §13.5 (PLUG-406, r3): the structured `details` (threadId/envId of a
    // failed coordinator worktree create) must reach the TEXT output too —
    // without `--json` the caller has no other way to find the thread.
    const detailLines = Object.entries(body.details ?? {}).map(
      ([key, value]) => `${key}: ${String(value)}`,
    );
    const details = detailLines.length > 0 ? `\n${detailLines.join("\n")}\n` : "";
    return {
      exitCode: 1,
      stderr:
        `${body.code}: ${body.message}` +
        details +
        (body.hint ? `\nhint: ${body.hint}` : "") +
        "\n",
    };
  };
  const fail = (json: boolean, error: unknown) => {
    const normalized = isPluginDisposedError(error)
      ? new OrchestratorError(PLUGIN_DISPOSED_CODE, t("rel.pluginDisposed"))
      : error;
    return json ? jsonFail(normalized) : textFail(normalized);
  };

  // §17.2 r26 (PLUG-215 мелко 2, PLUG-227): `notify-muted` and
  // `coordinator-cancel` setup_errors entries are state marks (the
  // quiet-stop mark awaiting the `auto` restore; the coordinator cancel
  // record suppressing «закончил без отчёта»), not setup failures;
  // render them under their own labels instead of inside `setup_errors`.
  const renderSetupErrors = (raw: string): string => {
    try {
      const entries = JSON.parse(raw) as {
        step?: string;
        message?: string;
      }[];
      if (!Array.isArray(entries)) return ` setup_errors=${raw}`;
      const errors = entries.filter(
        (e) => e?.step !== "notify-muted" && e?.step !== "coordinator-cancel",
      );
      const muted = entries.filter((e) => e?.step === "notify-muted");
      const cancelled = entries.filter((e) => e?.step === "coordinator-cancel");
      let out = errors.length
        ? ` setup_errors=${JSON.stringify(errors)}`
        : "";
      if (muted.length) {
        out +=
          ` notify-muted=${muted.at(-1)?.message ?? "?"}` +
          t("status.notifyMuted");
      }
      if (cancelled.length) {
        out +=
          ` coordinator-cancel=${cancelled.at(-1)?.message ?? "?"}` +
          t("status.coordCancel");
      }
      return out;
    } catch {
      return ` setup_errors=${raw}`;
    }
  };
  const renderDelegation = (d: ReturnType<typeof delegationStatus>) =>
    `#${d.id} ${d.task_key} level=${d.level} route=${d.route} status=${d.status}` +
    `${d.no_code ? " no-code" : ""}` +
    `${d.thread_id ? ` thread=${d.thread_id}` : ""} ` +
    `coordinator=${d.coordinator_thread_id}` +
    (d.setup_errors !== "[]" ? renderSetupErrors(d.setup_errors) : "");

  bb.cli.register({
    name: "orchestrator",
    summary: t("cli.helpSummary"),
    commands: [
      {
        name: "delegate",
        summary: t("cli.helpDelegateS"),
        usage:
          "bb orchestrator delegate <KEY> [--level <level>] [--role <pack-id>] [--route <route>|--preset <preset>] [--instructions <text>] [--from <sha|branch>] [--attach <path>]… [--privacy normal|strict] [--fresh] [--no-code] [--json]",
      },
      {
        name: "status",
        summary: t("cli.helpStatusS"),
        usage: "bb orchestrator status [<KEY>] [--coordinator <thr>] [--all] [--json]",
      },
      {
        name: "show",
        summary: t("cli.helpShowS"),
        usage: "bb orchestrator show <delegationId|threadId> [--json]",
      },
      {
        name: "cancel",
        summary: t("cli.helpCancelS"),
        usage: "bb orchestrator cancel <delegationId|threadId> [--json]",
      },
      {
        name: "wait",
        summary: t("cli.helpWaitS"),
        usage: "bb orchestrator wait <KEY> --reason <text> | --clear [--json]",
      },
      {
        name: "takeover",
        summary: t("cli.helpTakeoverS"),
        usage: "bb orchestrator takeover <threadId> [--stop-old] [--dry-run] [--json]",
      },
      {
        name: "merge",
        summary: t("cli.helpMergeS"),
        usage:
          "bb orchestrator merge <KEY|delegationId> [--into <branch>] [--no-autofix] [--dry-run] [--mark-merged [sha]] [--json]",
      },
      {
        name: "resolve-header",
        summary: t("cli.helpResolveHeaderS"),
        usage: "bb orchestrator resolve-header [--json]",
      },
      {
        name: "policy",
        summary: t("cli.helpPolicyS"),
        usage: "bb orchestrator policy [show|validate] [--project <id>] [--json]",
      },
      {
        name: "holds",
        summary: t("cli.helpHoldsS"),
        usage: "bb orchestrator holds [clear <group>] [--json]",
      },
      {
        name: "project-config",
        summary: t("cli.helpProjectConfigS"),
        usage:
          "bb orchestrator project-config <show|validate|set|unset|reset> [--project <id>] [--all] [--layer <json>|--layer-file <path|->] [--json]",
      },
      {
        name: "pool",
        summary: t("cli.helpPoolS"),
        usage: "bb orchestrator pool <status|ping [--node <id>]> [--json]",
      },
      {
        name: "instructions",
        summary: t("cli.helpInstructionsS"),
        usage: "bb orchestrator instructions [--project <id>] [--json]",
      },
      {
        name: "reconcile",
        summary: t("cli.helpReconcileS"),
        usage: "bb orchestrator reconcile [--json]",
      },
      {
        name: "release",
        summary: t("cli.helpReleaseS"),
        usage: t("cli.releaseUsage"),
      },
      {
        name: "bootstrap",
        summary: t("cli.helpBootstrapS"),
        usage: t("cli.bootstrapUsage"),
      },
      {
        name: "hooks-dir",
        summary: t("cli.helpHooksDirS"),
        usage: "bb orchestrator hooks-dir",
      },
      {
        name: "hooks",
        summary: t("cli.helpHooksS"),
        usage: "bb orchestrator hooks <install [--fix-local <path> --confirm]|doctor [--repo <path>]> [--json]",
      },
      {
        name: "live-checkout",
        summary: t("cli.helpLiveCheckoutS"),
        usage: "bb orchestrator live-checkout <setup [--repo <path>] [--live-dir <path>]|approve <id>|reject <id>|list> [--json]",
      },
      {
        name: "checkout-notice",
        summary: t("cli.helpCheckoutNoticeS"),
        usage: "bb orchestrator checkout-notice --copy <path> --branch <branch> [--host <hostId>] [--json]",
      },
      {
        name: "janitor",
        summary: t("cli.helpJanitorS"),
        usage:
          "bb orchestrator janitor [run|report] [--dry-run] [--json]\n" +
          "  bb orchestrator janitor rescues [--pending | --ack <threadId> | --ack-stale] [--json]",
      },
      {
        name: "helper",
        summary: t("cli.helpHelperS"),
        usage:
          "bb orchestrator helper (--prompt <text>|--prompt-file <path>) [--title <t>] [--level <l>|--preset <id>] [--json]\n" +
          "  bb orchestrator helper cancel <id> [--json]",
      },
      {
        name: "role",
        summary: t("cli.helpRoleS"),
        usage: "bb orchestrator role set <thread> none [--json]",
      },
      {
        name: "kb",
        summary: t("cli.helpKbS"),
        usage: t("cli.kbUsage"),
      },
      {
        name: "enqueue",
        summary: t("cli.helpEnqueueS"),
        usage:
          "bb orchestrator enqueue <KEY> [--priority N] [--mode auto|manual] [--route feature|fix|docs|simple|research] [--level complex|high|medium|simple|spec|research] [--acceptance <file|text>] [--release-note <text>] [--depends-on <k1,k2>] [--privacy normal|strict] [--attach <path>]… [--force-reset-branch] [--json]",
      },
      {
        name: "dequeue",
        summary: t("cli.helpDequeueS"),
        usage: "bb orchestrator dequeue <KEY> [--reason <reason>] [--json]",
      },
      {
        name: "reroute",
        summary: t("cli.helpRerouteS"),
        usage:
          "bb orchestrator reroute <KEY> --route feature --reason <причина> [--json]",
      },
      {
        name: "defer",
        summary: t("cli.helpDeferS"),
        usage: "bb orchestrator defer <KEY> --reason <reason> [--json]",
      },
      {
        name: "reject",
        summary: t("cli.helpRejectS"),
        usage:
          "bb orchestrator reject <KEY> [--target spec|design|code] --reason <reason> [--json]",
      },
      {
        name: "recover-spec-amend",
        summary: t("cli.helpRecoverSpecAmendS"),
        usage: "bb orchestrator recover-spec-amend <KEY> [--code-tip <sha>] [--json]",
      },
      {
        name: "resume",
        summary: t("cli.helpResumeS"),
        usage:
          "bb orchestrator resume <KEY> [--target spec|design|code|release] [--reopen] [--json]",
      },
      {
        name: "approve",
        summary: t("cli.helpApproveS"),
        usage: "bb orchestrator approve <KEY> [--comment <text>] [--json]",
      },
      {
        name: "release-note",
        summary: t("cli.helpReleaseNoteS"),
        usage: 'bb orchestrator release-note <KEY> "<note>" [--json]',
      },
      {
        name: "run-queue",
        summary: t("cli.helpRunQueueS"),
        usage: "bb orchestrator run-queue [--once] [--json]",
      },
      {
        name: "shadow-report",
        summary: t("cli.helpShadowReportS"),
        usage:
          "bb orchestrator shadow-report [--project <id>] [--since <iso>] [--json]",
      },
      {
        name: "config",
        summary: t("cli.helpConfigS"),
        usage: "bb orchestrator config set <key> <value> [--json]",
      },
      {
        name: "mode",
        summary: t("cli.helpModeS"),
        usage: "bb orchestrator mode <auto|manual> [--json]",
      },
      {
        name: "set",
        summary: t("cli.helpSetS"),
        usage: "bb orchestrator set <key> <value> [--json]",
      },
      {
        name: "workgraph",
        summary: t("cli.helpWorkgraphS"),
        usage: "bb orchestrator workgraph <off|shadow|strict> [--json]",
      },
      {
        name: "worktree",
        summary: t("cli.helpWorktreeS"),
        usage:
          "bb orchestrator worktree create [--project <id>] [--target <branch>] [--json]",
      },
      {
        name: "tell",
        summary: t("cli.helpTell"),
        usage: t("cli.tellUsage"),
      },
    ],
    async run(argv, ctx: PluginCliContext) {
      const json = argv.includes("--json");
      const flag = (name: string) => {
        const i = argv.indexOf(name);
        return i >= 0 ? argv[i + 1] : undefined;
      };
      // §20.2 (r33): `--attach` is repeatable — collect every value.
      const flags = (name: string): string[] =>
        argv.flatMap((a, i) =>
          a === name && argv[i + 1] !== undefined ? [argv[i + 1]!] : [],
        );
      const positional = argv.filter(
        (a, i) => !a.startsWith("--") && argv[i - 1] !== "--level" &&
          argv[i - 1] !== "--route" && argv[i - 1] !== "--preset" &&
          argv[i - 1] !== "--instructions" &&
          argv[i - 1] !== "--coordinator" && argv[i - 1] !== "--from" &&
          argv[i - 1] !== "--into" && argv[i - 1] !== "--no-docs" &&
          argv[i - 1] !== "--no-adr" &&
          argv[i - 1] !== "--kb" && argv[i - 1] !== "--no-kb" &&
          argv[i - 1] !== "--force-drop-unmerged" &&
          argv[i - 1] !== "--prompt" && argv[i - 1] !== "--prompt-file" &&
          argv[i - 1] !== "--attach" &&
          argv[i - 1] !== "--title" &&
          argv[i - 1] !== "--message" && argv[i - 1] !== "--message-file" &&
          argv[i - 1] !== "--thread" && argv[i - 1] !== "--file" &&
          argv[i - 1] !== "--content" && argv[i - 1] !== "--query" &&
          argv[i - 1] !== "--limit" &&
          argv[i - 1] !== "--priority" && argv[i - 1] !== "--mode" &&
          argv[i - 1] !== "--acceptance" && argv[i - 1] !== "--release-note" &&
          argv[i - 1] !== "--depends-on" && argv[i - 1] !== "--reason" &&
          argv[i - 1] !== "--target" && argv[i - 1] !== "--comment" &&
          argv[i - 1] !== "--project" && argv[i - 1] !== "--since" &&
          argv[i - 1] !== "--layer" && argv[i - 1] !== "--layer-file" &&
          argv[i - 1] !== "--privacy" && argv[i - 1] !== "--code-tip" &&
          argv[i - 1] !== "--role" && argv[i - 1] !== "--dir" &&
          argv[i - 1] !== "--rev" && argv[i - 1] !== "--ack",
      );
      /** §33.0 п.3: `--privacy` without a value is invalid, never «normal». */
      const privacyFlag = (): string | undefined => {
        const i = argv.indexOf("--privacy");
        if (i < 0) return undefined;
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new OrchestratorError(
            "invalid-arguments",
            "privacy-invalid: --privacy needs a value (normal or strict)",
            "--privacy <normal|strict>",
          );
        }
        parseZeroLeakPrivacy(value);
        return value;
      };
      const cmd = positional[0];

      try {
        // §5.6 (r33.11): a productive CLI call from a coordinator thread
        // resets its idle nudge schedule (the call itself counts — the
        // outcome need not succeed).
        if (
          cmd !== undefined &&
          [
            "cancel",
            "merge",
            "release",
            "helper",
            "kb",
            "dequeue",
            "reroute",
            "recover-spec-amend",
            "defer",
            "reject",
            "resume",
            "approve",
            "release-note",
            "run-queue",
          ].includes(cmd)
        ) {
          watchdog.markCoordinatorAction(ctx.threadId);
        }
        const validateProjectConfigsSettingValue = (val: string) => {
          const baseGlobal = parsePolicy(
            currentSettings.policy ?? "",
            undefined,
            undefined,
            t,
          );
          const check = buildParsedProjectConfigs(baseGlobal, {
            rawOverride: val,
          });
          if (!check.valid && check.jsonError) {
            throw new OrchestratorError(
              "project-policy-invalid",
              `project-policy-invalid: ${check.jsonError.path}: ${check.jsonError.message}`,
              "bb orchestrator project-config validate",
            );
          }
          if (check.layerErrors.length > 0) {
            const first = check.layerErrors[0]!;
            throw new OrchestratorError(
              "project-policy-invalid",
              `project-policy-invalid: ${first.path}: ${first.message}`,
              "bb orchestrator project-config validate",
            );
          }
        };

        const resolveCliProject = async (
          explicitFlag: string | undefined,
        ): Promise<{
          projectId: string | null;
          projectSource: CliProjectSource;
          warnings: PolicyIssue[];
        }> => {
          const flagVal = explicitFlag?.trim();
          if (flagVal) {
            return { projectId: flagVal, projectSource: "flag", warnings: [] };
          }
          const cliWarnings: PolicyIssue[] = [];
          let cwdProjectId: string | null = null;
          const cwdDir = ctx.cwd ?? process.cwd();
          try {
            const repoRes = await resolveRepoProjectId(
              { cmd: cmdRunner, bbCli, localHostId, t },
              cwdDir,
              "",
              releaseConfig.config,
            );
            if (repoRes.ok) {
              cwdProjectId = repoRes.projectId;
            } else if (
              (repoRes.kind === "failure" || repoRes.kind === "ambiguous") &&
              ctx.cwd
            ) {
              cliWarnings.push({ path: "cwd", message: repoRes.reason });
            }
          } catch (e) {
            if (ctx.cwd) {
              cliWarnings.push({ path: "cwd", message: describeError(e) });
            }
          }
          const resolved = resolveEffectiveProjectId({
            kind: "cli",
            flagProjectId: null,
            cwdProjectId,
            contextProjectId: ctx.projectId ?? null,
          });
          return {
            projectId: resolved.projectId,
            projectSource: resolved.source ?? "none",
            warnings: cliWarnings,
          };
        };

        const fetchKnownProjectIds = async (): Promise<ReadonlySet<string> | undefined> => {
          try {
            const listRes = await bbCli.run(["project", "list", "--json"], {
              timeoutMs: 15_000,
            });
            if (listRes.exitCode !== 0) return undefined;
            const parsedList: unknown = JSON.parse(listRes.stdout);
            if (!Array.isArray(parsedList)) return undefined;
            return new Set(
              parsedList
                .map((p) => (p as { id?: unknown })?.id)
                .filter((id): id is string => typeof id === "string" && id.length > 0),
            );
          } catch {
            return undefined;
          }
        };

        // §32.3 (PLUG-360): Защита CLI — изменение настроек только владельцем
        if (cmd === "config") {
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (!isOwner) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          const action = positional[1];
          const key = positional[2];
          const val = positional[3];
          if (action === "set" && key) {
            if (key === "projectConfigs") {
              validateProjectConfigsSettingValue(val ?? "");
            }
            await settings.experimental_set({ [key]: val ?? null });
            return json
              ? jsonOk({ ok: true, key, value: val })
              : { exitCode: 0, stdout: `Set ${key} = ${val}\n` };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            "usage: bb orchestrator config set <key> <value>",
          );
        }

        if (cmd === "mode") {
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (!isOwner) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          const modeVal = positional[1];
          if (modeVal !== "auto" && modeVal !== "manual") {
            throw new OrchestratorError(
              "invalid-arguments",
              "флаг mode принимает только auto или manual",
            );
          }
          await settings.experimental_set({ approvalMode: modeVal });
          return json
            ? jsonOk({ ok: true, approvalMode: modeVal })
            : { exitCode: 0, stdout: `approvalMode set to ${modeVal}\n` };
        }

        if (cmd === "set") {
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (!isOwner) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          const key = positional[1];
          const val = positional[2];
          if (key) {
            if (key === "projectConfigs") {
              validateProjectConfigsSettingValue(val ?? "");
            }
            await settings.experimental_set({ [key]: val ?? null });
            return json
              ? jsonOk({ ok: true, key, value: val })
              : { exitCode: 0, stdout: `Set ${key} = ${val}\n` };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            "usage: bb orchestrator set <key> <value>",
          );
        }

        if (cmd === "project-config") {
          const sub = positional[1] ?? "show";
          const explicitProject = flag("--project")?.trim();

          if (sub === "show" || sub === "validate") {
            const { projectId, projectSource, warnings: cliWarnings } =
              await resolveCliProject(explicitProject);
            const knownProjectIds =
              sub === "validate" ? await fetchKnownProjectIds() : undefined;
            const parsed =
              sub === "validate"
                ? await loadParsedProjectConfigs(true, knownProjectIds)
                : getParsedProjectConfigs();

            if (projectId) {
              const effLoad = resolveTrustedProjectPolicy(parsed, projectId);
              const entry = parsed.projects.get(projectId);
              const inactiveFields: string[] = [];
              const acceptedChecks = readAcceptedProjectChecks();
              const untrustedChecks = Boolean(
                entry &&
                  entry.load.policy &&
                  acceptedChecks !== null &&
                  isProjectChecksUntrusted(entry, acceptedChecks, projectId),
              );
              const allWarnings = [
                ...cliWarnings,
                ...effLoad.warnings,
                ...parsed.warnings.filter(
                  (w) =>
                    w.path === `projectConfigs.${projectId}` &&
                    !effLoad.warnings.some(
                      (ew) => ew.path === w.path && ew.message === w.message,
                    ),
                ),
              ];

              if (sub === "show") {
                const payload = {
                  ok: effLoad.errors.length === 0,
                  projectId,
                  projectSource,
                  source: effLoad.source,
                  layer: entry?.rawLayer ?? null,
                  policy: effLoad.policy,
                  projectLimits: effLoad.projectLimits ?? null,
                  maxActiveTasks: effLoad.maxActiveTasks ?? null,
                  inactiveFields,
                  untrustedChecks,
                  errors: effLoad.errors,
                  warnings: allWarnings,
                };
                if (json) return jsonOk(payload);
                let out = `project: ${projectId} (source=${effLoad.source}, projectSource=${projectSource})\n`;
                out += `layer: ${JSON.stringify(entry?.rawLayer ?? {}, null, 2)}\n`;
                if (effLoad.projectLimits) {
                  out += `projectLimits: ${JSON.stringify(effLoad.projectLimits)}\n`;
                }
                if (effLoad.maxActiveTasks !== undefined) {
                  out += `maxActiveTasks: ${effLoad.maxActiveTasks}\n`;
                }
                if (untrustedChecks) {
                  out += `untrustedChecks: true (policy.checks.commands awaiting owner confirmation)\n`;
                }
                for (const e of effLoad.errors) out += `error ${e.path}: ${e.message}\n`;
                for (const w of allWarnings) out += `warning ${w.path}: ${w.message}\n`;
                return { exitCode: 0, stdout: out };
              }

              // validate --project <id>
              if (effLoad.errors.length > 0) {
                const first = effLoad.errors[0]!;
                const code =
                  effLoad.source === "project" ||
                  first.path.startsWith("projectConfigs")
                    ? "project-policy-invalid"
                    : "policy-invalid";
                if (json) {
                  return {
                    exitCode: 1,
                    stdout:
                      JSON.stringify(
                        {
                          ok: false,
                          projectId,
                          projectSource,
                          source: effLoad.source,
                          error: {
                            code,
                            message: `${first.path}: ${first.message}`,
                            hint: `bb orchestrator project-config validate --project ${projectId}`,
                          },
                          errors: effLoad.errors,
                          warnings: allWarnings,
                        },
                        null,
                        2,
                      ) + "\n",
                  };
                }
                return {
                  exitCode: 1,
                  stderr:
                    `${code}: ${first.path}: ${first.message}\n` +
                    effLoad.errors
                      .slice(1)
                      .map((x) => `  ${x.path}: ${x.message}\n`)
                      .join(""),
                };
              }
              return json
                ? jsonOk({
                    ok: true,
                    projectId,
                    projectSource,
                    source: effLoad.source,
                    inactiveFields,
                    warnings: allWarnings,
                    unavailableRoutes: effLoad.unavailableRoutes,
                  })
                : {
                    exitCode: 0,
                    stdout:
                      `project-config valid (${projectId}, source=${effLoad.source})\n` +
                      allWarnings
                        .map((w) => `warning ${w.path}: ${w.message}\n`)
                        .join(""),
                  };
            }

            // No project resolved → show/validate ALL layers.
            const acceptedChecksAll = readAcceptedProjectChecks();
            const untrustedProjects =
              acceptedChecksAll !== null
                ? listUntrustedCheckProjects(parsed, acceptedChecksAll)
                : [];
            const layersSummary = [...parsed.projects.entries()].map(
              ([pid, entry]) => ({
                projectId: pid,
                valid: entry.load.errors.length === 0 && entry.load.policy !== null,
                firstError: entry.load.errors[0] ?? null,
                inactiveFields: [] as string[],
                untrustedChecks: Boolean(
                  entry.load.policy &&
                    acceptedChecksAll !== null &&
                    isProjectChecksUntrusted(entry, acceptedChecksAll, pid),
                ),
                warningsCount: entry.load.warnings.length,
              }),
            );
            const allErrors = [
              ...(parsed.jsonError ? [parsed.jsonError] : []),
              ...parsed.layerErrors,
            ];
            const allWarnings = [...cliWarnings, ...parsed.warnings];

            if (sub === "show") {
              if (json) {
                return jsonOk({
                  ok: parsed.valid && parsed.layerErrors.length === 0,
                  projectId: null,
                  projectSource,
                  valid: parsed.valid,
                  projectConfigs: parsed.rawDict,
                  layers: layersSummary,
                  untrustedProjects,
                  errors: allErrors,
                  warnings: allWarnings,
                  raw: currentSettings.projectConfigs ?? "",
                });
              }
              let out =
                Object.keys(parsed.rawDict).length > 0
                  ? JSON.stringify(parsed.rawDict, null, 2) + "\n"
                  : "{}\n";
              for (const s of layersSummary) {
                out += `${s.projectId}: ${s.valid ? "valid" : `invalid (${s.firstError?.path}: ${s.firstError?.message})`}\n`;
              }
              if (untrustedProjects.length) {
                out += `untrustedProjects: ${untrustedProjects.join(", ")}\n`;
              }
              if (parsed.jsonError) {
                out += `error ${parsed.jsonError.path}: ${parsed.jsonError.message}\n`;
              }
              for (const w of allWarnings) out += `warning ${w.path}: ${w.message}\n`;
              return { exitCode: 0, stdout: out };
            }

            // validate all
            if (!parsed.globalLoad.policy) {
              const first = parsed.globalLoad.errors[0];
              if (json) {
                return {
                  exitCode: 1,
                  stdout:
                    JSON.stringify(
                      {
                        ok: false,
                        error: {
                          code: "policy-invalid",
                          message: first ? `${first.path}: ${first.message}` : "empty",
                        },
                        errors: parsed.globalLoad.errors,
                        warnings: allWarnings,
                      },
                      null,
                      2,
                    ) + "\n",
                };
              }
              return {
                exitCode: 1,
                stderr: `policy-invalid: ${first ? `${first.path}: ${first.message}` : "empty"}\n`,
              };
            }
            if (allErrors.length > 0) {
              const first = allErrors[0]!;
              if (json) {
                return {
                  exitCode: 1,
                  stdout:
                    JSON.stringify(
                      {
                        ok: false,
                        error: {
                          code: "project-policy-invalid",
                          message: `${first.path}: ${first.message}`,
                        },
                        layers: layersSummary,
                        errors: allErrors,
                        warnings: allWarnings,
                      },
                      null,
                      2,
                    ) + "\n",
                };
              }
              return {
                exitCode: 1,
                stderr:
                  `project-policy-invalid: ${first.path}: ${first.message}\n` +
                  allErrors
                    .slice(1)
                    .map((x) => `  ${x.path}: ${x.message}\n`)
                    .join(""),
              };
            }
            return json
              ? jsonOk({
                  ok: true,
                  layers: layersSummary,
                  warnings: allWarnings,
                })
              : {
                  exitCode: 0,
                  stdout:
                    `project-config valid (${layersSummary.length} layers)\n` +
                    allWarnings
                      .map((w) => `warning ${w.path}: ${w.message}\n`)
                      .join(""),
                };
          }

          if (sub === "set" || sub === "unset" || sub === "reset") {
            const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
            if (!isOwner) {
              throw new OrchestratorError("permission-denied", "owner-only");
            }
            const hasAll = argv.includes("--all");
            if (sub === "reset") {
              if ((explicitProject && hasAll) || (!explicitProject && !hasAll)) {
                throw new OrchestratorError(
                  "invalid-arguments",
                  "usage: bb orchestrator project-config reset (--project <id> | --all) [--json]",
                );
              }
            } else if (!explicitProject) {
              throw new OrchestratorError(
                "invalid-arguments",
                `--project <id> is required for project-config ${sub}`,
              );
            }

            return await enqueue(async () => {
              if (sub === "reset" && hasAll) {
                await settings.experimental_set({ projectConfigs: "" });
                return json
                  ? jsonOk({ ok: true, reset: "all", projectConfigs: {} })
                  : { exitCode: 0, stdout: "projectConfigs cleared\n" };
              }

              const targetPid = explicitProject!;
              const rawCurrent = (currentSettings.projectConfigs ?? "").trim();
              let dict: Record<string, unknown> = {};
              if (rawCurrent) {
                let parsedRaw: unknown;
                try {
                  parsedRaw = JSON.parse(rawCurrent);
                } catch (e) {
                  throw new OrchestratorError(
                    "project-policy-invalid",
                    `project-policy-invalid: projectConfigs: ${describeError(e)}`,
                    "run `bb orchestrator project-config reset --all` to clear broken JSON",
                  );
                }
                if (
                  typeof parsedRaw !== "object" ||
                  parsedRaw === null ||
                  Array.isArray(parsedRaw)
                ) {
                  throw new OrchestratorError(
                    "project-policy-invalid",
                    "project-policy-invalid: projectConfigs: must be a JSON object",
                    "run `bb orchestrator project-config reset --all` to clear broken JSON",
                  );
                }
                dict = { ...(parsedRaw as Record<string, unknown>) };
              }

              if (sub === "reset") {
                delete dict[targetPid];
                const nextText = Object.keys(dict).length
                  ? JSON.stringify(dict, null, 2)
                  : "";
                await settings.experimental_set({ projectConfigs: nextText });
                return json
                  ? jsonOk({ ok: true, projectId: targetPid, removed: true })
                  : { exitCode: 0, stdout: `removed projectConfigs.${targetPid}\n` };
              }

              if (sub === "unset") {
                const pathStr = positional[2];
                if (!pathStr) {
                  throw new OrchestratorError(
                    "invalid-arguments",
                    "usage: bb orchestrator project-config unset --project <id> <path> [--json]",
                  );
                }
                const existingLayer = dict[targetPid];
                if (
                  typeof existingLayer === "object" &&
                  existingLayer !== null &&
                  !Array.isArray(existingLayer)
                ) {
                  const nextLayer = unsetLayerPath(
                    existingLayer as Record<string, unknown>,
                    pathStr,
                  );
                  if (nextLayer === null) {
                    delete dict[targetPid];
                  } else {
                    dict[targetPid] = nextLayer;
                  }
                }
              } else {
                // sub === "set"
                const layerFlag = flag("--layer");
                const layerFileFlag = flag("--layer-file");
                if (layerFlag !== undefined && layerFileFlag !== undefined) {
                  throw new OrchestratorError(
                    "invalid-arguments",
                    "--layer and --layer-file cannot be combined",
                  );
                }
                if (layerFlag !== undefined || layerFileFlag !== undefined) {
                  let layerText = layerFlag ?? "";
                  if (layerFileFlag !== undefined) {
                    layerText =
                      layerFileFlag === "-"
                        ? readFileSync(0, "utf8")
                        : readFileSync(layerFileFlag, "utf8");
                  }
                  let parsedLayer: unknown;
                  try {
                    parsedLayer = JSON.parse(layerText);
                  } catch (e) {
                    throw new OrchestratorError(
                      "invalid-arguments",
                      `invalid layer JSON: ${describeError(e)}`,
                    );
                  }
                  dict[targetPid] = parsedLayer;
                } else {
                  const pathStr = positional[2];
                  const valStr = positional[3];
                  if (!pathStr || valStr === undefined) {
                    throw new OrchestratorError(
                      "invalid-arguments",
                      "usage: bb orchestrator project-config set --project <id> <path> <json-value> [--json]",
                    );
                  }
                  let parsedVal: unknown;
                  try {
                    parsedVal = JSON.parse(valStr);
                  } catch (e) {
                    throw new OrchestratorError(
                      "invalid-arguments",
                      `invalid JSON value for ${pathStr}: ${describeError(e)}`,
                    );
                  }
                  const existingLayer =
                    typeof dict[targetPid] === "object" &&
                    dict[targetPid] !== null &&
                    !Array.isArray(dict[targetPid])
                      ? (dict[targetPid] as Record<string, unknown>)
                      : {};
                  dict[targetPid] = setLayerPath(existingLayer, pathStr, parsedVal);
                }
              }

              const nextText = Object.keys(dict).length
                ? JSON.stringify(dict, null, 2)
                : "";
              const baseGlobal = parsePolicy(
                currentSettings.policy ?? "",
                undefined,
                undefined,
                t,
              );
              const validated = buildParsedProjectConfigs(baseGlobal, {
                rawOverride: nextText,
              });
              const targetEntry = validated.projects.get(targetPid);
              if (targetEntry && targetEntry.load.errors.length > 0) {
                const errList = targetEntry.load.errors;
                const detail = errList
                  .map((e) => `${e.path}: ${e.message}`)
                  .join("; ");
                throw new OrchestratorError(
                  "project-policy-invalid",
                  `project-policy-invalid: ${detail}`,
                  `bb orchestrator project-config validate --project ${targetPid}`,
                  { errors: errList },
                );
              }
              const otherErrorsAsWarnings: PolicyIssue[] = validated.layerErrors
                .filter((e) => !e.path.startsWith(`projectConfigs.${targetPid}.`) && e.path !== `projectConfigs.${targetPid}`);
              const outWarnings: PolicyIssue[] = [
                ...(targetEntry?.load.warnings ?? []),
                ...otherErrorsAsWarnings,
              ];

              await settings.experimental_set({ projectConfigs: nextText });
              return json
                ? jsonOk({
                    ok: true,
                    projectId: targetPid,
                    layer: dict[targetPid] ?? null,
                    warnings: outWarnings,
                    inactiveFields: targetEntry?.inactiveFields ?? [],
                  })
                : {
                    exitCode: 0,
                    stdout:
                      `updated projectConfigs.${targetPid}\n` +
                      outWarnings
                        .map((w) => `warning ${w.path}: ${w.message}\n`)
                        .join(""),
                  };
            });
          }

          throw new OrchestratorError(
            "invalid-arguments",
            `unknown project-config subcommand: ${sub} (expected show|validate|set|unset|reset)`,
          );
        }

        if (cmd === "workgraph") {
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (!isOwner) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          const modeVal = positional[1];
          if (modeVal !== "off" && modeVal !== "shadow" && modeVal !== "strict") {
            throw new OrchestratorError(
              "invalid-arguments",
              "workgraph принимает off, shadow или strict",
            );
          }
          await settings.experimental_set({ workGraph: modeVal });
          return json
            ? jsonOk({ ok: true, workGraph: modeVal })
            : { exitCode: 0, stdout: `workGraph set to ${modeVal}\n` };
        }

        if (cmd === "worktree") {
          // §35.9 п.2 (PLUG-495, ADR-0066): strict pre-git / pre-spawn gate order:
          // 1) subcommand → 2) coordinatorWorktrees === "on" → 3) owner-only →
          // 4) --target / --project validation → 5) project-repo-mismatch check.
          const sub = positional[1];
          if (sub !== "create") {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeUsage"),
            );
          }
          if (currentSettings.coordinatorWorktrees !== "on") {
            throw new OrchestratorError(
              "coordinator-worktrees-disabled",
              t("cli.worktreeDisabled"),
              t("cli.worktreeDisabledHint"),
            );
          }
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (!isOwner) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          const targetFlagPresent = argv.includes("--target");
          const targetFlag = flag("--target");
          if (
            targetFlagPresent &&
            (!targetFlag || !targetFlag.trim() || targetFlag.startsWith("-"))
          ) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeTargetInvalid", { target: targetFlag ?? "" }),
            );
          }
          const projectFlagPresent = argv.includes("--project");
          const projectFlag = flag("--project");
          if (
            projectFlagPresent &&
            (!projectFlag || !projectFlag.trim() || projectFlag.startsWith("-"))
          ) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeProjectInvalid", { project: projectFlag ?? "" }),
            );
          }

          // §35.9 п.3: resolve host, project list (fail-closed), and canonical
          // git root of callCwd strictly before git fetch / threads.spawn.
          const hostId = String((await localHostId()) ?? "");
          if (!hostId) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeNoHost"),
            );
          }
          const callCwd = ctx.cwd ?? process.cwd();
          let projects: BbProjectListItem[];
          try {
            const listed = await bb.sdk.projects.list();
            if (!Array.isArray(listed)) {
              throw new Error("projects.list returned a non-array");
            }
            projects = listed as BbProjectListItem[];
          } catch (e) {
            throw new OrchestratorError(
              "no-repo",
              `no-repo: projects.list failed (${describeError(e)})`,
            );
          }
          const cwdProbe = await resolveGitWorktreeRoot(cmdRunner, callCwd);

          let projectId: string;
          if (projectFlag) {
            projectId = projectFlag;
          } else if (cwdProbe.failed) {
            throw new OrchestratorError(
              "project-repo-mismatch",
              t("cli.worktreeRepoMismatch", {
                projectId: "",
                repoRoot: callCwd,
                projectRepoRoot: "",
              }),
              t("cli.worktreeRepoMismatchHint"),
              {
                projectId: "",
                repoRoot: callCwd,
                projectRepoRoot: "",
              },
            );
          } else if (cwdProbe.notRepo || !cwdProbe.repoRoot) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeNoProject"),
            );
          } else {
            const matchedIds: string[] = [];
            for (const p of projects) {
              if (!p?.id) continue;
              const rawPath = projectRepoPath(projects, p.id, hostId, hostId);
              if (!rawPath) continue;
              const canonical = await realpathFs(rawPath).catch(() => null);
              if (canonical && canonical === cwdProbe.repoRoot) {
                matchedIds.push(p.id);
              }
            }
            if (matchedIds.length === 0) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.worktreeNoProject"),
              );
            }
            if (matchedIds.length > 1) {
              const joined = matchedIds.join(",");
              throw new OrchestratorError(
                "project-repo-mismatch",
                t("cli.worktreeRepoMismatch", {
                  projectId: joined,
                  repoRoot: cwdProbe.repoRoot,
                  projectRepoRoot: cwdProbe.repoRoot,
                }),
                t("cli.worktreeRepoMismatchHint"),
                {
                  projectId: joined,
                  repoRoot: cwdProbe.repoRoot,
                  projectRepoRoot: cwdProbe.repoRoot,
                },
              );
            }
            projectId = matchedIds[0]!;
          }

          // Verify local repo path of the target project and compare against cwd.
          const rawProjectRepo = projectRepoPath(
            projects,
            projectId,
            hostId,
            hostId,
          );
          if (!rawProjectRepo) {
            throw new OrchestratorError(
              "no-repo",
              `no-repo: локальный репозиторий проекта ${projectId} не найден для создания worktree`,
            );
          }
          let projectRepoRoot: string;
          try {
            projectRepoRoot = await realpathFs(rawProjectRepo);
          } catch (e) {
            throw new OrchestratorError(
              "no-repo",
              `no-repo: не удалось канонизировать путь проекта ${projectId} (${describeError(e)})`,
            );
          }
          if (
            cwdProbe.failed ||
            (cwdProbe.repoRoot && cwdProbe.repoRoot !== projectRepoRoot)
          ) {
            const repoRootDetail = cwdProbe.repoRoot ?? callCwd;
            throw new OrchestratorError(
              "project-repo-mismatch",
              t("cli.worktreeRepoMismatch", {
                projectId,
                repoRoot: repoRootDetail,
                projectRepoRoot,
              }),
              t("cli.worktreeRepoMismatchHint"),
              {
                projectId,
                repoRoot: repoRootDetail,
                projectRepoRoot,
              },
            );
          }
          const projProbe = await resolveGitWorktreeRoot(
            cmdRunner,
            projectRepoRoot,
          );
          if (
            projProbe.failed ||
            projProbe.notRepo ||
            projProbe.repoRoot !== projectRepoRoot
          ) {
            throw new OrchestratorError(
              "no-repo",
              `no-repo: локальный путь проекта ${projectId} (${projectRepoRoot}) не является корнем git-репозитория`,
            );
          }
          const repoRoot = projectRepoRoot;

          // §13.5 п.1 (PLUG-406): the new coordinator copy is based on
          // the project's published target — `--target` overrides, else
          // the release-config target, else `main`.
          const releaseCfg = releaseConfig.config;
          const target =
            targetFlag ??
            (releaseCfg
              ? resolveProject(releaseCfg, projectId)?.target?.branch
              : undefined) ??
            "main";
          if (!target || target.startsWith("-")) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeTargetInvalid", { target: target ?? "" }),
            );
          }

          const checkRefRes = await cmdRunner.run("git", [
            "-C",
            repoRoot,
            "check-ref-format",
            "--branch",
            target,
          ]);
          if (checkRefRes.exitCode !== 0) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.worktreeTargetInvalid", { target }),
            );
          }
          const fetchRes = await cmdRunner.run("git", [
            "-C",
            repoRoot,
            "fetch",
            "origin",
            "--",
            target,
          ]);
          if (fetchRes.exitCode !== 0) {
            throw new OrchestratorError(
              "git-failed",
              `git fetch origin ${target} failed (exit ${fetchRes.exitCode}): ` +
                `${fetchRes.stderr.trim() || fetchRes.stdout.trim() || "no output"}`,
            );
          }
          const revRes = await cmdRunner.run("git", [
            "-C",
            repoRoot,
            "rev-parse",
            "--verify",
            `origin/${target}`,
          ]);
          const baseSha = revRes.stdout.trim();
          if (revRes.exitCode !== 0 || !baseSha) {
            throw new OrchestratorError(
              "git-failed",
              `git rev-parse origin/${target} failed (exit ${revRes.exitCode})`,
            );
          }
          const res = await createCoordinatorWorktree({
            projectId,
            baseSha,
            spawn: async (args) =>
              (await bb.sdk.threads.spawn(args)) as {
                id?: string | null;
                environmentId?: string | null;
              },
            getThread: async (threadId) => {
              try {
                const thr = (await bb.sdk.threads.get({
                  threadId,
                })) as CoordinatorThreadSnapshot | null;
                return thr ?? null;
              } catch (e) {
                if (isThreadGoneError(e)) {
                  return null;
                }
                throw e;
              }
            },
            stopThread: async (threadId) => bb.sdk.threads.stop({ threadId }),
            archiveThread: async (threadId) =>
              bb.sdk.threads.archive({ threadId }),
            showEnvironment: async (envId) => {
              const showRes = await bbCli.run([
                "environment",
                "show",
                envId,
                "--json",
              ]);
              const verdict = environmentShowVerdict(showRes);
              if (verdict === "ok") {
                return JSON.parse(showRes.stdout) as CoordinatorEnvDto;
              }
              if (verdict === "gone") return null;
              throw new OrchestratorError(
                "bb-cli-failed",
                `bb environment show ${envId} failed (exit ${showRes.exitCode}): ` +
                  `${showRes.stderr.trim() || showRes.stdout.trim() || "no output"}`,
              );
            },
            register: async (bind, opts) =>
              coordWorktrees.register(bind, opts ?? {}),
            cmd: cmdRunner,
            hostId,
            prompt: instructionsText(projectId),
            targetBranch: target,
            log: bb.log,
            t,
          });
          // §13.5 (PLUG-406, r2): the spawned coordinator copy must run as
          // the orchestrator — a freshly spawned BB thread defaults to the
          // executor role, and only the orchestrator qualifies for the
          // worktree binding.
          // custom-roles §9 п.7 (PLUG-539): the owner's root coordinator copy
          // keeps the historical default source "delegate"; §9 does not read
          // `thread_roles.source`, so these rows remain valid coordinators.
          store.setRoleManual(res.threadId, "orchestrator", "worktree-create");
          if (json) {
            return jsonOk({
              ok: true,
              threadId: res.threadId,
              envId: res.envId,
              branch: res.branch,
              baseSha: res.baseSha,
              worktreePath: res.worktreePath,
            });
          }
          return {
            exitCode: 0,
            stdout:
              t("cli.worktreeCreateOut", {
                threadId: res.threadId,
                branch: res.branch,
                envId: res.envId,
                path: res.worktreePath,
              }) + "\n",
          };
        }

        if (cmd === "kb") {
          const sub = positional[1];
          if (!sub) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.kbUsage"),
            );
          }

          if (sub === "list") {
            const files = await kbService.list();
            return json
              ? jsonOk({ ok: true, files })
              : {
                  exitCode: 0,
                  stdout: files.length > 0 ? files.join("\n") + "\n" : "",
                };
          }

          if (sub === "search") {
            const query = positional[2] ?? flag("--query");
            if (!query) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbQueryRequired"),
              );
            }
            const limitStr = flag("--limit");
            let limit: number | undefined;
            if (limitStr !== undefined) {
              const parsed = Number(limitStr);
              if (!Number.isInteger(parsed) || parsed <= 0) {
                throw new OrchestratorError(
                  "invalid-arguments",
                  t("cli.kbLimitInvalid", { limit: limitStr }),
                );
              }
              limit = parsed;
            }
            const results = await kbService.search(query, limit);
            return json
              ? jsonOk({ ok: true, query, results })
              : {
                  exitCode: 0,
                  stdout:
                    results.length > 0
                      ? results
                          .map((r) => `${r.file}:${r.line}: ${r.text}`)
                          .join("\n") + "\n"
                      : "",
                };
          }

          if (sub === "read") {
            const subPath = positional[2];
            if (!subPath) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbPathRequired", { action: "read" }),
              );
            }
            const content = await kbService.read(subPath);
            return json
              ? jsonOk({ ok: true, path: subPath, content })
              : { exitCode: 0, stdout: content };
          }

          if (sub === "write" || sub === "append") {
            const subPath = positional[2];
            if (!subPath) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.kbPathRequired", { action: sub }),
              );
            }
            let content = flag("--content");
            const fileArg = flag("--file");
            if (content === undefined && fileArg !== undefined) {
              try {
                content = readFileSync(fileArg, "utf8");
              } catch (e) {
                throw new OrchestratorError(
                  "invalid-arguments",
                  t("cli.kbFileUnreadable", {
                    file: fileArg,
                    error: describeError(e),
                  }),
                );
              }
            }
            if (content === undefined) {
              content = "";
            }
            const message = flag("--message");
            const taskKey = resolveTaskKey(ctx.threadId);
            const res =
              sub === "write"
                ? await kbService.write({
                    path: subPath,
                    content,
                    message,
                    taskKey,
                    actor: ctx.threadId,
                  })
                : await kbService.append({
                    path: subPath,
                    content,
                    message,
                    taskKey,
                    actor: ctx.threadId,
                  });
            const shaPart = res.committed
              ? ` (${res.sha.slice(0, 7)})`
              : t("cli.kbUnchanged");
            return json
              ? jsonOk(res)
              : {
                  exitCode: 0,
                  stdout: t("cli.kbMutation", {
                    action: sub,
                    file: res.file,
                    detail: shaPart,
                  }),
                };
          }

          if (sub === "sync") {
            const res = await kbService.sync();
            if (json) return jsonOk(res);
            return {
              exitCode: res.synced ? 0 : 1,
              stdout: res.synced
                ? t("cli.kbSyncOk")
                : t("cli.kbSyncNotSynced", {
                    message: res.message ?? t("cli.kbNoRemotes"),
                  }),
            };
          }

          if (sub === "status") {
            const res = await kbService.status();
            if (json) return jsonOk(res);
            const state = res.clean
              ? t("cli.kbStatusClean")
              : t("cli.kbStatusDirty");
            const counts =
              res.ahead || res.behind
                ? t("cli.kbStatusCounts", {
                    ahead: res.ahead,
                    behind: res.behind,
                  })
                : "";
            let stdout = t("cli.kbStatus", { state, counts });
            if (res.dirtyFiles.length > 0) {
              stdout += res.dirtyFiles.map((f) => `  ${f}`).join("\n") + "\n";
            }
            return {
              exitCode: 0,
              stdout,
            };
          }

          throw new OrchestratorError(
            "invalid-arguments",
            t("cli.kbUsage"),
          );
        }

        if (cmd === "helper") {
          if (positional[1] === "cancel") {
            const ref = positional[2];
            if (!ref) {
              throw new OrchestratorError(
                "invalid-arguments",
                t("cli.helperCancelUsage"),
              );
            }
            const res = await helperCancel(ref, ctx.threadId);
            return json
              ? jsonOk(res)
              : {
                  exitCode: 0,
                  stdout:
                    t("cli.helperCancelled", { id: res.helperId }) + "\n",
                };
          }
          const promptFile = flag("--prompt-file");
          let prompt = flag("--prompt");
          if (prompt === undefined && promptFile !== undefined) {
            try {
              prompt = readFileSync(promptFile, "utf8");
            } catch (e) {
              throw new OrchestratorError(
                "invalid-arguments",
                `cannot read --prompt-file ${promptFile}: ${describeError(e)}`,
              );
            }
          }
          if (prompt === undefined || !prompt.trim()) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.helperUsage"),
            );
          }
          const res = await helper({
            prompt,
            title: flag("--title"),
            level: flag("--level"),
            preset: flag("--preset"),
            threadId: ctx.threadId,
            via: "cli",
          });
          return json
            ? jsonOk(res)
            : { exitCode: 0, stdout: res.message + "\n" };
        }

        if (cmd === "role") {
          const result = await runRoleCli(argv.slice(1), {
            cwd: ctx.cwd,
            threadId: ctx.threadId,
            json,
          }, {
            store,
            t,
            runRoleSet: roleSet,
            envThreadId: process.env.BB_THREAD_ID,
            getThread: (threadId) => bb.sdk.threads.get({ threadId }),
            updatePluginMetadata: async (input) =>
              bb.sdk.threads.updatePluginMetadata(input as never),
            afterRoleWrite,
            loadPolicy: () => policyLoad.policy,
            policyForProject: (pid) => {
              try {
                return strictPolicyForProject(pid) ?? policyLoad.policy;
              } catch {
                return null;
              }
            },
            knownProjectIds: () => [...getParsedProjectConfigs().projects.keys()],
            defaultRoles: () => ({
              global: globalDefaultRole(),
              projects: Object.fromEntries(
                [...getParsedProjectConfigs().projects.keys()].map((pid) => [
                  pid,
                  projectBehavior(pid).defaultRole,
                ]),
              ),
            }),
            log: bb.log,
          });
          return json
            ? jsonOk(result.data)
            : { exitCode: 0, stdout: `${result.text ?? ""}\n` };
        }

        if (cmd === "tell") {
          const targetRoleRaw = positional[1];
          if (
            positional.length !== 2 ||
            (targetRoleRaw !== "orchestrator" && targetRoleRaw !== "architect")
          ) {
            throw new OrchestratorError("invalid-args", t("cli.tellUsage"));
          }
          const hasMessageFlag = argv.includes("--message");
          const hasMessageFileFlag = argv.includes("--message-file");
          if (hasMessageFlag === hasMessageFileFlag) {
            throw new OrchestratorError("invalid-args", t("cli.tellUsage"));
          }
          const hasThreadFlag = argv.includes("--thread");
          const targetThreadId = flag("--thread");
          if (
            hasThreadFlag &&
            (!targetThreadId || targetThreadId.startsWith("--"))
          ) {
            throw new OrchestratorError("invalid-args", t("cli.tellUsage"));
          }
          let messageText = "";
          if (hasMessageFlag) {
            const msgVal = flag("--message");
            if (
              msgVal === undefined ||
              (msgVal.startsWith("--") && msgVal !== "--")
            ) {
              throw new OrchestratorError("invalid-args", t("cli.tellUsage"));
            }
            messageText = msgVal;
          } else {
            const msgFileVal = flag("--message-file");
            if (msgFileVal === undefined || msgFileVal.startsWith("--")) {
              throw new OrchestratorError("invalid-args", t("cli.tellUsage"));
            }
            if (msgFileVal === "-") {
              const rawStdin = (
                ctx as PluginCliContext & {
                  stdin?: string | AsyncIterable<Uint8Array | string>;
                }
              ).stdin;
              if (typeof rawStdin === "string") {
                messageText = rawStdin;
              } else if (
                rawStdin &&
                typeof rawStdin[Symbol.asyncIterator] === "function"
              ) {
                const chunks: Buffer[] = [];
                for await (const chunk of rawStdin) {
                  chunks.push(
                    typeof chunk === "string"
                      ? Buffer.from(chunk, "utf8")
                      : Buffer.from(chunk),
                  );
                }
                messageText = Buffer.concat(chunks).toString("utf8");
              } else {
                messageText = "";
              }
            } else {
              try {
                messageText = await readFileFs(msgFileVal, "utf8");
              } catch (e) {
                throw new OrchestratorError(
                  "invalid-args",
                  `cannot read --message-file ${msgFileVal}: ${describeError(e)}`,
                );
              }
            }
          }
          const callerThreadId = ctx.threadId || process.env.BB_THREAD_ID;
          const res = await tellPeer({
            callerThreadId,
            targetRole: targetRoleRaw,
            message: messageText,
            targetThreadId,
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout:
                  t(res.created ? "tell.createdAndSent" : "tell.sent", {
                    targetRole: res.targetRole,
                    targetThreadId: res.targetThreadId,
                    status: res.status,
                  }) + "\n",
              };
        }

        if (cmd === "delegate") {
          const taskKey = positional[1];
          const level = flag("--level");
          const roleArg = flag("--role");
          if (!taskKey || (!level && !roleArg)) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.delegateUsage"),
            );
          }
          let confirmedProject: ConfirmedTaskProject | undefined;
          if (!roleArg) {
            confirmedProject = await confirmTaskProjectOrThrow(bbCli, taskKey, {
              store,
              caller: "delegate",
              log: bb.log,
              now,
              sleep,
              t,
            });
            watchdog.markCoordinatorAction(ctx.threadId);
            const settled = await settleTaskProject(taskProjectDeps(), {
              taskKey: confirmedProject.taskKey,
              caller: "delegate",
              outcome: confirmedProject,
            });
            await assertGraphAllowsDirectAction(store, confirmedProject.taskKey, getWorkGraphMode, {
              command: "delegate",
              level,
              route: flag("--route"),
              actor: "shadow:coordinator",
              policyForProject,
              log: bb.log,
              resolvedProjectId: settled.projectId,
            });
          }
          const attach = flags("--attach");
          const privacy = privacyFlag();
          const { result: res, confirmedProject: finalConfirmed } = await delegateCore({
            taskKey,
            level,
            role: roleArg,
            route: flag("--route"),
            preset: flag("--preset"),
            instructions: flag("--instructions"),
            from: flag("--from"),
            fresh: argv.includes("--fresh"),
            noCode: argv.includes("--no-code") ? true : undefined,
            ...(attach.length ? { attach } : {}),
            kind: flag("--kind"),
            baseSha: flag("--base-sha"),
            headSha: flag("--head-sha"),
            ...(privacy !== undefined ? { privacy } : {}),
            confirmedProject,
            projectSettled: confirmedProject !== undefined,
            threadId: ctx.threadId,
          });
          // §32.5.1–§32.5.2 (PLUG-398) + §49.2 п.6: приём/следование зеркала после раздачи
          await observeShadowDelegate({
            taskKey: res.taskKey,
            level: res.level,
            kind: flag("--kind"),
            noCode: argv.includes("--no-code") ? true : undefined,
            delegationId: res.delegationId,
            coordinatorThreadId: ctx.threadId,
            confirmedProject: finalConfirmed,
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout:
                  t("cli.delegated", {
                    taskKey: res.taskKey,
                    level: res.level,
                    route: res.route,
                    thread: res.threadId ?? "—",
                    id: res.delegationId,
                  }) +
                  (res.rolePack
                    ? "\n" + t("del.rolePackLine", {
                        id: res.rolePack.packId,
                        rev: res.rolePack.rev,
                        extends: store.rolePackRevision(res.rolePack.rev)?.extends ?? "pack",
                      })
                    : "") +
                  (res.note
                    ? "\n" + t("cli.note", { note: res.note })
                    : "") +
                  // §22.2: the skipped published-base check names why.
                  (res.baseUnchecked ? "\n" + res.baseUnchecked : "") +
                  (res.setupErrors.length
                    ? "\n" +
                      t("cli.setupErrors", {
                        list: res.setupErrors
                          .map((s) => `${s.step}: ${s.message}`)
                          .join("; "),
                      })
                    : "") +
                  "\n",
              };
        }

        if (cmd === "status") {
          const keyArg = positional[1];
          if (keyArg && !keyArg.startsWith("-")) {
            const res = await taskStatusReport(keyArg);
            if (json) return jsonOk({ ok: true, ...res });
            let out = "";
            if (res.task) {
              out +=
                `task ${res.task.task_key}: route=${res.task.route} node=${res.task.node} ` +
                `status=${res.task.status} spec_review_rounds=${res.task.spec_review_rounds} ` +
                `code_review_rounds=${res.task.code_review_rounds}\n`;
              out += `level=${res.task.level} confirmation_mode=${res.task.confirmation_mode}\n`;
            }
            if (res.activeDelegation) {
              out += `active delegation: #${res.activeDelegation.id} ${res.activeDelegation.level} ${res.activeDelegation.status}\n`;
            }
            for (const d of res.delegations) out += renderDelegation(d) + "\n";
            out += renderWaits(res.delegations);
            for (const release of res.releases) {
              out += `release#${release.id} ${release.task_key} status=${release.status}` +
                (release.stage ? ` stage=${release.stage}` : "") + "\n";
            }
            for (const c of res.cleanups) {
              out += releaseCleanupLine(c, t, now()) + "\n";
            }
            return { exitCode: 0, stdout: out };
          }
          const all = argv.includes("--all");
          const coordinator = flag("--coordinator");
          const filter =
            coordinator !== undefined
              ? { coordinatorThreadId: coordinator }
              : all
                ? {}
                : ctx.threadId
                  ? { coordinatorThreadId: ctx.threadId }
                  : {};
          const res = statusReport(
            filter,
            !ctx.threadId && !process.env.BB_THREAD_ID ? "owner" : "agent",
          );
          if (json) return jsonOk({ ok: true, ...res });
          let out = `active: ${res.active}` +
            (res.limits?.maxActive !== undefined
              ? `/${res.limits.maxActive}`
              : "") +
            `  counts: ${JSON.stringify(res.counts)}\n` +
            (res.execSettingsChanges.length
              ? t("status.execChanged", {
                  names: res.execSettingsChanges
                    .map((c) => c.key)
                    .join(", "),
                }) + "\n"
              : "") +
            (res.settingConfirmationsPending.length
              ? t("status.settingsPending", {
                  n: res.settingConfirmationsPending.length,
                  names: res.settingConfirmationsPending.map((row) => row.setting).join(", "),
                }) + "\n"
              : "") +
            (res.commitIdentityMissing
              ? t("status.noIdentity") + "\n"
              : "") +
            (res.selfReloadWaiting ? res.selfReloadWaiting + "\n" : "") +
            res.cleanups
              .map((c) => releaseCleanupLine(c, t, now()) + "\n")
              .join("");
          for (const warning of res.releaseWarnings) {
            out += `${warning.path}: ${warning.message}\n`;
          }
          // §47.6 п.3 (PLUG-558) / §60.7 п.2: what waits, whose and how
          // much; the second line depends on who reads.
          if (res.orphanWork.length) {
            out += t("status.orphanHeader") + "\n";
            for (const entry of res.orphanWork) out += `  ${entry.line}\n    ${entry.note}\n`;
          }
          for (const release of res.releases) {
            out +=
              `release#${release.id} ${release.task_key} status=${release.status}` +
              (release.stage ? ` stage=${release.stage}` : "") + "\n";
            if (release.last_output_line) {
              out += `  last_output_line: ${release.last_output_line}\n`;
            }
            if (release.error) out += `  error: ${release.error}\n`;
          }
          for (const d of res.delegations) out += renderDelegation(d) + "\n";
          out += renderWaits(res.delegations);
          if (!res.delegations.length)
            out += t("status.noDelegations") + "\n";
          // §19.6: the helpers block — id, caller, preset, status, age.
          // §36.2а п.7: the block (with its «warming: …» line) shows when
          // keepAlive is on or still has thread rows.
          if (res.keepAlive && (res.keepAlive.enabled || res.keepAlive.threads.length)) {
            out += t("keepalive.status.header") + "\n";
            out += formatWarmRolesLine(res.keepAlive, t) + "\n";
            for (const kt of res.keepAlive.threads) {
              out += t("keepalive.status.threadLine", { thread: kt.threadId, role: kt.role, status: kt.statusText }) + "\n";
            }
          }
          if (res.helpers.length) {
            out += t("status.helpersHeader") + "\n";
            const nowMs = Date.now();
            for (const h of res.helpers) {
              out +=
                `  helper#${h.id} caller=${h.caller_thread_id} ` +
                `preset=${h.preset} status=${h.status} ` +
                `age=${Math.round((nowMs - h.created_at) / 1000)}s` +
                (h.thread_id ? ` thread=${h.thread_id}` : "") +
                "\n";
            }
          }
          return { exitCode: 0, stdout: out };
        }

        if (cmd === "show") {
          const ref = positional[1];
          const row = ref && findDelegation(ref);
          if (!row) {
            throw new OrchestratorError(
              "not-found",
              t("cli.noDelegation", { ref: ref ?? "" }),
              t("cli.noDelegationHint"),
            );
          }
          const shown = delegationStatus(row);
          return json
            ? jsonOk({ ok: true, delegation: shown })
            : {
                exitCode: 0,
                stdout: renderDelegation(shown) + "\n" + renderWaits([shown]),
              };
        }

        if (cmd === "wait") {
          const value = flag("--reason");
          const res = updateTaskWait({
            // An unquoted reason would lose its tail silently.
            taskKey: positional.length === 2 ? positional[1] : undefined,
            reason: argv.includes("--reason")
              ? value === undefined || value.startsWith("--") ? "" : value
              : undefined,
            clear: argv.includes("--clear"),
            callerThreadId: ctx.threadId,
          });
          // §53.4 п.6: only a successful call is a productive action.
          watchdog.markCoordinatorAction(ctx.threadId);
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout:
                  (res.wait
                    ? t("cli.waitSet", { task: res.task_key, reason: res.wait.reason })
                    : t("cli.waitCleared", { task: res.task_key })) + "\n",
              };
        }

        if (cmd === "takeover") {
          const args = argv.slice(argv.indexOf("takeover") + 1);
          const [oldRef, ...rest] = args.filter((a) => !a.startsWith("--"));
          const known = new Set(["--stop-old", "--dry-run", "--json"]);
          if (!oldRef || rest.length || args.some((a) => a.startsWith("--") && !known.has(a))) {
            throw new OrchestratorError("invalid-arguments", t("takeover.usage"));
          }
          const callerThreadId = ctx.threadId || process.env.BB_THREAD_ID;
          const res = await coordinatorRebinder.runTakeover({
            oldThreadId: oldRef.replace(/^@thread:/, ""),
            callerThreadId,
            stopOld: args.includes("--stop-old"),
            dryRun: args.includes("--dry-run"),
          });
          if (!res.dryRun && res.outcome === "taken") {
            watchdog.markCoordinatorAction(callerThreadId);
          }
          return json
            ? jsonOk({ ok: true, ...res })
            : { exitCode: 0, stdout: renderTakeover(res, t) + "\n" };
        }

        if (cmd === "cancel") {
          const ref = positional[1];
          if (!ref) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.cancelUsage"),
            );
          }
          const res = await cancelDelegation(ref, ctx.threadId);
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout:
                  ("queueCancelled" in res && res.queueCancelled
                    ? t("cli.cancelledQueued", { id: res.delegationId })
                    : t("cli.cancelled", { id: res.delegationId })) +
                  (res.warning ? ` (${res.warning})` : "") +
                  "\n",
              };
        }

        if (cmd === "merge") {
          const hasMarkMerged = argv.includes("--mark-merged");
          let markMergedVal: boolean | string | undefined = undefined;
          let ref: string | undefined = undefined;

          if (hasMarkMerged) {
            const markIdx = argv.indexOf("--mark-merged");
            const nextArg = argv[markIdx + 1];
            const nonFlagArgs = positional.slice(1);
            if (nextArg !== undefined && !nextArg.startsWith("--")) {
              if (nonFlagArgs.length >= 2) {
                markMergedVal = nextArg;
                ref = nonFlagArgs.find((a) => a !== nextArg) ?? nonFlagArgs[0];
              } else {
                ref = nextArg;
                markMergedVal = true;
              }
            } else {
              ref = nonFlagArgs[0];
              markMergedVal = true;
            }
          } else {
            ref = positional[1];
          }

          if (!ref) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.mergeUsage"),
            );
          }
          let mergeDelegationId: number | null = null;
          if (/^\d+$/.test(ref)) {
            const row = store.get(Number(ref));
            if (row) {
              ref = row.task_key;
              mergeDelegationId = row.id;
              if (row.coordinator_thread_id) {
                watchdog.markCoordinatorAction(row.coordinator_thread_id);
              }
            }
          } else {
            const row = store.latestDoneResultByTask(ref);
            mergeDelegationId = row?.id ?? null;
            if (row?.coordinator_thread_id) {
              watchdog.markCoordinatorAction(row.coordinator_thread_id);
            }
          }
          const settled = await settleMergeProject(ref, argv.includes("--dry-run"));
          await assertGraphAllowsDirectAction(store, ref, getWorkGraphMode, {
            command: "merge",
            dryRun: argv.includes("--dry-run"),
            delegationId: mergeDelegationId,
            actor: "shadow:coordinator",
            policyForProject,
            log: bb.log,
            resolvedProjectId: settled.graphProjectId,
          });
          if (!ctx.threadId) {
            throw new OrchestratorError(
              "no-caller-thread",
              t("cli.mergeNoThread"),
              t("cli.mergeNoThreadHint"),
            );
          }
          const res = await mergeDelegation({
            ref,
            into: flag("--into"),
            noAutofix: argv.includes("--no-autofix"),
            dryRun: argv.includes("--dry-run"),
            markMerged: markMergedVal,
            callerThreadId: ctx.threadId,
            taskProjectId: settled.projectId,
            taskOutcome: settled.outcome,
          });
          if (mergeLanded(res)) {
            await observeShadowMerge(ref, res.delegationId, settled.graphProjectId);
          }
          if (json) return jsonOk(res);
          if ("dryRun" in res) {
            return {
              exitCode: res.wouldConflict ? 1 : 0,
              stdout:
                t("cli.mergeOut", {
                  task: res.taskKey,
                  round: res.round,
                  into: res.into,
                  verdict: res.wouldConflict
                    ? t("cli.conflict", {
                        files: res.conflictFiles.slice(0, 10).join(", "),
                      })
                    : t("cli.clean"),
                }) +
                t("cli.mergeDrySuffix") +
                "\n",
            };
          }
          return {
            exitCode: 0,
            stdout:
              t("cli.mergeOut", {
                task: res.taskKey,
                round: res.round,
                into: res.into,
                verdict:
                  res.mergeStatus === "merged"
                    ? t("cli.merged", { sha: res.mergedSha?.slice(0, 7) ?? "" })
                    : res.mergeStatus === "merged-upstream"
                      ? t("cli.mergedUpstream", {
                          sha: res.mergedSha?.slice(0, 7) ?? "",
                          into: res.into,
                        })
                    : res.mergeStatus === "fix-delegated"
                      ? t("cli.fixDelegated", {
                          id: res.fixDelegationId,
                          thread: res.fixThreadId ?? "—",
                        })
                      : t("cli.conflictClean"),
              }) +
              (res.warning ? `\nwarning: ${res.warning}` : "") +
              "\n",
          };
        }

        // §57.5 (r34.89, PLUG-607): the executor's own unfinished merge.
        if (cmd === "resolve-header") {
          if (!ctx.threadId) {
            throw new OrchestratorError(
              "no-caller-thread",
              t("cli.resolveHeaderNoThread"),
              t("cli.mergeNoThreadHint"),
            );
          }
          const res = await resolveHeader(ctx.threadId);
          if (json) return jsonOk(res);
          const lines = [
            ...res.resolved.map((f) =>
              t("cli.resolveHeaderResolved", {
                path: f.path,
                from: f.oldRev ?? "—",
                to: f.newRev ?? "—",
              }),
            ),
            ...res.remaining.map((f) =>
              t(
                f.headerResolved ? "cli.resolveHeaderPartial" : "cli.resolveHeaderRemaining",
                { path: f.path, reason: f.reason },
              ),
            ),
          ];
          return {
            exitCode: 0,
            stdout: (lines.length > 0 ? lines.join("\n") : t("cli.resolveHeaderNone")) + "\n",
          };
        }

        if (cmd === "policy") {
          const sub = positional[1] ?? "show";
          const explicitProject = flag("--project")?.trim();
          const { projectId, projectSource, warnings: cliWarnings } =
            await resolveCliProject(explicitProject);
          const knownProjectIds =
            sub === "validate" ? await fetchKnownProjectIds() : undefined;
          const parsed =
            sub === "validate"
              ? await loadParsedProjectConfigs(true, knownProjectIds)
              : getParsedProjectConfigs();
          if (sub === "validate") policyLoad = parsed.globalLoad;

          const effLoad: ProjectPolicyLoad = projectId
            ? resolveTrustedProjectPolicy(parsed, projectId)
            : { ...parsed.globalLoad, projectId: null, source: "global" };

          const extraWarnings: PolicyIssue[] = [...cliWarnings];
          if (!projectId) {
            // §41.4 п.2: global validate/show surfaces broken layers as warnings.
            if (!parsed.valid && parsed.jsonError) {
              extraWarnings.push(parsed.jsonError);
            }
            extraWarnings.push(...parsed.layerErrors, ...parsed.warnings);
          } else {
            for (const w of parsed.warnings) {
              if (
                w.path === `projectConfigs.${projectId}` &&
                !effLoad.warnings.some(
                  (ew) => ew.path === w.path && ew.message === w.message,
                )
              ) {
                extraWarnings.push(w);
              }
            }
          }
          const combinedWarnings = [...effLoad.warnings, ...extraWarnings];

          const zeroLeakRoutes = Object.entries(effLoad.policy?.routes ?? {}).map(
            ([name, route]) => {
              const cls = classifyGuardedRoute({
                route,
                policy: effLoad.policy,
              });
              return {
                name,
                ...effectiveRouteTrust(route),
                ...(cls.guarded ? { guarded: true } : {}),
              };
            },
          );
          const guardStatus = publicEgressRuntime.guard.getStatus();
          const guardLabel =
            guardStatus.status === "listening"
              ? "слушает"
              : guardStatus.status === "port-busy"
                ? "порт занят"
                : "выключен";
          const guardGateways = effLoad.policy?.publicEgress?.gateways ?? [];
          const guardLine = `zero-leak: привратник: ${guardLabel}; шлюзы: ${guardGateways.length ? guardGateways.join(", ") : "—"}`;
          // §33.0 п.7 / Zero-Leak §3.2 п.3: the status line of the current
          // mode plus the live `bwrap` preflight (a fresh probe outside
          // tests) and the routes held by `sandbox-unavailable:`. While
          // the sandbox is not implemented this is diagnostics only.
          const diag = await sandboxDiagnostics(store, effLoad.policy, {
            live: process.env.NODE_ENV !== "test",
          }).catch(() => ({ probe: null, heldRoutes: [] as string[] }));
          const probe = diag.probe;
          const preflight = probe?.available === true ? "available" : "sandbox-unavailable";
          const preflightStatus = probe && probe.available === false
            ? `${preflight} (${probe.reason})`
            : preflight;
          const zeroLeak = {
            sandboxAvailable: ZERO_LEAK_SANDBOX_AVAILABLE,
            executionMode: ZERO_LEAK_SANDBOX_AVAILABLE
              ? ("snapshot-sandbox" as const)
              : ("standard" as const),
            preflight,
            ...(probe && probe.available === false ? { preflightReason: probe.reason } : {}),
            sandboxHolds: diag.heldRoutes,
            publicProjects: effLoad.policy?.publicProjects ?? [],
            publicEgress: {
              status: guardStatus.status,
              port: guardStatus.port,
              gateways: guardGateways,
              line: guardLine,
            },
            routes: zeroLeakRoutes,
            status: ZERO_LEAK_SANDBOX_AVAILABLE
              ? `${t("zl.visibilityActive", { status: preflightStatus })}\n${guardLine}`
              : `${t("zl.visibility")}\n${t("zl.preflight", { status: preflightStatus })}\n${guardLine}`,
          };
          const zeroLeakText =
            zeroLeakRoutes
              .map(
                (r) =>
                  `route ${r.name}: trust=${r.trust} source=${r.trustSource}${r.guarded ? " guarded" : ""}\n`,
              )
              .join("") + zeroLeak.status + "\n";
          if (sub === "show") {
            const text = currentSettings.policy ?? "";
            if (json) {
              return jsonOk({
                ok: true,
                projectId,
                projectSource,
                source: effLoad.source,
                policy: effLoad.policy,
                ...(effLoad.projectLimits ? { projectLimits: effLoad.projectLimits } : {}),
                errors: effLoad.errors,
                warnings: combinedWarnings,
                zeroLeak,
                raw: text,
              });
            }
            let out =
              (projectId
                ? `project: ${projectId} (source=${effLoad.source}, projectSource=${projectSource})\n`
                : "") +
              (text.trim() ? text + "\n" : t("cli.policyEmpty") + "\n");
            for (const e of effLoad.errors)
              out += `error ${e.path}: ${e.message}\n`;
            for (const w of combinedWarnings)
              out += `warning ${w.path}: ${w.message}\n`;
            return { exitCode: 0, stdout: out + zeroLeakText };
          }
          if (sub === "validate") {
            if (effLoad.errors.length) {
              const e = effLoad.errors[0]!;
              const errCode =
                effLoad.source === "project" ||
                e.path.startsWith("projectConfigs")
                  ? "project-policy-invalid"
                  : "policy-invalid";
              const errHint =
                errCode === "project-policy-invalid" && projectId
                  ? `bb orchestrator project-config validate --project ${projectId}`
                  : "fix `bb plugin config orchestrator set policy …`";
              if (json) {
                return {
                  exitCode: 1,
                  stdout:
                    JSON.stringify(
                      {
                        ok: false,
                        projectId,
                        projectSource,
                        source: effLoad.source,
                        error: {
                          code: errCode,
                          message: `${e.path}: ${e.message}`,
                          hint: errHint,
                        },
                        errors: effLoad.errors,
                        warnings: combinedWarnings,
                        zeroLeak,
                      },
                      null,
                      2,
                    ) + "\n",
                };
              }
              return {
                exitCode: 1,
                stderr:
                  `${errCode}: ${e.path}: ${e.message}\n` +
                  effLoad.errors
                    .slice(1)
                    .map((x) => `  ${x.path}: ${x.message}\n`)
                    .join("") + zeroLeakText,
              };
            }
            return json
              ? jsonOk({
                  ok: true,
                  projectId,
                  projectSource,
                  source: effLoad.source,
                  warnings: combinedWarnings,
                  unavailableRoutes: effLoad.unavailableRoutes,
                  zeroLeak,
                })
              : {
                  exitCode: 0,
                  stdout:
                    t("cli.policyValid") + "\n" +
                    combinedWarnings
                      .map((w) => `warning ${w.path}: ${w.message}\n`)
                      .join("") + zeroLeakText,
                };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            t("cli.unknownPolicySub", { sub }),
          );
        }

        if (cmd === "instructions") {
          const explicitProject = flag("--project")?.trim();
          const { projectId, projectSource } =
            await resolveCliProject(explicitProject);
          const effLoad = await loadPolicyForProject(projectId, false);
          if (!effLoad.policy) {
            if (
              effLoad.source === "project" ||
              effLoad.errors[0]?.path.startsWith("projectConfigs")
            ) {
              throw policyLoadRefusalError(effLoad, t);
            }
            throw new OrchestratorError(
              "policy-invalid",
              t("cli.cannotGenerate"),
              t("cli.cannotGenerateHint", {
                skill: skillSet(lang).setup,
              }),
            );
          }
          const text = generateRoutingRule(effLoad.policy, t, {
            workGraphMode: getWorkGraphMode(projectId),
          });
          return json
            ? jsonOk({
                ok: true,
                projectId,
                projectSource,
                source: effLoad.source,
                instructions: text,
              })
            : { exitCode: 0, stdout: text + "\n" };
        }

        if (cmd === "release") {
          const ref = positional[1];
          if (!ref || flag("--role") !== undefined || argv.includes("--role")) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.releaseUsageShort"),
            );
          }
          // §58.4: the card is read once — for the graph gate and step 1.
          const taskProject = await settleReleaseProject(taskProjectDeps(), ref);
          const key = taskProject.taskKey;
          await assertGraphAllowsDirectAction(store, key, getWorkGraphMode, {
            command: "release",
            delegationId: store.latestDoneResultByTask(key)?.id ?? null,
            actor: "shadow:coordinator",
            policyForProject,
            log: bb.log,
            resolvedProjectId: taskProject.projectId,
          });
          if (flag("--kb") && flag("--no-kb")) {
            throw new OrchestratorError(
              "invalid-arguments",
              t("cli.kbConflict"),
            );
          }
          if (!ctx.threadId) {
            throw new OrchestratorError(
              "no-caller-thread",
              t("cli.noCallerThread"),
            );
          }
          const caller = await callerFacts(ctx.threadId);
          const latestDel = store.latestDoneResultByTask(key);
          if (latestDel?.coordinator_thread_id) {
            watchdog.markCoordinatorAction(latestDel.coordinator_thread_id);
          }
          // §17.3 (С1): release runs OUTSIDE the delegate queue — only
          // the release-auditor dispatch inside it is enqueued. A queued
          // release that internally dispatches would deadlock waiting
          // for its own queue slot.
          let res: Awaited<ReturnType<typeof runRelease>>;
          const releaseIdBefore = store.latestReleaseByTask(key)?.id ?? 0;
          try {
            res = await runRelease(
              {
                taskKey: key,
                caller,
                noDocs: flag("--no-docs"),
                signal: ctx.signal,
                noAdr: flag("--no-adr"),
                kb: flag("--kb"),
                noKb: flag("--no-kb"),
                forceDropUnmerged: flag("--force-drop-unmerged"),
                taskProject,
              },
              releaseDeps,
            );
          } catch (relErr) {
            // §32.5.2: отказ выкладки — событие конвейера без класса.
            // Отказ после вставки строки выкладки уже учтён событием
            // release.failed/rejected (наблюдатель store) — не считаем дважды.
            if (!releaseRefusalCountedByEvent(store, key, releaseIdBefore)) {
              await observeShadowReleaseOutcome(key, "refused");
            }
            throw relErr;
          }
          // published приходит событием release.published (наблюдатель store)
          if (res.status === "auditing") {
            await observeShadowReleaseOutcome(key, "auditing");
          }
          // §2 п.0.2 (r11.9): upstream-выкладка завершается сразу —
          // аудита и «слежу» нет.
          const started =
            res.status === "published"
              ? t("cli.releaseDoneUpstream", {
                  taskKey: res.taskKey,
                  id: res.releaseId,
                })
              : t("cli.releaseStarted", {
                  taskKey: res.taskKey,
                  id: res.releaseId,
                  thread: res.auditThreadId ?? "—",
                  settings: res.settingsProjectId,
                  delegation: res.delegationProjectId,
                }) +
                t("cli.releaseReminder");
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout:
                  started +
                  (res.warnings.length
                    ? t("cli.scanWarnings", {
                        list: res.warnings
                          .slice(0, 10)
                          .map(
                            (f) =>
                              `- ${f.file ?? ""}:${f.line ?? ""} ${f.problem}`,
                          )
                          .join("\n"),
                      })
                    : ""),
              };
        }

        if (cmd === "bootstrap") {
          const allowedFlags = new Set(["--from", "--empty-root", "--dry-run", "--resume", "--json"]);
          let fromVal: string | undefined;
          for (let i = 1; i < argv.length; i += 1) {
            const a = argv[i]!;
            if (a === "--from") {
              const next = argv[i + 1];
              if (!next || next.startsWith("--")) {
                throw new OrchestratorError(
                  "invalid-args",
                  t("bootstrap.badArgs", { detail: "--from requires a commit or branch" }),
                );
              }
              fromVal = next;
              i += 1;
              continue;
            }
            if (!allowedFlags.has(a)) {
              throw new OrchestratorError(
                "invalid-args",
                t("bootstrap.badArgs", { detail: `unexpected argument ${a}` }),
              );
            }
          }
          if (!ctx.threadId) {
            throw new OrchestratorError(
              "no-caller-thread",
              t("cli.noCallerThread"),
            );
          }
          const caller = await callerFacts(ctx.threadId);
          try {
            const res = await runBootstrap(
              {
                from: fromVal,
                emptyRoot: argv.includes("--empty-root"),
                dryRun: argv.includes("--dry-run"),
                resume: argv.includes("--resume"),
                caller,
              },
              releaseDeps,
            );
            if (json) return jsonOk(res);
            if (res.resumed) {
              const lines = [
                res.alreadyDone
                  ? t("bootstrap.resumedAlready", { branch: res.branch, sha: res.sha ?? "" })
                  : t("bootstrap.resumed", { branch: res.branch, sha: res.sha ?? "" }),
              ];
              if (res.localDiverged) {
                lines.push(t("bootstrap.localDiverged", { branch: res.branch }));
              }
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            }
            const visWord = res.visibility.effectivePublic ? "public" : "private";
            const header = res.dryRun
              ? t("bootstrap.dryRunDone", {
                  branch: res.branch,
                  action: res.wouldCreateRoot ? "will create empty root commit" : (res.sha ?? "").slice(0, 8),
                  commits: res.commits,
                  files: res.files.length,
                  visibility: visWord,
                  source: res.visibility.source,
                  forcedBlock: String(res.visibility.forcedBlock),
                })
              : t("bootstrap.done", {
                  branch: res.branch,
                  sha: (res.sha ?? "").slice(0, 8),
                  commits: res.commits,
                  files: res.files.length,
                  visibility: visWord,
                  source: res.visibility.source,
                  forcedBlock: String(res.visibility.forcedBlock),
                });
            const parts = [header];
            if (res.files.length > 0) {
              const shown = res.files.slice(0, 20).map((f) => `  - ${f}`).join("\n");
              parts.push(
                res.files.length > 20
                  ? `${shown}\n  (+${res.files.length - 20})`
                  : shown,
              );
            }
            if (res.emptyRootLocalKept) {
              parts.push(t("bootstrap.emptyRootLocalKept", { branch: res.branch }));
            }
            if (res.warnings.length > 0) {
              parts.push(
                t("cli.scanWarnings", {
                  list: res.warnings
                    .slice(0, 20)
                    .map((f) => `- ${formatFinding(f, t)}`)
                    .join("\n"),
                }).trimEnd(),
              );
            }
            return { exitCode: 0, stdout: parts.join("\n") + "\n" };
          } catch (err) {
            if (json && err instanceof OrchestratorError) {
              const body = toErrorBody(err);
              if (err.code === "bootstrap-verify-failed") {
                return {
                  exitCode: 1,
                  stdout:
                    JSON.stringify({
                      ok: false,
                      pushed: true,
                      branch: err.details?.branch,
                      sha: err.details?.sha,
                      error: {
                        code: body.code,
                        message: body.message,
                        ...(body.hint ? { hint: body.hint } : {}),
                      },
                    }) + "\n",
                };
              }
              if (err.code === "bootstrap-sync-incomplete") {
                return {
                  exitCode: 1,
                  stdout:
                    JSON.stringify({
                      ok: false,
                      published: true,
                      branch: err.details?.branch,
                      sha: err.details?.sha,
                      error: {
                        code: body.code,
                        message: body.message,
                        ...(body.hint ? { hint: body.hint } : {}),
                      },
                    }) + "\n",
                };
              }
              if (err.details && "safePrefix" in err.details) {
                return {
                  exitCode: 1,
                  stdout:
                    JSON.stringify({
                      ok: false,
                      ...(err.details.branch ? { branch: err.details.branch } : {}),
                      safePrefix: err.details.safePrefix,
                      error: body,
                    }) + "\n",
                };
              }
            }
            throw err;
          }
        }

        if (cmd === "hooks-dir") {
          return { exitCode: 0, stdout: releaseDeps.hooksDir() + "\n" };
        }

        if (cmd === "hooks") {
          const sub = positional[1];
          // §23.3 п.1: владелец — терминал без треда агента.
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (sub === "install") {
            const fixLocal = flag("--fix-local");
            const hooksDir = flag("--hooks-dir");
            const confirmed = argv.includes("--confirm");
            const exclude = flags("--exclude");
            const res = await installHooks({
              fixLocalCopy: fixLocal,
              hooksDir,
              confirmed,
              owner: isOwner,
              exclude,
              releaseConfig: releaseConfig.config,
              bbCli,
              localHostId,
              includeUnconfiguredGitProjects: process.env.NODE_ENV !== "test",
              asyncGit: async (repo, args) => {
                const r = await cmdRunner.run("git", ["-C", repo, ...args], { timeoutMs: 30_000 });
                return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
              },
            });
            if (!fixLocal) syncHookRegistries();
            return json
              ? jsonOk(res)
              : { exitCode: 0, stdout: res.message + "\n" };
          }
          if (sub === "doctor") {
            const copy = flag("--copy");
            const repo = flag("--repo") ?? ctx.cwd ?? process.cwd();
            const hooksDir = flag("--hooks-dir");
            const res = await runHooksDoctor({
              copy,
              repo,
              hooksDir,
              store,
              liveCheckouts: liveCheckoutsForRepo(repo),
              notifyOwner: (line) => notifyOwnerLine(line),
            });
            return json
              ? { exitCode: res.code, stdout: JSON.stringify(res, null, 2) + "\n" }
              : { exitCode: res.code, stdout: res.message + "\n" };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            "укажи подкоманду: bb orchestrator hooks <install|doctor>",
          );
        }

        if (cmd === "checkout-notice") {
          // §24 п.3: вызывает общий хук post-checkout из треда с ролью.
          const threadId = ctx.threadId ?? process.env.BB_THREAD_ID;
          const copy = flag("--copy");
          const branch = flag("--branch");
          const hostId = flag("--host");
          if (!threadId || !copy || !branch) {
            throw new OrchestratorError(
              "invalid-arguments",
              "checkout-notice: нужны тред (BB_THREAD_ID), --copy и --branch",
            );
          }
          const res = await checkoutNotice(threadId, copy, branch, { hostId });
          return json
            ? jsonOk(res)
            : {
                exitCode: res.delivered || res.suppressed ? 0 : 1,
                stdout: res.line + "\n",
              };
        }

        if (cmd === "live-checkout") {
          const sub = positional[1];
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (sub === "setup") {
            if (argv.includes("--approved")) {
              throw new OrchestratorError(
                "live-checkout-needs-approval",
                "live-checkout-needs-approval: флага --approved нет — одобряет владелец: `bb orchestrator live-checkout approve <id>` или кнопка в карточке",
              );
            }
            const repoRoot = flag("--repo") ?? ctx.cwd ?? process.cwd();
            const cfg = releaseConfig.config;
            if (!cfg) {
              throw new OrchestratorError(
                "live-checkout-project-unresolved",
                "live-checkout: нет настроек release — проект не определён",
              );
            }
            // Проект определяется ОДИН раз; ошибка — отказ, без подстановки.
            const projectId = await settingsProjectId(
              { cmd: cmdRunner, bbCli, localHostId, t },
              repoRoot,
              ctx.projectId ?? "",
              cfg,
            );
            const targetBranch = resolveProject(cfg, projectId).target.branch;
            const { request, created } = requestLiveCheckout({
              repoRoot,
              projectId,
              targetBranch,
              liveDir: flag("--live-dir"),
              store,
              threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
            });
            if (created) void askOwnerLiveCheckout(request);
            throw needsApprovalError(request);
          }
          if (sub === "approve" || sub === "reject") {
            if (!isOwner) {
              throw new OrchestratorError("permission-denied", "owner-only");
            }
            const id = positional[2];
            const req = id ? getLiveCheckoutRequest(store, id) : null;
            if (!req) {
              throw new OrchestratorError("invalid-arguments", `заявка live-checkout ${id ?? ""} не найдена`);
            }
            const res = await decideLiveCheckout(req, sub === "approve" ? "approve" : "reject", "cli");
            return json ? jsonOk(res) : { exitCode: 0, stdout: res.message + "\n" };
          }
          if (sub === "list") {
            const list = listLiveCheckoutRequests(store);
            return json
              ? jsonOk({ requests: list })
              : {
                  exitCode: 0,
                  stdout:
                    list
                      .map((r) => `${r.id} ${r.status} ${r.projectId} ${r.targetBranch} ${r.liveDir}${r.result ? ` — ${r.result}` : ""}`)
                      .join("\n") + "\n",
                };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            "укажи подкоманду: bb orchestrator live-checkout <setup|approve|reject|list>",
          );
        }

        // §52.5 п.4–5 (PLUG-591): quota holds only — sandbox blocks are
        // neither listed nor lifted here.
        if (cmd === "holds") {
          const sub = positional[1];
          if (sub === undefined) {
            const holds = store.listHolds(now(), "quota");
            if (json) {
              return jsonOk({
                ok: true,
                holds: holds.map((h) => ({
                  group: h.quota_group,
                  kind: h.kind,
                  until: h.until,
                  probeAt: h.probe_at,
                  reason: h.reason,
                })),
              });
            }
            const iso = (ms: number) => new Date(ms).toISOString();
            return {
              exitCode: 0,
              stdout: holds.length
                ? holds.map((h) => t("cli.holdLine", {
                    group: h.quota_group,
                    kind: h.kind,
                    until: iso(h.until),
                    probe: h.probe_at === null ? "—" : iso(h.probe_at),
                    reason: h.reason.replace(/\s+/g, " "),
                  }) + "\n").join("")
                : t("cli.holdsNone") + "\n",
            };
          }
          const group = positional[2];
          if (sub !== "clear" || !group || positional.length > 3) {
            throw new OrchestratorError(
              "invalid-arguments",
              "usage: bb orchestrator holds [clear <group>] [--json]",
            );
          }
          const callerId = ctx.threadId ?? process.env.BB_THREAD_ID;
          const callerRole = callerId ? store.threadRole(callerId) : undefined;
          // An architect may; a delegated one is an executor of its task.
          const isArchitect =
            callerRole?.role === "architect" && callerRole.source !== "delegate";
          if (callerId && !isArchitect && !isCoordinator(await callerFacts(callerId), probes)) {
            throw new OrchestratorError(
              "caller-not-allowed",
              `thread ${callerId} may not clear a quota hold`,
              "allowed: the owner, a coordinator, an architect",
            );
          }
          const held = [group, canonicalQuotaGroup(group, policyLoad.policy)]
            .map((g) => store.getHold(g, now(), "quota"))
            .find((h) => h !== undefined);
          if (!held || !store.clearQuotaHold(held.quota_group)) {
            throw new OrchestratorError("not-found", t("cli.holdNotFound", { group }));
          }
          bb.log.info(describeHold("clear", held));
          return json
            ? jsonOk({ ok: true, group: held.quota_group })
            : { exitCode: 0, stdout: t("cli.holdCleared", { group: held.quota_group }) + "\n" };
        }

        if (cmd === "reconcile") {
          const res = await watchdog.reconcile();
          // §32.5.4: проход reconcile синхронизирует shadow-очередь с трекером
          await runShadowSync(false).catch((e) => {
            if (isPluginDisposedError(e)) return;
            bb.log.warn(`orchestrator: shadow-sync: ${describeError(e)}`);
          });
          const upstreamRes = await watchdog.reconcileUpstream();
          return json
            ? jsonOk({ ok: true, ...res, upstream: upstreamRes })
            : {
                exitCode: res.errors.length ? 1 : 0,
                stdout:
                  `reconcile: scanned=${res.scanned} cancelled=${res.cancelled} ` +
                  `relinked=${res.relinked} removed=${res.removed} ` +
                  `finalized=${res.finalized} retried=${res.retriedSteps} ` +
                  `upstream_tracker=${upstreamRes.trackerChecked} ` +
                  `upstream_marked=${upstreamRes.upstreamMarked}\n` +
                  res.errors.map((e) => `error: ${e}\n`).join(""),
              };
        }

        if (cmd === "janitor") {
          const sub = positional[1] ?? "report";
          const dryRun = argv.includes("--dry-run");
          if (sub === "run") {
            const cfgLoad = janitorConfig();
            if (cfgLoad.errors.length) {
              const e = cfgLoad.errors[0]!;
              throw new OrchestratorError(
                "janitor-invalid",
                `janitor config: ${e.path}: ${e.message}`,
                "fix `bb plugin config orchestrator set janitor '<json>'`",
              );
            }
            if (!cfgLoad.config?.enabled && !dryRun) {
              throw new OrchestratorError(
                "janitor-disabled",
                "the janitor is disabled (janitor.enabled is false)",
                'enable it via `bb plugin config orchestrator set janitor`' +
                  " (mode: report first), or run `bb orchestrator janitor run --dry-run`",
              );
            }
            if (janitorBusy) {
              throw new OrchestratorError(
                "janitor-busy",
                "a janitor pass is already running",
              );
            }
            janitorBusy = true;
            lastJanitorRunAt = now();
            try {
              const res = await janitor.run({ dryRun });
              // §17.4 (мелко 11): a refused pass is a recorded
              // failure, not a quiet skip — `janitor run` exits
              // non-zero so cron/a caller sees it; the run row in
              // the ledger carries the reason for `janitor report`.
              if (
                res.skipped === "unsupported-git" ||
                res.skipped === "environments-unproven" ||
                res.skipped === "git-launcher-failed"
              ) {
                throw new OrchestratorError(
                  res.skipped,
                  res.errors[0] ??
                    (res.skipped === "unsupported-git"
                      ? t("cli.gitTooOld")
                      : res.skipped),
                );
              }
              const keptText = Object.entries(res.kept)
                .map(([r, n]) => `${r}=${n}`)
                .join(" ");
              return json
                ? jsonOk({ ok: true, ...res })
                : {
                    exitCode: 0,
                    stdout:
                      `janitor ${res.applied ? "apply" : "report"}: ` +
                      `removed ${res.removedCopies} copies, ` +
                      `${res.removedBranches} branches, ` +
                      `${res.archivedThreads} threads, ` +
                      `${res.emptyShellsRemoved} empty shells, ` +
                      `freed ${Math.round(res.freedKb / 1024)} MB, ` +
                      `ready ${res.ready}` +
                      (res.orphanBranches
                        ? `, orphan branches ${res.orphanBranches}`
                        : "") +
                      // §17.4 (ревью PLUG-220): what was removed, with
                      // the tip SHA to restore it — `git branch <name>
                      // <sha>` while gc keeps the objects.
                      (res.removedItems.length
                        ? `\nremoved:\n${res.removedItems
                            .map(
                              (i) =>
                                `  ${i.branch ?? i.envId} ${i.tipSha ?? "-"}` +
                                (i.headSha ? ` head ${i.headSha}` : "") +
                                (i.repo ? ` (${i.repo})` : ""),
                            )
                            .join("\n")}`
                        : "") +
                      // §17.4 (С9): «готова к удалению» is a list, not
                      // only a count — this is what `apply` removes.
                      (res.readyItems.length
                        ? `\nready to remove:\n${res.readyItems
                            .map(
                              (i) =>
                                `  ${i.envId} ${i.branch ?? "-"} ${i.path ?? "-"}`,
                            )
                            .join("\n")}`
                        : "") +
                      (keptText ? `
kept: ${keptText}` : "") +
                      (res.reported.length
                        ? `
abandoned: ${res.reported
                            .map(
                              (i) =>
                                `${i.branch ?? i.envId} (${i.reason}` +
                                (i.reason === "squash-suspect"
                                  ? t("cli.squashSuspect")
                                  : i.reason === "content-on-target"
                                    ? t("cli.contentOnTarget")
                                    : "") +
                                ")",
                            )
                            .join(", ")}`
                        : "") +
                      (res.errors.length
                        ? `\nerrors: ${res.errors.join("; ")}`
                        : "") +
                      "\n",
                  };
            } finally {
              janitorBusy = false;
            }
          }
          if (sub === "report") {
            const rep = await janitor.report();
            if (json) return jsonOk({ ok: true, ...rep });
            let out =
              `janitor: ${
                rep.config?.enabled
                  ? `enabled (${rep.config.mode})`
                  : "disabled"
              }\n` +
              (rep.lastRun
                ? `last run #${rep.lastRun.id}: ` +
                  `started ${new Date(rep.lastRun.started_at).toISOString()} ` +
                  `removed=${rep.lastRun.removed} kept=${rep.lastRun.kept} ` +
                  `freed=${Math.round(rep.lastRun.freed_kb / 1024)} MB` +
                  (rep.lastRun.error ? ` error=${rep.lastRun.error}` : "") +
                  "\n"
                : "no runs yet\n");
            // §17.4 (С9): «готова к удалению» — the report answers
            // what `apply` would remove, not only what is abandoned.
            if (rep.ready.length) {
              out += "ready to remove:\n";
              for (const i of rep.ready) {
                out += `  ${i.envId} ${i.branch ?? "-"} ${i.path ?? "-"}\n`;
              }
            }
            if (rep.abandoned.length) {
              out += "abandoned:\n";
              for (const i of rep.abandoned) {
                out += `  ${i.envId} ${i.branch ?? "-"} ${i.path ?? "-"} (${i.reason}` +
                  (i.reason === "squash-suspect"
                    ? t("cli.squashSuspect")
                    : i.reason === "content-on-target"
                      ? t("cli.contentOnTarget")
                      : "") +
                  ")\n";
              }
            }
            const kept = rep.items.filter((i) => i.state === "kept");
            if (kept.length) {
              out += "kept:\n";
              for (const i of kept.slice(0, 20)) {
                out += `  ${i.env_id} ${i.branch ?? "-"} (${i.reason ?? "-"})\n`;
              }
              if (kept.length > 20) out += `  ... and ${kept.length - 20} more\n`;
            }
            // §16.4 r29: the rescue ledger — saved work whose line
            // never reached a coordinator stays findable here. Rows
            // with notified=0 always show (ревью PLUG-240) — an
            // undelivered rescue must not scroll out of sight.
            if (rep.rescues.length) {
              out += "rescued work:\n";
              const shown = new Set([
                ...rep.rescues.filter((r) => !r.notified),
                ...rep.rescues.slice(-20),
              ]);
              for (const r of rep.rescues) {
                if (!shown.has(r)) continue;
                out +=
                  `  ${r.thread_id} ${r.ref ?? t("jn.snapFailed")} ` +
                  `${r.reason}` +
                  (r.repo_root ? ` (${r.repo_root})` : "") +
                  (!r.notified
                    ? t("cli.notDelivered")
                    : r.acked_at != null
                      ? t("cli.ackedManually")
                      : "") +
                  (r.error ? ` [${r.error}]` : "") +
                  "\n";
              }
              if (shown.size < rep.rescues.length) {
                out += `  ... and ${rep.rescues.length - shown.size} more\n`;
              }
            }
            return { exitCode: 0, stdout: out };
          }
          if (sub === "rescues") {
            // §54.4 п.8: strict argument validation for `janitor rescues`.
            const usageMsg =
              "usage: bb orchestrator janitor rescues [--pending | --ack <threadId> | --ack-stale] [--json]";
            let seenJanitor = false;
            let seenRescues = false;
            let hasPending = false;
            let hasAck = false;
            let hasAckStale = false;
            let ackThreadId: string | undefined;
            for (let i = 0; i < argv.length; i++) {
              const tok = argv[i]!;
              if (!seenJanitor && tok === "janitor") {
                seenJanitor = true;
                continue;
              }
              if (seenJanitor && !seenRescues && tok === "rescues") {
                seenRescues = true;
                continue;
              }
              if (tok === "--json") continue;
              if (tok === "--pending") {
                hasPending = true;
                continue;
              }
              if (tok === "--ack-stale") {
                hasAckStale = true;
                continue;
              }
              if (tok === "--ack") {
                if (hasAck) {
                  throw new OrchestratorError("invalid-arguments", usageMsg);
                }
                hasAck = true;
                const next = argv[i + 1];
                if (
                  next === undefined ||
                  next.trim().length === 0 ||
                  next.startsWith("--")
                ) {
                  throw new OrchestratorError("invalid-arguments", usageMsg);
                }
                ackThreadId = next;
                i++;
                continue;
              }
              throw new OrchestratorError("invalid-arguments", usageMsg);
            }
            if (
              (hasAck && hasAckStale) ||
              (hasPending && (hasAck || hasAckStale))
            ) {
              throw new OrchestratorError("invalid-arguments", usageMsg);
            }

            if (hasAck || hasAckStale) {
              // §54.4 п.7: owner, coordinator, or non-delegated architect (same check as `holds clear`).
              const callerId = ctx.threadId ?? process.env.BB_THREAD_ID;
              const callerRole = callerId ? store.threadRole(callerId) : undefined;
              const isArchitect =
                callerRole?.role === "architect" && callerRole.source !== "delegate";
              if (
                callerId &&
                !isArchitect &&
                !isCoordinator(await callerFacts(callerId), probes)
              ) {
                throw new OrchestratorError(
                  "caller-not-allowed",
                  `thread ${callerId} may not acknowledge janitor rescues`,
                  "allowed: the owner, a coordinator, an architect",
                );
              }
              const byLabel = callerId ?? "owner";

              if (hasAck) {
                const threadId = ackThreadId!;
                const allThreadRows = janitorStore.rescuesByThread(threadId);
                if (allThreadRows.length === 0) {
                  throw new OrchestratorError(
                    "not-found",
                    t("cli.rescueNotFound", { threadId }),
                  );
                }
                const pendingRows = allThreadRows.filter((r) => r.notified === 0);
                if (pendingRows.length === 0) {
                  return json
                    ? jsonOk({
                        ok: true,
                        acked: 0,
                        ids: [],
                        threadIds: [],
                        releasedThreadIds: [],
                      })
                    : { exitCode: 0, stdout: t("cli.rescueAckNone") + "\n" };
                }
                const t1 = now();
                const candidates = selectGitProbeCandidates(pendingRows, t1);
                const refStates =
                  candidates.length > 0
                    ? await probeRescueRefs(cmdRunner, candidates, { now })
                    : new Map<string, Exclude<RescueRefState, "none">>();
                const ackAt = now();
                const protectedBeforeIds = new Set<number>();
                for (const row of pendingRows) {
                  const rs: RescueRefState =
                    row.ref === null
                      ? "none"
                      : (refStates.get(rescueProbeKey(row.repo_root, row.ref)) ?? "unknown");
                  if (rescueHold(row, ackAt, rs).protects) {
                    protectedBeforeIds.add(row.id);
                  }
                }
                const ackedRows = janitorStore.ackRescuesByIds(
                  pendingRows.map((r) => r.id),
                  ackAt,
                );
                const ackedIds = ackedRows.map((r) => r.id);
                const ackedThreadIds = ackedIds.length ? [threadId] : [];
                const removedProtection = ackedRows.some((r) =>
                  protectedBeforeIds.has(r.id),
                );
                let stillProtected = false;
                if (removedProtection) {
                  const remaining = janitorStore.pendingRescues(new Set([threadId]));
                  const readIdSet = new Set(pendingRows.map((r) => r.id));
                  for (const row of remaining) {
                    const rs: RescueRefState =
                      row.ref === null
                        ? "none"
                        : readIdSet.has(row.id)
                          ? (refStates.get(rescueProbeKey(row.repo_root, row.ref)) ?? "unknown")
                          : "unknown";
                    if (rescueHold(row, ackAt, rs).protects) {
                      stillProtected = true;
                      break;
                    }
                  }
                }
                const releasedThreadIds =
                  removedProtection && !stillProtected ? [threadId] : [];
                if (ackedIds.length > 0) {
                  bb.log.info(
                    `janitor-rescue: ack thread=${threadId} ids=${ackedIds.join(",")} by=${byLabel}`,
                  );
                }
                if (json) {
                  return jsonOk({
                    ok: true,
                    acked: ackedIds.length,
                    ids: ackedIds,
                    threadIds: ackedThreadIds,
                    releasedThreadIds,
                  });
                }
                return {
                  exitCode: 0,
                  stdout:
                    ackedIds.length === 0
                      ? t("cli.rescueAckNone") + "\n"
                      : releasedThreadIds.length > 0
                        ? t("cli.rescueAckedReleased", {
                            acked: ackedIds.length,
                            threads: ackedThreadIds.join(", "),
                            released: releasedThreadIds.join(", "),
                          }) + "\n"
                        : t("cli.rescueAcked", {
                            acked: ackedIds.length,
                            threads: ackedThreadIds.join(", "),
                          }) + "\n",
                };
              }

              // `--ack-stale`: close only pending rows that already do NOT protect.
              const pendingRows = janitorStore.pendingRescues();
              const t1 = now();
              const candidates = selectGitProbeCandidates(pendingRows, t1);
              const refStates =
                candidates.length > 0
                  ? await probeRescueRefs(cmdRunner, candidates, { now })
                  : new Map<string, Exclude<RescueRefState, "none">>();
              const ackAt = now();
              const staleIds: number[] = [];
              for (const row of pendingRows) {
                const rs: RescueRefState =
                  row.ref === null
                    ? "none"
                    : (refStates.get(rescueProbeKey(row.repo_root, row.ref)) ?? "unknown");
                if (!rescueHold(row, ackAt, rs).protects) {
                  staleIds.push(row.id);
                }
              }
              const ackedRows = janitorStore.ackRescuesByIds(staleIds, ackAt);
              const ackedIds = ackedRows.map((r) => r.id);
              const ackedThreadIds = Array.from(
                new Set(ackedRows.map((r) => r.thread_id)),
              );
              const releasedThreadIds: string[] = [];
              if (ackedIds.length > 0) {
                bb.log.info(
                  `janitor-rescue: ack thread=${ackedThreadIds.join(",")} ids=${ackedIds.join(",")} by=${byLabel}`,
                );
              }
              if (json) {
                return jsonOk({
                  ok: true,
                  acked: ackedIds.length,
                  ids: ackedIds,
                  threadIds: ackedThreadIds,
                  releasedThreadIds,
                });
              }
              return {
                exitCode: 0,
                stdout:
                  ackedIds.length === 0
                    ? t("cli.rescueAckNone") + "\n"
                    : t("cli.rescueAcked", {
                        acked: ackedIds.length,
                        threads: ackedThreadIds.join(", "),
                      }) + "\n",
              };
            }

            // View mode: `janitor rescues [--pending] [--json]`
            const rawRows = hasPending
              ? janitorStore.pendingRescues()
              : janitorStore.rescues();
            const sortedRows = [...rawRows].sort((a, b) => {
              const groupDiff = (a.notified === 0 ? 0 : 1) - (b.notified === 0 ? 0 : 1);
              if (groupDiff !== 0) return groupDiff;
              if (b.created_at !== a.created_at) return b.created_at - a.created_at;
              return b.id - a.id;
            });
            const t1 = now();
            // §54.4 п.2: probe all displayed rows with refs, pending first (and
            // protection-critical pending rows before Rule-B-expired ones so budget
            // exhaustion cannot diverge `protects` from `housekeepingProtection`).
            const probeOrder: { repoRoot: string | null; ref: string }[] = [];
            for (const row of sortedRows) {
              if (row.notified === 0 && row.ref !== null && rescueHold(row, t1, "unknown").protects) {
                probeOrder.push({ repoRoot: row.repo_root, ref: row.ref });
              }
            }
            for (const row of sortedRows) {
              if (row.notified === 0 && row.ref !== null) {
                probeOrder.push({ repoRoot: row.repo_root, ref: row.ref });
              }
            }
            for (const row of sortedRows) {
              if (row.notified !== 0 && row.ref !== null) {
                probeOrder.push({ repoRoot: row.repo_root, ref: row.ref });
              }
            }
            const refStates =
              probeOrder.length > 0
                ? await probeRescueRefs(cmdRunner, probeOrder, { now })
                : new Map<string, Exclude<RescueRefState, "none">>();
            const evalNow = now();
            const items = sortedRows.map((row) => {
              const refState: RescueRefState =
                row.ref === null
                  ? "none"
                  : (refStates.get(rescueProbeKey(row.repo_root, row.ref)) ?? "unknown");
              const decision = rescueHold(row, evalNow, refState);
              return {
                id: row.id,
                threadId: row.thread_id,
                ref: row.ref,
                repoRoot: row.repo_root,
                reason: row.reason,
                error: row.error,
                createdAt: row.created_at,
                ageMs: decision.ageMs,
                notified: row.notified !== 0,
                ackedAt: row.acked_at ?? null,
                refState,
                protects: decision.protects,
                releasedBy: decision.releasedBy,
              };
            });
            if (json) {
              return jsonOk({ ok: true, rescues: items });
            }
            if (items.length === 0) {
              return { exitCode: 0, stdout: t("cli.rescuesNone") + "\n" };
            }
            const formatRescueAge = (ageMs: number | null): string => {
              if (ageMs === null) return "?";
              const totalSec = Math.floor(ageMs / 1000);
              if (totalSec < 60) return `${totalSec}s`;
              const totalMin = Math.floor(totalSec / 60);
              if (totalMin < 60) return `${totalMin}m`;
              const totalHours = Math.floor(totalMin / 60);
              if (totalHours < 24) return `${totalHours}h`;
              const days = Math.floor(totalHours / 24);
              const hours = totalHours % 24;
              return hours > 0 ? `${days}d${hours}h` : `${days}d`;
            };
            const lines = items.map((item) => {
              const statusStr = item.protects
                ? t("cli.rescueProtects")
                : t("cli.rescueReleased", { reason: item.releasedBy ?? "unknown" });
              return (
                `#${item.id} ${item.threadId} age=${formatRescueAge(item.ageMs)} ` +
                `refState=${item.refState} ${statusStr} ref=${item.ref ?? "-"}` +
                (item.error ? ` error=${item.error}` : "")
              );
            });
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            t("cli.unknownJanitorSub", { sub }),
          );
        }

        if (cmd === "enqueue") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator enqueue <KEY> ...",
            );
          }
          // §49.2 п.6 + п.8: confirm project once before graph mode, worktree,
          // and coordinator action mark; never fall back to `ctx.projectId`.
          const confirmedProject = await confirmTaskProjectOrThrow(bbCli, taskKey, {
            store,
            caller: "enqueue",
            log: bb.log,
            now,
            sleep,
            t,
          });
          watchdog.markCoordinatorAction(ctx.threadId);
          const canonicalKey = confirmedProject.taskKey;
          await settleTaskProject(taskProjectDeps(), {
            taskKey: canonicalKey,
            caller: "enqueue",
            outcome: confirmedProject,
          });
          const targetProjId = workingTaskProject(
            store,
            canonicalKey,
            confirmedProject,
            { skipTrackerIdsOnConfirmed: true },
          ).projectId;
          if (getWorkGraphMode(targetProjId ?? undefined) === "off") {
            throw new OrchestratorError(
              "graph-disabled",
              "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
            );
          }
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (argv.includes("--mode")) {
            if (!isOwner) {
              throw new OrchestratorError(
                "permission-denied",
                "owner-only: --mode flag is restricted to owner",
              );
            }
            const modeVal = flag("--mode");
            if (
              !modeVal ||
              modeVal.startsWith("--") ||
              (modeVal !== "auto" && modeVal !== "manual")
            ) {
              throw new OrchestratorError(
                "invalid-arguments",
                "флаг --mode принимает только auto или manual",
              );
            }
          }
          if (!isOwner && flag("--acceptance") !== undefined) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          // §49.2 п.6: known project must resolve only its own repo copy
          // (without `ctx.cwd` fallback); `unlinked` without a prior row
          // project keeps thread/cwd fallback.
          const wtCtx = await resolveWorktreeContext(
            ctx.threadId,
            targetProjId ?? undefined,
            targetProjId ? undefined : ctx.cwd,
          );
          const hasChecks = Boolean(
            (releaseConfig.config?.defaults?.checks &&
              releaseConfig.config.defaults.checks.length > 0) ||
              (targetProjId &&
                releaseConfig.config &&
                (() => {
                  try {
                    const p = resolveProject(releaseConfig.config, targetProjId);
                    return Boolean(p?.checks && p.checks.length > 0);
                  } catch {
                    return false;
                  }
                })()),
          );
          const res = await runEnqueue(
            {
              taskKey: canonicalKey,
              priority:
                flag("--priority") !== undefined
                  ? Number(flag("--priority"))
                  : undefined,
              mode: flag("--mode"),
              route: flag("--route"),
              level: flag("--level"),
              acceptance: flag("--acceptance"),
              releaseNote: flag("--release-note"),
              dependsOn: flag("--depends-on"),
              forceResetBranch: argv.includes("--force-reset-branch"),
              ...(privacyFlag() !== undefined ? { privacy: privacyFlag() } : {}),
              ...(flags("--attach").length ? { attach: flags("--attach") } : {}),
            },
            {
              store,
              cmd: cmdRunner,
              bbCli,
              ctx,
              confirmedProject,
              projectSettled: true,
              workGraphMode: getWorkGraphMode(targetProjId ?? undefined),
              repoRoot: wtCtx.repoRoot,
              mergeBaseBranch: wtCtx.mergeBaseBranch,
              now,
              hasChecksCommands: hasChecks,
              approvalMode: getApprovalMode(targetProjId ?? undefined),
              policy: policyForProject(targetProjId ?? undefined) ?? undefined,
              loadPolicyForProject: (pid) => loadPolicyForProject(pid, false),
              resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
              resolveProjectForRepo,
              log: bb.log,
            },
          );
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `enqueued ${res.task.task_key} (${res.task.route}/${res.task.level}, branch: ${res.task.branch ?? "none"}, status: ${res.task.status})\n`,
              };
        }

        if (cmd === "dequeue") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator dequeue <KEY> ...",
            );
          }
          const taskProjId = recordedTaskProjectId(store, taskKey);
          if (getWorkGraphMode(taskProjId) === "off") {
            throw new OrchestratorError(
              "graph-disabled",
              "управление графом отключено (настройка workGraph: off); установи orchestrator.workGraph в shadow или strict",
            );
          }
          const isOwner = !ctx.threadId && !process.env.BB_THREAD_ID;
          if (!isOwner) {
            throw new OrchestratorError("permission-denied", "owner-only");
          }
          const res = await runDequeue(taskKey, flag("--reason"), {
            store,
            cmd: cmdRunner,
            ctx,
            workGraphMode: getWorkGraphMode(taskProjId),
            repoRoot: await recordedProjectCopy(taskKey, taskProjId),
            log: bb.log,
            now,
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `dequeued ${res.task.task_key} (status: ${res.task.status})\n`,
              };
        }

        if (cmd === "reroute") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator reroute <KEY> --route feature --reason <причина>",
            );
          }
          const taskProjId = recordedTaskProjectId(store, taskKey);
          const callerThreadId = ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
          const routeVal = flag("--route") ?? "";
          const reasonVal = flag("--reason") ?? "";
          const res = await runReroute(
            taskKey,
            routeVal,
            reasonVal,
            callerThreadId,
            {
              store,
              workGraphMode: getWorkGraphMode(taskProjId),
              now,
              notifyOwner: (line) => notifyOwnerLine(line),
              log: bb.log,
            },
          );
          return json
            ? jsonOk({ ok: true, task: res.task })
            : {
                exitCode: 0,
                stdout: `rerouted ${res.task.task_key} (${res.fromRoute} → ${res.task.route}, node: ${res.task.node}, status: ${res.task.status})\n`,
              };
        }

        if (cmd === "defer") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator defer <KEY> --reason <причина>",
            );
          }
          const taskProjId = recordedTaskProjectId(store, taskKey);
          const res = await runDefer(taskKey, flag("--reason"), {
            store,
            ctx,
            workGraphMode: getWorkGraphMode(taskProjId),
            now,
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `deferred ${res.task.task_key} (${res.task.deferred_reason})\n`,
              };
        }

        if (cmd === "recover-spec-amend") {
          const rawTaskKey = positional[1];
          const taskKey = rawTaskKey ? normalizeTaskKey(rawTaskKey) : "";
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator recover-spec-amend <KEY> [--code-tip <sha>] [--json]",
            );
          }
          const body = await runRecoverSpecAmend({
            taskKey,
            codeTip: flag("--code-tip"),
            callerThreadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
            callCwd: ctx.cwd ?? null,
          });
          return json
            ? jsonOk(body)
            : {
                exitCode: 0,
                stdout:
                  `recover-spec-amend ${taskKey}: ${body.outcome}` +
                  `${body.previousPreSpecAmendSha ? `, prev=${body.previousPreSpecAmendSha}` : ""}` +
                  `${body.preSpecAmendSha ? `, pre=${body.preSpecAmendSha}` : ""}\n` +
                  `${body.nextStep}\n` +
                  `${body.nextCommand ? `${body.nextCommand}\n` : ""}`,
              };
        }

        if (cmd === "reject") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator reject <KEY> [--target <t>] --reason <причина>",
            );
          }
          const taskProjId = await settleGraphProject(taskKey, "reject");
          // PLUG-480: caller cwd counts only when its git identity matches the
          // coordinator binding of the task; no process.cwd() fallback.
          const res = await runReject(taskKey, flag("--target"), flag("--reason"), {
            store,
            ctx,
            workGraphMode: getWorkGraphMode(taskProjId),
            now,
            policy: policyForProject(taskProjId),
            cmd: cmdRunner,
            resolveTaskRepoContext: (task) => resolveSpecAmendRecoveryRepoContext(task, taskProjId, ctx.cwd ?? null),
          });
          return json
            ? jsonOk({ ...res, ...(res.nextCommand ? { next_command: res.nextCommand } : {}) })
            : {
                exitCode: 0,
                stdout:
                  `rejected ${res.task.task_key} -> node: ${res.task.node}, status: ${res.task.status}\n` +
                  (res.nextStep ? `${res.nextStep}\n` : ""),
              };
        }

        if (cmd === "resume") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator resume <KEY> [--target <t>]",
            );
          }
          const taskProjId = await settleGraphProject(taskKey, "resume");
          const wtCtx = await resolveWorktreeContext(
            store.getTask(taskKey)?.coordinator_thread_id,
            taskProjId ?? undefined,
            undefined,
          ).catch(() => null);
          const res = await runResume(taskKey, flag("--target"), {
            store,
            ctx,
            workGraphMode: getWorkGraphMode(taskProjId),
            now,
            policy: policyForProject(taskProjId),
            reopen: argv.includes("--reopen"),
            cmd: cmdRunner,
            repoRoot: wtCtx?.repoRoot,
            resolveTaskRepoContext: (task) => resolveSpecAmendRecoveryRepoContext(task, taskProjId, ctx.cwd ?? null),
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `resumed ${res.task.task_key} -> node: ${res.task.node}, status: ${res.task.status}\n`,
              };
        }

        if (cmd === "approve") {
          const taskKey = positional[1];
          if (!taskKey) {
            throw new OrchestratorError(
              "invalid-arguments",
              "укажи ключ задачи: bb orchestrator approve <KEY> [--comment <text>]",
            );
          }
          const taskProjId = await settleGraphProject(taskKey, "approve");
          const wtCtx = await resolveWorktreeContext(
            store.getTask(taskKey)?.coordinator_thread_id,
            taskProjId ?? undefined,
            undefined,
          ).catch(() => null);
          const res = await runApprove(taskKey, flag("--comment"), {
            store,
            ctx,
            workGraphMode: getWorkGraphMode(taskProjId),
            now,
            policy: policyForProject(taskProjId),
            cmd: cmdRunner,
            repoRoot: wtCtx?.repoRoot,
            resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
            log: bb.log,
            resolveTaskRepoContext: (task) => resolveSpecAmendRecoveryRepoContext(task, taskProjId, ctx.cwd ?? null),
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `approved ${res.task.task_key} -> node: ${res.task.node}, status: ${res.task.status}\n`,
              };
        }

        if (cmd === "release-note") {
          const taskKey = positional[1];
          const note = positional[2];
          if (!taskKey || !note) {
            throw new OrchestratorError(
              "invalid-arguments",
              'укажи ключ и заметку: bb orchestrator release-note <KEY> "<заметка>"',
            );
          }
          const taskProjId = recordedTaskProjectId(store, taskKey);
          const res = await runReleaseNote(taskKey, note, {
            store,
            ctx,
            workGraphMode: getWorkGraphMode(taskProjId),
            now,
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `release note recorded for ${res.task.task_key}\n`,
              };
        }

        if (cmd === "shadow-report") {
          // §32.5.5 (PLUG-398): первым шагом — синхронизация §32.5.4
          // (пишет только строки shadow:sync), затем отчёт.
          const sinceRaw = flag("--since");
          let since: number | undefined;
          if (sinceRaw !== undefined) {
            since = Date.parse(sinceRaw);
            if (!Number.isFinite(since)) {
              throw new OrchestratorError(
                "invalid-arguments",
                `shadow-report: --since ожидает дату ISO-8601, получено ${sinceRaw}`,
              );
            }
          }
          // §32.5.5 п. 1: окно по умолчанию — от метки стартовой сверки;
          // нет метки — фиксируем её сейчас (с разовой синхронизацией), а не
          // берём since = 0 с историей до выкладки §32.5.
          await ensureShadowReconcileStarted(store, {
            getMode: getWorkGraphMode,
            getTrackerStatus,
            getTrackerStatuses,
            now,
            log: bb.log,
          });
          const sync = await runShadowSync(false);
          const report = buildShadowReport(store, {
            since,
            projectId: flag("--project") ?? null,
            now: now(),
            getMode: getWorkGraphMode,
            overrides: parseWorkGraphOverrides(currentSettings.workGraphProjects),
            synced: sync.synced,
          });
          return json
            ? jsonOk({ ok: true, ...report })
            : { exitCode: 0, stdout: formatShadowReport(report) };
        }

        if (cmd === "run-queue") {
          await expireWorkGraphOverrides();
          const res = await runRunQueue({
            store,
            policy: policyLoad.policy,
            routePolicy: currentRoutePolicy,
            loadPolicyForProject: (pid) => loadPolicyForProject(pid, false),
            warnedInvalidProjects: getRunQueueWarnedInvalidProjects(),
            projectMaxActiveTasks: (pid) =>
              pid ? getParsedProjectConfigs().projects.get(pid)?.load.maxActiveTasks : undefined,
            getThread: async (threadId) => {
              try {
                const t = (await bb.sdk.threads.get({ threadId })) as {
                  status?: string;
                };
                return { status: t.status };
              } catch {
                return null;
              }
            },
            stopThread: async (threadId) => {
              await bb.sdk.threads.stop({ threadId });
            },
            workGraphMode: getWorkGraphMode(),
            workGraphProjects: getWorkGraphProjectsMap(),
            getWorkGraphMode: getWorkGraphMode,
            maxActiveTasks: getMaxActiveTasks(),
            repoRoot: ctx.cwd || process.cwd(),
            getTrackerStatus,
            getTrackerStatuses,
            forceShadowEval: true,
            shadowEvalMemo,
            now,
            cmd: cmdRunner,
            bbCli,
            publicEgress: publicEgressRuntime,
            t,
            resolveProject: (pid: string) => releaseConfig.config ? resolveProject(releaseConfig.config, pid) : null,
            resolveProjectForRepo,
            approvalMode: getApprovalMode() ?? undefined,
            approvalModeForProject: (pid) => getApprovalMode(pid),
            requestOwnerGateInteraction,
            log: bb.log,
            resolveTaskRepoContext: async (task) => {
              try {
                return await resolveWorktreeContext(
                  task.coordinator_thread_id || undefined,
                  task.project_id || undefined,
                  task.project_id ? undefined : (ctx.cwd || process.cwd()),
                );
              } catch {
                return null;
              }
            },
          });
          return json
            ? jsonOk(res)
            : {
                exitCode: 0,
                stdout: `run-queue: active=${res.activeCount} queued=${res.queuedCount} ready=${res.readyCount}\n`,
              };
        }

        if (cmd === "pool") {
          const sub = positional[1] ?? "status";
          if (sub === "status") {
            const snap = workerPoolHealth.getStatusSnapshot();
            if (json) return jsonOk({ ok: true, ...snap });
            const lines: string[] = [
              t("pool.status.header", {
                enabled: String(snap.enabled),
                transport: snap.sdkTransportAvailable ? "bb.host" : "unavailable",
                queue: String(snap.queueDepth),
              }),
            ];
            if (snap.pendingSettingsApproval.length > 0) {
              lines.push(
                `  pendingApproval: ${snap.pendingSettingsApproval.join(", ")}`,
              );
            }
            if (snap.allowedProjects.length > 0) {
              lines.push(`  allowedProjects: ${snap.allowedProjects.join(", ")}`);
            }
            for (const err of snap.errors) {
              lines.push(`  warning: ${err}`);
            }
            if (snap.nodes.length === 0) {
              lines.push(`  ${snap.enabled ? t("pool.noNodes") : t("pool.disabled")}`);
            } else {
              for (const n of snap.nodes) {
                const shortBoot = n.sandboxBootId
                  ? n.sandboxBootId.slice(0, 16)
                  : "-";
                lines.push(
                  `  ${n.id} state=${n.state} rtt=${n.rttMs ?? "-"}ms ` +
                    `hbAge=${n.heartbeatAgeMs ?? "-"}ms ram=${n.freeRamMb ?? "-"}MiB ` +
                    `disk=${n.effectiveFreeDiskMb ?? "-"}MiB ` +
                    `checks=${n.checkSlots.active}/${n.checkSlots.max} ` +
                    `deleg=${n.delegateSlots.active}/${n.delegateSlots.max} ` +
                    `boot=${shortBoot}` +
                    (n.cooldownRemainingMs > 0
                      ? ` cooldown=${n.cooldownRemainingMs}ms(step=${n.cooldownStep},pings=${n.consecutiveHealthyPings})`
                      : "") +
                    (n.lastError ? ` err=${n.lastError}` : ""),
                );
              }
            }
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          }
          if (sub === "ping") {
            const nodeId = flag("--node");
            const snap = workerPoolHealth.getStatusSnapshot();
            if (!nodeId && !snap.enabled) {
              return json
                ? jsonOk({ ok: true, enabled: false, results: [] })
                : { exitCode: 0, stdout: t("pool.disabled") + "\n" };
            }
            let results;
            try {
              results = await workerPoolHealth.pingAll(nodeId);
            } catch (err) {
              if ((err as { code?: string })?.code === "worker-node-not-found") {
                throw new OrchestratorError(
                  "worker-node-not-found",
                  t("pool.nodeNotFound", { id: nodeId ?? "" }),
                );
              }
              throw err;
            }
            const allOk = results.every((r) => r.ok);
            if (json) {
              return {
                exitCode: allOk ? 0 : 1,
                stdout:
                  JSON.stringify({ ok: allOk, enabled: snap.enabled, results }, null, 2) +
                  "\n",
              };
            }
            const lines = [t("pool.ping.header")];
            if (results.length === 0) {
              lines.push(`  ${t("pool.noNodes")}`);
            } else {
              for (const r of results) {
                lines.push(
                  `  ${r.id} ok=${r.ok} state=${r.state} rtt=${r.rttMs ?? "-"}ms ` +
                    `ram=${r.freeRamMb ?? "-"}MiB disk=${r.effectiveFreeDiskMb ?? "-"}MiB` +
                    (r.error ? ` err=${r.error}` : ""),
                );
              }
            }
            return { exitCode: allOk ? 0 : 1, stdout: lines.join("\n") + "\n" };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            "usage: bb orchestrator pool <status|ping [--node <id>]> [--json]",
          );
        }

        // §48.3 п.5: служебные подкоманды сценария самоперезагрузки (вне enqueue и такта насоса).
        // Заметка архитектора №3: сценарий автоматизации исполняется без треда — вызов из треда агента запрещён.
        if (cmd === "self-reload") {
          const isAgentThread = Boolean(ctx.threadId);
          if (isAgentThread) {
            throw new OrchestratorError(
              "permission-denied",
              "self-reload is an internal service command and cannot be called from an agent thread",
            );
          }
          const sub = positional[1];
          const runId = positional[2] ?? "";
          if (sub === "claim") {
            const res = handleSelfReloadClaim(releaseDeps, runId);
            if (json) return jsonOk({ ok: true, ...res });
            const lines = [res.status, ...res.coordinators];
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          }
          if (sub === "defer") {
            const res = handleSelfReloadDefer(releaseDeps, runId);
            if (json) return jsonOk({ ok: true, ...res });
            return { exitCode: 0, stdout: `${res.status}\n` };
          }
          if (sub === "finish") {
            const rcRaw = positional[3];
            const rc = rcRaw !== undefined ? Number(rcRaw) : 1;
            const res = handleSelfReloadFinish(
              releaseDeps,
              runId,
              Number.isFinite(rc) ? rc : 1,
            );
            if (json) return jsonOk({ ok: true, ...res });
            return { exitCode: 0, stdout: `${res.status}\n` };
          }
          throw new OrchestratorError(
            "invalid-arguments",
            "usage: bb orchestrator self-reload <claim|defer|finish> <runId> [rc] [--json]",
          );
        }

        throw new OrchestratorError(
          "invalid-arguments",
          t("cli.unknownSub", { cmd: cmd ?? "" }),
          t("cli.commandsHint"),
        );
      } catch (e) {
        return fail(json, e);
      }
    },
  });

  bb.onDispose(() => {
    pluginDisposed = true;
    for (const request of settingCardRequests.values()) clearTimeout(request.graceTimer);
    unsubscribeNodeHealthy();
    workerPoolHealth.stopPolling();
    void publicEgressRuntime.stop().catch(() => {});
    void watchdog.stopAllRemoteLeases().catch(() => {});
    void watchdog.stopAllRemoteCheckpoints().catch(() => {});
    bb.log.info("bb-plugin-orchestrator disposed");
    // §48.5 п.1: сброс interaction_id в onDispose выполняет только экземпляр,
    // чья служба стартовала — отброшенный кандидат чужие вопросы не трогает.
    if (!serviceEverStarted) return;
    try {
      const waiting = store.listWaitingApprovalTasks();
      for (const wt of waiting) {
        if (wt.interaction_id) {
          store.transitionTask({
            taskKey: wt.task_key,
            expectedNode: "owner_gate",
            expectedStatus: "waiting_approval",
            toNode: "owner_gate",
            toStatus: "waiting_approval",
            actor: "orchestrator",
            reason: "gate-timeout: plugin-disposed",
            updates: { interaction_id: null },
          });
        }
      }
    } catch {}
  });

  return {
    settings,
    store,
    workerPoolHealth,
    watchdog,
    coordinatorRebinder,
    coordinatorHold,
    keepAliveService,
    instanceId: orchInstanceId,
    instanceState,
  };
  } catch (err) {
    unregisterLiveInstance(orchInstanceId);
    throw err;
  }
}

export default async function plugin(bb: BbPluginApi) {
  await createPlugin(bb);
}

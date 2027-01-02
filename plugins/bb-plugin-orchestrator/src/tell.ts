/**
 * orchestrator §39 (r34.43, PLUG-510, ADR-0068): first-class inter-agent
 * messaging channel `orchestrator_tell` / `bb orchestrator tell` between local
 * root `architect` and `orchestrator` roles within the same project, with lazy
 * auto-creation of a visible root coordinator on the first real transfer.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PresetShowResponse } from "./delegate.js";
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import {
  canonicalPresetName,
  coordinatorFailoverTrusted,
  parsePolicy,
  type Policy,
} from "./policy.js";
import {
  parseProjectConfigs,
  policyLoadRefusalError,
  resolveProjectPolicyFromParsed,
} from "./project-config.js";
import type { CustomizableRoleId } from "./roles.js";
import type { DelegationStore } from "./store.js";

export type TellRole = "orchestrator" | "architect";

/** §39.2 п.2 (r34.98, PLUG-667): spawn args derived directly from the BB plugin SDK. */
export type TellSpawnArgs = Extract<
  Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0],
  { prompt: string }
>;
export type TellSpawnEnvironment = TellSpawnArgs["environment"];

export type CoordinatorPresetData = NonNullable<PresetShowResponse["preset"]>;

export interface TellPolicySettings {
  rawPolicy?: string | null;
  rawProjectConfigs?: string | null;
  handoffPath?: string;
  approvalMode?: "auto" | "manual" | null;
  globalRoleTexts?: Partial<Record<CustomizableRoleId, string>>;
}

export interface TellInput {
  callerThreadId?: string | null;
  targetRole: TellRole;
  message: string;
  targetThreadId?: string | null;
}

export interface TellThreadDto {
  id: string;
  projectId?: string | null;
  status?: string | null;
  queuedMessageCount?: number | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
  visibility?: string | null;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originPluginId?: string | null;
  providerId?: string | null;
}

export interface TellThreadsApi {
  get(args: { threadId: string }): Promise<TellThreadDto>;
  send(args: {
    threadId: string;
    mode?: "queue-if-active" | "send-now" | "queue";
    input: Array<{ type: "text"; text: string; mentions: never[] }>;
  }): Promise<unknown>;
  spawn(args: TellSpawnArgs): Promise<{ id: string }>;
  defaultExecutionOptions?(args: { threadId: string }): Promise<{
    model?: string | null;
    reasoningLevel?: string | null;
  } | null>;
  updatePluginMetadata?(args: {
    threadId: string;
    pluginId?: string;
    set?: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface TellDeps {
  store: DelegationStore;
  threads: TellThreadsApi;
  t?: T;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isShadowProject?: (projectId: string | null) => boolean;
  onCoordinatorAction?: (threadId: string) => void;
  coordinatorCreateLocks?: Map<string, Promise<unknown>>;
  /** §36.4а HANDOFF п.3 (PLUG-564): HANDOFF reminder for orchestrator/architect. */
  handoffReminder?: (threadId: string, text: string) => { text: string; accepted: (at?: number) => void };
  /** §39.2 п.2 (r34.98, PLUG-667): raw policy/projectConfigs read structurally without preset catalog. */
  readPolicySettings?: () => TellPolicySettings;
  /** §39.2 п.2 (r34.98, PLUG-667): reads `bb tasks preset show <presetName> --json` (15 s timeout). */
  resolveCoordinatorPreset?: (
    projectId: string,
    presetName: string,
  ) => Promise<CoordinatorPresetData | null | undefined>;
  /** §39.2 п.2 (r34.98, PLUG-667): default machine fallback for `environmentKind: "new-worktree"`. */
  primaryHostId?: () => Promise<string | null | undefined>;
}

export interface TellResult {
  ok: true;
  targetThreadId: string;
  targetRole: TellRole;
  created: boolean;
  status: string;
}

/** §39.2 п.2: per-project in-memory serialization lock for lazy coordinator spawn. */
export const coordinatorCreateLocks = new Map<string, Promise<unknown>>();

const WAKE_VERIFY_RETRIES = 2;
const WAKE_VERIFY_DELAY_MS = 40;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * §39.1 п.4: validates tell message body — rejects empty, whitespace-only,
 * single-character garbage, and bare dashes (`"-"`, `"--"`).
 */
export function validateTellMessage(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    trimmed.length === 0 ||
    trimmed === "-" ||
    trimmed === "--" ||
    trimmed.length < 2
  ) {
    throw new OrchestratorError(
      "invalid-message",
      "tell message must be at least 2 non-whitespace characters and cannot be '-' or '--'",
    );
  }
  return trimmed;
}

function isTellRole(value: unknown): value is TellRole {
  return value === "orchestrator" || value === "architect";
}

/** Local root tell role check (no delegated workers, no helpers). */
function resolveLocalTellRole(
  store: DelegationStore,
  threadId: string,
): TellRole | null {
  const row = store.threadRole(threadId);
  if (!row || !isTellRole(row.role)) return null;
  if (row.source === "delegate") return null;
  if (store.byThreadId(threadId) != null) return null;
  if (store.helperByThreadId(threadId) != null) return null;
  return row.role;
}

/** Live visible root DTO predicate (allows auto-spawned root coordinators). */
function isLiveRootTellDto(
  dto: TellThreadDto | null | undefined,
): dto is TellThreadDto {
  if (!dto) return false;
  return (
    dto.archivedAt == null &&
    dto.deletedAt == null &&
    dto.visibility !== "hidden" &&
    dto.parentThreadId == null &&
    dto.sourceThreadId == null
  );
}

function isWakeConfirmed(dto: TellThreadDto | null | undefined): boolean {
  if (!dto || dto.archivedAt != null || dto.deletedAt != null) return false;
  return (
    dto.status === "active" ||
    dto.status === "starting" ||
    (dto.queuedMessageCount ?? 0) > 0
  );
}

function isTransientWakeState(dto: TellThreadDto | null | undefined): boolean {
  if (!dto || dto.archivedAt != null || dto.deletedAt != null) return false;
  return (
    dto.status === "pending" ||
    (dto.status === "idle" && (dto.queuedMessageCount ?? 0) === 0)
  );
}

function sendResultIndicatesRefusal(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as { ok?: unknown; delivery?: unknown };
  if (obj.ok === false) return true;
  if (
    typeof obj.delivery === "string" &&
    obj.delivery !== "sent" &&
    obj.delivery !== "queued"
  ) {
    return true;
  }
  return false;
}

async function withProjectCreateLock<R>(
  locks: Map<string, Promise<unknown>>,
  projectId: string,
  fn: () => Promise<R>,
): Promise<R> {
  const prev = locks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(
    () => gate,
    () => gate,
  );
  locks.set(projectId, next);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(projectId) === next) {
      locks.delete(projectId);
    }
  }
}

type TellPermissionMode = "full" | "auto" | "accept-edits";

function parseTellPermissionMode(
  raw: string | null | undefined,
): TellPermissionMode | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "full";
  if (trimmed === "full" || trimmed === "auto" || trimmed === "accept-edits") {
    return trimmed;
  }
  return null;
}

function isPlainRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/**
 * §39.2 п.2 (r34.98, PLUG-667): structural resolution of `(rawPolicy, rawProjectConfigs)`
 * without preset catalog and bypassing `presetCheckedProjectConfigs`.
 * Returns the effective project policy, or `null` for Branch B, or throws
 * `policy-invalid` / `project-policy-invalid` strictly per the 7-row table.
 */
function resolveTellEffectivePolicy(
  settings: TellPolicySettings,
  projectId: string,
  t: T,
): Policy | null {
  const rawPolicy = settings.rawPolicy ?? "";
  const rawProjectConfigs = settings.rawProjectConfigs ?? "";
  const globalLoad = parsePolicy(rawPolicy, undefined, undefined, t);
  const parsed = parseProjectConfigs(rawProjectConfigs, globalLoad, {
    globalRawText: rawPolicy,
    t,
    handoffPath: settings.handoffPath,
    approvalMode: settings.approvalMode,
    globalRoleTexts: settings.globalRoleTexts,
  });

  // Row 1: non-empty rawPolicy
  if (rawPolicy.trim() !== "") {
    const effLoad = resolveProjectPolicyFromParsed(parsed, projectId);
    if (effLoad.policy) return effLoad.policy;
    throw policyLoadRefusalError(effLoad, t);
  }

  // Row 2: empty rawPolicy + empty or "{}" projectConfigs
  if (parsed.valid && !parsed.hasAnyLayer) {
    return null;
  }

  // Row 3: empty rawPolicy + broken JSON or non-object projectConfigs
  if (!parsed.valid && parsed.jsonError) {
    throw policyLoadRefusalError(
      {
        errors: [parsed.jsonError],
        projectId,
        source: "project",
      },
      t,
    );
  }

  const rawLayer = Object.prototype.hasOwnProperty.call(
    parsed.rawDict,
    projectId,
  )
    ? parsed.rawDict[projectId]
    : undefined;

  // Row 4: empty rawPolicy + no layer for callerProjectId
  if (rawLayer === undefined) {
    return null;
  }

  // Row 5: empty rawPolicy + non-object layer for callerProjectId (including null)
  if (!isPlainRecord(rawLayer)) {
    throw policyLoadRefusalError(
      {
        errors: [
          {
            path: `projectConfigs.${projectId}`,
            message:
              rawLayer === null
                ? t("pol.projectNullNotAllowed")
                : t("pol.notObject"),
          },
        ],
        projectId,
        source: "project",
      },
      t,
    );
  }

  // Row 6: empty rawPolicy + empty `{}` layer for callerProjectId
  if (Object.keys(rawLayer).length === 0) {
    return null;
  }

  // Row 7: empty rawPolicy + non-empty layer for callerProjectId
  throw policyLoadRefusalError(
    {
      errors: globalLoad.errors,
      projectId,
      source: "global",
    },
    t,
  );
}

interface TellLaunchConfig {
  environment: TellSpawnEnvironment;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  serviceTier?: string;
  permissionMode: TellPermissionMode;
  instructions?: string;
  presetName: string | null;
}

/**
 * §39: single entry point for MCP `orchestrator_tell` and CLI `bb orchestrator tell`.
 */
export async function runOrchestratorTell(
  input: TellInput,
  deps: TellDeps,
): Promise<TellResult> {
  const t = deps.t ?? T_RU;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const locks = deps.coordinatorCreateLocks ?? coordinatorCreateLocks;

  // 1. Caller identity & RBAC (§39.1 п.3)
  const callerThreadId = input.callerThreadId?.trim() ?? "";
  if (!callerThreadId) {
    throw new OrchestratorError(
      "caller-unknown",
      "orchestrator_tell requires caller threadId",
    );
  }
  const callerRole = resolveLocalTellRole(deps.store, callerThreadId);
  if (!callerRole) {
    const actual = deps.store.threadRole(callerThreadId)?.role ?? "none";
    throw new OrchestratorError(
      "permission-denied",
      `orchestrator_tell is allowed only for local root architect or orchestrator roles (got ${actual})`,
    );
  }
  if (!isTellRole(input.targetRole)) {
    throw new OrchestratorError(
      "invalid-args",
      `invalid targetRole: expected "orchestrator" or "architect"`,
    );
  }

  // 2. Message validation (§39.1 п.4)
  const trimmedMessage = validateTellMessage(input.message);

  // 3. Explicit self-target early check
  const explicitTargetId = input.targetThreadId?.trim() || undefined;
  if (explicitTargetId && explicitTargetId === callerThreadId) {
    throw new OrchestratorError(
      "self-target",
      "orchestrator_tell cannot send a message to the caller's own thread",
    );
  }

  // 4. Resolve caller project (§39.1 п.3)
  let callerDto: TellThreadDto | null = null;
  try {
    callerDto = await deps.threads.get({ threadId: callerThreadId });
  } catch {
    callerDto = null;
  }
  const callerProjectId = callerDto?.projectId?.trim() ?? "";
  if (!callerDto || !callerProjectId) {
    throw new OrchestratorError(
      "project-unknown",
      `cannot determine projectId for caller thread ${callerThreadId}`,
    );
  }

  const formattedMessage = `[orchestrator:tell from=@thread:${callerThreadId} role=${callerRole}]\n\n${trimmedMessage}`;

  // Helper: auto-search live visible root peer in callerProjectId (§39.2 п.1)
  const findLivePeerInProject = async (): Promise<string | undefined> => {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (id: string | null | undefined): void => {
      const clean = id?.trim();
      if (!clean || clean === callerThreadId || seen.has(clean)) return;
      if (resolveLocalTellRole(deps.store, clean) !== input.targetRole) return;
      // §59.3 п.4: an unconfirmed failover successor owns no work yet.
      if (deps.store.pendingFailoverSource(clean) != null) return;
      seen.add(clean);
      candidates.push(clean);
    };

    const lastOwner = deps.store.metaGet("last_owner_thread_id")?.trim() || "";
    if (lastOwner && deps.store.isRoleDetached(lastOwner)) {
      deps.store.metaDelete("last_owner_thread_id");
      deps.store.metaDelete("last_owner_message_at");
    } else {
      addCandidate(lastOwner);
    }

    if (input.targetRole === "orchestrator") {
      for (const id of deps.store.alertActiveCoordinatorThreadIds({
        projectId: callerProjectId,
        now: now(),
        isShadowProject: deps.isShadowProject,
      })) {
        addCandidate(id);
      }
      for (const id of deps.store.orchestratorThreadIds()) {
        addCandidate(id);
      }
    } else {
      const rows = deps.store
        .listThreadRoles({ role: "architect" })
        .slice()
        .sort((a, b) => (b.decided_at ?? 0) - (a.decided_at ?? 0));
      for (const row of rows) {
        addCandidate(row.thread_id);
      }
    }

    for (const candidateId of candidates) {
      let dto: TellThreadDto | null = null;
      try {
        dto = await deps.threads.get({ threadId: candidateId });
      } catch {
        continue;
      }
      if (isLiveRootTellDto(dto) && dto.projectId === callerProjectId) {
        return candidateId;
      }
    }
    return undefined;
  };

  // 5. Target resolution + lazy auto-creation (§39.2)
  let targetThreadId: string;
  let created = false;
  let createdPreset: string | null | undefined;

  if (explicitTargetId) {
    let targetDto: TellThreadDto | null = null;
    try {
      targetDto = await deps.threads.get({ threadId: explicitTargetId });
    } catch {
      targetDto = null;
    }
    if (!isLiveRootTellDto(targetDto)) {
      throw new OrchestratorError(
        "target-not-live",
        `target thread ${explicitTargetId} is missing, archived, deleted, hidden, or not a root thread`,
      );
    }
    if (targetDto.projectId !== callerProjectId) {
      throw new OrchestratorError(
        "project-mismatch",
        `target thread ${explicitTargetId} belongs to a different project`,
      );
    }
    if (resolveLocalTellRole(deps.store, explicitTargetId) !== input.targetRole) {
      throw new OrchestratorError(
        "role-mismatch",
        `target thread ${explicitTargetId} does not have local root role ${input.targetRole}`,
      );
    }
    targetThreadId = explicitTargetId;
  } else {
    const existing = await findLivePeerInProject();
    if (existing) {
      targetThreadId = existing;
    } else if (callerRole === "architect" && input.targetRole === "orchestrator") {
      const resolved = await withProjectCreateLock(
        locks,
        callerProjectId,
        async (): Promise<{
          targetThreadId: string;
          created: boolean;
          preset?: string | null;
        }> => {
          const rechecked = await findLivePeerInProject();
          if (rechecked) {
            return { targetThreadId: rechecked, created: false };
          }

          const policySettings = deps.readPolicySettings
            ? deps.readPolicySettings()
            : {};
          const effectivePolicy = resolveTellEffectivePolicy(
            policySettings,
            callerProjectId,
            t,
          );

          let launch: TellLaunchConfig;
          if (effectivePolicy?.coordinatorPreset) {
            // Branch A: configured coordinatorPreset (§39.2 п.2)
            const presetName = canonicalPresetName(
              effectivePolicy.coordinatorPreset,
              effectivePolicy,
            );
            if (!deps.resolveCoordinatorPreset) {
              throw new OrchestratorError(
                "coordinator-preset-missing",
                `coordinator preset "${presetName}" cannot be resolved: preset reader is unavailable`,
              );
            }
            let preset: CoordinatorPresetData | null | undefined;
            try {
              preset = await deps.resolveCoordinatorPreset(
                callerProjectId,
                presetName,
              );
            } catch (e) {
              const reason = e instanceof Error ? e.message : String(e);
              throw new OrchestratorError(
                "coordinator-preset-missing",
                `coordinator preset "${presetName}" failed to load: ${reason}`,
              );
            }
            if (!preset) {
              throw new OrchestratorError(
                "coordinator-preset-missing",
                `coordinator preset "${presetName}" was not found`,
              );
            }
            const providerId =
              typeof preset.providerId === "string"
                ? preset.providerId.trim()
                : "";
            if (!providerId) {
              throw new OrchestratorError(
                "coordinator-preset-missing",
                `coordinator preset "${presetName}" has no providerId`,
              );
            }
            const permissionMode = parseTellPermissionMode(
              preset.permissionMode,
            );
            if (!permissionMode) {
              throw new OrchestratorError(
                "coordinator-preset-missing",
                `coordinator preset "${presetName}" has unsupported permissionMode "${preset.permissionMode}"`,
              );
            }
            const envKindRaw =
              typeof preset.environmentKind === "string"
                ? preset.environmentKind.trim()
                : "";
            if (
              envKindRaw !== "" &&
              envKindRaw !== "project-default" &&
              envKindRaw !== "new-worktree" &&
              envKindRaw !== "personal"
            ) {
              throw new OrchestratorError(
                "coordinator-preset-missing",
                `coordinator preset "${presetName}" has unsupported environmentKind "${envKindRaw}"`,
              );
            }
            if (
              !coordinatorFailoverTrusted(providerId, effectivePolicy.routes)
            ) {
              throw new OrchestratorError(
                "coordinator-preset-untrusted",
                `coordinator preset "${presetName}" uses public provider "${providerId}": coordinator on a public provider is forbidden`,
              );
            }

            let environment: TellSpawnEnvironment;
            if (!envKindRaw || envKindRaw === "project-default") {
              environment = { type: "project-default" };
            } else if (envKindRaw === "new-worktree") {
              let hostId =
                typeof preset.machineId === "string"
                  ? preset.machineId.trim()
                  : "";
              if (!hostId && deps.primaryHostId) {
                hostId =
                  (await deps.primaryHostId().catch(() => ""))?.trim() || "";
              }
              const baseBranchName =
                typeof preset.baseBranch === "string"
                  ? preset.baseBranch.trim()
                  : "";
              environment = {
                type: "host",
                ...(hostId ? { hostId } : {}),
                workspace: {
                  type: "managed-worktree",
                  baseBranch: baseBranchName
                    ? { kind: "named", name: baseBranchName }
                    : { kind: "default" },
                },
              };
            } else {
              const hostId =
                typeof preset.machineId === "string"
                  ? preset.machineId.trim()
                  : "";
              environment = {
                type: "host",
                ...(hostId ? { hostId } : {}),
                workspace: { type: "personal" },
              };
            }

            const model =
              typeof preset.modelId === "string" && preset.modelId.trim()
                ? preset.modelId.trim()
                : undefined;
            const reasoningLevel =
              typeof preset.reasoningLevel === "string" &&
              preset.reasoningLevel.trim()
                ? preset.reasoningLevel.trim()
                : undefined;
            const serviceTier =
              typeof preset.serviceTier === "string" &&
              preset.serviceTier.trim()
                ? preset.serviceTier.trim()
                : undefined;
            const instructions =
              typeof preset.instructions === "string" &&
              preset.instructions.trim()
                ? preset.instructions.trim()
                : undefined;

            launch = {
              environment,
              providerId,
              ...(model ? { model } : {}),
              ...(reasoningLevel ? { reasoningLevel } : {}),
              ...(serviceTier ? { serviceTier } : {}),
              permissionMode,
              ...(instructions ? { instructions } : {}),
              presetName,
            };
          } else {
            // Branch B: no coordinatorPreset (§39.2 п.2)
            const callerProviderId = callerDto?.providerId?.trim() || "";
            if (
              callerProviderId &&
              !coordinatorFailoverTrusted(
                callerProviderId,
                effectivePolicy?.routes ?? {},
              )
            ) {
              throw new OrchestratorError(
                "coordinator-preset-untrusted",
                `caller provider "${callerProviderId}" is public and cannot be inherited for an auto-created coordinator; configure policy.coordinatorPreset with a trusted provider`,
              );
            }
            const callerOpts = await deps.threads
              .defaultExecutionOptions?.({ threadId: callerThreadId })
              .catch(() => null);
            const model =
              typeof callerOpts?.model === "string" && callerOpts.model.trim()
                ? callerOpts.model.trim()
                : undefined;
            const reasoningLevel =
              typeof callerOpts?.reasoningLevel === "string" &&
              callerOpts.reasoningLevel.trim()
                ? callerOpts.reasoningLevel.trim()
                : undefined;
            launch = {
              environment: { type: "project-default" },
              ...(callerProviderId ? { providerId: callerProviderId } : {}),
              ...(model ? { model } : {}),
              ...(reasoningLevel ? { reasoningLevel } : {}),
              permissionMode: "full",
              presetName: null,
            };
          }

          const title = t("tell.coordinatorTitle");
          const spawned = await deps.threads.spawn({
            projectId: callerProjectId,
            title,
            visibility: "visible",
            environment: launch.environment,
            prompt: launch.instructions
              ? `${formattedMessage}\n\n${launch.instructions}`
              : formattedMessage,
            ...(launch.providerId ? { providerId: launch.providerId } : {}),
            ...(launch.model ? { model: launch.model } : {}),
            ...(launch.reasoningLevel
              ? { reasoningLevel: launch.reasoningLevel }
              : {}),
            ...(launch.serviceTier ? { serviceTier: launch.serviceTier } : {}),
            permissionMode: launch.permissionMode,
          });
          // §39.2 Trap B/C: source = "owner" satisfies SQLite CHECK without migration
          deps.store.setThreadRole(spawned.id, "orchestrator", "owner");
          await deps.threads
            .updatePluginMetadata?.({
              threadId: spawned.id,
              pluginId: "orchestrator",
              set: { role: "orchestrator" },
            })
            .catch(() => {});
          return {
            targetThreadId: spawned.id,
            created: true,
            preset: launch.presetName,
          };
        },
      );
      targetThreadId = resolved.targetThreadId;
      created = resolved.created;
      createdPreset = resolved.preset;
    } else {
      throw new OrchestratorError(
        "target-not-found",
        `no live visible root ${input.targetRole} thread found in project ${callerProjectId}`,
      );
    }
  }

  if (targetThreadId === callerThreadId) {
    throw new OrchestratorError(
      "self-target",
      "orchestrator_tell cannot send a message to the caller's own thread",
    );
  }

  // 6. Delivery to existing thread (§39.3 п.2; spawn already delivered prompt)
  let sendRefused = false;
  if (!created) {
    // §36.4а HANDOFF п.3 (PLUG-564): reminder line for orchestrator/architect.
    const decorated = deps.handoffReminder
      ? deps.handoffReminder(targetThreadId, formattedMessage)
      : { text: formattedMessage, accepted: () => {} };
    const sendRes = await deps.threads.send({
      threadId: targetThreadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: decorated.text, mentions: [] }],
    });
    sendRefused = sendResultIndicatesRefusal(sendRes);
    if (!sendRefused) decorated.accepted();
  }

  // 7. Wake / queue verification (§39.3 п.3)
  let after: TellThreadDto | null = null;
  for (let attempt = 0; attempt <= WAKE_VERIFY_RETRIES; attempt++) {
    try {
      after = await deps.threads.get({ threadId: targetThreadId });
    } catch {
      after = null;
    }
    if (!sendRefused && isWakeConfirmed(after)) break;
    if (attempt < WAKE_VERIFY_RETRIES && !sendRefused && isTransientWakeState(after)) {
      await sleep(WAKE_VERIFY_DELAY_MS);
      continue;
    }
    break;
  }

  if (sendRefused || !isWakeConfirmed(after)) {
    const st = after?.status ?? "unknown";
    const q = after?.queuedMessageCount ?? 0;
    throw new OrchestratorError(
      "tell-wake-failed",
      `target thread ${targetThreadId} did not wake or queue the message (status=${st}, queued=${q})`,
    );
  }

  const finalStatus = after?.status ?? "active";
  const at = now();
  deps.store.recordTaskEvent(
    "orchestrator.tell",
    {
      fromThreadId: callerThreadId,
      fromRole: callerRole,
      targetThreadId,
      targetRole: input.targetRole,
      projectId: callerProjectId,
      created,
      ...(created ? { preset: createdPreset ?? null } : {}),
      status: finalStatus,
    },
    at,
  );
  if (callerRole === "orchestrator") {
    deps.onCoordinatorAction?.(callerThreadId);
  }

  return {
    ok: true,
    targetThreadId,
    targetRole: input.targetRole,
    created,
    status: finalStatus,
  };
}

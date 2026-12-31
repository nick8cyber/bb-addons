/**
 * Helpers (spec §19.1–§19.6, r33): plugin-created worker threads — a
 * hidden child of the caller, running in the caller's OWN environment
 * (`{type:"reuse"}`), supervised by the watchdog, with the result
 * delivered by BB's parent notifications. No tracker task is created
 * or attached; the helper role is fixed (`helper`).
 *
 * Caller authorization (§19.1): a root `orchestrator`, a root
 * `executor`, a delegation's running executor thread, or a fork/side
 * chat inheriting one of those roles through `sourceThreadId`. Every
 * other caller (a helper itself, `none`, auditor, a role-less thread)
 * gets a stable refusal code; manual `bb thread spawn`/`bb tasks
 * dispatch` children are refused by the §19.5 hook gate instead.
 */

import { OrchestratorError } from "./errors.js";
import { DEVIN_PRESET_CONTRACT, assertDevinPreset } from "./devin-preset.js";
import {
  canonicalQuotaGroup,
  canonicalRouteName,
  findRoute,
  resolvePolicyRoute,
  levelRole,
  pickVerifiedRoute,
  quotaGroupOf,
  routeNameChain,
  samePreset,
  type Policy,
  type PolicyLoad,
  type PolicyRoute,
} from "./policy.js";
import {
  firstResponseWindowSeconds,
  isResponseEvent,
} from "./first-response.js";
import { eventCategory, eventHttpStatus, rejectedStartVerdict } from "./turn-tail.js";
import { isEmptyBalance } from "./quota-hold.js";
import {
  delegationEffectiveProjectId,
  policyLoadRefusalError,
  type ProjectPolicyLoad,
} from "./project-config.js";
import { NO_ROLE, isRoleId } from "./roles.js";
import {
  quotaGroupsOfRow,
  finishLaunchInputs,
  rowLaunchTouch,
  rowPrepareLaunchInputs,
  type SpawnThreadArgs,
} from "./delegate.js";
import type { CmdRunner } from "./cmd.js";
import type {
  DelegationRow,
  DelegationStore,
  HelperRow,
} from "./store.js";
import type { T } from "./i18n/index.js";
import { zeroLeakGate, zeroLeakSandboxImplemented, type ZeroLeakExecutionMode } from "./zero-leak-gate.js";
import { classifyGuardedRoute } from "./public-egress.js";
import { sandboxAdmission, type SandboxAdmission, type SandboxProbeTarget } from "./zero-leak-sandbox.js";

/** The launch host of a helper — the host of the caller's reused
 * environment. Read only in `snapshot-sandbox` mode (no extra SDK call
 * otherwise); an unreadable host is `unresolved` (fail-closed). */
async function helperLaunchTarget(
  environmentId: string | null | undefined,
  deps: Pick<HelperDeps, "environmentHostId">,
): Promise<SandboxProbeTarget> {
  if (!zeroLeakSandboxImplemented() || !environmentId || !deps.environmentHostId) return {};
  try {
    const host = (await deps.environmentHostId(environmentId))?.trim();
    return host ? { targetHostId: host } : { unresolved: true };
  } catch {
    return { unresolved: true };
  }
}

/** §19.1: active helper statuses (dispatching counts — a spawn in
 * flight occupies its slot). */
const HELPER_ACTIVE = new Set(["dispatching", "running"]);

/** §19.1: a dispatching row without a found child is declared lost
 * after two minutes — same window as §4's fresh-dispatching marker. */
const HELPER_DISPATCH_GRACE_MS = 2 * 60 * 1000;
/** §5.1 rev 18: the BB server rejects `events.list` pages over 100. */
const HELPER_EVENT_PAGE_SIZE = 100;
/** Pages read per helper per beat before the stalled decision. */
const HELPER_EVENT_MAX_PAGES = 20;

/** §19.6: a terminal helper's thread is archived after 24 h — never
 * deleted. */
const HELPER_ARCHIVE_AFTER_MS = 24 * 60 * 60 * 1000;

/** §19.1: the typed quota signal — the same `errorInfo.category`
 * values the delegation watchdog treats as `quota`. */
const QUOTA_CATEGORIES = new Set(["rate-limit", "billing"]);

/** §19.1: the text fallback for quota classification (journal error
 * texts and `thread.failed` messages without a typed category). */
const QUOTA_TEXT =
  /quota|rate.?limit|429|insufficient\s+credits|usage limit/i;

/** §19.1: the caller facts `runHelper` needs — the gate inputs plus the
 * reuse target (`environmentId`) and the child's project. */
export interface HelperCallerFacts {
  threadId: string;
  parentThreadId: string | null;
  sourceThreadId?: string | null;
  originPluginId: string | null;
  projectId: string;
  environmentId: string | null;
  /** Thread lifecycle status (`active`, `idle`, …) — the CLI gate needs
   * it (§19.1: a CLI helper call requires an ACTIVE calling thread). */
  status?: string | null;
  /** §3-fallback input: the pre-r33 coordinator probe reads the title. */
  title?: string | null;
}

/** The `helpers` setting (§19.1 config): `maxActive` is the PER-CALLER
 * cap (default 3) — the shared pool is `policy.limits.maxActive`,
 * counted together with delegations. */
export interface HelpersSettings {
  maxActive: number;
  defaultLevel?: string;
}

export const DEFAULT_HELPERS: HelpersSettings = {
  maxActive: 3,
};

/** `helpers` setting JSON — `{maxActive?, maxPerCaller?, defaultLevel?}`;
 * bad values read as warnings and fall back to defaults (setup/status
 * surface the errors). */
export function parseHelpersSettings(
  raw: string,
  t: T,
): { config: HelpersSettings; errors: { path: string; message: string }[] } {
  const errors: { path: string; message: string }[] = [];
  const cfg: HelpersSettings = { ...DEFAULT_HELPERS };
  const trimmed = raw.trim();
  if (!trimmed) return { config: cfg, errors };
  let doc: unknown;
  try {
    doc = JSON.parse(trimmed);
  } catch (e) {
    errors.push({
      path: "helpers",
      message: e instanceof Error ? e.message : String(e),
    });
    return { config: cfg, errors };
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    errors.push({ path: "helpers", message: t("set.helpersNotObject") });
    return { config: cfg, errors };
  }
  const o = doc as Record<string, unknown>;
  const int = (key: "maxActive" | "maxPerCaller") => {
    const v = o[key];
    if (v === undefined) return;
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
      // `maxPerCaller` — the pre-review name of the same per-caller cap;
      // accepted so existing settings keep working.
      cfg.maxActive = v;
    } else {
      errors.push({
        path: `helpers.${key}`,
        message: t("set.helpersBadInt"),
      });
    }
  };
  int("maxActive");
  int("maxPerCaller");
  if (o.defaultLevel !== undefined) {
    if (typeof o.defaultLevel === "string" && o.defaultLevel.trim()) {
      cfg.defaultLevel = o.defaultLevel.trim();
    } else {
      errors.push({
        path: "helpers.defaultLevel",
        message: t("set.helpersBadLevel"),
      });
    }
  }
  return { config: cfg, errors };
}

export interface SpawnHelperArgs extends SpawnThreadArgs {
  /** §19.1: the caller owns the helper's lifecycle — its archive/delete
   * cascades to the helper. */
  lifecycleOwnerThreadId?: string;
}

export interface HelperThreadDto {
  id: string;
  status?: string | null;
  createdAt?: number | null;
  parentThreadId?: string | null;
  originPluginId?: string | null;
  environmentId?: string | null;
  projectId?: string | null;
  visibility?: string | null;
  archivedAt?: number | null;
  deletedAt?: number | null;
}

export interface HelperThreadEvent {
  seq: number;
  type: string;
  createdAt: number;
  data: Record<string, unknown>;
}

/** The `bb.sdk.threads` surface the helper paths use. */
export interface HelperThreads {
  get(args: { threadId: string }): Promise<HelperThreadDto>;
  spawn(args: SpawnHelperArgs): Promise<{ id?: string }>;
  send(args: {
    threadId: string;
    mode?: string;
    input: { type: string; text: string; mentions?: unknown[] }[];
  }): Promise<unknown>;
  stop(args: { threadId: string }): Promise<unknown>;
  list(args: {
    parentThreadId?: string;
    includeHidden?: boolean;
    limit?: number;
  }): Promise<{ id: string; createdAt?: number | null }[]>;
  getPluginMetadata?(args: {
    threadId: string;
  }): Promise<Record<string, unknown> | null | undefined>;
  /** §19.4: `role set … none` clears the role badge — `remove` takes
   * the metadata keys to delete. */
  updatePluginMetadata?(args: {
    threadId: string;
    set?: Record<string, unknown>;
    remove?: string[];
  }): Promise<unknown>;
  archive?(args: { threadId: string }): Promise<unknown>;
  events: {
    list(args: {
      threadId: string;
      afterSeq?: number;
      limit?: string | number;
      order?: "asc" | "desc";
      types?: readonly string[];
    }): Promise<HelperThreadEvent[]>;
  };
}

export interface HelperDeps {
  store: DelegationStore;
  threads: HelperThreads;
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
  /** §43.5 п.1 (PLUG-553): unified role-write tail after successful `runRoleSet`. */
  afterRoleWrite?(input: {
    threadId: string;
    previous: string | null;
    role: string;
    actor: "ui" | "cli" | "failover";
  }): void;
  /** The live parsed policy (§19.1 needs-configuration input). */
  loadPolicy(): Promise<PolicyLoad>;
  /** §41.7: optional per-project policy loader; absent → `loadPolicy()`. */
  loadPolicyForProject?(
    projectId: string | null | undefined,
  ): Promise<ProjectPolicyLoad>;
  /** §41.7: optional sync per-project policy lookup for cross-project quota accounting. */
  policyForProject?(projectId: string | null | undefined): Policy | null;
  helpers(projectId?: string | null): HelpersSettings;
  callerFacts(threadId: string): Promise<HelperCallerFacts>;
  /** Zero-Leak §3.2 п.1 / Б4: the host of the reused environment (the
   * helper runs there) — the live probe must verify THAT host. `null` —
   * the environment's host could not be read (fail-closed). */
  environmentHostId?(environmentId: string): Promise<string | null>;
  /** §19.1: `bb tasks preset show <name> --json` — resolves the route's
   * preset into the provider/model fields `threads.spawn` needs (the
   * server spawn schema has no `preset` field — the preset is carried
   * BY its resolved fields, exactly like the delegate dispatch).
   * Required since §2.3 r34.17 (PLUG-438): a helper is never started
   * without reading — and checking — its preset. */
  presetShow(preset: string): Promise<{
    providerId?: string;
    modelId?: string | null;
    reasoningLevel?: string | null;
    serviceTier?: string | null;
    permissionMode?: string;
    environmentKind?: string | null;
    baseBranch?: string | null;
    machineId?: string | null;
    instructions?: string;
  } | undefined>;
  /** §19.1 pre-r33 compatibility: a thread WITHOUT a role row may still
   * be a §3 coordinator (delegations were recorded before roles
   * existed). Returns true only for that shape. */
  isCoordinatorFallback?(caller: HelperCallerFacts): boolean;
  t: T;
  now?: () => number;
  log?: { warn?(m: string): void };
  /** Zero-Leak §3.2 п.3: git access and the caller task's repository —
   * the caller delegation's task diff joins the confidential touch. */
  cmd?: CmdRunner;
  resolveRepoRoot?: (row: DelegationRow) => Promise<string | undefined>;
}

/** Zero-leak inputs of a helper decision: the caller delegation's
 * privacy/touch and the sandbox view of this decision. */
interface HelperZeroLeak {
  privacy: "normal" | "strict";
  touchesConfidentialPaths: boolean;
  sandbox: SandboxAdmission;
}

export interface HelperInput {
  prompt: string;
  title?: string;
  level?: string;
  preset?: string;
  /** The calling thread — tool's `ctx.threadId` or CLI's. */
  threadId?: string;
  /** §19.1: the entry point — a CLI call additionally requires the
   * calling thread to be `active`. */
  via?: "cli" | "tool";
}

export interface HelperResult {
  helperId: number;
  threadId?: string;
  preset: string;
  route: string;
  level: string;
  /** §19.1: the launch line — the CLI/tool prints it; the caller's own
   * turn is NOT woken by a plugin message. */
  message: string;
  /** §33.0 п.4: `snapshot-sandbox` when a public route was admitted. */
  executionMode?: ZeroLeakExecutionMode;
}

/** §19.1: `helper#<id> · <title>` at most 120 characters; without an
 * explicit title the first prompt words make it. */
export function helperTitle(id: number, base: string): string {
  const prefix = `helper#${id} · `;
  const room = Math.max(0, 120 - prefix.length);
  const cleaned = base.replace(/\s+/g, " ").trim();
  return prefix + cleaned.slice(0, room).trim();
}

const firstPromptWords = (prompt: string): string =>
  prompt.replace(/\s+/g, " ").trim().split(" ").slice(0, 10).join(" ");

/**
 * §19.1 caller gate — the recorded role decides (the hook already
 * resolved forks/side chats through `sourceThreadId`; a missing row on
 * a fork falls back to the source's role here).
 */
async function authorizeCaller(
  input: HelperInput,
  deps: HelperDeps,
): Promise<{ caller: HelperCallerFacts; role: string }> {
  if (!input.threadId) {
    throw new OrchestratorError(
      "no-caller-thread",
      "helper works only from a bb thread (BB_THREAD_ID is absent)",
      "run it inside a thread, or via the orchestrator_helper tool",
    );
  }
  const caller = await deps.callerFacts(input.threadId);
  // §19.1: a CLI helper call requires an ACTIVE calling thread — from a
  // suspended/queued thread only the tool path is allowed.
  if (
    input.via === "cli" &&
    caller.status !== undefined &&
    caller.status !== null &&
    caller.status !== "active"
  ) {
    throw new OrchestratorError(
      "caller-not-allowed",
      `helper via the CLI needs an active calling thread ` +
        `(status ${caller.status})`,
    );
  }
  let role = deps.store.threadRole(input.threadId)?.role;
  if (
    role === undefined &&
    caller.sourceThreadId !== null &&
    caller.sourceThreadId !== undefined
  ) {
    role = deps.store.threadRole(caller.sourceThreadId)?.role;
  }
  // §19.1: `none` and a missing role row share the stable refusal —
  // except the pre-r33 compatibility path: a row-less thread that the
  // §3 fallback still recognizes as a coordinator keeps working.
  if (role === undefined || role === null) {
    if (deps.isCoordinatorFallback?.(caller)) {
      role = "orchestrator";
    } else {
      throw new OrchestratorError(
        "no-role",
        `calling thread ${input.threadId} has no orchestrator role`,
        "a role is assigned on the thread's first message — or pick one in the new-chat window",
      );
    }
  }
  if (role === NO_ROLE) {
    throw new OrchestratorError(
      "no-role",
      `calling thread ${input.threadId} has role none — the plugin is off here`,
      "pick a role in the new-chat window or run `bb orchestrator role set`",
    );
  }
  if (role === "helper") {
    throw new OrchestratorError(
      "helper-of-helper",
      "a helper cannot launch helpers",
    );
  }
  const isRoot =
    caller.parentThreadId === null || caller.parentThreadId === undefined;
  const runningDelegation = deps.store.byThreadId(input.threadId);
  const executorOk =
    isRoot || runningDelegation?.status === "running";
  const allowed =
    (role === "orchestrator" && isRoot) ||
    (role === "executor" && executorOk);
  if (!allowed) {
    throw new OrchestratorError(
      "caller-not-allowed",
      `role ${role} may not launch helpers`,
      "allowed: a root orchestrator, a root executor, a running delegation executor",
    );
  }
  return { caller, role };
}

/** §19.1: resolve the route — a named preset maps to the policy route
 * carrying it (`preset-not-allowed` for foreign presets); a level goes
 * through `pickRoute`'s chain. `helpers.defaultLevel` applies ONLY when
 * no `--preset` is given (an explicit preset is never overridden), and
 * a defaultLevel outside the policy is `needs-configuration`, not a
 * silent fallback. Held quota groups count for both paths. */
async function resolveRoute(
  input: HelperInput,
  policy: NonNullable<PolicyLoad["policy"]>,
  load: PolicyLoad,
  deps: HelperDeps,
  readPreset: (name: string) => Promise<VerifiedHelperPreset>,
  projectId: string | undefined,
  zl: HelperZeroLeak,
): Promise<{
  level: string;
  routeName: string;
  preset: string;
  route: PolicyRoute;
  snapshot: VerifiedHelperPreset;
  executionMode: ZeroLeakExecutionMode;
}> {
  const cfg = deps.helpers(projectId);
  const held = deps.store.heldGroups(deps.now?.() ?? Date.now(), zl.sandbox.holdScope);
  const canonHeld = new Set(
    [...held].map((h) => canonicalQuotaGroup(h, policy)),
  );
  if (input.preset !== undefined) {
    const found = Object.entries(policy.routes).find(([, r]) =>
      samePreset(policy, r.preset, input.preset),
    );
    if (!found) {
      throw new OrchestratorError(
        "preset-not-allowed",
        `preset "${input.preset}" is not in the policy`,
        "helpers run only on policy routes (ADR r33)",
      );
    }
    const [name, route] = found;
    const names = routeNameChain(name, policy.routeAliases);
    const qg = quotaGroupOf(route, name, policy);
    const isUnavailable = names.some((n) =>
      load.unavailableRoutes.includes(n),
    );
    // A `sandbox` hold is judged by the gate below (it reports
    // `sandbox-unavailable`); only quota/route holds close the preset here.
    const quotaHeld = deps.store.heldGroups(deps.now?.() ?? Date.now(), "quota");
    const canonQuotaHeld = new Set([...quotaHeld].map((h) => canonicalQuotaGroup(h, policy)));
    const heldGroup =
      names.some((n) => quotaHeld.has(n)) ||
      quotaHeld.has(qg) ||
      canonQuotaHeld.has(qg);
    if (isUnavailable || heldGroup) {
      throw new OrchestratorError(
        "route-unavailable",
        `route "${name}" is unavailable (missing preset or route/quota hold)`,
      );
    }
    if (input.level !== undefined && !policy.levels[input.level]) {
      throw new OrchestratorError(
        "unknown-level",
        `level "${input.level}" is not in the policy`,
        `levels: ${Object.keys(policy.levels).join(", ")}`,
      );
    }
    const snapshot = await readPreset(route.preset);
    verifyHelperRoute(name, route, snapshot, deps.t);
    const cls = classifyGuardedRoute({
      route,
      preset: snapshot,
      policy,
      projectId,
      levelName: input.level,
      isHelper: true,
    });
    const gate = zeroLeakGate({
      route, routeName: name, projectId, policy,
      privacy: zl.privacy,
      touchesConfidentialPaths: zl.touchesConfidentialPaths,
      sandboxAvailable: zl.sandbox.available(name),
      guarded: cls.guarded,
      guardedConfigViolation: cls.configViolation ?? null,
    }, deps.t);
    if (!gate.allowed) throw gate.error;
    return {
      level: input.level ?? name,
      routeName: name,
      preset: route.preset,
      route,
      snapshot,
      executionMode: gate.executionMode,
    };
  }
  if (input.level !== undefined) {
    if (!policy.levels[input.level]) {
      throw new OrchestratorError(
        "unknown-level",
        `level "${input.level}" is not in the policy`,
        `levels: ${Object.keys(policy.levels).join(", ")}`,
      );
    }
  } else if (cfg.defaultLevel !== undefined) {
    if (!policy.levels[cfg.defaultLevel]) {
      throw new OrchestratorError(
        "needs-configuration",
        `helpers.defaultLevel "${cfg.defaultLevel}" is not a policy level`,
        `levels: ${Object.keys(policy.levels).join(", ")}`,
      );
    }
  } else {
    throw new OrchestratorError(
      "invalid-arguments",
      "helper needs --level <level> or --preset <id> " +
        "(or helpers.defaultLevel in the settings)",
    );
  }
  const level = input.level ?? cfg.defaultLevel!;
  const picked = await pickVerifiedRoute(policy, level, {
    unavailableRoutes: new Set(load.unavailableRoutes),
    heldGroups: held,
    zeroLeak: {
      projectId,
      privacy: zl.privacy,
      touchesConfidentialPaths: zl.touchesConfidentialPaths,
      sandboxAvailable: zl.sandbox.available,
      isHelper: true,
    },
  }, readPreset);
  return {
    level,
    routeName: picked.name,
    preset: picked.route.preset,
    route: picked.route,
    snapshot: picked.snapshot,
    executionMode: picked.executionMode,
  };
}

type HelperPreset = Awaited<ReturnType<HelperDeps["presetShow"]>>;
type VerifiedHelperPreset = NonNullable<HelperPreset> & { name: string };

function verifyHelperRoute(
  name: string,
  route: PolicyRoute | undefined,
  preset: VerifiedHelperPreset,
  t: T,
): asserts route is PolicyRoute {
  if (!route || route.preset !== preset.name || route.provider !== preset.providerId) {
    throw new OrchestratorError(
      "needs-configuration",
      t("zl.presetChanged", { preset: preset.name, route: name }),
    );
  }
}

async function readHelperPreset(deps: HelperDeps, name: string): Promise<VerifiedHelperPreset> {
  let preset: HelperPreset;
  try {
    if (!deps.presetShow) throw new Error("presetShow is not available");
    preset = await deps.presetShow(name);
  } catch (e) {
    throw new OrchestratorError(
      DEVIN_PRESET_CONTRACT,
      deps.t("devin.helperPresetUnreadable", { preset: name, error: describeErr(e) }),
    );
  }
  if (!preset) {
    throw new OrchestratorError(
      DEVIN_PRESET_CONTRACT,
      deps.t("devin.helperPresetUnreadable", { preset: name, error: deps.t("devin.emptyResponse") }),
    );
  }
  if (!preset.providerId) {
    throw new OrchestratorError("needs-configuration", `bb tasks preset show ${name}: missing providerId`);
  }
  return { ...preset, name };
}

const helperPresetField = (v: string | null | undefined): string | null =>
  typeof v === "string" && v.length > 0 ? v : null;

/** §33.0 п.5: the helper launch uses the preset verified at admission.
 * Every launch-affecting field is compared exactly after the mandatory
 * re-read; absent/null/empty are the same canonical absence. */
function sameHelperPreset(a: HelperPreset, b: HelperPreset): boolean {
  if (!a || !b) return false;
  const keys = [
    "providerId",
    "modelId",
    "reasoningLevel",
    "serviceTier",
    "permissionMode",
    "environmentKind",
    "baseBranch",
    "machineId",
    "instructions",
  ] as const;
  return keys.every(
    (k) => helperPresetField(a[k] as string | null | undefined) ===
      helperPresetField(b[k] as string | null | undefined),
  );
}

/** §19.1: the whole admission — gate, policy, route, the atomic
 * limit-checked row, the reuse spawn, the role write, the launch
 * notice. Runs inside `enqueue` so a concurrent `delegate`/`helper`
 * cannot race the limits. */
export async function runHelper(
  input: HelperInput,
  deps: HelperDeps,
): Promise<HelperResult> {
  return deps.enqueue(async () => {
    const { caller } = await authorizeCaller(input, deps);
    const load: PolicyLoad & Partial<ProjectPolicyLoad> =
      deps.loadPolicyForProject
        ? await deps.loadPolicyForProject(caller.projectId)
        : await deps.loadPolicy();
    if (!load.policy) {
      if (
        load.source === "project" ||
        load.errors[0]?.path.startsWith("projectConfigs")
      ) {
        throw policyLoadRefusalError(load, deps.t);
      }
      throw new OrchestratorError(
        "needs-configuration",
        "the policy is not configured or is invalid",
        "setup — the orchestrator-setup skill, then `bb orchestrator policy validate`",
      );
    }
    const snapshots = new Map<string, Promise<VerifiedHelperPreset>>();
    const readPreset = (name: string) => {
      const existing = snapshots.get(name);
      if (existing) return existing;
      const read = readHelperPreset(deps, name);
      snapshots.set(name, read);
      return read;
    };
    // Zero-Leak §3.2 п.1/п.3: the caller delegation's privacy and task
    // files, and (snapshot-sandbox mode) a live preflight for this pick.
    const callerRow = deps.store.byThreadId(input.threadId!) ?? null;
    const launchTarget = await helperLaunchTarget(caller.environmentId, deps);
    const zl: HelperZeroLeak = {
      ...(await rowLaunchTouch(callerRow, load.policy, deps)),
      sandbox: await sandboxAdmission(deps.store, load.policy, { now: deps.now, target: launchTarget }),
    };
    const route = await resolveRoute(input, load.policy, load, deps, readPreset, caller.projectId, zl);
    // §20.1 п.5 (r34.4): a route's `maxActive` counts the whole
    // `quotaGroup` — active delegations AND helpers. A level pick
    // walks the rest of the chain for a usable non-busy route —
    // helpers never queue — while an explicit --preset refuses
    // `route-busy`.
    // r33 аудит C: a delegation occupies a slot only once it holds
    // something — `thread_id` (dispatched/running) or `queued_at` (a
    // parked claim, FIFO ahead of any new helper — a helper never
    // jumps the parked queue even in a freed-slot gap). A row still
    // dispatching (no thread, no queued_at) holds no claim — same
    // rank-LAST rule as the delegate busy gate.
    const foreignRowPolicies = new Map<string, Policy | null>();
    if (!deps.policyForProject && deps.loadPolicyForProject) {
      const pids = new Set<string>();
      for (const d of deps.store.listActive()) {
        const dp = delegationEffectiveProjectId(deps.store, d);
        if (dp) pids.add(dp);
      }
      for (const h of deps.store.listActiveHelpers()) {
        if (h.project_id) pids.add(h.project_id);
      }
      for (const pid of pids) {
        const loaded = await deps.loadPolicyForProject(pid).catch(() => null);
        foreignRowPolicies.set(pid, loaded?.policy ?? null);
      }
    }
    const policyOfForeignProject = (
      pid: string | null | undefined,
    ): Policy | null => {
      if (!pid) return load.policy;
      if (deps.policyForProject) return deps.policyForProject(pid) ?? load.policy;
      if (foreignRowPolicies.has(pid)) {
        return foreignRowPolicies.get(pid) ?? load.policy;
      }
      return load.policy;
    };
    const groupBusy = (name: string, r: PolicyRoute): number => {
      const group = quotaGroupOf(r, name, load.policy);
      const delegations = deps.store
        .listActive()
        .filter((d) => {
          if (d.thread_id === null && d.queued_at === null) return false;
          const dPolicy = policyOfForeignProject(
            delegationEffectiveProjectId(deps.store, d),
          );
          return quotaGroupsOfRow(d, dPolicy).has(group);
        }).length;
      const helpers = deps.store
        .listActiveHelpers()
        .filter((h) => {
          if (!h.route) return false;
          const hPolicy = policyOfForeignProject(h.project_id);
          const hr = findRoute(hPolicy, h.route);
          return (
            (hr
              ? quotaGroupOf(hr, h.route, hPolicy)
              : canonicalQuotaGroup(h.route, hPolicy)) === group
          );
        }).length;
      return delegations + helpers;
    };
    const busyRoute = (name: string, r: PolicyRoute) =>
      r.maxActive !== undefined && groupBusy(name, r) >= r.maxActive;
    const held = deps.store.heldGroups(deps.now?.() ?? Date.now(), zl.sandbox.holdScope);
    const canonHeld = new Set(
      [...held].map((h) => canonicalQuotaGroup(h, load.policy)),
    );
    const unavailable = new Set(load.unavailableRoutes);
    let zeroLeakSkip: { name: string; error: OrchestratorError } | undefined;
    /** §20.1 п.5: the next usable chain route after `fromRoute` —
     * same filters for the busy walk (unavailable, held group, busy
     * quotaGroup). */
    const advanceChain = async (fromRoute: string) => {
      const chain = load.policy!.levels[route.level]?.chain ?? [];
      const matchRoute = (a: string, b: string) =>
        a === b ||
        canonicalRouteName(a, load.policy) ===
          canonicalRouteName(b, load.policy);
      const fromIdx = chain.findIndex((c) => matchRoute(c, fromRoute));
      const namesOf = (name: string) =>
        routeNameChain(name, load.policy?.routeAliases);
      const isUnavailable = (name: string) =>
        namesOf(name).some((n) => unavailable.has(n));
      for (const name of chain.slice(fromIdx === -1 ? 0 : fromIdx + 1)) {
        if (fromIdx === -1 && matchRoute(name, fromRoute)) continue;
        const r = findRoute(load.policy, name);
        if (!r || isUnavailable(name)) continue;
        const snapshot = await readPreset(r.preset);
        verifyHelperRoute(name, r, snapshot, deps.t);
        const cls = classifyGuardedRoute({
          route: r,
          preset: snapshot,
          policy: load.policy,
          projectId: caller.projectId,
          levelName: route.level,
          isHelper: true,
        });
        const zlGate = zeroLeakGate(
          {
            route: r, routeName: name, projectId: caller.projectId, policy: load.policy,
            privacy: zl.privacy,
            touchesConfidentialPaths: zl.touchesConfidentialPaths,
            sandboxAvailable: zl.sandbox.available(name),
            guarded: cls.guarded,
            guardedConfigViolation: cls.configViolation ?? null,
          },
          deps.t,
        );
        if (!zlGate.allowed) {
          zeroLeakSkip ??= { name, error: zlGate.error! };
          continue;
        }
        const qg = quotaGroupOf(r, name, load.policy);
        if (
          namesOf(name).some((n) => held.has(n)) ||
          held.has(qg) ||
          canonHeld.has(qg) ||
          busyRoute(name, r)
        ) {
          continue;
        }
        const resolved = resolvePolicyRoute(load.policy, name);
        return { name: resolved?.name ?? name, route: r, snapshot, executionMode: zlGate.executionMode };
      }
      return undefined;
    };
    if (busyRoute(route.routeName, route.route)) {
      const busyError = () =>
        new OrchestratorError(
          "route-busy",
          deps.t("cli.helperRouteBusy", { route: route.routeName }),
        );
      if (input.preset !== undefined) throw busyError();
      const next = await advanceChain(route.routeName);
      if (!next) {
        if (zeroLeakSkip) throw zeroLeakSkip.error;
        throw busyError();
      }
      route.routeName = next.name;
      route.preset = next.route.preset;
      route.route = next.route;
      route.snapshot = next.snapshot;
      route.executionMode = next.executionMode;
    }
    if (caller.environmentId === null || caller.environmentId === undefined) {
      throw new OrchestratorError(
        "no-environment",
        `calling thread ${input.threadId} has no environment to reuse`,
        "helpers run inside the caller's environment — the caller must be running",
      );
    }
    const cfg = deps.helpers(caller.projectId);
    const delegation = deps.store.byThreadId(input.threadId!);
    const row = deps.store.insertHelperChecked(
      {
        callerThreadId: input.threadId!,
        callerDelegationId:
          delegation &&
          (delegation.status === "running" ||
            delegation.status === "dispatching")
            ? delegation.id
            : null,
        coordinatorThreadId:
          delegation?.coordinator_thread_id ?? input.threadId!,
        projectId: caller.projectId,
        preset: route.preset,
        route: route.routeName,
        level: route.level,
        title: input.title ?? null,
      },
      {
        perCaller: cfg.maxActive,
        sharedMax: load.policy.limits?.maxActive,
        projectMax: load.projectLimits?.maxActive,
        projectLimitMessage: (count, max) =>
          deps.t("del.limitActiveProject", {
            project: caller.projectId,
            count,
            max,
          }),
      },
    );
    const title = helperTitle(
      row.id,
      input.title ?? firstPromptWords(input.prompt) ?? "helper",
    );
    // Recheck the caller's environment and the complete route/preset
    // identity after the async reads, before entering the spawn call.
    const verifiedPreset = route.snapshot;
    try {
      // Zero-Leak §3.2 п.3: the caller delegation's task diff and the live
      // preflight are read first; the policy read below is the last one
      // before the gate decision.
      const prepared = await rowPrepareLaunchInputs(
        deps.store.byThreadId(input.threadId!) ?? null, load.policy, deps, launchTarget,
      );
      const fresh = await readHelperPreset(deps, route.preset);
      const liveCaller = await deps.callerFacts(input.threadId!);
      const livePolicy = deps.policyForProject
        ? deps.policyForProject(caller.projectId)
        : deps.loadPolicyForProject
          ? (await deps.loadPolicyForProject(caller.projectId)).policy
          : (await deps.loadPolicy()).policy;
      const liveRoute = livePolicy?.routes[route.routeName];
      verifyHelperRoute(route.routeName, liveRoute, fresh, deps.t);
      if (!sameHelperPreset(verifiedPreset, fresh)) {
        throw new OrchestratorError("needs-configuration",
          deps.t("zl.presetChanged", { preset: route.preset, route: route.routeName }));
      }
      // The final gate: the re-read policy, the caller delegation's
      // privacy/paths/task diff and the live preflight of this decision.
      const finalCls = classifyGuardedRoute({
        route: liveRoute,
        preset: fresh,
        policy: livePolicy,
        projectId: liveCaller.projectId,
        levelName: route.level,
        isHelper: true,
      });
      const gate = zeroLeakGate({
        route: liveRoute, routeName: route.routeName,
        projectId: liveCaller.projectId, policy: livePolicy,
        ...finishLaunchInputs(prepared, livePolicy, route.routeName, liveRoute),
        guarded: finalCls.guarded,
        guardedConfigViolation: finalCls.configViolation ?? null,
      }, deps.t);
      if (!gate.allowed) throw gate.error;
      // §33.0 п.4: the spawn runs in the mode of this last admission.
      route.executionMode = gate.executionMode;
      if (liveCaller.projectId !== caller.projectId || liveCaller.environmentId !== caller.environmentId) {
        throw new OrchestratorError("needs-configuration", "helper caller environment changed during admission");
      }
      assertDevinPreset(route.preset, verifiedPreset, deps.t);
    } catch (e) {
      deps.store.setHelperTerminal(row.id, "failed");
      throw e;
    }
    const prompt = verifiedPreset?.instructions
      ? `${input.prompt}\n\n${verifiedPreset.instructions}`
      : input.prompt;
    let spawned: { id?: string } | undefined;
    try {
      spawned = await deps.threads.spawn({
        projectId: caller.projectId,
        environment: { type: "reuse", environmentId: caller.environmentId },
        ...(verifiedPreset?.providerId ? { providerId: verifiedPreset.providerId } : {}),
        ...(verifiedPreset?.modelId ? { model: verifiedPreset.modelId } : {}),
        ...(verifiedPreset?.reasoningLevel ? { reasoningLevel: verifiedPreset.reasoningLevel } : {}),
        ...(verifiedPreset?.serviceTier ? { serviceTier: verifiedPreset.serviceTier } : {}),
        ...(verifiedPreset?.permissionMode ? { permissionMode: verifiedPreset.permissionMode } : {}),
        title,
        prompt,
        parentThreadId: input.threadId,
        parentNotifications: "auto",
        lifecycleOwnerThreadId: input.threadId,
        visibility: "hidden",
        pluginMetadata: route.executionMode === "snapshot-sandbox"
          ? { helperId: row.id, executionMode: route.executionMode }
          : { helperId: row.id },
      });
    } catch (e) {
      // §19.1 spawn outcome: a 4xx is a definitive refusal → `failed`
      // and the error surfaces; anything else (timeout, 5xx, restart
      // mid-call) is UNKNOWN — the child may exist, so the row stays
      // `dispatching` and the watchdog relinks it by `helperId`.
      const status = httpStatus(e);
      if (status !== undefined && status >= 400 && status < 500) {
        deps.store.setHelperTerminal(row.id, "failed");
        throw new OrchestratorError(
          "dispatch-failed",
          `helper spawn refused: ${describeErr(e)}`,
        );
      }
      deps.log?.warn?.(
        `orchestrator: helper#${row.id} spawn outcome unknown — ` +
          `staying dispatching for the reconcile: ${describeErr(e)}`,
      );
      return {
        helperId: row.id,
        threadId: undefined,
        preset: route.preset,
        route: route.routeName,
        level: route.level,
        message: deps.t("cli.helperStarted", {
          id: row.id,
          preset: route.preset,
          thread: "—",
        }),
      };
    }
    const threadId = spawned?.id;
    if (threadId) {
      deps.store.setHelperThread(row.id, threadId);
      // §21.2: a helper on a researcher-role level gets the researcher
      // role (internet research, no project tools).
      const helperRole =
        levelRole(load.policy, route.level) === "researcher"
          ? "researcher"
          : levelRole(load.policy, route.level) === "architect"
            ? "architect"
            : "helper";
      deps.store.setThreadRole(threadId, helperRole, "delegate");
      deps.store.setHelperTurnStarted(row.id, deps.now?.() ?? Date.now());
      deps.store.setHelperStatusIf(row.id, "dispatching", "running");
    }
    // No id → the row stays `dispatching`; the watchdog reconciles it by
    // `pluginMetadata.helperId` within the grace window (§19.1). The
    // launch is reported by the RESULT line — the caller's own turn is
    // not woken by a plugin notice (the helper's result arrives via BB
    // parent notifications).
    return {
      helperId: row.id,
      threadId,
      preset: route.preset,
      route: route.routeName,
      level: route.level,
      message: deps.t("cli.helperStarted", {
        id: row.id,
        preset: route.preset,
        thread: threadId ?? "—",
      }),
      ...(route.executionMode === "snapshot-sandbox"
        ? { executionMode: route.executionMode }
        : {}),
    };
  });
}

/** The HTTP status an SDK error carries — 4xx is a definitive spawn
 * refusal; anything else leaves the outcome unknown. */
const httpStatus = (e: unknown): number | undefined => {
  const o = e as { status?: unknown; statusCode?: unknown } | undefined;
  const s = o?.status ?? o?.statusCode;
  return typeof s === "number" && Number.isFinite(s) ? s : undefined;
};

/** §19.1 cancellation: mark the row BEFORE stopping the thread, so the
 * watchdog reads the stop as plugin-owned. Without a known `thread_id`
 * the reconcile pass stops the child when it surfaces. */
export async function cancelHelper(
  ref: string,
  deps: HelperDeps,
  callerThreadId?: string,
): Promise<{ helperId: number; threadId?: string; already?: boolean }> {
  return deps.enqueue(async () => {
    const row = /^\d+$/.test(ref)
      ? deps.store.helper(Number(ref))
      : deps.store.helperByThreadId(ref);
    if (!row) {
      throw new OrchestratorError(
        "not-found",
        deps.t("cli.noHelper", { ref }),
      );
    }
    if (
      callerThreadId &&
      callerThreadId !== row.caller_thread_id &&
      callerThreadId !== row.coordinator_thread_id
    ) {
      throw new OrchestratorError(
        "caller-not-allowed",
        `thread ${callerThreadId} may not cancel helper#${row.id}`,
        "only the helper's caller or its delegation coordinator may cancel",
      );
    }
    if (!HELPER_ACTIVE.has(row.status)) {
      return { helperId: row.id, threadId: row.thread_id ?? undefined, already: true };
    }
    for (const from of ["dispatching", "running"] as const) {
      if (deps.store.setHelperStatusIf(row.id, from, "cancelled")) break;
    }
    if (row.thread_id) {
      await deps.threads
        .stop({ threadId: row.thread_id })
        .catch((e) =>
          deps.log?.warn?.(
            `orchestrator: helper#${row.id} stop: ${describeErr(e)}`,
          ),
        );
    }
    return { helperId: row.id, threadId: row.thread_id ?? undefined };
  });
}

/** §19.4 `role set <thread> <role>` — the ONLY manual change is the
 * downgrade to `none` (§19.4: «ручная запись допускает только none»);
 * every other target is `role-not-allowed`, a helper thread refuses
 * too, and the change clears the `pluginMetadata.role` badge. */
export async function runRoleSet(
  input: { threadId: string; role: string; actor?: string },
  deps: HelperDeps,
): Promise<{ threadId: string; role: string; previous: string | null }> {
  const result = await deps.enqueue(async () => {
    if (input.role !== NO_ROLE) {
      throw new OrchestratorError(
        "role-not-allowed",
        `role "${input.role}" cannot be set manually`,
        "the only manual change is `role set <thread> none` — roles are assigned by the hook",
      );
    }
    // The target must exist — a typo must not write a role row for a
    // thread that is not there.
    const thread = await deps.threads
      .get({ threadId: input.threadId })
      .catch(() => undefined);
    if (!thread) {
      throw new OrchestratorError(
        "not-found",
        `thread ${input.threadId} does not exist`,
      );
    }
    const previous = deps.store.threadRole(input.threadId)?.role ?? null;
    if (previous === "helper") {
      throw new OrchestratorError(
        "role-not-allowed",
        "a helper thread's role is plugin-managed — it cannot be changed",
      );
    }
    const busy = deps.store.activeRoleParticipation(input.threadId);
    const active = Object.entries(busy).filter(([, v]) => v !== null);
    if (active.length) {
      throw new OrchestratorError(
        "role-active",
        `thread ${input.threadId} participates in active work: ` +
          active.map(([k, v]) => `${k}#${v}`).join(", "),
        "finish or cancel the delegations/helpers first",
      );
    }
    deps.store.setRoleManual(
      input.threadId,
      input.role,
      input.actor ?? "cli",
    );
    // The role badge in thread metadata mirrors the row — clear it so
    // the UI stops showing the old role («Без плагина»). custom-roles
    // §9 п.7: the pack badge goes with it.
    if (deps.threads.updatePluginMetadata) {
      await deps.threads
        .updatePluginMetadata({
          threadId: input.threadId,
          remove: ["role", "rolePack"],
        })
        .catch((e) =>
          deps.log?.warn?.(
            `orchestrator: role badge clear: ${describeErr(e)}`,
          ),
        );
    }
    return { threadId: input.threadId, role: input.role, previous };
  });
  deps.afterRoleWrite?.({
    threadId: result.threadId,
    previous: result.previous,
    role: result.role,
    actor: "cli",
  });
  return result;
}

export const describeErr = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

// ── Helper watchdog (§19.1 table + cascades) ─────────────────────────

export interface HelperWatchdogDeps extends HelperDeps {
  /** §19.1 outcomes: the caller gets exactly one line per terminal
   * outcome — the `notified_at` mark dedupes restarts. */
  callerSend(threadId: string, text: string): Promise<unknown>;
}

export function createHelperWatchdog(deps: HelperWatchdogDeps) {  /** In-memory once-per-process marks — `notified_at` covers the
   * restart-durable terminal lines; an approval reminder may repeat
   * once after a plugin restart (bounded, harmless). */
  const approvalReminded = new Set<number>();
  const row = (id: number) => deps.store.helper(id);
  const t = () => deps.t;
  const now = () => deps.now?.() ?? Date.now();

  /** §19.1: the one terminal line per outcome — the atomic
   * `notified_at` write decides who sends, so a racing notification
   * path can never double the line. */
  const notifyOnce = async (r: HelperRow, text: string) => {
    const fresh = deps.store.helper(r.id) ?? r;
    if (deps.store.isRoleDetached(fresh.caller_thread_id)) return;
    if (!deps.store.setHelperNotifiedIf(fresh.id, now())) return;
    await deps.callerSend(fresh.caller_thread_id, text).catch((e) =>
      deps.log?.warn?.(
        `orchestrator: helper#${fresh.id} notice: ${describeErr(e)}`,
      ),
    );
  };

  /** §19.1 terminal outcome — the atomic status flip first (a racing
   * handler loses and returns), then `threads.stop` for the non-done
   * outcomes: a released helper must not keep editing the caller's
   * reused environment. `done` leaves the thread for the janitor —
   * stopping it could swallow BB's parent notification. */
  const finish = async (
    r: HelperRow,
    status: "done" | "failed" | "stalled" | "quota" | "cancelled",
    text?: string,
  ) => {
    if (!deps.store.setHelperTerminal(r.id, status)) return;
    if (status !== "done" && r.thread_id) {
      await deps.threads.stop({ threadId: r.thread_id }).catch((e) =>
        deps.log?.warn?.(
          `orchestrator: helper#${r.id} stop: ${describeErr(e)}`,
        ),
      );
    }
    if (text) await notifyOnce({ ...r, status }, text);
  };

  const cancelRow = async (r: HelperRow) => {
    if (!deps.store.setHelperTerminal(r.id, "cancelled")) return;
    if (r.thread_id) {
      await deps.threads
        .stop({ threadId: r.thread_id })
        .catch(() => undefined);
    }
  };

  /** §19.1 cascade: every active helper of a caller that left its
   * running state — archive/delete or a delegation outcome — is
   * cancelled. */
  const cancelHelpersOfCaller = async (callerThreadId: string) => {
    for (const r of deps.store.activeHelpersByCaller(callerThreadId)) {
      await cancelRow(r);
    }
  };
  const cancelHelpersOfDelegation = async (delegationId: number) => {
    for (const r of deps.store.activeHelpersByDelegation(delegationId)) {
      await cancelRow(r);
    }
  };

  /** §19.1 dispatching reconcile: find the child by
   * `pluginMetadata.helperId` among the caller's children; link it and
   * finish setup — or stop it when the row was cancelled meanwhile. */
  const tryRelink = async (r: HelperRow): Promise<boolean> => {
    let children: { id: string }[] = [];
    try {
      children = await deps.threads.list({
        parentThreadId: r.caller_thread_id,
        includeHidden: true,
        limit: 50,
      });
    } catch {
      return false;
    }
    for (const c of children) {
      let meta: Record<string, unknown> | null | undefined;
      try {
        meta = await deps.threads.getPluginMetadata?.({ threadId: c.id });
      } catch {
        continue;
      }
      if (meta?.helperId !== r.id) continue;
      if (!HELPER_ACTIVE.has(r.status)) {
        await deps.threads.stop({ threadId: c.id }).catch(() => undefined);
        return true;
      }
      deps.store.setHelperThread(r.id, c.id);
      deps.store.setThreadRole(c.id, "helper", "delegate");
      deps.store.setHelperTurnStarted(r.id, now());
      deps.store.setHelperStatusIf(r.id, "dispatching", "running");
      return true;
    }
    return false;
  };

  /** §19.1: the turn's tail, newest first, up to `turn_started_at` —
   * rejected starts after a clean `turn/completed` share §55.2 rules via
   * `rejectedStartVerdict` (§55.8). */
  type TailVerdict =
    | { kind: "done" }
    | { kind: "error"; text: string; category?: string; status?: number }
    | { kind: "interrupted" }
    | { kind: "manual-stop" }
    | { kind: "in-flight" }
    | null; // journal unreadable — unknown is not "clean"

  const tailErrorText = (data: Record<string, unknown>): string | null => {
    const parts = [
      data.message,
      data.detail,
      data.code,
      (data.error as { message?: unknown } | undefined)?.message,
      (data.errorInfo as { message?: unknown } | undefined)?.message,
      (data.errorInfo as { category?: unknown } | undefined)?.category,
    ].filter((s): s is string => typeof s === "string" && s.length > 0);
    return parts.length ? parts.join(": ") : null;
  };

  const helperTurnTail = async (r: HelperRow): Promise<TailVerdict> => {
    if (!r.thread_id) return { kind: "in-flight" };
    let events: HelperThreadEvent[];
    try {
      events = await deps.threads.events.list({
        threadId: r.thread_id,
        order: "desc",
        limit: "50",
      });
    } catch (e) {
      deps.log?.warn?.(
        `orchestrator: helper#${r.id} events.tail: ${describeErr(e)}`,
      );
      return null;
    }
    const tail: HelperThreadEvent[] = [];
    for (const ev of events) {
      if (r.turn_started_at != null && ev.createdAt < r.turn_started_at) {
        break; // older turns are out of scope
      }
      if (ev.type === "turn/started") break;
      tail.push(ev);
    }
    const completedIdx = tail.findIndex((e) => e.type === "turn/completed");
    if (completedIdx !== -1) {
      const completed = tail[completedIdx]!;
      // §55.8 п.2: inspect events newer than `turn/completed` first.
      const rejected = rejectedStartVerdict(tail.slice(0, completedIdx));
      if (rejected) {
        if (rejected.kind === "in-flight") return { kind: "in-flight" };
        return {
          kind: "error",
          text: rejected.text,
          ...(rejected.category ? { category: rejected.category } : {}),
          ...(rejected.status !== undefined ? { status: rejected.status } : {}),
        };
      }
      const data = (completed.data ?? {}) as Record<string, unknown>;
      const errText =
        tailErrorText(
          (data.error as Record<string, unknown> | undefined) ?? {},
        ) ?? tailErrorText(data);
      if (data.status === "failed" || data.error != null) {
        const category = eventCategory(completed);
        const status = eventHttpStatus(completed);
        return {
          kind: "error",
          text: errText ?? `turn/completed: status ${String(data.status)}`,
          ...(category ? { category } : {}),
          ...(status !== undefined ? { status } : {}),
        };
      }
      return { kind: "done" };
    }
    for (const ev of tail) {
      const data = (ev.data ?? {}) as Record<string, unknown>;
      if (ev.type === "turn.failed" || ev.type === "turn/failed") {
        const category = eventCategory(ev);
        const status = eventHttpStatus(ev);
        return {
          kind: "error",
          text: tailErrorText(data) ?? "turn failed",
          ...(category ? { category } : {}),
          ...(status !== undefined ? { status } : {}),
        };
      }
      if (ev.type === "provider/error" || ev.type === "system/error") {
        // `willRetry` — the provider is still retrying; no verdict yet.
        if (data.willRetry === true) return { kind: "in-flight" };
        const category = eventCategory(ev);
        const status = eventHttpStatus(ev);
        return {
          kind: "error",
          text: tailErrorText(data) ?? ev.type,
          ...(category ? { category } : {}),
          ...(status !== undefined ? { status } : {}),
        };
      }
      if (ev.type === "system/thread/interrupted") {
        return data.reason === "manual-stop"
          ? { kind: "manual-stop" }
          : { kind: "interrupted" };
      }
      if (isResponseEvent(ev)) return { kind: "in-flight" };
    }
    return { kind: "in-flight" };
  };

  /** §5.1/§19.1 (PLUG-552): read the helper's journal after `last_seq`
   * (pages of ≤ 100, the BB server limit) before any stalled decision.
   * Each page is processed in ascending `seq` order so `turn/started` and
   * responses on the same page are always applied chronologically and
   * `last_seq` advances to the highest seen `seq`.
   * `turn/started` newer than the recorded start opens a new turn's window;
   * a response event (`isResponseEvent`) records the turn's first response.
   * After a `resume` (`resume_count > 0`) a response older than the resumed
   * turn's start belongs to the interrupted turn and does not count.
   * Returns false when the journal could not be read in full — an unread
   * journal is not silence, the decision waits for the next beat. */
  const drainHelperEvents = async (r: HelperRow): Promise<boolean> => {
    let after = r.last_seq ?? undefined;
    let answered = false;
    try {
      for (let page = 0; page < HELPER_EVENT_MAX_PAGES; page++) {
        const before = row(r.id);
        if (
          !before ||
          before.status !== "running" ||
          !before.thread_id ||
          before.turn_started_at === null
        ) {
          return true;
        }
        if (
          before.last_seq !== null &&
          (after === undefined || before.last_seq > after)
        ) {
          after = before.last_seq;
        }
        const events = await deps.threads.events.list({
          threadId: before.thread_id,
          afterSeq: after,
          order: "asc",
          limit: HELPER_EVENT_PAGE_SIZE,
        });
        // Re-read after the await: a concurrent `onTurnFailed`/`onThreadIdle`
        // may have resumed or finished the helper while `events.list` was in
        // flight, so interrupted-turn events must not roll back the new turn.
        const cur = row(r.id);
        if (!cur || cur.status !== "running" || cur.turn_started_at === null) {
          return true;
        }
        let turnStart = cur.turn_started_at;
        answered = cur.first_response_at !== null;
        const resumeCount = cur.resume_count;
        const seenSeq = cur.last_seq;
        const ordered = [...events].sort((a, b) => a.seq - b.seq);
        for (const ev of ordered) {
          if (seenSeq !== null && ev.seq <= seenSeq) continue;
          if (ev.type === "turn/started" && ev.createdAt > turnStart) {
            turnStart = ev.createdAt;
            answered = false;
            deps.store.setHelperTurnStarted(r.id, turnStart);
          } else if (
            !answered &&
            isResponseEvent(ev) &&
            (resumeCount === 0 || ev.createdAt >= turnStart)
          ) {
            answered = true;
            deps.store.setHelperFirstResponse(r.id, ev.createdAt);
          }
        }
        if (ordered.length) {
          const last = ordered[ordered.length - 1]!.seq;
          deps.store.advanceHelperLastSeq(r.id, last);
          if (events.length < HELPER_EVENT_PAGE_SIZE) return true;
          if (after !== undefined && last <= after) return answered;
          after = last;
        } else {
          return true;
        }
      }
    } catch {
      return false;
    }
    return answered; // pages left unread: only a seen response decides
  };

  /** §19.1 `interrupted`: exactly one continuation; a second
   * interruption is `failed` (NOT stalled — the review correction). */
  const resumeHelper = async (r: HelperRow) => {
    if (r.resume_count >= 1) {
      await finish(
        r,
        "failed",
        t()("wd.helperInterrupted2", { id: r.id }),
      );
      return;
    }
    deps.store.bumpHelperResume(r.id);
    deps.store.setHelperTurnStarted(r.id, now());
    await deps.threads
      .send({
        threadId: r.thread_id!,
        mode: "queue-if-active",
        input: [
          { type: "text", text: t()("wd.helperResume"), mentions: [] },
        ],
      })
      .catch((e) =>
        deps.log?.warn?.(
          `orchestrator: helper#${r.id} resume: ${describeErr(e)}`,
        ),
      );
  };

  /** §55.8 п.3: one quota-vs-failed classifier shared by `idleOutcome`,
   * `failedOutcome`, and `onTurnFailed`. */
  const classifyHelperError = (
    verdict: TailVerdict,
    signal: string | undefined,
    fallback: string,
    signalStatus?: number,
  ): { status: "quota" | "failed"; detail: string } => {
    if (verdict?.kind === "error") {
      if (QUOTA_TEXT.test(verdict.text) || isEmptyBalance(verdict.text, verdict.status)) {
        return { status: "quota", detail: verdict.text };
      }
      if (verdict.category && QUOTA_CATEGORIES.has(verdict.category)) {
        return {
          status: "quota",
          detail: `${verdict.category} — ${verdict.text}`,
        };
      }
    }
    if ((signal && QUOTA_TEXT.test(signal)) || isEmptyBalance(signal, signalStatus)) {
      return { status: "quota", detail: signal ?? `HTTP ${signalStatus}` };
    }
    const detail =
      verdict?.kind === "error" ? verdict.text : (signal ?? fallback);
    return { status: "failed", detail };
  };

  const finishError = async (
    r: HelperRow,
    verdict: TailVerdict,
    signal: string | undefined,
    fallback: string,
  ) => {
    const { status, detail } = classifyHelperError(verdict, signal, fallback);
    await finish(
      r,
      status,
      t()(status === "quota" ? "wd.helperQuota" : "wd.helperFailed", {
        id: r.id,
        detail: detail.slice(0, 200),
      }),
    );
  };

  /** The idle-thread outcome — shared by `onThreadIdle` and the
   * reconcile pass: the journal decides done / error / interruption. */
  const idleOutcome = async (r: HelperRow) => {
    const verdict = await helperTurnTail(r);
    if (verdict === null || verdict.kind === "in-flight") return;
    if (verdict.kind === "done") {
      deps.store.clearHelperTurn(r.id);
      await finish(r, "done");
      return;
    }
    if (verdict.kind === "interrupted") {
      await resumeHelper(r);
      return;
    }
    if (verdict.kind === "manual-stop") {
      await finish(
        r,
        "cancelled",
        t()("wd.helperRemoved", { id: r.id, kind: "stopped" }),
      );
      return;
    }
    await finishError(r, verdict, undefined, verdict.text);
  };

  /** The failed-thread outcome — shared by `onThreadFailed` and the
   * reconcile pass: the journal error text/category (or the event's
   * message) classifies quota vs failed. */
  const failedOutcome = async (r: HelperRow, hint?: string) => {
    const verdict = await helperTurnTail(r);
    await finishError(r, verdict, hint, "thread failed");
  };

  return {
    cancelHelpersOfCaller,
    cancelHelpersOfDelegation,

    /** Helper thread went idle — the journal decides: a clean
     * `turn/completed` is `done` (BB's parent notification carries the
     * result, no plugin line), an error tail is `failed`/`quota`, an
     * interruption gets the one continuation. A plain idle after an
     * error must NOT read as `done` (§19.1). */
    onThreadIdle: async (thread: { id: string; status?: string | null }) => {
      const r = deps.store.helperByThreadId(thread.id);
      if (!r || !HELPER_ACTIVE.has(r.status)) return;
      if (thread.status !== "idle") return;
      await idleOutcome(r);
    },

    onThreadActive: async (thread: { id: string }) => {
      const r = deps.store.helperByThreadId(thread.id);
      if (r && HELPER_ACTIVE.has(r.status) && r.turn_started_at === null) {
        deps.store.setHelperTurnStarted(r.id, now());
      }
    },

    /** thread.failed → `failed` (a quota-shaped error → `quota`) —
     * the journal tail classifies; the thread is stopped so it cannot
     * keep editing the caller's environment. */
    onThreadFailed: async (
      thread: { id: string },
      error?: { message?: string },
    ) => {
      const r = deps.store.helperByThreadId(thread.id);
      if (!r || !HELPER_ACTIVE.has(r.status)) return;
      await failedOutcome(r, error?.message);
    },

    /** §19.1 `turn.failed` — the typed signal first
     * (`errorInfo.category` rate-limit/billing → `quota`); without a
     * typed cause the journal decides between the one interruption
     * continuation and `failed`. */
    onTurnFailed: async (event: {
      threadId: string;
      errorInfo?: { category?: string | null; httpStatusCode?: number | null } | null;
      inputAccepted?: boolean;
    }) => {
      const r = deps.store.helperByThreadId(event.threadId);
      if (!r || !HELPER_ACTIVE.has(r.status) || !r.thread_id) return;
      const category = event.errorInfo?.category;
      const httpStatus = typeof event.errorInfo?.httpStatusCode === "number"
        ? event.errorInfo.httpStatusCode
        : undefined;
      if (
        (typeof category === "string" && QUOTA_CATEGORIES.has(category)) ||
        isEmptyBalance(undefined, httpStatus)
      ) {
        await finish(
          r,
          "quota",
          t()("wd.helperQuota", {
            id: r.id,
            detail: `turn failed (${category ?? `HTTP ${httpStatus}`})`,
          }),
        );
        return;
      }
      const verdict = await helperTurnTail(r);
      if (verdict?.kind === "interrupted") {
        await resumeHelper(r);
        return;
      }
      if (verdict?.kind === "manual-stop") {
        await finish(
          r,
          "cancelled",
          t()("wd.helperRemoved", { id: r.id, kind: "stopped" }),
        );
        return;
      }
      const signal = category ? `turn failed (${category})` : undefined;
      const fallback =
        event.inputAccepted === false
          ? "turn failed (input refused)"
          : "turn failed";
      await finishError(r, verdict, signal, fallback);
    },

    /** §19.1 `approval`: one reminder line to the caller. */
    onInteractionPending: async (thread: { id: string }) => {
      const r = deps.store.helperByThreadId(thread.id);
      if (!r || !HELPER_ACTIVE.has(r.status)) return;
      if (deps.store.isRoleDetached(r.caller_thread_id)) return;
      if (approvalReminded.has(r.id)) return;
      approvalReminded.add(r.id);
      await deps
        .callerSend(
          r.caller_thread_id,
          t()("wd.helperApproval", { id: r.id }),
        )
        .catch(() => undefined);
    },

    /** §19.1 cascades on archive/delete: a helper thread that vanished
     * is `cancelled` + one «removed manually» line; a gone caller cancels
     * ALL its active helpers. */
    onThreadGone: async (thread: { id: string }, kind: string) => {
      const r = deps.store.helperByThreadId(thread.id);
      if (r && HELPER_ACTIVE.has(r.status)) {
        await finish(
          r,
          "cancelled",
          t()("wd.helperRemoved", { id: r.id, kind }),
        );
      }
      await cancelHelpersOfCaller(thread.id);
    },

    /** Dispatch-grace and §5.1 first-response checks on the short beat
     * (§19.1, PLUG-552). The window applies ONLY until the helper's first
     * response in the current turn (`first_response_at`, as `watchdog.ts`
     * does for delegations): once the turn answered, silence never stops
     * a working helper (a long `Write` argument, deep thinking, a long
     * test run). The threshold is the helper's route cascade
     * (`firstResponseWindowSeconds`, provider cascade on). */
    checkTimers: async () => {
      const nowMs = now();
      const globalLoad = await deps
        .loadPolicy()
        .catch(() => ({ policy: null }) as PolicyLoad);
      const projectPolicies = new Map<string, Policy | null>();
      const policyForHelper = async (r: HelperRow): Promise<Policy | null> => {
        if (!r.project_id) return globalLoad.policy;
        if (deps.policyForProject) {
          return deps.policyForProject(r.project_id) ?? globalLoad.policy;
        }
        if (!deps.loadPolicyForProject) return globalLoad.policy;
        if (!projectPolicies.has(r.project_id)) {
          const loaded = await deps
            .loadPolicyForProject(r.project_id)
            .catch(() => null);
          projectPolicies.set(
            r.project_id,
            loaded?.policy ?? globalLoad.policy,
          );
        }
        return projectPolicies.get(r.project_id) ?? globalLoad.policy;
      };
      // When `r.route` is no longer present in `p`, `findRoute(p, r.route)`
      // is undefined so `provider` is omitted and the cascade falls back to
      // `p.firstResponseSeconds`, then 90 s.
      const firstMsOf = (r: HelperRow, p: Policy | null) =>
        firstResponseWindowSeconds(p, {
          route: r.route,
          provider: r.route ? findRoute(p, r.route)?.provider : undefined,
          providerCascade: true,
        }) * 1000;
      for (const r of deps.store.listActiveHelpers()) {
        if (
          r.status === "dispatching" &&
          !r.thread_id &&
          nowMs - r.created_at > HELPER_DISPATCH_GRACE_MS
        ) {
          await finish(
            r,
            "failed",
            t()("wd.helperDispatchLost", { id: r.id }),
          );
          continue;
        }
        if (r.status !== "running" || r.turn_started_at === null) continue;
        if (!(await drainHelperEvents(r))) continue; // unread ≠ silence
        const fresh = row(r.id);
        if (
          !fresh ||
          fresh.status !== "running" ||
          fresh.turn_started_at === null ||
          fresh.first_response_at !== null
        ) {
          continue;
        }
        const hPolicy = await policyForHelper(fresh);
        const latest = row(r.id);
        if (
          !latest ||
          latest.status !== "running" ||
          latest.turn_started_at === null ||
          latest.first_response_at !== null
        ) {
          continue;
        }
        if (nowMs - latest.turn_started_at > firstMsOf(latest, hPolicy)) {
          await finish(
            latest,
            "stalled",
            t()("wd.helperStalled", { id: latest.id }),
          );
        }
      }
    },

    /** The 60 s reconcile: relink dispatching rows AND cancelled rows
     * still lacking `thread_id` (the «отмена до thread_id» case — the
     * surfaced child is stopped), judge helpers by their thread's live
     * state (idle → the journal outcome, error → failed, gone → the
     * cascades), run the caller/delegation cascades, archive terminal
     * helpers after 24 h (marked rows only — never re-archived). */
    reconcile: async () => {
      const nowMs = now();
      const errors: string[] = [];
      for (const r of deps.store.listUnlinkedHelpers()) {
        try {
          await tryRelink(r);
        } catch (e) {
          errors.push(`helper#${r.id} relink: ${describeErr(e)}`);
        }
      }
      for (const r of deps.store.listActiveHelpers()) {
        try {
          if (r.thread_id && r.status === "running") {
            const thread = await deps.threads
              .get({ threadId: r.thread_id })
              .catch(() => undefined);
            if (!thread) {
              await finish(
                r,
                "failed",
                t()("wd.helperGone", { id: r.id }),
              );
            } else if (thread.archivedAt || thread.deletedAt) {
              await finish(
                r,
                "cancelled",
                t()("wd.helperRemoved", {
                  id: r.id,
                  kind: thread.deletedAt ? "deleted" : "archived",
                }),
              );
            } else if (thread.status === "idle") {
              await idleOutcome(r);
            } else if (
              thread.status === "error" ||
              thread.status === "failed"
            ) {
              await failedOutcome(r);
            }
          }
          // Cascades: the caller delegation left `running`, or the
          // caller thread vanished.
          const fresh = row(r.id);
          if (fresh && HELPER_ACTIVE.has(fresh.status)) {
            if (fresh.caller_delegation_id !== null) {
              const d = deps.store.get(fresh.caller_delegation_id);
              if (
                !d ||
                (d.status !== "running" && d.status !== "dispatching")
              ) {
                await cancelRow(fresh);
                continue;
              }
            }
            const caller = await deps.threads
              .get({ threadId: fresh.caller_thread_id })
              .catch(() => undefined);
            if (!caller || caller.archivedAt || caller.deletedAt) {
              await cancelHelpersOfCaller(fresh.caller_thread_id);
            }
          }
        } catch (e) {
          errors.push(`helper#${r.id}: ${describeErr(e)}`);
        }
      }
      // §19.6: terminal helpers' threads archived after 24 h — the
      // `archived_at` mark keeps the pass from re-archiving every beat.
      if (deps.threads.archive) {
        for (const r of deps.store.listHelpersForArchive(
          nowMs - HELPER_ARCHIVE_AFTER_MS,
        )) {
          const archived = await deps.threads
            .archive({ threadId: r.thread_id! })
            .then(() => true)
            .catch(() => false);
          if (archived) deps.store.markHelperArchived(r.id);
        }
      }
      return { errors };
    },
  };
}

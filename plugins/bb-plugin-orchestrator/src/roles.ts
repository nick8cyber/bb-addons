/**
 * Agent roles (spec §13): the three MVP roles — `orchestrator` (default),
 * `executor`, `auditor` — as plugin constants: instruction text (≤ 2500
 * characters each, the §3 budget), the `delegates` flag that decides the
 * §3 coordinator question, and the role's plugin tools and skills.
 *
 * The role binding lives in `thread_roles` (source of truth); the new-chat
 * window's current pick lives in `pending_roles`. The `message.dispatch`
 * hook decides the role once, on a thread's first message; `configure`
 * only reads it. Everything here is synchronous and allocation-free to
 * call — the hook runs under the server-wide dispatch lock.
 */

import { basename } from "node:path";
import type {
  MessageDispatchHookContext,
  MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import type { ThreadRoleSource } from "./store.js";
import { levelRole, type Policy, type PolicyIssue } from "./policy.js";
import { T_RU, type T } from "./i18n/index.js";

/** §3 budget: one role instruction ≤ 2500 chars (role + rule ≤ 4096). */
export const ROLE_INSTRUCTIONS_MAX = 2500;

/** §18.6: the handoff file path in the default role texts — the
 * `handoffPath` setting substitutes it. */
export const DEFAULT_HANDOFF_PATH = "$BB_THREAD_STORAGE/HANDOFF.md";

/** §18.6: `handoffPath` is one line of at most 256 characters. */
export const HANDOFF_PATH_MAX = 256;

/**
 * §18.6: validation error for `handoffPath`, or null when the value is
 * usable (empty falls back to DEFAULT_HANDOFF_PATH). The setting schema
 * refuses bad writes; this catches values that bypassed it.
 */
export function handoffPathError(
  text: string | undefined,
  t: T = T_RU,
): string | null {
  if (text === undefined) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/[\r\n]/.test(trimmed)) return t("role.handoffOneLine");
  return trimmed.length > HANDOFF_PATH_MAX
    ? t("role.handoffTooLong", {
        max: HANDOFF_PATH_MAX,
        len: trimmed.length,
      })
    : null;
}

/** §18.6: the review level's name in the orchestrator text without a
 * policy (and when the policy declares no auditor level). */
export const DEFAULT_REVIEW_LEVEL = "review";

export type RoleId =
  | "orchestrator"
  | "executor"
  | "auditor"
  | "release-auditor"
  | "researcher"
  | "helper"
  | "architect";

export const ROLE_IDS: readonly RoleId[] = [
  "orchestrator",
  "executor",
  "auditor",
  "release-auditor",
  "researcher",
  "helper",
  "architect",
];

/** §13.1 rev 20: `release-auditor` is never offered in the new-chat
 * window — only a `release` pipeline dispatch assigns it (source
 * `delegate`). The RPC enum and the composer list use this subset. */
export const PICKABLE_ROLE_IDS = [
  "orchestrator",
  "executor",
  "auditor",
] as const;

/** §19.3 (r33): the new-chat window's full option list — `none`
 * («Без плагина» / "No plugin") FIRST. `PICKABLE_ROLE_IDS` stays the
 * `roleTexts`-customizable subset; `none`, `helper` and
 * `release-auditor` are never offered or customizable. */
export const WINDOW_ROLE_IDS = [
  "none",
  ...PICKABLE_ROLE_IDS,
  // §21.1 (r33): researcher is a real window pick — a chat that only
  // searches the internet without touching the project.
  "researcher",
  // §30.1 (r34): architect designs and validates architecture & contracts.
  "architect",
] as const;

// §15 (r34): Default role is executor by owner decision (15.11) and UI parity (app.tsx).
export const DEFAULT_ROLE: RoleId = "executor";

export interface RoleDefinition {
  id: RoleId;
  /** §13.1: may this role hand work out — the §3 coordinator question. */
  delegates: boolean;
  instructions: string;
  tools: readonly string[];
  skills: readonly string[];
}

/**
 * §18.6: role texts are composed — the BODY (with `{handoff}` and
 * `{review}` substitutions, `roleTexts` may append to it) plus the
 * MANDATORY tail the plugin always adds itself: the sudo/packages/host
 * ban (§17.1) on doers and the JSON verdict line (r31) on `auditor`.
 * The user cannot remove the mandatory parts via `roleTexts`.
 * `release-auditor` is not customizable at all.
 */
const ROLE_BODY_KEYS: Record<RoleId, string> = {
  orchestrator: "role.body.orchestrator",
  executor: "role.body.executor",
  auditor: "role.body.auditor",
  "release-auditor": "role.body.releaseAuditor",
  researcher: "role.body.researcher",
  helper: "role.body.helper",
  architect: "role.body.architect",
};

const ROLE_MANDATORY_KEYS: Partial<Record<RoleId, string>> = {
  orchestrator: "role.mand.orchestrator",
  executor: "role.mand.executor",
  auditor: "role.mand.auditor",
  helper: "role.mand.helper",
};

/**
 * §18.6: the effective instruction text — body with `{handoff}`/`{review}`
 * substituted, the optional `roleTexts` addition, and the mandatory tail
 * LAST so no `roleTexts` value can remove it.
 */
export function roleInstructions(
  id: RoleId,
  opts?: {
    /** The `roleTexts` addition for this role (trimmed). */
    extra?: string | undefined;
    /** The `handoffPath` setting; default DEFAULT_HANDOFF_PATH. */
    handoffPath?: string | undefined;
    /** The review level's name from the policy (orchestrator text). */
    reviewLevel?: string | undefined;
    /** §18.1: the language catalog (defaults to T_RU). */
    t?: T | undefined;
    /** §35.6 (PLUG-455): approval mode from plugin settings ("auto" | "manual" | null). */
    approvalMode?: "auto" | "manual" | null | undefined;
  },
): string {
  const t = opts?.t ?? T_RU;
  const body = t(ROLE_BODY_KEYS[id]!, {
    handoff: opts?.handoffPath ?? DEFAULT_HANDOFF_PATH,
    review: opts?.reviewLevel ?? DEFAULT_REVIEW_LEVEL,
  });
  // §18.6: `release-auditor` is not customizable — `roleTexts` keys are
  // rejected at parse, and the composer ignores an addition here too.
  const extra =
    id === "release-auditor" ? undefined : opts?.extra?.trim();
  // §25 п.4 (r33.4): every role text carries the owner-only role-change
  // line — the setThreadRole RPC is reachable by any user process, so
  // the agent must never call it itself. It sits BEFORE the per-role
  // mandatory tail so the auditor's verdict line stays last.
  const ownerLine = t("role.mand.roleOwner");
  const mandatoryKey = ROLE_MANDATORY_KEYS[id];
  const mandatory = mandatoryKey ? t(mandatoryKey) : undefined;
  const autoKey =
    opts?.approvalMode === "auto" && (id === "orchestrator" || id === "architect")
      ? `role.auto.${id}`
      : undefined;
  const autoText = autoKey ? t(autoKey) : undefined;
  return (
    body +
    (autoText ? `\n${autoText}` : "") +
    (extra ? `\n${extra}` : "") +
    `\n${ownerLine}` +
    (mandatory ? `\n${mandatory}` : "")
  );
}

/**
 * §18.6: the review level's name in the orchestrator text — `review`
 * when the policy declares it, else the first auditor level (never the
 * pipeline's `release-audit`), else the literal default.
 */
export function reviewLevelName(
  policy: Policy | null | undefined,
): string {
  if (policy) {
    if (
      policy.levels["review"] &&
      levelRole(policy, "review") === "auditor"
    ) {
      return "review";
    }
    const alt = Object.keys(policy.levels).find(
      (n) => n !== "release-audit" && levelRole(policy, n) === "auditor",
    );
    if (alt) return alt;
  }
  return DEFAULT_REVIEW_LEVEL;
}

/** The roles `roleTexts` may add text to — `release-auditor` excluded. */
export type CustomizableRoleId = (typeof PICKABLE_ROLE_IDS)[number];

export interface RoleTextsLoad {
  /** The per-role additions; EMPTY whenever `errors` is non-empty — a
   * malformed document is ignored whole, never partially applied. */
  texts: Partial<Record<CustomizableRoleId, string>>;
  errors: PolicyIssue[];
}

/**
 * §18.6: the `roleTexts` setting — a JSON object whose only keys are
 * `orchestrator`, `executor`, `auditor`; each value is appended to that
 * role's text (the mandatory parts always come after it). An addition
 * that pushes the composed text over the §3 2500-char budget is an
 * error, as is any other key.
 */
export function parseRoleTexts(
  text: string | undefined,
  opts?: {
    /** §18.6: the REAL `handoffPath`/`reviewLevel` substitutions — the
     * 2500-char limit is checked on the composed text with them, not
     * the defaults. */
    handoffPath?: string | undefined;
    reviewLevel?: string | undefined;
    /** §18.1: parse errors — the language catalog. */
    t?: T;
    /** §35.6 (PLUG-455): approval mode */
    approvalMode?: "auto" | "manual" | null | undefined;
  },
): RoleTextsLoad {
  const t = opts?.t ?? T_RU;
  const errors: PolicyIssue[] = [];
  const texts: RoleTextsLoad["texts"] = {};
  const done = (): RoleTextsLoad => ({ texts: {}, errors });
  if (!text || text.trim() === "") return { texts, errors };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    errors.push({
      path: "$",
      message: t("role.badJson", { error: (e as Error).message }),
    });
    return done();
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push({ path: "$", message: t("role.notObject") });
    return done();
  }
  for (const [key, value] of Object.entries(raw)) {
    const path = `roleTexts.${key}`;
    if (
      !(PICKABLE_ROLE_IDS as readonly string[]).includes(key)
    ) {
      errors.push({
        path,
        message: t("role.badKeys"),
      });
      continue;
    }
    if (typeof value !== "string") {
      errors.push({ path, message: t("role.mustBeString") });
      continue;
    }
    const extra = value.trim();
    if (!extra) continue;
    if (
      roleInstructions(key as RoleId, {
        extra,
        handoffPath: opts?.handoffPath,
        reviewLevel: opts?.reviewLevel,
        t,
        approvalMode: opts?.approvalMode,
      }).length > ROLE_INSTRUCTIONS_MAX
    ) {
      errors.push({
        path,
        message: t("role.tooLong", { max: ROLE_INSTRUCTIONS_MAX }),
      });
      continue;
    }
    texts[key as CustomizableRoleId] = extra;
  }
  return errors.length ? done() : { texts, errors };
}

/** The needs-configuration line for a broken `roleTexts` document —
 * like `gitInstructionsError` the value is ignored until fixed. */
export function roleTextsError(
  load: RoleTextsLoad,
  t: T = T_RU,
): string | null {
  const first = load.errors[0];
  return first
    ? t("role.textsError", { path: first.path, message: first.message })
    : null;
}

export const ROLES: Record<RoleId, RoleDefinition> = {
  orchestrator: {
    id: "orchestrator",
    delegates: true,
    instructions: roleInstructions("orchestrator"),
    tools: [
      "orchestrator_delegate",
      "orchestrator_status",
      "orchestrator_cancel",
      "orchestrator_merge",
      "orchestrator_helper",
      "orchestrator_kb",
      "orchestrator_tell",
    ],
    skills: ["orchestrator-coordinator", "orchestrator-setup"],
  },
  executor: {
    id: "executor",
    delegates: false,
    instructions: roleInstructions("executor"),
    // §19.1: helpers are the executor's only fan-out — every other
    // spawn/dispatch path is forbidden by the role text and the §19.5
    // hook gate.
    // §26.4: orchestrator_kb for knowledge base reading and writing.
    tools: ["orchestrator_helper", "orchestrator_kb"],
    skills: [],
  },
  auditor: {
    id: "auditor",
    delegates: false,
    instructions: roleInstructions("auditor"),
    tools: [],
    skills: [],
  },
  "release-auditor": {
    id: "release-auditor",
    delegates: false,
    instructions: roleInstructions("release-auditor"),
    tools: [],
    skills: [],
  },
  // §21.1 (r33): researchers gather internet facts — no plugin tools,
  // no skills, no JSON verdict (ordinary turn completion is enough).
  researcher: {
    id: "researcher",
    delegates: false,
    instructions: roleInstructions("researcher"),
    tools: [],
    skills: [],
  },
  // §19.1-19.2: helpers are created by the plugin only — no tools, no
  // skills, never in the role window.
  helper: {
    id: "helper",
    delegates: false,
    instructions: roleInstructions("helper"),
    tools: [],
    skills: [],
  },
  // §30.1 (r34) / §39.1 (r34.43): architects design upfront and validate at
  // the end — no code modification tools, no delegation tools, no helpers;
  // `orchestrator_tell` is the sole peer channel to the project coordinator.
  architect: {
    id: "architect",
    delegates: false,
    instructions: roleInstructions("architect"),
    tools: ["orchestrator_tell"],
    skills: [],
  },
};

export const isRoleId = (value: unknown): value is RoleId =>
  typeof value === "string" && (ROLE_IDS as readonly string[]).includes(value);

/**
 * §4 step 4 + §13.2 + §2.3: a delegated thread's role from the dispatch
 * level — `release-audit` (the release pipeline's checking agent) maps to
 * `release-auditor`, a level with role `auditor` (or the historical bare
 * `review`) to `auditor`, every other level to `executor`. Without the
 * policy (tests, missing level) the name rule applies.
 */
export const roleForLevel = (
  level: string,
  policy?: Policy | null,
): RoleId =>
  level === "release-audit"
    ? "release-auditor"
    : levelRole(policy, level) === "auditor"
      ? "auditor"
      : // §21.2: a `research` level's dispatches are researchers — no
        // reviewByLevel entry decides this, the level's role does.
        levelRole(policy, level) === "researcher"
        ? "researcher"
        : levelRole(policy, level) === "architect"
          ? "architect"
          : "executor";

/** §19.1: helper spawns carry `helper#<id> · <title>` from birth. */
const HELPER_TITLE_RE = /^helper#(\d+) · /;

export const helperIdFromTitle = (title: string | null): number | null =>
  title ? Number(HELPER_TITLE_RE.exec(title)?.[1]) || null : null;

/** Dispatch titles carry the task key from birth: `<KEY> · <title>`. */
const TASK_KEY_TITLE_RE = /^([A-Z][A-Z0-9]+-\d+) · /;

export const taskKeyFromTitle = (title: string | null): string | null =>
  title ? TASK_KEY_TITLE_RE.exec(title)?.[1] ?? null : null;

/** §39.2 (PLUG-510): titles of lazily auto-created visible root coordinators. */
export const isAutoCoordinatorTitle = (
  title: string | null | undefined,
): boolean =>
  title === "Оркестратор" || title === "Orchestrator" || title === "coordinator";

/** The §13.2 п.2 hook inputs, already flattened from the hook context. */
export interface RoleDecisionFacts {
  threadId: string;
  /** `thread.status` — only a `"pending"` thread is still undecided. */
  status: string | null;
  originPluginId: string | null;
  title: string | null;
  sourceThreadId: string | null;
  parentThreadId: string | null;
  /** `attempt` — `"start-turn"` only; join-turn is never a first message. */
  attempt: string;
  /** `origin` — `"app"` names a thread born in the new-chat window. */
  origin: string | null;
  projectId: string;
  input?: MessageDispatchHookContext["input"] | null;
  visibility?: string | null;
}

/**
 * Synchronous SQLite reads only — the hook forbids CLI, network and await.
 * `threadRole` doubles as the "already decided" check and the side-chat
 * source lookup.
 */
export interface RoleDecisionProbes {
  threadRole(threadId: string): { role: string; source?: ThreadRoleSource } | undefined;
  byThreadId?(threadId: string): unknown;
  helperByThreadId?(threadId: string): unknown;
  threadFacts?(threadId: string): { projectId: string | null; parentThreadId?: string | null } | undefined;
  pendingRole(projectId: string): string | undefined;
  activeDelegationByTaskKey(taskKey: string): { level: string } | undefined;
  /**
   * The live parsed policy (in-memory, sync — the hook may not call out).
   * Drives the §2.3 level→role map; `null` while the policy is invalid
   * (§16.7: a root chat then gets no role — only the setup skill).
   * Absent probe = behave as before (valid, name-based role mapping).
   */
  policy?(): Policy | null;
  /**
   * §17.1 r26 (PLUG-211 Б2): plugin ids whose threads continue a human
   * chat (session handoff, chat compaction into a new thread) — their
   * thread inherits the source role, or takes the orchestrator default
   * without a decidable source. Absent probe = the default
   * `["handoff", "external-compact"]`.
   */
  userThreadPlugins?(): readonly string[];
  /** §19.3: the configurable default role (the `defaultRole` setting),
   * `none` included. An absent probe means the r33 default —
   * `executor`; a returned `undefined` means the setting is INVALID —
   * a `needs-configuration` state, no role is written. */
  defaultRole?(): RoleId | typeof NO_ROLE | undefined;
  /** §19.1: a `helper#<id>` spawn title is verified against the helpers
   * table before the helper role is written (a faked title alone does
   * not get it). */
  helperById?(id: number): {
    status: string;
    level?: string | null;
  } | undefined;
  /** §19.5: manual children of role threads pass only for the operator
   * allowlist of `originPluginId`s (the `allowForeignChildren`
   * setting). Absent probe / no match = refused. */
  allowForeignChildren?(originPluginId: string | null): boolean;
  /** §19.3.6: the hook records every seen thread's `createdAt` so the
   * synchronous `configure` can tell pre-r33 threads from new ones. */
  noteThreadSeen?(threadId: string, createdAt: number | undefined, projectId: string, parentThreadId: string | null): void;
}

/** §17.1: the recorded "no orchestrator role" verdict for plugin-/sdk-
 * born threads — the row keeps the §3 fallback criterion from issuing
 * coordinator tools to them at `configure` (audit Б3). */
export const NO_ROLE = "none";
export type HandoffRole = Exclude<RoleId, "helper" | "release-auditor"> | typeof NO_ROLE;
export type RecordInherited = (threadId: string, role: HandoffRole, source: string,
  via: "attachment" | "source-thread-id") => void;

export const HANDOFF_ATTACHMENT_NAME_RE = /^handoff-(thr_[a-zA-Z0-9_-]+)-\d+\.md$/;

export function handoffSourceFromInput(input: RoleDecisionFacts["input"]): string | undefined {
  let source: string | undefined;
  for (const item of input?.blocks ?? []) {
    if (item.type !== "localFile") continue;
    const pathName = item.path == null ? undefined : basename(item.path);
    if (item.name != null && pathName !== undefined && item.name !== pathName) continue;
    const match = HANDOFF_ATTACHMENT_NAME_RE.exec(item.name ?? pathName ?? "")?.[1];
    if (!match) continue;
    if (source !== undefined) return undefined;
    source = match;
  }
  return source;
}

/** §13.6: shared source gate for the dispatch hook and the history check. */
export function handoffSourceRole(
  threadId: string, projectId: string, sourceId: string, probes: RoleDecisionProbes,
): HandoffRole | undefined {
  if (!probes.byThreadId || !probes.helperByThreadId || !probes.threadFacts || sourceId === threadId) return;
  const facts = probes.threadFacts(sourceId);
  if (facts?.projectId !== projectId || facts.parentThreadId != null) return;
  const row = probes.threadRole(sourceId);
  if (!row?.source || row.source === "delegate" ||
      probes.byThreadId(sourceId) || probes.helperByThreadId(sourceId)) return;
  const { role } = row;
  if (role === NO_ROLE || (isRoleId(role) && role !== "helper" && role !== "release-auditor")) return role;
}

/** §17.1 r32 (§18.6): plugins continuing a human chat when the
 * `userThreadPlugins` setting is unset — EMPTY for a new installation;
 * an existing one keeps `handoff, external-compact` (or its own list)
 * in the explicit setting value. */
export const DEFAULT_USER_THREAD_PLUGINS: readonly string[] = [];

/**
 * §13.2 п.2 — the role rule, evaluated strictly in the spec's branch order.
 * Returns `null` when this dispatch is not the thread's first message (or
 * the role is already recorded) and nothing may be written.
 */
export function decideRole(
  facts: RoleDecisionFacts,
  probes: RoleDecisionProbes,
  recordInherited?: RecordInherited | null,
): RoleId | typeof NO_ROLE | null {
  if (facts.attempt !== "start-turn") return null;
  if (facts.status !== "pending") return null;
  if (probes.threadRole(facts.threadId)) return null;

  // §17.1 r26 (PLUG-211 Б2): plugins that continue a human chat.
  const userPlugins =
    probes.userThreadPlugins?.() ?? DEFAULT_USER_THREAD_PLUGINS;
  // §19.3: the hook records the selected role ALWAYS — an invalid
  // policy no longer drops the decision (§16.7 r33); the `defaultRole`
  // setting picks the fallback — `executor` by default, `none`
  // allowed, an invalid value = needs-configuration (no role written).
  const defaultRole: RoleId | typeof NO_ROLE | undefined =
    probes.defaultRole === undefined ? "executor" : probes.defaultRole();

  // 1. A thread created by `bb tasks dispatch` — or spawned by this
  //    plugin itself (§4 r30 д: `originPluginId = "orchestrator"`) — is
  //    an executor; its level decides auditor vs executor. §19.1: an
  //    own spawn titled `helper#<id> · …` backed by a helpers row is a
  //    helper.
  if (
    facts.originPluginId === "tasks" ||
    facts.originPluginId === "orchestrator"
  ) {
    const helperId = helperIdFromTitle(facts.title);
    if (helperId !== null) {
      const helper = probes.helperById?.(helperId);
      if (helper) {
        // §21.2: a helper on a researcher-role level is a researcher —
        // internet research without project tools.
        return levelRole(probes.policy?.(), helper.level ?? "") ===
          "researcher"
          ? "researcher"
          : "helper";
      }
    }
    const key = taskKeyFromTitle(facts.title);
    const row = key ? probes.activeDelegationByTaskKey(key) : undefined;
    if (row) return roleForLevel(row.level, probes.policy?.());
    // §39.2 Trap A (PLUG-510): lazy auto-spawned root coordinator has
    // originPluginId === "orchestrator" during its first message.dispatch hook.
    if (
      facts.originPluginId === "orchestrator" &&
      !facts.parentThreadId &&
      isAutoCoordinatorTitle(facts.title)
    ) {
      return "orchestrator";
    }
    return "executor";
  }
  // 2. A side chat / session handoff inherits the source thread's role —
  //    §19.3: including `none` (a none source stays none; strict mode
  //    never falls back to a plugin role).
  if (facts.sourceThreadId && facts.originPluginId !== "handoff") {
    const source = probes.threadRole(facts.sourceThreadId);
    if (source) {
      if (source.role === NO_ROLE) return NO_ROLE;
      if (isRoleId(source.role)) return source.role;
    }
  }
  if (facts.originPluginId === "handoff" && facts.parentThreadId == null &&
      facts.visibility !== "hidden" && recordInherited !== null) {
    const source = facts.sourceThreadId ?? handoffSourceFromInput(facts.input);
    if (source) {
      const role = handoffSourceRole(facts.threadId, facts.projectId, source, probes);
      if (role !== undefined) {
        recordInherited?.(facts.threadId, role, source, facts.sourceThreadId ? "source-thread-id" : "attachment");
        return role;
      }
    }
  }
  // 3. Any other child thread executes — except §19.4: a `none`
  //    parent's children are `none` too. (The §19.5 gate in
  //    `handleMessageDispatch` refuses manual children of role parents
  //    before this rule is reached; only plugin children and opt-ins
  //    arrive here.)
  if (facts.parentThreadId) {
    const parent = probes.threadRole(facts.parentThreadId);
    if (parent?.role === NO_ROLE) return NO_ROLE;
    return "executor";
  }
  // §17.1 r26 (PLUG-211 Б2): a user-continuation plugin's thread IS a
  //    human chat — the source's role already applied when decidable;
  //    without it the thread gets the configured default.
  if (facts.originPluginId && userPlugins.includes(facts.originPluginId)) {
    return defaultRole ?? null;
  }
  // 4. A chat from the new-thread window takes the project's current
  //    pick; §19.3: `none` («Без плагина») is a real pick now.
  if (facts.origin === "app") {
    const pending = probes.pendingRole(facts.projectId);
    if (pending === NO_ROLE) return NO_ROLE;
    if (
      pending !== undefined &&
      isRoleId(pending) &&
      pending !== "helper" &&
      pending !== "release-auditor"
    ) {
      return pending;
    }
    return defaultRole ?? null;
  }
  // 5. §19.4 (r33): a CLI thread without a parent gets NO role — bb
  //    cannot tell an agent from a human. Plugin-, sdk- and
  //    automation-born threads keep `none` as before.
  return NO_ROLE;
}

/**
 * The `message.dispatch` hook itself (§13.2 п.2 + §19.5). Fail-closed by
 * the SDK — a throw or a >10 s answer fails the attempt, and the pass
 * runs under one server lock — so the handler touches only synchronous
 * SQLite: no CLI, no network, no `await`.
 *
 * §19.5 (r33): the FIRST message of a manually spawned child whose
 * parent has a plugin role is REJECTED — a bare `bb thread spawn` from
 * a role thread is exactly the unsupervised-helper pattern r33 removes.
 * The child passes only when the plugin created it
 * (`originPluginId === "orchestrator"`), its spawning plugin is in
 * `userThreadPlugins`, or the operator enabled `allowForeignChildren`.
 * `onRejectedChild` runs the follow-up (background archival) outside the
 * hook's sync budget.
 */
export function handleMessageDispatch(
  context: MessageDispatchHookContext,
  probes: RoleDecisionProbes,
  record: (threadId: string, role: RoleId | typeof NO_ROLE) => void,
  warn?: (message: string) => void,
  opts?: {
    onRejectedChild?: (threadId: string) => void;
    rejectMessage?: string;
    recordInherited?: RecordInherited;
    logHandoffHint?: (header: string) => void;
  },
): MessageDispatchHookDecision {
  try {
    if (context.attempt === "start-turn" && context.thread.status === "pending" &&
        context.thread.originPluginId === "handoff" && context.thread.parentThreadId == null) {
      const firstBlock = context.input?.blocks?.[0];
      if (firstBlock?.type === "text") {
        const header = /^You are taking over an in-progress agent session handed off from [a-z0-9._-]{1,80}/i
          .exec(firstBlock.text)?.[0];
        if (header) opts?.logHandoffHint?.(header);
      }
    }
    // §19.3.6: every seen thread's createdAt goes to `thread_facts` —
    // the synchronous configure reads it for the old/new cutoff.
    probes.noteThreadSeen?.(
      context.thread.id, context.thread.createdAt, context.project.id,
      context.thread.parentThreadId ?? null,
    );
    if (
      context.attempt === "start-turn" &&
      context.thread.status === "pending" &&
      context.thread.parentThreadId &&
      !probes.threadRole(context.thread.id)
    ) {
      const parentRole = probes.threadRole(
        context.thread.parentThreadId,
      )?.role;
      const pluginId = context.thread.originPluginId;
      const userPlugins =
        probes.userThreadPlugins?.() ?? DEFAULT_USER_THREAD_PLUGINS;
      if (
        parentRole !== undefined &&
        isRoleId(parentRole) &&
        pluginId !== "orchestrator" &&
        !(pluginId !== null && userPlugins.includes(pluginId)) &&
        !(probes.allowForeignChildren?.(pluginId) ?? false)
      ) {
        opts?.onRejectedChild?.(context.thread.id);
        return {
          action: "reject",
          message:
            opts?.rejectMessage ??
            "a plugin-role thread creates helpers only through " +
              "orchestrator_helper, executors — through delegate",
        };
      }
    }
    let inherited = false;
    const recordInherited = opts?.recordInherited;
    const role = decideRole(
      {
        threadId: context.thread.id,
        status: context.thread.status,
        originPluginId: context.thread.originPluginId,
        title: context.thread.title ?? context.thread.titleFallback,
        sourceThreadId: context.thread.sourceThreadId,
        parentThreadId: context.thread.parentThreadId,
        attempt: context.attempt,
        origin: context.origin,
        projectId: context.project.id,
        input: context.input,
        visibility: context.thread.visibility,
      },
      probes,
      recordInherited ? (...args) => {
        recordInherited(...args);
        inherited = true;
      } : null,
    );
    if (role && !inherited) record(context.thread.id, role);
  } catch (e) {
    warn?.(e instanceof Error ? e.message : String(e));
  }
  return { action: "proceed" };
}

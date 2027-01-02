/**
 * Policy loading and validation (spec §2). The policy is JSON in the
 * `policy` plugin setting; an empty or invalid policy puts the plugin in
 * `needs-configuration` and makes `delegate` refuse calls.
 *
 * Structural errors carry a JSON path (`levels.simple.chain[0]`); a missing
 * preset is a warning, not an error — the route is marked unavailable and a
 * level whose whole chain is unavailable refuses delegation at call time.
 */
import { OrchestratorError } from "./errors.js";
import { DEFAULT_MAX_REVIEW_ROUNDS } from "./transition-matrix.js";
import { RU } from "./i18n/ru.js";
import { T_RU, type T } from "./i18n/index.js";
import {
  effectiveRouteTrust,
  executionModeForTrust,
  zeroLeakGate,
  type ZeroLeakExecutionMode,
  type ZeroLeakPrivacy,
} from "./zero-leak-gate.js";
import {
  classifyGuardedRoute,
  DEFAULT_PUBLIC_EGRESS_PORT,
  MAX_PUBLIC_EGRESS_GATEWAYS,
  STATIC_REVIEW_PROVIDERS,
} from "./public-egress.js";

/** §20.1 п.5: the queue wait when the route sets no
 * `routeBusyWaitSeconds`. */
export const DEFAULT_ROUTE_BUSY_WAIT_SECONDS = 1200;

/** §2 rule 9 / ADR-0055: default ceiling for review amendment rounds
 * (single source: transition-matrix.ts). */
export { DEFAULT_MAX_REVIEW_ROUNDS };

export function resolveMaxReviewRounds(policy?: Policy | null): number {
  const value = policy?.maxReviewRounds;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20
    ? value
    : DEFAULT_MAX_REVIEW_ROUNDS;
}

export interface PolicyRoute {
  preset: string;
  provider: string;
  quotaGroup?: string;
  quotaPatterns?: string[];
  /** §52.1 п.3 (PLUG-591): monthly/weekly limit texts of this route. */
  longQuotaPatterns?: string[];
  unavailablePatterns?: string[];
  /** §2 rule 4: per-route first-response window, overrides the global one. */
  firstResponseSeconds?: number;
  /** §16.5: no turn for this long → one coordinator message (default 600). */
  startSeconds?: number;
  /** §16.5: response silence this long → one coordinator message (default 1800). */
  idleSeconds?: number;
  /** §20.1 п.5 (r34.4): parallel dispatches cap for this route; the
   * excess stays `dispatching` in the `queued_at` queue. Counted per
   * quota group. */
  maxActive?: number;
  /** §20.1 п.5: how long a queued dispatch waits for a busy route before
   * the next chain route is tried (default 1200). */
  routeBusyWaitSeconds?: number;
  /** §34.1 (ADR-0037): explicit model name for route matching / reviewer ≠ executor. */
  model?: string;
  /** §33.0: explicit route trust. Without it the provider table decides. */
  trust?: "trusted-local" | "trusted-cloud" | "public";
  /** §33.0: read for forward compatibility only — it does NOT weaken
   * the temporary zero-leak block. */
  confidentialPathsAllowed?: boolean;
}

/** §2.3: what a level's delegation does — executes, only checks, or
 * researches (§21). */
export type LevelRole = "auditor" | "executor" | "researcher" | "architect" | "spec";

export interface PolicyLevel {
  description?: string;
  /** §2.3: `auditor` marks a review level; default `executor`, except a
   * level named `review` which stays `auditor` as before. */
  role?: LevelRole;
  /** custom-roles §12.2: bare id of the role pack bound to this level. */
  rolePack?: string;
  chain: string[];
  autoFallback?: boolean;
}

export interface PolicyLimits {
  maxActive?: number;
  perLevel?: Record<string, number>;
}

export interface CoordinatorFailoverCandidate {
  provider: string;
  model?: string;
  effort?: string;
}

export interface CoordinatorFailoverConfig {
  enabled: boolean;
  chain: CoordinatorFailoverCandidate[];
  /** §59.7: a role's own chain replaces `chain`, never extends it. */
  chains?: Partial<Record<CoordinatorFailoverRole, CoordinatorFailoverCandidate[]>>;
  cooldownMinutes: number;
  maxFailoversPerHour: number;
}

const COORDINATOR_FAILOVER_ROLES = ["orchestrator", "architect"] as const;
export type CoordinatorFailoverRole = (typeof COORDINATOR_FAILOVER_ROLES)[number];

/** §59.7 п.2: the only place that picks between a role's chain and `chain`. */
export const coordinatorFailoverChain = (
  config: CoordinatorFailoverConfig, role: CoordinatorFailoverRole,
): CoordinatorFailoverCandidate[] => config.chains?.[role] ?? config.chain;

export function coordinatorFailoverTrusted(provider: string, routes: Policy["routes"]): boolean {
  return effectiveRouteTrust({ provider }).trust !== "public" ||
    Object.values(routes).some((route) => route.provider === provider &&
      route.trust !== undefined && effectiveRouteTrust(route).trust !== "public");
}

export interface PresetDetail {
  environmentKind?: string | null;
  baseBranch?: string | null;
  providerId?: string | null;
}

export interface Policy {
  version: 1;
  coordinatorFailover?: CoordinatorFailoverConfig;
  /** §2 rule 11 (r34.98, PLUG-667): preset for auto-creating a root coordinator in `orchestrator_tell`. */
  coordinatorPreset?: string;
  limits?: PolicyLimits;
  firstResponseSeconds?: number;
  /** §17.2 (e2e 8): first-response window for `--preset` one-off routes
   * when no policy route on the same provider carries its own
   * `firstResponseSeconds`, e.g. `{"codex": 300}`. */
  firstResponseSecondsByProvider?: Record<string, number>;
  maxRunSeconds?: number;
  /** §18.5 (PLUG-245): таймауты сторожа/плагина — по ключам. */
  timing?: PolicyTiming;
  /** §2.3: executor level → the auditor level that reviews its work. */
  reviewByLevel?: Record<string, string>;
  /** §28.2 п. 3: per-node timeout, retry limits, and level assignment. */
  node_policy?: PolicyNodePolicy;
  /** §20.3 (r34.4): alias → canonical name dictionaries. A direct
   * config match always wins over an alias lookup; chains resolve to
   * the terminal name; cycles are rejected at validation
   * (`policy-error: alias-cycle`). */
  routeAliases?: Record<string, string>;
  presetAliases?: Record<string, string>;
  quotaGroupAliases?: Record<string, string>;
  levels: Record<string, PolicyLevel>;
  routes: Record<string, PolicyRoute>;
  /** §31 / §34.3: Configuration for checks node. */
  checks?: PolicyChecksConfig;
  /** §31.7 (r34.2): Configuration for route limits on fix/simple routes. */
  routeLimits?: RouteLimitsConfig;
  /** §31.9 (ADR-0032): spec-before-code gate enforcement flag */
  specBeforeCode?: boolean;
  /** §2 rule 9 (PLUG-432): ceiling for review amendment rounds, default 6. */
  maxReviewRounds?: number;
  /** §33.0: bb projects whose repositories are public. Absent/empty —
   * every project is private by default (fail-closed). */
  publicProjects?: string[];
  /** §33.0: confidential path globs; while the sandbox is absent any
   * non-empty list makes every project confidential for public routes. */
  confidentialPaths?: string[];
  /** §64.2: global-only configuration for untrusted `public` gateways behind
   * the local egress guard. */
  publicEgress?: PolicyPublicEgress;
  /** Presets facts and base branches */
  presets?: Record<string, { baseBranch?: string | null; environmentKind?: string | null }>;
  presetDetails?: ReadonlyMap<string, PresetDetail>;
}

/** §64.2 п.1: global-only configuration for untrusted `public` gateways
 * behind the local egress guard. */
export interface PolicyPublicEgress {
  /** Up to 32 gateway ids enabled for guarded execution (e.g. `["a6api"]`). */
  gateways: string[];
  /** Private BB project ids whose redacted code the owner allows on guarded gateways. */
  projects: string[];
  /** Local loopback port for the egress guard (1024–65535, default 18791). */
  port: number;
}

/** §31.7: Route boundaries configuration for fix and simple routes. */
export interface RouteLimitsConfig {
  maxFiles?: number;
  maxLines?: number;
  specPaths?: string[];
  migrationPaths?: string[];
  apiPaths?: string[];
  acceptanceDir?: string;
}

/** §28.2 п. 3: Конфигурация узлов (node_policy): таймаут, попытки, уровень. */
export interface PolicyNodeConfig {
  timeout_seconds?: number;
  max_retries?: number;
  level?: string;
}

export type PolicyNodePolicy = Record<string, PolicyNodeConfig>;

/** §18.5: настраиваемые таймауты сторожа (policy.timing). */
export interface PolicyTiming {
  /** Холд квоты/маршрута после quota/unavailable (default 15). */
  quotaHoldMinutes?: number;
  /** §52.5 п.1 (PLUG-591): холд месячного/недельного лимита без времени
   * сброса и шаг пробы (default 1440). */
  longQuotaHoldMinutes?: number;
  /** Повторная строка «ждёт решения» не чаще (default 10). */
  approvalRepeatMinutes?: number;
  /** Окно неизвестного результата раздачи (default 5). */
  postDispatchGraceMinutes?: number;
  /** Окно ожидания BB-нотифика о результате (default 120 с). */
  bbNotifyWaitSeconds?: number;
  /** §5.6 (r33.11): порог простоя координатора до напоминания #1
   * (default 5 мин). */
  coordinatorIdleMinutes?: number;
  /** §5.6 (r33.11): напоминаний до эскалации владельцу (default 3). */
  coordinatorMaxNudges?: number;
  /** §5.6 (r33.11): сторож координатора включён (default true). */
  coordinatorWatchdogEnabled?: boolean;
  /** §5.6 (r34.1): предел неактивности координатора — тред без
   * пользовательского хода или продуктивного действия старше этого
   * возраста сторож не будит никогда (default 24 ч). */
  coordinatorMaxThreadAgeHours?: number;
  /** §34.4 (ADR-0037): будильник очереди для задач в queued (default 30 мин). */
  queueStallMinutes?: number;
  /** ADR-0049: bounded verdict-read failure ticks before review-verdict-unreadable. */
  reviewVerdictMaxAttempts?: number;
}

export interface PolicyChecksConfig {
  timeout_seconds?: number;
  allowedEnvVars?: readonly string[];
  extraEnvVars?: string[];
  commands?: string[];
}

export interface PolicyIssue {
  path: string;
  message: string;
}

export interface PolicyLoad {
  /** Normalized policy, or null when `errors` is non-empty. */
  policy: Policy | null;
  errors: PolicyIssue[];
  /** Non-fatal findings — e.g. a route naming a preset that does not exist. */
  warnings: PolicyIssue[];
  /** Routes rejected by warnings; delegating to them is refused. */
  unavailableRoutes: string[];
}

/** Compat export — the `ru` catalog value; language-aware callers use
 * `t("pol.empty")`. */
export const EMPTY_POLICY_MESSAGE = RU["pol.empty"]!;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const isNonEmptyString = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0;

const isPositiveInt = (x: unknown): x is number =>
  typeof x === "number" && Number.isInteger(x) && x >= 1;

/**
 * Parse and validate the raw `policy` setting. `knownPresets` is the set of
 * existing preset names and ids from `bb tasks preset list`; when undefined,
 * the preset-existence check (rule 2, warning side) is skipped.
 */
function parseCoordinatorFailover(
  raw: unknown, routes: Policy["routes"], err: (path: string, message: string) => void, t: T,
): CoordinatorFailoverConfig | undefined {
  const path = "coordinatorFailover";
  if (raw === undefined) return;
  if (!isRecord(raw)) {
    err(path, t("pol.notObject"));
    return;
  }
  const checkKeys = (record: Record<string, unknown>, keys: string[], at: string) => {
    for (const key of Object.keys(record)) {
      if (!keys.includes(key)) err(`${at}.${key}`, t("pol.coordFailoverUnknownKey"));
    }
  };
  checkKeys(raw, ["enabled", "chain", "chains", "cooldownMinutes", "maxFailoversPerHour"], path);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    err(`${path}.enabled`, t("pol.isBool"));
  }
  const enabled = raw.enabled === true;
  const parseChain = (
    rawChain: unknown, chainPath: string, min: number,
  ): CoordinatorFailoverCandidate[] => {
    const chain: CoordinatorFailoverCandidate[] = [];
    if (!Array.isArray(rawChain) || rawChain.length < min || rawChain.length > 8) {
      err(chainPath, t("pol.coordFailoverChain", { min }));
      return chain;
    }
    const seen = new Set<string>();
    const efforts = ["none", "low", "medium", "high", "xhigh", "ultracode", "max", "ultra"];
    rawChain.forEach((value: unknown, index: number) => {
      const at = `${chainPath}[${index}]`;
      if (!isRecord(value)) {
        err(at, t("pol.notObject"));
        return;
      }
      checkKeys(value, ["provider", "model", "effort"], at);
      const { provider, model, effort } = value;
      if (!isNonEmptyString(provider) || /\s/.test(provider)) {
        err(`${at}.provider`, t("pol.coordFailoverProvider"));
        return;
      }
      if (!coordinatorFailoverTrusted(provider, routes)) {
        err(`${at}.provider`, t("pol.coordFailoverPublic", { provider }));
      }
      if (model !== undefined && !isNonEmptyString(model)) {
        err(`${at}.model`, t("pol.nonEmptyString"));
      }
      if (effort !== undefined && (typeof effort !== "string" || !efforts.includes(effort))) {
        err(`${at}.effort`, t("pol.coordFailoverEffort"));
      }
      const pair = JSON.stringify([provider, model]);
      if (seen.has(pair)) err(at, t("pol.coordFailoverDuplicate"));
      seen.add(pair);
      chain.push({
        provider,
        ...(typeof model === "string" ? { model } : {}),
        ...(typeof effort === "string" ? { effort } : {}),
      });
    });
    return chain;
  };
  const chain = parseChain(raw.chain === undefined ? [] : raw.chain, `${path}.chain`, enabled ? 1 : 0);
  // §59.7 п.3: an empty role chain is an error even with `enabled: false`.
  let chains: CoordinatorFailoverConfig["chains"];
  if (raw.chains !== undefined) {
    if (!isRecord(raw.chains)) {
      err(`${path}.chains`, t("pol.notObject"));
    } else {
      checkKeys(raw.chains, [...COORDINATOR_FAILOVER_ROLES], `${path}.chains`);
      chains = {};
      for (const role of COORDINATOR_FAILOVER_ROLES) {
        if (raw.chains[role] === undefined) continue;
        chains[role] = parseChain(raw.chains[role], `${path}.chains.${role}`, 1);
      }
    }
  }
  const limit = (key: string, fallback: number, max: number): number => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max) return value;
    err(`${path}.${key}`, t("pol.coordFailoverLimit", { max }));
    return fallback;
  };
  return {
    enabled, chain,
    ...(chains ? { chains } : {}),
    cooldownMinutes: limit("cooldownMinutes", 30, 1440),
    maxFailoversPerHour: limit("maxFailoversPerHour", 2, 10),
  };
}

export function parsePolicy(
  text: string | undefined,
  knownPresets?: ReadonlySet<string>,
  /** §16.8: preset name/id → facts; used for the executor-worktree warning, base branch, and coordinatorPreset trust check. */
  presetDetails?: ReadonlyMap<string, PresetDetail>,
  /** §18.1 (PLUG-247a): parse messages come from the language catalog. */
  t: T = T_RU,
): PolicyLoad {
  const errors: PolicyIssue[] = [];
  const warnings: PolicyIssue[] = [];
  const unavailableRoutes: string[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) =>
    warnings.push({ path, message });
  const done = (): PolicyLoad => ({
    policy: null,
    errors,
    warnings,
    unavailableRoutes,
  });

  if (!text || text.trim() === "") {
    err("policy", t("pol.empty"));
    return done();
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    err("$", t("pol.badJson", { error: (e as Error).message }));
    return done();
  }
  if (!isRecord(raw)) {
    err("$", t("pol.notObject"));
    return done();
  }

  // Rule 1.
  if (raw.version !== 1) err("version", t("pol.version"));

  const routesRaw = isRecord(raw.routes) ? raw.routes : undefined;
  if (!routesRaw) err("routes", t("pol.routesReq"));

  // Routes.
  const routes: Record<string, PolicyRoute> = {};
  if (routesRaw) {
    for (const [name, value] of Object.entries(routesRaw)) {
      const path = `routes.${name}`;
      if (!isRecord(value)) {
        err(path, t("pol.routeObject"));
        continue;
      }
      if (!isNonEmptyString(value.preset)) {
        err(`${path}.preset`, t("pol.presetReq"));
      }
      if (!isNonEmptyString(value.provider)) {
        err(`${path}.provider`, t("pol.providerReq"));
      }
      if (value.quotaGroup !== undefined && !isNonEmptyString(value.quotaGroup)) {
        err(`${path}.quotaGroup`, t("pol.nonEmptyString"));
      }
      // Rules 5 + 6: quota and removed-model pattern lists share the shape.
      const patternsOf = (
        key: "quotaPatterns" | "longQuotaPatterns" | "unavailablePatterns",
      ): string[] | undefined => {
        const raw = value[key];
        if (raw === undefined) return undefined;
        if (!Array.isArray(raw)) {
          err(`${path}.${key}`, t("pol.stringArray"));
          return undefined;
        }
        if (raw.length > 20) err(`${path}.${key}`, t("pol.maxPatterns"));
        const bad = raw.findIndex((p) => !isNonEmptyString(p));
        if (bad >= 0) {
          err(`${path}.${key}[${bad}]`, t("pol.nonEmptyString"));
          return undefined;
        }
        return raw.map((p) => (p as string).trim());
      };
      const quotaPatterns = patternsOf("quotaPatterns");
      const longQuotaPatterns = patternsOf("longQuotaPatterns");
      const unavailablePatterns = patternsOf("unavailablePatterns");
      // Rule 4, per route: a cold-start-heavy provider gets its own window.
      let routeFirst: number | undefined;
      if (value.firstResponseSeconds !== undefined) {
        const v = value.firstResponseSeconds;
        if (typeof v !== "number" || v < 30 || v > 600) {
          err(`${path}.firstResponseSeconds`, t("pol.seconds30600"));
        } else {
          routeFirst = v;
        }
      }
      // §16.5, per route: the stall notices — `startSeconds` (no turn
      // began) and `idleSeconds` (response silence) — one message each.
      let routeStart: number | undefined;
      if (value.startSeconds !== undefined) {
        const v = value.startSeconds;
        if (typeof v !== "number" || v < 30) {
          err(`${path}.startSeconds`, t("pol.numGe30"));
        } else {
          routeStart = v;
        }
      }
      let routeIdle: number | undefined;
      if (value.idleSeconds !== undefined) {
        const v = value.idleSeconds;
        if (typeof v !== "number" || v < 60) {
          err(`${path}.idleSeconds`, t("pol.numGe60"));
        } else {
          routeIdle = v;
        }
      }
      // §20.2 (r34.4): `tools`, `maxPromptBytes`, `splitPackets` are
      // removed fields — a policy carrying them still loads (no
      // breaking change) but registers a deprecation warning; the
      // route itself is always treated as a tools-capable one.
      if (value.tools !== undefined) {
        warn(`${path}.tools`, t("pol.toolsDeprecated"));
      }
      if (value.maxPromptBytes !== undefined || value.splitPackets !== undefined) {
        warn(`${path}.packetFields`, t("pol.packetFieldsDeprecated"));
      }
      const numField = (
        key: "maxActive" | "routeBusyWaitSeconds",
      ): number | undefined => {
        const v = value[key];
        if (v === undefined) return undefined;
        if (!isPositiveInt(v)) {
          err(`${path}.${key}`, t("pol.intGe1"));
          return undefined;
        }
        return v;
      };
      const routeMaxActive = numField("maxActive");
      const routeBusyWait = numField("routeBusyWaitSeconds");
      let trust: PolicyRoute["trust"];
      if (value.trust !== undefined) {
        if (
          value.trust === "trusted-local" ||
          value.trust === "trusted-cloud" ||
          value.trust === "public"
        ) {
          trust = value.trust;
        } else {
          err(`${path}.trust`, t("pol.trustEnum"));
        }
      }
      let confidentialPathsAllowed: boolean | undefined;
      if (value.confidentialPathsAllowed !== undefined) {
        if (typeof value.confidentialPathsAllowed === "boolean") {
          confidentialPathsAllowed = value.confidentialPathsAllowed;
        } else {
          err(`${path}.confidentialPathsAllowed`, t("pol.isBool"));
        }
      }
      if (isNonEmptyString(value.preset) && isNonEmptyString(value.provider)) {
        routes[name] = {
          preset: value.preset,
          provider: value.provider,
          ...(isNonEmptyString(value.quotaGroup)
            ? { quotaGroup: value.quotaGroup }
            : {}),
          ...(quotaPatterns ? { quotaPatterns } : {}),
          ...(longQuotaPatterns ? { longQuotaPatterns } : {}),
          ...(unavailablePatterns ? { unavailablePatterns } : {}),
          ...(routeFirst !== undefined
            ? { firstResponseSeconds: routeFirst }
            : {}),
          ...(routeStart !== undefined ? { startSeconds: routeStart } : {}),
          ...(routeIdle !== undefined ? { idleSeconds: routeIdle } : {}),
          ...(routeMaxActive !== undefined
            ? { maxActive: routeMaxActive }
            : {}),
          ...(routeBusyWait !== undefined
            ? { routeBusyWaitSeconds: routeBusyWait }
            : {}),
          ...(isNonEmptyString(value.model) ? { model: value.model } : {}),
          ...(trust !== undefined ? { trust } : {}),
          ...(confidentialPathsAllowed !== undefined
            ? { confidentialPathsAllowed }
            : {}),
        };
      }
    }
  }

  // §33.0 п.2: explicit elevation of a provider whose table default is
  // public is allowed (owner policy), but the validator must say what it
  // means while the sandbox is absent.
  for (const [name, route] of Object.entries(routes)) {
    if (
      route.trust !== undefined &&
      route.trust !== "public" &&
      effectiveRouteTrust({ provider: route.provider }).trust === "public"
    ) {
      warn(
        `routes.${name}.trust`,
        t("pol.trustElevated", {
          route: name,
          provider: route.provider,
          trust: route.trust,
        }),
      );
    }
  }

  // §20.3 (r34.4): the alias dictionaries — `Record<alias, canonical>`,
  // exact case, chains resolve to the terminal name; a cycle is a
  // blocking `policy-error: alias-cycle`. Parsed before the levels:
  // `routeAliases` applies to the chain-reference validation below.
  const aliasesOf = (
    key: "routeAliases" | "presetAliases" | "quotaGroupAliases",
  ): Record<string, string> | undefined => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (!isRecord(v)) {
      err(key, t("pol.aliasObject"));
      return undefined;
    }
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
      if (!isNonEmptyString(k) || !isNonEmptyString(val)) {
        err(`${key}.${k || "?"}`, t("pol.aliasString"));
        continue;
      }
      out[k] = val;
    }
    for (const k of Object.keys(out)) {
      const chain = aliasChain(k, out);
      if (chain.cycle) {
        err(`${key}.${k}`, t("pol.aliasCycle", { chain: chain.names.join(" -> ") }));
      }
    }
    return out;
  };
  const routeAliases = aliasesOf("routeAliases");
  const presetAliases = aliasesOf("presetAliases");
  const quotaGroupAliases = aliasesOf("quotaGroupAliases");

  // Levels + rule 2 (chain references).
  const levels: Record<string, PolicyLevel> = {};
  if (!isRecord(raw.levels)) {
    err("levels", t("pol.levelsReq"));
  } else {
    for (const [name, value] of Object.entries(raw.levels)) {
      const path = `levels.${name}`;
      if (!isRecord(value)) {
        err(path, t("pol.levelObject"));
        continue;
      }
      if (value.description !== undefined && typeof value.description !== "string") {
        err(`${path}.description`, t("pol.isString"));
      }
      if (value.autoFallback !== undefined && typeof value.autoFallback !== "boolean") {
        err(`${path}.autoFallback`, t("pol.isBool"));
      }
      if (name === "release-audit" && value.autoFallback !== true) {
        err(`${path}.autoFallback`, t("pol.releaseAuditAutoFallbackRequired"));
      }
      // §2.3/§30: the level's role — `auditor` (review), `executor`,
      // `researcher` (§21), or `architect` (§30).
      if (
        value.role !== undefined &&
        value.role !== "auditor" &&
        value.role !== "executor" &&
        value.role !== "researcher" &&
        value.role !== "architect" &&
        value.role !== "spec"
      ) {
        err(`${path}.role`, t("pol.roleEnum"));
      }
      if (value.rolePack !== undefined) {
        if (
          typeof value.rolePack !== "string" ||
          !/^[a-z][a-z0-9-]{1,47}$/.test(value.rolePack)
        ) {
          err(`${path}.rolePack`, t("pol.rolePackId"));
        } else if (name === "release-audit") {
          err(`${path}.rolePack`, t("pol.rolePackReleaseAudit"));
        }
      }
      let chain: string[] = [];
      if (!Array.isArray(value.chain) || value.chain.length === 0) {
        err(`${path}.chain`, t("pol.chainReq"));
      } else {
        const bad = value.chain.findIndex((r) => !isNonEmptyString(r));
        if (bad >= 0) {
          err(`${path}.chain[${bad}]`, t("pol.routeNameStr"));
        } else {
          chain = value.chain.map((r) => (r as string).trim());
          chain.forEach((routeName, i) => {
            // §20.3 п.3: `routeAliases` applies here too — a chain entry
            // is declared when any hop of its alias chain names a route.
            const declared = routeNameChain(routeName, routeAliases).some(
              (n) => routesRaw !== undefined && n in routesRaw,
            );
            if (!declared) {
              err(
                `${path}.chain[${i}]`, t("pol.routeUndeclared", { route: routeName }));
            }
          });
        }
      }
      levels[name] = {
        ...(typeof value.description === "string"
          ? { description: value.description }
          : {}),
        ...(value.role === "auditor" ||
        value.role === "executor" ||
        value.role === "researcher" ||
        value.role === "architect" ||
        value.role === "spec"
          ? { role: value.role }
          : {}),
        ...(typeof value.rolePack === "string" ? { rolePack: value.rolePack } : {}),
        chain,
        ...(typeof value.autoFallback === "boolean"
          ? { autoFallback: value.autoFallback }
          : {}),
      };
    }
  }

  // §2.3: reviewByLevel — executor level → auditor level that reviews it.
  // Every map value must name a declared level with the auditor role.
  let reviewByLevel: Record<string, string> | undefined;
  if (raw.reviewByLevel !== undefined) {
    if (!isRecord(raw.reviewByLevel)) {
      err("reviewByLevel", t("pol.reviewByLevelObject"));
    } else {
      reviewByLevel = {};
      for (const [execLevel, reviewLevel] of Object.entries(
        raw.reviewByLevel,
      )) {
        // §2.3: the map key is the EXECUTED level — it must name a
        // declared level with the executor role.
        const source = levels[execLevel];
        const sourceRole = source
          ? (source.role ?? (execLevel === "review" ? "auditor" : "executor"))
          : undefined;
        if (!source) {
          err(
            `reviewByLevel.${execLevel}`, t("pol.levelUndeclared", { level: execLevel }));
          continue;
        }
        if (sourceRole !== "executor") {
          err(
            `reviewByLevel.${execLevel}`, t("pol.levelNotExecutor", { level: execLevel }));
          continue;
        }
        if (!isNonEmptyString(reviewLevel)) {
          err(`reviewByLevel.${execLevel}`, t("pol.levelName"));
          continue;
        }
        const target = levels[reviewLevel];
        if (!target) {
          err(
            `reviewByLevel.${execLevel}`, t("pol.levelUndeclared", { level: reviewLevel }));
          continue;
        }
        const targetRole =
          target.role ?? (reviewLevel === "review" ? "auditor" : "executor");
        if (targetRole !== "auditor") {
          err(
            `reviewByLevel.${execLevel}`, t("pol.levelNotAuditor", { level: reviewLevel }));
          continue;
        }
        reviewByLevel[execLevel] = reviewLevel;
      }
    }
  }

  // §28.2 п. 3: node_policy — конфигурация узлов (timeout_seconds, max_retries, level).
  let node_policy: PolicyNodePolicy | undefined;
  if (raw.node_policy !== undefined) {
    if (!isRecord(raw.node_policy)) {
      err("node_policy", t("pol.isObject"));
    } else {
      node_policy = {};
      for (const [nodeName, nodeCfg] of Object.entries(raw.node_policy)) {
        const path = `node_policy.${nodeName}`;
        if (!isRecord(nodeCfg)) {
          err(path, t("pol.isObject"));
          continue;
        }
        let timeout_seconds: number | undefined;
        if (nodeCfg.timeout_seconds !== undefined) {
          if (!isPositiveInt(nodeCfg.timeout_seconds)) {
            err(`${path}.timeout_seconds`, t("pol.intGe1"));
          } else {
            timeout_seconds = nodeCfg.timeout_seconds;
          }
        }
        let max_retries: number | undefined;
        if (nodeCfg.max_retries !== undefined) {
          if (
            typeof nodeCfg.max_retries !== "number" ||
            !Number.isInteger(nodeCfg.max_retries) ||
            nodeCfg.max_retries < 0
          ) {
            err(`${path}.max_retries`, t("pol.intGe0"));
          } else {
            max_retries = nodeCfg.max_retries;
          }
        }
        let level: string | undefined;
        if (nodeCfg.level !== undefined) {
          if (!isNonEmptyString(nodeCfg.level)) {
            err(`${path}.level`, t("pol.isString"));
          } else if (!levels[nodeCfg.level]) {
            err(
              `${path}.level`,
              t("pol.levelUndeclared", { level: nodeCfg.level }),
            );
          } else {
            level = nodeCfg.level;
          }
        }
        node_policy[nodeName] = {
          ...(timeout_seconds !== undefined ? { timeout_seconds } : {}),
          ...(max_retries !== undefined ? { max_retries } : {}),
          ...(level !== undefined ? { level } : {}),
        };
      }
    }
  }

  // Rule 3.
  let limits: PolicyLimits | undefined;
  if (raw.limits !== undefined) {
    if (!isRecord(raw.limits)) {
      err("limits", t("pol.isObject"));
    } else {
      const l = raw.limits;
      let maxActive: number | undefined;
      if (l.maxActive !== undefined) {
        if (!isPositiveInt(l.maxActive)) {
          err("limits.maxActive", t("pol.intGe1"));
        } else {
          maxActive = l.maxActive;
        }
      }
      let perLevel: Record<string, number> | undefined;
      if (l.perLevel !== undefined) {
        if (!isRecord(l.perLevel)) {
          err("limits.perLevel", t("pol.perLevelObject"));
        } else {
          perLevel = {};
          for (const [levelName, cap] of Object.entries(l.perLevel)) {
            if (!isPositiveInt(cap)) {
              err(`limits.perLevel.${levelName}`, t("pol.intGe1"));
              continue;
            }
            if (maxActive !== undefined && cap > maxActive) {
              err(
                `limits.perLevel.${levelName}`, t("pol.capOverMax", { max: maxActive }));
              continue;
            }
            perLevel[levelName] = cap;
          }
        }
      }
      limits = { ...(maxActive !== undefined ? { maxActive } : {}), ...(perLevel ? { perLevel } : {}) };
    }
  }

  // Rule 4.
  let firstResponseSeconds: number | undefined;
  if (raw.firstResponseSeconds !== undefined) {
    const v = raw.firstResponseSeconds;
    if (typeof v !== "number" || v < 30 || v > 600) {
      err("firstResponseSeconds", t("pol.seconds30600"));
    } else {
      firstResponseSeconds = v;
    }
  }
  // §17.2 (e2e 8): per-provider first-response windows for one-off
  // preset dispatches — same 30–600 bounds as the route/global fields.
  let firstResponseSecondsByProvider: Record<string, number> | undefined;
  if (raw.firstResponseSecondsByProvider !== undefined) {
    if (!isRecord(raw.firstResponseSecondsByProvider)) {
      err(
        "firstResponseSecondsByProvider", t("pol.byProviderObject"));
    } else {
      firstResponseSecondsByProvider = {};
      for (const [providerId, v] of Object.entries(
        raw.firstResponseSecondsByProvider,
      )) {
        if (typeof v !== "number" || v < 30 || v > 600) {
          err(
            `firstResponseSecondsByProvider.${providerId}`, t("pol.seconds30600"));
          continue;
        }
        firstResponseSecondsByProvider[providerId] = v;
      }
    }
  }
  /* §18.5: policy.timing — вне пределов предупреждение и дефолт. */
  const timing: PolicyTiming = {};
  if (raw.timing !== undefined) {
    if (!isRecord(raw.timing)) {
      warn("timing", t("pol.timingObjectIgnored"));
    } else {
      const bounds: Partial<
        Record<keyof PolicyTiming, [number, number]>
      > = {
        quotaHoldMinutes: [1, 1440],
        longQuotaHoldMinutes: [60, 10_080],
        approvalRepeatMinutes: [1, 1440],
        postDispatchGraceMinutes: [1, 1440],
        bbNotifyWaitSeconds: [5, 3600],
        coordinatorIdleMinutes: [1, 1440],
        coordinatorMaxNudges: [1, 100],
        coordinatorMaxThreadAgeHours: [1, 720],
        queueStallMinutes: [1, 1440],
        reviewVerdictMaxAttempts: [1, 100],
      };
      for (const [key, [min, max]] of Object.entries(bounds) as [
        keyof PolicyTiming,
        [number, number],
      ][]) {
        const v = raw.timing[key];
        if (v === undefined) continue;
        if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
          warn(`timing.${key}`, t("pol.outOfBoundsDefault", { min: min, max: max }));
        } else {
          (timing as Record<string, unknown>)[key] = v;
        }
      }
      const enabled = raw.timing.coordinatorWatchdogEnabled;
      if (enabled !== undefined) {
        if (typeof enabled === "boolean") {
          timing.coordinatorWatchdogEnabled = enabled;
        } else {
          warn("timing.coordinatorWatchdogEnabled", t("pol.isBool"));
        }
      }
    }
  }

  let checks: PolicyChecksConfig | undefined;
  if (raw.checks !== undefined) {
    if (!isRecord(raw.checks)) {
      warn("checks", "checks configuration must be an object");
    } else {
      checks = {};
      if (raw.checks.timeout_seconds !== undefined) {
        const v = raw.checks.timeout_seconds;
        if (typeof v !== "number" || v < 30 || v > 3600) {
          warn("checks.timeout_seconds", "timeout_seconds must be between 30 and 3600");
        } else {
          checks.timeout_seconds = v;
        }
      }
      if (raw.checks.allowedEnvVars !== undefined) {
        if (
          Array.isArray(raw.checks.allowedEnvVars) &&
          raw.checks.allowedEnvVars.every((s: unknown) => typeof s === "string")
        ) {
          const bad = (raw.checks.allowedEnvVars as string[]).find((s) =>
            /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(s),
          );
          if (bad) {
            warn("checks.allowedEnvVars", `allowedEnvVars contains forbidden secret keyword: "${bad}"`);
          } else {
            checks.allowedEnvVars = raw.checks.allowedEnvVars;
          }
        } else {
          warn("checks.allowedEnvVars", "allowedEnvVars must be an array of strings");
        }
      }
      if (raw.checks.extraEnvVars !== undefined) {
        if (
          Array.isArray(raw.checks.extraEnvVars) &&
          raw.checks.extraEnvVars.every((s: unknown) => typeof s === "string")
        ) {
          const bad = (raw.checks.extraEnvVars as string[]).find((s) =>
            /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(s),
          );
          if (bad) {
            warn("checks.extraEnvVars", `extraEnvVars contains forbidden secret keyword: "${bad}"`);
          } else {
            checks.extraEnvVars = raw.checks.extraEnvVars;
          }
        } else {
          warn("checks.extraEnvVars", "extraEnvVars must be an array of strings");
        }
      }
      if (raw.checks.commands !== undefined) {
        if (
          Array.isArray(raw.checks.commands) &&
          raw.checks.commands.every((s: unknown) => typeof s === "string")
        ) {
          checks.commands = raw.checks.commands;
        } else {
          warn("checks.commands", "commands must be an array of strings");
        }
      }
    }
  }

  // §31.7 (r34.2): Configuration for route boundaries (routeLimits) on fix/simple routes
  let routeLimits: RouteLimitsConfig | undefined;
  if (raw.routeLimits !== undefined) {
    if (!isRecord(raw.routeLimits)) {
      warn("routeLimits", "routeLimits configuration must be an object");
    } else {
      routeLimits = {};
      if (raw.routeLimits.maxFiles !== undefined) {
        if (typeof raw.routeLimits.maxFiles !== "number" || !Number.isInteger(raw.routeLimits.maxFiles) || raw.routeLimits.maxFiles < 1) {
          warn("routeLimits.maxFiles", "maxFiles must be a positive integer");
        } else {
          routeLimits.maxFiles = raw.routeLimits.maxFiles;
        }
      }
      if (raw.routeLimits.maxLines !== undefined) {
        if (typeof raw.routeLimits.maxLines !== "number" || !Number.isInteger(raw.routeLimits.maxLines) || raw.routeLimits.maxLines < 1) {
          warn("routeLimits.maxLines", "maxLines must be a positive integer");
        } else {
          routeLimits.maxLines = raw.routeLimits.maxLines;
        }
      }
      for (const key of ["specPaths", "migrationPaths", "apiPaths"] as const) {
        if (raw.routeLimits[key] !== undefined) {
          if (!Array.isArray(raw.routeLimits[key]) || !raw.routeLimits[key].every(isNonEmptyString)) {
            warn(`routeLimits.${key}`, `${key} must be an array of non-empty strings`);
          } else {
            routeLimits[key] = [...(raw.routeLimits[key] as string[])];
          }
        }
      }
    }
  }

  let maxRunSeconds: number | undefined;
  if (raw.maxRunSeconds !== undefined) {
    const v = raw.maxRunSeconds;
    if (typeof v !== "number" || v < 300) {
      err("maxRunSeconds", t("pol.numGe300"));
    } else {
      maxRunSeconds = v;
    }
  }

  // Rule 2, warning side: presets that exist in the installation.
  if (routesRaw && knownPresets) {
    for (const [name, route] of Object.entries(routes)) {
      if (!knownPresets.has(route.preset)) {
        warn(`routes.${name}.preset`, t("pol.presetNotFound", { preset: route.preset }));
        unavailableRoutes.push(name);
      }
    }
  }

  // §16.8: an executor-level preset must give the executor its own
  // worktree — a preset that does not create one is a warning.
  if (presetDetails) {
    for (const [levelName, level] of Object.entries(levels)) {
      const role = level.role ?? (levelName === "review" ? "auditor" : "executor");
      if (role !== "executor") continue;
      for (const routeName of level.chain) {
        const resolvedName = routeNameChain(routeName, routeAliases).find(
          (n) => routes[n] !== undefined,
        );
        if (resolvedName === undefined) continue;
        const route = routes[resolvedName]!;
        const detail = presetDetails.get(route.preset);
        if (detail && detail.environmentKind !== "new-worktree") {
          warn(
            `routes.${resolvedName}.preset`, t("pol.presetNoWorktree", { preset: route.preset, kind: detail.environmentKind ?? "—", level: levelName }));
        }
      }
    }
  }

  const stringArrayTop = (
    key: "publicProjects" | "confidentialPaths",
  ): string[] | undefined => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) {
      err(key, t("pol.stringArrayTop"));
      return undefined;
    }
    const out: string[] = [];
    for (let i = 0; i < v.length; i++) {
      if (!isNonEmptyString(v[i])) {
        err(`${key}[${i}]`, t("pol.nonEmptyString"));
        continue;
      }
      out.push((v[i] as string).trim());
    }
    return out;
  };
  const publicProjects = stringArrayTop("publicProjects");
  const confidentialPaths = stringArrayTop("confidentialPaths");

  // §64.2 п.1: `publicEgress` global policy section.
  let publicEgress: PolicyPublicEgress | undefined;
  if (raw.publicEgress !== undefined) {
    if (!isRecord(raw.publicEgress)) {
      err("publicEgress", t("pol.publicEgressObject"));
    } else {
      const pe = raw.publicEgress;
      const allowedPeKeys = new Set(["gateways", "projects", "port"]);
      for (const k of Object.keys(pe)) {
        if (!allowedPeKeys.has(k)) {
          err(`publicEgress.${k}`, t("pol.publicEgressUnknownKey", { key: k }));
        }
      }
      const gateways: string[] = [];
      if (pe.gateways !== undefined) {
        if (!Array.isArray(pe.gateways)) {
          err("publicEgress.gateways", t("pol.stringArrayTop"));
        } else {
          if (pe.gateways.length > MAX_PUBLIC_EGRESS_GATEWAYS) {
            err("publicEgress.gateways", t("pol.publicEgressGatewaysMax"));
          }
          for (let i = 0; i < pe.gateways.length; i++) {
            if (!isNonEmptyString(pe.gateways[i])) {
              err(`publicEgress.gateways[${i}]`, t("pol.nonEmptyString"));
              continue;
            }
            gateways.push((pe.gateways[i] as string).trim());
          }
        }
      }
      const projects: string[] = [];
      if (pe.projects !== undefined) {
        if (!Array.isArray(pe.projects)) {
          err("publicEgress.projects", t("pol.stringArrayTop"));
        } else {
          for (let i = 0; i < pe.projects.length; i++) {
            if (!isNonEmptyString(pe.projects[i])) {
              err(`publicEgress.projects[${i}]`, t("pol.nonEmptyString"));
              continue;
            }
            projects.push((pe.projects[i] as string).trim());
          }
        }
      }
      let port = DEFAULT_PUBLIC_EGRESS_PORT;
      if (pe.port !== undefined) {
        if (
          typeof pe.port === "number" &&
          Number.isInteger(pe.port) &&
          pe.port >= 1024 &&
          pe.port <= 65535
        ) {
          port = pe.port;
        } else {
          err("publicEgress.port", t("pol.publicEgressPort"));
        }
      }
      publicEgress = { gateways, projects, port };
    }
  }

  let maxReviewRounds: number | undefined;
  if (raw.maxReviewRounds !== undefined) {
    const value = raw.maxReviewRounds;
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20) {
      maxReviewRounds = value;
    } else {
      warn("maxReviewRounds", t("pol.maxReviewRoundsInvalid"));
    }
  }

  // §2 rule 11 (r34.98, PLUG-667): optional coordinatorPreset for auto-creating
  // a root coordinator in `orchestrator_tell` (§39.2 п.2).
  let coordinatorPreset: string | undefined;
  if (raw.coordinatorPreset !== undefined) {
    if (!isNonEmptyString(raw.coordinatorPreset)) {
      err("coordinatorPreset", t("pol.nonEmptyString"));
    } else {
      coordinatorPreset = raw.coordinatorPreset.trim();
      const canonPreset = aliasChain(coordinatorPreset, presetAliases).names.at(-1)!;
      if (knownPresets && !knownPresets.has(canonPreset)) {
        warn(
          "coordinatorPreset",
          t("pol.coordPresetMissing", { preset: canonPreset }),
        );
      }
      if (presetDetails) {
        const detail = presetDetails.get(canonPreset);
        const detailProvider =
          typeof detail?.providerId === "string" && detail.providerId.trim()
            ? detail.providerId.trim()
            : undefined;
        if (
          detailProvider &&
          !coordinatorFailoverTrusted(detailProvider, routes)
        ) {
          err(
            "coordinatorPreset",
            t("pol.coordPresetPublic", {
              preset: canonPreset,
              provider: detailProvider,
            }),
          );
        }
      }
    }
  }

  const coordinatorFailover = parseCoordinatorFailover(raw.coordinatorFailover, routes, err, t);
  if (errors.length > 0) return done();
  return {
    policy: {
      version: 1,
      ...(coordinatorFailover ? { coordinatorFailover } : {}),
      ...(coordinatorPreset !== undefined ? { coordinatorPreset } : {}),
      ...(limits ? { limits } : {}),
      ...(reviewByLevel ? { reviewByLevel } : {}),
      ...(firstResponseSeconds !== undefined ? { firstResponseSeconds } : {}),
      ...(firstResponseSecondsByProvider !== undefined
        ? { firstResponseSecondsByProvider }
        : {}),
      ...(maxRunSeconds !== undefined ? { maxRunSeconds } : {}),
      ...(Object.keys(timing).length > 0 ? { timing } : {}),
      ...(node_policy && Object.keys(node_policy).length > 0
        ? { node_policy }
        : {}),
      ...(routeAliases && Object.keys(routeAliases).length > 0
        ? { routeAliases }
        : {}),
      ...(presetAliases && Object.keys(presetAliases).length > 0
        ? { presetAliases }
        : {}),
      ...(quotaGroupAliases && Object.keys(quotaGroupAliases).length > 0
        ? { quotaGroupAliases }
        : {}),
      ...(checks && Object.keys(checks).length > 0 ? { checks } : {}),
      ...(routeLimits && Object.keys(routeLimits).length > 0 ? { routeLimits } : {}),
      ...(typeof raw.specBeforeCode === "boolean" ? { specBeforeCode: raw.specBeforeCode } : {}),
      ...(maxReviewRounds !== undefined ? { maxReviewRounds } : {}),
      ...(publicProjects !== undefined ? { publicProjects } : {}),
      ...(confidentialPaths !== undefined ? { confidentialPaths } : {}),
      ...(publicEgress !== undefined ? { publicEgress } : {}),
      ...(raw.presets && typeof raw.presets === "object" ? { presets: raw.presets as any } : {}),
      ...(presetDetails ? { presetDetails } : {}),
      levels,
      routes,
    },
    errors,
    warnings,
    unavailableRoutes,
  };
}

/* ── §20.3 (r34.4): generic alias machinery — the policy carries the
 * dictionaries (`routeAliases`/`presetAliases`/`quotaGroupAliases`);
 * no provider names are hardcoded. */

/**
 * Walk the alias chain from `name`: returns every hop in order
 * (`name`, `aliases[name]`, …). `cycle` marks a walk that re-entered a
 * name — validation rejects those with `alias-cycle`; at runtime the
 * walk just stops at the repeat.
 */
function aliasChain(
  name: string,
  aliases: Record<string, string> | undefined,
): { names: string[]; cycle: boolean } {
  const names = [name];
  const seen = new Set(names);
  let cur = name;
  while (aliases && aliases[cur] !== undefined) {
    cur = aliases[cur]!;
    if (seen.has(cur)) return { names: [...names, cur], cycle: true };
    seen.add(cur);
    names.push(cur);
  }
  return { names, cycle: false };
}

/** §20.3: every name in `name`'s alias chain, itself first. */
export function routeNameChain(
  name: string,
  aliases: Record<string, string> | undefined,
): string[] {
  return aliasChain(name, aliases).names;
}

/** Canonical preset name: the terminal of the `presetAliases` chain. */
export function canonicalPresetName(
  name: string | undefined,
  policy?: Policy | null,
): string {
  if (!name) return "";
  const chain = aliasChain(name, policy?.presetAliases).names;
  return chain[chain.length - 1]!;
}

/** Canonical route name: the terminal of the `routeAliases` chain. */
export function canonicalRouteName(
  name: string | undefined,
  policy?: Policy | null,
): string {
  if (!name) return "";
  const chain = aliasChain(name, policy?.routeAliases).names;
  return chain[chain.length - 1]!;
}

/** Canonical quota group: `quotaGroupAliases` first, then
 * `presetAliases` inside a `preset:` group. */
export function canonicalQuotaGroup(
  g: string,
  policy?: Policy | null,
): string {
  const chain = aliasChain(g, policy?.quotaGroupAliases).names;
  const resolved = chain[chain.length - 1]!;
  if (resolved.startsWith("preset:")) {
    const p = resolved.slice("preset:".length);
    return `preset:${canonicalPresetName(p, policy)}`;
  }
  return resolved;
}

/** §20.3: two preset names are the same preset when their canonical
 * forms match (or they are literally equal). */
export function samePreset(
  policy: Policy | null | undefined,
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return canonicalPresetName(a, policy) === canonicalPresetName(b, policy);
}

/** Resolves a route from a policy or routes map by direct name or
 * alias chain (the direct match wins — §20.3 п.3). */
export function findRoute(
  policyOrRoutes: Policy | Record<string, PolicyRoute> | null | undefined,
  name: string | undefined,
): PolicyRoute | undefined {
  if (!policyOrRoutes || !name) return undefined;
  const isPolicy =
    "version" in policyOrRoutes && policyOrRoutes.version === 1;
  const routes: Record<string, PolicyRoute> = isPolicy
    ? (policyOrRoutes as Policy).routes
    : (policyOrRoutes as Record<string, PolicyRoute>);
  const aliases = isPolicy
    ? (policyOrRoutes as Policy).routeAliases
    : undefined;
  for (const n of routeNameChain(name, aliases)) {
    if (routes[n]) return routes[n];
  }
  return undefined;
}

/**
 * Resolves a route by name from policy.routes — a direct match first,
 * then each `routeAliases` hop. Returns the resolved route name and
 * route object.
 */
export function resolvePolicyRoute(
  policy: Policy | null | undefined,
  name: string | undefined,
): { name: string; route: PolicyRoute } | undefined {
  if (!policy || !name) return undefined;
  for (const n of routeNameChain(name, policy.routeAliases)) {
    if (policy.routes[n]) {
      return { name: n, route: policy.routes[n] };
    }
  }
  return undefined;
}

/** Quota group a route belongs to: its `quotaGroup`, or itself —
 * canonicalized through the policy's alias dictionaries. */
export function quotaGroupOf(
  route: PolicyRoute,
  name: string,
  policy?: Policy | null,
): string {
  return canonicalQuotaGroup(
    route.quotaGroup ?? canonicalRouteName(name, policy),
    policy,
  );
}

/**
 * §2.3: the effective role of a level — its `role` field, or the default:
 * a level named `review` audits (as before r24), every other executes.
 * `release-audit` keeps its own role (§13.1) — callers needing the thread
 * role use `roleForLevel` in roles.ts.
 */
export function levelRole(
  policy: Policy | null | undefined,
  levelName: string,
): LevelRole {
  const role = policy?.levels[levelName]?.role;
  if (role) return role;
  if (levelName === "review") return "auditor";
  if (levelName === "research") return "researcher";
  if (levelName === "architect") return "architect";
  return "executor";
}

/** §35.8 (PLUG-442): a spec-writing level — either the canonical `spec`
 * level or a policy level explicitly marked `role: "spec"`. The default
 * role of the bare `spec` level remains executor for compatibility. */
export function isSpecLevel(
  policy: Policy | null | undefined,
  levelName: string | null | undefined,
): boolean {
  if (!levelName) return false;
  return levelName === "spec" || policy?.levels[levelName]?.role === "spec";
}

/**
 * §2.3 (уточнение PLUG-182): the hold names a burned `preset:<name>`
 * one-off shares — the quota group of every policy route on the same
 * provider AND the same model (preset `modelId` from `bb tasks preset
 * show`/`list`), plus the one-off route's own name so the preset itself
 * is paused for re-dispatch. A route whose preset model is unknown does
 * not join — a one-off never pauses same-provider routes on other models.
 */
export function quotaGroupsForOneOff(
  policy: Policy | null | undefined,
  oneOff: { route: string; provider: string; modelId?: string | null },
  presetModels: ReadonlyMap<string, string | null | undefined>,
): string[] {
  const canon = canonicalQuotaGroup(oneOff.route, policy);
  const groups = new Set<string>([canon, oneOff.route]);
  // A route_holds row may carry ANY spelling of the group — every name
  // (alias or canonical) that canonicalizes to `canon` joins the set.
  const aliases = policy?.quotaGroupAliases;
  if (aliases) {
    for (const name of [...Object.keys(aliases), ...Object.values(aliases)]) {
      if (canonicalQuotaGroup(name, policy) === canon) groups.add(name);
    }
  }
  if (canon.startsWith("preset:")) {
    const p = canon.slice("preset:".length);
    const pAliases = policy?.presetAliases;
    const names = new Set([p]);
    if (pAliases) {
      for (const name of [
        ...Object.keys(pAliases),
        ...Object.values(pAliases),
      ]) {
        if (canonicalPresetName(name, policy) === p) names.add(name);
      }
    }
    for (const n of names) groups.add(`preset:${n}`);
  }
  const want = baseModelId(oneOff.modelId);
  if (!policy || !want) return [...groups];
  for (const [name, route] of Object.entries(policy.routes)) {
    if (route.provider !== oneOff.provider) continue;
    if (baseModelId(presetModels.get(route.preset)) !== want) continue;
    groups.add(quotaGroupOf(route, name, policy));
  }
  return [...groups];
}

/** §2.3: model ids compare without the bracketed variant suffix —
 * `claude-opus-5-5[1m]` and `claude-opus-5-5` share one quota. */
function baseModelId(
  modelId: string | null | undefined,
): string | null | undefined {
  return modelId?.replace(/\[[^\]]*\]\s*$/, "");
}

/** §5.3 removed-model text patterns; `routes.*.unavailablePatterns` extends. */
export const BUILTIN_UNAVAILABLE_PATTERNS = [
  "model not found",
  "model_not_found",
  "unknown model",
  // Zero-Leak §3.1 п.3 / §3.2 п.1: bwrap cannot create the namespaces.
  "bwrap: setting up uid map: Permission denied",
  "loopback: Failed RTM_NEWADDR",
  "bwrap: creating new namespace failed",
  "sandbox-unavailable:",
  // §50.4 п.5 (PLUG-608): the turn failed on a provider license refusal (#3501).
  "you do not have a valid license of this product",
] as const;

/**
 * §50.4 п.1–2 (PLUG-608): provider refusals that arrive as the ANSWER of a
 * clean turn. The model writes answers, so a pattern covers the whole text —
 * a quote or a discussion of the refusal never matches. Never applied to
 * error texts; `BUILTIN_UNAVAILABLE_PATTERNS` is never applied to answers.
 */
export const BUILTIN_UNAVAILABLE_ANSWER_PATTERNS: readonly RegExp[] = [
  /^(?:⚠\uFE0F?\s*)?You do not have a valid license of this product\b[^\r\n]*\(#3501\)$/iu,
];
const PROVIDER_REFUSAL_ANSWER_MAX_LEN = 600;

export function isProviderRefusalAnswer(text: string | null | undefined): boolean {
  const answer = (text ?? "").trim();
  return (
    answer.length <= PROVIDER_REFUSAL_ANSWER_MAX_LEN &&
    BUILTIN_UNAVAILABLE_ANSWER_PATTERNS.some((re) => re.test(answer))
  );
}

/**
 * First usable route of a level chain: one whose preset exists and whose
 * quota group is not on hold (§2, §4 step 1). `undefined` when the whole
 * chain is unavailable.
 */
export interface PickRouteZeroLeak {
  /** §33.0 п.3а: project whose working copy/materials the route receives. */
  projectId: string | null | undefined;
  privacy?: ZeroLeakPrivacy;
  hasUntrustedOperatorMetadata?: boolean;
  unconfirmedRepository?: boolean;
  /** §5.2: the task's files hit `confidentialPaths` (fail-closed for public). */
  touchesConfidentialPaths?: boolean;
  /** §33.0 п.3: live preflight + no `sandbox-unavailable:` hold, per route
   * when a lookup is given. Absent → `false` (fail-closed). */
  sandboxAvailable?: boolean | ((routeName: string) => boolean);
  /** Test seam: the activation-constant state for `zeroLeakGate`. */
  sandboxImplementedOverride?: boolean;
  /** Optional verified-preset lookup. When supplied, a missing providerId
   * or a provider mismatch is a hard `needs-configuration` — explicit
   * trust and publicProjects never lift it. */
  presetForRoute?: (
    routeName: string,
    route: PolicyRoute,
  ) => { name: string; providerId?: string | null; model?: string | null; modelId?: string | null } | null | undefined;
  /** §64.2 п.7: whether the delegation is a no-code round (guarded routes forbid it). */
  noCode?: boolean;
  /** §64.2 п.7: whether the launch is a helper (guarded routes forbid it). */
  isHelper?: boolean;
  /** §64.2 п.7: the project's effective `workGraph` is `strict` right now. */
  workGraphStrict?: boolean;
  /** §64.3: packet assessment verdict for guarded routes (`clean` | `redacted` | `blocked`). */
  egressVerdict?: {
    verdict: "clean" | "redacted" | "blocked";
    reasons?: readonly string[];
  } | null;
  /** §64.5 п.8: delegation chain carries `denied` — closes all `public` routes. */
  publicEgressDenied?: boolean;
  /** §64.4 row 7: local egress guard listening, gateway key readable, extension intact. */
  egressGuardReady?: boolean | ((routeName: string, gatewayId: string) => boolean);
}

type RoutePickOptions = NonNullable<Parameters<typeof pickRoute>[2]>;

class PresetReadRequired extends Error {
  readonly preset: string;

  constructor(preset: string) {
    super(preset);
    this.preset = preset;
  }
}

class EgressAssessmentRequired extends Error {
  constructor() {
    super("egress-assessment-required");
  }
}

/** Read a preset when the ordered picker first visits its route. Held
 * candidates and candidates after the winner need no CLI read.
 * §64.3 п.6: if `assessPublicPacket` is provided, it runs at most once when
 * route selection first reaches a guarded candidate. */
export async function pickVerifiedRoute<
  P extends { name: string; providerId?: string | null; model?: string | null; modelId?: string | null },
>(
  policy: Policy,
  level: string,
  opts: RoutePickOptions & { zeroLeak: PickRouteZeroLeak },
  readPreset: (name: string) => Promise<P | null>,
  assessPublicPacket?: () => Promise<{
    verdict: "clean" | "redacted" | "blocked";
    reasons?: readonly string[];
  }>,
) {
  const snapshots = new Map<string, P | null>();
  let assessed = opts.zeroLeak.egressVerdict !== undefined;
  let verdict = opts.zeroLeak.egressVerdict;
  while (true) {
    try {
      const picked = pickRoute(policy, level, {
        ...opts,
        zeroLeak: {
          ...opts.zeroLeak,
          egressVerdict: verdict,
          presetForRoute: (_name, route) => {
            if (!snapshots.has(route.preset)) throw new PresetReadRequired(route.preset);
            const snap = snapshots.get(route.preset);
            if (snap && assessPublicPacket && !assessed) {
              const cls = classifyGuardedRoute({
                route,
                preset: snap,
                policy,
                projectId: opts.zeroLeak.projectId,
                levelName: level,
                levelRole: policy.levels[level]?.role,
                noCode: opts.zeroLeak.noCode,
                isHelper: opts.zeroLeak.isHelper,
                workGraphStrict: opts.zeroLeak.workGraphStrict,
              });
              if (cls.guarded && !cls.configViolation) {
                throw new EgressAssessmentRequired();
              }
            }
            return snap;
          },
        },
      });
      return { ...picked, snapshot: snapshots.get(picked.route.preset)! };
    } catch (e) {
      if (e instanceof PresetReadRequired) {
        snapshots.set(e.preset, await readPreset(e.preset));
        continue;
      }
      if (e instanceof EgressAssessmentRequired && assessPublicPacket) {
        verdict = await assessPublicPacket();
        assessed = true;
        continue;
      }
      throw e;
    }
  }
}

/**
 * First usable route of a level chain: one whose preset exists and whose
 * quota group is not on hold (§2, §4 step 1). `undefined` when the whole
 * chain is unavailable.
 *
 * §33.0: with `zeroLeak` a forbidden public route is treated like a held
 * route in chain order; an explicitly requested forbidden route refuses
 * immediately, regardless of `autoFallback`.
 */
export function pickRoute(
  policy: Policy,
  levelName: string,
  opts: {
    requested?: string;
    unavailableRoutes?: ReadonlySet<string>;
    heldGroups?: ReadonlySet<string>;
    /** §64.7 п.6: a review of an unadmitted public result — only providers
     * that read the pinned range and run nothing on the host. */
    staticReviewOnly?: boolean;
    skipSameModelAsExecutor?: boolean;
    lastExecutorRoute?: string;
    lastExecutorProvider?: string;
    lastExecutorModel?: string;
    zeroLeak?: PickRouteZeroLeak;
  } = {},
): {
  name: string;
  route: PolicyRoute;
  warning?: string;
  executionMode: ZeroLeakExecutionMode;
} {
  const level = policy.levels[levelName];
  if (!level) {
    throw new OrchestratorError(
      "unknown-level",
      `level "${levelName}" is not in the policy`,
      `levels: ${Object.keys(policy.levels).join(", ")}`,
    );
  }
  const unavailable = opts.unavailableRoutes ?? new Set<string>();
  const held = opts.heldGroups ?? new Set<string>();
  const canonHeld = new Set(
    [...held].map((h) => canonicalQuotaGroup(h, policy)),
  );

  const zeroLeakErrors = new Map<string, OrchestratorError>();
  const zeroLeakSkipped: string[] = [];
  const zeroLeakModes = new Map<string, ZeroLeakExecutionMode>();
  /** §64.4 п.1: once a guarded check closes all public routes (rows 2, 5, 6),
   * every subsequent `public` route in the chain is refused too. */
  let allPublicClosedError: OrchestratorError | null = null;
  const gateFor = (
    resolved: { name: string; route: PolicyRoute },
    preset?: { name: string; providerId?: string | null; model?: string | null; modelId?: string | null } | null,
  ) => {
    const zl = opts.zeroLeak!;
    const cls = classifyGuardedRoute({
      route: resolved.route,
      preset,
      policy,
      projectId: zl.projectId,
      levelName,
      levelRole: level.role,
      noCode: zl.noCode,
      isHelper: zl.isHelper,
      workGraphStrict: zl.workGraphStrict,
    });
    const sandboxAvailable = typeof zl.sandboxAvailable === "function"
      ? zl.sandboxAvailable(resolved.name)
      : zl.sandboxAvailable === true;
    const egressGuardReady =
      typeof zl.egressGuardReady === "function"
        ? cls.gatewayId
          ? zl.egressGuardReady(resolved.name, cls.gatewayId)
          : false
        : zl.egressGuardReady;
    const gate = zeroLeakGate({
      route: resolved.route,
      routeName: resolved.name,
      projectId: zl.projectId,
      policy,
      privacy: zl.privacy,
      hasUntrustedOperatorMetadata: zl.hasUntrustedOperatorMetadata,
      unconfirmedRepository: zl.unconfirmedRepository,
      touchesConfidentialPaths: zl.touchesConfidentialPaths,
      sandboxAvailable,
      sandboxImplementedOverride: zl.sandboxImplementedOverride,
      guarded: cls.guarded,
      guardedConfigViolation: cls.configViolation ?? null,
      egressVerdict: zl.egressVerdict,
      publicEgressDenied: zl.publicEgressDenied || allPublicClosedError !== null,
      egressGuardReady,
    });
    return { gate, cls };
  };
  const zeroLeakErrorFor = (name: string): OrchestratorError | null => {
    if (!opts.zeroLeak) return null;
    const resolved = resolvePolicyRoute(policy, name);
    if (!resolved) return null;
    let preset:
      | { name: string; providerId?: string | null; model?: string | null; modelId?: string | null }
      | null
      | undefined;
    if (opts.zeroLeak.presetForRoute) {
      preset = opts.zeroLeak.presetForRoute(resolved.name, resolved.route);
      if (!preset?.providerId) {
        throw new OrchestratorError(
          "needs-configuration",
          `needs-configuration: preset ${resolved.route.preset} has no providerId for route ${resolved.name}`,
        );
      }
      if (preset.name !== resolved.route.preset || preset.providerId !== resolved.route.provider) {
        throw new OrchestratorError(
          "needs-configuration",
          `needs-configuration: route ${resolved.name} declares provider ${resolved.route.provider}, but preset ${resolved.route.preset} provides ${preset.providerId}`,
        );
      }
    }
    const { gate, cls } = gateFor(resolved, preset);
    if (gate.allowed) {
      zeroLeakModes.set(resolved.name, gate.executionMode);
      return null;
    }
    // §64.2 пп. 4–5 (T2, T3): direct untrusted gateway or trust elevation is always a hard config error.
    if (
      cls.configViolation === "direct-untrusted-gateway" ||
      cls.configViolation === "elevated-untrusted-gateway"
    ) {
      throw gate.error;
    }
    if (gate.details.closesAllPublic === true && !allPublicClosedError) {
      allPublicClosedError = gate.error;
    }
    return gate.error;
  };
  /** A held public route whose gate says `sandbox-unavailable` (its hold
   * is the sandbox hold) reports that code when the chain runs dry. */
  const noteHeldSandboxRefusal = (name: string): void => {
    if (!opts.zeroLeak) return;
    const resolved = resolvePolicyRoute(policy, name);
    if (!resolved) return;
    const { gate } = gateFor(resolved);
    if (gate.allowed || gate.error.code !== "sandbox-unavailable") return;
    zeroLeakErrors.set(resolved.name, gate.error);
    if (!zeroLeakSkipped.includes(resolved.name)) zeroLeakSkipped.push(resolved.name);
  };
  const modeOf = (resolved: { name: string; route: PolicyRoute }): ZeroLeakExecutionMode =>
    zeroLeakModes.get(resolved.name) ??
    executionModeForTrust(
      effectiveRouteTrust(resolved.route).trust,
      opts.zeroLeak?.sandboxImplementedOverride,
    );
  const zeroLeakDenied = (name: string): boolean => {
    const error = zeroLeakErrorFor(name);
    if (!error) return false;
    const resolved = resolvePolicyRoute(policy, name);
    const canonical = resolved?.name ?? name;
    zeroLeakErrors.set(canonical, error);
    if (!zeroLeakSkipped.includes(canonical)) zeroLeakSkipped.push(canonical);
    return true;
  };

  const baseUsable = (name: string) => {
    const resolved = resolvePolicyRoute(policy, name);
    const route = resolved?.route;
    if (!route) return false;
    const names = new Set([
      ...routeNameChain(name, policy.routeAliases),
      resolved.name,
    ]);
    const qg = quotaGroupOf(route, resolved.name, policy);
    // Holds sit on quota groups (§5.2) and on route names (§5.3
    // `unavailable`) — a route is unusable when either is on hold.
    return (
      ![...names].some((n) => unavailable.has(n)) &&
      ![...names].some((n) => held.has(n)) &&
      !held.has(qg) &&
      !canonHeld.has(qg)
    );
  };
  const reviewsStatically = (name: string): boolean =>
    opts.staticReviewOnly !== true ||
    (STATIC_REVIEW_PROVIDERS as readonly string[]).includes(resolvePolicyRoute(policy, name)?.route.provider ?? "");
  const reviewRouteError = (skippedRoutes: string[]) => new OrchestratorError(
    "public-review-route-unavailable",
    `public-review-route-unavailable: no route to review a result of an untrusted gateway, skipped: ${skippedRoutes.join(", ")}`,
    `providers: ${STATIC_REVIEW_PROVIDERS.join(", ")}`,
    { skippedRoutes },
  );
  const usable = (name: string) => {
    if (!reviewsStatically(name)) return false;
    if (!baseUsable(name)) {
      noteHeldSandboxRefusal(name);
      return false;
    }
    return !zeroLeakDenied(name);
  };

  const matchesExecutor = (name: string): boolean => {
    const resolved = resolvePolicyRoute(policy, name);
    const r = resolved?.route;
    if (!r) return false;
    if (
      opts.lastExecutorProvider &&
      r.provider &&
      r.provider === opts.lastExecutorProvider
    ) {
      return true;
    }
    if (
      opts.lastExecutorModel &&
      r.model &&
      r.model === opts.lastExecutorModel
    ) {
      return true;
    }
    if (opts.lastExecutorRoute) {
      const names = new Set([
        ...routeNameChain(name, policy.routeAliases),
        resolved.name,
      ]);
      if (names.has(opts.lastExecutorRoute)) return true;
    }
    return false;
  };

  if (opts.requested !== undefined) {
    const resolved = resolvePolicyRoute(policy, opts.requested);
    // §2.3: `--route` names any route of the policy, not only the level's
    // chain — the chain is only the fallback order.
    if (!resolved) {
      throw new OrchestratorError(
        "unknown-route",
        `route "${opts.requested}" is not declared in routes`,
        `routes: ${Object.keys(policy.routes).join(", ")}`,
      );
    }
    if (!reviewsStatically(resolved.name)) throw reviewRouteError([resolved.name]);
    const zeroError = zeroLeakErrorFor(resolved.name);
    if (zeroError) throw opts.staticReviewOnly ? reviewRouteError([resolved.name]) : zeroError;
    if (!baseUsable(resolved.name) && !baseUsable(opts.requested)) {
      noteHeldSandboxRefusal(resolved.name);
      const sandboxError = zeroLeakErrors.get(resolved.name);
      if (sandboxError) throw sandboxError;
      throw new OrchestratorError(
        "route-unavailable",
        `route "${opts.requested}" is unavailable (missing preset or route/quota hold)`,
      );
    }
    let warning: string | undefined;
    if (opts.skipSameModelAsExecutor && matchesExecutor(resolved.name)) {
      const provider =
        opts.lastExecutorProvider ?? resolved.route.provider ?? "same";
      warning = `warning: reviewer-same-model: ревьюер и исполнитель используют одного провайдера/модель (${provider}); рекомендуется добавить альтернативный маршрут в цепочку уровня`;
    }
    return { ...resolved, ...(warning ? { warning } : {}), executionMode: modeOf(resolved) };
  }

  let name: string | undefined;
  let reviewerSameModelWarning: string | undefined;

  if (opts.skipSameModelAsExecutor) {
    name = level.chain.find((n) => usable(n) && !matchesExecutor(n));
    if (!name) {
      name = level.chain.find(usable);
      if (name) {
        const resolvedFallback = resolvePolicyRoute(policy, name);
        const provider =
          opts.lastExecutorProvider ??
          resolvedFallback?.route.provider ??
          "same";
        reviewerSameModelWarning = `warning: reviewer-same-model: ревьюер и исполнитель используют одного провайдера/модель (${provider}); рекомендуется добавить альтернативный маршрут в цепочку уровня`;
      }
    }
  } else {
    name = level.chain.find(usable);
  }

  if (!name) {
    // A suitable route that is only on hold will be back: an ordinary refusal.
    if (opts.staticReviewOnly && !level.chain.some((n) => reviewsStatically(n) && !baseUsable(n))) {
      throw reviewRouteError([...level.chain]);
    }
    if (zeroLeakSkipped.length) {
      const first = zeroLeakErrors.get(zeroLeakSkipped[0]!) ??
        [...zeroLeakErrors.values()][0];
      if (first) {
        // §64.4 п.2: `skippedRoutes` does not say that the rest is merely on
        // hold. The mark is set only when the gate itself refused every route,
        // and not for a sandbox that may be back in a minute.
        const chainRefused = level.chain.every((n) => {
          const error = zeroLeakErrors.get(resolvePolicyRoute(policy, n)?.name ?? n);
          return error !== undefined && error.code !== "sandbox-unavailable" && baseUsable(n);
        });
        throw new OrchestratorError(first.code, first.message, first.hint, {
          ...(first.details ?? {}),
          skippedRoutes: [...zeroLeakSkipped],
          ...(chainRefused ? { chainRefused: true } : {}),
        });
      }
    }
    throw new OrchestratorError(
      "route-unavailable",
      `level "${levelName}" has no available route`,
      `chain: ${level.chain.join(" → ")}`,
    );
  }
  const resolved = resolvePolicyRoute(policy, name);
  if (!resolved) {
    throw new OrchestratorError(
      "unknown-route",
      `route "${name}" in chain is not declared in routes`,
      `routes: ${Object.keys(policy.routes).join(", ")}`,
    );
  }
  const zeroWarning = zeroLeakSkipped.length
    ? `zero-leak: пропущены public-маршруты ${zeroLeakSkipped.join(", ")} (§33.0)`
    : undefined;
  const warning = [reviewerSameModelWarning, zeroWarning]
    .filter((x): x is string => Boolean(x))
    .join("\n") || undefined;
  return {
    ...resolved,
    ...(warning ? { warning } : {}),
    executionMode: modeOf(resolved),
  };
}

/**
 * §28.2 п. 3: Таймаут узла в секундах из node_policy, по умолчанию 3600 с.
 */
export function getNodeTimeoutSeconds(
  policy: Policy | null | undefined,
  node: string,
): number {
  const timeout = policy?.node_policy?.[node]?.timeout_seconds;
  return typeof timeout === "number" && timeout > 0 ? timeout : 3600;
}

/**
 * §28.2 п. 3: Лимит попыток узла из node_policy, по умолчанию 3.
 */
export function getNodeMaxRetries(
  policy: Policy | null | undefined,
  node: string,
): number {
  const retries = policy?.node_policy?.[node]?.max_retries;
  return typeof retries === "number" && retries >= 0 ? retries : 3;
}


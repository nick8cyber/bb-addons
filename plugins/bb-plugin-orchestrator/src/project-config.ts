/**
 * Per-project configuration overrides (`projectConfigs`, spec §41, ADR-0080).
 *
 * Wave 1 (PLUG-532):
 * - Schema & deep-merge over raw global policy JSON via `parsePolicy` (§41.1–§41.2).
 * - Fail-closed `public` vs `publicProjects` Zero-Leak handling (§41.3).
 * - Fault isolation (`project-policy-invalid`) per project without breaking other
 *   projects or triggering `needsConfiguration` when global policy is valid (§41.4).
 * - Canonical `effectiveProjectId` resolution helpers (§41.6).
 * - Wave 2 behavioral fields are validated in schema and reported in `inactiveFields`,
 *   without altering runtime behavior until PLUG-533 (§41.9).
 */

import { OrchestratorError } from "./errors.js";
import { parseHelpersSettings, type HelpersSettings } from "./helper.js";
import { T_RU, type T } from "./i18n/index.js";
import { gitInstructionsError } from "./instructions.js";
import {
  canonicalPresetName,
  parsePolicy,
  quotaGroupOf,
  type Policy,
  type PolicyIssue,
  type PolicyLimits,
  type PolicyLoad,
  type PresetDetail,
} from "./policy.js";
import {
  handoffPathError,
  NO_ROLE,
  parseRoleTexts,
  PICKABLE_ROLE_IDS,
  reviewLevelName,
  ROLE_INSTRUCTIONS_MAX,
  roleInstructions,
  WINDOW_ROLE_IDS,
  type CustomizableRoleId,
  type RoleId,
  type RolePackTokenString,
} from "./roles.js";
import type { DelegationRow, DelegationStore } from "./store.js";
import type { WorkGraphMode } from "./workgraph-mode.js";
import { attachReleaseRepoBinding } from "./zero-leak-gate.js";

/** Closed set of top-level keys allowed in a `ProjectConfigLayer` (§41.1 п.3). */
export const ALLOWED_LAYER_KEYS = new Set<string>([
  "policy",
  "approvalMode",
  "workGraph",
  "defaultRole",
  "gitInstructions",
  "roleTexts",
  "handoffPath",
  "mergeAutofix",
  "helpers",
  "maxActiveTasks",
]);

/** Wave 2 behavioral fields — active since r34.56 / PLUG-533 (§41.9). */
export const WAVE2_LAYER_FIELDS = [
  "approvalMode",
  "workGraph",
  "defaultRole",
  "gitInstructions",
  "roleTexts",
  "handoffPath",
  "mergeAutofix",
  "helpers",
] as const;

/** Closed set of keys allowed inside `ProjectConfigLayer.policy` (§41.1 п.3). */
export const ALLOWED_POLICY_DELTA_KEYS = new Set<string>([
  "routes",
  "routeAliases",
  "presetAliases",
  "levels",
  "reviewByLevel",
  "coordinatorFailover",
  "coordinatorPreset",
  "limits",
  "firstResponseSeconds",
  "firstResponseSecondsByProvider",
  "maxRunSeconds",
  "timing",
  "node_policy",
  "checks",
  "routeLimits",
  "specBeforeCode",
  "maxReviewRounds",
  "confidentialPaths",
  "public",
]);

/** Closed set of timing fields allowed when patching an inherited route (§41.2 п.1). */
export const ALLOWED_INHERITED_ROUTE_PATCH_FIELDS = new Set<string>([
  "firstResponseSeconds",
  "startSeconds",
  "idleSeconds",
  "routeBusyWaitSeconds",
]);

const SHALLOW_MERGE_POLICY_DICTS = [
  "reviewByLevel",
  "firstResponseSecondsByProvider",
  "timing",
  "routeLimits",
  "checks",
] as const;

const LEAF_REPLACE_POLICY_KEYS = [
  "coordinatorFailover",
  "coordinatorPreset",
  "firstResponseSeconds",
  "maxRunSeconds",
  "specBeforeCode",
  "maxReviewRounds",
  "confidentialPaths",
] as const;

const ALLOWED_HELPERS_KEYS = new Set<string>([
  "maxActive",
  "maxPerCaller",
  "defaultLevel",
]);

const FORBIDDEN_PATH_SEGMENTS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface ProjectConfigLayer {
  policy?: Record<string, unknown>;
  approvalMode?: "auto" | "manual" | "";
  workGraph?: "off" | "shadow" | "strict";
  defaultRole?: (typeof WINDOW_ROLE_IDS)[number] | RolePackTokenString;
  gitInstructions?: string;
  roleTexts?: Partial<Record<CustomizableRoleId, string>>;
  handoffPath?: string;
  mergeAutofix?: boolean;
  helpers?: {
    maxActive?: number;
    maxPerCaller?: number;
    defaultLevel?: string;
  };
  maxActiveTasks?: number;
}

export interface ProjectPolicyLoad extends PolicyLoad {
  projectId: string | null;
  projectLimits?: PolicyLimits;
  maxActiveTasks?: number;
  source: "global" | "project";
}

export interface ParsedProjectLayer {
  projectId: string;
  rawLayer: Record<string, unknown>;
  layer: ProjectConfigLayer | null;
  load: ProjectPolicyLoad;
  inactiveFields: string[];
  publicOverride?: boolean;
  helpersParsed?: HelpersSettings;
}

export interface ParsedProjectConfigs {
  /** False only when top-level `projectConfigs` JSON failed to parse or is not an object. */
  valid: boolean;
  jsonError?: PolicyIssue;
  rawDict: Record<string, unknown>;
  /** True when at least one layer exists OR top-level JSON is broken. */
  hasAnyLayer: boolean;
  projects: Map<string, ParsedProjectLayer>;
  /** Projects excluded from `publicProjects` in every effective policy (§41.3 пп.2–3). */
  excludedPublicProjects: Set<string>;
  /** Non-fatal warnings across layers (unknown project ids, etc.). */
  warnings: PolicyIssue[];
  /** All validation errors across individual broken layers (for logging / `policy validate`). */
  layerErrors: PolicyIssue[];
  /** Global load post-processed with `excludedPublicProjects` (§41.3 пп.2–3). */
  globalLoad: PolicyLoad;
}

export interface ResolveEffectivePolicyOptions {
  projectId: string;
  globalLoad?: PolicyLoad;
  knownPresets?: ReadonlySet<string>;
  presetDetails?: ReadonlyMap<string, PresetDetail>;
  t?: T;
  handoffPath?: string;
  approvalMode?: "auto" | "manual" | null;
  /** §41.9 п.5: global `roleTexts` additions for merged role budget validation. */
  globalRoleTexts?: Partial<Record<CustomizableRoleId, string>>;
  excludedPublicProjects?: ReadonlySet<string>;
}

export interface ParseProjectConfigsOptions {
  globalRawText?: string;
  knownPresets?: ReadonlySet<string>;
  presetDetails?: ReadonlyMap<string, PresetDetail>;
  knownProjectIds?: ReadonlySet<string>;
  t?: T;
  handoffPath?: string;
  approvalMode?: "auto" | "manual" | null;
  /** §41.9 п.5: global `roleTexts` additions for merged role budget validation. */
  globalRoleTexts?: Partial<Record<CustomizableRoleId, string>>;
}

/** §41.9: resolved global behavioral inputs passed to `resolveProjectBehavior`. */
export interface ProjectBehaviorGlobals {
  approvalMode: "auto" | "manual" | null;
  defaultRole: RoleId | typeof NO_ROLE | RolePackTokenString | undefined;
  roleTexts: Partial<Record<CustomizableRoleId, string>>;
  gitInstructions: string | undefined;
  handoffPath: string;
  mergeAutofix: boolean;
  helpers: HelpersSettings;
}

/** §41.9: effective behavioral values for a project. */
export interface ProjectBehavior {
  /** `"project"` when a valid layer exists, `"global"` when none/projectless, `"invalid"` when layer/JSON is broken. */
  source: "project" | "global" | "invalid";
  approvalMode: "auto" | "manual" | null;
  /** §41.9 п.7: `"project"` only when the valid layer sets a non-empty `approvalMode`. */
  approvalModeSource: "project" | "global" | "invalid";
  workGraph: WorkGraphMode | undefined;
  defaultRole: RoleId | typeof NO_ROLE | RolePackTokenString | undefined;
  roleTexts: Partial<Record<CustomizableRoleId, string>>;
  gitInstructions: string | undefined;
  handoffPath: string;
  mergeAutofix: boolean;
  helpers: HelpersSettings;
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const isNonEmptyString = (x: unknown): x is string =>
  typeof x === "string" && x.trim().length > 0;

const isPositiveInt = (x: unknown): x is number =>
  typeof x === "number" && Number.isInteger(x) && x >= 1;

export function isValidProjectIdKey(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !/\s/.test(id);
}

/**
 * Apply §41.3 `publicProjects` fail-closed exclusion/inclusion onto a `PolicyLoad`.
 */
export function applyPublicProjectsOverlay(
  load: PolicyLoad,
  excluded: ReadonlySet<string>,
  includeProjectId?: string,
): PolicyLoad {
  if (!load.policy) return load;
  const orig = load.policy.publicProjects;
  if (orig === undefined && !includeProjectId) return load;
  const filtered = (orig ?? []).filter((id) => !excluded.has(id));
  if (
    includeProjectId &&
    !excluded.has(includeProjectId) &&
    !filtered.includes(includeProjectId)
  ) {
    filtered.push(includeProjectId);
  }
  if (
    orig !== undefined &&
    orig.length === filtered.length &&
    orig.every((v, i) => v === filtered[i])
  ) {
    return load;
  }
  return {
    ...load,
    policy: {
      ...load.policy,
      publicProjects: filtered,
    },
  };
}

function prefixPolicyPath(projectId: string, path: string): string {
  const prefix = `projectConfigs.${projectId}.policy`;
  if (!path || path === "$") return prefix;
  if (path.startsWith(prefix)) return path;
  return `${prefix}.${path}`;
}

function parseRawPolicyObject(
  globalRaw: string | Record<string, unknown>,
): Record<string, unknown> | null {
  if (isRecord(globalRaw)) return globalRaw;
  if (typeof globalRaw !== "string" || !globalRaw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(globalRaw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Collect every `<p>` referenced as `preset:<p>` in global `quotaGroup` values
 * and in keys/values of global `quotaGroupAliases` (§41.2 п.3).
 */
function collectGlobalQuotaPresetNames(globalPolicy: Policy): Set<string> {
  const names = new Set<string>();
  const addIfPresetGroup = (g: string | undefined) => {
    if (g && g.startsWith("preset:")) {
      const p = g.slice("preset:".length);
      if (p) names.add(p);
    }
  };
  for (const route of Object.values(globalPolicy.routes)) {
    addIfPresetGroup(route.quotaGroup);
  }
  for (const [k, v] of Object.entries(globalPolicy.quotaGroupAliases ?? {})) {
    addIfPresetGroup(k);
    addIfPresetGroup(v);
  }
  return names;
}

/**
 * §41.2: Deep-merge a single project layer over the raw global policy JSON and
 * validate through `parsePolicy`.
 */
export function resolveEffectivePolicy(
  globalRaw: string | Record<string, unknown>,
  rawLayer: unknown,
  opts: ResolveEffectivePolicyOptions,
): {
  load: ProjectPolicyLoad;
  layer: ProjectConfigLayer | null;
  inactiveFields: string[];
  publicOverride?: boolean;
  helpersParsed?: HelpersSettings;
} {
  const t = opts.t ?? T_RU;
  const pid = opts.projectId;
  const globalText =
    typeof globalRaw === "string" ? globalRaw : JSON.stringify(globalRaw);
  const globalLoad =
    opts.globalLoad ??
    parsePolicy(globalText, opts.knownPresets, opts.presetDetails, t);

  // If the global policy itself is invalid/empty, layers never rescue it (§41.2).
  if (!globalLoad.policy) {
    return {
      load: {
        ...globalLoad,
        projectId: pid,
        source: "global",
      },
      layer: null,
      inactiveFields: [],
    };
  }

  const globalPolicy = globalLoad.policy;
  const globalObj = parseRawPolicyObject(globalRaw);
  if (!globalObj) {
    return {
      load: {
        ...globalLoad,
        projectId: pid,
        source: "global",
      },
      layer: null,
      inactiveFields: [],
    };
  }

  const errors: PolicyIssue[] = [];
  const warnings: PolicyIssue[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) => warnings.push({ path, message });
  const basePath = `projectConfigs.${pid}`;

  if (!isValidProjectIdKey(pid)) {
    err(basePath, t("pol.nonEmptyString"));
  }

  if (!isRecord(rawLayer)) {
    err(basePath, rawLayer === null ? t("pol.projectNullNotAllowed") : t("pol.notObject"));
    return {
      load: {
        policy: null,
        errors,
        warnings,
        unavailableRoutes: [],
        projectId: pid,
        source: "project",
      },
      layer: null,
      inactiveFields: [],
    };
  }

  const inactiveFields: string[] = [];
  const parsedLayer: ProjectConfigLayer = {};

  // Check unknown top-level keys & null values (§41.1 п.3).
  // §41.9 п.12 (r34.56): all Wave 2 behavioral fields are now active; `inactiveFields` is always empty.
  for (const [key, val] of Object.entries(rawLayer)) {
    if (!ALLOWED_LAYER_KEYS.has(key)) {
      err(`${basePath}.${key}`, t("pol.projectUnknownKey", { key }));
      continue;
    }
    if (val === null) {
      err(`${basePath}.${key}`, t("pol.projectNullNotAllowed"));
      continue;
    }
  }

  // Wave 1: maxActiveTasks (§41.1 п.3, §41.5 п.4).
  let maxActiveTasks: number | undefined;
  if (rawLayer.maxActiveTasks !== undefined && rawLayer.maxActiveTasks !== null) {
    if (!isPositiveInt(rawLayer.maxActiveTasks)) {
      err(`${basePath}.maxActiveTasks`, t("pol.intGe1"));
    } else {
      maxActiveTasks = rawLayer.maxActiveTasks;
      parsedLayer.maxActiveTasks = maxActiveTasks;
    }
  }

  // Wave 2 behavioral fields validation (§41.1 п.3).
  if (rawLayer.approvalMode !== undefined && rawLayer.approvalMode !== null) {
    const v = rawLayer.approvalMode;
    if (v !== "auto" && v !== "manual" && v !== "") {
      err(`${basePath}.approvalMode`, 'must be "auto", "manual" or ""');
    } else {
      parsedLayer.approvalMode = v;
    }
  }

  if (rawLayer.workGraph !== undefined && rawLayer.workGraph !== null) {
    const v = rawLayer.workGraph;
    if (v !== "off" && v !== "shadow" && v !== "strict") {
      err(`${basePath}.workGraph`, 'must be "off", "shadow" or "strict"');
    } else {
      parsedLayer.workGraph = v;
    }
  }

  if (rawLayer.defaultRole !== undefined && rawLayer.defaultRole !== null) {
    const v = rawLayer.defaultRole;
    // custom-roles §7.3 (PLUG-539): a syntactically valid `pack:<id>` is
    // always valid here; it resolves at role-decision time.
    if (
      typeof v !== "string" ||
      !(
        (WINDOW_ROLE_IDS as readonly string[]).includes(v) ||
        /^pack:[a-z][a-z0-9-]{1,47}$/.test(v)
      )
    ) {
      err(
        `${basePath}.defaultRole`,
        `must be one of ${WINDOW_ROLE_IDS.join("|")} or pack:<id>`,
      );
    } else {
      parsedLayer.defaultRole = v as (typeof WINDOW_ROLE_IDS)[number] | RolePackTokenString;
    }
  }

  if (rawLayer.gitInstructions !== undefined && rawLayer.gitInstructions !== null) {
    const v = rawLayer.gitInstructions;
    if (typeof v !== "string") {
      err(`${basePath}.gitInstructions`, t("pol.isString"));
    } else {
      const ge = gitInstructionsError(v, t);
      if (ge) {
        err(`${basePath}.gitInstructions`, ge);
      } else {
        parsedLayer.gitInstructions = v;
      }
    }
  }

  if (rawLayer.handoffPath !== undefined && rawLayer.handoffPath !== null) {
    const v = rawLayer.handoffPath;
    if (typeof v !== "string") {
      err(`${basePath}.handoffPath`, t("pol.isString"));
    } else {
      const he = handoffPathError(v, t);
      if (he) {
        err(`${basePath}.handoffPath`, he);
      } else {
        parsedLayer.handoffPath = v;
      }
    }
  }

  if (rawLayer.mergeAutofix !== undefined && rawLayer.mergeAutofix !== null) {
    if (typeof rawLayer.mergeAutofix !== "boolean") {
      err(`${basePath}.mergeAutofix`, t("pol.isBool"));
    } else {
      parsedLayer.mergeAutofix = rawLayer.mergeAutofix;
    }
  }

  let helpersParsed: HelpersSettings | undefined;
  if (rawLayer.helpers !== undefined && rawLayer.helpers !== null) {
    const h = rawLayer.helpers;
    if (!isRecord(h)) {
      err(`${basePath}.helpers`, t("set.helpersNotObject"));
    } else {
      for (const [k, fv] of Object.entries(h)) {
        if (!ALLOWED_HELPERS_KEYS.has(k)) {
          err(`${basePath}.helpers.${k}`, t("pol.projectUnknownKey", { key: k }));
        } else if (fv === null) {
          err(`${basePath}.helpers.${k}`, t("pol.projectNullNotAllowed"));
        }
      }
      const parsedH = parseHelpersSettings(JSON.stringify(h), t);
      for (const he of parsedH.errors) {
        const subPath = he.path.startsWith("helpers.")
          ? he.path.slice("helpers.".length)
          : "";
        // Avoid duplicating null error already reported above.
        if (subPath && h[subPath] === null) continue;
        err(
          subPath ? `${basePath}.helpers.${subPath}` : `${basePath}.helpers`,
          he.message,
        );
      }
      if (parsedH.errors.length === 0) {
        helpersParsed = parsedH.config;
        parsedLayer.helpers = h as ProjectConfigLayer["helpers"];
      }
    }
  }

  // Merge `policy` delta (§41.2).
  let publicOverride: boolean | undefined;
  let projectLimits: PolicyLimits | undefined;
  const merged: Record<string, unknown> = { ...globalObj };
  const policyDeltaRaw = rawLayer.policy;

  if (policyDeltaRaw !== undefined && policyDeltaRaw !== null) {
    if (!isRecord(policyDeltaRaw)) {
      err(`${basePath}.policy`, t("pol.notObject"));
    } else {
      parsedLayer.policy = policyDeltaRaw;

      // 1. Validate allowed policy delta keys, quotaGroupAliases ban, null ban.
      for (const [k, v] of Object.entries(policyDeltaRaw)) {
        if (k === "quotaGroupAliases") {
          err(`${basePath}.policy.quotaGroupAliases`, t("pol.projectQuotaShared"));
          continue;
        }
        if (k === "publicEgress") {
          err(`${basePath}.policy.publicEgress`, t("pol.projectPublicEgress"));
          continue;
        }
        if (!ALLOWED_POLICY_DELTA_KEYS.has(k)) {
          err(`${basePath}.policy.${k}`, t("pol.projectUnknownKey", { key: k }));
          continue;
        }
        if (v === null) {
          err(`${basePath}.policy.${k}`, t("pol.projectNullNotAllowed"));
        }
      }

      // 2. `public` boolean (§41.3). Never enters merged policy JSON.
      if (policyDeltaRaw.public !== undefined && policyDeltaRaw.public !== null) {
        if (typeof policyDeltaRaw.public !== "boolean") {
          err(`${basePath}.policy.public`, t("pol.isBool"));
        } else {
          publicOverride = policyDeltaRaw.public;
        }
      }

      // 3. `limits` (§41.2 п.5). Never enters merged policy JSON.
      if (policyDeltaRaw.limits !== undefined && policyDeltaRaw.limits !== null) {
        if (!isRecord(policyDeltaRaw.limits)) {
          err(`${basePath}.policy.limits`, t("pol.isObject"));
        } else {
          const l = policyDeltaRaw.limits;
          for (const [lk, lv] of Object.entries(l)) {
            if (lk !== "maxActive" && lk !== "perLevel") {
              err(
                `${basePath}.policy.limits.${lk}`,
                t("pol.projectUnknownKey", { key: lk }),
              );
            } else if (lv === null) {
              err(`${basePath}.policy.limits.${lk}`, t("pol.projectNullNotAllowed"));
            }
          }
          let maxActive: number | undefined;
          if (l.maxActive !== undefined && l.maxActive !== null) {
            if (!isPositiveInt(l.maxActive)) {
              err(`${basePath}.policy.limits.maxActive`, t("pol.intGe1"));
            } else {
              maxActive = l.maxActive;
              if (
                globalPolicy.limits?.maxActive !== undefined &&
                maxActive > globalPolicy.limits.maxActive
              ) {
                warn(
                  `${basePath}.policy.limits.maxActive`,
                  t("pol.projectLimitAboveGlobal", {
                    value: maxActive,
                    global: globalPolicy.limits.maxActive,
                  }),
                );
              }
            }
          }
          let perLevel: Record<string, number> | undefined;
          if (l.perLevel !== undefined && l.perLevel !== null) {
            if (!isRecord(l.perLevel)) {
              err(`${basePath}.policy.limits.perLevel`, t("pol.perLevelObject"));
            } else {
              perLevel = {};
              for (const [lvl, cap] of Object.entries(l.perLevel)) {
                if (cap === null) {
                  err(
                    `${basePath}.policy.limits.perLevel.${lvl}`,
                    t("pol.projectNullNotAllowed"),
                  );
                  continue;
                }
                if (!isPositiveInt(cap)) {
                  err(`${basePath}.policy.limits.perLevel.${lvl}`, t("pol.intGe1"));
                  continue;
                }
                if (maxActive !== undefined && cap > maxActive) {
                  err(
                    `${basePath}.policy.limits.perLevel.${lvl}`,
                    t("pol.capOverMax", { max: maxActive }),
                  );
                  continue;
                }
                perLevel[lvl] = cap;
                const gLevelCap = globalPolicy.limits?.perLevel?.[lvl];
                const gMaxCap = globalPolicy.limits?.maxActive;
                if (gLevelCap !== undefined && cap > gLevelCap) {
                  warn(
                    `${basePath}.policy.limits.perLevel.${lvl}`,
                    t("pol.projectLimitAboveGlobal", {
                      value: cap,
                      global: gLevelCap,
                    }),
                  );
                } else if (gMaxCap !== undefined && cap > gMaxCap) {
                  warn(
                    `${basePath}.policy.limits.perLevel.${lvl}`,
                    t("pol.projectLimitAboveGlobal", {
                      value: cap,
                      global: gMaxCap,
                    }),
                  );
                }
              }
            }
          }
          projectLimits = {
            ...(maxActive !== undefined ? { maxActive } : {}),
            ...(perLevel && Object.keys(perLevel).length > 0 ? { perLevel } : {}),
          };
        }
      }

      // 4. `routeAliases` and `presetAliases` (§41.2 п.3).
      // Must be merged BEFORE `routes` so new-route quota checks see merged aliases.
      const globalRoutesRaw = isRecord(globalObj.routes) ? globalObj.routes : {};
      const globalRouteNames = new Set(Object.keys(globalPolicy.routes));
      const globalRouteAliases = globalPolicy.routeAliases ?? {};
      const globalRouteAliasForbidden = new Set<string>([
        ...globalRouteNames,
        ...Object.keys(globalRouteAliases),
        ...Object.values(globalRouteAliases),
      ]);

      const globalPresetNames = new Set<string>(
        Object.values(globalPolicy.routes).map((r) => r.preset),
      );
      const globalPresetAliases = globalPolicy.presetAliases ?? {};
      const globalQuotaPresetNames = collectGlobalQuotaPresetNames(globalPolicy);
      const globalCoordinatorPresetNames: string[] = [];
      if (globalPolicy.coordinatorPreset) {
        globalCoordinatorPresetNames.push(
          globalPolicy.coordinatorPreset,
          canonicalPresetName(globalPolicy.coordinatorPreset, globalPolicy),
        );
      }
      const globalPresetAliasForbidden = new Set<string>([
        ...globalPresetNames,
        ...Object.keys(globalPresetAliases),
        ...Object.values(globalPresetAliases),
        ...globalQuotaPresetNames,
        ...globalCoordinatorPresetNames,
      ]);

      let mergedRouteAliases: Record<string, string> | undefined =
        globalPolicy.routeAliases ? { ...globalPolicy.routeAliases } : undefined;
      if (
        policyDeltaRaw.routeAliases !== undefined &&
        policyDeltaRaw.routeAliases !== null
      ) {
        if (!isRecord(policyDeltaRaw.routeAliases)) {
          merged.routeAliases = policyDeltaRaw.routeAliases;
        } else {
          const out: Record<string, unknown> = {
            ...(isRecord(globalObj.routeAliases) ? globalObj.routeAliases : {}),
          };
          const validStr: Record<string, string> = {
            ...(globalPolicy.routeAliases ?? {}),
          };
          for (const [k, v] of Object.entries(policyDeltaRaw.routeAliases)) {
            if (v === null) {
              err(
                `${basePath}.policy.routeAliases.${k}`,
                t("pol.projectNullNotAllowed"),
              );
              continue;
            }
            if (globalRouteAliasForbidden.has(k)) {
              err(
                `${basePath}.policy.routeAliases.${k}`,
                t("pol.projectQuotaShared"),
              );
              continue;
            }
            out[k] = v;
            if (isNonEmptyString(k) && isNonEmptyString(v)) {
              validStr[k] = v;
            }
          }
          merged.routeAliases = out;
          mergedRouteAliases = validStr;
        }
      }

      let mergedPresetAliases: Record<string, string> | undefined =
        globalPolicy.presetAliases ? { ...globalPolicy.presetAliases } : undefined;
      if (
        policyDeltaRaw.presetAliases !== undefined &&
        policyDeltaRaw.presetAliases !== null
      ) {
        if (!isRecord(policyDeltaRaw.presetAliases)) {
          merged.presetAliases = policyDeltaRaw.presetAliases;
        } else {
          const out: Record<string, unknown> = {
            ...(isRecord(globalObj.presetAliases) ? globalObj.presetAliases : {}),
          };
          const validStr: Record<string, string> = {
            ...(globalPolicy.presetAliases ?? {}),
          };
          for (const [k, v] of Object.entries(policyDeltaRaw.presetAliases)) {
            if (v === null) {
              err(
                `${basePath}.policy.presetAliases.${k}`,
                t("pol.projectNullNotAllowed"),
              );
              continue;
            }
            if (globalPresetAliasForbidden.has(k)) {
              err(
                `${basePath}.policy.presetAliases.${k}`,
                t("pol.projectQuotaShared"),
              );
              continue;
            }
            out[k] = v;
            if (isNonEmptyString(k) && isNonEmptyString(v)) {
              validStr[k] = v;
            }
          }
          merged.presetAliases = out;
          mergedPresetAliases = validStr;
        }
      }

      // Helper view carrying merged alias dictionaries for `quotaGroupOf` / `canonicalPresetName`.
      const aliasView: Policy = {
        version: 1,
        levels: {},
        routes: {},
        ...(mergedRouteAliases ? { routeAliases: mergedRouteAliases } : {}),
        ...(mergedPresetAliases ? { presetAliases: mergedPresetAliases } : {}),
        ...(globalPolicy.quotaGroupAliases
          ? { quotaGroupAliases: globalPolicy.quotaGroupAliases }
          : {}),
      };

      // Precompute ALL global routes' canonical presets and quota groups
      // (including routes that this layer deletes via `null`).
      const globalRouteMeta = Object.entries(globalPolicy.routes).map(
        ([gName, gRoute]) => ({
          name: gName,
          route: gRoute,
          canonPreset: canonicalPresetName(gRoute.preset, aliasView),
          group: quotaGroupOf(gRoute, gName, aliasView),
        }),
      );

      // 5. `routes` deep-merge (§41.2 п.1).
      if (policyDeltaRaw.routes !== undefined && policyDeltaRaw.routes !== null) {
        if (!isRecord(policyDeltaRaw.routes)) {
          err(`${basePath}.policy.routes`, t("pol.routesReq"));
        } else {
          const mergedRoutes: Record<string, unknown> = { ...globalRoutesRaw };
          for (const [routeName, rVal] of Object.entries(policyDeltaRaw.routes)) {
            if (rVal === null) {
              delete mergedRoutes[routeName];
              continue;
            }
            if (!isRecord(rVal)) {
              err(`${basePath}.policy.routes.${routeName}`, t("pol.routeObject"));
              continue;
            }

            if (Object.prototype.hasOwnProperty.call(globalRoutesRaw, routeName)) {
              // Patching an inherited route: closed allowlist of timing fields only.
              const gRouteRaw = isRecord(globalRoutesRaw[routeName])
                ? globalRoutesRaw[routeName]
                : {};
              const patch: Record<string, unknown> = {};
              for (const [field, fVal] of Object.entries(rVal)) {
                if (!ALLOWED_INHERITED_ROUTE_PATCH_FIELDS.has(field)) {
                  err(
                    `${basePath}.policy.routes.${routeName}.${field}`,
                    t("pol.projectQuotaShared"),
                  );
                  continue;
                }
                if (fVal === null) {
                  err(
                    `${basePath}.policy.routes.${routeName}.${field}`,
                    t("pol.projectNullNotAllowed"),
                  );
                  continue;
                }
                patch[field] = fVal;
              }
              mergedRoutes[routeName] = { ...gRouteRaw, ...patch };
            } else {
              // New route in project layer.
              const newRouteObj: Record<string, unknown> = {};
              for (const [field, fVal] of Object.entries(rVal)) {
                if (fVal === null) {
                  err(
                    `${basePath}.policy.routes.${routeName}.${field}`,
                    t("pol.projectNullNotAllowed"),
                  );
                  continue;
                }
                newRouteObj[field] = fVal;
              }

              // Quota inheritance checks (§41.2 п.1 steps 1–3).
              const rawPreset = newRouteObj.preset;
              const rawQuotaGroup = newRouteObj.quotaGroup;
              const quotaGroupValidOrAbsent =
                rawQuotaGroup === undefined || isNonEmptyString(rawQuotaGroup);

              if (isNonEmptyString(rawPreset) && quotaGroupValidOrAbsent) {
                const newCanonPreset = canonicalPresetName(rawPreset, aliasView);

                // Step 1: Global routes with `maxActive` sharing this canonical preset.
                const presetCappedGlobals = globalRouteMeta.filter(
                  (m) =>
                    m.route.maxActive !== undefined &&
                    m.canonPreset === newCanonPreset,
                );
                const requiredGroups = new Set(
                  presetCappedGlobals.map((m) => m.group),
                );
                let step1Error = false;
                if (requiredGroups.size > 0) {
                  if (rawQuotaGroup === undefined) {
                    if (requiredGroups.size === 1) {
                      newRouteObj.quotaGroup = [...requiredGroups][0]!;
                    } else {
                      err(
                        `${basePath}.policy.routes.${routeName}.quotaGroup`,
                        t("pol.projectQuotaShared"),
                      );
                      step1Error = true;
                    }
                  } else {
                    const explicitGroup = quotaGroupOf(
                      {
                        preset: rawPreset,
                        provider: isNonEmptyString(newRouteObj.provider)
                          ? newRouteObj.provider
                          : "",
                        quotaGroup: rawQuotaGroup as string,
                      },
                      routeName,
                      aliasView,
                    );
                    if (!requiredGroups.has(explicitGroup)) {
                      err(
                        `${basePath}.policy.routes.${routeName}.quotaGroup`,
                        t("pol.projectQuotaShared"),
                      );
                      step1Error = true;
                    }
                  }
                }

                // Step 2: Global routes in the effective quota group determine `maxActive`.
                if (!step1Error) {
                  const effGroup = quotaGroupOf(
                    {
                      preset: rawPreset,
                      provider: isNonEmptyString(newRouteObj.provider)
                        ? newRouteObj.provider
                        : "",
                      ...(isNonEmptyString(newRouteObj.quotaGroup)
                        ? { quotaGroup: newRouteObj.quotaGroup }
                        : {}),
                    },
                    routeName,
                    aliasView,
                  );
                  const groupGlobals = globalRouteMeta.filter(
                    (m) => m.group === effGroup,
                  );
                  if (groupGlobals.length > 0) {
                    const caps = groupGlobals
                      .map((m) => m.route.maxActive)
                      .filter((n): n is number => n !== undefined);
                    if (caps.length > 0) {
                      const minCap = Math.min(...caps);
                      if (newRouteObj.maxActive === undefined) {
                        newRouteObj.maxActive = minCap;
                      } else if (newRouteObj.maxActive !== minCap) {
                        err(
                          `${basePath}.policy.routes.${routeName}.maxActive`,
                          t("pol.projectQuotaShared"),
                        );
                      }
                    } else if (newRouteObj.maxActive !== undefined) {
                      err(
                        `${basePath}.policy.routes.${routeName}.maxActive`,
                        t("pol.projectQuotaShared"),
                      );
                    }
                  }
                }
              }

              mergedRoutes[routeName] = newRouteObj;
            }
          }
          merged.routes = mergedRoutes;
        }
      }

      // 6. `levels` deep-merge (§41.2 п.2).
      if (policyDeltaRaw.levels !== undefined && policyDeltaRaw.levels !== null) {
        if (!isRecord(policyDeltaRaw.levels)) {
          err(`${basePath}.policy.levels`, t("pol.levelsReq"));
        } else {
          const globalLevelsRaw = isRecord(globalObj.levels)
            ? globalObj.levels
            : {};
          const mergedLevels: Record<string, unknown> = { ...globalLevelsRaw };
          for (const [levelName, lVal] of Object.entries(policyDeltaRaw.levels)) {
            if (lVal === null) {
              err(
                `${basePath}.policy.levels.${levelName}`,
                t("pol.projectNullNotAllowed"),
              );
              continue;
            }
            if (!isRecord(lVal)) {
              err(`${basePath}.policy.levels.${levelName}`, t("pol.levelObject"));
              continue;
            }
            const cleanPatch: Record<string, unknown> = {};
            for (const [k, fv] of Object.entries(lVal)) {
              if (fv === null) {
                err(
                  `${basePath}.policy.levels.${levelName}.${k}`,
                  t("pol.projectNullNotAllowed"),
                );
                continue;
              }
              cleanPatch[k] = fv;
            }
            const baseLevel = isRecord(globalLevelsRaw[levelName])
              ? globalLevelsRaw[levelName]
              : undefined;
            mergedLevels[levelName] = baseLevel
              ? { ...baseLevel, ...cleanPatch }
              : cleanPatch;
          }
          merged.levels = mergedLevels;
        }
      }

      // 7. Shallow-merged dictionaries (§41.2 п.3).
      for (const dictKey of SHALLOW_MERGE_POLICY_DICTS) {
        const dVal = policyDeltaRaw[dictKey];
        if (dVal === undefined || dVal === null) continue;
        if (!isRecord(dVal)) {
          merged[dictKey] = dVal;
          continue;
        }
        const out: Record<string, unknown> = {
          ...(isRecord(globalObj[dictKey]) ? globalObj[dictKey] : {}),
        };
        for (const [k, v] of Object.entries(dVal)) {
          // §52.5 п.3 (PLUG-591): a quota hold is shared by every project.
          if (dictKey === "timing" && k === "longQuotaHoldMinutes") {
            err(`${basePath}.policy.${dictKey}.${k}`, t("pol.projectQuotaShared"));
            continue;
          }
          if (v === null) {
            err(
              `${basePath}.policy.${dictKey}.${k}`,
              t("pol.projectNullNotAllowed"),
            );
            continue;
          }
          out[k] = v;
        }
        merged[dictKey] = out;
      }

      // 8. Two-level `node_policy` merge (§41.2 п.3).
      if (
        policyDeltaRaw.node_policy !== undefined &&
        policyDeltaRaw.node_policy !== null
      ) {
        const npVal = policyDeltaRaw.node_policy;
        if (!isRecord(npVal)) {
          merged.node_policy = npVal;
        } else {
          const baseNp = isRecord(globalObj.node_policy)
            ? globalObj.node_policy
            : {};
          const mergedNp: Record<string, unknown> = { ...baseNp };
          for (const [nodeName, nodeVal] of Object.entries(npVal)) {
            if (nodeVal === null) {
              err(
                `${basePath}.policy.node_policy.${nodeName}`,
                t("pol.projectNullNotAllowed"),
              );
              continue;
            }
            if (!isRecord(nodeVal)) {
              mergedNp[nodeName] = nodeVal;
              continue;
            }
            const cleanNode: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(nodeVal)) {
              if (v === null) {
                err(
                  `${basePath}.policy.node_policy.${nodeName}.${k}`,
                  t("pol.projectNullNotAllowed"),
                );
                continue;
              }
              cleanNode[k] = v;
            }
            const baseNode = isRecord(baseNp[nodeName]) ? baseNp[nodeName] : {};
            mergedNp[nodeName] = { ...baseNode, ...cleanNode };
          }
          merged.node_policy = mergedNp;
        }
      }

      // 9. Leaf fields & arrays replacement (§41.2 п.4).
      for (const leafKey of LEAF_REPLACE_POLICY_KEYS) {
        const lVal = policyDeltaRaw[leafKey];
        if (lVal === undefined || lVal === null) continue;
        if (leafKey === "specBeforeCode" && typeof lVal !== "boolean") {
          err(`${basePath}.policy.specBeforeCode`, t("pol.isBool"));
          continue;
        }
        merged[leafKey] = lVal;
      }
    }
  }

  // Always preserve global `limits` and `quotaGroupAliases` in merged JSON.
  if (globalObj.limits !== undefined) {
    merged.limits = globalObj.limits;
  } else {
    delete merged.limits;
  }
  if (globalObj.quotaGroupAliases !== undefined) {
    merged.quotaGroupAliases = globalObj.quotaGroupAliases;
  } else {
    delete merged.quotaGroupAliases;
  }
  // Never pass `public` into `parsePolicy`.
  delete merged.public;

  // Validate merged policy through `parsePolicy` (§41.2).
  const mergedLoad = parsePolicy(
    JSON.stringify(merged),
    opts.knownPresets,
    opts.presetDetails,
    t,
  );

  // Deduplicate warnings matching global warnings (same path & message).
  const globalWarnSet = new Set(
    globalLoad.warnings.map((w) => `${w.path}\0${w.message}`),
  );
  for (const w of mergedLoad.warnings) {
    if (globalWarnSet.has(`${w.path}\0${w.message}`)) continue;
    warn(prefixPolicyPath(pid, w.path), w.message);
  }
  for (const e of mergedLoad.errors) {
    err(prefixPolicyPath(pid, e.path), e.message);
  }

  // §41.9 п.6: validate layer's own `helpers.defaultLevel` against the merged project policy levels.
  if (
    helpersParsed?.defaultLevel &&
    mergedLoad.policy &&
    !mergedLoad.policy.levels[helpersParsed.defaultLevel]
  ) {
    err(
      `${basePath}.helpers.defaultLevel`,
      `unknown level "${helpersParsed.defaultLevel}"`,
    );
  }

  // Validate `roleTexts` (§41.9 пп. 4–5) with effective project substitutions and merged global roleTexts.
  const effHandoffPath =
    typeof parsedLayer.handoffPath === "string" &&
    parsedLayer.handoffPath.trim()
      ? parsedLayer.handoffPath.trim()
      : opts.handoffPath;
  const effReviewLevel = reviewLevelName(mergedLoad.policy ?? globalPolicy);
  const effApprovalMode =
    parsedLayer.approvalMode === "auto" ||
    parsedLayer.approvalMode === "manual"
      ? parsedLayer.approvalMode
      : opts.approvalMode;

  const reportedRoleTextKeys = new Set<string>();
  let layerRoleTextsValid = true;
  if (rawLayer.roleTexts !== undefined && rawLayer.roleTexts !== null) {
    const rt = rawLayer.roleTexts;
    if (!isRecord(rt)) {
      err(`${basePath}.roleTexts`, t("role.notObject"));
      layerRoleTextsValid = false;
    } else {
      for (const [k, fv] of Object.entries(rt)) {
        if (fv === null) {
          err(`${basePath}.roleTexts.${k}`, t("pol.projectNullNotAllowed"));
          reportedRoleTextKeys.add(k);
          layerRoleTextsValid = false;
        }
      }
      const rtLoad = parseRoleTexts(JSON.stringify(rt), {
        handoffPath: effHandoffPath,
        reviewLevel: effReviewLevel,
        t,
        approvalMode: effApprovalMode,
      });
      for (const re of rtLoad.errors) {
        const subKey = re.path.startsWith("roleTexts.")
          ? re.path.slice("roleTexts.".length)
          : "";
        if (subKey && rt[subKey] === null) continue;
        if (subKey) reportedRoleTextKeys.add(subKey);
        err(
          subKey ? `${basePath}.roleTexts.${subKey}` : `${basePath}.roleTexts`,
          re.message,
        );
      }
      if (rtLoad.errors.length === 0 && layerRoleTextsValid) {
        // §41.9 п.4: preserve explicit empty-after-trim keys as `""` so they cancel inherited global roleTexts.
        const preserved: Partial<Record<CustomizableRoleId, string>> = {
          ...rtLoad.texts,
        };
        for (const [k, fv] of Object.entries(rt)) {
          if (
            (PICKABLE_ROLE_IDS as readonly string[]).includes(k) &&
            typeof fv === "string" &&
            fv.trim() === ""
          ) {
            preserved[k as CustomizableRoleId] = "";
          }
        }
        parsedLayer.roleTexts = preserved;
      } else {
        layerRoleTextsValid = false;
      }
    }
  }

  // §41.9 п.5: check ROLE_INSTRUCTIONS_MAX (2500) on merged roleTexts (including inherited global roleTexts
  // that may exceed 2500 under this layer's handoffPath / reviewLevel / approvalMode).
  const globalRt = opts.globalRoleTexts;
  if (globalRt) {
    const rawRtObj = isRecord(rawLayer.roleTexts) ? rawLayer.roleTexts : null;
    for (const role of PICKABLE_ROLE_IDS) {
      if (reportedRoleTextKeys.has(role)) continue;
      let effectiveExtra: string | undefined;
      if (rawRtObj && Object.prototype.hasOwnProperty.call(rawRtObj, role)) {
        const val = rawRtObj[role];
        if (typeof val === "string") {
          effectiveExtra = val.trim() || undefined;
        }
      } else {
        const gVal = globalRt[role];
        effectiveExtra = typeof gVal === "string" ? gVal.trim() || undefined : undefined;
      }
      if (!effectiveExtra) continue;
      const composedLen = roleInstructions(role, {
        extra: effectiveExtra,
        handoffPath: effHandoffPath,
        reviewLevel: effReviewLevel,
        approvalMode: effApprovalMode,
        t,
      }).length;
      if (composedLen > ROLE_INSTRUCTIONS_MAX) {
        err(
          `${basePath}.roleTexts.${role}`,
          t("role.tooLong", { max: ROLE_INSTRUCTIONS_MAX }),
        );
      }
    }
  }

  if (errors.length > 0 || !mergedLoad.policy) {
    return {
      load: {
        policy: null,
        errors,
        warnings,
        unavailableRoutes: mergedLoad.unavailableRoutes,
        projectId: pid,
        ...(projectLimits ? { projectLimits } : {}),
        ...(maxActiveTasks !== undefined ? { maxActiveTasks } : {}),
        source: "project",
      },
      layer: null,
      inactiveFields,
      publicOverride,
    };
  }

  // Apply `public` / `publicProjects` overlay (§41.3).
  const excluded = new Set(opts.excludedPublicProjects ?? []);
  if (publicOverride === false) excluded.add(pid);
  const overlaid = applyPublicProjectsOverlay(
    mergedLoad,
    excluded,
    publicOverride === true ? pid : undefined,
  );

  return {
    load: {
      policy: overlaid.policy,
      errors: [],
      warnings,
      unavailableRoutes: overlaid.unavailableRoutes,
      projectId: pid,
      ...(projectLimits ? { projectLimits } : {}),
      ...(maxActiveTasks !== undefined ? { maxActiveTasks } : {}),
      source: "project",
    },
    layer: parsedLayer,
    inactiveFields,
    publicOverride,
    helpersParsed,
  };
}

/**
 * §41.4: Parse and validate the entire `projectConfigs` setting with per-project
 * fault isolation and fail-closed `publicProjects` post-processing.
 */
export function parseProjectConfigs(
  raw: string | undefined,
  globalLoad: PolicyLoad,
  opts: ParseProjectConfigsOptions = {},
): ParsedProjectConfigs {
  const t = opts.t ?? T_RU;
  const trimmed = (raw ?? "").trim();

  if (!trimmed) {
    return {
      valid: true,
      rawDict: {},
      hasAnyLayer: false,
      projects: new Map(),
      excludedPublicProjects: new Set(),
      warnings: [],
      layerErrors: [],
      globalLoad,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    const excluded = new Set(globalLoad.policy?.publicProjects ?? []);
    return {
      valid: false,
      jsonError: {
        path: "projectConfigs",
        message: t("pol.badJson", {
          error: e instanceof Error ? e.message : String(e),
        }),
      },
      rawDict: {},
      hasAnyLayer: true,
      projects: new Map(),
      excludedPublicProjects: excluded,
      warnings: [],
      layerErrors: [],
      globalLoad: applyPublicProjectsOverlay(globalLoad, excluded),
    };
  }

  if (!isRecord(parsed)) {
    const excluded = new Set(globalLoad.policy?.publicProjects ?? []);
    return {
      valid: false,
      jsonError: {
        path: "projectConfigs",
        message: t("pol.notObject"),
      },
      rawDict: {},
      hasAnyLayer: true,
      projects: new Map(),
      excludedPublicProjects: excluded,
      warnings: [],
      layerErrors: [],
      globalLoad: applyPublicProjectsOverlay(globalLoad, excluded),
    };
  }

  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    return {
      valid: true,
      rawDict: {},
      hasAnyLayer: false,
      projects: new Map(),
      excludedPublicProjects: new Set(),
      warnings: [],
      layerErrors: [],
      globalLoad,
    };
  }

  const globalRawText =
    opts.globalRawText ??
    (globalLoad.policy ? JSON.stringify(globalLoad.policy) : "");

  const projects = new Map<string, ParsedProjectLayer>();
  const excludedPublicProjects = new Set<string>();
  const warnings: PolicyIssue[] = [];
  const layerErrors: PolicyIssue[] = [];

  // Pass 1: validate each project layer independently.
  for (const [pid, rawLayer] of entries) {
    if (opts.knownProjectIds && !opts.knownProjectIds.has(pid)) {
      warnings.push({
        path: `projectConfigs.${pid}`,
        message: `project "${pid}" not found in bb project list`,
      });
    }

    const res = resolveEffectivePolicy(globalRawText, rawLayer, {
      projectId: pid,
      globalLoad,
      knownPresets: opts.knownPresets,
      presetDetails: opts.presetDetails,
      t,
      handoffPath: opts.handoffPath,
      approvalMode: opts.approvalMode,
      globalRoleTexts: opts.globalRoleTexts,
    });

    if (res.load.policy === null && globalLoad.policy !== null) {
      // Invalid layer → fail-closed privacy (§41.3 п.3).
      excludedPublicProjects.add(pid);
      layerErrors.push(...res.load.errors);
    } else if (res.publicOverride === false) {
      excludedPublicProjects.add(pid);
    }

    warnings.push(...res.load.warnings);
    projects.set(pid, {
      projectId: pid,
      rawLayer: isRecord(rawLayer) ? rawLayer : {},
      layer: res.layer,
      load: res.load,
      inactiveFields: res.inactiveFields,
      publicOverride: res.publicOverride,
      helpersParsed: res.helpersParsed,
    });
  }

  // Pass 2: apply cross-project fail-closed `publicProjects` exclusions (§41.3 пп.2–3).
  const adjustedGlobalLoad = applyPublicProjectsOverlay(
    globalLoad,
    excludedPublicProjects,
  );
  if (excludedPublicProjects.size > 0) {
    for (const [pid, entry] of projects) {
      if (!entry.load.policy) continue;
      const overlaid = applyPublicProjectsOverlay(
        entry.load,
        excludedPublicProjects,
        entry.publicOverride === true ? pid : undefined,
      );
      entry.load = {
        ...entry.load,
        policy: overlaid.policy,
      };
    }
  }

  return {
    valid: true,
    rawDict: parsed,
    hasAnyLayer: true,
    projects,
    excludedPublicProjects,
    warnings,
    layerErrors,
    globalLoad: adjustedGlobalLoad,
  };
}

/**
 * Resolve the effective `ProjectPolicyLoad` for a given `projectId` from a
 * parsed `ParsedProjectConfigs`.
 */
export function resolveProjectPolicyFromParsed(
  parsed: ParsedProjectConfigs,
  projectId: string | null | undefined,
): ProjectPolicyLoad {
  const pid = typeof projectId === "string" && projectId.trim() ? projectId.trim() : null;
  if (!pid) {
    return {
      ...parsed.globalLoad,
      projectId: null,
      source: "global",
    };
  }
  // Global policy invalid → global `policy-invalid` for every project (§41.2).
  if (!parsed.globalLoad.policy) {
    return {
      ...parsed.globalLoad,
      projectId: pid,
      source: "global",
    };
  }
  // Top-level JSON broken → fail-closed `project-policy-invalid` for any project (§41.4 п.4).
  if (!parsed.valid && parsed.jsonError) {
    return {
      policy: null,
      errors: [parsed.jsonError],
      warnings: [],
      unavailableRoutes: [],
      projectId: pid,
      source: "project",
    };
  }
  const entry = parsed.projects.get(pid);
  if (!entry) {
    return {
      ...parsed.globalLoad,
      projectId: pid,
      source: "global",
    };
  }
  return entry.load;
}

/**
 * Construct the appropriate `OrchestratorError` when a `ProjectPolicyLoad` has
 * `policy: null`: `policy-invalid` for broken global policy, or
 * `project-policy-invalid` with exact path & hint for a broken project layer or
 * broken `projectConfigs` JSON (§41.4 пп.3–4).
 */
export function policyLoadRefusalError(
  load: Pick<PolicyLoad, "errors"> & Partial<Pick<ProjectPolicyLoad, "projectId" | "source">>,
  t: T = T_RU,
): OrchestratorError {
  const first = load.errors[0];
  const detail = first ? `${first.path}: ${first.message}` : "empty";
  if (
    load.source === "project" ||
    (first && first.path.startsWith("projectConfigs"))
  ) {
    const hint = load.projectId
      ? `bb orchestrator project-config validate --project ${load.projectId}`
      : "bb orchestrator project-config validate";
    return new OrchestratorError(
      "project-policy-invalid",
      `project-policy-invalid: ${detail}`,
      hint,
    );
  }
  return new OrchestratorError(
    "policy-invalid",
    t("del.policyInvalid", { detail }),
    t("del.policyInvalidHint"),
  );
}

/**
 * §41.6 п.4: Canonical effective project of a delegation row.
 * For `release-audit` rows: `release_repo_binding.project_id` (only when
 * `release_id` matches the active auditing release) → `releases.settings_project_id`
 * → `releases.project_id` → `delegations.project_id`.
 * For all other rows: `delegations.project_id`.
 */
export function delegationEffectiveProjectId(
  store: DelegationStore,
  row: DelegationRow,
  auditRootId?: number,
): string | null {
  if (row.level === "release-audit") {
    const release = store.auditingReleaseByAuditRoot(
      auditRootId ?? store.reissueChainRootId(row),
    );
    const stored = attachReleaseRepoBinding(row.attach);
    const binding =
      stored && release && stored.release_id === release.id ? stored : null;
    const pid =
      binding?.project_id ??
      release?.settings_project_id ??
      release?.project_id ??
      row.project_id ??
      null;
    return pid && pid.trim() ? pid.trim() : null;
  }
  return row.project_id && row.project_id.trim() ? row.project_id.trim() : null;
}

export type CliProjectSource = "flag" | "cwd" | "context" | "none";

export type EffectiveProjectResolutionInput =
  | {
      kind: "task";
      explicitProjectId?: string | null;
      taskProjectId?: string | null;
      callerProjectId?: string | null;
    }
  | {
      kind: "thread";
      threadProjectId?: string | null;
    }
  | {
      kind: "release-audit";
      store: DelegationStore;
      row: DelegationRow;
      auditRootId?: number;
    }
  | {
      kind: "repo";
      savedProjectId?: string | null;
      repoProjectId?: string | null;
      delegationProjectId?: string | null;
    }
  | {
      kind: "cli";
      flagProjectId?: string | null;
      cwdProjectId?: string | null;
      contextProjectId?: string | null;
    };

/**
 * §41.6: Canonical `effectiveProjectId` resolver across operation types.
 */
export function resolveEffectiveProjectId(
  input: EffectiveProjectResolutionInput,
): { projectId: string | null; source?: CliProjectSource } {
  const norm = (s: string | null | undefined): string | null =>
    typeof s === "string" && s.trim() ? s.trim() : null;

  switch (input.kind) {
    case "task":
      return {
        projectId:
          norm(input.explicitProjectId) ??
          norm(input.taskProjectId) ??
          norm(input.callerProjectId),
      };
    case "thread":
      return { projectId: norm(input.threadProjectId) };
    case "release-audit":
      return {
        projectId: delegationEffectiveProjectId(
          input.store,
          input.row,
          input.auditRootId,
        ),
      };
    case "repo":
      return {
        projectId:
          norm(input.savedProjectId) ??
          norm(input.repoProjectId) ??
          norm(input.delegationProjectId),
      };
    case "cli": {
      const fromFlag = norm(input.flagProjectId);
      if (fromFlag) return { projectId: fromFlag, source: "flag" };
      const fromCwd = norm(input.cwdProjectId);
      if (fromCwd) return { projectId: fromCwd, source: "cwd" };
      const fromCtx = norm(input.contextProjectId);
      if (fromCtx) return { projectId: fromCtx, source: "context" };
      return { projectId: null, source: "none" };
    }
  }
}

/**
 * Parse a dot-separated path within a `ProjectConfigLayer` for CLI `set`/`unset`.
 */
export function parseLayerPathSegments(pathStr: string): string[] {
  const segs = pathStr.split(".").map((s) => s.trim());
  if (
    !pathStr.trim() ||
    segs.some((s) => !s || FORBIDDEN_PATH_SEGMENTS.has(s))
  ) {
    throw new OrchestratorError(
      "invalid-arguments",
      `invalid project-config path: "${pathStr}"`,
    );
  }
  return segs;
}

/**
 * Immutably set a dot-separated path inside a layer object (creating intermediate
 * plain objects as needed).
 */
export function setLayerPath(
  layer: Record<string, unknown>,
  pathStr: string,
  value: unknown,
): Record<string, unknown> {
  const segs = parseLayerPathSegments(pathStr);
  const clone = structuredClone(layer);
  let cur: Record<string, unknown> = clone;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = cur[seg];
    if (!isRecord(next)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segs[segs.length - 1]!] = value;
  return clone;
}

/**
 * Immutably unset a dot-separated path inside a layer object and prune any
 * newly emptied intermediate objects. Returns `null` when the whole layer
 * becomes empty (§41.8 п.1).
 */
export function unsetLayerPath(
  layer: Record<string, unknown>,
  pathStr: string,
): Record<string, unknown> | null {
  const segs = parseLayerPathSegments(pathStr);
  const clone = structuredClone(layer);
  const stack: { parent: Record<string, unknown>; key: string }[] = [];
  let cur: Record<string, unknown> = clone;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = cur[seg];
    if (!isRecord(next)) {
      return Object.keys(clone).length > 0 ? clone : null;
    }
    stack.push({ parent: cur, key: seg });
    cur = next;
  }
  delete cur[segs[segs.length - 1]!];
  for (let i = stack.length - 1; i >= 0; i--) {
    const { parent, key } = stack[i]!;
    const child = parent[key];
    if (isRecord(child) && Object.keys(child).length === 0) {
      delete parent[key];
    } else {
      break;
    }
  }
  return Object.keys(clone).length > 0 ? clone : null;
}

/**
 * §41.9 п.6: normalize a layer's `helpers` patch before merging over globals.
 * `maxPerCaller` overrides `maxActive` within the layer (matching `parseHelpersSettings`),
 * and `maxPerCaller` itself is stripped so only `{ maxActive?, defaultLevel? }` merges.
 */
function normalizeLayerHelpers(
  layerHelpers: ProjectConfigLayer["helpers"] | undefined,
): Partial<HelpersSettings> {
  if (!layerHelpers) return {};
  const out: Partial<HelpersSettings> = {};
  if (typeof layerHelpers.maxActive === "number") {
    out.maxActive = layerHelpers.maxActive;
  }
  if (typeof layerHelpers.maxPerCaller === "number") {
    out.maxActive = layerHelpers.maxPerCaller;
  }
  if (
    typeof layerHelpers.defaultLevel === "string" &&
    layerHelpers.defaultLevel.trim()
  ) {
    out.defaultLevel = layerHelpers.defaultLevel.trim();
  }
  return out;
}

/**
 * §41.9: Pure behavioral resolver for a project.
 * Reads values ONLY from a valid layer (`entry.load.policy !== null && entry.layer !== null`).
 * Invalid layers or broken top-level JSON fall back to `globals` with `source: "invalid"`.
 */
export function resolveProjectBehavior(
  parsed: ParsedProjectConfigs,
  projectId: string | null | undefined,
  globals: ProjectBehaviorGlobals,
): ProjectBehavior {
  const globalResult = (source: "global" | "invalid"): ProjectBehavior => ({
    source,
    approvalMode: globals.approvalMode,
    approvalModeSource: source,
    workGraph: undefined,
    defaultRole: globals.defaultRole,
    roleTexts: { ...globals.roleTexts },
    gitInstructions: globals.gitInstructions,
    handoffPath: globals.handoffPath,
    mergeAutofix: globals.mergeAutofix,
    helpers: { ...globals.helpers },
  });

  const pid =
    typeof projectId === "string" && projectId.trim() ? projectId.trim() : null;
  if (!pid) return globalResult("global");
  if (!parsed.valid) return globalResult("invalid");

  const entry = parsed.projects.get(pid);
  if (!entry) return globalResult("global");
  if (!entry.load.policy || !entry.layer) return globalResult("invalid");

  const layer = entry.layer;

  // approvalMode: non-empty layer value overrides global; "" means inherit.
  const layerApproval: "auto" | "manual" | null =
    layer.approvalMode === "auto" || layer.approvalMode === "manual"
      ? layer.approvalMode
      : null;
  const approvalMode: "auto" | "manual" | null =
    layerApproval ?? globals.approvalMode;
  const approvalModeSource: "project" | "global" =
    layerApproval !== null ? "project" : "global";

  // roleTexts: merge over globals, then drop explicit "" cancellations (§41.9 п.4).
  const mergedRoleTexts: Partial<Record<CustomizableRoleId, string>> = {
    ...globals.roleTexts,
    ...(layer.roleTexts ?? {}),
  };
  for (const k of Object.keys(mergedRoleTexts) as CustomizableRoleId[]) {
    const v = mergedRoleTexts[k];
    if (typeof v !== "string" || !v.trim()) {
      delete mergedRoleTexts[k];
    }
  }

  // handoffPath: non-empty layer value overrides global.
  const layerHandoff =
    typeof layer.handoffPath === "string" ? layer.handoffPath.trim() : "";
  const handoffPath = layerHandoff || globals.handoffPath;

  // gitInstructions: presence of key in layer (including "") overrides global.
  const gitInstructions =
    layer.gitInstructions !== undefined
      ? layer.gitInstructions
      : globals.gitInstructions;

  // mergeAutofix: boolean in layer overrides global.
  const mergeAutofix =
    typeof layer.mergeAutofix === "boolean"
      ? layer.mergeAutofix
      : globals.mergeAutofix;

  // defaultRole: layer value overrides global.
  const defaultRole =
    layer.defaultRole !== undefined ? layer.defaultRole : globals.defaultRole;

  // helpers: normalize layer (`maxPerCaller` → `maxActive`), then shallow-merge over global config.
  const helpers: HelpersSettings = {
    ...globals.helpers,
    ...normalizeLayerHelpers(layer.helpers),
  };

  return {
    source: "project",
    approvalMode,
    approvalModeSource,
    workGraph: layer.workGraph,
    defaultRole,
    roleTexts: mergedRoleTexts,
    gitInstructions,
    handoffPath,
    mergeAutofix,
    helpers,
  };
}

/**
 * §41.9 пп. 8–10: extract `policy.checks.commands` string array from a raw or
 * parsed project layer, or `undefined` when absent / not a string array.
 */
export function extractLayerChecksCommands(
  rawLayer: unknown,
): string[] | undefined {
  if (!isRecord(rawLayer)) return undefined;
  const src =
    "rawLayer" in rawLayer && isRecord((rawLayer as Record<string, unknown>).rawLayer)
      ? ((rawLayer as Record<string, unknown>).rawLayer as Record<string, unknown>)
      : rawLayer;
  const pol = src.policy;
  if (!isRecord(pol)) return undefined;
  const chk = pol.checks;
  if (!isRecord(chk)) return undefined;
  const cmds = chk.commands;
  if (
    Array.isArray(cmds) &&
    cmds.every((s): s is string => typeof s === "string")
  ) {
    return [...cmds];
  }
  return undefined;
}

/**
 * Canonical sorted copy of `{ [projectId]: string[] }` for deterministic hashing
 * (`checksHash`) and persistence (`projectconfigs_accepted_checks`).
 */
export function canonicalProjectChecksMap(
  checks: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(checks).sort()) {
    out[key] = [...checks[key]!];
  }
  return out;
}

/**
 * §41.9 п.9: returns true when a project layer declares `policy.checks.commands`
 * that does not match the owner-accepted copy for that project.
 */
export function isProjectChecksUntrusted(
  layer: ParsedProjectLayer | ProjectConfigLayer | Record<string, unknown> | null | undefined,
  accepted:
    | readonly string[]
    | Readonly<Record<string, readonly string[]>>
    | null
    | undefined,
  projectId?: string | null,
): boolean {
  const layerCmds = extractLayerChecksCommands(layer);
  if (layerCmds === undefined) return false;
  const pid =
    projectId ??
    (layer && isRecord(layer) && typeof (layer as Record<string, unknown>).projectId === "string"
      ? ((layer as Record<string, unknown>).projectId as string)
      : null);
  const accCmds: readonly string[] | undefined = Array.isArray(accepted)
    ? accepted
    : accepted && typeof accepted === "object" && pid
      ? (accepted as Readonly<Record<string, readonly string[]>>)[pid]
      : undefined;
  if (accCmds === undefined) return true;
  return JSON.stringify(layerCmds) !== JSON.stringify(accCmds);
}

/**
 * §41.9 п.9: substitute owner-accepted `policy.checks.commands` (or global
 * `policy.checks.commands`, or none) into an untrusted project's effective policy
 * so unconfirmed commands never execute until the owner clicks Keep.
 */
export function applyAcceptedProjectChecks(
  load: ProjectPolicyLoad,
  layer: ParsedProjectLayer | ProjectConfigLayer | Record<string, unknown> | null | undefined,
  accepted:
    | readonly string[]
    | Readonly<Record<string, readonly string[]>>
    | null
    | undefined,
  globalPolicy: Policy | null | undefined,
): ProjectPolicyLoad {
  if (!load.policy) return load;
  const layerCmds = extractLayerChecksCommands(layer);
  if (layerCmds === undefined) return load;

  const accCmds: readonly string[] | undefined = Array.isArray(accepted)
    ? accepted
    : accepted && typeof accepted === "object" && load.projectId
      ? (accepted as Readonly<Record<string, readonly string[]>>)[load.projectId]
      : undefined;

  if (
    accCmds !== undefined &&
    JSON.stringify(layerCmds) === JSON.stringify(accCmds)
  ) {
    return load;
  }

  const replacement =
    accCmds !== undefined
      ? [...accCmds]
      : globalPolicy?.checks?.commands
        ? [...globalPolicy.checks.commands]
        : undefined;

  const nextChecks = { ...(load.policy.checks ?? {}) };
  if (replacement !== undefined) {
    nextChecks.commands = replacement;
  } else {
    delete nextChecks.commands;
  }

  const hasChecks = Object.keys(nextChecks).length > 0;
  const nextPolicy: Policy = { ...load.policy };
  if (hasChecks) {
    nextPolicy.checks = nextChecks;
  } else {
    delete nextPolicy.checks;
  }

  return {
    ...load,
    policy: nextPolicy,
  };
}

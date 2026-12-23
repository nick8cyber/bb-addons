export type PermissionMode = "accept-edits" | "auto" | "full";
export type DefaultPermissionModeSetting = "inherit" | PermissionMode;
export type DefaultServiceTierSetting = "inherit" | "default" | "fast";
export type UpgradeExistingAutoMode = "off" | "from-auto" | "always";

export type EnvPatchMap = Record<string, string | null>;

export interface ProviderRule {
  permissionMode?: PermissionMode;
  reasoningLevel?: string;
  serviceTier?: string;
  model?: string;
  env?: EnvPatchMap;
}

export interface ProjectRule extends ProviderRule {
  providers?: Record<string, ProviderRule>;
}

export interface RulesDocument {
  env?: EnvPatchMap;
  providers?: Record<string, ProviderRule>;
  projects?: Record<string, ProjectRule>;
}

export interface ExecutionDefaultsSettings {
  enabled: boolean;
  defaultPermissionMode: DefaultPermissionModeSetting;
  defaultReasoningLevel: string;
  defaultServiceTier: DefaultServiceTierSetting;
  upgradeExistingAuto: UpgradeExistingAutoMode;
  rules: string;
}

export type PolicyValidationErrorCode =
  | "invalid_json"
  | "invalid_root"
  | "unknown_key"
  | "invalid_provider_pattern"
  | "invalid_project_key"
  | "invalid_value"
  | "invalid_env_name"
  | "forbidden_env_name"
  | "invalid_env_value"
  | "env_limit_exceeded";

export interface PolicyValidationError {
  code: PolicyValidationErrorCode;
  path: string;
  message: string;
}

export interface EffectiveRuleSources {
  permissionMode?: string;
  reasoningLevel?: string;
  serviceTier?: string;
  model?: string;
  env: Record<string, string>;
}

export interface ResolvedExecutionRule {
  enabled: boolean;
  permissionMode?: PermissionMode;
  reasoningLevel?: string;
  serviceTier?: string;
  model?: string;
  env: Record<string, string>;
  sources: EffectiveRuleSources;
}

export interface ResolveExecutionTarget {
  providerId: string;
  projectId?: string | null;
}

export interface ProviderInfoLike {
  capabilities: {
    permissionModes: readonly PermissionMode[];
    supportsServiceTier: boolean;
  };
  reasoningLevels?: readonly { id: string; label?: string }[];
  serviceTiers?: readonly { id: string; label?: string }[];
}

export interface AdaptedExecutionSelection {
  permissionMode?: PermissionMode;
  reasoningLevel?: string;
  serviceTier?: string;
  model?: string;
}

export const MAX_ENV_VALUE_BYTES = 4096;
export const MAX_PROVIDER_ENV_ENTRIES = 32;

export const DEFAULT_EXECUTION_SETTINGS: ExecutionDefaultsSettings = {
  enabled: true,
  defaultPermissionMode: "inherit",
  defaultReasoningLevel: "",
  defaultServiceTier: "inherit",
  upgradeExistingAuto: "off",
  rules: "{}",
};

const VALID_PERMISSION_MODES = new Set<string>(["accept-edits", "auto", "full"]);
const VALID_DEFAULT_PERMISSION_MODES = new Set<string>([
  "inherit",
  "accept-edits",
  "auto",
  "full",
]);
const VALID_DEFAULT_SERVICE_TIERS = new Set<string>(["inherit", "default", "fast"]);
const VALID_UPGRADE_MODES = new Set<string>(["off", "from-auto", "always"]);

const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;

const FORBIDDEN_ENV_EXACT = new Set<string>([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "PWD",
  "OLDPWD",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "NODE_PATH",
  "ELECTRON_RUN_AS_NODE",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
]);

const FORBIDDEN_ENV_PREFIXES = ["LD_", "DYLD_", "BB_"] as const;

const PROVIDER_RULE_KEYS = new Set<string>([
  "permissionMode",
  "reasoningLevel",
  "serviceTier",
  "model",
  "env",
]);

const PROJECT_RULE_KEYS = new Set<string>([
  ...PROVIDER_RULE_KEYS,
  "providers",
]);

const ROOT_RULE_KEYS = new Set<string>(["env", "providers", "projects"]);

const textEncoder = new TextEncoder();

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function isForbiddenEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (FORBIDDEN_ENV_EXACT.has(upper)) {
    return true;
  }
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

const FORBIDDEN_OBJECT_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
]);

function isForbiddenObjectKey(key: string): boolean {
  return FORBIDDEN_OBJECT_KEYS.has(key);
}

export function isValidProviderPattern(pattern: string): boolean {
  if (
    pattern.length === 0 ||
    pattern.trim() !== pattern ||
    isForbiddenObjectKey(pattern)
  ) {
    return false;
  }
  const starIdx = pattern.indexOf("*");
  if (starIdx === -1) {
    return true;
  }
  return starIdx === pattern.length - 1;
}

export function normalizeSettings(
  raw: Partial<Record<string, unknown>> | null | undefined,
): ExecutionDefaultsSettings {
  const source = raw ?? {};
  const enabled = typeof source.enabled === "boolean" ? source.enabled : true;
  const defaultPermissionMode =
    typeof source.defaultPermissionMode === "string" &&
    VALID_DEFAULT_PERMISSION_MODES.has(source.defaultPermissionMode)
      ? (source.defaultPermissionMode as DefaultPermissionModeSetting)
      : "inherit";
  const defaultReasoningLevel =
    typeof source.defaultReasoningLevel === "string"
      ? source.defaultReasoningLevel
      : "";
  const defaultServiceTier =
    typeof source.defaultServiceTier === "string" &&
    VALID_DEFAULT_SERVICE_TIERS.has(source.defaultServiceTier)
      ? (source.defaultServiceTier as DefaultServiceTierSetting)
      : "inherit";
  const upgradeExistingAuto =
    typeof source.upgradeExistingAuto === "string" &&
    VALID_UPGRADE_MODES.has(source.upgradeExistingAuto)
      ? (source.upgradeExistingAuto as UpgradeExistingAutoMode)
      : "off";
  const rules = typeof source.rules === "string" ? source.rules : "{}";

  return {
    enabled,
    defaultPermissionMode,
    defaultReasoningLevel,
    defaultServiceTier,
    upgradeExistingAuto,
    rules,
  };
}

export interface ValidateEnvMapResult {
  valid: EnvPatchMap;
  errors: PolicyValidationError[];
}

export function validateEnvMap(
  envMap: unknown,
  pathPrefix = "env",
): ValidateEnvMapResult {
  const valid: EnvPatchMap = Object.create(null) as EnvPatchMap;
  const errors: PolicyValidationError[] = [];

  if (!isPlainObject(envMap)) {
    errors.push({
      code: "invalid_value",
      path: pathPrefix,
      message: `${pathPrefix} must be a JSON object mapping env variable names to string or null`,
    });
    return { valid, errors };
  }

  const keys = Object.keys(envMap).sort(compareAscii);
  for (const name of keys) {
    const entryPath = `${pathPrefix}.${name}`;
    const value = envMap[name];

    if (isForbiddenEnvName(name)) {
      errors.push({
        code: "forbidden_env_name",
        path: entryPath,
        message: `Environment variable "${name}" is blocked by security policy`,
      });
      continue;
    }

    if (!ENV_NAME_PATTERN.test(name)) {
      errors.push({
        code: "invalid_env_name",
        path: entryPath,
        message: `Environment variable name "${name}" must match /^[A-Z_][A-Z0-9_]{0,127}$/`,
      });
      continue;
    }

    if (value === null) {
      valid[name] = null;
      continue;
    }

    if (typeof value !== "string") {
      errors.push({
        code: "invalid_env_value",
        path: entryPath,
        message: `Environment variable "${name}" value must be a string or null`,
      });
      continue;
    }

    if (value.includes("\0")) {
      errors.push({
        code: "invalid_env_value",
        path: entryPath,
        message: `Environment variable "${name}" value must not contain NUL bytes`,
      });
      continue;
    }

    const byteLength = textEncoder.encode(value).byteLength;
    if (byteLength > MAX_ENV_VALUE_BYTES) {
      errors.push({
        code: "invalid_env_value",
        path: entryPath,
        message: `Environment variable "${name}" exceeds ${MAX_ENV_VALUE_BYTES} UTF-8 bytes (${byteLength} bytes)`,
      });
      continue;
    }

    valid[name] = value;
  }

  return { valid, errors };
}

function validateProviderRuleObject(
  raw: unknown,
  pathPrefix: string,
  allowedKeys: Set<string>,
  errors: PolicyValidationError[],
): ProviderRule | null {
  if (!isPlainObject(raw)) {
    errors.push({
      code: "invalid_value",
      path: pathPrefix,
      message: `${pathPrefix} must be a JSON object`,
    });
    return null;
  }

  const rule: ProviderRule = {};
  const keys = Object.keys(raw).sort(compareAscii);

  for (const key of keys) {
    const fieldPath = `${pathPrefix}.${key}`;
    if (!allowedKeys.has(key)) {
      errors.push({
        code: "unknown_key",
        path: fieldPath,
        message: `Unknown key "${key}" at ${pathPrefix}`,
      });
      continue;
    }

    const value = raw[key];
    if (key === "providers") {
      continue;
    }

    if (key === "permissionMode") {
      if (typeof value === "string" && VALID_PERMISSION_MODES.has(value)) {
        rule.permissionMode = value as PermissionMode;
      } else {
        errors.push({
          code: "invalid_value",
          path: fieldPath,
          message: `permissionMode must be one of "accept-edits", "auto", "full"`,
        });
      }
      continue;
    }

    if (key === "reasoningLevel" || key === "serviceTier" || key === "model") {
      if (typeof value === "string" && value.trim().length > 0) {
        rule[key] = value.trim();
      } else {
        errors.push({
          code: "invalid_value",
          path: fieldPath,
          message: `${key} must be a non-empty string`,
        });
      }
      continue;
    }

    if (key === "env") {
      const envResult = validateEnvMap(value, fieldPath);
      errors.push(...envResult.errors);
      if (Object.keys(envResult.valid).length > 0) {
        rule.env = envResult.valid;
      }
    }
  }

  return rule;
}

function validateProvidersMap(
  raw: unknown,
  pathPrefix: string,
  errors: PolicyValidationError[],
): Record<string, ProviderRule> | undefined {
  if (!isPlainObject(raw)) {
    errors.push({
      code: "invalid_value",
      path: pathPrefix,
      message: `${pathPrefix} must be a JSON object`,
    });
    return undefined;
  }

  const providers: Record<string, ProviderRule> = Object.create(
    null,
  ) as Record<string, ProviderRule>;
  const keys = Object.keys(raw).sort(compareAscii);

  for (const pattern of keys) {
    const entryPath = `${pathPrefix}.${pattern}`;
    if (isForbiddenObjectKey(pattern)) {
      errors.push({
        code: "invalid_provider_pattern",
        path: entryPath,
        message: `Forbidden provider key "${pattern}"`,
      });
      continue;
    }
    if (!isValidProviderPattern(pattern)) {
      errors.push({
        code: "invalid_provider_pattern",
        path: entryPath,
        message: `Invalid provider key "${pattern}": must be non-empty, trimmed, with at most one trailing "*"`,
      });
      continue;
    }

    const validatedRule = validateProviderRuleObject(
      raw[pattern],
      entryPath,
      PROVIDER_RULE_KEYS,
      errors,
    );
    if (validatedRule !== null) {
      providers[pattern] = validatedRule;
    }
  }

  return Object.keys(providers).length > 0 ? providers : undefined;
}

export interface ParseAndValidateRulesResult {
  document: RulesDocument;
  errors: PolicyValidationError[];
}

export function parseAndValidateRules(
  rawRules: string,
): ParseAndValidateRulesResult {
  if (rawRules.trim() === "") {
    return { document: {}, errors: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawRules);
  } catch (err) {
    return {
      document: {},
      errors: [
        {
          code: "invalid_json",
          path: "rules",
          message: `Invalid JSON in rules: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      document: {},
      errors: [
        {
          code: "invalid_root",
          path: "rules",
          message: "rules root must be a JSON object",
        },
      ],
    };
  }

  const document: RulesDocument = {};
  const errors: PolicyValidationError[] = [];

  for (const key of Object.keys(parsed).sort(compareAscii)) {
    if (!ROOT_RULE_KEYS.has(key)) {
      errors.push({
        code: "unknown_key",
        path: `rules.${key}`,
        message: `Unknown top-level key "${key}" in rules`,
      });
    }
  }

  if (hasOwn(parsed, "env") && parsed.env !== undefined) {
    const envResult = validateEnvMap(parsed.env, "rules.env");
    errors.push(...envResult.errors);
    if (Object.keys(envResult.valid).length > 0) {
      document.env = envResult.valid;
    }
  }

  if (hasOwn(parsed, "providers") && parsed.providers !== undefined) {
    const providers = validateProvidersMap(
      parsed.providers,
      "rules.providers",
      errors,
    );
    if (providers !== undefined) {
      document.providers = providers;
    }
  }

  if (hasOwn(parsed, "projects") && parsed.projects !== undefined) {
    if (!isPlainObject(parsed.projects)) {
      errors.push({
        code: "invalid_value",
        path: "rules.projects",
        message: "rules.projects must be a JSON object",
      });
    } else {
      const projects: Record<string, ProjectRule> = Object.create(
        null,
      ) as Record<string, ProjectRule>;
      for (const projectId of Object.keys(parsed.projects).sort(compareAscii)) {
        const projectPath = `rules.projects.${projectId}`;
        if (isForbiddenObjectKey(projectId)) {
          errors.push({
            code: "unknown_key",
            path: projectPath,
            message: `Forbidden project key "${projectId}"`,
          });
          continue;
        }
        if (projectId.length === 0 || projectId.trim() !== projectId) {
          errors.push({
            code: "invalid_project_key",
            path: projectPath,
            message: `Invalid project key "${projectId}": must be non-empty and trimmed`,
          });
          continue;
        }

        const rawProject = parsed.projects[projectId];
        const baseRule = validateProviderRuleObject(
          rawProject,
          projectPath,
          PROJECT_RULE_KEYS,
          errors,
        );
        if (baseRule === null) {
          continue;
        }

        const projectRule: ProjectRule = { ...baseRule };
        if (
          isPlainObject(rawProject) &&
          hasOwn(rawProject, "providers") &&
          rawProject.providers !== undefined
        ) {
          const nestedProviders = validateProvidersMap(
            rawProject.providers,
            `${projectPath}.providers`,
            errors,
          );
          if (nestedProviders !== undefined) {
            projectRule.providers = nestedProviders;
          }
        }

        projects[projectId] = projectRule;
      }

      if (Object.keys(projects).length > 0) {
        document.projects = projects;
      }
    }
  }

  return { document, errors };
}

function applyEnvPatch(
  targetEnv: Map<string, string>,
  targetSources: Map<string, string>,
  patch: EnvPatchMap | undefined,
  layerSource: string,
): void {
  if (!patch) return;
  const validated = validateEnvMap(patch, layerSource);
  for (const name of Object.keys(validated.valid).sort(compareAscii)) {
    const value = validated.valid[name];
    if (value === null) {
      targetEnv.delete(name);
      targetSources.delete(name);
    } else {
      targetEnv.set(name, value);
      targetSources.set(name, layerSource);
    }
  }
}

function applyProviderRuleLayer(
  state: {
    permissionMode?: PermissionMode;
    reasoningLevel?: string;
    serviceTier?: string;
    model?: string;
    env: Map<string, string>;
    sources: {
      permissionMode?: string;
      reasoningLevel?: string;
      serviceTier?: string;
      model?: string;
      env: Map<string, string>;
    };
  },
  rule: ProviderRule,
  layerSource: string,
): void {
  if (rule.permissionMode !== undefined) {
    state.permissionMode = rule.permissionMode;
    state.sources.permissionMode = layerSource;
  }
  if (rule.reasoningLevel !== undefined) {
    state.reasoningLevel = rule.reasoningLevel;
    state.sources.reasoningLevel = layerSource;
  }
  if (rule.serviceTier !== undefined) {
    state.serviceTier = rule.serviceTier;
    state.sources.serviceTier = layerSource;
  }
  if (rule.model !== undefined) {
    state.model = rule.model;
    state.sources.model = layerSource;
  }
  applyEnvPatch(state.env, state.sources.env, rule.env, layerSource);
}

function matchingWildcardEntries(
  providers: Record<string, ProviderRule> | undefined,
  providerId: string,
): Array<[string, ProviderRule]> {
  if (!providers) return [];
  const matches: Array<{ pattern: string; prefixLength: number; rule: ProviderRule }> = [];

  for (const pattern of Object.keys(providers)) {
    if (!pattern.endsWith("*") || !isValidProviderPattern(pattern)) {
      continue;
    }
    const prefix = pattern.slice(0, -1);
    if (providerId.startsWith(prefix)) {
      matches.push({
        pattern,
        prefixLength: prefix.length,
        rule: providers[pattern]!,
      });
    }
  }

  matches.sort((a, b) => {
    if (a.prefixLength !== b.prefixLength) {
      return a.prefixLength - b.prefixLength;
    }
    return compareAscii(a.pattern, b.pattern);
  });

  return matches.map((entry) => [entry.pattern, entry.rule]);
}

export function resolveExecutionRule(
  settingsInput: ExecutionDefaultsSettings,
  target: ResolveExecutionTarget,
  preParsedDocument?: RulesDocument,
): ResolvedExecutionRule {
  if (!settingsInput.enabled) {
    return {
      enabled: false,
      env: {},
      sources: { env: {} },
    };
  }

  const doc = preParsedDocument ?? parseAndValidateRules(settingsInput.rules).document;
  const providerId = target.providerId;
  const projectId =
    typeof target.projectId === "string" && target.projectId.trim().length > 0
      ? target.projectId
      : null;

  const state = {
    permissionMode: undefined as PermissionMode | undefined,
    reasoningLevel: undefined as string | undefined,
    serviceTier: undefined as string | undefined,
    model: undefined as string | undefined,
    env: new Map<string, string>(),
    sources: {
      permissionMode: undefined as string | undefined,
      reasoningLevel: undefined as string | undefined,
      serviceTier: undefined as string | undefined,
      model: undefined as string | undefined,
      env: new Map<string, string>(),
    },
  };

  // Layer 1: Global
  if (
    settingsInput.defaultPermissionMode !== "inherit" &&
    VALID_PERMISSION_MODES.has(settingsInput.defaultPermissionMode)
  ) {
    state.permissionMode = settingsInput.defaultPermissionMode;
    state.sources.permissionMode = "global";
  }
  const trimmedReasoning = settingsInput.defaultReasoningLevel.trim();
  if (trimmedReasoning.length > 0) {
    state.reasoningLevel = trimmedReasoning;
    state.sources.reasoningLevel = "global";
  }
  if (settingsInput.defaultServiceTier !== "inherit") {
    state.serviceTier = settingsInput.defaultServiceTier;
    state.sources.serviceTier = "global";
  }
  applyEnvPatch(state.env, state.sources.env, doc.env, "global.env");

  // Layer 2: Global wildcard providers (ascending prefix length)
  for (const [pattern, rule] of matchingWildcardEntries(doc.providers, providerId)) {
    applyProviderRuleLayer(state, rule, `provider-wildcard:${pattern}`);
  }

  // Layer 3: Global exact provider
  if (
    doc.providers &&
    !providerId.includes("*") &&
    hasOwn(doc.providers, providerId)
  ) {
    applyProviderRuleLayer(state, doc.providers[providerId]!, `provider:${providerId}`);
  }

  // Layers 4-6: Project
  if (projectId !== null && doc.projects && hasOwn(doc.projects, projectId)) {
    const projectRule = doc.projects[projectId]!;
    // Layer 4: Project base
    applyProviderRuleLayer(state, projectRule, `project:${projectId}`);

    // Layer 5: Project wildcard providers
    for (const [pattern, rule] of matchingWildcardEntries(
      projectRule.providers,
      providerId,
    )) {
      applyProviderRuleLayer(
        state,
        rule,
        `project-provider-wildcard:${projectId}:${pattern}`,
      );
    }

    // Layer 6: Project exact provider
    if (
      projectRule.providers &&
      !providerId.includes("*") &&
      hasOwn(projectRule.providers, providerId)
    ) {
      applyProviderRuleLayer(
        state,
        projectRule.providers[providerId]!,
        `project-provider:${projectId}:${providerId}`,
      );
    }
  }

  const sortedEnv: Record<string, string> = {};
  const sortedEnvSources: Record<string, string> = {};
  for (const key of [...state.env.keys()].sort(compareAscii)) {
    sortedEnv[key] = state.env.get(key)!;
    const src = state.sources.env.get(key);
    if (src !== undefined) {
      sortedEnvSources[key] = src;
    }
  }

  const sources: EffectiveRuleSources = { env: sortedEnvSources };
  if (state.sources.permissionMode !== undefined) {
    sources.permissionMode = state.sources.permissionMode;
  }
  if (state.sources.reasoningLevel !== undefined) {
    sources.reasoningLevel = state.sources.reasoningLevel;
  }
  if (state.sources.serviceTier !== undefined) {
    sources.serviceTier = state.sources.serviceTier;
  }
  if (state.sources.model !== undefined) {
    sources.model = state.sources.model;
  }

  const result: ResolvedExecutionRule = {
    enabled: true,
    env: sortedEnv,
    sources,
  };
  if (state.permissionMode !== undefined) {
    result.permissionMode = state.permissionMode;
  }
  if (state.reasoningLevel !== undefined) {
    result.reasoningLevel = state.reasoningLevel;
  }
  if (state.serviceTier !== undefined) {
    result.serviceTier = state.serviceTier;
  }
  if (state.model !== undefined) {
    result.model = state.model;
  }
  return result;
}

export function extractExplicitProviderIds(doc: RulesDocument): string[] {
  const ids = new Set<string>();
  const collect = (map: Record<string, ProviderRule> | undefined) => {
    if (!map) return;
    for (const key of Object.keys(map)) {
      if (key.length > 0 && !key.includes("*") && !isForbiddenObjectKey(key)) {
        ids.add(key);
      }
    }
  };
  collect(doc.providers);
  if (doc.projects) {
    for (const projectRule of Object.values(doc.projects)) {
      collect(projectRule.providers);
    }
  }
  return [...ids].sort(compareAscii);
}

export function validatePolicyEnvLimits(
  settings: ExecutionDefaultsSettings,
  document: RulesDocument,
  registeredProviderIds: readonly string[] = [],
): PolicyValidationError[] {
  if (!settings.enabled) {
    return [];
  }

  const candidateProviders = new Set<string>(["__default__"]);

  for (const id of registeredProviderIds) {
    if (typeof id === "string" && id.trim().length > 0 && !id.includes("*")) {
      candidateProviders.add(id.trim());
    }
  }

  const collectProvidersAndProbes = (
    map: Record<string, ProviderRule> | undefined,
  ) => {
    if (!map) return;
    for (const key of Object.keys(map)) {
      if (!isValidProviderPattern(key)) continue;
      if (key.endsWith("*")) {
        candidateProviders.add(`${key.slice(0, -1)}__probe__`);
      } else {
        candidateProviders.add(key);
      }
    }
  };

  collectProvidersAndProbes(document.providers);
  const projectIds = document.projects
    ? Object.keys(document.projects).sort(compareAscii)
    : [];
  for (const projectId of projectIds) {
    collectProvidersAndProbes(document.projects![projectId]?.providers);
  }

  const candidateProjects: Array<string | null> = [null, ...projectIds];
  const errors: PolicyValidationError[] = [];

  for (const providerId of [...candidateProviders].sort(compareAscii)) {
    for (const projectId of candidateProjects) {
      const resolved = resolveExecutionRule(
        settings,
        { providerId, projectId },
        document,
      );
      const count = Object.keys(resolved.env).length;
      if (count > MAX_PROVIDER_ENV_ENTRIES) {
        errors.push({
          code: "env_limit_exceeded",
          path: projectId ? `rules.projects.${projectId}` : "rules",
          message: `Effective env count (${count}) for provider "${providerId}"${projectId ? ` in project "${projectId}"` : ""} exceeds maximum of ${MAX_PROVIDER_ENV_ENTRIES}`,
        });
      }
    }
  }

  return errors;
}

export function validateExecutionPolicy(
  settings: ExecutionDefaultsSettings,
  registeredProviderIds: readonly string[] = [],
): ParseAndValidateRulesResult {
  const parsed = parseAndValidateRules(settings.rules);
  const limitErrors = validatePolicyEnvLimits(
    settings,
    parsed.document,
    registeredProviderIds,
  );
  return {
    document: parsed.document,
    errors: [...parsed.errors, ...limitErrors],
  };
}

const PERMISSION_FALLBACK_ORDER: Record<PermissionMode, readonly PermissionMode[]> = {
  full: ["auto", "accept-edits"],
  "accept-edits": ["auto", "full"],
  auto: ["full", "accept-edits"],
};

export function adaptToProviderCapabilities(
  rule: ResolvedExecutionRule,
  providerInfo: ProviderInfoLike,
): AdaptedExecutionSelection {
  if (!rule.enabled) {
    return {};
  }

  const adapted: AdaptedExecutionSelection = {};
  const supportedModes = providerInfo.capabilities.permissionModes;

  if (rule.permissionMode !== undefined && supportedModes.length > 0) {
    if (supportedModes.includes(rule.permissionMode)) {
      adapted.permissionMode = rule.permissionMode;
    } else {
      const fallbacks = PERMISSION_FALLBACK_ORDER[rule.permissionMode];
      const matchedFallback = fallbacks.find((mode) => supportedModes.includes(mode));
      adapted.permissionMode = matchedFallback ?? supportedModes[0];
    }
  }

  if (
    rule.reasoningLevel !== undefined &&
    Array.isArray(providerInfo.reasoningLevels) &&
    providerInfo.reasoningLevels.length > 0 &&
    providerInfo.reasoningLevels.some((level) => level.id === rule.reasoningLevel)
  ) {
    adapted.reasoningLevel = rule.reasoningLevel;
  }

  if (
    rule.serviceTier !== undefined &&
    providerInfo.capabilities.supportsServiceTier === true
  ) {
    const tiers = providerInfo.serviceTiers;
    if (
      !Array.isArray(tiers) ||
      tiers.length === 0 ||
      tiers.some((tier) => tier.id === rule.serviceTier)
    ) {
      adapted.serviceTier = rule.serviceTier;
    }
  }

  if (rule.model !== undefined && rule.model.trim().length > 0) {
    adapted.model = rule.model.trim();
  }

  return adapted;
}

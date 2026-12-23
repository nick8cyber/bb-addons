import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXECUTION_SETTINGS,
  MAX_ENV_VALUE_BYTES,
  MAX_PROVIDER_ENV_ENTRIES,
  adaptToProviderCapabilities,
  parseAndValidateRules,
  resolveExecutionRule,
  validateEnvMap,
  validateExecutionPolicy,
  type ExecutionDefaultsSettings,
  type ProviderInfoLike,
} from "../src/policy.js";

function makeSettings(
  overrides: Partial<ExecutionDefaultsSettings> = {},
): ExecutionDefaultsSettings {
  return {
    ...DEFAULT_EXECUTION_SETTINGS,
    ...overrides,
  };
}

describe("ED1: deterministic rule cascade and wildcards for future providers", () => {
  it("merges Global -> wildcards (ascending prefix length) -> exact provider -> Project -> Project wildcards -> Project exact with accurate sources", () => {
    const rules = JSON.stringify({
      env: {
        APP_TIER: "global",
        DEMO_FLAG: "global-flag",
        SHARED_KEY: "from-global",
        TO_DELETE: "global-temp",
      },
      providers: {
        "*": {
          permissionMode: "auto",
          reasoningLevel: "low",
          env: {
            DEMO_FLAG: "from-star",
          },
        },
        "acp-*": {
          permissionMode: "accept-edits",
          reasoningLevel: "medium",
          model: "acp-base-model",
          env: {
            DEMO_FLAG: "from-acp-star",
            FOO_BAR: "acp-hello",
          },
        },
        "acp-web-*": {
          permissionMode: "full",
          reasoningLevel: "high",
          env: {
            DEMO_FLAG: "from-acp-web-star",
            TO_DELETE: null,
          },
        },
        "acp-web-demo": {
          serviceTier: "fast",
          env: {
            EXACT_KEY: "exact-global",
          },
        },
      },
      projects: {
        proj_demo: {
          permissionMode: "accept-edits",
          env: {
            APP_TIER: "project-base",
            SHARED_KEY: null,
          },
          providers: {
            "acp-*": {
              reasoningLevel: "max",
              env: {
                SHARED_KEY: "restored-in-project-wildcard",
              },
            },
            "acp-web-demo": {
              permissionMode: "full",
              model: "acp-project-model",
              env: {
                DEMO_FLAG: "from-project-exact",
              },
            },
          },
        },
      },
    });

    const settings = makeSettings({
      defaultPermissionMode: "full",
      defaultReasoningLevel: "low",
      defaultServiceTier: "default",
      rules,
    });

    // Full 6-layer cascade for known exact provider in proj_demo
    const resolvedExact = resolveExecutionRule(settings, {
      providerId: "acp-web-demo",
      projectId: "proj_demo",
    });

    expect(resolvedExact.enabled).toBe(true);
    expect(resolvedExact.permissionMode).toBe("full");
    expect(resolvedExact.reasoningLevel).toBe("max");
    expect(resolvedExact.serviceTier).toBe("fast");
    expect(resolvedExact.model).toBe("acp-project-model");
    expect(resolvedExact.env).toEqual({
      APP_TIER: "project-base",
      DEMO_FLAG: "from-project-exact",
      EXACT_KEY: "exact-global",
      FOO_BAR: "acp-hello",
      SHARED_KEY: "restored-in-project-wildcard",
    });
    expect(resolvedExact.env.TO_DELETE).toBeUndefined();
    expect(resolvedExact.sources).toEqual({
      permissionMode: "project-provider:proj_demo:acp-web-demo",
      reasoningLevel: "project-provider-wildcard:proj_demo:acp-*",
      serviceTier: "provider:acp-web-demo",
      model: "project-provider:proj_demo:acp-web-demo",
      env: {
        APP_TIER: "project:proj_demo",
        DEMO_FLAG: "project-provider:proj_demo:acp-web-demo",
        EXACT_KEY: "provider:acp-web-demo",
        FOO_BAR: "provider-wildcard:acp-*",
        SHARED_KEY: "project-provider-wildcard:proj_demo:acp-*",
      },
    });

    // Unknown future provider matched via "*" -> "acp-*" + global layer
    const resolvedFuture = resolveExecutionRule(settings, {
      providerId: "acp-future-agent",
    });
    expect(resolvedFuture.permissionMode).toBe("accept-edits");
    expect(resolvedFuture.reasoningLevel).toBe("medium");
    expect(resolvedFuture.serviceTier).toBe("default");
    expect(resolvedFuture.model).toBe("acp-base-model");
    expect(resolvedFuture.env).toEqual({
      APP_TIER: "global",
      DEMO_FLAG: "from-acp-star",
      FOO_BAR: "acp-hello",
      SHARED_KEY: "from-global",
      TO_DELETE: "global-temp",
    });
    expect(resolvedFuture.sources.permissionMode).toBe("provider-wildcard:acp-*");
    expect(resolvedFuture.sources.serviceTier).toBe("global");
    expect(resolvedFuture.sources.env.DEMO_FLAG).toBe("provider-wildcard:acp-*");
  });

  it("supports deleting env with null and returns empty rule when enabled is false", () => {
    const settings = makeSettings({
      enabled: false,
      defaultPermissionMode: "full",
      defaultReasoningLevel: "high",
      defaultServiceTier: "fast",
      rules: JSON.stringify({
        env: { DEMO_FLAG: "1" },
      }),
    });

    const disabled = resolveExecutionRule(settings, {
      providerId: "claude-code",
      projectId: "proj_demo",
    });
    expect(disabled).toEqual({
      enabled: false,
      env: {},
      sources: { env: {} },
    });
    expect(disabled.permissionMode).toBeUndefined();
    expect(disabled.reasoningLevel).toBeUndefined();
  });

  it("handles broken JSON and invalid schema fields fail-safe while preserving top-level defaults", () => {
    const broken = parseAndValidateRules("{not-valid-json");
    expect(broken.document).toEqual({});
    expect(broken.errors).toHaveLength(1);
    expect(broken.errors[0]?.code).toBe("invalid_json");

    const resolvedBroken = resolveExecutionRule(
      makeSettings({
        defaultPermissionMode: "full",
        defaultReasoningLevel: " high ",
        rules: "{not-valid-json",
      }),
      { providerId: "claude-code" },
    );
    expect(resolvedBroken.permissionMode).toBe("full");
    expect(resolvedBroken.reasoningLevel).toBe("high");
    expect(resolvedBroken.env).toEqual({});

    const arrayRoot = parseAndValidateRules("[]");
    expect(arrayRoot.errors[0]?.code).toBe("invalid_root");

    const badPatternsAndKeys = parseAndValidateRules(
      JSON.stringify({
        extraTop: true,
        providers: {
          "*acp": { permissionMode: "full" },
          "acp-*-dev": { permissionMode: "full" },
          "**": { permissionMode: "full" },
          "claude-code": {
            permissionMode: "inherit",
            reasoningLevel: "  high  ",
            unknownField: 123,
          },
        },
      }),
    );
    const codes = badPatternsAndKeys.errors.map((e) => e.code);
    expect(codes).toContain("unknown_key");
    expect(codes).toContain("invalid_provider_pattern");
    expect(codes).toContain("invalid_value");
    // Trimmed valid field survives fail-safe; invalid wildcard patterns excluded
    expect(badPatternsAndKeys.document.providers?.["*acp"]).toBeUndefined();
    expect(badPatternsAndKeys.document.providers?.["acp-*-dev"]).toBeUndefined();
    expect(badPatternsAndKeys.document.providers?.["**"]).toBeUndefined();
    expect(badPatternsAndKeys.document.providers?.["claude-code"]).toEqual({
      reasoningLevel: "high",
    });
  });

  it("rejects prototype keys (__proto__, constructor, prototype) in providers and projects without polluting prototypes", () => {
    const raw =
      '{"providers":{"__proto__":{"permissionMode":"full"},"constructor":{"permissionMode":"auto"},"prototype":{"permissionMode":"accept-edits"},"claude-code":{"permissionMode":"full"}},"projects":{"__proto__":{"permissionMode":"full"},"constructor":{"permissionMode":"auto"},"prototype":{"permissionMode":"accept-edits"},"proj_demo":{"permissionMode":"accept-edits","providers":{"__proto__":{"permissionMode":"full"}}}}}';

    const parsed = parseAndValidateRules(raw);
    const errorByPath = new Map(parsed.errors.map((e) => [e.path, e.code]));

    expect(errorByPath.get("rules.providers.__proto__")).toBe(
      "invalid_provider_pattern",
    );
    expect(errorByPath.get("rules.providers.constructor")).toBe(
      "invalid_provider_pattern",
    );
    expect(errorByPath.get("rules.providers.prototype")).toBe(
      "invalid_provider_pattern",
    );
    expect(errorByPath.get("rules.projects.__proto__")).toBe("unknown_key");
    expect(errorByPath.get("rules.projects.constructor")).toBe("unknown_key");
    expect(errorByPath.get("rules.projects.prototype")).toBe("unknown_key");
    expect(
      errorByPath.get("rules.projects.proj_demo.providers.__proto__"),
    ).toBe("invalid_provider_pattern");

    expect(Object.getPrototypeOf(parsed.document.providers)).toBeNull();
    expect(Object.getPrototypeOf(parsed.document.projects)).toBeNull();
    expect(Object.keys(parsed.document.providers ?? {})).toEqual([
      "claude-code",
    ]);
    expect(Object.keys(parsed.document.projects ?? {})).toEqual(["proj_demo"]);
    expect(parsed.document.projects?.proj_demo?.providers).toBeUndefined();
    expect(({} as Record<string, unknown>).permissionMode).toBeUndefined();
  });

  it("enforces MAX_PROVIDER_ENV_ENTRIES (32) across Cartesian product including wildcard probes when enabled", () => {
    const globalEnv: Record<string, string> = {};
    for (let i = 1; i <= 20; i += 1) {
      globalEnv[`GLOBAL_VAR_${i}`] = "1";
    }
    const wildcardEnv: Record<string, string> = {};
    for (let i = 1; i <= 15; i += 1) {
      wildcardEnv[`ACP_VAR_${i}`] = "2";
    }
    const rules = JSON.stringify({
      env: globalEnv,
      providers: {
        "acp-*": { env: wildcardEnv },
      },
    });

    const enabledValidation = validateExecutionPolicy(
      makeSettings({ enabled: true, rules }),
    );
    expect(
      enabledValidation.errors.some((e) => e.code === "env_limit_exceeded"),
    ).toBe(true);

    const disabledValidation = validateExecutionPolicy(
      makeSettings({ enabled: false, rules }),
    );
    expect(disabledValidation.errors).toEqual([]);
    expect(MAX_PROVIDER_ENV_ENTRIES).toBe(32);
  });
});

describe("ED2: capability-aware adaptation", () => {
  it("adapts permissionMode across the full fallback matrix", () => {
    const fullProvider: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["accept-edits", "auto", "full"],
        supportsServiceTier: true,
      },
      reasoningLevels: [{ id: "low" }, { id: "high" }],
      serviceTiers: [{ id: "default" }, { id: "fast" }],
    };
    const acceptEditsOnly: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["accept-edits"],
        supportsServiceTier: false,
      },
    };
    const autoAndAcceptEdits: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["accept-edits", "auto"],
        supportsServiceTier: false,
      },
    };
    const autoAndFull: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["auto", "full"],
        supportsServiceTier: false,
      },
    };
    const fullOnly: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["full"],
        supportsServiceTier: false,
      },
    };
    const fullAndAcceptEdits: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["accept-edits", "full"],
        supportsServiceTier: false,
      },
    };
    const emptyModes: ProviderInfoLike = {
      capabilities: {
        permissionModes: [],
        supportsServiceTier: false,
      },
    };

    const fullRule = resolveExecutionRule(
      makeSettings({
        defaultPermissionMode: "full",
        defaultReasoningLevel: "high",
        defaultServiceTier: "fast",
      }),
      { providerId: "claude-code" },
    );

    expect(adaptToProviderCapabilities(fullRule, fullProvider)).toEqual({
      permissionMode: "full",
      reasoningLevel: "high",
      serviceTier: "fast",
    });
    expect(adaptToProviderCapabilities(fullRule, acceptEditsOnly)).toEqual({
      permissionMode: "accept-edits",
    });
    // full -> auto -> accept-edits
    expect(adaptToProviderCapabilities(fullRule, autoAndAcceptEdits)).toEqual({
      permissionMode: "auto",
    });
    expect(adaptToProviderCapabilities(fullRule, emptyModes)).toEqual({});

    // accept-edits -> auto -> full
    const acceptEditsRule = resolveExecutionRule(
      makeSettings({ defaultPermissionMode: "accept-edits" }),
      { providerId: "demo-limited" },
    );
    expect(adaptToProviderCapabilities(acceptEditsRule, autoAndFull)).toEqual({
      permissionMode: "auto",
    });
    expect(adaptToProviderCapabilities(acceptEditsRule, fullOnly)).toEqual({
      permissionMode: "full",
    });

    // auto -> full -> accept-edits
    const autoRule = resolveExecutionRule(
      makeSettings({ defaultPermissionMode: "auto" }),
      { providerId: "demo-limited" },
    );
    expect(adaptToProviderCapabilities(autoRule, fullAndAcceptEdits)).toEqual({
      permissionMode: "full",
    });
    expect(adaptToProviderCapabilities(autoRule, acceptEditsOnly)).toEqual({
      permissionMode: "accept-edits",
    });
  });

  it("filters reasoningLevel by top-level ProviderInfo.reasoningLevels and serviceTier by supportsServiceTier + serviceTiers", () => {
    const rule = resolveExecutionRule(
      makeSettings({
        defaultReasoningLevel: "max",
        defaultServiceTier: "fast",
        rules: JSON.stringify({
          providers: {
            "demo-limited": { model: "demo-model-1" },
          },
        }),
      }),
      { providerId: "demo-limited" },
    );

    const unsupportedReasoningAndTier: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["full"],
        supportsServiceTier: true,
      },
      reasoningLevels: [{ id: "low" }, { id: "medium" }],
      serviceTiers: [{ id: "default" }],
    };

    expect(
      adaptToProviderCapabilities(rule, unsupportedReasoningAndTier),
    ).toEqual({
      model: "demo-model-1",
    });

    const supportsTierWithoutExplicitList: ProviderInfoLike = {
      capabilities: {
        permissionModes: ["full"],
        supportsServiceTier: true,
      },
      reasoningLevels: [{ id: "max" }],
    };
    expect(
      adaptToProviderCapabilities(rule, supportsTierWithoutExplicitList),
    ).toEqual({
      reasoningLevel: "max",
      serviceTier: "fast",
      model: "demo-model-1",
    });
  });
});

describe("ED3: env security validation and denylist", () => {
  const forbiddenNames = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_FRAMEWORK_PATH",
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
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "PWD",
    "OLDPWD",
    "BB_SERVER_URL",
    "BB_TOKEN",
    "BB_DATA_DIR",
    // case-insensitive checks
    "path",
    "ld_preload",
    "bb_token",
  ];

  it("blocks every denylisted env name including case-insensitive variants and null deletions", () => {
    const envWithStrings: Record<string, string | null> = {};
    const envWithNulls: Record<string, string | null> = {};
    for (const name of forbiddenNames) {
      envWithStrings[name] = "blocked";
      envWithNulls[name] = null;
    }

    const resStrings = validateEnvMap(envWithStrings, "rules.env");
    expect(resStrings.valid).toEqual({});
    expect(resStrings.errors).toHaveLength(forbiddenNames.length);
    for (const err of resStrings.errors) {
      expect(err.code).toBe("forbidden_env_name");
    }

    const resNulls = validateEnvMap(envWithNulls, "rules.env");
    expect(resNulls.valid).toEqual({});
    expect(resNulls.errors).toHaveLength(forbiddenNames.length);
  });

  it("blocks invalid names, NUL bytes, and values exceeding 4096 UTF-8 bytes while allowing valid entries", () => {
    const overMaxName = "A".repeat(129);
    const exactMaxName = "A".repeat(128);
    const exact4096Ascii = "a".repeat(MAX_ENV_VALUE_BYTES);
    const over4096Multibyte = "я".repeat(2049); // 2049 chars, 4098 UTF-8 bytes

    const result = validateEnvMap(
      {
        "1ABC": "1",
        "bad-name": "1",
        lower_case: "1",
        "": "1",
        [overMaxName]: "1",
        HAS_NUL: "abc\0def",
        OVER_BYTES: over4096Multibyte,
        FOO_BAR: "hello",
        [exactMaxName]: exact4096Ascii,
        REMOVE_ME: null,
      },
      "rules.env",
    );

    expect(result.valid).toEqual({
      FOO_BAR: "hello",
      [exactMaxName]: exact4096Ascii,
      REMOVE_ME: null,
    });

    const errorCodesByPath = new Map(
      result.errors.map((e) => [e.path, e.code]),
    );
    expect(errorCodesByPath.get("rules.env.1ABC")).toBe("invalid_env_name");
    expect(errorCodesByPath.get("rules.env.bad-name")).toBe("invalid_env_name");
    expect(errorCodesByPath.get("rules.env.lower_case")).toBe("invalid_env_name");
    expect(errorCodesByPath.get("rules.env.")).toBe("invalid_env_name");
    expect(errorCodesByPath.get(`rules.env.${overMaxName}`)).toBe(
      "invalid_env_name",
    );
    expect(errorCodesByPath.get("rules.env.HAS_NUL")).toBe("invalid_env_value");
    expect(errorCodesByPath.get("rules.env.OVER_BYTES")).toBe(
      "invalid_env_value",
    );
  });
});

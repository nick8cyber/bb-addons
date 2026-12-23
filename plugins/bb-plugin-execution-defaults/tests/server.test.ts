import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeMessageDispatchHookContext,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "../server.js";

type ProviderInfo = Awaited<
  ReturnType<BbPluginApi["sdk"]["providers"]["list"]>
>[number];

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeProviderInfo(
  id: string,
  displayName: string,
  permissionModes: readonly ("accept-edits" | "auto" | "full")[],
  reasoningLevels?: readonly { id: string; label: string }[],
  supportsServiceTier = false,
): ProviderInfo {
  return {
    id,
    pluginId: `provider-${id}`,
    displayName,
    family: id,
    icon: "Terminal",
    logoUrl: null,
    available: true,
    capabilities: {
      modelCatalogScope: "host",
      supportsServiceTier,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: [...permissionModes],
      reasoningLevels: (reasoningLevels ?? []).map((r) => r.id),
    },
    maintenance: {
      health: false,
      usage: false,
      installation: false,
    },
    composerActions: [],
    extensionKinds: [],
    strings: {
      signInHint: "",
      expiredHint: "",
      installUrl: "https://example.com",
    },
    reasoningLevels: reasoningLevels ? [...reasoningLevels] : undefined,
    serviceTiers: supportsServiceTier
      ? [
          { id: "default", label: "Default" },
          { id: "fast", label: "Fast" },
        ]
      : undefined,
  } as unknown as ProviderInfo;
}

describe("ED5 & ED3 & ED6: server dynamic contributeEnv, RPC, CLI, and public SDK scan", () => {
  const activeHosts: FakePluginHost[] = [];

  afterEach(async () => {
    while (activeHosts.length > 0) {
      const host = activeHosts.pop()!;
      await host.harness.lifecycle.dispose();
    }
  });

  async function bootPlugin(
    options: Parameters<typeof createFakePluginHost>[0] = {},
  ): Promise<FakePluginHost> {
    const host = createFakePluginHost({
      pluginId: "execution-defaults",
      ...options,
    });
    activeHosts.push(host);
    await plugin(host.bb);
    return host;
  }

  it("ED5: dynamically registers contributeEnv on first message.dispatch for an unknown future provider and resolves env with reason", async () => {
    const claudeInfo = makeProviderInfo(
      "claude-code",
      "Claude Code",
      ["accept-edits", "auto", "full"],
      [{ id: "high", label: "High" }],
      true,
    );

    const host = await bootPlugin({
      settings: {
        enabled: true,
        defaultPermissionMode: "full",
        rules: JSON.stringify({
          providers: {
            "acp-*": {
              env: { DEMO_FLAG: "1" },
            },
          },
        }),
      },
      sdk: {
        providers: {
          catalog: async () => [
            {
              id: "claude-code",
              displayName: "Claude Code",
              available: true,
              enabled: true,
              info: claudeInfo,
            },
          ],
          list: async () => [claudeInfo],
        },
      },
    });

    // Initial SDK sync runs asynchronously; wait for provider-sync to finish
    await host.harness.behavior.runService("provider-sync").done;

    // Startup registered known catalog provider, NOT yet "acp-future-agent"
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "claude-code",
      ),
    ).toBe(true);
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "acp-future-agent",
      ),
    ).toBe(false);

    // Trigger message.dispatch for the unknown future provider
    const dispatchHook =
      host.harness.inspection.registrations.hooks["message.dispatch"];
    expect(dispatchHook).toBeTruthy();

    const dispatchCtx = makeMessageDispatchHookContext({
      thread: makeThreadResponse({
        id: "thr_demo1",
        projectId: "proj_demo",
        providerId: "acp-future-agent",
      }),
      requestedExecution: {
        providerId: "acp-future-agent",
        model: null,
        reasoningLevel: null,
        serviceTier: null,
        permissionMode: "auto",
      },
    });

    const decision = await dispatchHook!(dispatchCtx);
    expect(decision).toEqual({ action: "proceed" });
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "acp-future-agent",
      ),
    ).toBe(true);

    // Resolve env immediately on first turn
    const entries = await host.harness.behavior.resolveProviderEnv(
      "acp-future-agent",
      {
        threadId: "thr_demo1",
        projectId: "proj_demo",
        hostId: "host_demo",
      },
    );
    expect(entries).toEqual([
      {
        name: "DEMO_FLAG",
        value: "1",
        reason: "execution-defaults (provider-wildcard:acp-*)",
      },
    ]);

    // Repeat message.dispatch is idempotent (no already-registered throw)
    const repeatDecision = await dispatchHook!(dispatchCtx);
    expect(repeatDecision).toEqual({ action: "proceed" });

    // Dispatch with distinct requestedExecution.providerId registers both providers
    const crossProviderCtx = makeMessageDispatchHookContext({
      thread: makeThreadResponse({
        id: "thr_demo1",
        projectId: "proj_demo",
        providerId: "acp-future-agent",
      }),
      requestedExecution: {
        providerId: "acp-web-demo",
        model: null,
        reasoningLevel: null,
        serviceTier: null,
        permissionMode: "auto",
      },
    });
    expect(await dispatchHook!(crossProviderCtx)).toEqual({ action: "proceed" });
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "acp-web-demo",
      ),
    ).toBe(true);

    // Emergency cap at 32 entries with warning when >32 vars were written directly to settings
    const overflowEnv: Record<string, string> = {};
    for (let i = 1; i <= 35; i += 1) {
      overflowEnv[`CAP_VAR_${String(i).padStart(2, "0")}`] = String(i);
    }
    await host.harness.behavior.setSettings({
      rules: JSON.stringify({
        providers: {
          "acp-*": { env: overflowEnv },
        },
      }),
    });
    const cappedEntries = await host.harness.behavior.resolveProviderEnv(
      "acp-future-agent",
      {
        threadId: "thr_demo1",
        projectId: "proj_demo",
        hostId: "host_demo",
      },
    );
    expect(cappedEntries).toHaveLength(32);
    expect(
      host.harness.inspection.logEntries.some(
        (entry) =>
          entry.level === "warn" && entry.message.includes("truncating to 32"),
      ),
    ).toBe(true);

    // Restore original rules for empty / disabled checks
    await host.harness.behavior.setSettings({
      rules: JSON.stringify({
        providers: {
          "acp-*": { env: { DEMO_FLAG: "1" } },
        },
      }),
    });

    // Provider with empty effective env returns []
    const emptyEntries = await host.harness.behavior.resolveProviderEnv(
      "claude-code",
      {
        threadId: "thr_demo1",
        projectId: "proj_demo",
        hostId: "host_demo",
      },
    );
    expect(emptyEntries).toEqual([]);

    // Disabling plugin makes resolver return []
    await host.harness.behavior.setSettings({ enabled: false });
    const disabledEntries = await host.harness.behavior.resolveProviderEnv(
      "acp-future-agent",
      {
        threadId: "thr_demo1",
        projectId: "proj_demo",
        hostId: "host_demo",
      },
    );
    expect(disabledEntries).toEqual([]);
  });

  it("ED5 & ED3: RPC getEffectivePreview, updateRules (rejecting invalid/forbidden rules), and syncProviders", async () => {
    const limitedInfo = makeProviderInfo("demo-limited", "Demo Limited", [
      "accept-edits",
    ]);
    let includeNewCatalogProvider = false;

    const host = await bootPlugin({
      settings: {
        enabled: true,
        defaultPermissionMode: "full",
        rules: JSON.stringify({
          env: { APP_TIER: "staging" },
        }),
      },
      sdk: {
        providers: {
          list: async () => [],
          catalog: async () => [
            {
              id: "demo-limited",
              displayName: "Demo Limited",
              available: true,
              enabled: true,
              info: limitedInfo,
            },
            ...(includeNewCatalogProvider
              ? [
                  {
                    id: "codex",
                    displayName: "Codex",
                    available: true,
                    enabled: true,
                    info: makeProviderInfo("codex", "Codex", [
                      "accept-edits",
                      "auto",
                      "full",
                    ]),
                  },
                ]
              : []),
          ],
        },
      },
    });

    // getEffectivePreview resolves ProviderInfo from catalog entry.info when list() is empty
    const previewKnown = (await host.harness.behavior.callRpc(
      "getEffectivePreview",
      { providerId: "demo-limited", projectId: "proj_demo" },
    )) as {
      providerKnown: boolean;
      adapted: { permissionMode?: string };
      resolved: { env: Record<string, string> };
    };
    expect(previewKnown.providerKnown).toBe(true);
    expect(previewKnown.adapted.permissionMode).toBe("accept-edits");
    expect(previewKnown.resolved.env).toEqual({ APP_TIER: "staging" });

    // Unknown future provider returns providerKnown: false, adapted: {}
    const previewUnknown = (await host.harness.behavior.callRpc(
      "getEffectivePreview",
      { providerId: "acp-future-agent" },
    )) as {
      providerKnown: boolean;
      adapted: Record<string, unknown>;
    };
    expect(previewUnknown.providerKnown).toBe(false);
    expect(previewUnknown.adapted).toEqual({});

    // updateRules rejects forbidden env without mutating stored rules
    const rejected = (await host.harness.behavior.callRpc("updateRules", {
      rules: JSON.stringify({
        env: { LD_PRELOAD: "/tmp/bad.so" },
      }),
    })) as { ok: boolean; errors: Array<{ code: string }> };
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.some((e) => e.code === "forbidden_env_name")).toBe(
      true,
    );

    // updateRules accepts valid rules, persists formatted JSON, and registers explicit providers
    const accepted = (await host.harness.behavior.callRpc("updateRules", {
      rules: JSON.stringify({
        providers: {
          "claude-code": {
            permissionMode: "full",
            env: { FOO_BAR: "hello" },
          },
        },
      }),
    })) as {
      ok: boolean;
      errors: unknown[];
      registeredProviders: string[];
    };
    expect(accepted.ok).toBe(true);
    expect(accepted.errors).toEqual([]);
    expect(accepted.registeredProviders).toContain("claude-code");

    // syncProviders picks up newly added providers from SDK
    includeNewCatalogProvider = true;
    const synced = (await host.harness.behavior.callRpc("syncProviders", {})) as {
      registeredProviders: string[];
      newlyRegistered: string[];
      total: number;
    };
    expect(synced.newlyRegistered).toContain("codex");
    expect(synced.registeredProviders).toContain("codex");
    expect(synced.total).toBe(synced.registeredProviders.length);

    // provider-sync background service runs cleanly
    const svc = host.harness.behavior.runService("provider-sync");
    await svc.done;
  });

  it("ED5 & ED3: CLI show, resolve, and validate return expected JSON/text output and exit codes", async () => {
    const claudeInfo = makeProviderInfo(
      "claude-code",
      "Claude Code",
      ["accept-edits", "auto", "full"],
      [{ id: "high", label: "High" }],
      true,
    );

    const host = await bootPlugin({
      settings: {
        enabled: true,
        defaultPermissionMode: "full",
        defaultReasoningLevel: "high",
        rules: JSON.stringify({
          env: { DEMO_FLAG: "1" },
          providers: {
            "acp-*": {
              env: { FOO_BAR: "hello" },
            },
          },
        }),
      },
      sdk: {
        providers: {
          list: async () => [claudeInfo],
          catalog: async () => [],
        },
      },
    });

    // Wait for provider-sync so SDK-discovered claude-code is registered
    await host.harness.behavior.runService("provider-sync").done;

    // show --json
    const showRes = await host.harness.behavior.runCli(["show", "--json"]);
    expect(showRes.exitCode).toBe(0);
    const showJson = JSON.parse(showRes.stdout);
    expect(showJson.settings.defaultPermissionMode).toBe("full");
    expect(showJson.errors).toEqual([]);
    expect(showJson.registeredProviders).toContain("claude-code");

    // resolve --provider claude-code --project proj_demo --json
    const resolveKnown = await host.harness.behavior.runCli([
      "resolve",
      "--provider",
      "claude-code",
      "--project",
      "proj_demo",
      "--json",
    ]);
    expect(resolveKnown.exitCode).toBe(0);
    const resolveJson = JSON.parse(resolveKnown.stdout);
    expect(resolveJson.providerKnown).toBe(true);
    expect(resolveJson.permissionMode).toBe("full");
    expect(resolveJson.adapted.permissionMode).toBe("full");
    expect(resolveJson.env).toEqual({ DEMO_FLAG: "1" });
    expect(resolveJson.sources.env.DEMO_FLAG).toBe("global.env");

    // resolve without --provider exits with 1
    const resolveMissing = await host.harness.behavior.runCli(["resolve"]);
    expect(resolveMissing.exitCode).toBe(1);

    // validate --json exits 0 on valid policy
    const validateOk = await host.harness.behavior.runCli([
      "validate",
      "--json",
    ]);
    expect(validateOk.exitCode).toBe(0);
    expect(JSON.parse(validateOk.stdout)).toEqual({ valid: true, errors: [] });

    // validate --json exits 1 on forbidden env
    await host.harness.behavior.setSettings({
      rules: JSON.stringify({ env: { BB_TOKEN: "secret" } }),
    });
    const validateBad = await host.harness.behavior.runCli([
      "validate",
      "--json",
    ]);
    expect(validateBad.exitCode).toBe(1);
    const badJson = JSON.parse(validateBad.stdout);
    expect(badJson.valid).toBe(false);
    expect(
      badJson.errors.some(
        (e: { code: string }) => e.code === "forbidden_env_name",
      ),
    ).toBe(true);
  });

  it("does not block plugin startup on pending SDK provider discovery", async () => {
    let resolveCatalog!: (
      value: Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["catalog"]>>,
    ) => void;
    let resolveList!: (
      value: Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["list"]>>,
    ) => void;
    const catalogPromise = new Promise<
      Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["catalog"]>>
    >((resolve) => {
      resolveCatalog = resolve;
    });
    const listPromise = new Promise<
      Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["list"]>>
    >((resolve) => {
      resolveList = resolve;
    });

    const host = await bootPlugin({
      settings: {
        enabled: true,
        rules: JSON.stringify({
          providers: {
            "static-rule-provider": { env: { DEMO_FLAG: "1" } },
          },
        }),
      },
      sdk: {
        providers: {
          catalog: () => catalogPromise,
          list: () => listPromise,
        },
      },
    });

    // Rule-declared provider is registered synchronously without waiting for SDK
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "static-rule-provider",
      ),
    ).toBe(true);
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "late-sdk-provider",
      ),
    ).toBe(false);

    const lateInfo = makeProviderInfo("late-sdk-provider", "Late SDK", [
      "full",
    ]);
    resolveCatalog([
      {
        id: "late-sdk-provider",
        displayName: "Late SDK",
        available: true,
        enabled: true,
        logoUrl: null,
        pluginEnabled: true,
        pluginId: "provider-late-sdk-provider",
        pluginName: "Late SDK",
        info: lateInfo,
      },
    ]);
    resolveList([lateInfo]);

    await host.harness.behavior.runService("provider-sync").done;
    expect(
      host.harness.inspection.registrations.providerEnvResolvers.has(
        "late-sdk-provider",
      ),
    ).toBe(true);
  });

  it("ED6: passes experimental_scanPublicSdkOnly with zero violations and zero private @bb/* dependencies", async () => {
    const scan = await experimental_scanPublicSdkOnly(packageRoot, {
      allow: [
        /^react(?:\/jsx-runtime)?$/,
        /^@testing-library\/react$/,
        /^vitest\/config$/,
      ],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });
});

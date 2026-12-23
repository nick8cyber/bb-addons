import type {
  BbPluginApi,
  ExperimentalPluginProviderEnvContext,
  ExperimentalPluginProviderEnvEntry,
} from "@get-bb/plugin-sdk";
import { createExecutionDefaultsCli } from "./src/cli.js";
import {
  MAX_PROVIDER_ENV_ENTRIES,
  adaptToProviderCapabilities,
  extractExplicitProviderIds,
  normalizeSettings,
  parseAndValidateRules,
  resolveExecutionRule,
  validateEnvMap,
  validateExecutionPolicy,
  type ExecutionDefaultsSettings,
  type ProviderInfoLike,
  type RulesDocument,
} from "./src/policy.js";
import { rpcContract } from "./src/rpc.js";

export { rpcContract };

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export default async function executionDefaultsPlugin(
  bb: BbPluginApi,
): Promise<void> {
  const settingsHandle = bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Enabled",
      description:
        "Master switch. When off, composer defaults, localStorage sync, and env injection are disabled.",
      default: true,
    },
    defaultPermissionMode: {
      type: "select",
      label: "Default permission mode",
      description:
        "Global default permission mode across providers. Inherit leaves BB's native default untouched.",
      options: ["inherit", "full", "auto", "accept-edits"],
      experimental_optionLabels: {
        inherit: "Inherit BB default",
        full: "Full access",
        auto: "Auto",
        "accept-edits": "Accept edits",
      },
      default: "inherit",
    },
    defaultReasoningLevel: {
      type: "string",
      label: "Default reasoning level",
      description:
        "Optional global default reasoning level (e.g. high, medium, max). Empty leaves provider default untouched.",
      default: "",
    },
    defaultServiceTier: {
      type: "select",
      label: "Default service tier",
      description:
        "Global default service tier for providers that support service tiers.",
      options: ["inherit", "default", "fast"],
      experimental_optionLabels: {
        inherit: "Inherit BB default",
        default: "Default",
        fast: "Fast",
      },
      default: "inherit",
    },
    upgradeExistingAuto: {
      type: "select",
      label: "Existing thread policy",
      description:
        "Controls whether open existing threads are synced once with the resolved execution defaults.",
      options: ["off", "from-auto", "always"],
      experimental_optionLabels: {
        off: "Off (new threads only)",
        "from-auto": "Upgrade threads currently in Auto",
        always: "Sync once when opening thread",
      },
      default: "off",
    },
    rules: {
      type: "string",
      label: "Advanced rules (JSON)",
      description:
        "JSON document with global env, per-provider / wildcard (acp-*) overrides, and per-project rules.",
      experimental_multiline: true,
      default: "{}",
    },
  });

  const registeredProviders = new Set<string>();

  async function readSettings(): Promise<ExecutionDefaultsSettings> {
    const raw = await settingsHandle.get();
    return normalizeSettings(raw);
  }

  function listRegisteredProviders(): string[] {
    return [...registeredProviders].sort(compareAscii);
  }

  async function resolveProviderEnvEntries(
    providerId: string,
    context: ExperimentalPluginProviderEnvContext,
  ): Promise<ExperimentalPluginProviderEnvEntry[]> {
    const settings = await readSettings();
    if (!settings.enabled) {
      return [];
    }

    const effective = resolveExecutionRule(settings, {
      providerId,
      projectId: context.projectId,
    });
    const validated = validateEnvMap(effective.env, "resolved.env");
    const names = Object.keys(validated.valid)
      .filter((name) => typeof validated.valid[name] === "string")
      .sort(compareAscii);

    if (names.length === 0) {
      return [];
    }

    let selectedNames = names;
    if (names.length > MAX_PROVIDER_ENV_ENTRIES) {
      bb.log.warn(
        `execution-defaults: effective env for provider "${providerId}" has ${names.length} entries; truncating to ${MAX_PROVIDER_ENV_ENTRIES}`,
      );
      selectedNames = names.slice(0, MAX_PROVIDER_ENV_ENTRIES);
    }

    return selectedNames.map((name) => {
      const source = effective.sources.env[name] ?? "global.env";
      return {
        name,
        value: validated.valid[name] as string,
        reason: `execution-defaults (${source})`,
      };
    });
  }

  function ensureProviderRegistered(providerId: string): boolean {
    if (typeof providerId !== "string") {
      return false;
    }
    const trimmed = providerId.trim();
    if (trimmed.length === 0 || trimmed.includes("*")) {
      return false;
    }
    if (registeredProviders.has(trimmed)) {
      return false;
    }

    try {
      bb.providers.experimental_contributeEnv(trimmed, (context) =>
        resolveProviderEnvEntries(trimmed, context),
      );
      registeredProviders.add(trimmed);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/already/i.test(message)) {
        registeredProviders.add(trimmed);
        return false;
      }
      bb.log.warn(
        `execution-defaults: failed to register contributeEnv for "${trimmed}": ${message}`,
      );
      return false;
    }
  }

  function syncKnownProvidersFromRules(parsedRules: RulesDocument): string[] {
    const newlyRegistered: string[] = [];
    for (const providerId of extractExplicitProviderIds(parsedRules)) {
      if (ensureProviderRegistered(providerId)) {
        newlyRegistered.push(providerId);
      }
    }
    return newlyRegistered.sort(compareAscii);
  }

  async function syncProvidersFromSdk(): Promise<string[]> {
    const discovered = new Set<string>();

    try {
      const catalogEntries = await bb.sdk.providers.catalog();
      if (Array.isArray(catalogEntries)) {
        for (const entry of catalogEntries) {
          if (typeof entry?.id === "string" && entry.id.trim().length > 0) {
            discovered.add(entry.id.trim());
          }
          if (
            typeof entry?.info?.id === "string" &&
            entry.info.id.trim().length > 0
          ) {
            discovered.add(entry.info.id.trim());
          }
        }
      }
    } catch {
      // bb.sdk may be unavailable during early boot or unstubbed in isolated test harnesses
    }

    try {
      const listed = await bb.sdk.providers.list();
      if (Array.isArray(listed)) {
        for (const provider of listed) {
          if (typeof provider?.id === "string" && provider.id.trim().length > 0) {
            discovered.add(provider.id.trim());
          }
        }
      }
    } catch {
      // Safe fallback when providers.list is unavailable
    }

    const newlyRegistered: string[] = [];
    for (const providerId of [...discovered].sort(compareAscii)) {
      if (ensureProviderRegistered(providerId)) {
        newlyRegistered.push(providerId);
      }
    }
    return newlyRegistered;
  }

  async function findProviderInfo(
    providerId: string,
  ): Promise<ProviderInfoLike | null> {
    try {
      const listed = await bb.sdk.providers.list();
      if (Array.isArray(listed)) {
        const match = listed.find((provider) => provider.id === providerId);
        if (match) {
          return match;
        }
      }
    } catch {
      // Ignore and try catalog fallback
    }

    try {
      const catalogEntries = await bb.sdk.providers.catalog();
      if (Array.isArray(catalogEntries)) {
        const entry = catalogEntries.find(
          (item) => item.id === providerId && item.info !== null,
        );
        if (entry?.info) {
          return entry.info;
        }
      }
    } catch {
      // Safe fallback when bb.sdk is unavailable
    }

    return null;
  }

  // Initial startup registration from rules; SDK discovery runs asynchronously
  // so plugin load never blocks cold boot on HTTP/SDK provider calls.
  const initialSettings = await readSettings();
  syncKnownProvidersFromRules(parseAndValidateRules(initialSettings.rules).document);
  void syncProvidersFromSdk();

  settingsHandle.onChange((next) => {
    const normalized = normalizeSettings(next);
    syncKnownProvidersFromRules(parseAndValidateRules(normalized.rules).document);
    void syncProvidersFromSdk();
  });

  bb.background.service("provider-sync", {
    async start(signal) {
      if (signal.aborted) {
        return;
      }
      const settings = await readSettings();
      if (signal.aborted) {
        return;
      }
      syncKnownProvidersFromRules(parseAndValidateRules(settings.rules).document);
      await syncProvidersFromSdk();
    },
  });

  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    try {
      ensureProviderRegistered(ctx.thread.providerId);
      if (
        ctx.requestedExecution.providerId &&
        ctx.requestedExecution.providerId !== ctx.thread.providerId
      ) {
        ensureProviderRegistered(ctx.requestedExecution.providerId);
      }
    } catch (err) {
      bb.log.warn(
        `execution-defaults: failed to register provider env hook: ${String(err)}`,
      );
    }
    return { action: "proceed" };
  });

  bb.rpc.register(rpcContract, {
    async getEffectivePreview({ providerId, projectId }) {
      const normalizedProjectId =
        typeof projectId === "string" && projectId.trim().length > 0
          ? projectId.trim()
          : null;
      const settings = await readSettings();
      const registered = listRegisteredProviders();
      const { document: parsedRules, errors } = validateExecutionPolicy(
        settings,
        registered,
      );
      const effective = resolveExecutionRule(
        settings,
        { providerId, projectId: normalizedProjectId },
        parsedRules,
      );
      const providerInfo = await findProviderInfo(providerId);
      const providerKnown = providerInfo !== null;
      const adapted = providerInfo
        ? adaptToProviderCapabilities(effective, providerInfo)
        : {};

      return {
        enabled: effective.enabled,
        providerId,
        projectId: normalizedProjectId,
        providerKnown,
        resolved: effective,
        adapted,
        sources: effective.sources,
        validationErrors: errors,
        registeredProviders: registered,
      };
    },

    async updateRules({ rules }) {
      const currentSettings = await readSettings();
      const candidateSettings: ExecutionDefaultsSettings = {
        ...currentSettings,
        rules,
      };
      const registered = listRegisteredProviders();
      const { document: parsedRules, errors } = validateExecutionPolicy(
        candidateSettings,
        registered,
      );

      if (errors.length > 0) {
        return {
          ok: false,
          rules: currentSettings.rules,
          errors,
          registeredProviders: registered,
        };
      }

      const formattedJson = JSON.stringify(parsedRules, null, 2);
      await settingsHandle.experimental_set({ rules: formattedJson });
      syncKnownProvidersFromRules(parsedRules);
      bb.rpc.experimental_invalidateAll();

      return {
        ok: true,
        rules: formattedJson,
        errors: [],
        registeredProviders: listRegisteredProviders(),
      };
    },

    async syncProviders() {
      const settings = await readSettings();
      const parsedRules = parseAndValidateRules(settings.rules).document;
      const fromRules = syncKnownProvidersFromRules(parsedRules);
      const fromSdk = await syncProvidersFromSdk();
      const newlyRegistered = [...new Set([...fromRules, ...fromSdk])].sort(
        compareAscii,
      );
      const all = listRegisteredProviders();
      return {
        registeredProviders: all,
        newlyRegistered,
        total: all.length,
      };
    },
  });

  bb.cli.register(
    createExecutionDefaultsCli({
      getSettings: readSettings,
      getRegisteredProviders: listRegisteredProviders,
      findProviderInfo,
    }),
  );
}

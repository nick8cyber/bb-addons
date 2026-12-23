import {
  cliCommand,
  defineCli,
  type PluginCliRegistration,
} from "@get-bb/plugin-sdk";
import {
  adaptToProviderCapabilities,
  resolveExecutionRule,
  validateExecutionPolicy,
  type AdaptedExecutionSelection,
  type ExecutionDefaultsSettings,
  type ProviderInfoLike,
} from "./policy.js";

export interface ExecutionDefaultsCliDeps {
  getSettings: () => Promise<ExecutionDefaultsSettings>;
  getRegisteredProviders: () => string[];
  findProviderInfo: (providerId: string) => Promise<ProviderInfoLike | null>;
}

export function createExecutionDefaultsCli(
  deps: ExecutionDefaultsCliDeps,
): PluginCliRegistration {
  return defineCli({
    name: "execution-defaults",
    summary:
      "Inspect, resolve, and validate server-stored execution defaults and provider env rules",
    commands: {
      show: cliCommand({
        summary: "Show active settings, parsed rules, validation errors, and covered providers",
        options: {
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input) {
          const settings = await deps.getSettings();
          const registeredProviders = deps.getRegisteredProviders();
          const { document: parsedRules, errors } = validateExecutionPolicy(
            settings,
            registeredProviders,
          );

          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                {
                  settings: {
                    enabled: settings.enabled,
                    defaultPermissionMode: settings.defaultPermissionMode,
                    defaultReasoningLevel: settings.defaultReasoningLevel,
                    defaultServiceTier: settings.defaultServiceTier,
                    upgradeExistingAuto: settings.upgradeExistingAuto,
                  },
                  rules: parsedRules,
                  errors,
                  registeredProviders,
                },
                null,
                2,
              ),
            };
          }

          const lines: string[] = [
            `enabled: ${settings.enabled}`,
            `defaultPermissionMode: ${settings.defaultPermissionMode}`,
            `defaultReasoningLevel: ${settings.defaultReasoningLevel || "(unset)"}`,
            `defaultServiceTier: ${settings.defaultServiceTier}`,
            `upgradeExistingAuto: ${settings.upgradeExistingAuto}`,
            `registeredProviders (${registeredProviders.length}): ${
              registeredProviders.length > 0
                ? registeredProviders.join(", ")
                : "(none)"
            }`,
            `rules: ${JSON.stringify(parsedRules)}`,
          ];

          if (errors.length > 0) {
            lines.push(`validationErrors (${errors.length}):`);
            for (const error of errors) {
              lines.push(`  - [${error.code}] ${error.path}: ${error.message}`);
            }
          } else {
            lines.push("validationErrors: none");
          }

          return {
            exitCode: 0,
            stdout: lines.join("\n"),
          };
        },
      }),

      resolve: cliCommand({
        summary:
          "Resolve effective execution defaults and env for a provider (and optional project)",
        options: {
          provider: {
            type: "string",
            description: "Target provider id (required, e.g. claude-code or acp-future-agent)",
          },
          project: {
            type: "string",
            description: "Optional project id (e.g. proj_demo)",
          },
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input) {
          const providerId =
            typeof input.options.provider === "string"
              ? input.options.provider.trim()
              : "";
          if (providerId.length === 0) {
            const errorMessage = "Missing required non-empty --provider <id> option.";
            if (input.options.json) {
              return {
                exitCode: 1,
                stdout: JSON.stringify(
                  {
                    ok: false,
                    error: {
                      code: "missing_provider",
                      message: errorMessage,
                    },
                  },
                  null,
                  2,
                ),
                stderr: errorMessage,
              };
            }
            return {
              exitCode: 1,
              stderr: errorMessage,
            };
          }

          const projectId =
            typeof input.options.project === "string" &&
            input.options.project.trim().length > 0
              ? input.options.project.trim()
              : null;

          const settings = await deps.getSettings();
          const registeredProviders = deps.getRegisteredProviders();
          const { document: parsedRules, errors } = validateExecutionPolicy(
            settings,
            registeredProviders,
          );
          const effective = resolveExecutionRule(
            settings,
            { providerId, projectId },
            parsedRules,
          );
          const providerInfo = await deps.findProviderInfo(providerId);
          const providerKnown = providerInfo !== null;
          const adapted: AdaptedExecutionSelection = providerInfo
            ? adaptToProviderCapabilities(effective, providerInfo)
            : {};

          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                {
                  enabled: effective.enabled,
                  providerId,
                  projectId,
                  providerKnown,
                  permissionMode: effective.permissionMode ?? null,
                  model: effective.model ?? null,
                  reasoningLevel: effective.reasoningLevel ?? null,
                  serviceTier: effective.serviceTier ?? null,
                  env: effective.env,
                  sources: effective.sources,
                  adapted,
                  validationErrors: errors,
                },
                null,
                2,
              ),
            };
          }

          const lines: string[] = [
            `provider: ${providerId} (${providerKnown ? "known" : "unknown/future"})`,
            `project: ${projectId ?? "(none)"}`,
            `enabled: ${effective.enabled}`,
            `permissionMode: ${effective.permissionMode ?? "(unset)"}${
              effective.sources.permissionMode
                ? ` [${effective.sources.permissionMode}]`
                : ""
            }`,
            `model: ${effective.model ?? "(unset)"}${
              effective.sources.model ? ` [${effective.sources.model}]` : ""
            }`,
            `reasoningLevel: ${effective.reasoningLevel ?? "(unset)"}${
              effective.sources.reasoningLevel
                ? ` [${effective.sources.reasoningLevel}]`
                : ""
            }`,
            `serviceTier: ${effective.serviceTier ?? "(unset)"}${
              effective.sources.serviceTier
                ? ` [${effective.sources.serviceTier}]`
                : ""
            }`,
            `adapted: ${JSON.stringify(adapted)}`,
          ];

          const envNames = Object.keys(effective.env);
          if (envNames.length === 0) {
            lines.push("env: (none)");
          } else {
            lines.push(`env (${envNames.length}):`);
            for (const name of envNames) {
              const source = effective.sources.env[name] ?? "unknown";
              lines.push(`  ${name}=${effective.env[name]} [${source}]`);
            }
          }

          if (errors.length > 0) {
            lines.push(`validationErrors (${errors.length}):`);
            for (const error of errors) {
              lines.push(`  - [${error.code}] ${error.path}: ${error.message}`);
            }
          }

          return {
            exitCode: 0,
            stdout: lines.join("\n"),
          };
        },
      }),

      validate: cliCommand({
        summary: "Validate execution defaults rules JSON, env security policy, and entry limits",
        options: {
          json: {
            type: "boolean",
            description: "Emit machine-readable JSON",
          },
        },
        async run(input) {
          const settings = await deps.getSettings();
          const registeredProviders = deps.getRegisteredProviders();
          const { errors } = validateExecutionPolicy(
            settings,
            registeredProviders,
          );
          const valid = errors.length === 0;

          if (input.options.json) {
            return {
              exitCode: valid ? 0 : 1,
              stdout: JSON.stringify({ valid, errors }, null, 2),
            };
          }

          if (valid) {
            return {
              exitCode: 0,
              stdout: "Execution defaults policy is valid.",
            };
          }

          const lines = [
            `Execution defaults policy has ${errors.length} error(s):`,
            ...errors.map(
              (error) => `  - [${error.code}] ${error.path}: ${error.message}`,
            ),
          ];
          return {
            exitCode: 1,
            stderr: lines.join("\n"),
          };
        },
      }),
    },
  });
}

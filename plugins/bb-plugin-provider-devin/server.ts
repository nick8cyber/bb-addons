/**
 * Провайдер Devin (SWE-2.1 для субагентов, PLUG-438; трекинг подписки и лимитов, PLUG-496) для bb — объявление.
 * Исполнение — ACP-мост в host.ts.
 *
 * Чем отличается от custom agent во встроенном provider-acp: мост знает
 * диалект "devin" (src/devin-dialect.js) — субагенты Devin (`run_subagent`)
 * приходят в bb элементами `delegation`, как у Cursor и Claude: видны внутри
 * треда со статусом, отдельных тредов не плодят.
 *
 * id остаётся "acp-devin": на нём существующие треды и пресеты раздачи
 * (swe2-wt, swe2-review). Поэтому из настройки provider-acp customAgents
 * запись "devin" должна быть убрана — два провайдера с одним id bb не примет.
 *
 * Поля повторяют acpProviderDeclaration() встроенного provider-acp (bb 0.48.1).
 */
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { resolveDevinBin } from "./src/resolve-devin-bin.mjs";

const DEVIN_PLUGIN_ID = "provider-devin";
const DEVIN_PROVIDER_ID = "acp-devin";
const USAGE_LIST_METHOD = "provider-usage.v1.listResources";
const USAGE_FETCH_METHOD = "provider-usage.v1.getResource";
const DEFAULT_USAGE_CACHE_TTL_MS = 60_000;

const usagePlanSchema = z.object({
  id: z.string().min(1),
  multiplier: z.number().int().positive().nullable(),
});

const accountFields = {
  plan: usagePlanSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
  install: z.string().nullable().optional(),
};

const usageWindowKindSchema = z.enum(["five-hour", "daily", "weekly", "custom"]);

const usageWindowSchema = z.object({
  kind: usageWindowKindSchema.default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative().describe("Percentage consumed; may exceed 100 for overage."),
  resetsAt: z.string().nullable().describe("ISO timestamp, or null when no reset is known."),
  model: z.string().nullable().describe("Applicable model family, or null for all models."),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});

const usageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    ...accountFields,
    windows: z.array(usageWindowSchema),
  }),
  z.object({ status: z.literal("not_installed"), ...accountFields }),
  z.object({ status: z.literal("unauthenticated"), ...accountFields }),
  z.object({ status: z.literal("expired"), ...accountFields }),
  z.object({
    status: z.literal("error"),
    ...accountFields,
    message: z.string(),
  }),
]);

const usageAccountKeySchema = z
  .string()
  .min(1)
  .nullable()
  .default(null)
  .describe(
    "Provider-issued quota account identity, namespaced by issuer and account/organization scope. Never use email, a display label, a source-local ID, or credentials. Null means unknown; unknown accounts must not be merged.",
  );

const usageResourceSchema = z.object({
  accountKey: usageAccountKeySchema,
  id: z.string().min(1).describe("Stable resource ID within this source plugin."),
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({
      kind: z.literal("host"),
      hostId: z.string().min(1),
      hostName: z.string().min(1),
    }),
  ]),
});

const usageResourceListSchema = z.object({
  label: z
    .string()
    .min(1)
    .optional()
    .describe("Declares a shared group even when empty. Host-only sources omit it; machine groups use host names."),
  resources: z.array(usageResourceSchema),
});

const usageMeasurementSchema = z.object({
  accountKey: usageAccountKeySchema,
  observedAt: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe("Last successful measurement time in epoch milliseconds; null if never observed."),
  usage: usageSchema,
});

const usageListInputSchema = z.object({});

const usageFetchInputSchema = z.object({
  resourceId: z.string().min(1),
  refresh: z
    .boolean()
    .describe(
      "False permits a cached measurement but still returns actual usage. True requests a fresh collection attempt for this resource only.",
    ),
});

export const devinUsageSourceRpcContract = defineRpcContract({
  [USAGE_LIST_METHOD]: {
    input: usageListInputSchema,
    output: usageResourceListSchema,
    experimental_description:
      "Cheap complete inventory of Devin usage resources owned by provider-devin. Reads local host/provider metadata only; never refreshes quota or contacts Devin.",
  },
  [USAGE_FETCH_METHOD]: {
    input: usageFetchInputSchema,
    output: usageMeasurementSchema,
    experimental_description:
      "Returns actual Devin usage for one listed host resource via bb.sdk.system.usageLimits, with 60s ok caching when refresh=false and in-flight deduplication.",
  },
});

type UsageMeasurement = z.infer<typeof usageMeasurementSchema>;
type UsageWindow = z.infer<typeof usageWindowSchema>;
type UsagePlan = z.infer<typeof usagePlanSchema>;

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug || "window";
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePlan(rawPlan: unknown, planLabel: string | null): UsagePlan | null {
  if (rawPlan && typeof rawPlan === "object") {
    const rec = rawPlan as Record<string, unknown>;
    const id = normalizeNonEmptyString(rec.id);
    if (id !== null) {
      const mult =
        typeof rec.multiplier === "number" && Number.isInteger(rec.multiplier) && rec.multiplier > 0
          ? rec.multiplier
          : null;
      return { id, multiplier: mult };
    }
  }
  if (planLabel !== null) {
    return { id: planLabel.toLowerCase(), multiplier: null };
  }
  return null;
}

function normalizeWindowKind(rawKind: unknown, label: string): UsageWindow["kind"] {
  if (rawKind === "five-hour" || rawKind === "daily" || rawKind === "weekly" || rawKind === "custom") {
    return rawKind;
  }
  if (label === "Daily limit" || /^Daily\b/u.test(label)) return "daily";
  if (label === "Weekly limit" || /^Weekly\b/u.test(label)) return "weekly";
  return "custom";
}

function deriveDeterministicWindowId(
  rawId: unknown,
  kind: UsageWindow["kind"],
  label: string,
  model: string | null,
  seen: Set<string>,
): string {
  const explicit = normalizeNonEmptyString(rawId);
  let base: string;
  if (explicit !== null) {
    base = explicit;
  } else if (model !== null && (kind === "daily" || kind === "weekly")) {
    base = `model:${kind}:${slugify(model)}`;
  } else if (label === "Daily limit") {
    base = "daily";
  } else if (label === "Weekly limit") {
    base = "weekly";
  } else if (label === "Billing cycle") {
    base = "billing-cycle";
  } else if (label === "ACU limit") {
    base = "acu-limit";
  } else if (label === "Extra usage") {
    base = "extra-usage";
  } else if (label === "Prompt credits") {
    base = "prompt-credits";
  } else if (label === "Flow credits") {
    base = "flow-credits";
  } else {
    base = slugify(label);
  }
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let n = 2;
  while (seen.has(`${base}-${n}`)) n += 1;
  const unique = `${base}-${n}`;
  seen.add(unique);
  return unique;
}

function adaptWindows(rawWindows: unknown): UsageWindow[] {
  if (!Array.isArray(rawWindows)) return [];
  const seenIds = new Set<string>();
  const out: UsageWindow[] = [];
  for (const item of rawWindows) {
    if (!item || typeof item !== "object") continue;
    const w = item as Record<string, unknown>;
    const label = normalizeNonEmptyString(w.label);
    if (label === null) continue;
    const usedPercent = typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 0
      ? w.usedPercent
      : 0;
    const resetsAt = normalizeNonEmptyString(w.resetsAt);
    const model = normalizeNonEmptyString(w.model);
    const kind = normalizeWindowKind(w.kind, label);
    const id = deriveDeterministicWindowId(w.id, kind, label, model, seenIds);

    let cost: UsageWindow["cost"] = null;
    if (w.cost && typeof w.cost === "object") {
      const c = w.cost as Record<string, unknown>;
      if (
        typeof c.usedUsdCents === "number" &&
        Number.isFinite(c.usedUsdCents) &&
        c.usedUsdCents >= 0 &&
        typeof c.limitUsdCents === "number" &&
        Number.isFinite(c.limitUsdCents) &&
        c.limitUsdCents > 0
      ) {
        cost = { usedUsdCents: c.usedUsdCents, limitUsdCents: c.limitUsdCents };
      }
    }

    out.push({
      id,
      kind,
      label,
      usedPercent,
      resetsAt,
      model,
      cost,
    });
  }
  return out;
}

function resourceIdForHost(hostId: string): string {
  return `${hostId}:${DEVIN_PROVIDER_ID}`;
}

export interface RegisterDevinUsageSourceOptions {
  now?: () => number;
  cacheTtlMs?: number;
}

export function registerDevinUsageSource(
  bb: BbPluginApi,
  options: RegisterDevinUsageSourceOptions = {},
): void {
  const now = options.now ?? (() => Date.now());
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS;

  const okCache = new Map<string, { cachedAt: number; measurement: UsageMeasurement }>();
  const lastKnownAccountKey = new Map<string, string | null>();
  const lastObservedAt = new Map<string, number>();
  const inFlight = new Map<string, Promise<UsageMeasurement>>();

  async function listInventory() {
    const hosts = await bb.sdk.hosts.list();
    const entries: Array<{
      resourceId: string;
      hostId: string;
      hostName: string;
      hostStatus: string;
      label: string;
    }> = [];

    for (const host of hosts) {
      if (host.type === "ephemeral") continue;
      let providers;
      try {
        providers = await bb.sdk.providers.list({ hostId: host.id, capability: "usage" });
      } catch {
        continue;
      }
      const devinProvider = providers.find(
        (p) => p.pluginId === DEVIN_PLUGIN_ID && p.id === DEVIN_PROVIDER_ID,
      );
      if (!devinProvider) continue;
      const hostName = normalizeNonEmptyString(host.name) ?? host.id;
      const label = normalizeNonEmptyString(devinProvider.displayName) ?? "Devin";
      entries.push({
        resourceId: resourceIdForHost(host.id),
        hostId: host.id,
        hostName,
        hostStatus: host.status,
        label,
      });
    }
    return entries;
  }

  function isPublishedEntry(entry: { resourceId: string; hostStatus: string }): boolean {
    return entry.hostStatus === "connected" || lastObservedAt.has(entry.resourceId);
  }

  bb.rpc.register(
    devinUsageSourceRpcContract,
    {
      [USAGE_LIST_METHOD]: async () => {
        const inventory = (await listInventory()).filter(isPublishedEntry);
        return {
          resources: inventory.map((entry) => ({
            id: entry.resourceId,
            providerId: DEVIN_PROVIDER_ID,
            label: entry.label,
            accountKey: lastKnownAccountKey.get(entry.resourceId) ?? null,
            scope: {
              kind: "host" as const,
              hostId: entry.hostId,
              hostName: entry.hostName,
            },
          })),
        };
      },
      [USAGE_FETCH_METHOD]: async ({ resourceId, refresh }): Promise<UsageMeasurement> => {
        const inventory = await listInventory();
        const entry = inventory.find(
          (item) => item.resourceId === resourceId && isPublishedEntry(item),
        );
        if (!entry) {
          okCache.delete(resourceId);
          lastKnownAccountKey.delete(resourceId);
          lastObservedAt.delete(resourceId);
          throw new Error("Usage resource no longer exists.");
        }

        if (entry.hostStatus !== "connected") {
          okCache.delete(resourceId);
          return {
            accountKey: lastKnownAccountKey.get(resourceId) ?? null,
            observedAt: lastObservedAt.get(resourceId) ?? null,
            usage: {
              status: "error",
              message: `Host "${entry.hostName}" is disconnected.`,
              plan: null,
              accountEmail: null,
              planLabel: null,
            },
          };
        }

        if (!refresh) {
          const cached = okCache.get(resourceId);
          if (cached && now() - cached.cachedAt < cacheTtlMs) {
            return cached.measurement;
          }
        }

        const existing = inFlight.get(resourceId);
        if (existing) {
          return existing;
        }

        const pollPromise = (async (): Promise<UsageMeasurement> => {
          try {
            const limits = await bb.sdk.system.usageLimits({
              hostId: entry.hostId,
              providerId: DEVIN_PROVIDER_ID,
              refresh,
            });
            const raw = limits?.[DEVIN_PROVIDER_ID] as Record<string, unknown> | undefined;
            if (!raw || typeof raw !== "object") {
              okCache.delete(resourceId);
              return {
                accountKey: lastKnownAccountKey.get(resourceId) ?? null,
                observedAt: lastObservedAt.get(resourceId) ?? null,
                usage: {
                  status: "error",
                  message: "Devin usage was not reported by host.",
                  plan: null,
                  accountEmail: null,
                  planLabel: null,
                },
              };
            }

            const rawAccountKey = normalizeNonEmptyString(raw.accountKey);
            const planLabel = normalizeNonEmptyString(raw.planLabel);
            const accountEmail = normalizeNonEmptyString(raw.accountEmail);
            const plan = normalizePlan(raw.plan, planLabel);

            if (raw.status === "ok") {
              const observedAt = Math.max(0, Math.floor(now()));
              lastObservedAt.set(resourceId, observedAt);
              lastKnownAccountKey.set(resourceId, rawAccountKey);
              const measurement: UsageMeasurement = {
                accountKey: rawAccountKey,
                observedAt,
                usage: {
                  status: "ok",
                  plan,
                  accountEmail,
                  planLabel,
                  windows: adaptWindows(raw.windows),
                },
              };
              okCache.set(resourceId, { cachedAt: observedAt, measurement });
              return measurement;
            }

            okCache.delete(resourceId);
            const effectiveKey = rawAccountKey ?? lastKnownAccountKey.get(resourceId) ?? null;
            const observedAt = lastObservedAt.get(resourceId) ?? null;

            if (
              raw.status === "not_installed" ||
              raw.status === "unauthenticated" ||
              raw.status === "expired"
            ) {
              return {
                accountKey: effectiveKey,
                observedAt,
                usage: {
                  status: raw.status,
                  plan,
                  accountEmail,
                  planLabel,
                },
              };
            }

            const message =
              normalizeNonEmptyString(raw.message) ?? "Devin usage check failed.";
            return {
              accountKey: effectiveKey,
              observedAt,
              usage: {
                status: "error",
                message,
                plan: null,
                accountEmail,
                planLabel,
              },
            };
          } catch (error) {
            okCache.delete(resourceId);
            const message =
              error instanceof Error && error.message.trim().length > 0
                ? error.message.trim()
                : "Failed to collect Devin usage from host.";
            return {
              accountKey: lastKnownAccountKey.get(resourceId) ?? null,
              observedAt: lastObservedAt.get(resourceId) ?? null,
              usage: {
                status: "error",
                message,
                plan: null,
                accountEmail: null,
                planLabel: null,
              },
            };
          }
        })();

        inFlight.set(resourceId, pollPromise);
        try {
          return await pollPromise;
        } finally {
          inFlight.delete(resourceId);
        }
      },
    },
    { experimental_discoverable: true },
  );
}

export default function plugin(bb: BbPluginApi) {
  bb.settings.define({
    subagentsDisabled: {
      type: "boolean",
      label: "Disable provider subagents",
      description:
        "Prevent Devin from starting native subagents (run_subagent, read_subagent) so agents use bb for delegation. Applies by managing subagents_enabled in the Devin user config — the only lever devin acp reads; the prior value is restored when the setting is turned off.",
      default: false,
    },
    memoryEnabled: {
      type: "boolean",
      label: "Devin native memory",
      description:
        "Reserved toggle — this devin acp exposes no local memory lever (Memory Drive/notes are cloud-side, not gated by user config), so the setting only plumbs the decision through for a future lever.",
      default: true,
    },
  });
  bb.providers.register({
    id: DEVIN_PROVIDER_ID,
    displayName: "Devin",
    family: "acp",
    icon: "./icons/devin.svg",
    strings: {
      signInHint: "Run `devin auth login` on the machine to sign in.",
      expiredHint: "Your Devin session expired. Run `devin auth login`, then reload.",
      installUrl: "https://docs.devin.ai/cli",
    },
    serviceTiers: [
      { id: "default", label: "Default" },
      { id: "fast", label: "Fast" },
    ],
    experimental_nativeSkillRoots: {
      user: [".config/devin/skills", ".config/cognition/skills", ".agents/skills"],
      project: [".devin/skills", ".cognition/skills", ".agents/skills"],
    },
    experimental_bridgeOptions: {
      acpDialect: "devin",
      acpLaunchSpec: {
        displayName: "Devin",
        command: resolveDevinBin(),
        args: ["acp", "--model", "swe-2-1-medium"],
        env: {},
        permissionCli: {
          full: ["--permission-mode", "dangerous"],
          workspaceWrite: ["--permission-mode", "accept-edits"],
          insertAfterArgs: 0,
        },
        nativeSkillRoots: {
          user: [".config/devin/skills", ".config/cognition/skills", ".agents/skills"],
          project: [".devin/skills", ".cognition/skills", ".agents/skills"],
        },
      },
    },
    models: { scope: "host" },
    maintenance: { health: true, usage: true, installation: false },
    capabilities: {
      supportsServiceTier: true,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    composerActions: [],
    // Central provider knob, same contract as codex/claude-code/agy: bb's
    // "Disable provider subagents" setting reaches the host wrapper as
    // options.providerOptions.providerSubagentsEnabled; the wrapper applies it
    // to subagents_enabled in the Devin user config.
    deriveProviderOptions: (ctx) => ({
      providerSubagentsEnabled: ctx.settings.subagentsDisabled !== true,
      providerMemoryEnabled: ctx.settings.memoryEnabled !== false,
    }),
  });
  if (bb.rpc && typeof bb.rpc.register === "function") {
    registerDevinUsageSource(bb);
  }
}

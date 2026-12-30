import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { z } from "zod";
import type { PluginsApiLike } from "../protection.js";

export type StorageRetentionRpcApi = PluginsApiLike;

/**
 * Output contracts for `bb--storage-retention` calls (public RPC contract of
 * the built-in plugin). The SDK parses every RPC response with `outputSchema`;
 * schemas are permissive for extra fields but strict about what is used here.
 */
export const storageRetentionStateOutputSchema = z.record(z.string(), z.unknown());
export const storageRetentionHostsOutputSchema = z
  .object({ hosts: z.array(z.object({ hostId: z.string() }).passthrough()) })
  .passthrough();
export const storageRetentionOpaqueOutputSchema = z.unknown();

export const storageRetentionColdThreadRowSchema = z
  .object({
    threadId: z.string(),
    projectId: z.string().nullable().optional(),
    state: z.enum(["moving", "stored"]),
    storedAt: z.number().nullable(),
  })
  .passthrough();

export type StorageRetentionColdThreadRow = z.infer<typeof storageRetentionColdThreadRowSchema>;

export const storageRetentionColdThreadsOutputSchema = z
  .object({
    threads: z.array(storageRetentionColdThreadRowSchema),
    hasMore: z.boolean(),
    movingCount: z.number().int().nonnegative(),
  })
  .passthrough();

export type StorageRetentionColdThreadsPage = z.infer<typeof storageRetentionColdThreadsOutputSchema>;

export const storageRetentionDeleteColdThreadOutputSchema = z
  .object({
    ok: z.literal(true),
  })
  .passthrough();

export const STORAGE_RETENTION_PLUGIN_ID = "bb--storage-retention";

export interface StorageNativeDeps {
  pluginsApi?: StorageRetentionRpcApi;
  journal: JournalStore;
  nowMs?: () => number;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

function extractPolicyObject(state: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!state) return null;
  const policy = state.policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  return policy as Record<string, unknown>;
}

function hasOwnKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export async function runStorageNative(
  config: HousekeepingConfig,
  deps: StorageNativeDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["storage.native"];
  const mode = modeOverride ?? modConfig.mode;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();

  const result: ModuleExecutionResult = {
    module: "storage.native",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
  };

  if (!deps.pluginsApi) {
    const reason = "SDK plugins API not available; storage.native skipped";
    deps.log?.warn(`[housekeeping] ${reason}`);
    result.status = "skipped";
    result.error = reason;
    return result;
  }

  // 1. Check if bb--storage-retention is reachable (`state`, input null)
  let pluginState: Record<string, unknown> | null = null;
  try {
    pluginState = (await deps.pluginsApi.callRpc({
      pluginId: STORAGE_RETENTION_PLUGIN_ID,
      method: "state",
      input: null,
      outputSchema: storageRetentionStateOutputSchema,
    })) as Record<string, unknown>;
  } catch (err) {
    const reason = `bb--storage-retention is unavailable or disabled: ${String(err)}`;
    deps.log?.warn(`[housekeeping] ${reason}`);
    deps.journal.record({
      timestamp: new Date(nowMs).toISOString(),
      module: "storage.native",
      mode,
      action: "skip",
      targetId: STORAGE_RETENTION_PLUGIN_ID,
      targetType: "storage",
      status: "skipped",
      reason,
    });
    result.status = "skipped";
    result.error = reason;
    return result;
  }

  result.itemsExamined++;
  const rawPolicy = extractPolicyObject(pluginState);
  // Presence of `coldStoreAfterDays` in `state.policy` distinguishes BB builds
  // with cold storage from older builds whose strict schema rejects the key (§6.4, §8).
  const supportsColdStorePolicy = rawPolicy !== null && hasOwnKey(rawPolicy, "coldStoreAfterDays");

  // Failures of configure/read-only calls are surfaced in `error` (§6.4, §10).
  const rpcFailures: string[] = [];
  const warnings: Record<string, number> = {};
  const warn = (message: string) => {
    deps.log?.warn(`[housekeeping] ${message}`);
    warnings[message] = (warnings[message] ?? 0) + 1;
  };

  // 2. In apply mode, always hold all native auto-rules at null regardless of
  // `deleteStorageOnArchive`, while preserving unrelated flags (§6.4).
  if (mode === "apply") {
    if (!rawPolicy) {
      rpcFailures.push("configure: state response is missing policy");
    } else {
      const configureInput: Record<string, unknown> = {
        archiveAfterDays: null,
        ...(supportsColdStorePolicy ? { coldStoreAfterDays: null } : {}),
        deleteAfterDays: null,
        deleteStorageOnArchive: modConfig.deleteStorageOnArchive
          ? true
          : rawPolicy.deleteStorageOnArchive === true,
        deleteDevDataOnCheckoutRemoval: rawPolicy.deleteDevDataOnCheckoutRemoval === true,
      };
      try {
        const rawConfigured = await deps.pluginsApi.callRpc({
          pluginId: STORAGE_RETENTION_PLUGIN_ID,
          method: "configure",
          input: configureInput,
          outputSchema: storageRetentionStateOutputSchema,
        });
        const configuredState = storageRetentionStateOutputSchema.parse(rawConfigured) as Record<string, unknown>;
        const configuredPolicy = extractPolicyObject(configuredState);
        if (!configuredPolicy) {
          rpcFailures.push("configure: response is missing policy");
        } else {
          const nonNullRules: string[] = [];
          if (configuredPolicy.archiveAfterDays !== null) {
            nonNullRules.push(`archiveAfterDays=${String(configuredPolicy.archiveAfterDays)}`);
          }
          if (configuredPolicy.deleteAfterDays !== null) {
            nonNullRules.push(`deleteAfterDays=${String(configuredPolicy.deleteAfterDays)}`);
          }
          if (
            (supportsColdStorePolicy || hasOwnKey(configuredPolicy, "coldStoreAfterDays")) &&
            configuredPolicy.coldStoreAfterDays !== null
          ) {
            nonNullRules.push(`coldStoreAfterDays=${String(configuredPolicy.coldStoreAfterDays)}`);
          }
          if (nonNullRules.length > 0) {
            rpcFailures.push(
              `configure: native retention auto-rules remained non-null (${nonNullRules.join(", ")})`,
            );
          } else {
            result.itemsActioned++;
          }
        }
      } catch (cfgErr) {
        rpcFailures.push(`configure: ${String(cfgErr)}`);
      }
    }
  }

  // 3. Persistent hosts (`hosts`, input null)
  let hostIds: string[] = [];
  try {
    const rawHosts = await deps.pluginsApi.callRpc({
      pluginId: STORAGE_RETENTION_PLUGIN_ID,
      method: "hosts",
      input: null,
      outputSchema: storageRetentionHostsOutputSchema,
    });
    hostIds = storageRetentionHostsOutputSchema.parse(rawHosts).hosts.map((h) => h.hostId).filter(Boolean);
  } catch (err) {
    rpcFailures.push(`hosts: ${String(err)}`);
  }

  // 4. Disk report refresh across hosts (`scanAll`, input null)
  try {
    const rawScan = await deps.pluginsApi.callRpc({
      pluginId: STORAGE_RETENTION_PLUGIN_ID,
      method: "scanAll",
      input: null,
      outputSchema: storageRetentionHostsOutputSchema,
    });
    const scanned = storageRetentionHostsOutputSchema.parse(rawScan).hosts.map((h) => h.hostId).filter(Boolean);
    if (hostIds.length === 0) hostIds = scanned;
    result.itemsExamined++;
  } catch (err) {
    rpcFailures.push(`scanAll: ${String(err)}`);
  }

  // 5. Native preview of the retention rules; include coldStoreAfterDays iff present in state.policy (§6.4)
  let preview: unknown = null;
  const previewInput = supportsColdStorePolicy
    ? { archiveAfterDays: 30, coldStoreAfterDays: null, deleteAfterDays: 90 }
    : { archiveAfterDays: 30, deleteAfterDays: 90 };
  try {
    preview = await deps.pluginsApi.callRpc({
      pluginId: STORAGE_RETENTION_PLUGIN_ID,
      method: "preview",
      input: previewInput,
      outputSchema: storageRetentionOpaqueOutputSchema,
    });
  } catch (err) {
    rpcFailures.push(`preview: ${String(err)}`);
  }

  // 6. In apply mode: per-host cleanup with the native inputs (`hostId`);
  // uncommitted worktrees are never included.
  const actionSummary: Record<string, number> = {};
  if (mode === "apply") {
    if (hostIds.length === 0) warn("No persistent hosts reported by bb--storage-retention; cleanup skipped");
    const cleanupActions: Array<{ method: string; input: (hostId: string) => unknown }> = [
      { method: "removeOrphans", input: (hostId) => ({ hostId }) },
      { method: "clearLargeFiles", input: (hostId) => ({ hostId }) },
      { method: "retryWorktreeCleanup", input: (hostId) => ({ hostId, includeUncommitted: false }) },
      { method: "startCleanup", input: (hostId) => ({ hostId, kind: "worktrees", includeUncommitted: false }) },
    ];

    for (const hostId of hostIds) {
      for (const action of cleanupActions) {
        try {
          await deps.pluginsApi.callRpc({
            pluginId: STORAGE_RETENTION_PLUGIN_ID,
            method: action.method,
            input: action.input(hostId),
            outputSchema: storageRetentionOpaqueOutputSchema,
          });
          result.itemsActioned++;
          actionSummary[action.method] = (actionSummary[action.method] ?? 0) + 1;
        } catch (actionErr) {
          warn(`${action.method} failed: ${String(actionErr)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  if (Object.keys(warnings).length > 0) result.skippedReasons = warnings;
  if (rpcFailures.length > 0) {
    result.status = "error";
    result.error = `bb--storage-retention calls failed: ${rpcFailures.join("; ")}`;
  }

  deps.journal.record({
    timestamp: new Date(nowMs).toISOString(),
    module: "storage.native",
    mode,
    action: mode === "apply" ? "clean" : "report",
    targetId: STORAGE_RETENTION_PLUGIN_ID,
    targetType: "storage",
    details: JSON.stringify({ pluginState, preview, hostsCount: hostIds.length, actions: actionSummary, rpcFailures }),
    status: rpcFailures.length > 0 ? "failed" : "ok",
    reason: mode === "apply"
      ? `Storage retention actions executed across ${hostIds.length} hosts`
      : "Storage retention adapter scan and preview completed",
  });

  return result;
}

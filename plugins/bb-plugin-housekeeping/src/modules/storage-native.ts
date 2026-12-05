import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { z } from "zod";
import type { PluginsApiLike } from "../protection.js";

export type StorageRetentionRpcApi = PluginsApiLike;

/**
 * Output contracts for `bb--storage-retention` calls (public RPC contract of
 * the built-in plugin). The SDK parses every RPC response with `outputSchema`;
 * schemas are permissive for extra fields but strict about what is used here:
 * `hosts`/`scanAll` return `{ hosts: [{ hostId, ... }], ... }`.
 */
export const storageRetentionStateOutputSchema = z.record(z.string(), z.unknown());
export const storageRetentionHostsOutputSchema = z
  .object({ hosts: z.array(z.object({ hostId: z.string() }).passthrough()) })
  .passthrough();
export const storageRetentionOpaqueOutputSchema = z.unknown();

const PLUGIN_ID = "bb--storage-retention";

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
      pluginId: PLUGIN_ID,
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
      targetId: PLUGIN_ID,
      targetType: "storage",
      status: "skipped",
      reason,
    });
    result.status = "skipped";
    result.error = reason;
    return result;
  }

  result.itemsExamined++;
  // Failures of the read-only calls are surfaced in `error` so the live
  // `report --module storage.native` sees callRpc regressions (§10).
  const rpcFailures: string[] = [];
  const warnings: Record<string, number> = {};
  const warn = (message: string) => {
    deps.log?.warn(`[housekeeping] ${message}`);
    warnings[message] = (warnings[message] ?? 0) + 1;
  };

  // 2. Ensure deleteStorageOnArchive is configured as requested. The native
  // retention rules stay "never" (§4.1); the other policy flag is preserved.
  if (modConfig.deleteStorageOnArchive && mode === "apply") {
    const policy =
      pluginState && typeof pluginState.policy === "object" && pluginState.policy
        ? (pluginState.policy as Record<string, unknown>)
        : {};
    try {
      await deps.pluginsApi.callRpc({
        pluginId: PLUGIN_ID,
        method: "configure",
        input: {
          archiveAfterDays: null,
          deleteAfterDays: null,
          deleteStorageOnArchive: true,
          deleteDevDataOnCheckoutRemoval: policy.deleteDevDataOnCheckoutRemoval === true,
        },
        outputSchema: storageRetentionOpaqueOutputSchema,
      });
      result.itemsActioned++;
    } catch (cfgErr) {
      warn(`Failed to set deleteStorageOnArchive in storage-retention: ${String(cfgErr)}`);
    }
  }

  // 3. Persistent hosts (`hosts`, input null)
  let hostIds: string[] = [];
  try {
    const rawHosts = await deps.pluginsApi.callRpc({
      pluginId: PLUGIN_ID,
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
      pluginId: PLUGIN_ID,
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

  // 5. Native preview of the retention rules
  let preview: unknown = null;
  try {
    preview = await deps.pluginsApi.callRpc({
      pluginId: PLUGIN_ID,
      method: "preview",
      input: {
        archiveAfterDays: 30,
        deleteAfterDays: 90,
      },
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
            pluginId: PLUGIN_ID,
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
    targetId: PLUGIN_ID,
    targetType: "storage",
    details: JSON.stringify({ pluginState, preview, hostsCount: hostIds.length, actions: actionSummary, rpcFailures }),
    status: rpcFailures.length > 0 ? "failed" : "ok",
    reason: mode === "apply"
      ? `Storage retention actions executed across ${hostIds.length} hosts`
      : "Storage retention adapter scan and preview completed",
  });

  return result;
}

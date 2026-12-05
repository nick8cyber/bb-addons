import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { z } from "zod";
import type { PluginsApiLike } from "../protection.js";

export type StorageRetentionRpcApi = PluginsApiLike;

/**
 * Output contracts for `bb--storage-retention` calls. The SDK parses every
 * RPC response with `outputSchema`; this adapter only needs the state object,
 * the host list and opaque results it logs into the journal.
 */
export const storageRetentionStateOutputSchema = z.record(z.string(), z.unknown());
export const storageRetentionOpaqueOutputSchema = z.unknown();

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

  // 1. Check if bb--storage-retention is reachable
  let pluginState: Record<string, unknown> | null = null;
  try {
    pluginState = (await deps.pluginsApi.callRpc({
      pluginId: "bb--storage-retention",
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
      targetId: "bb--storage-retention",
      targetType: "storage",
      status: "skipped",
      reason,
    });
    result.status = "skipped";
    result.error = reason;
    return result;
  }

  result.itemsExamined++;

  // 2. Ensure deleteStorageOnArchive is configured as requested
  if (modConfig.deleteStorageOnArchive && mode === "apply") {
    try {
      await deps.pluginsApi.callRpc({
        pluginId: "bb--storage-retention",
        method: "configure",
        input: {
          deleteStorageOnArchive: true,
          archiveAfterDays: null, // Keep retention policies disabled in native plugin
          deleteAfterDays: null,
        },
        outputSchema: storageRetentionOpaqueOutputSchema,
      });
      result.itemsActioned++;
    } catch (cfgErr) {
      deps.log?.warn(`[housekeeping] Failed to set deleteStorageOnArchive in storage-retention: ${String(cfgErr)}`);
    }
  }

  // 3. Query hosts list for persistent machines
  let hosts: Array<Record<string, unknown>> = [];
  try {
    const rawHosts = await deps.pluginsApi.callRpc({
      pluginId: "bb--storage-retention",
      method: "hosts",
      input: {},
      outputSchema: storageRetentionOpaqueOutputSchema,
    });
    if (Array.isArray(rawHosts)) {
      hosts = rawHosts.filter((h): h is Record<string, unknown> => Boolean(h) && typeof h === "object");
    } else if (rawHosts && typeof rawHosts === "object" && Array.isArray((rawHosts as { hosts?: unknown[] }).hosts)) {
      hosts = ((rawHosts as { hosts: unknown[] }).hosts).filter(
        (h): h is Record<string, unknown> => Boolean(h) && typeof h === "object",
      );
    }
  } catch (err) {
    deps.log?.warn(`[housekeeping] storage-retention hosts query warning: ${String(err)}`);
  }

  // 4. Trigger scanAll (disk report update across hosts)
  try {
    await deps.pluginsApi.callRpc({
      pluginId: "bb--storage-retention",
      method: "scanAll",
      input: {},
      outputSchema: storageRetentionOpaqueOutputSchema,
    });
    result.itemsExamined++;
  } catch (err) {
    deps.log?.warn(`[housekeeping] storage-retention scanAll warning: ${String(err)}`);
  }

  // 5. Native preview
  let preview: unknown = null;
  try {
    preview = await deps.pluginsApi.callRpc({
      pluginId: "bb--storage-retention",
      method: "preview",
      input: {
        archiveAfterDays: 30,
        deleteAfterDays: 90,
      },
      outputSchema: storageRetentionOpaqueOutputSchema,
    });
  } catch (err) {
    deps.log?.warn(`[housekeeping] storage-retention preview warning: ${String(err)}`);
  }

  // 6. In apply mode: execute startCleanup, removeOrphans, clearLargeFiles, retryWorktreeCleanup
  const actionSummary: Record<string, number> = {};
  if (mode === "apply") {
    const targetMachines = hosts.length > 0 ? hosts : [{}];
    const cleanupActions = ["startCleanup", "removeOrphans", "clearLargeFiles", "retryWorktreeCleanup"];

    for (const target of targetMachines) {
      const machineId = (target.id ?? target.machineId ?? target.name) as string | undefined;
      const input = machineId ? { machineId } : {};

      for (const actionMethod of cleanupActions) {
        try {
          await deps.pluginsApi.callRpc({
            pluginId: "bb--storage-retention",
            method: actionMethod,
            input,
            outputSchema: storageRetentionOpaqueOutputSchema,
          });
          result.itemsActioned++;
          actionSummary[actionMethod] = (actionSummary[actionMethod] ?? 0) + 1;
        } catch (actionErr) {
          deps.log?.warn(
            `[housekeeping] ${actionMethod} for machine ${machineId ?? "default"}: ${String(actionErr)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  deps.journal.record({
    timestamp: new Date(nowMs).toISOString(),
    module: "storage.native",
    mode,
    action: mode === "apply" ? "clean" : "report",
    targetId: "bb--storage-retention",
    targetType: "storage",
    details: JSON.stringify({ pluginState, preview, hostsCount: hosts.length, actions: actionSummary }),
    status: "ok",
    reason: mode === "apply"
      ? `Storage retention actions executed across ${hosts.length || 1} machines`
      : "Storage retention adapter scan and preview completed",
  });

  return result;
}

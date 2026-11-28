import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";

export interface StorageRetentionRpcApi {
  callRpc(args: { pluginId: string; method: string; input?: unknown }): Promise<unknown>;
}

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
      });
      result.itemsActioned++;
    } catch (cfgErr) {
      deps.log?.warn(`[housekeeping] Failed to set deleteStorageOnArchive in storage-retention: ${String(cfgErr)}`);
    }
  }

  // 3. Native preview or actions
  try {
    const preview = (await deps.pluginsApi.callRpc({
      pluginId: "bb--storage-retention",
      method: "preview",
      input: {
        archiveAfterDays: 30,
        deleteAfterDays: 90,
      },
    })) as Record<string, unknown>;

    deps.journal.record({
      timestamp: new Date(nowMs).toISOString(),
      module: "storage.native",
      mode,
      action: mode === "apply" ? "clean" : "report",
      targetId: "bb--storage-retention",
      targetType: "storage",
      details: JSON.stringify({ pluginState, preview }),
      status: "ok",
      reason: "Storage retention adapter synchronization completed",
    });
  } catch (err) {
    deps.journal.record({
      timestamp: new Date(nowMs).toISOString(),
      module: "storage.native",
      mode,
      action: "report",
      targetId: "bb--storage-retention",
      targetType: "storage",
      status: "failed",
      reason: String(err),
    });
  }

  return result;
}

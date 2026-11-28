import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DEFAULT_CONFIG, validateConfig } from "./src/config.js";
import { HousekeepingEngine } from "./src/engine.js";
import { executeHousekeepingCli } from "./src/cli.js";
import { createRpcThreadProtectionProvider } from "./src/protection.js";
import { hasBbEnvironmentInDir as hasBbEnvironmentMarkers, hasProcessInDir, isPathInside } from "./src/fs-utils.js";
import { listGitWorktrees, removeGitWorktree } from "./src/git-worktrees.js";
import { homedir } from "node:os";
import { join } from "node:path";

export default async function plugin(bb: BbPluginApi) {
  // 1. Define settings
  const settingsDef = bb.settings.define({
    configJson: {
      type: "string",
      label: "Housekeeping Configuration (JSON)",
      experimental_multiline: true,
      default: JSON.stringify(DEFAULT_CONFIG, null, 2),
    },
  });

  const rawSettings = await settingsDef.get();
  let parsedJson: unknown = DEFAULT_CONFIG;
  try {
    parsedJson = JSON.parse(rawSettings.configJson || "{}");
  } catch (parseErr) {
    bb.log.warn(`[housekeeping] Invalid JSON in configuration: ${String(parseErr)}`);
  }

  const valResult = validateConfig(parsedJson);
  if (!valResult.valid) {
    bb.log.warn(
      `[housekeeping] Configuration validation failed. Plugin remains inactive: ${valResult.errors.join("; ")}`,
    );
  }

  const effectiveConfig = valResult.valid && valResult.config ? valResult.config : DEFAULT_CONFIG;

  // 2. Storage database initialization
  const db = bb.storage.database();

  const dataDir = process.env.BB_DATA_DIR || join(homedir(), ".bb");
  const protectionProvider = createRpcThreadProtectionProvider({
    pluginsApi: bb.sdk.plugins as never,
  });
  const isProjectManagedByOrchestrator = async (projectId: string): Promise<boolean> => {
    try {
      const raw = await bb.sdk.plugins.callRpc({
        pluginId: "orchestrator",
        method: "housekeepingProtection",
        input: { projectIds: [projectId] },
      });
      if (!raw || typeof raw !== "object") return true; // fail closed
      const protection = raw as {
        janitorConfigured?: boolean;
        janitorEnabled?: boolean;
        janitorExcludedProjectIds?: string[];
      };
      if (!protection.janitorConfigured || !protection.janitorEnabled) return false;
      return !(protection.janitorExcludedProjectIds ?? []).includes(projectId);
    } catch {
      return true; // fail closed: never cross the orchestrator boundary on missing data
    }
  };

  let environmentPathsCache: { at: number; paths: string[] } | null = null;
  const hasBbEnvironmentInDir = async (dirPath: string): Promise<boolean> => {
    try {
      if (!environmentPathsCache || Date.now() - environmentPathsCache.at > 60_000) {
        const raw = (await bb.sdk.environments.list()) as unknown;
        const rows = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).environments)
            ? ((raw as Record<string, unknown>).environments as unknown[])
            : [];
        const paths = rows
          .map((row) => (row && typeof row === "object" ? (row as Record<string, unknown>).path : null))
          .filter((value): value is string => typeof value === "string" && value.length > 0);
        environmentPathsCache = { at: Date.now(), paths };
      }
      if (environmentPathsCache.paths.some((envPath) => isPathInside(dirPath, envPath))) return true;
    } catch {
      return true; // fail closed: environment inventory cannot prove absence
    }
    return hasBbEnvironmentMarkers(dirPath);
  };

  const getProjectRepoRoot = async (projectId: string): Promise<string> => {
    const project = (await bb.sdk.projects.get({ projectId })) as Record<string, unknown>;
    const sources = Array.isArray(project.sources) ? (project.sources as Array<Record<string, unknown>>) : [];
    const source = sources.find((item) => item.isDefault) ?? sources[0];
    if (!source || typeof source.path !== "string" || !source.path) {
      throw new Error(`project ${projectId} has no local source path`);
    }
    return source.path;
  };

  // 3. Instantiate Engine
  const engine = new HousekeepingEngine({
    config: effectiveConfig,
    db: db as never,
    sdkThreads: bb.sdk.threads as never,
    pluginsApi: bb.sdk.plugins as never,
    dataDir,
    protectionProvider,
    hasProcessInDir,
    hasBbEnvironmentInDir,
    isProjectManagedByOrchestrator,
    listProjectWorktrees: async (projectId, projectConfig) =>
      listGitWorktrees(await getProjectRepoRoot(projectId), projectConfig),
    removeProjectWorktree: async (projectId, worktree, projectConfig) =>
      removeGitWorktree(await getProjectRepoRoot(projectId), worktree, projectConfig),
    log: bb.log,
  });

  // Re-validate on settings change
  settingsDef.onChange((next) => {
    try {
      const parsed = JSON.parse(next.configJson || "{}");
      const res = validateConfig(parsed);
      if (res.valid && res.config) {
        engine.updateConfig(res.config);
        bb.log.info("[housekeeping] Configuration updated successfully.");
      } else {
        bb.log.warn(`[housekeeping] Config update rejected: ${res.errors.join("; ")}`);
      }
    } catch (err) {
      bb.log.warn(`[housekeeping] Failed to parse updated config JSON: ${String(err)}`);
    }
  });

  // 4. Register CLI
  bb.cli.register({
    name: "housekeeping",
    summary: "Manage BB housekeeping, db cleanup, thread deletion and disk maintenance",
    commands: [
      { name: "status", summary: "Inspect housekeeping module status and schedules" },
      { name: "report", summary: "Preview eligible deletions without taking action" },
      { name: "run", summary: "Execute housekeeping cleanup passes" },
      { name: "journal", summary: "View the audit log of cleanup actions" },
      { name: "config validate", summary: "Validate housekeeping configuration schema" },
      { name: "giant-thread-summary", summary: "Generate handoff summary for a giant thread" },
    ],
    async run(argv, _ctx) {
      return executeHousekeepingCli(argv, engine);
    },
  });

  // 5. Register background schedules
  if (effectiveConfig.enabled) {
    const delMod = effectiveConfig.modules["threads.deleteArchived"];
    if (delMod && delMod.enabled) {
      bb.background.schedule("threads-delete-archived", delMod.schedule || "0 * * * *", async () => {
        try {
          await engine.runModule("threads.deleteArchived");
        } catch (err) {
          bb.log.error(`[housekeeping] Scheduled threads.deleteArchived failed: ${String(err)}`);
        }
      });
    }

    const nativeMod = effectiveConfig.modules["storage.native"];
    if (nativeMod && nativeMod.enabled) {
      bb.background.schedule("storage-native-rescan", nativeMod.rescan || "0 4 * * *", async () => {
        try {
          await engine.runModule("storage.native");
        } catch (err) {
          bb.log.error(`[housekeeping] Scheduled storage.native failed: ${String(err)}`);
        }
      });
    }

    const healthMod = effectiveConfig.modules["report.health"];
    if (healthMod && healthMod.enabled) {
      bb.background.schedule("report-health", healthMod.schedule || "0 8 * * *", async () => {
        try {
          await engine.runModule("report.health");
        } catch (err) {
          bb.log.error(`[housekeeping] Scheduled report.health failed: ${String(err)}`);
        }
      });
    }
  }

  bb.log.info("[housekeeping] Plugin initialized successfully.");
}

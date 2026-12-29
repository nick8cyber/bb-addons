import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DEFAULT_CONFIG, validateConfig } from "./src/config.js";
import { HousekeepingEngine } from "./src/engine.js";
import { executeHousekeepingCli } from "./src/cli.js";
import { createRpcThreadProtectionProvider, housekeepingBoundaryOutputSchema, type PluginsApiLike } from "./src/protection.js";
import { hasBbEnvironmentInDir as hasBbEnvironmentMarkers, hasProcessInDir, isPathInside } from "./src/fs-utils.js";
import { listGitWorktrees, removeGitWorktree } from "./src/git-worktrees.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

  let currentConfig = valResult.valid && valResult.config ? valResult.config : DEFAULT_CONFIG;

  // 2. Storage database initialization
  const db = bb.storage.database();

  const dataDir = process.env.BB_DATA_DIR || join(homedir(), ".bb");

  const createProtectionProvider = (cfg: typeof currentConfig) =>
    createRpcThreadProtectionProvider({
      pluginsApi: bb.sdk.plugins as never,
      checkAutomationTargets: () => cfg.protect.automationTargets,
      checkOrchestratorRescue: () => cfg.protect.orchestratorRescue,
    });

  let protectionProvider = createProtectionProvider(currentConfig);

  const isProjectManagedByOrchestrator = async (projectId: string): Promise<boolean> => {
    try {
      const raw = await (bb.sdk.plugins as unknown as PluginsApiLike).callRpc({
        pluginId: "orchestrator",
        method: "housekeepingProtection",
        input: { projectIds: [projectId] },
        outputSchema: housekeepingBoundaryOutputSchema,
      });
      const protection = housekeepingBoundaryOutputSchema.parse(raw);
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

  const checkWorktreeClean = async (
    threadId: string,
    thread?: Record<string, unknown>,
  ): Promise<boolean> => {
    try {
      let t = thread;
      if (!t && bb.sdk.threads?.get) {
        t = (await bb.sdk.threads.get({ threadId })) as Record<string, unknown>;
      }
      if (!t) {
        return false; // fail-closed if thread metadata cannot be retrieved
      }
      let envPath =
        typeof t?.environmentPath === "string" && t.environmentPath ? t.environmentPath : undefined;
      const environmentId =
        typeof t?.environmentId === "string" && t.environmentId ? t.environmentId : undefined;

      if (!envPath && environmentId) {
        try {
          const env = (await bb.sdk.environments.get({ environmentId })) as Record<string, unknown>;
          if (typeof env?.path === "string" && env.path) {
            envPath = env.path;
          }
        } catch {
          // fail closed: if environmentId exists but get() failed, consider worktree dirty
          return false;
        }
      }

      // If environmentId exists but we still don't have envPath -> fail-closed: dirty
      if (environmentId && !envPath) {
        return false;
      }

      // If thread has no environment associated, worktree is not dirty
      if (!envPath) {
        return true;
      }

      try {
        const { stdout } = await execFileAsync("git", ["-C", envPath, "status", "--porcelain"], {
          encoding: "utf8",
          timeout: 10000,
        });
        if (stdout.trim() !== "") {
          return false; // uncommitted changes exist
        }
        return true;
      } catch {
        return false; // fail-closed on git error
      }
    } catch {
      return false; // fail-closed
    }
  };

  // 3. Instantiate Engine
  const engine = new HousekeepingEngine({
    config: currentConfig,
    db: db as never,
    sdkThreads: bb.sdk.threads as never,
    pluginsApi: bb.sdk.plugins as never,
    dataDir,
    protectionProvider,
    hasProcessInDir,
    hasBbEnvironmentInDir,
    isProjectManagedByOrchestrator,
    checkWorktreeClean,
    listProjectWorktrees: async (projectId, projectConfig) =>
      listGitWorktrees(await getProjectRepoRoot(projectId), projectConfig),
    removeProjectWorktree: async (projectId, worktree, projectConfig) =>
      removeGitWorktree(await getProjectRepoRoot(projectId), worktree, projectConfig, {
        hasBbEnvironmentInDir,
        hasProcessInDir,
      }),
    log: bb.log,
  });

  // Re-validate on settings change; transition to disabled state on invalid config (§7)
  settingsDef.onChange((next: { configJson?: string }) => {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(next.configJson || "{}");
    } catch (err) {
      bb.log.warn(`[housekeeping] Failed to parse updated config JSON, disabling plugin (§7): ${String(err)}`);
      currentConfig = { ...DEFAULT_CONFIG, enabled: false };
      engine.updateConfig(currentConfig);
      protectionProvider = createProtectionProvider(currentConfig);
      engine.updateProtectionProvider(protectionProvider);
      return;
    }

    const res = validateConfig(parsed);
    if (res.valid && res.config) {
      currentConfig = res.config;
      engine.updateConfig(currentConfig);
      protectionProvider = createProtectionProvider(currentConfig);
      engine.updateProtectionProvider(protectionProvider);
      bb.log.info("[housekeeping] Configuration updated successfully.");
    } else {
      bb.log.warn(`[housekeeping] Config update rejected, disabling plugin (§7): ${res.errors.join("; ")}`);
      currentConfig = { ...DEFAULT_CONFIG, enabled: false };
      engine.updateConfig(currentConfig);
      protectionProvider = createProtectionProvider(currentConfig);
      engine.updateProtectionProvider(protectionProvider);
    }
  });

  // 4. Register CLI
  bb.cli.register({
    name: "housekeeping",
    summary: "Manage BB housekeeping, db cleanup, thread deletion and disk maintenance",
    commands: [
      { name: "status", summary: "Inspect housekeeping module status and schedules", usage: "bb housekeeping status" },
      { name: "report", summary: "Preview eligible deletions without taking action", usage: "bb housekeeping report [--module M]" },
      { name: "run", summary: "Execute housekeeping cleanup passes", usage: "bb housekeeping run [--module M] [--dry-run]" },
      { name: "journal", summary: "View the audit log of cleanup actions", usage: "bb housekeeping journal [--since 7d] [--module M] [--limit N]" },
      { name: "config", summary: "Validate housekeeping configuration schema", usage: "bb housekeeping config validate [--json]" },
      { name: "giant-thread-summary", summary: "Generate handoff summary for a giant thread", usage: "bb housekeeping giant-thread-summary <threadId>" },
    ],
    async run(argv: string[], _ctx: unknown) {
      return executeHousekeepingCli(argv, engine);
    },
  });

  // 5. Register background schedules (engine checks enabled state per run)
  bb.background.schedule("threads-delete-archived", currentConfig.modules["threads.deleteArchived"]?.schedule || "0 * * * *", async () => {
    try {
      await engine.runModule("threads.deleteArchived");
    } catch (err) {
      bb.log.error(`[housekeeping] Scheduled threads.deleteArchived failed: ${String(err)}`);
    }
  });

  bb.background.schedule("threads-cold-store", currentConfig.modules["threads.coldStore"]?.schedule || "15 * * * *", async () => {
    try {
      await engine.runModule("threads.coldStore");
    } catch (err) {
      bb.log.error(`[housekeeping] Scheduled threads.coldStore failed: ${String(err)}`);
    }
  });

  bb.background.schedule("storage-native-rescan", currentConfig.modules["storage.native"]?.rescan || "0 4 * * *", async () => {
    try {
      await engine.runModule("storage.native");
    } catch (err) {
      bb.log.error(`[housekeeping] Scheduled storage.native failed: ${String(err)}`);
    }
  });

  bb.background.schedule("report-health", currentConfig.modules["report.health"]?.schedule || "0 8 * * *", async () => {
    try {
      await engine.runModule("report.health");
    } catch (err) {
      bb.log.error(`[housekeeping] Scheduled report.health failed: ${String(err)}`);
    }
  });

  bb.background.schedule("threads-archive-idle", currentConfig.modules["threads.archiveIdle"]?.schedule || "0 2 * * *", async () => {
    try {
      await engine.runModule("threads.archiveIdle");
    } catch (err) {
      bb.log.error(`[housekeeping] Scheduled threads.archiveIdle failed: ${String(err)}`);
    }
  });

  bb.log.info("[housekeeping] Plugin initialized successfully.");
}

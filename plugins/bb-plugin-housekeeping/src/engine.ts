import type {
  HousekeepingConfig,
  ModuleExecutionResult,
  OverallStatus,
  JournalEntry,
  BackupCheckResult,
} from "./types.js";
import { JournalStore, type SqliteDb } from "./db.js";
import { runThreadsDeleteArchived, type SdkThreadsApi } from "./modules/threads-delete-archived.js";
import { runThreadsColdStore, type ColdStoreCliRunner } from "./modules/threads-cold-store.js";
import { runThreadsArchiveIdle } from "./modules/threads-archive-idle.js";
import { runReportHealth, type HealthReportOutput } from "./modules/report-health.js";
import { runStorageNative, type StorageRetentionRpcApi } from "./modules/storage-native.js";
import { runStorageHeavyArtifacts } from "./modules/storage-heavy-artifacts.js";
import { runHostTmp } from "./modules/host-tmp.js";
import { runHostProviderSessions } from "./modules/host-provider-sessions.js";
import { runGitCopies } from "./modules/git-copies.js";
import { generateGiantThreadSummary, type GiantThreadSummaryResult } from "./modules/giant-thread-summary.js";
import type { ThreadProtectionProvider } from "./protection.js";
import { SdkThreadEventReader, type ThreadEventReader } from "./thread-events.js";

export interface HousekeepingEngineDeps {
  config: HousekeepingConfig;
  db: SqliteDb;
  sdkThreads: SdkThreadsApi;
  pluginsApi?: StorageRetentionRpcApi;
  dataDir?: string;
  nowMs?: () => number;
  eventReader?: ThreadEventReader;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
  mockBackupCheck?: () => BackupCheckResult | Promise<BackupCheckResult>;
  coldStoreCliRunner?: ColdStoreCliRunner;
  protectionProvider?: ThreadProtectionProvider;
  hasProcessInDir?: (dirPath: string) => boolean | null | Promise<boolean | null>;
  hasBbEnvironmentInDir?: (dirPath: string) => boolean | Promise<boolean>;
  isProjectManagedByOrchestrator?: (projectId: string) => boolean | Promise<boolean>;
  checkWorktreeClean?: (threadId: string, thread: Record<string, unknown>) => Promise<boolean>;
  listProjectWorktrees?: (projectId: string, projectConfig: { baseBranch?: string; protectedBranches?: string[]; idleDays?: number }) => Promise<Array<{ path: string; branch: string; isClean: boolean; isMerged?: boolean; idleMs: number }>>;
  removeProjectWorktree?: (projectId: string, worktree: { path: string; branch: string }, projectConfig: { baseBranch?: string; protectedBranches?: string[]; idleDays?: number }) => Promise<void>;
}

export interface RunModuleOptions {
  /** Report-only pass: no archive/delete/file removal; still honours switches. */
  dryRun?: boolean;
  forceApply?: boolean;
  /** `report --module M`: dry-run that bypasses `enabled` switches (§9). */
  diagnostic?: boolean;
}

export class HousekeepingEngine {
  private deps: HousekeepingEngineDeps;
  private journal: JournalStore;
  private config: HousekeepingConfig;
  private eventReader: ThreadEventReader;
  private lastRunAt: string | null = null;
  private lastRunStatus: string | null = null;
  private moduleResults: Map<string, ModuleExecutionResult> = new Map();

  constructor(deps: HousekeepingEngineDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.journal = new JournalStore(deps.db);
    this.journal.init();
    this.eventReader = deps.eventReader ?? new SdkThreadEventReader(deps.sdkThreads);
  }

  public updateConfig(newConfig: HousekeepingConfig): void {
    this.config = newConfig;
  }

  public updateProtectionProvider(provider: ThreadProtectionProvider): void {
    this.deps.protectionProvider = provider;
  }

  public getConfig(): HousekeepingConfig {
    return this.config;
  }

  public getJournal(): JournalStore {
    return this.journal;
  }

  public getStatus(): OverallStatus {
    const modules: OverallStatus["modules"] = {};
    for (const [name, modCfg] of Object.entries(this.config.modules)) {
      modules[name] = {
        enabled: modCfg.enabled,
        mode: "mode" in modCfg ? (modCfg.mode as "report" | "apply") : "report",
        schedule: "schedule" in modCfg ? (modCfg.schedule as string) : undefined,
        lastResult: this.moduleResults.get(name) ?? null,
      };
    }

    return {
      enabled: this.config.enabled,
      lastRunAt: this.lastRunAt,
      lastRunStatus: this.lastRunStatus,
      modules,
      recentJournalCount: this.journal.count(),
    };
  }

  /**
   * Runs one module.
   * - `diagnostic: true` is `report --module M` (§9): always dry-run and runs the
   *   module even when the module or the whole plugin is disabled; it can never
   *   switch to apply (`forceApply` is ignored).
   * - Any other call (`run`, `run --dry-run`, `report` without `--module`,
   *   schedules) honours `config.enabled` and `modules[M].enabled`.
   */
  public async runModule(
    moduleName: string,
    options?: RunModuleOptions,
  ): Promise<ModuleExecutionResult> {
    this.eventReader.clearCache?.();
    const now = this.deps.nowMs ? this.deps.nowMs() : Date.now();
    const diagnostic = options?.diagnostic === true;
    const modeOverride =
      diagnostic || options?.dryRun ? "report" : options?.forceApply ? "apply" : undefined;

    const modConfig = (this.config.modules as unknown as Record<string, { enabled?: boolean; mode?: "report" | "apply" }>)[moduleName];
    if (!modConfig) {
      return {
        module: moduleName,
        mode: modeOverride ?? "report",
        ranAt: new Date(now).toISOString(),
        status: "error",
        itemsExamined: 0,
        itemsActioned: 0,
        error: `Unknown module: ${moduleName}`,
      };
    }

    if (!this.config.enabled && !diagnostic) {
      const reason = "Housekeeping is disabled (config.enabled: false)";
      this.deps.log?.info(`[housekeeping] ${reason}`);
      return {
        module: moduleName,
        mode: modeOverride ?? modConfig.mode ?? "report",
        ranAt: new Date(now).toISOString(),
        status: "skipped",
        itemsExamined: 0,
        itemsActioned: 0,
        skippedReasons: { [reason]: 1 },
      };
    }

    if (!modConfig.enabled && !diagnostic) {
      const reason = `Module "${moduleName}" is disabled in configuration`;
      this.deps.log?.info(`[housekeeping] ${reason}`);
      return {
        module: moduleName,
        mode: modeOverride ?? modConfig.mode ?? "report",
        ranAt: new Date(now).toISOString(),
        status: "skipped",
        itemsExamined: 0,
        itemsActioned: 0,
        skippedReasons: { [reason]: 1 },
      };
    }

    let result: ModuleExecutionResult;

    switch (moduleName) {
      case "threads.deleteArchived":
        result = await runThreadsDeleteArchived(
          this.config,
          {
            sdkThreads: this.deps.sdkThreads,
            journal: this.journal,
            nowMs: this.deps.nowMs,
            log: this.deps.log,
            dataDir: this.deps.dataDir,
            mockBackupCheck: this.deps.mockBackupCheck,
            protectionProvider: this.deps.protectionProvider,
          },
          modeOverride,
        );
        break;

      case "threads.coldStore":
        result = await runThreadsColdStore(
          this.config,
          {
            sdkThreads: this.deps.sdkThreads,
            pluginsApi: this.deps.pluginsApi,
            journal: this.journal,
            nowMs: this.deps.nowMs,
            log: this.deps.log,
            dataDir: this.deps.dataDir,
            mockBackupCheck: this.deps.mockBackupCheck,
            protectionProvider: this.deps.protectionProvider,
            cliRunner: this.deps.coldStoreCliRunner,
          },
          modeOverride,
        );
        break;

      case "threads.archiveIdle":
        result = await runThreadsArchiveIdle(
          this.config,
          {
            sdkThreads: {
              list: (args) => this.deps.sdkThreads.list(args),
              get: (args) => this.deps.sdkThreads.get(args),
              archive: (args) => (this.deps.sdkThreads as never as { archive: (a: unknown) => Promise<unknown> }).archive(args),
              experimental_listDescendants: this.deps.sdkThreads.experimental_listDescendants
                ? (args) => this.deps.sdkThreads.experimental_listDescendants!(args)
                : undefined,
            },
            journal: this.journal,
            nowMs: this.deps.nowMs,
            log: this.deps.log,
            protectionProvider: this.deps.protectionProvider,
            eventReader: this.eventReader,
            checkWorktreeClean: this.deps.checkWorktreeClean,
          },
          modeOverride,
        );
        break;

      case "report.health": {
        const { result: r } = await runReportHealth(this.config, {
          sdkThreads: this.deps.sdkThreads,
          journal: this.journal,
          dataDir: this.deps.dataDir,
          nowMs: this.deps.nowMs,
          eventReader: this.eventReader,
        });
        result = r;
        break;
      }

      case "storage.native":
        result = await runStorageNative(
          this.config,
          {
            pluginsApi: this.deps.pluginsApi,
            journal: this.journal,
            nowMs: this.deps.nowMs,
            log: this.deps.log,
          },
          modeOverride,
        );
        break;

      case "storage.heavyArtifacts":
        result = await runStorageHeavyArtifacts(
          this.config,
          {
            journal: this.journal,
            nowMs: this.deps.nowMs,
            log: this.deps.log,
          },
          modeOverride,
        );
        break;

      case "host.tmp":
        result = await runHostTmp(
          this.config,
          {
            journal: this.journal,
            nowMs: this.deps.nowMs,
            hasProcessInDir: this.deps.hasProcessInDir,
            hasBbEnvironmentInDir: this.deps.hasBbEnvironmentInDir,
            log: this.deps.log,
          },
          modeOverride,
        );
        break;

      case "host.providerSessions":
        result = await runHostProviderSessions(
          this.config,
          {
            journal: this.journal,
            nowMs: this.deps.nowMs,
            log: this.deps.log,
          },
          modeOverride,
        );
        break;

      case "git.copies":
        result = await runGitCopies(
          this.config,
          {
            journal: this.journal,
            nowMs: this.deps.nowMs,
            isProjectManagedByOrchestrator: this.deps.isProjectManagedByOrchestrator,
            listProjectWorktrees: this.deps.listProjectWorktrees,
            removeProjectWorktree: this.deps.removeProjectWorktree,
            log: this.deps.log,
          },
          modeOverride,
        );
        break;

      default:
        throw new Error(`Unknown housekeeping module: "${moduleName}"`);
    }

    this.moduleResults.set(moduleName, result);
    this.lastRunAt = new Date(now).toISOString();
    this.lastRunStatus = result.status;
    return result;
  }

  /**
   * Runs every enabled module (`report` without `--module`, `run`). With
   * `config.enabled: false` no module runs at all (§9).
   */
  public async runAll(options?: { dryRun?: boolean; forceApply?: boolean }): Promise<ModuleExecutionResult[]> {
    const results: ModuleExecutionResult[] = [];
    if (!this.config.enabled) {
      this.deps.log?.info("[housekeeping] Housekeeping is disabled (config.enabled: false); no module runs");
      return results;
    }
    const orderedModules = [
      "threads.coldStore",
      "threads.deleteArchived",
      "threads.archiveIdle",
      "report.health",
      "storage.native",
      "storage.heavyArtifacts",
      "host.tmp",
      "host.providerSessions",
      "git.copies",
    ];

    for (const name of orderedModules) {
      const modCfg = this.config.modules[name as keyof HousekeepingConfig["modules"]];
      if (modCfg && modCfg.enabled) {
        const res = await this.runModule(name, { dryRun: options?.dryRun, forceApply: options?.forceApply });
        results.push(res);
      }
    }

    return results;
  }

  public async getHealthReport(): Promise<HealthReportOutput> {
    this.eventReader.clearCache?.();
    const { data } = await runReportHealth(this.config, {
      sdkThreads: this.deps.sdkThreads,
      journal: this.journal,
      dataDir: this.deps.dataDir,
      nowMs: this.deps.nowMs,
      eventReader: this.eventReader,
    });
    return data;
  }

  public async getGiantThreadSummary(threadId: string): Promise<GiantThreadSummaryResult> {
    this.eventReader.clearCache?.();
    return generateGiantThreadSummary(threadId, {
      sdkThreads: this.deps.sdkThreads,
      eventReader: this.eventReader,
    });
  }
}

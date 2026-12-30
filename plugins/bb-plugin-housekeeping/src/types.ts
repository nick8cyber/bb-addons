export type ModuleMode = "report" | "apply";

export interface ProtectConfig {
  threads: string[];
  projects: string[];
  automationTargets: boolean;
  orchestratorRescue: boolean;
  orchestratorRescueColdStoreGraceDays?: number;
}

export interface BackupCheckConfig {
  enabled: boolean;
  maxAgeHours: number;
  minFreeDiskGb: number;
  service?: string;
  command?: string;
}

export interface ThreadsDeleteArchivedConfig {
  enabled: boolean;
  mode: ModuleMode;
  afterDays: number;
  hiddenAfterDays?: number;
  perProject: Record<string, number>;
  maxPerRun: number;
  schedule: string;
}

export interface ThreadsColdStoreConfig {
  enabled: boolean;
  mode: ModuleMode;
  afterDays: number;
  hiddenAfterDays?: number;
  perProject: Record<string, number>;
  maxPerRun: number;
  maxMoving: number;
  coldDeleteAfterDays: number | null;
  schedule: string;
}

export interface ArchiveHiddenSubagentsConfig {
  enabled: boolean;
  afterDays: number;
  origins: string[];
}

export interface ThreadsArchiveIdleConfig {
  enabled: boolean;
  mode?: ModuleMode;
  idleDays: number;
  schedule: string;
  /**
   * Opt-in archiving of idle hidden root threads (§6.2). Default `false`: root
   * threads are never archived. `true` adds hidden roots only; a thread whose
   * `visibility` is not `"hidden"` is never selected or archived at any value.
   */
  archiveRootThreads?: boolean;
  archiveHiddenSubagents?: ArchiveHiddenSubagentsConfig;
}

export interface GitCopiesConfig {
  enabled: boolean;
  mode?: ModuleMode;
  projects: Record<string, { baseBranch?: string; protectedBranches?: string[]; idleDays?: number }>;
  idleDays: number;
}

export interface StorageNativeConfig {
  enabled: boolean;
  mode: ModuleMode;
  deleteStorageOnArchive: boolean;
  rescan: string;
}

export interface StorageHeavyArtifactsConfig {
  enabled: boolean;
  mode: ModuleMode;
  idleDays: number;
  minFileMb: number;
  directories?: string[];
  fileExtensions?: string[];
}

export interface HostTmpConfig {
  enabled: boolean;
  mode: ModuleMode;
  ageDays: number;
  protectedNames?: string[];
}

export interface HostProviderSessionsConfig {
  enabled: boolean;
  mode: ModuleMode;
  ageDays: number;
  providers: string[];
}

export interface ReportHealthConfig {
  enabled: boolean;
  heavyThreadEvents: number;
  schedule?: string;
}

export interface ModulesConfig {
  "threads.deleteArchived": ThreadsDeleteArchivedConfig;
  "threads.coldStore": ThreadsColdStoreConfig;
  "threads.archiveIdle": ThreadsArchiveIdleConfig;
  "git.copies": GitCopiesConfig;
  "storage.native": StorageNativeConfig;
  "storage.heavyArtifacts": StorageHeavyArtifactsConfig;
  "host.tmp": HostTmpConfig;
  "host.providerSessions": HostProviderSessionsConfig;
  "report.health": ReportHealthConfig;
}

export interface HousekeepingConfig {
  enabled: boolean;
  protect: ProtectConfig;
  backupCheck: BackupCheckConfig | null;
  modules: ModulesConfig;
  machines: Record<string, Partial<ModulesConfig>>;
}

export type VetoAction = "delete" | "archive" | "cold-store";

export interface VetoCheckInput {
  threadId: string;
  projectId?: string | null;
  status?: string | null;
  visibility?: string | null;
  lifecycleOwnerThreadId?: string | null;
  pinnedAt?: string | number | null;
  pinned?: boolean | null;
  archivedAt?: string | number | null;
  deletedAt?: string | number | null;
  updatedAt?: string | number | null;
  parentThreadId?: string | null;
  eventCount?: number | null;
  originPluginId?: string | null;
  isAutomationTarget?: boolean;
  isDutyThread?: boolean;
  hasOrchestratorRescue?: boolean;
  orchestratorRescueRecordedAt?: number | null;
}

export interface VetoEvaluation {
  allowed: boolean;
  vetoReason?: string;
  matchedRule?: string;
}

export interface TreeEvaluation {
  rootThreadId: string;
  threadIds: string[];
  eligibleForDeletion: boolean;
  vetoReasons: Array<{ threadId: string; reason: string }>;
  oldestArchivedAt?: number;
  newestArchivedAt?: number;
  thresholdDays: number;
  hiddenThresholdDays?: number;
}

export interface BackupCheckResult {
  ok: boolean;
  reasons: string[];
  backupAgeHours?: number;
  freeDiskGb?: number;
  lastBackupTimestamp?: string;
  localDbCopyBlocked?: boolean;
}

export interface JournalEntry {
  id?: number;
  timestamp: string;
  module: string;
  mode: ModuleMode;
  action: "report" | "delete" | "archive" | "clean" | "skip" | "error" | "cold-store" | "cold-delete";
  targetId: string;
  targetType: "thread" | "thread_tree" | "directory" | "file" | "branch" | "session" | "storage";
  sizeBytes?: number | null;
  details?: string | null;
  status: "ok" | "skipped" | "failed";
  reason?: string | null;
}

/** Machine-readable protection polling result of `threads.archiveIdle` (§9). */
export interface ProtectionReport {
  checked: { automations: boolean; orchestrator: boolean };
  unavailable: string[];
  /** Non-blocking issues, e.g. an extra unreadable script file (§8). */
  warnings: string[];
}

export interface CandidatePreviewEntry {
  threadId: string;
  visibility: string | null;
  archivedAt: string | number | null;
  kind: "root" | "subagent";
}

/** Machine-readable candidate counters of `threads.archiveIdle` (§9). */
export interface CandidateReport {
  total: number;
  byVisibility: { hidden: number; visible: number; unknown: number };
  nonHidden: number;
  preview: CandidatePreviewEntry[];
}

export interface ModuleExecutionResult {
  module: string;
  mode: ModuleMode;
  ranAt: string;
  status: "ok" | "skipped" | "error";
  itemsExamined: number;
  itemsActioned: number;
  bytesFreed?: number;
  skippedReasons?: Record<string, number>;
  error?: string;
  protection?: ProtectionReport;
  candidateReport?: CandidateReport;
}

export interface OverallStatus {
  enabled: boolean;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  modules: Record<string, {
    enabled: boolean;
    mode: ModuleMode;
    schedule?: string;
    lastResult?: ModuleExecutionResult | null;
  }>;
  recentJournalCount: number;
}

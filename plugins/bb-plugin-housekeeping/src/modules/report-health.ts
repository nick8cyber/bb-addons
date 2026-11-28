import { stat, statfs } from "node:fs/promises";
import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { listAllThreads } from "../thread-utils.js";

export interface HealthReportDeps {
  sdkThreads: {
    list(args?: { archived?: boolean; includeHidden?: boolean; limit?: number; offset?: number }): Promise<Array<Record<string, unknown>>>;
  };
  journal: JournalStore;
  dataDir?: string;
  nowMs?: () => number;
  mockDiskStats?: { totalBytes: number; freeBytes: number };
  mockDbStats?: { dbSizeBytes: number; walSizeBytes: number; freePages: number };
}

export interface HealthReportOutput {
  timestamp: string;
  database: {
    bbDbSizeBytes?: number;
    walSizeBytes?: number;
    freePages?: number;
    totalThreads: number;
    archivedThreads: number;
    activeThreads: number;
    estimatedArchivedEventPercent?: number;
  };
  disk: {
    freeGb: number;
    totalGb: number;
    usedPercent: number;
  };
  giantThreads: Array<{
    threadId: string;
    title?: string;
    status: string;
    eventCount: number;
    isProtected: boolean;
    recommendation: string;
  }>;
}

export async function runReportHealth(
  config: HousekeepingConfig,
  deps: HealthReportDeps,
): Promise<{ result: ModuleExecutionResult; data: HealthReportOutput }> {
  const modConfig = config.modules["report.health"];
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const heavyThreshold = modConfig.heavyThreadEvents || 25000;

  const result: ModuleExecutionResult = {
    module: "report.health",
    mode: "report",
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
  };

  // 1. Database filesystem check
  let dbSizeBytes = deps.mockDbStats?.dbSizeBytes;
  let walSizeBytes = deps.mockDbStats?.walSizeBytes;
  const freePages = deps.mockDbStats?.freePages;

  if (dbSizeBytes === undefined) {
    const dataDir = deps.dataDir ?? (process.env.HOME ? `${process.env.HOME}/.bb` : "");
    const dbPath = `${dataDir}/bb.db`;
    const walPath = `${dataDir}/bb.db-wal`;
    try {
      dbSizeBytes = (await stat(dbPath)).size;
    } catch {}
    try {
      walSizeBytes = (await stat(walPath)).size;
    } catch {}
  }

  // 2. Disk space
  let freeGb = 0;
  let totalGb = 0;
  let usedPercent = 0;

  if (deps.mockDiskStats) {
    freeGb = deps.mockDiskStats.freeBytes / (1024 * 1024 * 1024);
    totalGb = deps.mockDiskStats.totalBytes / (1024 * 1024 * 1024);
    usedPercent = totalGb > 0 ? ((totalGb - freeGb) / totalGb) * 100 : 0;
  } else {
    try {
      const targetDir = deps.dataDir ?? (process.env.HOME ? `${process.env.HOME}/.bb` : "/tmp");
      let stats;
      try {
        stats = await statfs(targetDir);
      } catch {
        stats = await statfs("/tmp");
      }
      freeGb = (Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024 * 1024);
      totalGb = (Number(stats.blocks) * Number(stats.bsize)) / (1024 * 1024 * 1024);
      usedPercent = totalGb > 0 ? ((totalGb - freeGb) / totalGb) * 100 : 0;
    } catch {}
  }

  // 3. Threads inspection
  let allArchived: Array<Record<string, unknown>> = [];
  let allActive: Array<Record<string, unknown>> = [];

  try {
    const [archived, active] = await Promise.all([
      listAllThreads(deps.sdkThreads, { archived: true, includeHidden: true }),
      listAllThreads(deps.sdkThreads, { archived: false, includeHidden: true }),
    ]);
    allArchived = archived;
    allActive = active;
  } catch (err) {
    result.status = "error";
    result.error = String(err);
  }

  const allThreads = [...allArchived, ...allActive];
  result.itemsExamined = allThreads.length;

  const giantThreads: HealthReportOutput["giantThreads"] = [];

  for (const t of allThreads) {
    const events = typeof t.eventCount === "number" ? t.eventCount : 0;
    if (events >= heavyThreshold) {
      const threadId = String(t.id ?? t.threadId);
      const isArchived = Boolean(t.archivedAt);
      giantThreads.push({
        threadId,
        title: typeof t.title === "string" ? t.title : undefined,
        status: String(t.status ?? (isArchived ? "archived" : "idle")),
        eventCount: events,
        isProtected: true, // VETO protected: never automatically touched
        recommendation: isArchived
          ? "Archived giant thread: inspect or retain per policy"
          : "Live coordinator/giant thread: automatic archiving/deletion FORBIDDEN (VETO). Use `bb housekeeping giant-thread-summary <id>` for manual handoff by owner",
      });
    }
  }

  result.itemsActioned = giantThreads.length;

  const totalCount = allThreads.length;
  const archivedCount = allArchived.length;
  const activeCount = allActive.length;
  const eventCountOf = (thread: Record<string, unknown>) => (typeof thread.eventCount === "number" ? thread.eventCount : 0);
  const totalEvents = allThreads.reduce((sum, thread) => sum + eventCountOf(thread), 0);
  const archivedEvents = allArchived.reduce((sum, thread) => sum + eventCountOf(thread), 0);
  const estimatedArchivedEventPercent = totalEvents > 0 ? Math.round((archivedEvents / totalEvents) * 1000) / 10 : undefined;

  const data: HealthReportOutput = {
    timestamp: new Date(nowMs).toISOString(),
    database: {
      bbDbSizeBytes: dbSizeBytes,
      walSizeBytes: walSizeBytes,
      freePages,
      totalThreads: totalCount,
      archivedThreads: archivedCount,
      activeThreads: activeCount,
      estimatedArchivedEventPercent,
    },
    disk: {
      freeGb: Math.round(freeGb * 100) / 100,
      totalGb: Math.round(totalGb * 100) / 100,
      usedPercent: Math.round(usedPercent * 10) / 10,
    },
    giantThreads,
  };

  deps.journal.record({
    timestamp: new Date(nowMs).toISOString(),
    module: "report.health",
    mode: "report",
    action: "report",
    targetId: "system",
    targetType: "thread",
    details: JSON.stringify({
      giantThreadsCount: giantThreads.length,
      freeDiskGb: data.disk.freeGb,
      totalThreads: totalCount,
    }),
    status: "ok",
    reason: `Health report completed: ${giantThreads.length} heavy threads (> ${heavyThreshold} events)`,
  });

  return { result, data };
}

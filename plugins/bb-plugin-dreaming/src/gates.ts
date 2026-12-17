import type Database from "better-sqlite3";
import { parseClockMinutes, type DreamingSettings } from "./settings.js";
import {
  appendDiary,
  getLastSuccessfulFullRun,
  getRunningRunRow,
  insertSkippedRun,
  listSynthThreadIds,
  recoverStaleLocks,
  tryAcquireRunLock,
} from "./store.js";

export const DREAM_SWEEP_CRON = "*/15 * * * *";
const MAX_THREADS_PER_PROJECT = 2000;
const THREAD_PAGE_LIMIT = 200;

export interface GateThreadInfo {
  id: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  parentThreadId: string | null;
  originPluginId: string | null;
}

export interface GateSnapshot {
  time: {
    open: boolean;
    lastSuccessAt: number | null;
    hoursSince: number | null;
  };
  activity: {
    open: boolean;
    newThreads: number;
    distinctDays: number;
  };
  quiet: {
    open: boolean;
    inWindow: boolean;
    runningThreads: number;
    lastActivityAt: number | null;
  };
  open: boolean;
}

export interface GateEvaluationResult {
  snapshot: GateSnapshot;
  projectThreads: GateThreadInfo[];
  newThreadsList: GateThreadInfo[];
}

export interface ThreadsGateApi {
  list(args: {
    projectId: string;
    archived: boolean;
    includeHidden: boolean;
    limit: number;
    offset: number;
  }): Promise<GateThreadInfo[]>;
  listRunning(): Promise<Array<{ id: string; hostId: string | null }>>;
}

export interface EvaluateGatesDeps {
  db: Database.Database;
  settings: DreamingSettings;
  threads: ThreadsGateApi;
}

export function isLocalTimeInWindow(nowMs: number, windowStart: string, windowEnd: string): boolean {
  const startMin = parseClockMinutes(windowStart);
  const endMin = parseClockMinutes(windowEnd);
  if (startMin === null || endMin === null) return false;
  if (startMin === endMin) return false;

  const d = new Date(nowMs);
  const currentMin = d.getHours() * 60 + d.getMinutes();

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Crosses midnight, e.g. 23:00 -> 03:00
  return currentMin >= startMin || currentMin < endMin;
}

function localCalendarDayKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export async function listProjectThreadsForGates(
  threadsApi: ThreadsGateApi,
  projectId: string,
  synthThreadIds: ReadonlySet<string>,
): Promise<GateThreadInfo[]> {
  const byId = new Map<string, GateThreadInfo>();

  for (const archived of [false, true]) {
    let offset = 0;
    while (byId.size < MAX_THREADS_PER_PROJECT) {
      const remaining = MAX_THREADS_PER_PROJECT - byId.size;
      const limit = Math.min(THREAD_PAGE_LIMIT, remaining);
      const page = await threadsApi.list({
        projectId,
        archived,
        includeHidden: true,
        limit,
        offset,
      });
      if (!Array.isArray(page) || page.length === 0) break;

      for (const item of page) {
        if (item.originPluginId === "dreaming" || synthThreadIds.has(item.id)) {
          continue;
        }
        if (!byId.has(item.id)) {
          byId.set(item.id, item);
          if (byId.size >= MAX_THREADS_PER_PROJECT) break;
        }
      }

      if (page.length < limit) break;
      offset += page.length;
    }
  }

  return [...byId.values()];
}

/**
 * Evaluates Time, Activity, and Quiet & Window gates for a project (§6.2).
 */
export async function evaluateGates(
  projectId: string,
  now: number,
  deps: EvaluateGatesDeps,
): Promise<GateEvaluationResult> {
  const { db, settings, threads } = deps;
  const lastRun = getLastSuccessfulFullRun(db, projectId);
  const lastSuccessAt = lastRun?.finished_at ?? null;
  const synthThreadIds = listSynthThreadIds(db);

  // 1. Time Gate
  const hoursSince = lastSuccessAt === null ? null : (now - lastSuccessAt) / 3_600_000;
  const timeOpen = lastSuccessAt === null || (hoursSince !== null && hoursSince >= settings.timeGateHours);

  // 2. Activity Gate
  const projectThreads = await listProjectThreadsForGates(threads, projectId, synthThreadIds);
  const sinceMs = lastSuccessAt ?? now - settings.timeGateHours * 3_600_000;
  const newThreadsList = projectThreads.filter((t) => t.createdAt >= sinceMs);
  const daySet = new Set<string>();
  for (const t of newThreadsList) {
    daySet.add(localCalendarDayKey(t.createdAt));
  }
  const newThreads = newThreadsList.length;
  const distinctDays = daySet.size;
  const activityOpen =
    newThreads >= settings.activityMinThreads && distinctDays >= settings.activityMinDays;

  // 3. Quiet & Window Gate
  const inWindow = isLocalTimeInWindow(now, settings.windowStart, settings.windowEnd);
  const runningList = await threads.listRunning();
  const projectThreadIdSet = new Set(projectThreads.map((t) => t.id));
  const runningThreads = runningList.filter(
    (r) => projectThreadIdSet.has(r.id) && !synthThreadIds.has(r.id),
  ).length;

  let lastActivityAt: number | null = null;
  for (const t of projectThreads) {
    if (lastActivityAt === null || t.updatedAt > lastActivityAt) {
      lastActivityAt = t.updatedAt;
    }
  }

  const quietElapsedOk =
    lastActivityAt === null || now - lastActivityAt >= settings.quietMinutes * 60_000;
  const quietOpen = inWindow && runningThreads === 0 && quietElapsedOk;

  const snapshot: GateSnapshot = {
    time: { open: timeOpen, lastSuccessAt, hoursSince },
    activity: { open: activityOpen, newThreads, distinctDays },
    quiet: { open: quietOpen, inWindow, runningThreads, lastActivityAt },
    open: timeOpen && activityOpen && quietOpen,
  };

  return { snapshot, projectThreads, newThreadsList };
}

/**
 * Selects the eligible project with the oldest last successful full run (never-run first) (§6.3 p.1).
 */
export function selectScheduledProject(
  candidates: ReadonlyArray<{ projectId: string; snapshot: GateSnapshot }>,
): { projectId: string; snapshot: GateSnapshot } | null {
  const openOnes = candidates.filter((c) => c.snapshot.open);
  if (openOnes.length === 0) return null;

  openOnes.sort((a, b) => {
    const ta = a.snapshot.time.lastSuccessAt;
    const tb = b.snapshot.time.lastSuccessAt;
    if (ta === null && tb === null) return a.projectId.localeCompare(b.projectId);
    if (ta === null) return -1;
    if (tb === null) return 1;
    if (ta !== tb) return ta - tb;
    return a.projectId.localeCompare(b.projectId);
  });

  return openOnes[0];
}

export interface ScheduledSweepTickDeps {
  db: Database.Database;
  loadSettings: () => Promise<DreamingSettings>;
  listAllProjectIds: () => Promise<string[]>;
  threads: ThreadsGateApi;
  onStaleRecovered?: (recovered: Array<{ runId: number; synthThreadId: string | null }>) => Promise<void>;
  executeLockedRun: (args: {
    runId: number;
    projectId: string;
    settings: DreamingSettings;
    newThreadsList: GateThreadInfo[];
  }) => Promise<void>;
  nowFn?: () => number;
}

export type ScheduledSweepTickResult =
  | { status: "disabled" }
  | { status: "skipped"; skipReason: "gates-closed" | "locked"; runId?: number; snapshots?: Record<string, GateSnapshot> }
  | { status: "started"; runId: number; projectId: string };

/**
 * Executes one tick of the `dream-sweep` cron schedule (§6.1–§6.3).
 * When `scheduleEnabled === false`, returns immediately without touching DB or SDK.
 */
export async function runScheduledSweepTick(
  deps: ScheduledSweepTickDeps,
): Promise<ScheduledSweepTickResult> {
  const settings = await deps.loadSettings();
  if (!settings.scheduleEnabled) {
    return { status: "disabled" };
  }

  const now = (deps.nowFn ?? Date.now)();
  const maxAgeMs = (settings.synthTimeoutMinutes + 15) * 60_000;
  const recovered = recoverStaleLocks(deps.db, maxAgeMs, now);
  if (recovered.length > 0 && deps.onStaleRecovered) {
    await deps.onStaleRecovered(recovered);
  }

  // Fast check if a run is already holding the single-flight lock
  if (getRunningRunRow(deps.db) !== null) {
    return { status: "skipped", skipReason: "locked" };
  }

  const projectIds =
    settings.projectIds.length > 0 ? settings.projectIds : await deps.listAllProjectIds();
  if (projectIds.length === 0) {
    return { status: "skipped", skipReason: "gates-closed", snapshots: {} };
  }

  const evaluated: Array<{
    projectId: string;
    snapshot: GateSnapshot;
    newThreadsList: GateThreadInfo[];
  }> = [];
  const snapshots: Record<string, GateSnapshot> = {};

  for (const pid of projectIds) {
    const res = await evaluateGates(pid, now, {
      db: deps.db,
      settings,
      threads: deps.threads,
    });
    evaluated.push({ projectId: pid, snapshot: res.snapshot, newThreadsList: res.newThreadsList });
    snapshots[pid] = res.snapshot;
  }

  const chosen = selectScheduledProject(evaluated);
  if (!chosen) {
    const first = evaluated[0];
    const runId = insertSkippedRun(deps.db, {
      projectId: first.projectId,
      trigger: "schedule",
      mode: "full",
      applyMode: settings.applyMode,
      skipReason: "gates-closed",
      gatesJson: JSON.stringify(first.snapshot),
      now,
    });
    appendDiary(deps.db, {
      runId,
      event: "run-skipped",
      level: "info",
      message: `Scheduled tick skipped: gates closed for ${evaluated.length} project(s)`,
      data: { skipReason: "gates-closed", projectId: first.projectId },
      createdAt: now,
    });
    return { status: "skipped", skipReason: "gates-closed", runId, snapshots };
  }

  const chosenEval = evaluated.find((e) => e.projectId === chosen.projectId)!;
  const lock = tryAcquireRunLock(deps.db, {
    projectId: chosen.projectId,
    trigger: "schedule",
    mode: "full",
    applyMode: settings.applyMode,
    gatesJson: JSON.stringify(chosen.snapshot),
    startedAt: now,
  });

  if (!lock.ok) {
    return { status: "skipped", skipReason: "locked" };
  }

  await deps.executeLockedRun({
    runId: lock.runId,
    projectId: chosen.projectId,
    settings,
    newThreadsList: chosenEval.newThreadsList,
  });

  return { status: "started", runId: lock.runId, projectId: chosen.projectId };
}

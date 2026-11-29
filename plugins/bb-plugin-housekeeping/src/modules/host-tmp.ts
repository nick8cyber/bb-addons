import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { getNewestMtimeMs as getNewestMtimeMsAsync, listDir, pathExists, removePath } from "../fs-utils.js";

export interface HostTmpDeps {
  tmpDir?: string;
  journal: JournalStore;
  nowMs?: () => number;
  hasProcessInDir?: (dirPath: string) => boolean | null | Promise<boolean | null>;
  hasBbEnvironmentInDir?: (dirPath: string) => boolean | Promise<boolean>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

const DEFAULT_PROTECTED_NAMES = new Set([
  ".X11-unix",
  ".ICE-unix",
  ".Test-unix",
  ".font-unix",
  "systemd-private*",
]);

function matchesProtectedName(name: string, patterns: Set<string>): boolean {
  if (patterns.has(name)) return true;
  for (const pattern of patterns) {
    if (pattern.endsWith("*") && name.startsWith(pattern.slice(0, -1))) return true;
    if (pattern.startsWith("*") && name.endsWith(pattern.slice(1))) return true;
    if (pattern.includes("*")) {
      const parts = pattern.split("*");
      if (parts.length === 2 && name.startsWith(parts[0]) && name.endsWith(parts[1])) return true;
    }
  }
  return false;
}

/**
 * §5.3: Age MUST be evaluated by the most recent file/subfolder inside,
 * not the top-level directory timestamp (incident 25.11).
 */
export async function getNewestMtimeMs(dirPath: string, maxDepth: number = 3): Promise<number> {
  return getNewestMtimeMsAsync(dirPath, maxDepth);
}

export async function runHostTmp(
  config: HousekeepingConfig,
  deps: HostTmpDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["host.tmp"];
  const mode = modeOverride ?? modConfig.mode;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const ageMs = (modConfig.ageDays || 7) * 24 * 60 * 60 * 1000;
  const tmpDir = deps.tmpDir ?? "/tmp";

  const result: ModuleExecutionResult = {
    module: "host.tmp",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    skippedReasons: {},
  };

  const recordSkipReason = (reason: string) => {
    result.skippedReasons![reason] = (result.skippedReasons![reason] ?? 0) + 1;
  };

  if (mode === "apply" && (!deps.hasProcessInDir || !deps.hasBbEnvironmentInDir)) {
    result.status = "skipped";
    result.error = "Protective host inspection callbacks are unavailable; refusing tmp apply";
    recordSkipReason(result.error);
    return result;
  }

  if (!(await pathExists(tmpDir))) {
    result.status = "skipped";
    return result;
  }

  let entries: string[] = [];
  try {
    entries = await listDir(tmpDir);
  } catch (err) {
    result.status = "error";
    result.error = String(err);
    return result;
  }

  const protectedSet = new Set([
    ...DEFAULT_PROTECTED_NAMES,
    ...(modConfig.protectedNames ?? []),
  ]);

  const maxPerRun = 100;

  for (const entry of entries) {
    result.itemsExamined++;
    await new Promise((resolve) => setTimeout(resolve, 0));

    if (matchesProtectedName(entry, protectedSet)) {
      recordSkipReason("Protected system directory/socket");
      continue;
    }

    if (result.itemsActioned >= maxPerRun) {
      recordSkipReason(`maxPerRun cap reached (${maxPerRun})`);
      continue;
    }

    const itemPath = join(tmpDir, entry);
    let itemStat;
    try {
      itemStat = await lstat(itemPath);
    } catch {
      continue;
    }

    let newestMtime: number;
    try {
      newestMtime = itemStat.isDirectory() ? await getNewestMtimeMs(itemPath) : itemStat.mtimeMs;
    } catch {
      recordSkipReason("Unable to inspect newest file age");
      continue;
    }
    const age = nowMs - newestMtime;
    if (age < ageMs) {
      recordSkipReason(`Recent activity inside (< ${modConfig.ageDays}d)`);
      continue;
    }

    if (deps.hasBbEnvironmentInDir && (await deps.hasBbEnvironmentInDir(itemPath))) {
      recordSkipReason("BB environment present inside");
      continue;
    }

    if (deps.hasProcessInDir) {
      const hasProcess = await deps.hasProcessInDir(itemPath);
      if (hasProcess !== false) {
        recordSkipReason(hasProcess === null ? "Process inspection unavailable" : "Active process is running with cwd inside");
        continue;
      }
    }

    result.itemsActioned++;
    if (mode === "report") {
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "host.tmp",
        mode: "report",
        action: "report",
        targetId: itemPath,
        targetType: "directory",
        status: "ok",
        reason: `Eligible for tmp pruning (age > ${modConfig.ageDays}d)`,
      });
    } else {
      try {
        // Pre-removal re-check (§5.2, §5.5)
        const recheckStat = await lstat(itemPath);
        if (nowMs - recheckStat.mtimeMs < ageMs) {
          recordSkipReason("Entry touched right before deletion");
          continue;
        }
        if (deps.hasProcessInDir) {
          const recheckProc = await deps.hasProcessInDir(itemPath);
          if (recheckProc !== false) {
            recordSkipReason("Process became active during deletion pre-check");
            continue;
          }
        }

        await removePath(itemPath);
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "host.tmp",
          mode: "apply",
          action: "clean",
          targetId: itemPath,
          targetType: "directory",
          status: "ok",
          reason: `Pruned stale tmp entry (age > ${modConfig.ageDays}d)`,
        });
      } catch (rmErr) {
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "host.tmp",
          mode: "apply",
          action: "clean",
          targetId: itemPath,
          targetType: "directory",
          status: "failed",
          reason: String(rmErr),
        });
      }
    }
  }

  return result;
}

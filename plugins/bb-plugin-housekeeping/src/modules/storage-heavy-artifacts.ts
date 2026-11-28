import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { getNewestMtimeMs, listDir, pathExists, removePath } from "../fs-utils.js";

export interface HeavyArtifactsDeps {
  threadStorageRoot?: string;
  journal: JournalStore;
  nowMs?: () => number;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

const REBUILDABLE_DIRS = new Set([
  "venv",
  ".venv",
  "env",
  ".env",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  "target",
  "dist",
  "build",
]);

const LARGE_EXTENSIONS = new Set([".tar", ".gz", ".zip", ".db", ".sqlite", ".bak", ".dump", ".bin", ".iso"]);

export async function runStorageHeavyArtifacts(
  config: HousekeepingConfig,
  deps: HeavyArtifactsDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["storage.heavyArtifacts"];
  const mode = modeOverride ?? modConfig.mode;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const idleMs = (modConfig.idleDays || 14) * 24 * 60 * 60 * 1000;
  const minFileBytes = (modConfig.minFileMb || 50) * 1024 * 1024;

  const result: ModuleExecutionResult = {
    module: "storage.heavyArtifacts",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    bytesFreed: 0,
  };

  const root =
    deps.threadStorageRoot ??
    (process.env.HOME ? join(process.env.HOME, ".bb", "thread-storage") : join(homedir(), ".bb", "thread-storage"));

  if (!(await pathExists(root))) {
    result.status = "skipped";
    return result;
  }

  let threadDirs: string[] = [];
  try {
    threadDirs = await listDir(root);
  } catch (err) {
    result.status = "error";
    result.error = String(err);
    return result;
  }

  const dirPatterns = modConfig.directories ?? Array.from(REBUILDABLE_DIRS);
  const extPatterns = modConfig.fileExtensions ?? Array.from(LARGE_EXTENSIONS);
  const isRebuildableDir = (name: string) => {
    const lower = name.toLowerCase();
    return dirPatterns.some((p) => {
      const pLower = p.toLowerCase();
      if (pLower.startsWith("*") && pLower.endsWith("*")) return lower.includes(pLower.slice(1, -1));
      if (pLower.startsWith("*")) return lower.endsWith(pLower.slice(1));
      if (pLower.endsWith("*")) return lower.startsWith(pLower.slice(0, -1));
      return lower === pLower;
    });
  };
  const isLargeExtension = (ext: string) => {
    const lower = ext.toLowerCase();
    return extPatterns.some((e) => e.toLowerCase() === lower);
  };
  const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".ts", ".js", ".py", ".yaml", ".yml", ".html", ".css", ".toml"]);

  for (const dirName of threadDirs) {
    result.itemsExamined++;
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Protect threads invariant (§5.2, §11.2)
    if (config.protect.threads.includes(dirName)) {
      continue;
    }

    const threadPath = join(root, dirName);
    let threadStat;
    try {
      threadStat = await lstat(threadPath);
      if (!threadStat.isDirectory()) continue;
    } catch {
      continue;
    }

    // §5.3: idle age is the newest file inside, never only the top-level mtime.
    let newestMtime = threadStat.mtimeMs;
    try {
      newestMtime = await getNewestMtimeMs(threadPath);
    } catch {
      continue;
    }
    if (nowMs - newestMtime < idleMs) {
      continue;
    }

    // Inspect files inside thread-storage
    try {
      const items = await listDir(threadPath);
      for (const item of items) {
        const itemPath = join(threadPath, item);
        const itemStat = await lstat(itemPath);

        let isPrunable = false;
        let size = itemStat.size;

        if (itemStat.isDirectory() && isRebuildableDir(item)) {
          isPrunable = true;
          // Approximate size
          size = 50 * 1024 * 1024;
        } else if (itemStat.isFile() && size >= minFileBytes) {
          const ext = item.includes(".") ? item.slice(item.lastIndexOf(".")).toLowerCase() : "";
          // Invariant §6.5: Text is never deleted
          if (!TEXT_EXTENSIONS.has(ext) && isLargeExtension(ext)) {
            isPrunable = true;
          }
        }

        if (isPrunable) {
          result.itemsActioned++;
          result.bytesFreed! += size;

          if (mode === "report") {
            deps.journal.record({
              timestamp: new Date(nowMs).toISOString(),
              module: "storage.heavyArtifacts",
              mode: "report",
              action: "report",
              targetId: itemPath,
              targetType: "file",
              sizeBytes: size,
              status: "ok",
              reason: `Rebuildable artifact in idle storage (${dirName})`,
            });
          } else {
            try {
              await removePath(itemPath);
              deps.journal.record({
                timestamp: new Date(nowMs).toISOString(),
                module: "storage.heavyArtifacts",
                mode: "apply",
                action: "clean",
                targetId: itemPath,
                targetType: "file",
                sizeBytes: size,
                status: "ok",
                reason: `Pruned rebuildable artifact in idle storage (${dirName})`,
              });
            } catch (rmErr) {
              deps.journal.record({
                timestamp: new Date(nowMs).toISOString(),
                module: "storage.heavyArtifacts",
                mode: "apply",
                action: "clean",
                targetId: itemPath,
                targetType: "file",
                status: "failed",
                reason: String(rmErr),
              });
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

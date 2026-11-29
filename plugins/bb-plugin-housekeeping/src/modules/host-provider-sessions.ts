import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";
import { listDir, pathExists } from "../fs-utils.js";

export interface ProviderSessionsDeps {
  devinSessionsRoot?: string;
  journal: JournalStore;
  nowMs?: () => number;
  mockExec?: (cmd: string) => string | Promise<string>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}


function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export async function runHostProviderSessions(
  config: HousekeepingConfig,
  deps: ProviderSessionsDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["host.providerSessions"];
  const mode = modeOverride ?? modConfig.mode;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const ageMs = (modConfig.ageDays || 14) * 24 * 60 * 60 * 1000;

  const result: ModuleExecutionResult = {
    module: "host.providerSessions",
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

  if (!modConfig.providers.includes("devin")) {
    result.status = "skipped";
    return result;
  }

  const devinRoot =
    deps.devinSessionsRoot ??
    (process.env.HOME ? join(process.env.HOME, ".devin", "sessions") : join(homedir(), ".devin", "sessions"));

  if (!(await pathExists(devinRoot))) {
    result.status = "skipped";
    return result;
  }

  let sessionDirs: string[] = [];
  try {
    sessionDirs = await listDir(devinRoot);
  } catch (err) {
    result.status = "error";
    result.error = String(err);
    return result;
  }

  const execAsync = promisify(exec);
  const runCmd = deps.mockExec ?? (async (cmd: string) => {
    const { stdout } = await execAsync(cmd, { encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
    return stdout;
  });

  for (const session of sessionDirs) {
    result.itemsExamined++;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const sessionPath = join(devinRoot, session);
    let sessionStat;
    try {
      sessionStat = await lstat(sessionPath);
      if (!sessionStat.isDirectory()) continue;
    } catch {
      continue;
    }

    // Skip if active lock file exists
    const lockPath = join(sessionPath, ".lock");
    if (await pathExists(lockPath)) {
      recordSkipReason("Session is locked/active");
      continue;
    }

    const age = nowMs - sessionStat.mtimeMs;
    if (age < ageMs) {
      recordSkipReason(`Session too recent (< ${modConfig.ageDays}d)`);
      continue;
    }

    result.itemsActioned++;
    if (mode === "report") {
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "host.providerSessions",
        mode: "report",
        action: "report",
        targetId: session,
        targetType: "session",
        status: "ok",
        reason: `Eligible Devin session (age > ${modConfig.ageDays}d)`,
      });
    } else {
      // Must use provider's native CLI command (§6.6)
      try {
        await runCmd(`devin rm --force ${shellQuote(session)}`);
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "host.providerSessions",
          mode: "apply",
          action: "clean",
          targetId: session,
          targetType: "session",
          status: "ok",
          reason: `Removed Devin session via devin rm --force`,
        });
      } catch (rmErr) {
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "host.providerSessions",
          mode: "apply",
          action: "clean",
          targetId: session,
          targetType: "session",
          status: "failed",
          reason: String(rmErr),
        });
      }
    }
  }

  return result;
}

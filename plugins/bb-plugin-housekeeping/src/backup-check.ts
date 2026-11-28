import { exec } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import type { BackupCheckConfig, BackupCheckResult } from "./types.js";
import { diskFreeGb, listDir, pathExists } from "./fs-utils.js";

const execAsync = promisify(exec);

export interface BackupCheckOptions {
  dataDir?: string;
  mockNowMs?: number;
  mockFreeDiskGb?: number;
  mockExec?: (cmd: string) => string | Promise<string>;
  mockLocalPaths?: string[];
}

export function checkLocalDbCopyViolation(pathsToCheck: string[]): { violated: boolean; offendingPath?: string } {
  for (const p of pathsToCheck) {
    // §12.2: forbidden local copies of the live database. WAL/SHM sidecars are
    // part of the live database and are not "copies".
    if (/bb\.db\.(bak|copy|tmp|old|backup)$/i.test(p) || /bb[-_.]copy.*\.db$/i.test(p)) {
      return { violated: true, offendingPath: p };
    }
  }
  return { violated: false };
}

async function findLocalDbCopyViolation(dataDir: string): Promise<{ violated: boolean; offendingPath?: string }> {
  try {
    const names = await listDir(dataDir);
    const candidates = names
      .filter((name) => /bb\.db\.(bak|copy|tmp|old|backup)$/i.test(name) || /bb[-_.]copy.*\.db$/i.test(name))
      .map((name) => join(dataDir, name));
    return checkLocalDbCopyViolation(candidates);
  } catch {
    // Cannot prove absence of a forbidden copy: fail closed.
    return { violated: true, offendingPath: join(dataDir, "<unreadable>") };
  }
}


function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function runCommand(command: string, mockExec?: (cmd: string) => string | Promise<string>): Promise<string> {
  if (mockExec) return String(await mockExec(command));
  const { stdout } = await execAsync(command, { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 });
  return stdout;
}

/**
 * Mandatory destructive-operation gate (§12.2). Every uncertainty is a failure:
 * disabled/missing configuration, unreadable backup state, unknown disk space,
 * or inability to inspect the data directory must never allow apply.
 */
export async function performBackupCheck(
  config: BackupCheckConfig | null | undefined,
  options?: BackupCheckOptions,
): Promise<BackupCheckResult> {
  const reasons: string[] = [];
  const result: BackupCheckResult = { ok: false, reasons };

  if (!config || config.enabled !== true) {
    reasons.push("Backup check is mandatory before apply but is disabled or missing");
    return result;
  }

  const nowMs = options?.mockNowMs ?? Date.now();
  const dataDir = options?.dataDir ?? (process.env.HOME ? join(process.env.HOME, ".bb") : join(homedir(), ".bb"));

  // 1. Forbidden local database copy — hard stop.
  const copyViolation = options?.mockLocalPaths
    ? checkLocalDbCopyViolation(options.mockLocalPaths)
    : await findLocalDbCopyViolation(dataDir);
  if (copyViolation.violated) {
    result.localDbCopyBlocked = true;
    reasons.push(`Local bb.db copy is forbidden (§12.2): ${copyViolation.offendingPath ?? "detected"}`);
  }

  // 2. Offsite backup freshness. A custom command may be configured; otherwise
  // use systemd timestamps for the backup service.
  let backupTimestampMs: number | null = null;
  try {
    if (config.command) {
      await runCommand(config.command, options?.mockExec);
      backupTimestampMs = nowMs;
      result.lastBackupTimestamp = new Date(nowMs).toISOString();
    } else {
      const service = config.service || "backup-bb.service";
      const out = await runCommand(
        `systemctl show ${shellQuote(service)} -p ExecMainExitTimestamp -p ExecMainStatus -p ActiveState`,
        options?.mockExec,
      );
      const timestampMatch = out.match(/^ExecMainExitTimestamp=(.+)$/m);
      const statusMatch = out.match(/^ExecMainStatus=(.+)$/m);
      if (!timestampMatch || !timestampMatch[1].trim()) {
        reasons.push(`Backup service ${service} has no successful completion timestamp`);
      } else if (statusMatch && statusMatch[1].trim() !== "0") {
        reasons.push(`Backup service ${service} exited with status ${statusMatch[1].trim()}`);
      } else {
        backupTimestampMs = new Date(timestampMatch[1].trim()).getTime();
        if (!Number.isFinite(backupTimestampMs)) {
          backupTimestampMs = null;
          reasons.push(`Backup service ${service} timestamp is not parseable`);
        }
      }
    }
  } catch (err) {
    reasons.push(`Backup freshness check failed: ${String(err)}`);
  }

  if (backupTimestampMs !== null) {
    result.lastBackupTimestamp = new Date(backupTimestampMs).toISOString();
    const backupAgeHours = (nowMs - backupTimestampMs) / (3600 * 1000);
    result.backupAgeHours = backupAgeHours;
    if (backupAgeHours > config.maxAgeHours) {
      reasons.push(`Backup is stale: ${backupAgeHours.toFixed(1)} hours old (max ${config.maxAgeHours}h)`);
    }
  }

  // 3. Free disk space.
  try {
    const freeDiskGb = options?.mockFreeDiskGb ?? (await diskFreeGb(dataDir));
    result.freeDiskGb = freeDiskGb;
    if (freeDiskGb < config.minFreeDiskGb) {
      reasons.push(`Insufficient free disk space: ${freeDiskGb.toFixed(1)} GB (min ${config.minFreeDiskGb} GB)`);
    }
  } catch (err) {
    reasons.push(`Free disk space check failed: ${String(err)}`);
  }

  if (!(await pathExists(dataDir)) && !options?.mockFreeDiskGb && !options?.mockLocalPaths) {
    reasons.push(`BB data directory is unavailable: ${dataDir}`);
  }

  result.ok = reasons.length === 0;
  return result;
}

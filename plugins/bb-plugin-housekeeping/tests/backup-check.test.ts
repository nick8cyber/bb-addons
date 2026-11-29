import assert from "node:assert/strict";
import test from "node:test";
import { performBackupCheck, checkLocalDbCopyViolation } from "../src/backup-check.js";
import type { BackupCheckConfig } from "../src/types.js";

const DEFAULT_BACKUP_CONFIG: BackupCheckConfig = {
  enabled: true,
  maxAgeHours: 26,
  minFreeDiskGb: 5,
  service: "backup-bb.service",
};

test("§12.2 / §11.11: Fresh backup (<26h) and adequate disk space passes backupCheck", async () => {
  const now = new Date("2026-11-28T19:00:00Z").getTime();
  // 14 hours ago:
  const backupTime = "Sat 2026-11-28 05:00:00 UTC";

  const res = await performBackupCheck(DEFAULT_BACKUP_CONFIG, {
    mockNowMs: now,
    mockFreeDiskGb: 14.5,
    mockLocalPaths: [],
    mockExec: () => `ExecMainExitTimestamp=${backupTime}\nExecMainStatus=0\nActiveState=inactive\n`,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reasons.length, 0);
  assert.equal(Math.round(res.backupAgeHours!), 14);
  assert.equal(res.freeDiskGb, 14.5);
});

test("§12.2: Stale backup (>26h) fails backupCheck", async () => {
  const now = new Date("2026-11-28T19:00:00Z").getTime();
  // 30 hours ago:
  const backupTime = "Fri 2026-11-27 13:00:00 UTC";

  const res = await performBackupCheck(DEFAULT_BACKUP_CONFIG, {
    mockNowMs: now,
    mockFreeDiskGb: 14.5,
    mockLocalPaths: [],
    mockExec: () => `ExecMainExitTimestamp=${backupTime}\nExecMainStatus=0\nActiveState=inactive\n`,
  });

  assert.equal(res.ok, false);
  assert.ok(res.reasons.some((r) => r.includes("Backup is stale")));
});

test("§12.2: Low free disk space (<5 GB) fails backupCheck", async () => {
  const now = new Date("2026-11-28T19:00:00Z").getTime();
  const backupTime = "Sat 2026-11-28 05:00:00 UTC";

  const res = await performBackupCheck(DEFAULT_BACKUP_CONFIG, {
    mockNowMs: now,
    mockFreeDiskGb: 2.1, // only 2.1 GB free
    mockLocalPaths: [],
    mockExec: () => `ExecMainExitTimestamp=${backupTime}\nExecMainStatus=0\nActiveState=inactive\n`,
  });

  assert.equal(res.ok, false);
  assert.ok(res.reasons.some((r) => r.includes("Insufficient free disk space")));
});

test("§12.2: Hard ban on local bb.db copy blocks violation", () => {
  assert.equal(checkLocalDbCopyViolation(["/var/data/bb.db.bak"]).violated, true);
  assert.equal(checkLocalDbCopyViolation(["/tmp/bb.db.copy"]).violated, true);
  assert.equal(checkLocalDbCopyViolation(["/var/backups/bb.db"]).violated, false);
});

test("backupCheck is fail-closed when disabled", async () => {
  const res = await performBackupCheck({ ...DEFAULT_BACKUP_CONFIG, enabled: false }, { mockLocalPaths: [], mockFreeDiskGb: 10 });
  assert.equal(res.ok, false);
  assert.ok(res.reasons.some((r) => r.includes("mandatory")));
});

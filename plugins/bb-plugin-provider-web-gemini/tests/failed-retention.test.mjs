// PLUG-470 D12–D13: inner-agent §7.4.7 r22, §9 — sessions with a failed turn
// are kept state.failedRetentionMs for analysis only.
import "./fixtures/test-watchdog.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { server } from "./fixtures/isolated-server.mjs";
import * as journal from "../src/turn-journal.mjs";
import { loadSettings } from "../src/inner-context.mjs";

const DAY = 86_400_000;

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function session(stateDir, id, outcome, ageMs, now) {
  const entry = journal.createSessionRecord(stateDir, { sessionId: id, projectId: "p" + "roj_retention" });
  const turn = journal.createTurn(stateDir, entry, { inputSha256: "0".repeat(64) });
  journal.completeTurn(stateDir, entry.key, turn, { outcome, reason: outcome === "failed" ? "model refused: chars=1 evidence=none" : null });
  // The session clock is the session record's updatedAt (§7.4.7).
  const file = join(stateDir, "inner-agent", "sessions", entry.key + ".json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  record.updatedAt = now - ageMs;
  writeFileSync(file, JSON.stringify(record));
  return { key: entry.key, record };
}

const keys = (stateDir) => journal.listSessionRecords(stateDir).map((entry) => entry.key).sort();

test("sessions with a failed turn are kept longer for analysis only", (t) => {
  const stateDir = tempDir(t, "web-gemini-failed-retention-");
  const now = Date.now();
  const failed = session(stateDir, "sess-failed", "failed", 2 * DAY, now);
  const passed = session(stateDir, "sess-passed", "passed", 2 * DAY, now);
  const oldFailed = session(stateDir, "sess-old-failed", "failed", 8 * DAY, now);

  // After state.retentionMs: the failed session survives, the passed one goes.
  journal.pruneJournal(stateDir, { retentionMs: DAY, failedRetentionMs: 7 * DAY, now });
  assert.deepEqual(keys(stateDir), [failed.key]);
  assert.ok(existsSync(join(stateDir, "inner-agent", "turns", failed.key)), "turn data of the failed session is kept");
  assert.ok(!existsSync(join(stateDir, "inner-agent", "turns", passed.key)));
  assert.ok(!existsSync(join(stateDir, "inner-agent", "turns", oldFailed.key)));

  // The per-project callback overrides the default, like retentionFor.
  journal.pruneJournal(stateDir, { retentionMs: DAY, failedRetentionFor: () => 3 * DAY, now });
  assert.deepEqual(keys(stateDir), [failed.key]);
  journal.pruneJournal(stateDir, { retentionMs: DAY, failedRetentionFor: () => DAY, now });
  assert.deepEqual(keys(stateDir), [], "after state.failedRetentionMs the failed session is removed");

  // Default failedRetentionMs is 7 days.
  const recent = session(stateDir, "sess-default", "failed", 6 * DAY, now);
  journal.pruneJournal(stateDir, { retentionMs: DAY, now });
  assert.deepEqual(keys(stateDir), [recent.key]);
  journal.pruneJournal(stateDir, { retentionMs: DAY, now: now + 2 * DAY });
  assert.deepEqual(keys(stateDir), []);

  // maxRecords removes the oldest sessions regardless of the outcome.
  const a = session(stateDir, "sess-a", "failed", 3 * 3600_000, now);
  const b = session(stateDir, "sess-b", "passed", 2 * 3600_000, now);
  const c = session(stateDir, "sess-c", "failed", 3600_000, now);
  journal.pruneJournal(stateDir, { retentionMs: DAY, maxRecords: 2, now });
  assert.deepEqual(keys(stateDir), [b.key, c.key].sort(), "the oldest session goes first even with a failed turn");
  assert.ok(!keys(stateDir).includes(a.key));

  // Restore stays bounded by state.retentionMs: an older failed session is expired.
  const serverState = process.env.WEB_GEMINI_STATE_DIR;
  const kept = session(serverState, "sess-restore-old", "failed", 2 * DAY, Date.now());
  const fresh = session(serverState, "sess-restore-fresh", "failed", 3600_000, Date.now());
  assert.equal(server.sessionRecordExpired(kept.record), true);
  assert.equal(server.sessionRecordExpired(fresh.record), false);
});

test("failedRetentionMs is validated", (t) => {
  const stateDir = tempDir(t, "web-gemini-failed-settings-");
  const write = (state) => writeFileSync(join(stateDir, "inner-agent.json"), JSON.stringify({ state }));

  write({});
  assert.equal(loadSettings(stateDir, "p").failedRetentionMs, 7 * DAY);
  write({ retentionMs: 2 * DAY, failedRetentionMs: 3 * DAY });
  assert.equal(loadSettings(stateDir, "p").failedRetentionMs, 3 * DAY);
  // Lower bound: state.retentionMs.
  write({ retentionMs: 2 * DAY, failedRetentionMs: DAY });
  assert.equal(loadSettings(stateDir, "p").failedRetentionMs, 2 * DAY);
  write({ retentionMs: 2 * DAY, failedRetentionMs: 0 });
  assert.equal(loadSettings(stateDir, "p").failedRetentionMs, 2 * DAY);

  for (const bad of ["7d", 1.5, -1, null, true]) {
    write({ failedRetentionMs: bad });
    assert.throws(() => loadSettings(stateDir, "p"), /invalid state\.failedRetentionMs/, String(bad));
  }
});

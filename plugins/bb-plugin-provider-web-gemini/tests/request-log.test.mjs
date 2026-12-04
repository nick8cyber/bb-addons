import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRequest, pruneRequests, readRequests, requestLogPath, requestRow } from "../src/request-log.mjs";

const stateDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "request-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("a request row keeps only whitelisted numbers, labels and codes", () => {
  const row = requestRow({
    sessionId: "web-gemini-1-abc-1", kind: "review", task: true, site: "aistudio", account: "user@example.com",
    model: "neon", thinking: "high", chars: 1200, convSentChars: 5000, tokensBefore: 7000, outcome: "WEB_GEMINI_STALLED",
    category: "transient", prompt: "secret prompt text", text: "answer text", path: "/srv/repo/file.js",
    outcomeDetail: "internal error at /srv", error: "An internal error has occurred",
  });
  assert.equal(row.account, null, "an e-mail is not a label");
  assert.equal(row.outcome, "WEB_GEMINI_STALLED");
  for (const key of ["prompt", "text", "path", "outcomeDetail", "error"]) assert.ok(!(key in row));
  assert.equal(requestRow({ outcome: "An internal error has occurred" }).outcome, "error");
  assert.equal(requestRow({ kind: "anything" }).kind, "chat");
});

test("the request log rotates at its size limit and prunes rows past the retention period", (t) => {
  const dir = stateDir(t);
  const now = Date.parse("2026-12-10T12:00:00Z");
  const day = 86_400_000;
  for (let i = 0; i < 40; i++) {
    appendRequest(dir, { at: now - (39 - i) * day / 2, sessionId: "s" + i, site: "gemini", chars: i, outcome: "ok" }, { maxBytes: 4096 });
  }
  const file = requestLogPath(dir);
  assert.ok(existsSync(file + ".1"), "the full file was rotated");
  assert.ok(statSync(file).size <= 4096);
  assert.ok(statSync(file + ".1").size <= 4096);
  const rows = readRequests(dir);
  assert.ok(rows.length < 40, "the oldest rotated rows are gone");
  assert.equal(rows.at(-1).sessionId, "s39");
  assert.deepEqual(rows.map(({ chars }) => chars), [...rows.map(({ chars }) => chars)].sort((a, b) => a - b));

  const removed = pruneRequests(dir, { retentionMs: 3 * day, now });
  assert.ok(removed > 0);
  const kept = readRequests(dir);
  assert.ok(kept.every(({ ts }) => now - Date.parse(ts) <= 3 * day));
  assert.equal(kept.length, 7);
  pruneRequests(dir, { retentionMs: 1, now: now + day });
  assert.ok(!existsSync(file) && !existsSync(file + ".1"), "empty files are removed");
});

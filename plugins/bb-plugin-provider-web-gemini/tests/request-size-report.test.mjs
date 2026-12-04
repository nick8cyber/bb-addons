import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillRows, buildReport, main } from "../scripts/request-size-report.mjs";

const line = (ts, stage, data) => `${ts} pid=1 ${stage} ${JSON.stringify(data)}`;

test("backfill pairs sends with outcomes, counts Studio retries and accumulates sent characters per chat", () => {
  const log = [
    line("2026-12-02T10:00:00.000Z", "driver:send", { sessionId: "a", account: "acc1", model: "neon", chars: 1000, convId: null }),
    line("2026-12-02T10:01:00.000Z", "driver:done", { sessionId: "a", convId: "aist-acc1-1", aistudio: { retries: 0, generationSeconds: 50 } }),
    line("2026-12-02T10:02:00.000Z", "driver:send", { sessionId: "a", account: "acc1", site: "aistudio", model: "neon", chars: 2000, convId: "aist-acc1-1" }),
    line("2026-12-02T10:03:00.000Z", "aistudio:retry", { sessionId: "a", account: "acc1" }),
    line("2026-12-02T10:09:00.000Z", "driver:error", { sessionId: "a", account: "acc1", error: "x", code: "WEB_GEMINI_AISTUDIO_UNAVAILABLE" }),
    line("2026-12-02T11:00:00.000Z", "driver:send", { sessionId: "b", account: "acc2", model: "neon", chars: 500, convId: null }),
    line("2026-12-02T11:01:00.000Z", "driver:error", { sessionId: "b", account: "acc2", error: "task request failed" }),
    "garbage line",
    line("2026-12-05T00:00:00.000Z", "driver:send", { sessionId: "c", model: "neon", chars: 1, convId: null }),
  ].join("\n");
  const rows = backfillRows(log, { before: Date.parse("2026-12-04T00:00:00Z") });
  assert.deepEqual(rows.map(({ sessionId, site, outcome, convSentChars, retry }) => [sessionId, site, outcome, convSentChars, retry]), [
    ["a", "aistudio", "ok", 0, false],
    ["a", "aistudio", "AISTUDIO_INTERNAL_RETRY", 1000, false],
    ["a", "aistudio", "WEB_GEMINI_AISTUDIO_UNAVAILABLE", 1000, true],
    ["b", "gemini", "error", 0, false],
  ]);
  assert.equal(rows[0].generationSeconds, 50);
  assert.ok(rows.every(({ convReceivedChars, tokensBefore }) => convReceivedChars === null && tokensBefore === null));
});

test("the report splits failures by conversation size, code and day and counts small-request failures", () => {
  const at = (day, hour) => `2026-12-0${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const row = (ts, site, convSentChars, outcome, extra = {}) => ({ ts, site, model: "neon", convSentChars, convReceivedChars: 0,
    chars: 1000, outcome, ...extra });
  const rows = [
    row(at(3, 1), "aistudio", 5_000, "WEB_GEMINI_AISTUDIO_UNAVAILABLE", { tokensBefore: 2_000 }),
    row(at(3, 2), "aistudio", 60_000, "ok", { tokensBefore: 30_000 }),
    row(at(3, 3), "aistudio", 320_000, "WEB_GEMINI_AISTUDIO_UNAVAILABLE", { tokensBefore: 150_000, tokensSaturated: true }),
    row(at(3, 4), "aistudio", 310_000, "WEB_GEMINI_STALLED", { tokensBefore: 150_000 }),
    row(at(4, 1), "gemini", 10_000, "ok"),
    row(at(4, 2), "gemini", 12_000, "ARGON_CANCELLED"),
    row(at(4, 3), "gemini", 1_000, "WEB_GEMINI_MODEL_REFUSAL"),
    row(at(9, 1), "gemini", 1_000, "WEB_GEMINI_STALLED"),
  ];
  const report = buildReport(rows, { from: Date.parse("2026-12-03T00:00:00Z"), to: Date.parse("2026-12-05T00:00:00Z"), sources: ["test"] });
  assert.match(report, /Запросов: 7, сбоев: 4 \(57,1%\), отмен: 1\./);
  assert.match(report, /### aistudio · neon: 4 запросов/);
  assert.match(report, /\| <50k \| 1 \| 1 \| 100,0% \|/);
  assert.match(report, /\| 300k\+ \| 2 \| 2 \| 100,0% \|/);
  assert.match(report, /Токены AI Studio до отправки \(4 запросов со счётчиком\)/);
  assert.match(report, /\| 150k \(насыщение\) \| 2 \| 2 \| 100,0% \|/);
  assert.match(report, /### gemini · neon: 3 запросов/);
  assert.match(report, /\| `WEB_GEMINI_AISTUDIO_UNAVAILABLE` \| 2 \| /);
  assert.match(report, /\| 2026-12-03 \| 4 \| 3 \| 75,0% \| 320 000 \|/);
  assert.match(report, /\| 2026-12-04 \| 3 \| 1 \| 33,3% \| 12 000 \|/);
  assert.match(report, /меньше 20 000 знаков: 2 из 4 сбоев \(50,0%\)/);
  assert.doesNotMatch(report, /2026-12-09/);
});

test("the report script reads the journal and backfills only the time before it, without changing files", (t) => {
  const state = mkdtempSync(join(tmpdir(), "size-report-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, "metrics"));
  const journal = join(state, "metrics", "requests.jsonl");
  writeFileSync(journal, JSON.stringify({ ts: "2026-12-04T12:00:00.000Z", site: "aistudio", model: "neon", convSentChars: 170_000,
    convReceivedChars: 10_000, chars: 3000, tokensBefore: 90_000, outcome: "ok" }) + "\n");
  const log = join(state, "acp-server.log");
  writeFileSync(log, [
    line("2026-12-03T10:00:00.000Z", "driver:send", { sessionId: "a", model: "neon", chars: 900, convId: null }),
    line("2026-12-03T10:01:00.000Z", "driver:error", { sessionId: "a", error: "x", code: "WEB_GEMINI_STALLED" }),
    line("2026-12-04T12:00:00.000Z", "driver:send", { sessionId: "b", model: "neon", chars: 3000, convId: null }),
    line("2026-12-04T12:05:00.000Z", "driver:done", { sessionId: "b", convId: "aist-x" }),
  ].join("\n") + "\n");
  const before = [journal, log].map((file) => [statSync(file).mtimeMs, readFileSync(file, "utf8")]);
  const report = main(["--state-dir", state, "--backfill", "--since", "2026-12-02", "--until", "2026-12-04"]);
  assert.match(report, /metrics\/requests\.jsonl \(1 строк\), acp-server\.log \(1 строк до начала журнала\)/);
  assert.match(report, /Запросов: 2, сбоев: 1/);
  assert.match(report, /\| 150–200k \| 1 \| 0 \| 0,0% \|/);
  assert.match(report, /\| 50–100k \| 1 \| 0 \| 0,0% \|/);
  assert.deepEqual([journal, log].map((file) => [statSync(file).mtimeMs, readFileSync(file, "utf8")]), before);
  assert.match(main(["--state-dir", state, "--days", "7"], Date.parse("2026-12-20T00:00:00Z")), /Данных за период нет/);
});

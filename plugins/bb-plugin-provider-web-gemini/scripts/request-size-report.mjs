#!/usr/bin/env node
// Отчёт: как размер разговора связан со сбоями веб-модели.
//
//   node scripts/request-size-report.mjs [--state-dir DIR] [--days 7 | --since YYYY-MM-DD] [--until YYYY-MM-DD]
//                                        [--backfill [acp-server.log]]
//
// Читает metrics/requests.jsonl (и requests.jsonl.1) каталога состояния. С --backfill
// дополнительно разбирает журнал сервера (driver:send / driver:done / driver:error /
// aistudio:retry) за время до первой строки журнала запросов: так видны данные до его
// появления, но без токенов и без полученных знаков. Скрипт только читает файлы и пишет
// Markdown в stdout.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRequests } from "../src/request-log.mjs";

const DAY = 86_400_000;
export const CHAR_BUCKETS = [
  [0, 50_000, "<50k"], [50_000, 100_000, "50–100k"], [100_000, 150_000, "100–150k"],
  [150_000, 200_000, "150–200k"], [200_000, 300_000, "200–300k"], [300_000, Infinity, "300k+"],
];
export const TOKEN_BUCKETS = [
  [0, 25_000, "<25k"], [25_000, 50_000, "25–50k"], [50_000, 100_000, "50–100k"],
  [100_000, 150_000, "100–150k"], [150_000, Infinity, "150k (насыщение)"],
];
const SMALL_REQUEST_CHARS = 20_000;

const isCancel = (row) => /CANCELLED/.test(row.outcome ?? "") || row.category === "cancelled";
const isFailure = (row) => row.outcome !== "ok" && !isCancel(row);
// Объём разговора до отправки: в журнале — отправленное и полученное, в бэкфилле — только отправленное.
export const convChars = (row) => (row.convSentChars ?? 0) + (row.convReceivedChars ?? 0);
const bucketOf = (value, buckets) => buckets.find(([from, to]) => value >= from && value < to)?.[2];
const pct = (part, total) => total ? (100 * part / total).toFixed(1).replace(".", ",") + "%" : "—";
const num = (value) => value == null ? "—" : Math.round(value).toLocaleString("ru-RU").replace(/ /g, " ");
const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

function parseLogLine(line) {
  const match = /^(\S+) pid=\d+ (\S+)(?: (\{.*\}))?$/.exec(line);
  if (!match) return null;
  let data = {};
  try { data = match[3] ? JSON.parse(match[3]) : {}; } catch { return null; }
  return { at: Date.parse(match[1]), stage: match[2], data };
}

const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

// Строки запросов из журнала сервера. Отправка driver:send сопоставляется со следующим
// driver:done или driver:error той же сессии; aistudio:retry между ними — внутренние
// повторы драйвера (каждый — ещё одна фактическая отправка после неудачи).
export function backfillRows(logText, { before = Infinity } = {}) {
  const rows = [];
  const open = new Map(); // sessionId -> { row, retries }
  const conv = new Map(); // sessionId -> { convId, sentChars }
  const finish = (sessionId, at, outcome, extra = {}) => {
    const pending = open.get(sessionId);
    if (!pending) return;
    open.delete(sessionId);
    const { row } = pending;
    const convId = extra.convId ?? row.convId;
    const site = row.site ?? (String(convId ?? "").startsWith("aist-") ? "aistudio" : "gemini");
    const retries = Math.max(pending.retries, extra.retries ?? 0);
    for (let i = 0; i < retries; i++) {
      rows.push({ ...row, site, outcome: "AISTUDIO_INTERNAL_RETRY", category: "transient", driverRetryFollows: true, retry: i > 0 });
    }
    rows.push({ ...row, site, outcome, category: extra.category ?? null, retry: retries > 0, durationMs: at - row.at,
      generationSeconds: extra.generationSeconds ?? null });
    const state = conv.get(sessionId);
    if (state && convId) state.convId = convId;
  };
  for (const line of logText.split("\n")) {
    const event = parseLogLine(line);
    if (!event || !(event.at < before)) continue;
    const { stage, data, at } = event;
    const sessionId = data.sessionId;
    if (!sessionId) continue;
    if (stage === "driver:send") {
      if (open.has(sessionId)) finish(sessionId, at, "UNKNOWN_OUTCOME");
      let state = conv.get(sessionId);
      const known = !data.convId || state?.convId === data.convId;
      if (!data.convId || !known) state = { convId: data.convId ?? null, sentChars: 0 };
      conv.set(sessionId, state);
      const row = {
        ts: new Date(at).toISOString(), at, sessionId, source: "backfill", kind: null, site: data.site ?? null,
        account: data.account ?? null, model: data.model ?? null, thinking: data.thinking ?? null,
        chars: data.chars ?? 0, convSentChars: state.sentChars, convReceivedChars: null, convHistoryKnown: known,
        convId: data.convId ?? null, tokensBefore: null, tokensAfter: null,
      };
      state.sentChars += data.chars ?? 0;
      open.set(sessionId, { row, retries: 0 });
    } else if (stage === "aistudio:retry") {
      const pending = open.get(sessionId);
      if (pending) pending.retries++;
    } else if (stage === "driver:done") {
      finish(sessionId, at, "ok", { convId: data.convId, retries: data.aistudio?.retries, generationSeconds: data.aistudio?.generationSeconds });
    } else if (stage === "driver:error") {
      finish(sessionId, at, CODE.test(data.code ?? "") ? data.code : "error");
    }
  }
  return rows;
}

function table(header, rows) {
  return [
    "| " + header.join(" | ") + " |",
    "|" + header.map((_, i) => i ? "---:" : "---").join("|") + "|",
    ...rows.map((row) => "| " + row.join(" | ") + " |"),
  ].join("\n");
}

function bucketTable(rows, value, buckets) {
  const lines = [];
  for (const [, , name] of buckets) {
    const inBucket = rows.filter((row) => bucketOf(value(row), buckets) === name);
    const failures = inBucket.filter(isFailure).length;
    lines.push([name, String(inBucket.length), String(failures), pct(failures, inBucket.length)]);
  }
  return table(["Разговор до отправки", "Запросов", "Сбоев", "Доля сбоев"], lines);
}

export function buildReport(allRows, { from, to, sources = [] } = {}) {
  const rows = allRows.filter((row) => {
    const at = Date.parse(row.ts);
    return at >= from && at < to;
  }).map((row) => ({ ...row, cancelled: isCancel(row) }));
  const out = [];
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  out.push("# Размер разговора и сбои веб-модели", "");
  out.push(`Период: ${day(from)} — ${day(to - 1)} (UTC). Источники: ${sources.join(", ") || "—"}.`);
  const failures = rows.filter(isFailure);
  out.push(`Запросов: ${rows.length}, сбоев: ${failures.length} (${pct(failures.length, rows.length)}), отмен: ${rows.filter((row) => row.cancelled).length}.`, "");
  out.push("Сбой — любой исход, кроме `ok` и отмены, включая шаблонные отказы и внутренние повторы драйвера AI Studio. " +
    "Объём разговора до отправки — отправленные и полученные знаки текущего чата. В строках бэкфилла полученные знаки неизвестны, " +
    "поэтому объём там занижен. Строки, где начало разговора не учтено (`convHistoryKnown=false`), идут как есть.", "");
  if (!rows.length) {
    out.push("Данных за период нет.");
    return out.join("\n") + "\n";
  }

  out.push("## По сайту и модели", "");
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.site ?? "?"} · ${row.model ?? "?"}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const [key, group] of [...groups].sort()) {
    const sourceNote = group.some((row) => row.source === "backfill")
      ? ` (из них по журналу сервера: ${group.filter((row) => row.source === "backfill").length})` : "";
    out.push(`### ${key}: ${group.length} запросов${sourceNote}`, "");
    out.push("Знаки:", "", bucketTable(group, convChars, CHAR_BUCKETS), "");
    const withTokens = group.filter((row) => Number.isFinite(row.tokensBefore));
    if (withTokens.length) {
      out.push(`Токены AI Studio до отправки (${withTokens.length} запросов со счётчиком):`, "",
        bucketTable(withTokens, (row) => row.tokensBefore, TOKEN_BUCKETS), "");
    }
  }

  out.push("## Сбои по кодам", "");
  const codes = new Map();
  for (const row of failures) {
    const key = row.outcome;
    if (!codes.has(key)) codes.set(key, []);
    codes.get(key).push(row);
  }
  out.push(table(["Код", "Сбоев", "Медиана разговора, знаки", "Максимум, знаки"],
    [...codes].sort((a, b) => b[1].length - a[1].length).map(([code, list]) => [
      "`" + code + "`", String(list.length), num(median(list.map(convChars))), num(Math.max(...list.map(convChars))),
    ])), "");

  out.push("## По дням", "");
  const days = new Map();
  for (const row of rows) {
    const key = row.ts.slice(0, 10);
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(row);
  }
  out.push(table(["День", "Запросов", "Сбоев", "Доля сбоев", "Максимум разговора, знаки"],
    [...days].sort().map(([key, list]) => {
      const failed = list.filter(isFailure).length;
      return [key, String(list.length), String(failed), pct(failed, list.length), num(Math.max(...list.map(convChars)))];
    })), "");

  out.push("## Сбои на маленьких запросах", "");
  const small = failures.filter((row) => convChars(row) + (row.chars ?? 0) < SMALL_REQUEST_CHARS);
  out.push(`Разговор вместе с этим сообщением меньше ${num(SMALL_REQUEST_CHARS)} знаков: ${small.length} из ${failures.length} сбоев ` +
    `(${pct(small.length, failures.length)}). Такие сбои явно не связаны с размером.`, "");
  if (small.length) {
    const smallCodes = new Map();
    for (const row of small) smallCodes.set(row.outcome, (smallCodes.get(row.outcome) ?? 0) + 1);
    out.push(table(["Код", "Сбоев"], [...smallCodes].sort((a, b) => b[1] - a[1]).map(([code, n]) => ["`" + code + "`", String(n)])), "");
  }
  return out.join("\n") + "\n";
}

function parseArgs(argv) {
  const args = { days: 7 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--state-dir") args.stateDir = next();
    else if (arg === "--days") args.days = Number(next());
    else if (arg === "--since") args.since = next();
    else if (arg === "--until") args.until = next();
    else if (arg === "--backfill") args.backfill = argv[i + 1] && !argv[i + 1].startsWith("--") ? next() : true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error("unknown argument: " + arg);
  }
  return args;
}

export function main(argv = process.argv.slice(2), now = Date.now()) {
  const args = parseArgs(argv);
  if (args.help) return readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 12).join("\n") + "\n";
  const stateDir = args.stateDir || process.env.WEB_GEMINI_STATE_DIR || join(homedir(), ".bb", "plugins", "provider-web-gemini");
  const to = args.until ? Date.parse(args.until + "T00:00:00Z") + DAY : now;
  const from = args.since ? Date.parse(args.since + "T00:00:00Z") : to - args.days * DAY;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new Error("invalid period");
  const journal = readRequests(stateDir).map((row) => ({ ...row, source: "journal" }));
  const sources = [`metrics/requests.jsonl (${journal.length} строк)`];
  let rows = journal;
  if (args.backfill) {
    const logPath = args.backfill === true ? join(stateDir, "acp-server.log") : args.backfill;
    if (!existsSync(logPath)) throw new Error("server log not found: " + logPath);
    // Журнал запросов точнее: бэкфилл берёт только время до его первой строки.
    const firstJournal = Math.min(...journal.map((row) => Date.parse(row.ts)));
    const old = backfillRows(readFileSync(logPath, "utf8"), { before: firstJournal });
    sources.push(`acp-server.log (${old.length} строк до начала журнала)`);
    rows = [...old, ...journal];
  }
  return buildReport(rows, { from, to, sources });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.stdout.write(main());
  } catch (error) {
    process.stderr.write(String(error?.message || error) + "\n");
    process.exit(1);
  }
}

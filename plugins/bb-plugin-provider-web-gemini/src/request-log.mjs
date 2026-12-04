// Журнал размера запросов: одна строка JSONL на фактическую отправку в веб-модель
// (успех, ошибка, отказ, повтор). Только числа, метки и коды — без текста запроса
// и ответа, путей и почт. Нужен, чтобы отделить сбои из-за размера разговора от
// прочих сбоев сайта.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const REQUEST_LOG_DIR = "metrics";
export const REQUEST_LOG_FILE = "requests.jsonl";
export const DEFAULT_METRICS_RETENTION_MS = 14 * 86_400_000;
export const DEFAULT_METRICS_MAX_BYTES = 4 * 1024 * 1024;

const KINDS = new Set(["review", "research", "write", "task", "chat"]);
const SITES = new Set(["gemini", "aistudio"]);
const LABEL = /^[A-Za-z0-9._-]{1,80}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

const label = (value) => typeof value === "string" && LABEL.test(value) ? value : null;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const flag = (value) => value === true;

export function requestLogPath(stateDir) {
  return join(stateDir, REQUEST_LOG_DIR, REQUEST_LOG_FILE);
}

// Только поля из белого списка; всё остальное отбрасывается.
export function requestRow(input = {}) {
  const outcome = input.outcome === "ok" ? "ok" : CODE.test(input.outcome ?? "") ? input.outcome : "error";
  return {
    ts: new Date(Number.isFinite(input.at) ? input.at : Date.now()).toISOString(),
    sessionId: label(input.sessionId),
    kind: KINDS.has(input.kind) ? input.kind : "chat",
    task: flag(input.task),
    site: SITES.has(input.site) ? input.site : null,
    account: label(input.account),
    model: label(input.model),
    thinking: label(input.thinking),
    attempt: count(input.attempt),
    convRequest: count(input.convRequest),
    transition: count(input.transition) ?? 0,
    chars: count(input.chars),
    attachedChars: count(input.attachedChars) ?? 0,
    convSentChars: count(input.convSentChars) ?? 0,
    convReceivedChars: count(input.convReceivedChars) ?? 0,
    convHistoryKnown: input.convHistoryKnown !== false,
    tokensBefore: count(input.tokensBefore),
    tokensAfter: count(input.tokensAfter),
    tokensSaturated: flag(input.tokensSaturated),
    durationMs: count(input.durationMs),
    generationSeconds: count(input.generationSeconds),
    receivedChars: count(input.receivedChars),
    outcome,
    category: label(input.category),
    retry: flag(input.retry),
    driverRetryFollows: flag(input.driverRetryFollows),
    summaryRequest: flag(input.summaryRequest),
    afterTransition: flag(input.afterTransition),
  };
}

// Запись строки. Файл больше предела переименовывается в requests.jsonl.1
// (прежний .1 заменяется), так что на диске не больше двух пределов.
export function appendRequest(stateDir, input, { maxBytes = DEFAULT_METRICS_MAX_BYTES } = {}) {
  const file = requestLogPath(stateDir);
  const line = JSON.stringify(requestRow(input)) + "\n";
  mkdirSync(join(stateDir, REQUEST_LOG_DIR), { recursive: true, mode: 0o700 });
  let size = 0;
  try { size = statSync(file).size; } catch {}
  if (size && size + Buffer.byteLength(line) > maxBytes) renameSync(file, file + ".1");
  appendFileSync(file, line, { mode: 0o600 });
}

function readRows(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  return rows;
}

// Строки обоих файлов (старый .1 первым), по возрастанию времени записи.
export function readRequests(stateDir) {
  const file = requestLogPath(stateDir);
  return [...readRows(file + ".1"), ...readRows(file)];
}

// Удаляет строки старше срока хранения; пустые файлы удаляются.
export function pruneRequests(stateDir, { retentionMs = DEFAULT_METRICS_RETENTION_MS, now = Date.now() } = {}) {
  const file = requestLogPath(stateDir);
  let removed = 0;
  for (const target of [file + ".1", file]) {
    if (!existsSync(target)) continue;
    const lines = readFileSync(target, "utf8").split("\n").filter(Boolean);
    const kept = lines.filter((line) => {
      try { return now - Date.parse(JSON.parse(line).ts) <= retentionMs; } catch { return false; }
    });
    removed += lines.length - kept.length;
    if (!kept.length) rmSync(target, { force: true });
    else if (kept.length !== lines.length) writeFileSync(target, kept.join("\n") + "\n", { mode: 0o600 });
  }
  return removed;
}

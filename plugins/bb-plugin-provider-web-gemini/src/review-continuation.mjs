import { limitResult } from "./web-tools.mjs";

const SUMMARY_BYTES = 8_000;
const SECTIONS = ["Проверено", "Находки", "Прочитанные файлы", "Открытые вопросы", "План"];

export function summaryRequest(toolResults) {
  return [
    toolResults,
    "Сожми состояние ревью для продолжения в новом чате. Используй ровно эти заголовки Markdown второго уровня:",
    SECTIONS.map((section) => "## " + section).join("\n"),
    "Укажи проверенные места, находки с путями и строками, прочитанные файлы и диапазоны, открытые вопросы и следующий шаг. " +
      "Отмечай неподтверждённое. Ответ до 2500 знаков, без вызовов инструментов и без финального вердикта.",
  ].join("\n\n");
}

export function extractSummary(reply, mask) {
  const { output: text } = limitResult(mask(String(reply?.rawText || reply?.text || "").trim()), SUMMARY_BYTES, "");
  if (!SECTIONS.every((section) => new RegExp(`^## ${section}\\s*$`, "m").test(text))) return null;
  return text;
}

export function summarizeExchanges(exchanges, mask) {
  const excerpts = [];
  let remaining = SUMMARY_BYTES;
  for (const { kind, name, text } of [...exchanges].reverse()) {
    if (remaining < 160) break;
    if (kind !== "reply" && kind !== "tool-result" && kind !== "repair") continue;
    const body = mask(text).trim();
    if (!body) continue;
    const heading = name ? `[Результат ${mask(name)}]\n` : kind === "repair" ? "[Запрос исправления]\n" : "[Ответ модели]\n";
    const { output: snippet } = limitResult(body, Math.min(1400, remaining - Buffer.byteLength(heading) - 16), "");
    const entry = heading + snippet + (snippet === body ? "" : "\n[…]");
    excerpts.unshift(entry);
    remaining -= Buffer.byteLength(entry) + 2;
  }
  return excerpts.join("\n\n") || "Проверка прервалась до получения результатов. Начни с незакрытых пунктов задачи.";
}

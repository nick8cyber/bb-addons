// AI Studio outcome codes and pool effects (provider-web-gemini-aistudio.md §8).
import { BUILTIN_QUOTA_PATTERNS, BUILTIN_UNAVAILABLE_PATTERNS, createWatchdogPatternRegExp } from "./watchdog-patterns.mjs";

const HOUR = 3_600_000;
const STUDIO = "WEB_GEMINI_AISTUDIO_";
const rows = new Map([
  [STUDIO + "UNAVAILABLE", ["site-unavailable", "site unavailable", 0, true]],
  [STUDIO + "SITE_LIMIT", ["site-limit", "site limit reached", 0, true, "site-limit"]],
  // provider-argon §3.4 r38: кулдаун запрошенной модели на аккаунте (6 ч)
  // пишет сервер; аккаунт не паркуется.
  [STUDIO + "MODEL_MISSING", ["model-missing", "model not offered", 0, true]],
  [STUDIO + "LEVEL_MISSING", ["request-unsupported", "thinking level not offered"]],
  [STUDIO + "MODEL_UNKNOWN", ["request-unsupported", "model has no site id"]],
  [STUDIO + "AUTH", ["auth-dead", "sign-in required", 7 * 24 * HOUR, true, "auth-dead"]],
  ["WEB_GEMINI_UNKNOWN_DIALOG", ["unknown-dialog", "unknown dialog", 15 * 60_000, true, "unknown-dialog"]],
  [STUDIO + "ACCOUNT_BLOCKED", ["human-action", "account blocked by site", 7 * 24 * HOUR, false, "human-action"]],
  [STUDIO + "PERMISSION", ["human-action", "permission denied by site", HOUR, true, "human-action"]],
  [STUDIO + "SAFETY_BLOCKED", ["safety-blocked", "answer blocked by site safety"]],
  [STUDIO + "UPLOAD_CONSENT", ["upload-consent", "upload consent required"]],
  [STUDIO + "INLINE_TOO_LARGE", ["request-size", "request too large"]],
  [STUDIO + "CONTEXT_OVERFLOW", ["request-size", "request too large"]],
  ["WEB_GEMINI_CONVERSATION_LOST", ["conversation-lost", "conversation lost"]],
  [STUDIO + "CAPTURE_FAILED", ["capture-failed", "capture failed"]],
  [STUDIO + "LAYOUT", ["layout", "page layout changed"]],
  [STUDIO + "PAGE_ERROR", ["site-error", "site error"]],
  [STUDIO + "EMPTY_ANSWER", ["empty-answer", "empty answer"]],
  ["WEB_GEMINI_STALLED", ["transient", "stalled", 0, true]],
  ["WEB_GEMINI_STREAM_TIMEOUT", ["transient", "stream timeout", 0, true]],
]);

export function classifyStudioFailure(err, parseReset, now = Date.now()) {
  const [category, , cooldown = 0, rotatable = false, parkedReason = null] = rows.get(err.code) ?? ["site-error"];
  let cooldownMs = cooldown;
  if (category === "site-limit") {
    const message = err.message ?? "";
    const relative = message.match(/resets? in\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*)+)/i);
    let duration = 0;
    for (const [, value, unit] of relative?.[1]?.matchAll(/(\d+(?:\.\d+)?)\s*([hms])\w*/gi) ?? []) {
      duration += Number(value) * ({ h: HOUR, m: 60_000, s: 1000 })[unit.toLowerCase()];
    }
    const absolute = parseReset(message, now);
    cooldownMs = Math.min(duration || (absolute === null
      ? (/daily|tomorrow/i.test(message) ? 24 * HOUR : 60_000)
      : Math.max(0, absolute - now)), 24 * HOUR);
  }
  return {
    category, cooldownMs, untilMs: cooldownMs ? now + cooldownMs : 0, rotatable, parkedReason,
  };
}

export const WATCHDOG_PATTERNS = Object.freeze(Array.of(
  ...BUILTIN_QUOTA_PATTERNS,
  ...BUILTIN_UNAVAILABLE_PATTERNS,
));
const watchdogPattern = createWatchdogPatternRegExp(WATCHDOG_PATTERNS);

export function filterStudioError(error) {
  const filter = (value) => {
    if (typeof value === "string") return value.replace(watchdogPattern, "-");
    if (Array.isArray(value)) return value.map(filter);
    if (value && typeof value === "object") return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, filter(item)])
    );
    return value;
  };
  return filter(error);
}

const duration = (ms = 0) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
};

export function studioOutcomeReason(err, evidence, { accounts = 0, retries = 0, waitedMs = 0, emptyAnswer = null } = {}) {
  const [category, prefix] = rows.get(err?.code) ?? ["site-error", "site error"];
  let lead = prefix;
  let fields = "";
  if (category === "site-unavailable") {
    const kind = ["capacity", "throttled", "internal"].includes(err.kind) ? err.kind : "capacity";
    lead += ` (${kind})`;
  }
  if (category === "site-limit" || category === "site-unavailable") {
    fields = ` accounts=${accounts} retries=${retries} waited=${duration(waitedMs)}`;
  } else if (category === "request-size" && Number.isFinite(err.limit)) {
    const unit = ["chars", "bytes", "tokens"].find((unit) => Number.isFinite(err[unit]));
    if (unit) fields = ` ${unit}=${err[unit]} limit=${err.limit}`;
  } else if (category === "empty-answer") {
    const info = emptyAnswer ?? err?.emptyAnswer ?? {};
    const asked = info.asked ? "yes" : "no";
    const newChat = ["yes", "no", "too-large"].includes(info.newChat) ? info.newChat : "no";
    const last = info.last === "timeout" ? "timeout" : "empty";
    const generationMs = Number.isFinite(info.generationMs) && info.generationMs >= 0 ? info.generationMs : 0;
    const rounds = Number.isSafeInteger(info.rounds) && info.rounds >= 0 ? info.rounds : 0;
    fields = ` asked=${asked} newChat=${newChat} last=${last} generation=${duration(generationMs)} rounds=${rounds}`;
  } else if (prefix === "stalled") {
    const branch = ["stalled", "target-lost", "still-working"].includes(evidence?.branch) ? evidence.branch : "stalled";
    lead += ` (${branch})`;
    fields = ` noProgress=${duration(evidence?.sinceProgressMs)}`;
  }
  const shortPath = evidence?.evidence?.replace(/^inner-agent\/turns\/[^/]+\//, "") || "none";
  return `${lead}:${fields} evidence=${shortPath}`;
}

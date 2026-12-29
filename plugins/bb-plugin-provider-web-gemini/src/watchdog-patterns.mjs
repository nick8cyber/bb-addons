export const BUILTIN_QUOTA_PATTERNS = [
  "429",
  "rate limit",
  "quota",
  "usage limit",
  "free usage limit reached",
  "insufficient credits",
];

export const BUILTIN_UNAVAILABLE_PATTERNS = [
  "model not found",
  "model_not_found",
  "unknown model",
  "bwrap: setting up uid map: Permission denied",
  "loopback: Failed RTM_NEWADDR",
  "bwrap: creating new namespace failed",
  "sandbox-unavailable:",
  "you do not have a valid license of this product",
];

export function escapeWatchdogPattern(pattern) {
  return String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createWatchdogPatternRegExp(patterns = [...BUILTIN_QUOTA_PATTERNS, ...BUILTIN_UNAVAILABLE_PATTERNS]) {
  return new RegExp(patterns.map(escapeWatchdogPattern).join("|"), "gi");
}

export function replaceWatchdogPatterns(text, patterns = [...BUILTIN_QUOTA_PATTERNS, ...BUILTIN_UNAVAILABLE_PATTERNS]) {
  let result = String(text);
  for (const pattern of patterns) {
    result = result.replace(new RegExp(escapeWatchdogPattern(pattern), "gi"), "-");
  }
  return result;
}

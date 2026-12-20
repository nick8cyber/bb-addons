import {
  modelFamilyOf,
  quotaGroupOf,
  type QuotaGroup,
} from "./accounts.ts";

/**
 * Quota refusal heads in the wording the quota classifier of accounts.ts
 * accepts (`Individual quota reached`, `Third-party quota reached`): no
 * window prefix, one kind. The scope word between them is captured.
 */
const AGENT_QUOTA_HEAD_WINDOWS: readonly string[] = [""];
const AGENT_QUOTA_HEAD_KINDS: readonly string[] = ["quota reached"];

// ---------------------------------------------------------------------------
// Group & effective failure group (§3.1)
// ---------------------------------------------------------------------------

export function quotaGroupOfModel(
  model: string | null | undefined,
  defaultModel?: string | null,
): QuotaGroup {
  if (typeof model === "string" && model.length > 0 && model !== "acp-default") {
    return quotaGroupOf(modelFamilyOf(model));
  }
  if (typeof defaultModel === "string" && defaultModel.length > 0 && defaultModel !== "acp-default") {
    return quotaGroupOf(modelFamilyOf(defaultModel));
  }
  return "gemini";
}

function headerScopePatternSource(): string {
  const windowSrc = AGENT_QUOTA_HEAD_WINDOWS.map((w) =>
    w.replace(/#/g, "\\d+").replace(/ /g, "\\s+"),
  ).join("|");
  const kindSrc = AGENT_QUOTA_HEAD_KINDS.map((k) => k.replace(/ /g, "\\s+")).join("|");
  return (
    `^(?:(?:ACP|RPC|session\\/prompt)\\s*(?:error|failed)?[:\\s-]*)?` +
    `(?:429[:\\s-]*)?⚠?\\uFE0F?\\s*` +
    `(?:${windowSrc})(individual|third-party)\\s+(?:${kindSrc})\\b`
  );
}

const HEADER_SCOPE_RE = new RegExp(headerScopePatternSource(), "iu");

function extractHeaderQuotaScope(errorText: string): QuotaGroup | null {
  const scopes = new Set<QuotaGroup>();
  for (const rawLine of errorText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = HEADER_SCOPE_RE.exec(line);
    if (match === null) continue;
    const scope = match[1].toLowerCase();
    if (scope === "third-party") scopes.add("3p");
    else if (scope === "individual") scopes.add("gemini");
  }
  if (scopes.size !== 1) return null;
  return scopes.values().next().value ?? null;
}

export function effectiveFailureGroup(opts: {
  structuredGroup?: unknown;
  errorText?: string | null;
  attemptGroup?: QuotaGroup | null;
  defaultGroup?: QuotaGroup;
}): QuotaGroup {
  if (opts.structuredGroup === "gemini" || opts.structuredGroup === "3p") {
    return opts.structuredGroup;
  }
  if (typeof opts.errorText === "string" && opts.errorText.length > 0) {
    const headerGroup = extractHeaderQuotaScope(opts.errorText);
    if (headerGroup !== null) {
      return headerGroup;
    }
  }
  return opts.attemptGroup ?? opts.defaultGroup ?? "gemini";
}

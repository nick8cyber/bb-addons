/**
 * Quota groups of the account pool (provider-agy-account-pool §4.1).
 *
 * Antigravity keeps two independent quota groups per account: `"3p"` for
 * Claude and GPT families and `"gemini"` for native models. A new turn is
 * routed by the group of its resolved model (`modelGroup`); an accepted quota
 * refusal resolves to exactly one `effectiveGroup` that the cooldown, the
 * sibling search, the nearest-reset estimate and the `provider.rateLimits`
 * event all use.
 */
import { modelFamilyOf, quotaGroupOf, type QuotaGroup } from "./accounts.ts";

/**
 * Group of a model id. A missing model (or the ACP placeholder
 * `acp-default`) takes the group of the default model; until that is known
 * the fallback is `"gemini"`.
 */
export function quotaGroupOfModel(
  model: string | null | undefined,
  defaultModel?: string | null,
): QuotaGroup {
  if (typeof model === "string" && model.length > 0 && model !== "acp-default") {
    return quotaGroupOf(modelFamilyOf(model));
  }
  if (
    typeof defaultModel === "string" &&
    defaultModel.length > 0 &&
    defaultModel !== "acp-default"
  ) {
    return quotaGroupOf(modelFamilyOf(defaultModel));
  }
  return "gemini";
}

/**
 * A quota refusal header at the start of a line, in the wording the quota
 * classifier accepts (`AGENT_QUOTA_MESSAGE_PATTERN` in accounts.ts:
 * "Individual quota reached", "Third-party quota reached"), optionally after
 * the ACP/RPC error prefix and the 429 code. The captured word is the scope.
 * A quoted header inside prose and scope words in the body do not match.
 */
const HEADER_SCOPE_RE =
  /^(?:(?:ACP|RPC|session\/prompt)\s*(?:error|failed)?[:\s-]*)?(?:429[:\s-]*)?⚠?\uFE0F?\s*(individual|third-party)\s+quota\s+reached\b/iu;

/**
 * The scope of the recognized quota header, or null when no line carries
 * one or the lines disagree. Body hints ("switch to Gemini models") never
 * count.
 */
function headerQuotaScope(errorText: string): QuotaGroup | null {
  const scopes = new Set<QuotaGroup>();
  for (const rawLine of errorText.split(/\r?\n/u)) {
    const match = HEADER_SCOPE_RE.exec(rawLine.trim());
    if (match === null) {
      continue;
    }
    scopes.add(match[1].toLowerCase() === "third-party" ? "3p" : "gemini");
  }
  if (scopes.size !== 1) {
    return null;
  }
  return scopes.values().next().value ?? null;
}

/**
 * `effectiveGroup` of an accepted quota refusal (§4.1): an unambiguous
 * structured group field, then the unambiguous scope of the recognized quota
 * header (`third-party` → `3p`, `individual` → `gemini`), then the model
 * group of the failed attempt saved when it was sent.
 */
export function effectiveFailureGroup(opts: {
  structuredGroup?: unknown;
  errorText?: string | null;
  attemptGroup?: QuotaGroup | null;
}): QuotaGroup {
  if (opts.structuredGroup === "gemini" || opts.structuredGroup === "3p") {
    return opts.structuredGroup;
  }
  if (typeof opts.errorText === "string" && opts.errorText.length > 0) {
    const headerGroup = headerQuotaScope(opts.errorText);
    if (headerGroup !== null) {
      return headerGroup;
    }
  }
  return opts.attemptGroup ?? "gemini";
}

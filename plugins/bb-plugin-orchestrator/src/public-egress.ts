/**
 * orchestrator §64 (r34.96, PLUG-648, ADR-0109): untrusted `public` gateway
 * preparation, packet redaction/assessment, guarded route classification,
 * and safe round return (`finishPublicRound`).
 *
 * Fail-closed: no raw secret values, paths, or fragments ever reach attach,
 * logs, events, or refusal messages.
 */
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import path from "node:path";
import { checkRolePackEntry, parseRawDiffZ, scanAddedLinesCore, type AddedLine } from "../hooks/leak-scan.js";
import type { Policy, PolicyPublicEgress, PolicyRoute } from "./policy.js";
import {
  checkPublicReviewText,
  collectPublicReviewView,
  installProjectAttributes,
  PublicDlpViolationError,
  PublicScopeViolationError,
  scanPublicTree,
} from "./public-review-range.js";
import { loadStaticReviewProjectRules } from "./public-review-rules.js";
import {
  identityEnv,
  openPrivateGitCopy,
  projectConfigValue,
  projectGit,
  PublicGitUnsafeError,
  trustedGitEnv,
  type PrivateGitCopy,
} from "./trusted-git.js";
import {
  createDlpEngine,
  extractSecretCandidates,
  type DlpRedactionEngine,
  type DlpRedactionOptions,
} from "./zero-leak-dlp.js";
import {
  effectiveRouteTrust,
  parseDelegateAttach,
  serializeDelegateAttach,
} from "./zero-leak-gate.js";
import { matchesConfidentialPath, normalizeGlob } from "./zero-leak-glob.js";
import {
  collectAndApplySandboxPatch,
  destroySnapshotSandbox,
  type CollectPatchFailureCode,
  type SandboxHandle,
} from "./zero-leak-sandbox.js";

export {
  hasInvisibleReviewChars,
  maskStaticReviewText,
  reviewTaskKeysPreserved,
  STATIC_REVIEW_HIDDEN_PATHS,
  STATIC_REVIEW_MASK_RULES,
  STATIC_REVIEW_MAX_DIFF_BYTES,
} from "./public-review-rules.js";

/** §64.2 п.4: gateways that must NEVER be dispatched directly (even on `publicProjects`). */
export const ALWAYS_GUARDED_GATEWAYS = ["a6api"] as const;

/** §64.7 п.6: providers whose review reads the pinned range as Git objects and
 * runs no command on the host. Only their OK opens a public result. */
export const STATIC_REVIEW_PROVIDERS = ["acp-web-gemini", "acp-web-gemini-aistudio"] as const;

/** §64.2 п.1: defaults and ceilings for `policy.publicEgress`. */
export const DEFAULT_PUBLIC_EGRESS_PORT = 18791;
export const MAX_PUBLIC_EGRESS_GATEWAYS = 32;
export const PUBLIC_PACKET_MAX_BYTES = 256 * 1024;

/** §64.3 п.2: built-in closed path patterns (`.env.example` is explicitly allowed). */
export const BUILTIN_CLOSED_PATHS = [
  ".env*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  ".ssh/**",
  ".aws/**",
  ".netrc",
  "secrets/**",
] as const;

/** §64.3 п.1: constant packet footer (no BB commands, no host/project identity). */
export const PUBLIC_PACKET_FOOTER = [
  "---",
  "Environment constraints:",
  "- Working directory is `/workspace`.",
  "- Network access is disabled.",
  "- Put your final summary in your last message.",
].join("\n");

export type PublicEgressVerdict = "clean" | "redacted" | "blocked";

export type PublicEgressBlockReason =
  | "closed-path"
  | "residual-finding"
  | "attachment-not-text"
  | "packet-too-large"
  | "scan-failed";

export interface PublicEgressAttach {
  verdict: PublicEgressVerdict;
  reasons: PublicEgressBlockReason[];
  counts: Record<string, number>;
  sha256: string;
  denied?: boolean;
  /** §64.7 п.3: every commit this round ever produced, written before its
   * ref exists and only ever appended to. Provenance (п.6) reads it at any
   * status of the round. */
  shas?: string[];
}

const PUBLIC_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Commits of a public round recorded in its attach (§64.7 п.3). Read apart
 * from the verdict: a damaged verdict must not hide where a commit is from. */
export function attachPublicShas(attach: string | null | undefined): string[] {
  const raw = parseDelegateAttach(attach).public_egress as { shas?: unknown } | null | undefined;
  return Array.isArray(raw?.shas)
    ? raw.shas.filter((sha): sha is string => typeof sha === "string" && PUBLIC_SHA_RE.test(sha))
    : [];
}

export function withPublicSha(attach: string | null | undefined, sha: string): string | null {
  const obj = parseDelegateAttach(attach);
  const prev = obj.public_egress && typeof obj.public_egress === "object" ? obj.public_egress : {};
  obj.public_egress = { ...prev, shas: [...new Set([...attachPublicShas(attach), sha])] };
  return serializeDelegateAttach(obj);
}

export function attachPublicEgress(
  attach: string | null | undefined,
): PublicEgressAttach | null {
  const raw = parseDelegateAttach(attach).public_egress;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Partial<PublicEgressAttach>;
  if (r.verdict !== "clean" && r.verdict !== "redacted" && r.verdict !== "blocked") {
    return null;
  }
  const reasons = Array.isArray(r.reasons)
    ? r.reasons.filter((x): x is PublicEgressBlockReason => typeof x === "string")
    : [];
  const counts: Record<string, number> = {};
  if (r.counts && typeof r.counts === "object" && !Array.isArray(r.counts)) {
    for (const [k, v] of Object.entries(r.counts)) {
      if (typeof v === "number" && Number.isFinite(v)) counts[k] = v;
    }
  }
  return {
    verdict: r.verdict,
    reasons,
    counts,
    sha256: typeof r.sha256 === "string" ? r.sha256 : "",
    ...(r.denied === true ? { denied: true } : {}),
    ...(attachPublicShas(attach).length ? { shas: attachPublicShas(attach) } : {}),
  };
}

/** A new verdict never erases where earlier commits came from. */
const keptShas = (attach: string | null | undefined): { shas?: string[] } => {
  const shas = attachPublicShas(attach);
  return shas.length ? { shas } : {};
};

export function withPublicEgress(
  attach: string | null | undefined,
  record: PublicEgressAttach,
): string | null {
  const obj = parseDelegateAttach(attach);
  const prev = attachPublicEgress(attach);
  obj.public_egress = {
    verdict: record.verdict,
    reasons: [...record.reasons],
    counts: { ...record.counts },
    sha256: record.sha256,
    ...(record.denied === true || prev?.denied === true ? { denied: true } : {}),
    ...keptShas(attach),
  };
  return serializeDelegateAttach(obj);
}

export function withPublicEgressDenied(
  attach: string | null | undefined,
): string | null {
  const obj = parseDelegateAttach(attach);
  const prev = attachPublicEgress(attach);
  obj.public_egress = {
    verdict: prev?.verdict ?? "blocked",
    reasons: prev?.reasons ?? ["residual-finding"],
    counts: prev?.counts ?? {},
    sha256: prev?.sha256 ?? "",
    denied: true,
    ...keptShas(attach),
  };
  return serializeDelegateAttach(obj);
}

export function isPublicEgressDenied(
  attach: string | null | undefined,
): boolean {
  const raw = parseDelegateAttach(attach).public_egress;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  return (raw as { denied?: unknown }).denied === true;
}

/** §64.10 п.3: safe log line — never includes raw values, paths, or fragments. */
export function formatPublicEgressLog(input: {
  action: "assessed" | "denied" | "finished";
  taskKey: string;
  verdict: PublicEgressVerdict | string;
  reasons?: readonly string[];
  counts?: Readonly<Record<string, number>>;
}): string {
  const reasons = input.reasons?.length ? input.reasons.join(",") : "none";
  const countsEntries = Object.entries(input.counts ?? {})
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k}:${n}`);
  const counts = countsEntries.length ? countsEntries.join(",") : "0";
  return `public-egress: ${input.action} task=${input.taskKey} verdict=${input.verdict} reasons=${reasons} counts=${counts}`;
}

/** §64.10 п.2: delegation header line for packet assessment / refusal. */
export function formatPublicEgressHeader(input: {
  verdict: PublicEgressVerdict;
  replacements?: number;
  reasons?: readonly string[];
  chosenRoute?: string;
}): string {
  if (input.verdict === "blocked") {
    const reasons = input.reasons?.length ? input.reasons.join(", ") : "blocked";
    return input.chosenRoute
      ? `zero-leak: public закрыт: ${reasons}; маршрут ${input.chosenRoute}`
      : `zero-leak: public закрыт: ${reasons}`;
  }
  return `zero-leak: пакет очищен (замен: ${input.replacements ?? 0})`;
}

// ── Guarded route & gateway classification (§64.2) ──────────────────

const GUARD_SUFFIX = "-guard";

export interface ParsedPiModel {
  providerKey: string;
  gatewayId: string;
  modelId: string;
  isGuardEntry: boolean;
}

/** Parse a `pi` preset model string `<provider>/<model>` into gateway identity. */
export function parsePiGatewayModel(
  model: string | null | undefined,
): ParsedPiModel | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const providerKey = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  if (providerKey.endsWith(GUARD_SUFFIX) && providerKey.length > GUARD_SUFFIX.length) {
    return {
      providerKey,
      gatewayId: providerKey.slice(0, -GUARD_SUFFIX.length),
      modelId,
      isGuardEntry: true,
    };
  }
  return {
    providerKey,
    gatewayId: providerKey,
    modelId,
    isGuardEntry: false,
  };
}

export function guardedGatewaysOf(
  policy: Pick<Policy, "publicEgress"> | null | undefined,
): string[] {
  return policy?.publicEgress?.gateways ? [...policy.publicEgress.gateways] : [];
}

export function isAlwaysGuardedGateway(gatewayId: string): boolean {
  return (ALWAYS_GUARDED_GATEWAYS as readonly string[]).includes(gatewayId);
}

export function isGuardedGateway(
  gatewayId: string,
  policy: Pick<Policy, "publicEgress"> | null | undefined,
): boolean {
  return isAlwaysGuardedGateway(gatewayId) || guardedGatewaysOf(policy).includes(gatewayId);
}

export type GuardedConfigViolation =
  | "direct-untrusted-gateway"
  | "elevated-untrusted-gateway"
  | "gateway-not-configured"
  | "missing-confidential-paths"
  | "workgraph-strict"
  | "unsupported-role";

export interface GuardedRouteClassification {
  /** True when the route is a `pi` `<gw>-guard/<model>` route for an enabled gateway. */
  guarded: boolean;
  /** True when the route/preset touches a guarded gateway (directly or via `-guard`). */
  touchesGuardedGateway: boolean;
  gatewayId?: string;
  upstreamModelId?: string;
  configViolation?: GuardedConfigViolation;
}

const NON_CODE_LEVEL_NAMES = new Set([
  "release-audit",
  "review",
  "spec",
  "architect",
  "research",
]);

/** §64.2 пп. 3–5, п.7: classify whether a route/preset is guarded and whether
 * it violates any §64.2 configuration invariant. */
export function classifyGuardedRoute(input: {
  route: Pick<PolicyRoute, "provider" | "trust" | "model">;
  preset?: { providerId?: string | null; model?: string | null; modelId?: string | null } | null;
  policy?: Pick<Policy, "publicEgress" | "confidentialPaths" | "publicProjects"> | null;
  projectId?: string | null;
  levelName?: string;
  levelRole?: string;
  noCode?: boolean;
  isHelper?: boolean;
  /** §64.2 п.7: the project's effective `workGraph` is `strict` right now. */
  workGraphStrict?: boolean;
}): GuardedRouteClassification {
  const providerId = input.preset?.providerId ?? input.route.provider;
  const rawModel = input.preset?.model ?? input.preset?.modelId ?? input.route.model;
  const parsed = parsePiGatewayModel(rawModel);
  const enabledGateways = new Set(guardedGatewaysOf(input.policy));
  const { trust } = effectiveRouteTrust(input.route);

  if (!parsed || providerId !== "pi") {
    return { guarded: false, touchesGuardedGateway: false };
  }

  const alwaysGuarded = isAlwaysGuardedGateway(parsed.gatewayId);
  const enabled = enabledGateways.has(parsed.gatewayId);
  const controlled = alwaysGuarded || enabled;

  if (!controlled && !parsed.isGuardEntry) {
    return { guarded: false, touchesGuardedGateway: false };
  }

  // §64.2 п.5: trust elevation on a guarded gateway (direct or via `-guard`) is forbidden.
  if (controlled && trust !== "public") {
    return {
      guarded: parsed.isGuardEntry && enabled,
      touchesGuardedGateway: true,
      gatewayId: parsed.gatewayId,
      upstreamModelId: parsed.modelId,
      configViolation: "elevated-untrusted-gateway",
    };
  }

  // §64.2 п.4: direct preset `<gw>/...` for `a6api` or any gateway in `publicEgress.gateways` is forbidden.
  if (!parsed.isGuardEntry && controlled) {
    return {
      guarded: false,
      touchesGuardedGateway: true,
      gatewayId: parsed.gatewayId,
      upstreamModelId: parsed.modelId,
      configViolation: "direct-untrusted-gateway",
    };
  }

  // `<gw>-guard/...` for a gateway that is not enabled in `publicEgress.gateways`.
  if (parsed.isGuardEntry && !enabled) {
    if (alwaysGuarded) {
      return {
        guarded: false,
        touchesGuardedGateway: true,
        gatewayId: parsed.gatewayId,
        upstreamModelId: parsed.modelId,
        configViolation: "gateway-not-configured",
      };
    }
    return { guarded: false, touchesGuardedGateway: false };
  }

  // From here: trust === "public", providerId === "pi", `<gw>-guard/<model>`, `<gw>` in `publicEgress.gateways`.
  // §64.2 п.7: in `strict` the `checks` node comes before the review and would
  // run a tree nobody has admitted.
  if (input.workGraphStrict === true) {
    return {
      guarded: true,
      touchesGuardedGateway: true,
      gatewayId: parsed.gatewayId,
      upstreamModelId: parsed.modelId,
      configViolation: "workgraph-strict",
    };
  }
  // §64.2 п.7: only code-producing `executor` delegations may run under the guard.
  const unsupportedRole =
    input.isHelper === true ||
    input.noCode === true ||
    (input.levelRole !== undefined && input.levelRole !== "executor") ||
    (input.levelName !== undefined && NON_CODE_LEVEL_NAMES.has(input.levelName));
  if (unsupportedRole) {
    return {
      guarded: true,
      touchesGuardedGateway: true,
      gatewayId: parsed.gatewayId,
      upstreamModelId: parsed.modelId,
      configViolation: "unsupported-role",
    };
  }

  // §64.2 п.3: private project in `publicEgress.projects` must have non-empty `confidentialPaths`.
  const projectId = input.projectId?.trim() ?? "";
  const inPublicProjects = Boolean(projectId && (input.policy?.publicProjects ?? []).includes(projectId));
  const inEgressProjects = Boolean(projectId && (input.policy?.publicEgress?.projects ?? []).includes(projectId));
  const hasConfidentialPaths = (input.policy?.confidentialPaths ?? []).length > 0;
  if (!inPublicProjects && inEgressProjects && !hasConfidentialPaths) {
    return {
      guarded: true,
      touchesGuardedGateway: true,
      gatewayId: parsed.gatewayId,
      upstreamModelId: parsed.modelId,
      configViolation: "missing-confidential-paths",
    };
  }

  return {
    guarded: true,
    touchesGuardedGateway: true,
    gatewayId: parsed.gatewayId,
    upstreamModelId: parsed.modelId,
  };
}

// ── Closed path matching (§64.3 п.2) ────────────────────────────────

function normalizeRelPath(raw: string): string {
  return normalizeGlob(String(raw ?? "").replace(/\\/g, "/"));
}

/** §64.3 п.2: `.env*` except `.env.example`, plus keys/certs/ssh/aws/netrc/secrets. */
export function matchesBuiltinClosedPath(rawPath: string): boolean {
  const rel = normalizeRelPath(rawPath);
  if (!rel) return false;
  const base = path.posix.basename(rel);
  if (base.toLowerCase() === ".env.example") return false;
  // Basename-level checks so nested files like `deploy/.env.prod` or `certs/a.pem` also match.
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".netrc" ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519") ||
    /\.(?:pem|key|p12|pfx)$/i.test(base)
  ) {
    return true;
  }
  return matchesConfidentialPath(rel, BUILTIN_CLOSED_PATHS);
}

export function matchesConfiguredClosedPath(
  rawPath: string,
  confidentialPaths: readonly string[] | null | undefined,
): boolean {
  const patterns = (confidentialPaths ?? []).map(normalizeGlob).filter(Boolean);
  if (!patterns.length) return false;
  const rel = normalizeRelPath(rawPath);
  if (!rel) return false;
  return matchesConfidentialPath(rel, patterns);
}

export function matchesAnyClosedPath(
  rawPath: string,
  confidentialPaths: readonly string[] | null | undefined,
): boolean {
  return (
    matchesConfiguredClosedPath(rawPath, confidentialPaths) ||
    matchesBuiltinClosedPath(rawPath)
  );
}

/** Extract path-like tokens mentioned in free text (skipping URLs). */
export function extractMentionedPaths(text: string): string[] {
  const out = new Set<string>();
  // Strip URLs so `https://example.com/a/b` isn't misread as a repo path.
  const withoutUrls = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  // Tokens with slashes (e.g. `src/auth/secret.ts`, `./secrets/foo.json`, `.ssh/config`).
  for (const m of withoutUrls.matchAll(/(?:^|[\s"'`(\[{,;:])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g)) {
    const candidate = m[1]!.replace(/[.,;:)\]}'"`]+$/, "");
    if (candidate && !candidate.startsWith("//")) out.add(candidate);
  }
  // Standalone sensitive dotfiles / filenames (e.g. `.env`, `.env.local`, `prod.pem`).
  for (const m of withoutUrls.matchAll(/(?:^|[\s"'`(\[{,;:])(\.env(?:\.[A-Za-z0-9._-]+)?|\.netrc|id_rsa(?:\.[A-Za-z0-9._-]+)?|id_ed25519(?:\.[A-Za-z0-9._-]+)?|[A-Za-z0-9._-]+\.(?:pem|key|p12|pfx))(?=$|[\s"'`)\]},;:])/gi)) {
    out.add(m[1]!);
  }
  return [...out];
}

// ── Redaction & Re-scan (§64.3 п.3–4) ───────────────────────────────

const PUBLIC_EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PUBLIC_BB_ID_RE = /\b(?:thr|proj|env|host)_[A-Za-z0-9]{4,}\b/gi;
const PUBLIC_HOST_PATH_RE =
  /(?:\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>)\]},;]*)?|\/opt\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>)\]},;]*)?)/g;

export interface PublicRedactionResult {
  redacted: string;
  replacements: number;
  counts: Record<string, number>;
}

/** §64.3 п.3: redact text using the shared `DlpRedactionEngine` plus one-way
 * `__BB_REDACTED_SECRET_<N>__` masking for emails and BB IDs (`thr_`, `proj_`,
 * `env_`, `host_`), and host path scrubbing. */
export function redactPublicText(
  text: string,
  dlp: DlpRedactionEngine,
  opts: { sourceFile?: string } = {},
): PublicRedactionResult {
  const counts: Record<string, number> = {};
  const bump = (category: string, n = 1) => {
    if (n <= 0) return;
    counts[category] = (counts[category] ?? 0) + n;
  };

  let out = dlp.redactText(text, { sourceFile: opts.sourceFile });
  if (out !== text) {
    // Estimate DLP category counts from masks introduced in `out`.
    const secretMasks = (out.match(/__BB_REDACTED_SECRET_\d+__/g)?.length ?? 0) -
      (text.match(/__BB_REDACTED_SECRET_\d+__/g)?.length ?? 0);
    const hostMasks = (out.match(/\bhost-\d+\.bb-mask\.internal\b/g)?.length ?? 0) -
      (text.match(/\bhost-\d+\.bb-mask\.internal\b/g)?.length ?? 0);
    const ipMasks = (out.match(/\b198\.51\.100\.\d+\b/g)?.length ?? 0) -
      (text.match(/\b198\.51\.100\.\d+\b/g)?.length ?? 0);
    const threadMasks = (out.match(/\bthr_MASKED_\d+\b/g)?.length ?? 0) -
      (text.match(/\bthr_MASKED_\d+\b/g)?.length ?? 0);
    const taskMasks = (out.match(/\bTASK_MASKED_\d+\b/g)?.length ?? 0) -
      (text.match(/\bTASK_MASKED_\d+\b/g)?.length ?? 0);
    const pathMasks = (out.match(/\[path\]/g)?.length ?? 0) -
      (text.match(/\[path\]/g)?.length ?? 0);
    bump("secrets", Math.max(0, secretMasks));
    bump("hosts", Math.max(0, hostMasks + ipMasks));
    bump("bbIds", Math.max(0, threadMasks));
    bump("taskKeys", Math.max(0, taskMasks));
    bump("paths", Math.max(0, pathMasks));
  }

  // Mask any remaining email addresses one-way with `__BB_REDACTED_SECRET_<N>__`.
  out = out.replace(new RegExp(PUBLIC_EMAIL_RE.source, "g"), (match) => {
    if (match.toLowerCase().endsWith(".bb-mask.internal")) return match;
    bump("emails");
    return dlp.maskOneWaySecret(match, opts.sourceFile);
  });

  // Mask any remaining BB identifiers (`thr_`, `proj_`, `env_`, `host_`) one-way.
  out = out.replace(new RegExp(PUBLIC_BB_ID_RE.source, "gi"), (match) => {
    if (/^thr_MASKED_\d+$/i.test(match)) return match;
    bump("bbIds");
    return dlp.maskOneWaySecret(match, opts.sourceFile);
  });

  // Scrub any remaining host home/opt paths not already in `dlp.options.hostPaths`.
  out = out.replace(new RegExp(PUBLIC_HOST_PATH_RE.source, "g"), (match) => {
    if (/^\/(?:home|Users)\/example(?:\/|$)/.test(match)) return match;
    bump("paths");
    return "[path]";
  });

  const replacements = Object.values(counts).reduce((a, b) => a + b, 0);
  // If `out !== text` (e.g. an already-existing mask was normalized), ensure replacements >= 1.
  const total = out !== text && replacements === 0 ? 1 : replacements;
  if (out !== text && replacements === 0) bump("other", 1);
  return { redacted: out, replacements: total, counts };
}

export interface PublicScanResult {
  clean: boolean;
  findingCount: number;
  categories: Record<string, number>;
}

/** §64.3 п.4: re-scan already-redacted text with `scanAddedLinesCore`
 * (`flagThreadIds: true`) and `extractSecretCandidates`. Returns ONLY counts
 * and categories — never values or fragments. */
export function scanPublicText(
  text: string,
  opts: {
    file?: string;
    hostname?: string;
    knownSecrets?: readonly string[];
    extraScanner?: (text: string) => readonly string[];
  } = {},
): PublicScanResult {
  const file = opts.file ?? "packet.txt";
  const lines: AddedLine[] = text.split("\n").map((lineText, idx) => ({
    file,
    line: idx + 1,
    text: lineText,
  }));
  const coreFindings = scanAddedLinesCore(lines, {
    allow: [],
    allowedEmails: [],
    threadIds: true,
    flagThreadIds: true,
    allowCategories34: false,
    hostname: opts.hostname ?? osHostname(),
  });
  const secretCandidates = extractSecretCandidates(text, opts.knownSecrets);
  const extraKinds = opts.extraScanner ? opts.extraScanner(text) : [];

  const categories: Record<string, number> = {};
  const bump = (cat: string, n = 1) => {
    if (n <= 0) return;
    categories[cat] = (categories[cat] ?? 0) + n;
  };
  for (const f of coreFindings) {
    bump(f.kind);
  }
  if (secretCandidates.length > 0) {
    bump("secret-candidate", secretCandidates.length);
  }
  for (const kind of extraKinds) {
    bump(kind);
  }
  const findingCount = coreFindings.length + secretCandidates.length + extraKinds.length;
  return {
    clean: findingCount === 0,
    findingCount,
    categories,
  };
}

// ── Whitelist Packet Builder & Assessment (§64.3) ───────────────────

export interface PublicPacketSpecSection {
  path?: string;
  heading?: string;
  content: string;
}

export interface PublicPacketTextAttachment {
  name: string;
  content: string;
}

export interface BuildPublicPacketInput {
  title?: string | null;
  description?: string | null;
  instructions?: string | null;
  designCheckPacket?: string | null;
  specSections?: readonly PublicPacketSpecSection[];
  attachments?: readonly PublicPacketTextAttachment[];
}

/** §64.3 п.1: assemble the task packet strictly by whitelist.
 * Comments, project name/id, preset instructions, and `bb` commands are never included. */
export function buildPublicPacket(input: BuildPublicPacketInput): string {
  const sections: string[] = [];
  const title = input.title?.trim();
  const description = input.description?.trim();
  if (title) sections.push(`# ${title}`);
  if (description) sections.push(description);

  const instructions = input.instructions?.trim();
  if (instructions) {
    sections.push(`## Instructions\n\n${instructions}`);
  }

  const designCheck = input.designCheckPacket?.trim();
  if (designCheck) {
    sections.push(`## Design Check\n\n${designCheck}`);
  }

  if (input.specSections?.length) {
    const parts: string[] = [];
    for (const sec of input.specSections) {
      const label = [sec.path, sec.heading].filter(Boolean).join(" — ");
      const body = sec.content.trim();
      if (!body) continue;
      parts.push(label ? `### ${label}\n\n${body}` : body);
    }
    if (parts.length) sections.push(`## Specification\n\n${parts.join("\n\n")}`);
  }

  if (input.attachments?.length) {
    const parts: string[] = [];
    for (const att of input.attachments) {
      parts.push(`### Attachment: ${att.name}\n\n${att.content}`);
    }
    if (parts.length) sections.push(`## Attachments\n\n${parts.join("\n\n")}`);
  }

  sections.push(PUBLIC_PACKET_FOOTER);
  return sections.join("\n\n");
}

const BINARY_ATTACHMENT_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|svg|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|wasm|bin|exe|dll|so|dylib|mp3|mp4|wav|ogg|webm|mov|avi|ttf|otf|woff2?|eot|sqlite|db)$/i;

export interface RawPublicAttachment {
  name: string;
  /** Optional relative path or mime type for closed-path / text checks. */
  path?: string;
  mimeType?: string;
  /** Either pre-loaded bytes/string or a lazy reader (errors → `scan-failed`). */
  content?: string | Buffer | Uint8Array;
  read?: () => Buffer | Uint8Array | string | Promise<Buffer | Uint8Array | string>;
}

export interface AssessPublicPacketInput {
  title?: string | null;
  description?: string | null;
  instructions?: string | null;
  designCheckPacket?: string | null;
  specSections?: readonly PublicPacketSpecSection[];
  attachments?: readonly RawPublicAttachment[];
  /** Saved/attached repo paths associated with the task. */
  savedPaths?: readonly string[];
  /** Changed files on the task's branch (from `collectTaskDiffs`). */
  changedFiles?: readonly string[];
  /** True when branch diff could not be read (fail-closed → `closed-path`). */
  diffFailed?: boolean;
  /** Policy `confidentialPaths`. */
  confidentialPaths?: readonly string[];
  /** Shared DLP engine (created if omitted). */
  dlp?: DlpRedactionEngine;
  /** DLP options used when creating an engine if `dlp` is omitted. */
  dlpOptions?: DlpRedactionOptions;
  /** Hostname for residual scan (defaults to `os.hostname()`). */
  hostname?: string;
  /** Optional extra scan hook (e.g. test rule not covered by DLP). */
  extraScanner?: (text: string) => readonly string[];
  /** Override max packet size in bytes (default 256 KiB). */
  maxBytes?: number;
}

export interface AssessPublicPacketResult {
  verdict: PublicEgressVerdict;
  reasons: PublicEgressBlockReason[];
  counts: Record<string, number>;
  replacements: number;
  sha256: string;
  /** Present only when `verdict !== "blocked"`. */
  packet?: string;
  /** Safe record for `delegations.attach.public_egress` (no values/paths/fragments). */
  attachRecord: PublicEgressAttach;
  dlp: DlpRedactionEngine;
}

function isNonTextAttachmentMeta(att: RawPublicAttachment): boolean {
  const mime = att.mimeType?.trim().toLowerCase();
  if (mime) {
    if (
      mime.startsWith("image/") ||
      mime.startsWith("audio/") ||
      mime.startsWith("video/") ||
      mime === "application/octet-stream" ||
      mime === "application/pdf" ||
      mime === "application/zip"
    ) {
      return true;
    }
  }
  const target = att.path ?? att.name;
  return BINARY_ATTACHMENT_EXT_RE.test(target);
}

function decodeUtf8Text(raw: string | Buffer | Uint8Array): string | null {
  if (typeof raw === "string") {
    return raw.includes("\0") ? null : raw;
  }
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/** §64.3: deterministic, fail-closed assessment of a task packet before
 * dispatch to an untrusted gateway. */
export async function assessPublicPacket(
  input: AssessPublicPacketInput,
): Promise<AssessPublicPacketResult> {
  const host = input.hostname ?? osHostname();
  const dlp =
    input.dlp ??
    createDlpEngine({
      ...input.dlpOptions,
      knownHosts: [
        ...(input.dlpOptions?.knownHosts ?? []),
        ...(host.length > 2 ? [host] : []),
      ],
    });
  const maxBytes = input.maxBytes ?? PUBLIC_PACKET_MAX_BYTES;
  const reasons: PublicEgressBlockReason[] = [];
  const addReason = (r: PublicEgressBlockReason) => {
    if (!reasons.includes(r)) reasons.push(r);
  };
  const counts: Record<string, number> = {};
  const mergeCounts = (src: Readonly<Record<string, number>>) => {
    for (const [k, v] of Object.entries(src)) {
      if (v > 0) counts[k] = (counts[k] ?? 0) + v;
    }
  };

  // Canonical hash computed over raw packet inputs (always produced, even on block).
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      title: input.title ?? "",
      description: input.description ?? "",
      instructions: input.instructions ?? "",
      designCheckPacket: input.designCheckPacket ?? "",
      specSections: (input.specSections ?? []).map((s) => ({
        path: s.path ?? "",
        heading: s.heading ?? "",
        content: s.content,
      })),
      savedPaths: input.savedPaths ?? [],
      changedFiles: input.changedFiles ?? [],
      diffFailed: input.diffFailed === true,
    }),
  );

  try {
    const confidentialPaths = input.confidentialPaths ?? [];

    // 1. Validate & decode attachments (closed paths + text UTF-8 check).
    const textAttachments: PublicPacketTextAttachment[] = [];
    for (const att of input.attachments ?? []) {
      const attPath = att.path ?? att.name;
      hash.update(`\0att:${attPath}`);
      if (matchesAnyClosedPath(attPath, confidentialPaths)) {
        addReason("closed-path");
      }
      if (isNonTextAttachmentMeta(att)) {
        addReason("attachment-not-text");
        continue;
      }
      let rawContent: string | Buffer | Uint8Array;
      if (att.read) {
        try {
          rawContent = await att.read();
        } catch {
          addReason("scan-failed");
          continue;
        }
      } else if (att.content !== undefined) {
        rawContent = att.content;
      } else {
        addReason("scan-failed");
        continue;
      }
      hash.update(typeof rawContent === "string" ? rawContent : rawContent);
      const decoded = decodeUtf8Text(rawContent);
      if (decoded === null) {
        addReason("attachment-not-text");
        continue;
      }
      textAttachments.push({ name: att.name, content: decoded });
    }

    // 2. Check saved paths & branch diff files against confidentialPaths + BUILTIN_CLOSED_PATHS.
    if (input.diffFailed === true) {
      addReason("closed-path");
    }
    for (const p of [...(input.savedPaths ?? []), ...(input.changedFiles ?? [])]) {
      if (matchesAnyClosedPath(p, confidentialPaths)) {
        addReason("closed-path");
      }
    }

    // 3. Assemble raw packet by strict whitelist.
    const rawPacket = buildPublicPacket({
      title: input.title,
      description: input.description,
      instructions: input.instructions,
      designCheckPacket: input.designCheckPacket,
      specSections: input.specSections,
      attachments: textAttachments,
    });

    // 4. Check paths mentioned in packet text against `confidentialPaths` ONLY
    // (§64.3 п.2: builtin closed filenames merely mentioned in text do not block).
    for (const mentioned of extractMentionedPaths(rawPacket)) {
      if (matchesConfiguredClosedPath(mentioned, confidentialPaths)) {
        addReason("closed-path");
      }
    }

    // 5. Size ceiling (256 KiB).
    if (Buffer.byteLength(rawPacket, "utf8") > maxBytes) {
      addReason("packet-too-large");
    }

    // 6. Redact with shared DLP + public-egress one-way rules.
    const { redacted, replacements, counts: redactionCounts } = redactPublicText(
      rawPacket,
      dlp,
    );
    mergeCounts(redactionCounts);

    if (Buffer.byteLength(redacted, "utf8") > maxBytes) {
      addReason("packet-too-large");
    }

    // 7. Re-scan redacted packet (single pass; no second redaction attempt).
    const scan = scanPublicText(redacted, {
      file: "public-packet.txt",
      hostname: host,
      knownSecrets: input.dlpOptions?.knownSecrets,
      extraScanner: input.extraScanner,
    });
    if (!scan.clean) {
      addReason("residual-finding");
      mergeCounts({ residual: scan.findingCount });
    }

    const sha256 = hash.digest("hex");
    const verdict: PublicEgressVerdict =
      reasons.length > 0 ? "blocked" : replacements > 0 ? "redacted" : "clean";
    const attachRecord: PublicEgressAttach = {
      verdict,
      reasons: [...reasons],
      counts: { ...counts },
      sha256,
    };
    return {
      verdict,
      reasons,
      counts,
      replacements,
      sha256,
      ...(verdict === "blocked" ? {} : { packet: redacted }),
      attachRecord,
      dlp,
    };
  } catch {
    const sha256 = hash.digest("hex");
    const attachRecord: PublicEgressAttach = {
      verdict: "blocked",
      reasons: ["scan-failed"],
      counts: {},
      sha256,
    };
    return {
      verdict: "blocked",
      reasons: ["scan-failed"],
      counts: {},
      replacements: 0,
      sha256,
      attachRecord,
      dlp,
    };
  }
}

// ── Public Round Return (§64.7 п.3–4) ───────────────────────────────

export interface FinishPublicRoundOptions {
  handle: SandboxHandle;
  repoRoot: string;
  baseSha: string;
  /** §64.7 п.6: the last admitted base of `baseSha`; the review will read
   * everything from it to the result. Without it — the base itself. */
  reviewBase?: (base: string) => Promise<string>;
  taskKey: string;
  round: number;
  route: string;
  dlp: DlpRedactionEngine;
  /** Project whose `context.maskPatterns` the review provider applies. */
  projectId?: string | null;
  reportText?: string;
  comments?: readonly string[];
  confidentialPaths?: readonly string[];
  allowedDomains?: readonly string[];
  /** Paths and file types the delegation may touch (a pinned role pack). */
  scope?: { gitMode: string; allowedPaths: readonly string[] } | null;
  /** Launch metadata file `<sandboxDir>.launch.json` to remove on finish. */
  launchFilePath?: string;
  /** Writes the full SHA into `attach.public_egress` before the commit is
   * carried into the project. A throw means: no ref. */
  recordSha: (sha: string) => void | Promise<void>;
  /** Fault injection for tests. */
  seams?: {
    tempRoot?: string;
    scan?: typeof scanAddedLinesCore;
    onStep?: (step: "sha-recorded" | "ref-created") => void | Promise<void>;
  };
}

export type PublicReturnFailureCode =
  | CollectPatchFailureCode
  | "public-branch-exists"
  | "public-scope-violation"
  | "public-git-unsafe"
  | "public-round-commit-failed";

export type FinishPublicRoundResult =
  | {
      ok: true;
      applied: true;
      branch: string;
      resultSha: string;
      touchedPaths: string[];
      sanitizedReport: string;
      sanitizedComments: string[];
    }
  | {
      ok: true;
      applied: false;
      branch: null;
      resultSha: null;
      touchedPaths: string[];
      sanitizedReport: string;
      sanitizedComments: string[];
    }
  | {
      ok: false;
      code: PublicReturnFailureCode;
      /** The code alone: no path, line or text of the refused tree. */
      message: string;
      denied: true;
    };

function safeBranchSlug(taskKey: string): string {
  const cleaned = taskKey.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "task";
}

const BUILTIN_CLOSED_NON_EXAMPLE_GLOBS = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  ".env.staging",
  ".env.test",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  ".ssh/**",
  ".aws/**",
  ".netrc",
  "secrets/**",
] as const;

const SECRET_MASK_RE = /__BB_REDACTED_SECRET_\d+__/g;

/** §64.7 п.3 / T38: scrub secret masks before passing report/comments through
 * the egress response filter, so external images are neutralized while secret
 * masks are never unmasked and never cause a false report rejection. */
export function preparePublicReportText(text: string | undefined): string {
  if (!text) return "";
  return text.replace(SECRET_MASK_RE, "[redacted]");
}

class PublicReturnError extends Error {
  readonly code: PublicReturnFailureCode;
  constructor(code: PublicReturnFailureCode) {
    super(code);
    this.code = code;
    this.name = "PublicReturnError";
  }
}

const branchExists = async (repoRoot: string, ref: string): Promise<boolean> =>
  (await projectGit(repoRoot, ["show-ref", "--verify", "--quiet", ref], { allow: [1] })).exitCode === 0;

/** §64.7 п.3–4: bring the patch of a public round back as data. Everything
 * happens in a private repository; the project gets checked objects and one
 * new ref, and none of its hooks, filters or drivers runs. */
export async function finishPublicRound(
  opts: FinishPublicRoundOptions,
): Promise<FinishPublicRoundResult> {
  const branch = `bb/${safeBranchSlug(opts.taskKey)}-public-${opts.round}`;
  const ref = `refs/heads/${branch}`;
  let copy: PrivateGitCopy | null = null;
  try {
    copy = await openPrivateGitCopy(opts.repoRoot, opts.seams?.tempRoot);
    const attributes = await installProjectAttributes(copy);
    const [name, email] = [
      await projectConfigValue(opts.repoRoot, "user.name"),
      await projectConfigValue(opts.repoRoot, "user.email"),
    ];
    const base = await copy.line(["rev-parse", "--verify", "--quiet", "--end-of-options", `${opts.baseSha}^{commit}`]);
    await copy.git(["checkout", "-q", "-b", branch, base, "--"]);

    const collect = await collectAndApplySandboxPatch({
      handle: opts.handle,
      targetRepoRoot: copy.workTree,
      dlp: opts.dlp,
      taskKey: opts.taskKey,
      route: opts.route,
      trust: "public",
      reportText: preparePublicReportText(opts.reportText),
      comments: (opts.comments ?? []).map((c) => preparePublicReportText(c)),
      confidentialPaths: [...(opts.confidentialPaths ?? []), ...BUILTIN_CLOSED_NON_EXAMPLE_GLOBS],
      allowedDomains: opts.allowedDomains,
    });
    if (!collect.ok) throw new PublicReturnError(collect.code);
    // Any `.env.*` variant (except `.env.example`) not in the static list.
    if (collect.touchedPaths.some((p) => matchesAnyClosedPath(p, opts.confidentialPaths))) {
      throw new PublicReturnError("confidential-path-violation");
    }
    const { sanitizedReport, sanitizedComments } = collect;
    if (!collect.applied) {
      return {
        ok: true, applied: false, branch: null, resultSha: null, touchedPaths: [], sanitizedReport, sanitizedComments,
      };
    }
    if (!name || !email) throw new Error("the project has no author");
    if (await branchExists(opts.repoRoot, ref)) throw new PublicReturnError("public-branch-exists");

    // Exactly the accepted paths, ignored ones included; no `add -A`.
    await copy.git(["update-index", "-z", "--add", "--remove", "--replace", "--stdin"], {
      input: `${collect.touchedPaths.join("\0")}\0`,
    });
    const tree = await copy.line(["write-tree"]);
    const staged = parseRawDiffZ((await copy.git(
      ["diff-tree", "-r", "--raw", "-z", "--no-abbrev", "--no-renames", base, tree],
    )).stdout);
    const accepted = new Set(collect.touchedPaths);
    if (
      staged.length !== accepted.size ||
      staged.some((entry) =>
        !accepted.has(entry.path) ||
        (opts.scope && checkRolePackEntry(entry, opts.scope.gitMode, opts.scope.allowedPaths) !== null))
    ) {
      throw new PublicReturnError("public-scope-violation");
    }

    const view = await collectPublicReviewView(copy, attributes, await opts.reviewBase?.(base) ?? base, tree);
    await scanPublicTree(copy, attributes, view, opts.seams?.scan);
    const rules = await loadStaticReviewProjectRules(opts.projectId ?? null).catch(() => {
      throw new PublicReturnError("public-scope-violation");
    });
    checkPublicReviewText(view, rules);

    const author = { name, email };
    const resultSha = await copy.line(["commit-tree", tree, "-p", base, "-F", "-"], {
      input: `${opts.taskKey}: public round ${opts.round}\n`,
      env: trustedGitEnv(identityEnv(author)),
    });
    const [header] = (await copy.line(["cat-file", "commit", resultSha])).split("\n\n");
    const links = header!.split("\n").filter((line) => /^(?:tree|parent) /.test(line));
    if (links.join("\n") !== `tree ${tree}\nparent ${base}`) throw new Error("unexpected commit");

    // The SHA is on record before the project can resolve it.
    await opts.recordSha(resultSha);
    await opts.seams?.onStep?.("sha-recorded");
    const pack = await copy.git(["pack-objects", "--revs", "--stdout", "-q"], { input: `${resultSha}\n^${base}\n` });
    await projectGit(opts.repoRoot, ["unpack-objects", "-q"], { input: pack.stdout });
    try {
      await projectGit(opts.repoRoot, ["update-ref", "--stdin"], {
        input: `create ${ref} ${resultSha}\n`,
        identity: author,
      });
    } catch (error) {
      throw await branchExists(opts.repoRoot, ref) ? new PublicReturnError("public-branch-exists") : error;
    }
    await opts.seams?.onStep?.("ref-created");
    return {
      ok: true, applied: true, branch, resultSha, touchedPaths: collect.touchedPaths, sanitizedReport, sanitizedComments,
    };
  } catch (error) {
    const code = error instanceof PublicReturnError || error instanceof PublicScopeViolationError ||
      error instanceof PublicDlpViolationError || error instanceof PublicGitUnsafeError
      ? error.code
      : "public-round-commit-failed";
    return { ok: false, code, message: code, denied: true };
  } finally {
    await copy?.close().catch(() => undefined);
    await rm(opts.launchFilePath ?? `${opts.handle.sandboxDir}.launch.json`, { force: true }).catch(() => undefined);
    await destroySnapshotSandbox(opts.handle).catch(() => undefined);
  }
}

/** Read a file safely for public-packet attachment loading. */
export async function readAttachmentFile(filePath: string): Promise<Buffer> {
  return await readFile(filePath);
}

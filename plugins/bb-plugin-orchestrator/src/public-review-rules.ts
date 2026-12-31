/**
 * What the static reviewer is shown and what it is not (orchestrator §64.7
 * п.3 «Результат целиком виден ревью», r34.96, PLUG-648).
 *
 * An own copy of the web provider's rules: the plugins are installed
 * separately, so there is no shared module. `web-gemini-patterns-sync.test.ts`
 * keeps the two from drifting apart.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { isTaskKeyToken } from "../hooks/leak-scan.js";

/** `-U10` together with `--stat`. The smallest whole package of the two
 * providers is 1 100 000 bytes; the difference is left to the task itself. */
export const STATIC_REVIEW_MAX_DIFF_BYTES = 1_000_000;

// ── Paths the review never shows ────────────────────────────────────

function globToRegex(glob: string): RegExp | null {
  let source = "^";
  let inGroup = false;
  for (const c of glob) {
    if (c === "*") source += ".*";
    else if (c === "?") source += ".";
    else if (c === "[") { inGroup = true; source += "["; }
    else if (c === "]" && inGroup) { inGroup = false; source += "]"; }
    else if (inGroup) source += c;
    else source += c.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  }
  try {
    return new RegExp(`${source}$`, "i");
  } catch {
    return null;
  }
}

/** Copy of the provider's `isSensitivePath`, quirks included: it also reads
 * tool arguments (pathspec magic, globs), and a file so named is hidden too. */
function isSensitivePath(rel: string): boolean {
  let norm = rel.replace(/\\/g, "/").trim();
  if (!norm) return false;
  norm = norm.replace(/^["']|["']$/g, "");
  if (norm.startsWith(":(")) {
    const end = norm.indexOf(")");
    if (end !== -1) {
      const magic = norm.slice(2, end);
      if (magic.includes("exclude") || magic.includes("!")) return false;
      norm = norm.slice(end + 1);
    }
  } else if (norm.startsWith(":!") || norm.startsWith(":^")) {
    return false;
  } else if (norm.startsWith(":/")) {
    norm = norm.slice(2);
  }
  const colon = norm.lastIndexOf(":");
  if (colon !== -1 && !norm.startsWith("-") && !(colon === 1 && /^[a-zA-Z]:/.test(norm))) {
    norm = norm.slice(colon + 1);
  }
  norm = norm.replace(/^["']|["']$/g, "");
  const segs = norm.split("/").filter((s) => s && s !== "." && s !== "**");
  if (!segs.length) return false;
  for (const s of segs) {
    const lower = s.toLowerCase();
    if (lower === "secrets" || /^\*?secrets\*?$/i.test(s)) return true;
    if (/[*?[]/.test(s) && (lower.includes("sec") || lower.includes("cret")) && globToRegex(s)?.test("secrets")) return true;
  }
  const base = segs.at(-1)!;
  if (/^\.env/i.test(base) || /\.(pem|key)(?:\*|$)/i.test(base) || /^id_(?:rsa|ed25519|dsa|ecdsa|\*)/i.test(base)) return true;
  if (!/[*?[]/.test(base)) return false;
  const re = globToRegex(base);
  if (
    (base.startsWith(".") || base.includes("env") || base.startsWith("[.]") || base.startsWith("?") || base.startsWith("*.")) &&
    (re?.test(".env") || re?.test(".env.local"))
  ) return true;
  if (
    (base.includes(".pe") || base.includes(".ke") || /\.(?:pem|key)/i.test(base) || base.endsWith("?") || base.endsWith("]")) &&
    (re?.test("a.pem") || re?.test("a.key"))
  ) return true;
  return /^id[_?*[]/i.test(base) && ["id_rsa", "id_ed25519", "id_dsa", "id_ecdsa"].some((name) => re?.test(name));
}

const everyPart = (test: (part: string) => boolean) => (file: string) => file.split("/").some(test);

/** A change to such a path is dropped from the review package or shown as a
 * bare name, so the reviewer cannot answer for it. */
export const STATIC_REVIEW_HIDDEN_PATHS: readonly { name: string; hides: (file: string) => boolean }[] = [
  { name: "*.lock", hides: (file) => /\.lock$/i.test(file) },
  { name: "*-lock.json", hides: (file) => /-lock\.json$/i.test(file) },
  { name: "*-lock.yaml", hides: (file) => /-lock\.yaml$/i.test(file) },
  { name: "bun.lockb", hides: (file) => /(?:^|\/)bun\.lockb$/i.test(file) },
  { name: "npm-shrinkwrap.json", hides: (file) => /(?:^|\/)npm-shrinkwrap\.json$/i.test(file) },
  { name: "go.sum", hides: (file) => /(?:^|\/)go\.sum$/i.test(file) },
  { name: "dist/**", hides: (file) => /(?:^|\/)dist\//i.test(file) },
  { name: "node_modules/**", hides: (file) => /(?:^|\/)node_modules\//i.test(file) },
  { name: ".env*", hides: everyPart((part) => /^\.env/i.test(part)) },
  { name: "*.pem", hides: everyPart((part) => /\.pem$/i.test(part)) },
  { name: "*.key", hides: everyPart((part) => /\.key$/i.test(part)) },
  { name: "secrets", hides: everyPart((part) => part.toLowerCase() === "secrets") },
  { name: "id_*", hides: everyPart((part) => /^id_/i.test(part)) },
  { name: "isSensitivePath", hides: (file) => isSensitivePath(file) || file.split("/").some(isSensitivePath) },
];

export const isStaticReviewHiddenPath = (file: string): boolean =>
  STATIC_REVIEW_HIDDEN_PATHS.some((rule) => rule.hides(file));

// ── Invisible characters ────────────────────────────────────────────

const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const EMOJI_BEFORE_RE = /\p{Extended_Pictographic}$/u;

/** One line without its LF (and without the CR right before it) or a path:
 * is there a character the reviewer cannot see? A single U+FE0F of an emoji
 * is allowed, a tab is allowed. */
export function hasInvisibleReviewChars(text: string): boolean {
  for (const match of text.matchAll(INVISIBLE_RE)) {
    if (match[0] === "\t") continue;
    if (match[0] === "\uFE0F") {
      const before = text.slice(Math.max(0, match.index - 2), match.index);
      if (EMOJI_BEFORE_RE.test(before)) continue;
      if (/[0-9#*]$/.test(before) && text[match.index + 1] === "\u20E3") continue;
    }
    return true;
  }
  return false;
}

// ── Masking of the review text ──────────────────────────────────────

export interface StaticReviewMaskRule {
  type: string;
  re: RegExp;
  /** The text kept in front of the mark (the provider's `$1`). */
  keep?: (match: RegExpMatchArray) => string;
  /** A match the rule leaves as it is. */
  skip?: (match: RegExpMatchArray) => boolean;
  /** The built-in task key rule, not a project rule of the same name. */
  builtinTaskKey?: true;
}

// Split literals: the repository's own leak scan reads this file too.
const id = (prefix: string, tail: string, flags = "gi") => new RegExp(`\\b${prefix}_[a-z0-9]{6,}${tail}`, flags);
const HOSTNAME = hostname();

export const STATIC_REVIEW_MASK_RULES: readonly StaticReviewMaskRule[] = [
  { type: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?=-----END|$)/g },
  { type: "vless-uri", re: /vless:\/\/\S+/g },
  { type: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}/g },
  { type: "github-token", re: /github_pat_[A-Za-z0-9_]{10,}/g },
  { type: "api-key", re: /\bsk-[A-Za-z0-9_-]{12,}/g },
  { type: "api-key", re: /\bxox[baprs]-[A-Za-z0-9-]{8,}/g },
  { type: "api-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: "api-key", re: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { type: "api-key", re: /\bya29\.[0-9A-Za-z_-]{10,}/g },
  { type: "api-key", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { type: "api-key", re: /\bpypi-AgEI[A-Za-z0-9_-]{40,}\b/g },
  { type: "api-key", re: /\bsk_live_[A-Za-z0-9]{20,}\b/g },
  { type: "vpn-private-key", re: /PrivateKey\s*=\s*\S+/g },
  {
    type: "email",
    re: /[\w.+-]{1,64}@(?:gmail|googlemail|yandex|ya\.ru|mail\.ru|bk\.ru|inbox\.ru|list\.ru|outlook|hotmail|live|yahoo|icloud|me\.com|proton\.me|protonmail|rambler)\.[a-z.]+/gi,
  },
  { type: "home-path", re: /\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/)/g },
  { type: "opt-path", re: /\/opt\/[A-Za-z0-9._-]/g },
  {
    type: "private-ip",
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  },
  ...(HOSTNAME.length > 2
    ? [{ type: "hostname", re: new RegExp(`\\b${HOSTNAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g") }]
    : []),
  { type: "bb-project-id", re: id("proj", "\\b") },
  { type: "bb-env-id", re: id("env", "\\b") },
  { type: "getbb-host", re: /\b[a-z0-9-]{1,63}\.getbb\.app\b/gi },
  { type: "credentials", re: /(\b(?:https?|ftp):\/\/)[^\s/@]+(?=@)/gi, keep: (match) => match[1]! },
  { type: "bb-thread-id", re: id("thr", "\\b") },
  {
    type: "task-key",
    re: /\b[A-Z][A-Z0-9]{1,9}-\d+\b(?!\s*(?:charset|encoding))/g,
    skip: (match) => !isTaskKeyToken(match[0]),
    builtinTaskKey: true,
  },
];

export interface StaticReviewReplacement {
  type: string;
  /** Range and value in the text before any masking. */
  start: number;
  end: number;
  value: string;
  builtinTaskKey: boolean;
}

/** The provider's `settings.mask` that also remembers what it hid. Every
 * character of the masked text knows its source range, so a later rule that
 * matches over an earlier mark is still traced to the original text. */
export function maskStaticReviewText(
  source: string,
  projectRules: readonly StaticReviewMaskRule[] = [],
): { text: string; replacements: StaticReviewReplacement[] } {
  let text = source;
  /** `null` — nothing replaced yet, positions are the source's own. */
  let from: Uint32Array | null = null;
  let to: Uint32Array | null = null;
  const replacements: StaticReviewReplacement[] = [];
  for (const rule of [...projectRules, ...STATIC_REVIEW_MASK_RULES]) {
    const mark = `[скрыто: ${rule.type}]`;
    const hits: { start: number; end: number }[] = [];
    for (const match of text.matchAll(rule.re)) {
      if (rule.skip?.(match)) continue;
      const kept = rule.keep?.(match).length ?? 0;
      hits.push({ start: match.index + kept, end: match.index + match[0].length });
    }
    if (!hits.length) continue;
    const size = text.length + hits.reduce((sum, hit) => sum + mark.length - (hit.end - hit.start), 0);
    const nextFrom = new Uint32Array(size);
    const nextTo = new Uint32Array(size);
    const parts: string[] = [];
    let read = 0;
    let write = 0;
    const sourceStart = (at: number) => (at >= text.length ? source.length : from ? from[at]! : at);
    const copyUntil = (end: number) => {
      parts.push(text.slice(read, end));
      for (; read < end; read += 1, write += 1) {
        nextFrom[write] = from ? from[read]! : read;
        nextTo[write] = to ? to[read]! : read + 1;
      }
    };
    for (const hit of hits) {
      copyUntil(hit.start);
      const start = sourceStart(hit.start);
      let end = start;
      for (let at = hit.start; at < hit.end; at += 1) end = Math.max(end, to ? to[at]! : at + 1);
      replacements.push({
        type: rule.type, start, end, value: source.slice(start, end), builtinTaskKey: rule.builtinTaskKey === true,
      });
      parts.push(mark);
      for (let i = 0; i < mark.length; i += 1, write += 1) {
        nextFrom[write] = start;
        nextTo[write] = end;
      }
      read = hit.end;
    }
    copyUntil(text.length);
    text = parts.join("");
    from = nextFrom;
    to = nextTo;
  }
  return { text, replacements };
}

/** §64.7 п.3: the marks of all keys look alike, so the values themselves are
 * compared: the same keys in the same order on both sides of the hunk. */
export function reviewTaskKeysPreserved(removed: readonly string[], added: readonly string[]): boolean {
  return removed.length === added.length && removed.every((key, i) => key === added[i]);
}

type PatchLineKind = "header" | "neutral" | "added" | "removed";

/** Lines of a two-way patch with their source ranges and hunk numbers. The
 * hunk's own counters decide where it ends: `--- x` inside it is a removal. */
function patchLines(patch: string): { start: number; end: number; kind: PatchLineKind; hunk: number }[] {
  const lines: { start: number; end: number; kind: PatchLineKind; hunk: number }[] = [];
  let hunk = -1;
  let oldLeft = 0;
  let newLeft = 0;
  let start = 0;
  while (start < patch.length) {
    const lf = patch.indexOf("\n", start);
    const end = lf < 0 ? patch.length : lf;
    let kind: PatchLineKind = "header";
    if (oldLeft > 0 || newLeft > 0) {
      const mark = patch[start];
      kind = mark === "+" ? "added" : mark === "-" ? "removed" : "neutral";
      if (kind === "added") newLeft -= 1;
      else if (kind === "removed") oldLeft -= 1;
      else if (mark !== "\\") { oldLeft -= 1; newLeft -= 1; }
    } else if (patch[start] === "\\") {
      kind = "neutral";
    } else {
      const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(patch.slice(start, Math.min(end, start + 100)));
      if (header) {
        kind = "neutral";
        hunk += 1;
        oldLeft = Number(header[1] ?? 1);
        newLeft = Number(header[2] ?? 1);
      }
    }
    lines.push({ start, end, kind, hunk });
    start = end + 1;
  }
  return lines;
}

/** §64.7 п.3 «Очистка просмотра меняет правку»: does the provider's masking
 * hide a changed line or a path from the reviewer? */
export function reviewMaskingHidesChange(
  view: { stat: string; patch: string },
  projectRules: readonly StaticReviewMaskRule[] = [],
): boolean {
  for (const hit of maskStaticReviewText(view.stat, projectRules).replacements) {
    // `--stat`: the path is everything before the last ` | ` of its line.
    let start = view.stat.lastIndexOf("\n", hit.start - 1) + 1;
    while (start <= hit.end && start < view.stat.length) {
      const lf = view.stat.indexOf("\n", start);
      const end = lf < 0 ? view.stat.length : lf;
      const bar = view.stat.slice(start, end).lastIndexOf(" | ");
      if (bar >= 0 && hit.start < start + bar && hit.end >= start) return true;
      start = end + 1;
    }
  }

  const { replacements } = maskStaticReviewText(view.patch, projectRules);
  if (!replacements.length) return false;
  const lines = patchLines(view.patch);
  const keys = new Map<number, { removed: string[]; added: string[] }>();
  let first = 0;
  for (const hit of [...replacements].sort((a, b) => a.start - b.start)) {
    while (first < lines.length && lines[first]!.end < hit.start) first += 1;
    for (let i = first; i < lines.length && lines[i]!.start <= Math.max(hit.start, hit.end - 1); i += 1) {
      const line = lines[i]!;
      if (line.kind === "neutral") continue;
      const wholeKey = hit.builtinTaskKey && hit.start >= line.start && hit.end <= line.end;
      if (!wholeKey || line.kind === "header") return true;
      const sides = keys.get(line.hunk) ?? { removed: [], added: [] };
      sides[line.kind].push(hit.value);
      keys.set(line.hunk, sides);
    }
  }
  return [...keys.values()].some((sides) => !reviewTaskKeysPreserved(sides.removed, sides.added));
}

// ── Project rules of the provider ───────────────────────────────────

/** The provider's own search order for its state directory. */
export function staticReviewStateDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const configured = env.WEB_GEMINI_STATE_DIR || env.ARGON_STATE_DIR;
  if (configured) return configured;
  const dir = (name: string) => path.join(home, ".bb", "plugins", name);
  const own = dir("provider-web-gemini");
  return !existsSync(own) && existsSync(dir("provider-argon")) ? dir("provider-argon") : own;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** `context.maskPatterns` of the project from the provider's
 * `inner-agent.json`. No file — no rules; anything unreadable throws. */
export async function loadStaticReviewProjectRules(
  projectId: string | null,
  stateDir = staticReviewStateDir(),
): Promise<StaticReviewMaskRule[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(stateDir, "inner-agent.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("inner-agent.json is unreadable");
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error("inner-agent.json is not JSON");
  }
  if (!isRecord(input) || (input.context !== undefined && !isRecord(input.context))) throw new Error("invalid inner-agent.json");
  const patterns = input.context?.maskPatterns ?? {};
  if (!isRecord(patterns)) throw new Error("invalid context.maskPatterns");
  const rules = projectId !== null && Object.hasOwn(patterns, projectId) ? patterns[projectId] : [];
  if (!Array.isArray(rules)) throw new Error("invalid project context.maskPatterns");
  return rules.map((rule: unknown) => {
    const { type, pattern } = isRecord(rule) ? rule : {};
    if (typeof type !== "string" || !/^[\p{L}\p{N}_-]{1,48}$/u.test(type) || typeof pattern !== "string" || !pattern) {
      throw new Error("invalid project context.maskPatterns rule");
    }
    try {
      return { type, re: new RegExp(pattern, "gu") };
    } catch {
      throw new Error("invalid project context.maskPatterns expression");
    }
  });
}

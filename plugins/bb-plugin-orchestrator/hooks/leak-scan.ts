/**
 * Pure added-lines leak scanner — the SINGLE source of the §4 template
 * rules shared by the release machine scan (`src/scan.ts`, i18n findings
 * for the coordinator) and the shared `pre-commit` git hook (§22.1).
 * No plugin imports and no i18n on purpose: the installed hook loads
 * this file with plain `node` (type stripping) — keep it
 * dependency-free (node builtins only).
 *
 * What lives here: `allow` places, secret masking, the category 1–4
 * rule tables, the unified-diff added-lines parser and
 * `scanAddedLinesCore` — one pass over added lines returning findings as
 * {category, kind, rule, fragment}. Callers attach their own severity
 * and their own wording; the fragment is already masked and ≤120 chars.
 */
import { hostname as osHostname } from "node:os";

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

export type LeakCategory = 1 | 2 | 3 | 4;

export interface CoreFinding {
  category: LeakCategory;
  file: string;
  line: number;
  /** Which check produced the finding — the callers map it to their
   * wording (`scan.secretFile`/`possibleSecret`/`personalEmail`/
   * `machine`/`bbId` vs the hook's type names). */
  kind: "secret-file" | "secret" | "personal-email" | "machine" | "bbid";
  /** Template or file rule name. */
  rule: string;
  /** Masked and truncated (≤120 chars) added-line text. */
  fragment: string;
}

// ── Allow places (§4 `allow`) ──────────────────────────────────────────

const GLOBSTAR = "\x01";

const globToRe = (glob: string) => {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, GLOBSTAR)
    .replace(/\*/g, "[^/]*")
    .split(GLOBSTAR)
    .join(".*");
  return new RegExp(`^${escaped}$`);
};

/** §4 built-in exceptions — applied in every scan, snapshot or not.
 * The leak-fixture file is the ONE place positive samples may live
 * (release §4 «Синтетические пути в тестах»); it is exempt wherever a
 * repository keeps it: root `tests/` or nested `plugins/<id>/tests/`. */
export const BUILTIN_ALLOW: readonly string[] = [
  "tests/fixtures/leak-samples.ts",
  "**/tests/fixtures/leak-samples.ts",
];

/** `allow` entries: a trailing `/` means a directory prefix; `*`/`**` are
 * globs; anything else is an exact path. */
export function isAllowed(file: string, allow: readonly string[]): boolean {
  return allow.some((entry) => {
    const e = entry.trim();
    if (!e) return false;
    if (e.endsWith("/")) return file.startsWith(e);
    if (e.includes("*")) return globToRe(e).test(file);
    return file === e;
  });
}

// ── Secret masking (§3: findings must not carry values) ───────────────

const SECRET_VALUE_RES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?=-----END|$)/g,
  /vless:\/\/\S+/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bya29\.[0-9A-Za-z_-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bpypi-AgEI[A-Za-z0-9_-]{40,}\b/g,
  /\bsk_live_[A-Za-z0-9]{20,}\b/g,
  /PrivateKey\s*=\s*\S+/g,
];

/** Replace every secret-shaped value with `prefix…***` (first 6 chars
 * kept so the finding still identifies which credential it was). */
export function maskSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_VALUE_RES) {
    out = out.replace(re, (m) => `${m.slice(0, 6)}…***`);
  }
  return out;
}

// ── Synthetic fixture values (§4 r11.1) ────────────────────────────────

const allSameChar = (s: string) => s.length > 0 && /^(.)\1+$/.test(s);

/** Known token prefixes of the category-1 rules — the part of a match
 * that is NOT the secret body (`ghp_` + 36×`x` has body `x…x`). */
const SECRET_PREFIX_RE =
  /^(?:github_pat_|[a-z]{3}_|xox[baprs]-|sk-|AKIA|AIza|ya29\.)/;

/** §4 r11.1: a value in token form that is provably NOT a credential —
 * the marker `EXAMPLE` anywhere in the match, or the body after the
 * known token prefix is a single repeated char (`ghp_` + 36×`x`,
 * `AKIA` + 16×`X`). Exempt only inside `allow` fixture files — the same
 * value anywhere else is a category-1 finding as usual. */
export function isSyntheticSecret(m: string): boolean {
  if (m.includes("EXAMPLE")) return true;
  const p = SECRET_PREFIX_RE.exec(m);
  if (!p) return false;
  return allSameChar(m.slice(p[0].length));
}

/** §4 r11.1 applied to category 2 (PLUG-273 заход 3, слово координатора):
 * a personal address is synthetic when it carries `EXAMPLE` in the
 * local part or a repeated-char local part. Without this no literal
 * positive sample can exist at all — a provider-domain address is a
 * finding in EVERY file, the fixture file included. */
export function isSyntheticEmail(m: string): boolean {
  if (m.includes("EXAMPLE")) return true;
  const local = m.slice(0, m.indexOf("@"));
  return allSameChar(local);
}

/** §4 / r34.2: real 10-char thread IDs (e.g. thr_dsjymhnts5) vs synthetic placeholders (thr_xxxxxxxxxx). */
export function hasRealDocsThreadId(text: string): boolean {
  for (const m of text.matchAll(/\bthr_([a-z0-9]{10})\b/gi)) {
    if (!allSameChar(m[1]!)) return true;
  }
  return false;
}

/** Unmasked secret-shaped values of a line — used to decide whether a
 * gitleaks hit inside an `allow` file is all-synthetic (§4 r11.1). */
export function secretValues(text: string): string[] {
  const out: string[] = [];
  for (const re of SECRET_VALUE_RES) {
    for (const m of text.matchAll(new RegExp(re.source, "g"))) {
      out.push(m[0]);
    }
  }
  return out;
}

// ── Category 1: secrets ────────────────────────────────────────────────

const PLUGIN_SECRET_RULES: { rule: string; re: RegExp }[] = [
  { rule: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: "vless-uri", re: /vless:\/\// },
  {
    rule: "github-token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{10,}/,
  },
  {
    rule: "api-key",
    re: /\bsk-[A-Za-z0-9_-]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b/,
  },
  { rule: "vpn-private-key", re: /PrivateKey\s*=\s*\S+/ },
];

/** File names that are secrets by themselves (§4 category 1 examples). */
const SECRET_FILE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|[^/]*\.pem|[^/]*\.key|id_rsa|id_ed25519|id_dsa|id_ecdsa)$/i;

// ── Category 2: author identity ────────────────────────────────────────

export const PERSONAL_EMAIL_RE =
  // §22.1: the local part is bounded (RFC 5321: ≤64 chars) — an
  // unbounded `[\w.+-]+` is quadratic on a >1 MiB one-line `.map`
  // blob without a single '@' (greedy consume + per-char backtrack).
  /[\w.+-]{1,64}@(?:gmail|googlemail|yandex|ya\.ru|mail\.ru|bk\.ru|inbox\.ru|list\.ru|outlook|hotmail|live|yahoo|icloud|me\.com|proton\.me|protonmail|rambler)\.[a-z.]+/i;

/** §17.3 (С6): every personal-address hit in the text, minus the
 * project's `allowedEmails` — an exact address (`a@b.c`) or a domain
 * (`@b.c` or bare `b.c`) in the list is not a finding. */
export function personalEmailHits(
  text: string,
  allowedEmails: readonly string[],
): string[] {
  const matches =
    text.match(new RegExp(PERSONAL_EMAIL_RE.source, "gi")) ?? [];
  if (!allowedEmails.length) return matches;
  const allowed = allowedEmails.map((a) => a.trim().toLowerCase());
  return matches.filter((m) => {
    const lower = m.toLowerCase();
    const domain = lower.slice(lower.indexOf("@"));
    return !allowed.some(
      (a) =>
        (a.startsWith("@") && domain === a) ||
        (a.includes("@") && lower === a) ||
        (!a.includes("@") && domain === `@${a}`),
    );
  });
}

// ── Category 3: machine binding ────────────────────────────────────────

export interface MachineRule {
  rule: string;
  re: RegExp;
  /** §4 (r8): an occurrence matching this pattern is a test fixture,
   * not a leak — checked per occurrence, so a fixture prefix next to a
   * real path in one line is still a finding. Written as a regex so the
   * literal prefix never appears in the scanner's own source (the
   * installed scanner would flag it). */
  exempt?: RegExp;
}

export const MACHINE_RULES: MachineRule[] = [
  {
    rule: "home-path",
    // The trailing slash is a LOOKAHEAD, not consumed: a fixture
    // prefix glued to a real path with no separator (`/…/example/` +
    // `home/alice`) must leave the real path its own occurrence
    // (ревью PLUG-231 заход 2). The exempt is anchored — the fixture
    // is the exact `example` segment, `examplefoo` stays a finding.
    re: /\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/)/,
    exempt: /^\/(?:home|Users)\/example$/,
  },
  { rule: "opt-path", re: /\/opt\/[A-Za-z0-9._-]/ },
  {
    rule: "private-ip",
    // All four octets — `172.16.0` (a three-part version string) is
    // not an address.
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  },
];

// ── Category 4: bb identifiers ─────────────────────────────────────────

const BB_ID_RULES: { rule: string; re: RegExp }[] = [
  { rule: "bb-thread-id", re: /\bthr_[a-z0-9]{6,}\b/i },
  { rule: "bb-project-id", re: /\bproj_[a-z0-9]{6,}\b/i },
  { rule: "bb-env-id", re: /\benv_[a-z0-9]{6,}\b/i },
  // §22.1: a DNS label is ≤63 chars — bounded for the same
  // quadratic-backtracking reason as the email local part.
  { rule: "getbb-host", re: /\b[a-z0-9-]{1,63}\.getbb\.app\b/i },
  {
    rule: "task-key",
    // §4: private tracker keys like PLUG-156; encodings are not keys.
    re: /\b[A-Z][A-Z0-9]{1,9}-\d+\b(?!\s*(?:charset|encoding))/,
  },
];

/** Common false positives of the task-key template: encodings and
 * version-like tokens that are legitimate in code and docs. */
const TASK_KEY_ALLOW = new Set([
  "UTF-8", "UTF-16", "UTF-32", "ISO-8859", "SHA-1", "SHA-256", "SHA-384",
  "SHA-512", "MD-5", "DES-3", "AES-128", "AES-192", "AES-256",
]);

export const isTaskKeyToken = (token: string) =>
  /^[A-Z][A-Z0-9]{1,9}-\d+$/.test(token) && !TASK_KEY_ALLOW.has(token);

/** §4: the `BB-Thread:` trailer line in a commit message is contract, not
 * a leak — strip it before scanning commit bodies for category 4. The
 * exemption holds only while `threadIds` is on (§16.6): with `threadIds`
 * off every `thr_…` in commit text is a `leaks.bbIds` finding, trailer
 * included. */
export const BB_THREAD_TRAILER_RE = /^\s*BB-Thread\s*:[^\n]*$/gim;

/** §16.6 `threadIds` governs ALL bb identifiers (thread ids AND task
 * keys): `true` (default) — `thr_…` ids are anonymized and the pipeline
 * needs them, and tracker keys in the pipeline's own messages
 * (`merge <KEY> r<N>`) are legitimate — both `bb-thread-id` and
 * `task-key` rules are off; other bb ids stay. `false` — every `thr_…`
 * and every task key is a `leaks.bbIds` finding. */
export const bbIdRules = (threadIds: boolean) =>
  threadIds
    ? BB_ID_RULES.filter(
        (r) => r.rule !== "bb-thread-id" && r.rule !== "task-key",
      )
    : BB_ID_RULES;

/** §16.6 (PLUG-194): does the text carry a bb identifier — a `thr_…`/
 * `proj_…`/`env_…` id, a `*.getbb.app` host, or a tracker task key?
 * Used for the neutral PR title: a HEAD subject with any of these is
 * replaced by `release <sha7>` while `threadIds` is off. */
export function hasBbIds(text: string): boolean {
  for (const { rule, re } of BB_ID_RULES) {
    if (!re.test(text)) continue;
    if (rule === "task-key") {
      const tokens = text.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? [];
      if (!tokens.some(isTaskKeyToken)) continue;
    }
    return true;
  }
  return false;
}

export const hits = (text: string, rules: MachineRule[]) =>
  rules
    .filter(({ re, exempt }) => {
      if (!exempt) return re.test(text);
      // §4 (r8): the rule fires only when at least one occurrence is
      // not an exempt fixture prefix.
      for (const m of text.matchAll(new RegExp(re.source, "g"))) {
        if (!exempt.test(m[0])) return true;
      }
      return false;
    })
    .map(({ rule }) => rule);

/** Like `hits` but also returns the offset of the first non-exempt
 * occurrence — the fragment window is centered on it. */
const hitEntries = (text: string, rules: MachineRule[]) =>
  rules.flatMap(({ rule, re, exempt }) => {
    for (const m of text.matchAll(new RegExp(re.source, "g"))) {
      if (exempt && exempt.test(m[0])) continue;
      return [{ rule, index: m.index ?? 0 }];
    }
    return [];
  });

/** §22.1 (ревью): the finding's fragment is a window AROUND the match —
 * in a >1 MiB one-line `.map` the first 120 bytes are `{"version":3,…`,
 * not the leak. The window widens to fully cover every secret-shaped
 * value it touches so `maskSecrets` never sees a truncated secret, and
 * the ≤120 cap applies AFTER masking (a `prefix…***` replacement is
 * longer than the 6 raw chars it keeps). */
function fragmentAround(text: string, index: number): string {
  let start = Math.max(0, index - 60);
  let end = Math.min(text.length, index + 60);
  for (const re of SECRET_VALUE_RES) {
    for (const m of text.matchAll(new RegExp(re.source, "g"))) {
      const s = m.index ?? 0;
      const e = s + m[0].length;
      if (s < end && e > start) {
        if (s < start) start = s;
        if (e > end) end = e;
      }
    }
  }
  const masked = maskSecrets(text.slice(start, end));
  if (masked.length <= 120) return masked;
  // Masking only shrinks text — the match sits at most `index-start`
  // characters into `masked`; center the final window on it.
  const pos = Math.min(index - start, masked.length - 1);
  const s = Math.max(0, Math.min(pos - 60, masked.length - 120));
  return masked.slice(s, s + 120);
}

export const hostRe = (hostname: string) =>
  new RegExp(`\\b${hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);

/** One pass over the added lines (§4 categories 1–4): secret file names,
 * secret-shaped values, personal emails, machine bindings and bb
 * identifiers. `allow` places relax categories 3–4 only — secrets and
 * author identity are checked everywhere. Findings are language-free:
 * callers attach wording and severity. */
export function scanAddedLinesCore(
  added: readonly AddedLine[],
  opts: {
    allow?: readonly string[];
    hostname?: string | undefined;
    threadIds?: boolean;
    /** §22.1: `thr_…` in FILE content is a finding even when the
     * project anonymizes thread ids — `threadIds` exempts the
     * `BB-Thread:` trailer in commit MESSAGES (a file line is not a
     * trailer), and the `task-key` rule still follows `threadIds`. */
    flagThreadIds?: boolean;
    allowedEmails?: readonly string[];
    /** §37.4/§37.7: when false (bootstrap public mode), `allow` applies
     * only to category-1 synthetic fixtures, NOT categories 3–4. */
    allowCategories34?: boolean;
  } = {},
): CoreFinding[] {
  const allow = [...BUILTIN_ALLOW, ...(opts.allow ?? [])];
  const allowCategories34 = opts.allowCategories34 ?? true;
  const threadIds = opts.threadIds ?? true;
  const allowedEmails = opts.allowedEmails ?? [];
  const hostname = opts.hostname ?? osHostname();
  const findings: CoreFinding[] = [];
  const hostRule: MachineRule | undefined =
    hostname.length > 2
      ? { rule: "hostname", re: hostRe(hostname) }
      : undefined;
  const machineRules = hostRule
    ? [...MACHINE_RULES, hostRule]
    : MACHINE_RULES;
  let bbRules = bbIdRules(threadIds);
  if (opts.flagThreadIds && !bbRules.some((r) => r.rule === "bb-thread-id")) {
    bbRules = [
      BB_ID_RULES.find((r) => r.rule === "bb-thread-id")!,
      ...bbRules,
    ];
  }
  for (const { file, line, text } of added) {
    // §4: `allow` places relax categories 3–4 only — secrets and author
    // identity (categories 1–2) are checked everywhere, always block.
    const allowed = isAllowed(file, allow);
    if (SECRET_FILE_RE.test(file)) {
      findings.push({
        category: 1,
        file,
        line,
        kind: "secret-file",
        rule: "secret-file",
        fragment: "",
      });
    }
    for (const { rule, re } of PLUGIN_SECRET_RULES) {
      for (const m of text.matchAll(new RegExp(re.source, "g"))) {
        // §4 r11.1: inside an `allow` fixture file a synthetic value
        // (EXAMPLE marker, or a one-repeated-char body after the token
        // prefix) is not a finding — a real-looking body still is, so
        // every occurrence is checked, not just the first.
        if (allowed && isSyntheticSecret(m[0])) continue;
        findings.push({
          category: 1,
          file,
          line,
          kind: "secret",
          rule,
          fragment: fragmentAround(text, m.index ?? 0),
        });
        break; // one finding per rule per line, as before
      }
    }
    const emails = personalEmailHits(text, allowedEmails).filter(
      (m) => !(allowed && isSyntheticEmail(m)),
    );
    if (emails.length) {
      findings.push({
        category: 2,
        file,
        line,
        kind: "personal-email",
        rule: "personal-email",
        fragment: fragmentAround(text, text.indexOf(emails[0]!)),
      });
    }
    for (const h of hitEntries(text, machineRules)) {
      if (allowed && allowCategories34) continue;
      findings.push({
        category: 3,
        file,
        line,
        kind: "machine",
        rule: h.rule,
        fragment: fragmentAround(text, h.index),
      });
    }
    const inDocs = /(?:^|\/)docs(?:\/|$)/.test(file);
    for (const h of hitEntries(text, bbRules)) {
      if (allowed && allowCategories34) {
        // §4 / r34.2: real 10-char thread IDs in docs/ are banned unconditionally (no leaks.allow bypass)
        const isBannedDocsThreadId =
          inDocs && h.rule === "bb-thread-id" && hasRealDocsThreadId(text);
        if (!isBannedDocsThreadId) continue;
      }
      if (h.rule === "task-key") {
        const tokens = text.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? [];
        if (!tokens.some(isTaskKeyToken)) continue;
      }
      findings.push({
        category: 4,
        file,
        line,
        kind: "bbid",
        rule: h.rule,
        fragment: fragmentAround(text, h.index),
      });
    }
  }
  return findings;
}

// ── §37.11 & §37.12: Controlled git config, attributes & completeness ─────

export const SCAN_DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--no-relative",
  "--no-renames",
] as const;

export const SCAN_LOG_FLAGS = [
  "--pretty=medium",
  "--no-abbrev-commit",
  "--no-decorate",
  "--no-show-signature",
  "--date=default",
] as const;

export const SCAN_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ["core.bigFileThreshold", "512m"],
  ["core.quotePath", "false"],
  ["diff.noprefix", "false"],
  ["diff.mnemonicPrefix", "false"],
  ["log.abbrevCommit", "false"],
  ["format.pretty", "medium"],
  ["log.decorate", "no"],
  ["log.showSignature", "false"],
  ["log.diffMerges", "separate"],
  ["log.showRoot", "true"],
  ["log.date", "default"],
];

export function scanGitConfigArgs(): string[] {
  const args: string[] = [];
  for (const [k, v] of SCAN_GIT_CONFIG) {
    args.push("-c", `${k}=${v}`);
  }
  return args;
}

const SCAN_STRIP_ENV_EXACT = new Set([
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_DIFF_OPTS",
  "GIT_ATTR_SOURCE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
]);

/** §37.12 п.1: remove inherited config/diff/attr/graft/replace overrides
 * and force `GIT_NO_REPLACE_OBJECTS=1`. `keepIndexEnv` preserves
 * GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE for `pre-commit` (`commit -a`). */
export function cleanScanGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts?: { keepIndexEnv?: boolean; extra?: Record<string, string> },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const k of Object.keys(env)) {
    if (
      SCAN_STRIP_ENV_EXACT.has(k) ||
      k.startsWith("GIT_CONFIG_KEY_") ||
      k.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete env[k];
    }
    if (!opts?.keepIndexEnv && (k === "GIT_DIR" || k === "GIT_WORK_TREE" || k === "GIT_INDEX_FILE")) {
      delete env[k];
    }
  }
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  if (opts?.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      env[k] = v;
    }
  }
  return env;
}

/** §37.12 п.1: `GIT_CONFIG_COUNT` env entries for `gitleaks git` internal git calls. */
export function scanGitConfigEnvPairs(): Record<string, string> {
  const out: Record<string, string> = {
    GIT_CONFIG_COUNT: String(SCAN_GIT_CONFIG.length),
  };
  SCAN_GIT_CONFIG.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k;
    out[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return out;
}

export function isGitattributesPath(p: string): boolean {
  const norm = p.replace(/\\/g, "/");
  return norm === ".gitattributes" || norm.endsWith("/.gitattributes");
}

function isAllowedGitAttributeName(name: string): boolean {
  return (
    name === "export-ignore" ||
    name === "whitespace" ||
    (name.startsWith("linguist-") && name.length > "linguist-".length)
  );
}

/**
 * §37.11 п.1: whitelist parser for `.gitattributes` files at any depth.
 * Allows only `linguist-*`, `export-ignore`, `whitespace` (in `name`,
 * `-name`, `!name`, `name=value` forms). Rejects NUL bytes, invalid UTF-8,
 * unclosed quotes, `[attr]` macros, and any other attribute.
 */
export function unsafeGitattributes(
  bytes: Buffer | Uint8Array,
): Array<{ line: number; attr: string }> {
  if (bytes.includes(0)) {
    return [{ line: 1, attr: "binary" }];
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return [{ line: 1, attr: "invalid-utf8" }];
  }
  const findings: Array<{ line: number; attr: string }> = [];
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const rawLine = lines[idx]!.endsWith("\r") ? lines[idx]!.slice(0, -1) : lines[idx]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let pattern = "";
    let rest = "";
    if (trimmed.startsWith('"')) {
      let endIdx = -1;
      for (let i = 1; i < trimmed.length; i += 1) {
        if (trimmed[i] === "\\") {
          if (i + 1 >= trimmed.length) {
            endIdx = -1;
            break;
          }
          i += 1;
          continue;
        }
        if (trimmed[i] === '"') {
          endIdx = i;
          break;
        }
      }
      if (endIdx < 0) {
        findings.push({ line: lineNum, attr: "unclosed-quote" });
        continue;
      }
      if (endIdx + 1 < trimmed.length && !/\s/.test(trimmed[endIdx + 1]!)) {
        findings.push({ line: lineNum, attr: "invalid-syntax" });
        continue;
      }
      pattern = trimmed.slice(0, endIdx + 1);
      rest = trimmed.slice(endIdx + 1).trim();
    } else {
      let splitAt = -1;
      for (let i = 0; i < trimmed.length; i += 1) {
        if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
          i += 1;
          continue;
        }
        if (/\s/.test(trimmed[i]!)) {
          splitAt = i;
          break;
        }
      }
      if (splitAt < 0) {
        pattern = trimmed;
        rest = "";
      } else {
        pattern = trimmed.slice(0, splitAt);
        rest = trimmed.slice(splitAt).trim();
      }
    }

    if (pattern.startsWith("[attr]") || pattern.startsWith('"[attr]')) {
      findings.push({ line: lineNum, attr: pattern });
      continue;
    }
    if (!rest) continue;

    const attrs = rest.split(/\s+/).filter(Boolean);
    for (const token of attrs) {
      if (token.startsWith("[attr]")) {
        findings.push({ line: lineNum, attr: token });
        continue;
      }
      if (token.startsWith("-") || token.startsWith("!")) {
        const name = token.slice(1);
        if (!name || !isAllowedGitAttributeName(name)) {
          findings.push({ line: lineNum, attr: token });
        }
      } else if (token.includes("=")) {
        const eq = token.indexOf("=");
        const name = token.slice(0, eq);
        const val = token.slice(eq + 1);
        if (!val || !isAllowedGitAttributeName(name)) {
          findings.push({ line: lineNum, attr: token });
        }
      } else if (!isAllowedGitAttributeName(token)) {
        findings.push({ line: lineNum, attr: token });
      }
    }
  }
  return findings;
}

/** Git's own binary heuristic: NUL byte in the first 8000 bytes. */
export function isGitTextBlob(bytes: Buffer | Uint8Array): boolean {
  return !bytes.subarray(0, 8000).includes(0);
}

/**
 * §37.11 п.2 (r34.57, PLUG-538, ADR-0081): closed allowlist of 26 lowercase
 * built-in language userdiff drivers in Git. Excludes `unset`, `binary`,
 * `default`, and newer drivers outside this list (e.g. `ini`, `r`).
 */
export const BUILTIN_USERDIFF_DRIVERS: ReadonlySet<string> = new Set([
  "ada",
  "bash",
  "bibtex",
  "cpp",
  "csharp",
  "css",
  "dts",
  "elixir",
  "fortran",
  "fountain",
  "golang",
  "html",
  "java",
  "kotlin",
  "markdown",
  "matlab",
  "objc",
  "pascal",
  "perl",
  "php",
  "python",
  "ruby",
  "rust",
  "scheme",
  "swift",
  "tex",
]);

/** §37.11 п.2: exact byte-for-byte membership check (no case folding or trimming). */
export function isBuiltinUserdiffDriver(driver: string): boolean {
  return BUILTIN_USERDIFF_DRIVERS.has(driver);
}

/**
 * §37.11 п.2: build the `git config --get-regexp` pattern matching unsafe
 * overrides (`binary`, `command`, `textconv`) for a validated built-in
 * userdiff driver. Throws `Error` for any driver outside `BUILTIN_USERDIFF_DRIVERS`.
 */
export function userdiffDriverConfigRegex(driver: string): string {
  if (!isBuiltinUserdiffDriver(driver)) {
    throw new Error(`unsupported userdiff driver: ${driver}`);
  }
  return `^diff\\.${driver}\\.(binary|command|textconv)$`;
}

/** §37.12 п.2: decode a C-quoted path produced by git diff headers. */
export function unescapeGitCPath(quoted: string): string {
  if (!quoted.startsWith('"')) {
    throw new Error("expected quoted path");
  }
  const bytes: number[] = [];
  let closed = false;
  for (let i = 1; i < quoted.length; i += 1) {
    const ch = quoted[i]!;
    if (ch === '"') {
      if (i !== quoted.length - 1) {
        throw new Error(`trailing characters after closing quote in diff path: ${quoted}`);
      }
      closed = true;
      break;
    }
    if (ch === "\\") {
      if (i + 1 >= quoted.length) {
        throw new Error(`unterminated escape in diff path: ${quoted}`);
      }
      const next = quoted[i + 1]!;
      switch (next) {
        case '"':
          bytes.push(0x22);
          i += 1;
          break;
        case "\\":
          bytes.push(0x5c);
          i += 1;
          break;
        case "a":
          bytes.push(0x07);
          i += 1;
          break;
        case "b":
          bytes.push(0x08);
          i += 1;
          break;
        case "t":
          bytes.push(0x09);
          i += 1;
          break;
        case "n":
          bytes.push(0x0a);
          i += 1;
          break;
        case "v":
          bytes.push(0x0b);
          i += 1;
          break;
        case "f":
          bytes.push(0x0c);
          i += 1;
          break;
        case "r":
          bytes.push(0x0d);
          i += 1;
          break;
        default: {
          const oct = quoted.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) {
            const val = parseInt(oct, 8);
            if (val > 255) throw new Error(`octal overflow in diff path: \\${oct}`);
            bytes.push(val);
            i += 3;
            break;
          }
          throw new Error(`unknown escape sequence \\${next} in diff path`);
        }
      }
      continue;
    }
    const cp = quoted.codePointAt(i)!;
    const charStr = String.fromCodePoint(cp);
    for (const b of Buffer.from(charStr, "utf8")) {
      bytes.push(b);
    }
    if (cp > 0xffff) i += 1;
  }
  if (!closed) {
    throw new Error(`unclosed quote in diff path: ${quoted}`);
  }
  return Buffer.from(bytes).toString("utf8");
}

/** §37.12 п.2: parse a `+++ ` diff header line into the post-image repo path (or null for `/dev/null`). */
export function parseDiffPlusPlusPath(line: string): string | null {
  let rest = line.slice(4);
  if (rest.endsWith("\r")) rest = rest.slice(0, -1);
  // Git appends a literal `\t` after unquoted paths containing spaces
  // (literal tabs in paths are C-escaped inside quotes as `\t`).
  if (rest.endsWith("\t")) rest = rest.slice(0, -1);
  if (rest === "/dev/null") return null;
  if (rest.startsWith('"')) {
    const decoded = unescapeGitCPath(rest);
    if (decoded === "/dev/null") return null;
    return decoded.startsWith("b/") ? decoded.slice(2) : decoded;
  }
  const trimmedEnd = rest.trimEnd();
  if (trimmedEnd === "/dev/null") return null;
  return rest.startsWith("b/") ? rest.slice(2) : rest;
}

export interface RawDiffEntry {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: string;
  path: string;
}

const RAW_ENTRY_RE = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([A-Z][0-9]*)$/;

/** §37.12 п.1–2: parse `git diff --raw -z --no-abbrev` / `git diff-tree -r --raw -z --no-abbrev --no-commit-id`.
 * Throws on malformed entries or `R`/`C` statuses (which violate `--no-renames`). */
export function parseRawDiffZ(input: Buffer | string): RawDiffEntry[] {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  if (buf.length === 0) return [];
  // A leading U+FEFF is a part of the path.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    const tail = buf.subarray(start);
    if (tail.length > 0) {
      throw new Error("raw diff -z output missing trailing NUL");
    }
  }
  const entries: RawDiffEntry[] = [];
  let i = 0;
  while (i < parts.length) {
    const headerRaw = decoder.decode(parts[i]!);
    if (!headerRaw) {
      i += 1;
      continue;
    }
    // Optional leading commit sha line if caller omitted --no-commit-id
    const header = /^[0-9a-f]{40,64}\n:/.test(headerRaw)
      ? headerRaw.slice(headerRaw.indexOf("\n") + 1)
      : /^[0-9a-f]{40,64}$/.test(headerRaw)
        ? null
        : headerRaw;
    if (header === null) {
      i += 1;
      continue;
    }
    const m = RAW_ENTRY_RE.exec(header);
    if (!m) {
      throw new Error(`malformed raw diff entry: ${header}`);
    }
    const status = m[5]!;
    if (status.startsWith("R") || status.startsWith("C")) {
      throw new Error(`unexpected rename/copy status ${status} in raw diff`);
    }
    if (status !== "A" && status !== "M" && status !== "T" && status !== "D") {
      throw new Error(`unexpected diff status ${status} in raw diff`);
    }
    if (i + 1 >= parts.length) {
      throw new Error(`missing path for raw diff entry ${header}`);
    }
    const path = decoder.decode(parts[i + 1]!);
    i += 2;
    entries.push({
      oldMode: m[1]!,
      newMode: m[2]!,
      oldOid: m[3]!,
      newOid: m[4]!,
      status,
      path,
    });
  }
  return entries;
}

export interface PatchParseResult {
  addedLines: AddedLine[];
  filesWithValidHunk: Set<string>;
  addedLineNumbersByFile: Map<string, Set<number>>;
  deletedAtLinesByFile: Map<string, number[]>;
  hasDiffHeaders: boolean;
}

// ── Diff parsing ───────────────────────────────────────────────────────

/** Parse unified diff text, returning added lines, valid-hunk file set
 * (excluding any section marked `Binary files ... differ` or `GIT binary patch`),
 * and per-file added/deleted line positions for merge-commit filtering. */
export function parsePatchWithCompleteness(diffText: string): PatchParseResult {
  const out: AddedLine[] = [];
  const filesWithValidHunk = new Set<string>();
  const addedLineNumbersByFile = new Map<string, Set<number>>();
  const deletedAtLinesByFile = new Map<string, number[]>();
  let hasDiffHeaders = false;
  let file: string | null = null;
  let currentHasBinary = false;
  let line = 0;
  let columns = 0; // prefix columns per content line (1 regular, 2+ combined)
  // §16.6 (PLUG-191): a `+++`/`---`/`@@`-looking line inside a hunk is
  // CONTENT, not a header (`++ /dev/null` added to a file prints as
  // `+++ /dev/null` and used to un-pin `file`, losing every later line
  // of that file). The hunk's own counts tell where its body ends:
  // pre-image lines per parent and post-image lines from `+N,M`.
  let inHunk = false;
  let preLeft: number[] = [];
  let postLeft = 0;
  for (const raw of diffText.split("\n")) {
    if (!inHunk) {
      if (raw.startsWith("diff --")) {
        hasDiffHeaders = true;
        file = null;
        currentHasBinary = false;
        continue;
      }
      if (
        (raw.startsWith("Binary files ") && raw.trimEnd().endsWith(" differ")) ||
        raw.trimEnd() === "GIT binary patch"
      ) {
        currentHasBinary = true;
        if (file) filesWithValidHunk.delete(file);
        continue;
      }
      if (raw.startsWith("+++ ")) {
        file = parseDiffPlusPlusPath(raw);
        currentHasBinary = false;
        continue;
      }
      // `@@` regular hunks and `@@@`/`@@@@` combined-diff hunks: the
      // post-image start is the + group; prefix columns = @ count − 1.
      const hunk =
        /^(@+) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? @+/.exec(raw);
      if (hunk) {
        columns = hunk[1]!.length - 1;
        preLeft = [...hunk[2]!.matchAll(/-\d+(?:,(\d+))?/g)].map(
          (m) => (m[1] === undefined ? 1 : Number(m[1])),
        );
        postLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
        line = Number(hunk[3]);
        if (columns <= 1 && file) {
          if (!currentHasBinary) {
            filesWithValidHunk.add(file);
          }
          if (postLeft === 0) {
            let dels = deletedAtLinesByFile.get(file);
            if (!dels) {
              dels = [];
              deletedAtLinesByFile.set(file, dels);
            }
            dels.push(line);
          }
        }
        inHunk = postLeft > 0 || preLeft.some((n) => n > 0);
      }
      continue;
    }
    // In a hunk: `\ No newline at end of file` consumes nothing.
    if (raw.startsWith("\\")) continue;
    if (columns <= 1) {
      if (raw.startsWith("+")) {
        if (file) {
          out.push({ file, line, text: raw.slice(1) });
          let nums = addedLineNumbersByFile.get(file);
          if (!nums) {
            nums = new Set<number>();
            addedLineNumbersByFile.set(file, nums);
          }
          nums.add(line);
        }
        line += 1;
        postLeft -= 1;
      } else if (raw.startsWith("-")) {
        preLeft[0]! -= 1;
      } else if (raw.startsWith(" ")) {
        preLeft[0]! -= 1;
        postLeft -= 1;
        line += 1;
      } else {
        continue; // empty/malformed — do not touch the counters
      }
    } else {
      // Combined hunk: examine the per-parent prefix columns.
      if (raw.length < columns) continue;
      const prefix = raw.slice(0, columns);
      for (let i = 0; i < columns; i += 1) {
        if (prefix[i] === "-" || prefix[i] === " ") preLeft[i]! -= 1;
      }
      if (prefix.includes("-")) {
        // absent from the merge result — no post-image line consumed
      } else {
        if (file && [...prefix].every((c) => c === "+")) {
          out.push({ file, line, text: raw.slice(columns) });
        }
        line += 1; // present in the result, added or already-public
        postLeft -= 1;
      }
    }
    if (postLeft <= 0 && preLeft.every((n) => n <= 0)) inHunk = false;
  }
  return {
    addedLines: out,
    filesWithValidHunk,
    addedLineNumbersByFile,
    deletedAtLinesByFile,
    hasDiffHeaders,
  };
}

/** Added lines of `git diff --unified=0`, with post-image line numbers.
 * Deleted files (`+++ /dev/null`) and binary hunks are skipped. */
export function parseAddedLines(diffText: string): AddedLine[] {
  return parsePatchWithCompleteness(diffText).addedLines;
}


// ── custom-roles §10.1–§10.2 (PLUG-539, ADR-0083): role-pack commit paths ──
// Shared by the server gate (`src/role-pack-gate.ts`) and the shipped
// `pre-commit` hook — one implementation of the path rules.

const roleGlobSegmentRe = (seg: string): RegExp =>
  new RegExp(
    "^" +
      seg
        .split("*")
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*") +
      "$",
  );

function matchRoleGlobSegments(globSegs: readonly string[], pathSegs: readonly string[]): boolean {
  const go = (i: number, j: number): boolean => {
    if (i === globSegs.length) return j === pathSegs.length;
    const g = globSegs[i]!;
    if (g === "**") {
      for (let k = j; k <= pathSegs.length; k++) if (go(i + 1, k)) return true;
      return false;
    }
    if (j === pathSegs.length) return false;
    return roleGlobSegmentRe(g).test(pathSegs[j]!) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/** custom-roles §10.1 п.1: segment glob matcher (`*` within a segment,
 * a whole `**` segment = zero or more segments); path and glob in NFC,
 * case-sensitive. True when the path matches at least one glob. */
export function matchRoleAllowedPath(path: string, globs: readonly string[]): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  const pathSegs = path.normalize("NFC").split("/");
  return globs.some(
    (g) => typeof g === "string" && g.length > 0 && matchRoleGlobSegments(g.normalize("NFC").split("/"), pathSegs),
  );
}

/** custom-roles §10.1 п.2: `.bb/orchestrator/roles` or anything under it,
 * in any letter case and any Unicode composition. */
export function isProtectedDotBbRolePath(path: string): boolean {
  if (typeof path !== "string") return false;
  const p = path.normalize("NFC").toLowerCase();
  return p === ".bb/orchestrator/roles" || p.startsWith(".bb/orchestrator/roles/");
}

const COORDINATOR_ROOT_DOC_FILES = new Set([
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".bb/AGENTS.md",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
]);

/** custom-roles §10.1 п.3: the same logic as `isCoordinatorDocPath` in
 * `hooks/pre-commit` (orchestrator §24.1 п.4) — the hook keeps its own
 * copy; a test compares both on one path table. */
export function isCoordinatorDocPath(p: string): boolean {
  if (typeof p !== "string" || p.length === 0) return false;
  let clean = p;
  while (clean.startsWith("./")) {
    clean = clean.slice(2);
  }
  if (clean.length === 0 || clean.startsWith("/") || clean.includes("\\")) return false;
  const segments = clean.split("/");
  if (segments.includes("..")) return false;
  if (COORDINATOR_ROOT_DOC_FILES.has(clean)) return true;
  if (clean.startsWith("docs/") && clean.length > "docs/".length) return true;
  if (clean.startsWith(".bb/acceptance/") && clean.length > ".bb/acceptance/".length) return true;
  return false;
}

export type RolePackGitMode = "none" | "docs-only" | "paths" | "worktree";
export type RolePackViolationReason =
  | "commit-forbidden"
  | "outside-allowed"
  | "protected-role-path"
  | "symlink"
  | "gitlink"
  | "unverifiable";

/** custom-roles §10.2: the violation of one raw diff entry, or null.
 * `D` and `T` are checked like additions and edits. */
export function checkRolePackEntry(
  entry: Pick<RawDiffEntry, "oldMode" | "newMode" | "path">,
  gitMode: RolePackGitMode | string,
  allowedPaths: readonly string[],
): RolePackViolationReason | null {
  const strict = gitMode === "docs-only" || gitMode === "paths";
  if (strict) {
    if (entry.oldMode === "120000" || entry.newMode === "120000") return "symlink";
    if (entry.oldMode === "160000" || entry.newMode === "160000") return "gitlink";
  }
  if (isProtectedDotBbRolePath(entry.path)) return "protected-role-path";
  if (gitMode === "docs-only" && !isCoordinatorDocPath(entry.path)) return "outside-allowed";
  if (gitMode === "paths" && !matchRoleAllowedPath(entry.path, allowedPaths)) return "outside-allowed";
  return null;
}

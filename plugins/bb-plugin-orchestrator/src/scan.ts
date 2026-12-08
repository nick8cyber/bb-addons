/**
 * Machine leak scan (spec orchestrator-release §4) — pipeline step 4.
 * `gitleaks` covers category 1 (secrets); plugin templates cover
 * categories 2-4 over the added lines of EVERY commit's patch in the
 * range `merge-base(origin/<цель>, HEAD)..HEAD` (§16.6 — a finding added
 * and removed inside the range is still caught) plus the release diff's
 * added lines and the commit metadata. Category 1 (secrets) always
 * blocks; in category 2 a signature mismatch blocks whenever an
 * identity IS configured, a MISSING `commitIdentity` only warns
 * (§4 r11/§18.6 — `status` reports it), and a `"repo"` identity the
 * repo config cannot resolve blocks with
 * «в конфиге репозитория не задан user.name/user.email»; foreign-bot
 * trailers follow `leaks.trailers` (§18.6); 3-4 follow the
 * project's `leaks` strictness with `allow` places where such mentions
 * are the norm. `threadIds` (§16.6) exempts only the `BB-Thread:`
 * trailer in commit MESSAGES — §22.5: `thr_…` in file content is a
 * finding at release too, `leaks.allow` places aside.
 *
 * Findings never carry secret values — a finding that quotes the leak
 * would itself leak (§3). Descriptions name the rule and the masked hit.
 */
import { mkdtemp, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestratorError } from "./errors.js";
import {
  BB_THREAD_TRAILER_RE,
  BUILTIN_ALLOW,
  MACHINE_RULES,
  SCAN_DIFF_FLAGS,
  SCAN_GIT_CONFIG,
  SCAN_LOG_FLAGS,
  bbIdRules,
  cleanScanGitEnv,
  hasBbIds,
  hasRealDocsThreadId,
  hits,
  hostRe,
  isAllowed,
  isGitTextBlob,
  isGitattributesPath,
  isSyntheticSecret,
  isTaskKeyToken,
  maskSecrets,
  parseAddedLines,
  parsePatchWithCompleteness,
  parseRawDiffZ,
  personalEmailHits,
  scanAddedLinesCore,
  scanGitConfigArgs,
  scanGitConfigEnvPairs,
  secretValues,
  unsafeGitattributes,
  type AddedLine,
  type CoreFinding,
  type PatchParseResult,
  type RawDiffEntry,
} from "../hooks/leak-scan.js";

export {
  SCAN_DIFF_FLAGS,
  SCAN_GIT_CONFIG,
  SCAN_LOG_FLAGS,
  cleanScanGitEnv,
  hasBbIds,
  hasRealDocsThreadId,
  isAllowed,
  isGitTextBlob,
  isGitattributesPath,
  maskSecrets,
  parseAddedLines,
  parsePatchWithCompleteness,
  parseRawDiffZ,
  scanGitConfigArgs,
  scanGitConfigEnvPairs,
  unsafeGitattributes,
} from "../hooks/leak-scan.js";
export type {
  AddedLine,
  LeakCategory,
  PatchParseResult,
  RawDiffEntry,
} from "../hooks/leak-scan.js";
import type { LeakCategory } from "../hooks/leak-scan.js";
import { RU } from "./i18n/ru.js";
import { T_RU, type T } from "./i18n/index.js";
import type { CmdRunner } from "./cmd.js";
import type { ResolvedProject } from "./release-config.js";

export const RELEASE_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"] as const;

export interface ScanFinding {
  category: LeakCategory;
  file: string | null;
  line: number | null;
  /** Template or gitleaks rule name — how the finding was caught. */
  rule: string;
  /** Masked, never the secret value. */
  problem: string;
  severity: "block" | "warn";
}

export interface CommitMeta {
  sha: string;
  authorName: string;
  authorEmail: string;
  committerName: string;
  committerEmail: string;
  body: string;
  /** Raw UTF-8 view of commit body bytes when an ASCII-compatible non-UTF-8
   *  `encoding` header re-decoded `body`. */
  rawBody?: string;
}

/**
 * §4 r11/§18.6: how the category-2 signature check resolved the
 * project's `commitIdentity` — the states decide the finding's
 * severity and suffix:
 * - `resolved` — the allowed name/email to match (mismatch blocks);
 * - `unset` — no `commitIdentity` configured: the finding WARNS;
 * - `repo-unset` — `commitIdentity: "repo"` but the repo config has no
 *   `user.name`/`user.email`: the finding BLOCKS (as before r11);
 * - `invalid` — a configured literal that does not parse: BLOCKS;
 * - `strict` — the post-check without a release config, where the
 *   pre-§18.6 strict defaults apply: BLOCKS.
 */
export type IdentityResolution =
  | { state: "resolved"; name: string; email: string }
  | { state: "unset" }
  | { state: "repo-unset" }
  | { state: "invalid" }
  | { state: "strict" };

export const EMPTY_TREE_SHA =
  "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// ── Category 2: author identity ────────────────────────────────────────

/** §17.3 (С6): the foreign-bot trailer names category 2 scans for. */
export const FOREIGN_BOT_TRAILER_NAMES = [
  "Co-Authored-By",
  "Signed-off-by",
  "Generated with",
  "Generated-by",
] as const;

const FOREIGN_BOT_MARKER_RE = new RegExp(
  `^\\s*(${FOREIGN_BOT_TRAILER_NAMES.join("|")})\\s*:?[ \\t]([^\\n]*)`,
  "gim",
);

/** §17.3 (С6): one `allowedTrailers` element — a trailer name (every
 * value allowed) or «name: value prefix»; the name must be a trailer
 * the scan actually produces. Matching ignores case. */
export interface AllowedTrailer {
  name: string;
  /** Value head; `null` — every value allowed. */
  prefix: string | null;
}

export function parseAllowedTrailer(entry: string): AllowedTrailer | null {
  const t = entry.trim();
  const i = t.indexOf(":");
  const name = (i < 0 ? t : t.slice(0, i)).trim();
  const prefix = i < 0 ? null : t.slice(i + 1).trim();
  if (
    !FOREIGN_BOT_TRAILER_NAMES.some(
      (n) => n.toLowerCase() === name.toLowerCase(),
    ) ||
    prefix === ""
  ) {
    return null;
  }
  return { name: name.toLowerCase(), prefix: prefix?.toLowerCase() ?? null };
}

/** §17.3 (С6): foreign-bot trailers found in the commit body that no
 * `allowedTrailers` element covers — a bare name covers every value,
 * «name: prefix» only values starting with it (case-insensitive). */
function foreignTrailers(
  body: string,
  allowedTrailers: readonly string[],
): string[] {
  const allowed = allowedTrailers
    .map(parseAllowedTrailer)
    .filter((a): a is AllowedTrailer => a !== null);
  const found: string[] = [];
  for (const m of body.matchAll(FOREIGN_BOT_MARKER_RE)) {
    const name = m[1]!.toLowerCase();
    const value = (m[2] ?? "").trim().toLowerCase();
    const covered = allowed.some(
      (a) =>
        a.name === name &&
        (a.prefix === null || value.startsWith(a.prefix)),
    );
    if (!covered) found.push(m[1]!);
  }
  return found;
}

// ── Category 4: bb identifiers (rules — hooks/leak-scan.ts) ──

/** Map a shared-core finding to the i18n `ScanFinding` shape — the
 * release scan's wording and the project's strictness live here. */
function scanAddedLines(
  added: readonly AddedLine[],
  leaks: ResolvedProject["leaks"],
  hostname: string | undefined,
  threadIds = true,
  allowedEmails: readonly string[] = [],
  t: T = T_RU,
  allowCategories34 = true,
): ScanFinding[] {
  const core = scanAddedLinesCore(added, {
    allow: leaks.allow,
    hostname,
    threadIds,
    // §22.5: `threadIds` exempts only the commit-message trailer —
    // `thr_…` in the diff is a finding (allow places aside).
    flagThreadIds: true,
    allowedEmails,
    allowCategories34,
  });
  const at = (f: CoreFinding, problem: string, severity: "block" | "warn") =>
    ({
      category: f.category,
      file: f.file,
      line: f.line,
      rule: f.rule,
      problem,
      severity,
    }) as ScanFinding;
  const findings: ScanFinding[] = [];
  for (const f of core) {
    switch (f.kind) {
      case "secret-file":
        findings.push(at(f, t("scan.secretFile"), "block"));
        break;
      case "secret":
        findings.push(
          at(f, t("scan.possibleSecret", { rule: f.rule, text: f.fragment }), "block"),
        );
        break;
      case "personal-email":
        findings.push(at(f, t("scan.personalEmail"), "block"));
        break;
      case "machine":
        findings.push(
          at(f, t("scan.machine", { rule: f.rule, text: f.fragment }), leaks.machine),
        );
        break;
      case "bbid": {
        const isBannedDocsThreadId =
          f.rule === "bb-thread-id" &&
          f.file !== null &&
          /(?:^|\/)docs(?:\/|$)/.test(f.file) &&
          hasRealDocsThreadId(f.fragment);
        findings.push(
          at(
            f,
            t("scan.bbId", { rule: f.rule }),
            isBannedDocsThreadId ? "block" : leaks.bbIds,
          ),
        );
        break;
      }
    }
  }
  return findings;
}

export function scanCommitMeta(
  commits: readonly CommitMeta[],
  identity: IdentityResolution,
  leaks: ResolvedProject["leaks"],
  hostname: string | undefined,
  threadIds = true,
  allowedTrailers: readonly string[] = [],
  allowedEmails: readonly string[] = [],
  t: T = T_RU,
): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const short = (sha: string) => sha.slice(0, 8);
  const bbRules = bbIdRules(threadIds);
  for (const c of commits) {
    // Category 2 — the signature must equal the configured one.
    const ok =
      identity.state === "resolved" &&
      c.authorName === identity.name &&
      c.authorEmail === identity.email &&
      c.committerName === identity.name &&
      c.committerEmail === identity.email;
    if (!ok) {
      findings.push({
        category: 2,
        file: null,
        line: null,
        rule: "commit-identity",
        problem: t("scan.commitSig", {
          sha: short(c.sha),
          sig:
            `${c.authorName} <${c.authorEmail}> / ` +
            `${c.committerName} <${c.committerEmail}>`,
          why:
            identity.state === "resolved"
              ? t("scan.sigMismatch", {
                  name: identity.name,
                  email: identity.email,
                })
              : identity.state === "repo-unset"
                ? t("scan.sigRepoUnset")
                : identity.state === "invalid"
                  ? t("scan.sigInvalid")
                  : t("scan.sigUnset"),
        }),
        // §4 r11/§18.6: only a MISSING commitIdentity warns — the
        // pipeline goes on and `status` reports the absent
        // configuration. An identity that is configured but
        // unresolvable (or the post-check's strict fallback) blocks.
        severity: identity.state === "unset" ? "warn" : "block",
      });
    }
    const views =
      c.rawBody !== undefined && c.rawBody !== c.body ? [c.body, c.rawBody] : [c.body];
    const trailerSet = new Set<string>();
    const machineRuleSet = new Set<string>();
    let hostHit = false;
    const bbRuleSet = new Set<string>();
    let personalEmailHit = false;

    for (const view of views) {
      for (const tr of foreignTrailers(view, allowedTrailers)) {
        trailerSet.add(tr);
      }
      // Categories 3–4 over commit text; the BB-Thread trailer is exempt
      // while threadIds is on — with it off even the trailer is a finding.
      const body = threadIds ? view.replace(BB_THREAD_TRAILER_RE, "") : view;
      for (const rule of hits(body, MACHINE_RULES)) {
        machineRuleSet.add(rule);
      }
      if (hostname && hostname.length > 2 && hostRe(hostname).test(body)) {
        hostHit = true;
      }
      for (const rule of hits(body, bbRules)) {
        if (rule === "task-key") {
          const tokens = body.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? [];
          if (!tokens.some(isTaskKeyToken)) continue;
        }
        bbRuleSet.add(rule);
      }
      if (personalEmailHits(view, allowedEmails).length) {
        personalEmailHit = true;
      }
    }

    if (trailerSet.size) {
      findings.push({
        category: 2,
        file: null,
        line: null,
        rule: "foreign-bot-trailer",
        problem: t("scan.botTrailer", {
          sha: short(c.sha),
          trailers: [...trailerSet].join(", "),
        }),
        // §18.6: `leaks.trailers` ("warn" by default, "block" on the
        // author's install) — allowedTrailers still exempts.
        severity: leaks.trailers,
      });
    }
    for (const rule of machineRuleSet) {
      findings.push({
        category: 3,
        file: null,
        line: null,
        rule,
        problem: t("scan.commitMachine", {
          sha: short(c.sha),
          rule,
        }),
        severity: leaks.machine,
      });
    }
    if (hostHit) {
      findings.push({
        category: 3,
        file: null,
        line: null,
        rule: "hostname",
        problem: t("scan.commitHost", { sha: short(c.sha) }),
        severity: leaks.machine,
      });
    }
    for (const rule of bbRuleSet) {
      findings.push({
        category: 4,
        file: null,
        line: null,
        rule,
        problem: t("scan.commitBbId", {
          sha: short(c.sha),
          rule,
        }),
        severity: leaks.bbIds,
      });
    }
    if (personalEmailHit) {
      findings.push({
        category: 2,
        file: null,
        line: null,
        rule: "personal-email",
        problem: t("scan.commitEmail", { sha: short(c.sha) }),
        severity: "block",
      });
    }
  }
  return findings;
}

// ── gitleaks (category 1, §4) ──────────────────────────────────────────

interface GitleaksFinding {
  RuleID?: string;
  File?: string;
  StartLine?: number | string;
  EndLine?: number | string;
  /** Commit where gitleaks saw the hit — the blob to re-check for the
   * §4 r11.1 synthetic-fixture exemption. */
  Commit?: string;
}

export type MergeParentSectionInfo =
  | { empty: true }
  | {
      empty: false;
      addedLineNumbersByFile: ReadonlyMap<string, ReadonlySet<number>>;
      deletedAtLinesByFile: ReadonlyMap<string, readonly number[]>;
    };

export type MergeGitleaksFilter = ReadonlyMap<
  string,
  { parentSections: readonly MergeParentSectionInfo[] }
>;

export const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const COMMIT_IDENT_RE = /^(?:([^\n]*) )?<([^<>\n]*)> (-?\d+) ([+-]\d{4})$/;

function parseCommitIdent(rawValue: string, label: string): { name: string; email: string } {
  const m = COMMIT_IDENT_RE.exec(rawValue);
  if (!m) {
    throw new Error(`malformed ${label} header`);
  }
  return {
    name: m[1] ?? "",
    email: m[2]!,
  };
}

const ASCII_ALL_BYTES = Uint8Array.from({ length: 128 }, (_, i) => i);
const ASCII_ALL_EXPECTED = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join("");

function assertAsciiCompatibleEncoding(encoding: string, sha: string): TextDecoder {
  let dec: TextDecoder;
  try {
    dec = new TextDecoder(encoding, { fatal: true });
  } catch {
    throw new Error(`malformed commit ${sha.slice(0, 8)}: unsupported encoding ${encoding}`);
  }
  const resolved = dec.encoding.toLowerCase();
  if (
    resolved === "replacement" ||
    resolved.startsWith("utf-16") ||
    resolved.startsWith("utf-32")
  ) {
    throw new Error(
      `malformed commit ${sha.slice(0, 8)}: unsupported non-ASCII-compatible encoding ${encoding}`,
    );
  }
  try {
    if (dec.decode(ASCII_ALL_BYTES) !== ASCII_ALL_EXPECTED) {
      throw new Error("ascii sequence mismatch");
    }
    for (let b = 0; b < 128; b += 1) {
      if (dec.decode(Uint8Array.of(b)) !== String.fromCharCode(b)) {
        throw new Error(`ascii byte 0x${b.toString(16)} mismatch`);
      }
    }
  } catch {
    throw new Error(
      `malformed commit ${sha.slice(0, 8)}: unsupported non-ASCII-compatible encoding ${encoding}`,
    );
  }
  return dec;
}

/**
 * Structurally parse a raw `git cat-file commit <sha>` object.
 * Headers (tree/parent/author/committer/...) are separated from the message
 * body by the first empty line (`\n\n`), so arbitrary control bytes such as
 * `\x1e` or `\x1f` in headers or body never truncate or shift fields.
 * Throws on any malformed/unreadable structure (fail-closed).
 */
export function parseRawCommitObject(
  sha: string,
  raw: Buffer,
  opts?: { allowEncodingHeader?: boolean },
): CommitMeta {
  if (!FULL_SHA_RE.test(sha)) {
    throw new Error(`invalid commit SHA: ${sha}`);
  }
  const sepIdx = raw.indexOf("\n\n");
  if (sepIdx <= 0) {
    throw new Error(`malformed commit ${sha.slice(0, 8)}: missing header/body separator`);
  }
  const headerBuf = raw.subarray(0, sepIdx);
  const bodyBuf = raw.subarray(sepIdx + 2);
  if (headerBuf.includes(0) || bodyBuf.includes(0)) {
    throw new Error(`malformed commit ${sha.slice(0, 8)}: NUL byte in commit object`);
  }
  let headerText: string;
  try {
    headerText = new TextDecoder("utf-8", { fatal: true }).decode(headerBuf);
  } catch {
    throw new Error(`malformed commit ${sha.slice(0, 8)}: invalid UTF-8 in headers`);
  }
  const headerLines = headerText.split("\n");
  let treeCount = 0;
  let authorCount = 0;
  let committerCount = 0;
  let author: { name: string; email: string } | null = null;
  let committer: { name: string; email: string } | null = null;
  let encoding: string | null = null;

  for (let i = 0; i < headerLines.length; i += 1) {
    const line = headerLines[i]!;
    if (line === "") {
      throw new Error(`malformed commit ${sha.slice(0, 8)}: unexpected empty header line`);
    }
    if (line.startsWith(" ")) {
      if (i === 0) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: leading continuation line`);
      }
      continue;
    }
    const sp = line.indexOf(" ");
    if (sp <= 0) {
      throw new Error(`malformed commit ${sha.slice(0, 8)}: invalid header line`);
    }
    const key = line.slice(0, sp);
    const val = line.slice(sp + 1);
    if (key === "tree") {
      if (!FULL_SHA_RE.test(val)) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: invalid tree SHA`);
      }
      treeCount += 1;
    } else if (key === "parent") {
      if (!FULL_SHA_RE.test(val)) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: invalid parent SHA`);
      }
    } else if (key === "author") {
      authorCount += 1;
      if (authorCount > 1) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: duplicate author header`);
      }
      author = parseCommitIdent(val, `author in ${sha.slice(0, 8)}`);
    } else if (key === "committer") {
      committerCount += 1;
      if (committerCount > 1) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: duplicate committer header`);
      }
      committer = parseCommitIdent(val, `committer in ${sha.slice(0, 8)}`);
    } else if (key === "encoding") {
      if (encoding !== null) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: duplicate encoding header`);
      }
      encoding = val.trim();
      if (!encoding) {
        throw new Error(`malformed commit ${sha.slice(0, 8)}: empty encoding header`);
      }
    }
  }

  if (treeCount !== 1 || authorCount !== 1 || committerCount !== 1 || !author || !committer) {
    throw new Error(`malformed commit ${sha.slice(0, 8)}: missing required commit headers`);
  }

  if (opts?.allowEncodingHeader && encoding !== null) {
    const dec = assertAsciiCompatibleEncoding(encoding, sha);
    let body: string;
    try {
      body = dec.decode(bodyBuf);
    } catch {
      throw new Error(`malformed commit ${sha.slice(0, 8)}: invalid ${encoding} in commit message`);
    }
    if (dec.encoding.toLowerCase() !== "utf-8") {
      const rawBody = new TextDecoder("utf-8", { fatal: false }).decode(bodyBuf);
      if (rawBody !== body) {
        return {
          sha,
          authorName: author.name,
          authorEmail: author.email,
          committerName: committer.name,
          committerEmail: committer.email,
          body,
          rawBody,
        };
      }
    }
    return {
      sha,
      authorName: author.name,
      authorEmail: author.email,
      committerName: committer.name,
      committerEmail: committer.email,
      body,
    };
  }

  if (!opts?.allowEncodingHeader && encoding !== null) {
    const normalizedEncoding = encoding.toLowerCase();
    if (normalizedEncoding !== "utf-8" && normalizedEncoding !== "utf8") {
      throw new Error(
        `malformed commit ${sha.slice(0, 8)}: unsupported non-UTF-8 encoding ${encoding}`,
      );
    }
  }

  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(bodyBuf);
  } catch {
    throw new Error(`malformed commit ${sha.slice(0, 8)}: invalid utf-8 in commit message`);
  }

  return {
    sha,
    authorName: author.name,
    authorEmail: author.email,
    committerName: committer.name,
    committerEmail: committer.email,
    body,
  };
}

/**
 * Read commit metadata structurally (`git cat-file commit <sha>`) for an exact
 * list of validated SHAs. Fails closed on any unreadable/malformed commit or
 * count/SHA mismatch.
 */
export async function readCommitMetaByShas(
  cmd: CmdRunner,
  repoPath: string,
  shas: readonly string[],
  opts?: {
    env?: NodeJS.ProcessEnv;
    cfgArgs?: readonly string[];
    allowEncodingHeader?: boolean;
    timeoutMs?: number;
  },
): Promise<CommitMeta[]> {
  const out: CommitMeta[] = [];
  const seen = new Set<string>();
  const cfgArgs = opts?.cfgArgs ?? [];
  const env = opts?.env ?? cleanScanGitEnv(process.env);
  for (const sha of shas) {
    if (!FULL_SHA_RE.test(sha)) {
      throw new OrchestratorError("scan-failed", `scan-failed: invalid commit SHA ${sha}`);
    }
    if (seen.has(sha)) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: duplicate commit SHA ${sha.slice(0, 8)}`,
      );
    }
    seen.add(sha);
    const res = await cmd.run(
      "git",
      ["-C", repoPath, ...cfgArgs, "cat-file", "commit", sha],
      {
        cleanEnv: true,
        env,
        encoding: "buffer",
        timeoutMs: opts?.timeoutMs ?? 30_000,
      },
    );
    if (res.exitCode !== 0 || res.timedOut) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: cat-file commit ${sha.slice(0, 8)} failed`,
      );
    }
    const raw = res.stdoutBuffer ?? Buffer.from(res.stdout, "utf8");
    try {
      out.push(
        parseRawCommitObject(sha, raw, {
          allowEncodingHeader: opts?.allowEncodingHeader,
        }),
      );
    } catch (e) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: ${(e as Error).message}`,
      );
    }
  }
  if (out.length !== shas.length) {
    throw new OrchestratorError(
      "scan-failed",
      "scan-failed: commit metadata count mismatch",
    );
  }
  return out;
}

/** §37.12 п.3: a merge finding `(M, p, [s, e])` is dropped when at least
 * one parent P_i's section `(M, P_i)` does not touch `[s, e]` (no added
 * line in `[s, e]` and no `+j,0` deletion hunk with `s <= j < e`). */
function mergeFindingTouchedByAllParents(
  r: GitleaksFinding,
  parentSections: readonly MergeParentSectionInfo[],
): boolean {
  const file = typeof r.File === "string" ? r.File : "";
  const s = Number(r.StartLine);
  if (!file || !Number.isFinite(s)) return true; // fail-closed
  const eRaw = Number(r.EndLine);
  const e = Number.isFinite(eRaw) ? Math.max(s, eRaw) : s;
  for (const pInfo of parentSections) {
    if (pInfo.empty) return false;
    const added = pInfo.addedLineNumbersByFile.get(file);
    let touched = false;
    if (added) {
      for (const ln of added) {
        if (ln >= s && ln <= e) {
          touched = true;
          break;
        }
      }
    }
    if (!touched) {
      const dels = pInfo.deletedAtLinesByFile.get(file);
      if (dels) {
        for (const j of dels) {
          if (s <= j && j < e) {
            touched = true;
            break;
          }
        }
      }
    }
    if (!touched) return false;
  }
  return true;
}

/** §4 r11.1: a gitleaks hit inside an `allow` fixture file is not a
 * finding when every secret-shaped value on that line is synthetic
 * (one repeated char after the prefix, or the `EXAMPLE` marker). The
 * filter can only REMOVE a finding it fully explains — an unreadable
 * blob, a line carrying a real-looking value, or a shape outside our
 * rule table stays a finding. */
async function gitleaksSyntheticOnly(
  cmd: CmdRunner,
  repoPath: string,
  r: GitleaksFinding,
  headSha: string,
): Promise<boolean> {
  const line = Number(r.StartLine);
  if (!r.File || !Number.isFinite(line) || line < 1) return false;
  const sha = typeof r.Commit === "string" && r.Commit ? r.Commit : headSha;
  const res = await cmd.run(
    "git",
    ["-C", repoPath, ...scanGitConfigArgs(), "show", `${sha}:${r.File}`],
    {
      timeoutMs: 30_000,
      cleanEnv: true,
      env: cleanScanGitEnv(process.env),
    },
  );
  if (res.exitCode !== 0) return false;
  const text = res.stdout.split("\n")[line - 1];
  if (text === undefined) return false;
  const vals = secretValues(text);
  return vals.length > 0 && vals.every(isSyntheticSecret);
}

/**
 * Gitleaks scans Git's own patches over the release range.
 * `--exit-code 7` separates "found leaks" from operational failures; the
 * report goes to stdout (`-r -`) and only RuleID/File/line are kept —
 * `Secret`/`Match` never leave gitleaks' output. Findings inside the
 * project's `allow` fixture files are dropped when the hit's own line
 * carries only synthetic values (§4 r11.1).
 */
export async function runGitleaks(
  cmd: CmdRunner,
  repoPath: string,
  baseSha: string,
  headSha: string,
  t: T = T_RU,
  allow: readonly string[] = [],
  opts?: {
    rangeCommits?: ReadonlySet<string>;
    mergeFilter?: MergeGitleaksFilter;
  },
): Promise<ScanFinding[]> {
  const gitleaksEnv = cleanScanGitEnv(process.env, {
    extra: scanGitConfigEnvPairs(),
  });
  const res = await cmd.run(
    "gitleaks",
    [
      "git",
      "--log-opts",
      [...SCAN_DIFF_FLAGS, ...SCAN_LOG_FLAGS, "-m", `${baseSha}..${headSha}`].join(" "),
      "-f",
      "json",
      "-r",
      "-",
      "--exit-code",
      "7",
      "--no-banner",
      "--redact",
      repoPath,
    ],
    { timeoutMs: 120_000, cleanEnv: true, env: gitleaksEnv },
  );
  if (res.exitCode === 127) {
    throw new OrchestratorError(
      "gitleaks-missing",
      t("scan.gitleaksMissing"),
      t("scan.gitleaksMissingHint"),
    );
  }
  if (res.exitCode !== 0 && res.exitCode !== 7) {
    throw new OrchestratorError(
      "scan-failed",
      t("scan.gitleaksExit", {
        code: res.exitCode,
        out:
          res.stderr.trim().slice(0, 300) || res.stdout.trim().slice(0, 300),
      }),
    );
  }
  const text = res.stdout.trim();
  if (!text) return [];
  let rows: GitleaksFinding[];
  try {
    const parsed = JSON.parse(text) as unknown;
    rows = Array.isArray(parsed) ? (parsed as GitleaksFinding[]) : [];
  } catch {
    throw new OrchestratorError(
      "scan-failed",
      t("scan.gitleaksReport", { text: text.slice(0, 200) }),
    );
  }
  const allowPaths = [...BUILTIN_ALLOW, ...allow];
  const kept: GitleaksFinding[] = [];
  const seenMerge = new Set<string>();
  for (const r of rows) {
    const commit = typeof r.Commit === "string" ? r.Commit : "";
    if (!FULL_SHA_RE.test(commit)) {
      throw new OrchestratorError(
        "scan-failed",
        `gitleaks finding has invalid Commit SHA: ${commit || "(empty)"}`,
      );
    }
    if (opts?.rangeCommits && !opts.rangeCommits.has(commit)) {
      throw new OrchestratorError(
        "scan-failed",
        `gitleaks finding Commit ${commit} is outside range ${baseSha}..${headSha}`,
      );
    }
    const mergeInfo = opts?.mergeFilter?.get(commit);
    if (mergeInfo && !mergeFindingTouchedByAllParents(r, mergeInfo.parentSections)) {
      continue;
    }
    if (
      typeof r.File === "string" &&
      isAllowed(r.File, allowPaths) &&
      (await gitleaksSyntheticOnly(cmd, repoPath, r, headSha))
    ) {
      continue;
    }
    const dedupKey = `${commit}\0${r.File ?? ""}\0${r.RuleID ?? ""}\0${r.StartLine ?? ""}\0${r.EndLine ?? ""}`;
    if (seenMerge.has(dedupKey)) continue;
    seenMerge.add(dedupKey);
    kept.push(r);
  }
  return kept.map((r) => ({
    category: 1,
    file: typeof r.File === "string" ? r.File : null,
    line: Number.isFinite(Number(r.StartLine)) ? Number(r.StartLine) : null,
    rule: `gitleaks:${r.RuleID ?? "unknown"}`,
    problem: t("scan.secretRule", { rule: r.RuleID ?? "unknown" }),
    severity: "block",
  }));
}

/** The whole step-4 scan: gitleaks + plugin templates. `patches` — §16.6
 * per-commit added lines (`git log -p -m` over the range): a leak added
 * and removed inside the range is still caught. */
export async function machineScan(
  cmd: CmdRunner,
  input: {
    repoPath: string;
    baseSha: string;
    headSha: string;
    commits: readonly CommitMeta[];
    added: readonly AddedLine[];
    /** Added lines across every commit's patch in the range (§16.6). */
    patches?: readonly AddedLine[];
    leaks: ResolvedProject["leaks"];
    /** §18.6: the resolved `commitIdentity` state — absent means
     * `unset` (the signature check only warns). */
    identity?: IdentityResolution;
    hostname?: string | undefined;
    /** §16.6 `threadIds` — default `true`: the `BB-Thread:` trailer in
     * commit messages is not a leak; §22.5 — `thr_…` in file content
     * still is. */
    threadIds?: boolean;
    /** §17.3 (С6): foreign-bot trailers the project accepts. */
    allowedTrailers?: readonly string[];
    /** §17.3 (С6): emails/domains that are not a leak. */
    allowedEmails?: readonly string[];
    /** §18.1: finding texts — the language catalog. */
    t?: T;
    rangeCommits?: ReadonlySet<string>;
    mergeFilter?: MergeGitleaksFilter;
    allowCategories34?: boolean;
  },
): Promise<ScanFinding[]> {
  const t = input.t ?? T_RU;
  const findings: ScanFinding[] = [];
  findings.push(
    ...(await runGitleaks(
      cmd,
      input.repoPath,
      input.baseSha,
      input.headSha,
      t,
      input.leaks.allow,
      {
        rangeCommits: input.rangeCommits,
        mergeFilter: input.mergeFilter,
      },
    )),
  );
  findings.push(
    ...scanCommitMeta(
      input.commits,
      input.identity ?? { state: "unset" },
      input.leaks,
      input.hostname,
      input.threadIds ?? true,
      input.allowedTrailers ?? [],
      input.allowedEmails ?? [],
      t,
    ),
  );
  // Range-diff lines ∪ per-commit patch lines, deduped — the same added
  // line must not surface the same finding twice.
  const seen = new Set<string>();
  const added = [...input.added, ...(input.patches ?? [])].filter((l) => {
    const key = `${l.file} ${l.line} ${l.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  findings.push(
    ...scanAddedLines(
      added,
      input.leaks,
      input.hostname,
      input.threadIds ?? true,
      input.allowedEmails ?? [],
      t,
      input.allowCategories34 ?? true,
    ),
  );
  return findings;
}

// ── §37.11 & §37.12: Full release-range scan (step 4 & step 7) ─────────

interface LogPatchSection {
  commitSha: string;
  fromSha?: string;
  diffText: string;
}

const LOG_HEADER_RE =
  /^commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)(?: \(from ([0-9a-f]{40}(?:[0-9a-f]{24})?)\))?$/;
const LOG_META_PREFIX_RE =
  /^(?:Merge:|Author:|AuthorDate:|Commit:|CommitDate:|Date:)/;

/** §37.12 п.1а: strictly parse `git log -p -m --pretty=medium --no-abbrev-commit --no-decorate --no-show-signature --date=default`
 * into per-(commit, parent?) sections, tracking hunk boundaries so lines
 * inside hunks are never confused with commit headers. */
export function parseLogPatchSections(logStdout: string): LogPatchSection[] {
  if (!logStdout.trim()) return [];
  const sections: LogPatchSection[] = [];
  let current: { commitSha: string; fromSha?: string; diffLines: string[]; inDiff: boolean } | null = null;
  let inHunk = false;
  let columns = 0;
  let preLeft: number[] = [];
  let postLeft = 0;

  for (const raw of logStdout.split("\n")) {
    if (!inHunk) {
      if (raw.startsWith("commit ")) {
        const m = LOG_HEADER_RE.exec(raw);
        if (!m) {
          throw new Error(`malformed git log commit header: ${raw}`);
        }
        if (current) {
          sections.push({
            commitSha: current.commitSha,
            ...(current.fromSha ? { fromSha: current.fromSha } : {}),
            diffText: current.diffLines.join("\n"),
          });
        }
        current = {
          commitSha: m[1]!,
          ...(m[2] ? { fromSha: m[2] } : {}),
          diffLines: [],
          inDiff: false,
        };
        continue;
      }
      if (!current) {
        if (raw.trim() !== "") {
          throw new Error(`unexpected line before git log commit header: ${raw}`);
        }
        continue;
      }
      if (!current.inDiff) {
        if (raw.startsWith("diff --")) {
          current.inDiff = true;
          current.diffLines.push(raw);
        } else if (
          raw === "" ||
          raw.startsWith("    ") ||
          LOG_META_PREFIX_RE.test(raw)
        ) {
          // valid commit metadata or indented message body
        } else {
          throw new Error(`unexpected header/format line in git log: ${raw}`);
        }
        continue;
      }
      current.diffLines.push(raw);
      const hunk = /^(@+) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? @+/.exec(raw);
      if (hunk) {
        columns = hunk[1]!.length - 1;
        preLeft = [...hunk[2]!.matchAll(/-\d+(?:,(\d+))?/g)].map((m) =>
          m[1] === undefined ? 1 : Number(m[1]),
        );
        postLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
        inHunk = postLeft > 0 || preLeft.some((n) => n > 0);
      }
      continue;
    }

    current!.diffLines.push(raw);
    if (raw.startsWith("\\")) continue;
    if (columns <= 1) {
      if (raw.startsWith("+")) {
        postLeft -= 1;
      } else if (raw.startsWith("-")) {
        preLeft[0]! -= 1;
      } else if (raw.startsWith(" ")) {
        preLeft[0]! -= 1;
        postLeft -= 1;
      } else {
        continue;
      }
    } else {
      if (raw.length < columns) continue;
      const prefix = raw.slice(0, columns);
      for (let i = 0; i < columns; i += 1) {
        if (prefix[i] === "-" || prefix[i] === " ") preLeft[i]! -= 1;
      }
      if (!prefix.includes("-")) {
        postLeft -= 1;
      }
    }
    if (postLeft <= 0 && preLeft.every((n) => n <= 0)) inHunk = false;
  }

  if (current) {
    sections.push({
      commitSha: current.commitSha,
      ...(current.fromSha ? { fromSha: current.fromSha } : {}),
      diffText: current.diffLines.join("\n"),
    });
  }
  return sections;
}

export interface ScanReleaseRangeInput {
  repoPath: string;
  baseSha: string;
  headSha: string;
  commits?: readonly CommitMeta[];
  leaks: ResolvedProject["leaks"];
  identity?: IdentityResolution;
  hostname?: string | undefined;
  threadIds?: boolean;
  allowedTrailers?: readonly string[];
  allowedEmails?: readonly string[];
  t?: T;
}

export interface ScanReleaseRangeResult {
  diff: string;
  added: AddedLine[];
  patches: AddedLine[];
  findings: ScanFinding[];
}

/**
 * §37.11 & §37.12: controlled release range scan (used by step 4 and step 7).
 * Enforces:
 * - info/grafts refusal;
 * - controlled git config + scrubbed env + `--no-renames`;
 * - `.gitattributes` whitelist + `check-attr --cached` over a temporary index;
 * - range diff + `git log -p -m` strict header parsing & patch completeness;
 * - merge resolution sets `E(M)`, `R(M, p)`, and parent-filtered `gitleaks -m`.
 */
export async function scanReleaseRange(
  cmd: CmdRunner,
  input: ScanReleaseRangeInput,
): Promise<ScanReleaseRangeResult> {
  const t = input.t ?? T_RU;
  const scanEnv = cleanScanGitEnv(process.env);
  const cfgArgs = scanGitConfigArgs();
  const runGit = (
    args: string[],
    opts?: { encoding?: "utf8" | "buffer"; stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ) =>
    cmd.run("git", ["-C", input.repoPath, ...cfgArgs, ...args], {
      timeoutMs: opts?.timeoutMs ?? 120_000,
      cleanEnv: true,
      env: opts?.env ?? scanEnv,
      ...(opts?.encoding ? { encoding: opts.encoding } : {}),
      ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
    });

  // 1. Refuse info/grafts (§37.12 п.1)
  const commonRes = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (commonRes.exitCode !== 0 || commonRes.timedOut || !commonRes.stdout.trim()) {
    throw new OrchestratorError(
      "scan-failed",
      `scan-failed: rev-parse --git-common-dir failed: ${commonRes.stderr.trim() || commonRes.exitCode}`,
    );
  }
  const commonDir = commonRes.stdout.trim();
  let graftsPresent = false;
  try {
    await access(join(commonDir, "info", "grafts"));
    graftsPresent = true;
  } catch {
    graftsPresent = false;
  }
  if (graftsPresent) {
    throw new OrchestratorError("scan-failed", t("scan.grafts"));
  }

  // 2. Traversal order and parents of baseSha..headSha
  const revListRes = await runGit([
    "rev-list",
    "--parents",
    `${input.baseSha}..${input.headSha}`,
  ]);
  if (revListRes.exitCode !== 0 || revListRes.timedOut) {
    throw new OrchestratorError(
      "scan-failed",
      `scan-failed: rev-list --parents failed: ${revListRes.stderr.trim() || revListRes.exitCode}`,
    );
  }
  const revListOrder: string[] = [];
  const parentsMap = new Map<string, string[]>();
  const rangeCommits = new Set<string>();
  for (const line of revListRes.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const sha = parts[0]!;
    if (!FULL_SHA_RE.test(sha) || parts.slice(1).some((p) => !FULL_SHA_RE.test(p))) {
      throw new OrchestratorError("scan-failed", `scan-failed: malformed rev-list line: ${trimmed}`);
    }
    revListOrder.push(sha);
    parentsMap.set(sha, parts.slice(1));
    rangeCommits.add(sha);
  }

  // 3. Per-commit inventory
  const nonMergeInv = new Map<string, RawDiffEntry[]>();
  const mergeInv = new Map<
    string,
    {
      parents: string[];
      perParent: Array<{ parent: string; entries: RawDiffEntry[] }>;
      resolutionEntries: RawDiffEntry[];
    }
  >();

  const parseInv = (res: { exitCode: number; timedOut?: boolean; stdout: string; stderr: string; stdoutBuffer?: Buffer }, label: string): RawDiffEntry[] => {
    if (res.exitCode !== 0 || res.timedOut) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: ${label} failed: ${res.stderr.trim() || res.exitCode}`,
      );
    }
    try {
      return parseRawDiffZ(res.stdoutBuffer ?? res.stdout);
    } catch (e) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: ${label}: ${(e as Error).message}`,
      );
    }
  };

  const isPostimageDiffStatus = (status: string): boolean =>
    status === "A" || status === "M" || status === "T";

  for (const sha of revListOrder) {
    const parents = parentsMap.get(sha)!;
    if (parents.length <= 1) {
      const res = await runGit(
        ["diff-tree", "-r", "--root", "--raw", "-z", "--no-abbrev", "--no-commit-id", ...SCAN_DIFF_FLAGS, sha],
        { encoding: "buffer" },
      );
      nonMergeInv.set(sha, parseInv(res, `diff-tree ${sha.slice(0, 8)}`));
    } else {
      const perParent: Array<{ parent: string; entries: RawDiffEntry[] }> = [];
      for (const p of parents) {
        const res = await runGit(
          ["diff-tree", "-r", "--raw", "-z", "--no-abbrev", "--no-commit-id", ...SCAN_DIFF_FLAGS, p, sha],
          { encoding: "buffer" },
        );
        perParent.push({
          parent: p,
          entries: parseInv(res, `diff-tree ${p.slice(0, 8)} ${sha.slice(0, 8)}`),
        });
      }
      // E(M): paths present with A, M, or T against EVERY parent
      let resolutionEntries: RawDiffEntry[] = [];
      if (perParent.length > 0 && perParent.every((pp) => pp.entries.length > 0)) {
        const amMaps = perParent.map((pp) => {
          const m = new Map<string, RawDiffEntry>();
          for (const e of pp.entries) {
            if (isPostimageDiffStatus(e.status)) m.set(e.path, e);
          }
          return m;
        });
        for (const [path, firstEntry] of amMaps[0]!) {
          if (amMaps.every((m) => m.has(path))) {
            resolutionEntries.push(firstEntry);
          }
        }
      }
      mergeInv.set(sha, { parents, perParent, resolutionEntries });
    }
  }

  const blobCache = new Map<string, Buffer>();
  const readBlob = async (oid: string): Promise<Buffer> => {
    const cached = blobCache.get(oid);
    if (cached) return cached;
    const res = await runGit(["cat-file", "blob", oid], { encoding: "buffer" });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: cat-file blob ${oid} failed: ${res.stderr.trim() || res.exitCode}`,
      );
    }
    const buf = res.stdoutBuffer ?? Buffer.from(res.stdout, "utf8");
    blobCache.set(oid, buf);
    return buf;
  };

  const extraFindings: ScanFinding[] = [];

  // 4. §37.11 п.1: .gitattributes whitelist (non-merge A/M/T + merge E(M))
  const checkedAttrBlobs = new Set<string>();
  for (const sha of revListOrder) {
    const parents = parentsMap.get(sha)!;
    const entries =
      parents.length <= 1
        ? (nonMergeInv.get(sha) ?? []).filter((e) => isPostimageDiffStatus(e.status))
        : mergeInv.get(sha)!.resolutionEntries;
    for (const e of entries) {
      if (!isGitattributesPath(e.path)) continue;
      const dedup = `${e.path}\0${e.newMode}\0${e.newOid}`;
      if (checkedAttrBlobs.has(dedup)) continue;
      checkedAttrBlobs.add(dedup);
      if (e.newMode !== "100644") {
        extraFindings.push({
          category: 1,
          file: e.path,
          line: 1,
          rule: "gitattributes-unsafe",
          problem: t("scan.gitattributesUnsafe", { line: 1, attr: `mode-${e.newMode}` }),
          severity: "block",
        });
        continue;
      }
      const bytes = await readBlob(e.newOid);
      for (const hit of unsafeGitattributes(bytes)) {
        extraFindings.push({
          category: 1,
          file: e.path,
          line: hit.line,
          rule: "gitattributes-unsafe",
          problem: t("scan.gitattributesUnsafe", { line: hit.line, attr: hit.attr }),
          severity: "block",
        });
      }
    }
  }

  // 5. §37.11 п.2: effective diff/filter attributes via temporary index (no --source)
  const tmpAttrDir = await mkdtemp(join(tmpdir(), "orch-attr-"));
  const tmpIndex = join(tmpAttrDir, "index");
  try {
    let lastAttrSig: string | null = null;
    for (const sha of revListOrder) {
      const parents = parentsMap.get(sha)!;
      const entries =
        parents.length <= 1
          ? (nonMergeInv.get(sha) ?? []).filter((e) => isPostimageDiffStatus(e.status))
          : mergeInv.get(sha)!.resolutionEntries;
      if (entries.length === 0) continue;

      const lsRes = await runGit(["ls-tree", "-r", "-z", "--full-tree", sha], {
        encoding: "buffer",
      });
      if (lsRes.exitCode !== 0 || lsRes.timedOut) {
        throw new OrchestratorError(
          "scan-failed",
          `scan-failed: ls-tree ${sha.slice(0, 8)} failed: ${lsRes.stderr.trim() || lsRes.exitCode}`,
        );
      }
      const lsRaw = (lsRes.stdoutBuffer ?? Buffer.from(lsRes.stdout, "utf8")).toString("utf8");
      const attrTreeEntries = lsRaw
        .split("\0")
        .filter((item) => {
          if (!item) return false;
          const tab = item.indexOf("\t");
          if (tab < 0) return false;
          return isGitattributesPath(item.slice(tab + 1));
        });
      const attrSig = attrTreeEntries.join("\0");
      const idxEnv = { ...scanEnv, GIT_INDEX_FILE: tmpIndex };
      if (attrSig !== lastAttrSig) {
        const rt = await runGit(["read-tree", "--empty"], { env: idxEnv });
        if (rt.exitCode !== 0 || rt.timedOut) {
          throw new OrchestratorError(
            "scan-failed",
            `scan-failed: read-tree --empty failed: ${rt.stderr.trim() || rt.exitCode}`,
          );
        }
        if (attrTreeEntries.length > 0) {
          const ui = await runGit(["update-index", "-z", "--index-info"], {
            env: idxEnv,
            stdin: attrTreeEntries.join("\0") + "\0",
          });
          if (ui.exitCode !== 0 || ui.timedOut) {
            throw new OrchestratorError(
              "scan-failed",
              `scan-failed: update-index failed: ${ui.stderr.trim() || ui.exitCode}`,
            );
          }
        }
        lastAttrSig = attrSig;
      }

      const caRes = await runGit(
        ["check-attr", "-z", "--stdin", "--cached", "diff", "filter"],
        { env: idxEnv, stdin: entries.map((e) => e.path).join("\0") + "\0" },
      );
      if (caRes.exitCode !== 0 || caRes.timedOut) {
        throw new OrchestratorError(
          "scan-failed",
          `scan-failed: check-attr failed: ${caRes.stderr.trim() || caRes.exitCode}`,
        );
      }
      const caTokens = caRes.stdout.split("\0");
      if (caTokens.length > 0 && caTokens[caTokens.length - 1] === "") caTokens.pop();
      if (caTokens.length % 3 !== 0) {
        throw new OrchestratorError("scan-failed", "scan-failed: malformed check-attr -z output");
      }
      const attrMap = new Map<string, { diff?: string; filter?: string }>();
      for (let i = 0; i < caTokens.length; i += 3) {
        const p = caTokens[i]!;
        const a = caTokens[i + 1]!;
        const v = caTokens[i + 2]!;
        let cur = attrMap.get(p);
        if (!cur) {
          cur = {};
          attrMap.set(p, cur);
        }
        if (a === "diff") cur.diff = v;
        if (a === "filter") cur.filter = v;
      }
      for (const e of entries) {
        const attrs = attrMap.get(e.path);
        // §37.11 п.2: `check-attr` answers every requested attribute for
        // every path (`unspecified` included) — a path or attribute
        // missing from the answer is an incomplete check, never a pass.
        if (!attrs || attrs.diff === undefined || attrs.filter === undefined) {
          throw new OrchestratorError(
            "scan-failed",
            "scan-failed: check-attr answer is missing a requested path",
          );
        }
        if (attrs.filter && attrs.filter !== "unspecified") {
          extraFindings.push({
            category: 1,
            file: e.path,
            line: null,
            rule: "attribute-hides-content",
            problem: t("scan.attributeHides", { attr: "filter", value: attrs.filter }),
            severity: "block",
          });
          continue;
        }
        if (attrs.diff && attrs.diff !== "unspecified" && attrs.diff !== "set" && e.newMode !== "160000") {
          const bytes = await readBlob(e.newOid);
          if (isGitTextBlob(bytes)) {
            extraFindings.push({
              category: 1,
              file: e.path,
              line: null,
              rule: "attribute-hides-content",
              problem: t("scan.attributeHides", { attr: "diff", value: attrs.diff }),
              severity: "block",
            });
          }
        }
      }
    }
  } finally {
    await rm(tmpAttrDir, { recursive: true, force: true }).catch(() => {});
  }

  // 6. Range diff + completeness
  const rangeInvRes = await runGit(
    ["diff", "--raw", "-z", "--no-abbrev", ...SCAN_DIFF_FLAGS, input.baseSha, input.headSha],
    { encoding: "buffer" },
  );
  const rangeInv = parseInv(rangeInvRes, "range diff --raw");
  const rangeDiffRes = await runGit(
    ["diff", ...SCAN_DIFF_FLAGS, "--unified=0", input.baseSha, input.headSha],
    { timeoutMs: 180_000 },
  );
  if (rangeDiffRes.exitCode !== 0 || rangeDiffRes.timedOut) {
    throw new OrchestratorError(
      "scan-failed",
      `scan-failed: range diff failed: ${rangeDiffRes.stderr.trim() || rangeDiffRes.exitCode}`,
    );
  }
  const diff = rangeDiffRes.stdout;
  let parsedRange: PatchParseResult;
  try {
    parsedRange = parsePatchWithCompleteness(diff);
  } catch (e) {
    throw new OrchestratorError("scan-failed", `scan-failed: range diff parse: ${(e as Error).message}`);
  }
  const hiddenSet = new Set<string>();
  for (const e of rangeInv) {
    if (
      isPostimageDiffStatus(e.status) &&
      (e.status === "T" || e.newOid !== e.oldOid) &&
      e.newMode !== "160000"
    ) {
      const bytes = await readBlob(e.newOid);
      if (bytes.length > 0 && isGitTextBlob(bytes) && !parsedRange.filesWithValidHunk.has(e.path)) {
        if (!hiddenSet.has(e.path)) {
          hiddenSet.add(e.path);
          extraFindings.push({
            category: 1,
            file: e.path,
            line: null,
            rule: "patch-hides-content",
            problem: t("scan.patchHides"),
            severity: "block",
          });
        }
      }
    }
  }

  // 7. Per-commit patches via `git log -p -m` + strict header parsing + merge resolution
  const logRes = await runGit(
    ["log", "-p", "-m", "-U0", ...SCAN_DIFF_FLAGS, ...SCAN_LOG_FLAGS, `${input.baseSha}..${input.headSha}`],
    { timeoutMs: 180_000 },
  );
  if (logRes.exitCode !== 0 || logRes.timedOut) {
    throw new OrchestratorError(
      "scan-failed",
      `scan-failed: git log -p -m failed: ${logRes.stderr.trim() || logRes.exitCode}`,
    );
  }
  let logSections: LogPatchSection[];
  try {
    logSections = parseLogPatchSections(logRes.stdout);
  } catch (e) {
    throw new OrchestratorError("scan-failed", `scan-failed: ${(e as Error).message}`);
  }

  // Group consecutive sections by commitSha
  const grouped: Array<{ commitSha: string; sections: LogPatchSection[] }> = [];
  for (const s of logSections) {
    const last = grouped.at(-1);
    if (last && last.commitSha === s.commitSha) {
      last.sections.push(s);
    } else {
      grouped.push({ commitSha: s.commitSha, sections: [s] });
    }
  }
  if (
    grouped.length !== revListOrder.length ||
    grouped.some((g, idx) => g.commitSha !== revListOrder[idx])
  ) {
    throw new OrchestratorError(
      "scan-failed",
      `scan-failed: git log commit sequence mismatch (got ${grouped.length}, expected ${revListOrder.length})`,
    );
  }

  const patches: AddedLine[] = [];
  const mergeFilter = new Map<string, { parentSections: MergeParentSectionInfo[] }>();

  for (const { commitSha, sections } of grouped) {
    const parents = parentsMap.get(commitSha)!;
    if (parents.length <= 1) {
      if (sections.length !== 1 || sections[0]!.fromSha !== undefined) {
        throw new OrchestratorError(
          "scan-failed",
          `scan-failed: unexpected sections for non-merge commit ${commitSha.slice(0, 8)}`,
        );
      }
      let parsed: PatchParseResult;
      try {
        parsed = parsePatchWithCompleteness(sections[0]!.diffText);
      } catch (e) {
        throw new OrchestratorError("scan-failed", `scan-failed: log parse: ${(e as Error).message}`);
      }
      for (const e of nonMergeInv.get(commitSha) ?? []) {
        if (
          isPostimageDiffStatus(e.status) &&
          (e.status === "T" || e.newOid !== e.oldOid) &&
          e.newMode !== "160000"
        ) {
          const bytes = await readBlob(e.newOid);
          if (bytes.length > 0 && isGitTextBlob(bytes) && !parsed.filesWithValidHunk.has(e.path)) {
            if (!hiddenSet.has(e.path)) {
              hiddenSet.add(e.path);
              extraFindings.push({
                category: 1,
                file: e.path,
                line: null,
                rule: "patch-hides-content",
                problem: t("scan.patchHides"),
                severity: "block",
              });
            }
          }
        }
      }
      patches.push(...parsed.addedLines);
    } else {
      const mData = mergeInv.get(commitSha)!;
      if (sections.length === 1 && sections[0]!.fromSha === undefined) {
        let parsed: PatchParseResult;
        try {
          parsed = parsePatchWithCompleteness(sections[0]!.diffText);
        } catch (e) {
          throw new OrchestratorError("scan-failed", `scan-failed: log parse: ${(e as Error).message}`);
        }
        const allEmpty = mData.perParent.every((pp) => pp.entries.length === 0);
        if (!allEmpty || parsed.hasDiffHeaders) {
          throw new OrchestratorError(
            "scan-failed",
            `scan-failed: merge commit ${commitSha.slice(0, 8)} missing (from ...) sections despite non-empty diff`,
          );
        }
        mergeFilter.set(commitSha, {
          parentSections: mData.parents.map(() => ({ empty: true })),
        });
        continue;
      }

      if (sections.some((s) => s.fromSha === undefined)) {
        throw new OrchestratorError(
          "scan-failed",
          `scan-failed: mixed (from ...) and bare sections in merge ${commitSha.slice(0, 8)}`,
        );
      }
      const parentSections: MergeParentSectionInfo[] = [];
      const parsedPresent: PatchParseResult[] = [];
      let pIdx = 0;
      for (const sec of sections) {
        let foundIdx = -1;
        for (let j = pIdx; j < mData.parents.length; j += 1) {
          if (mData.parents[j] === sec.fromSha) {
            foundIdx = j;
            break;
          }
        }
        if (foundIdx < 0) {
          throw new OrchestratorError(
            "scan-failed",
            `scan-failed: unexpected or out-of-order parent ${sec.fromSha?.slice(0, 8)} in merge ${commitSha.slice(0, 8)}`,
          );
        }
        for (let skipped = pIdx; skipped < foundIdx; skipped += 1) {
          if (mData.perParent[skipped]!.entries.length > 0) {
            throw new OrchestratorError(
              "scan-failed",
              `scan-failed: skipped non-empty merge section (${commitSha.slice(0, 8)}, ${mData.parents[skipped]!.slice(0, 8)})`,
            );
          }
          parentSections.push({ empty: true });
        }
        let parsed: PatchParseResult;
        try {
          parsed = parsePatchWithCompleteness(sec.diffText);
        } catch (e) {
          throw new OrchestratorError("scan-failed", `scan-failed: log parse: ${(e as Error).message}`);
        }
        for (const e of mData.resolutionEntries) {
          const parentEntry = mData.perParent[foundIdx]!.entries.find((pe) => pe.path === e.path);
          if (
            parentEntry &&
            (parentEntry.status === "T" || parentEntry.newOid !== parentEntry.oldOid) &&
            parentEntry.newMode !== "160000"
          ) {
            const bytes = await readBlob(parentEntry.newOid);
            if (bytes.length > 0 && isGitTextBlob(bytes) && !parsed.filesWithValidHunk.has(e.path)) {
              if (!hiddenSet.has(e.path)) {
                hiddenSet.add(e.path);
                extraFindings.push({
                  category: 1,
                  file: e.path,
                  line: null,
                  rule: "patch-hides-content",
                  problem: t("scan.patchHides"),
                  severity: "block",
                });
              }
            }
          }
        }
        parentSections.push({
          empty: false,
          addedLineNumbersByFile: parsed.addedLineNumbersByFile,
          deletedAtLinesByFile: parsed.deletedAtLinesByFile,
        });
        parsedPresent.push(parsed);
        pIdx = foundIdx + 1;
      }
      for (let skipped = pIdx; skipped < mData.parents.length; skipped += 1) {
        if (mData.perParent[skipped]!.entries.length > 0) {
          throw new OrchestratorError(
            "scan-failed",
            `scan-failed: skipped non-empty merge section (${commitSha.slice(0, 8)}, ${mData.parents[skipped]!.slice(0, 8)})`,
          );
        }
        parentSections.push({ empty: true });
      }
      mergeFilter.set(commitSha, { parentSections });

      // §37.12 п.4: R(M, p) — lines of p ∈ E(M) added against EVERY parent
      if (mData.resolutionEntries.length > 0 && parsedPresent.length === mData.parents.length) {
        const resPaths = new Set(mData.resolutionEntries.map((e) => e.path));
        for (const lineItem of parsedPresent[0]!.addedLines) {
          if (!resPaths.has(lineItem.file)) continue;
          if (
            parsedPresent.every(
              (pp) => pp.addedLineNumbersByFile.get(lineItem.file)?.has(lineItem.line) ?? false,
            )
          ) {
            patches.push(lineItem);
          }
        }
      }
    }
  }

  let commitsMeta: readonly CommitMeta[];
  if (input.commits === undefined) {
    commitsMeta = await readCommitMetaByShas(cmd, input.repoPath, revListOrder, {
      env: scanEnv,
      cfgArgs,
      allowEncodingHeader: true,
    });
  } else {
    const providedShas = new Set<string>();
    for (const c of input.commits) {
      if (!FULL_SHA_RE.test(c.sha) || providedShas.has(c.sha)) {
        throw new OrchestratorError(
          "scan-failed",
          `scan-failed: invalid or duplicate commit metadata SHA ${c.sha}`,
        );
      }
      providedShas.add(c.sha);
    }
    if (
      providedShas.size !== revListOrder.length ||
      revListOrder.some((sha) => !providedShas.has(sha))
    ) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: commit metadata mismatch (got ${input.commits.length}, expected ${revListOrder.length})`,
      );
    }
    commitsMeta = input.commits;
  }

  const scanFindings = await machineScan(cmd, {
    repoPath: input.repoPath,
    baseSha: input.baseSha,
    headSha: input.headSha,
    commits: commitsMeta,
    added: parsedRange.addedLines,
    patches,
    leaks: input.leaks,
    identity: input.identity,
    hostname: input.hostname,
    threadIds: input.threadIds,
    allowedTrailers: input.allowedTrailers,
    allowedEmails: input.allowedEmails,
    t,
    rangeCommits,
    mergeFilter,
  });

  // Deduplicate extraFindings + scanFindings
  const all = [...extraFindings, ...scanFindings];
  const deduped: ScanFinding[] = [];
  const seenKey = new Set<string>();
  for (const f of all) {
    const k = `${f.category}\0${f.file ?? ""}\0${f.line ?? ""}\0${f.rule}\0${f.problem}`;
    if (seenKey.has(k)) continue;
    seenKey.add(k);
    deduped.push(f);
  }
  return {
    diff,
    added: parsedRange.addedLines,
    patches,
    findings: deduped,
  };
}

/** The §2 refusal text: «файл:строка → категория». */
/** Compat export — the `ru` category names; language-aware callers use
 * `categoryNames(t)`. */
export const CATEGORY_NAMES: Record<LeakCategory, string> = {
  1: RU["scan.cat1"]!,
  2: RU["scan.cat2"]!,
  3: RU["scan.cat3"]!,
  4: RU["scan.cat4"]!,
};

export function categoryNames(t: T): Record<LeakCategory, string> {
  return {
    1: t("scan.cat1"),
    2: t("scan.cat2"),
    3: t("scan.cat3"),
    4: t("scan.cat4"),
  };
}

export function formatFinding(f: ScanFinding, t: T = T_RU): string {
  const where = f.file
    ? f.line === 0
      ? `${f.file} (${t("scan.filenameWord")})`
      : `${f.file}${f.line != null ? `:${f.line}` : ""}`
    : t("scan.commitsWord");
  return `${where} → ${categoryNames(t)[f.category]} (${f.rule}): ${f.problem}`;
}

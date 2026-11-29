/**
 * Auto-onboarding & coordinator bypass guards (ADR-0048, PLUG-452):
 * 1. Auto-install `~/.bb/git-hooks` on plugin boot when missing so `pre-commit`
 *    (`coordinatorNoCode`) and `pre-push` (`noToken`) are active on every host.
 * 2. Auto-link `bb tasks` tracker project when a coordinator (`role = orchestrator`)
 *    runs in a git BB project without a linked tracker project.
 * 3. Detect direct coordinator bypass commands (`gh pr merge`, `gh api .../pulls/.../merge`,
 *    `git push --no-verify`, `-c core.hooksPath=`) so the runtime stops bypass attempts.
 */
import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";

export interface OnboardingCli {
  run(
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface OnboardingLog {
  info?(msg: string): void;
  warn?(msg: string): void;
}

/** Derive a 3–6 char uppercase `[A-Z][A-Z0-9]*` task prefix free of collisions. */
export function deriveTaskPrefix(
  projectName: string,
  taken: ReadonlySet<string>,
): string {
  const words = projectName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

  let base = "";
  if (words.length >= 2) {
    base = words
      .map((w) => w[0]!)
      .join("")
      .slice(0, 5);
    if (base.length < 3) {
      base = (words[0]!.slice(0, 2) + words[1]!.slice(0, 2)).slice(0, 4);
    }
  } else if (words.length === 1) {
    const w = words[0]!;
    const consonants = w[0]! + w.slice(1).replace(/[AEIOU]/g, "");
    base = (consonants.length >= 3 ? consonants : w).slice(0, 4);
  }
  if (!/^[A-Z]/.test(base)) base = "PRJ";
  if (base.length < 2) base = (base + "PRJ").slice(0, 3);

  if (!taken.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base.slice(0, 6)}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `PRJ${Date.now() % 10000}`;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Auto-install git hooks on startup if `pre-push` or `pre-commit` is missing. */
export async function ensureHooksInstalledOnBoot(deps: {
  hooksDir: string;
  install: () => Promise<unknown>;
  log?: OnboardingLog;
}): Promise<boolean> {
  const [hasPrePush, hasPreCommit] = await Promise.all([
    isExecutableFile(join(deps.hooksDir, "pre-push")),
    isExecutableFile(join(deps.hooksDir, "pre-commit")),
  ]);
  if (hasPrePush && hasPreCommit) return false;
  try {
    await deps.install();
    deps.log?.info?.(
      `orchestrator: auto-installed git hooks into ${deps.hooksDir}`,
    );
    return true;
  } catch (e) {
    deps.log?.warn?.(
      `orchestrator: auto-install git hooks failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

const verifiedLinkedProjects = new Set<string>();
const permanentFailedProjects = new Map<string, string>();
const inFlightOnboarding = new Map<
  string,
  Promise<{ ok: boolean; prefix?: string; created?: boolean; reason?: string }>
>();

/** Reset in-memory onboarding cache (for unit tests). */
export function resetOnboardingCacheForTests(): void {
  verifiedLinkedProjects.clear();
  permanentFailedProjects.clear();
  inFlightOnboarding.clear();
}

/**
 * Ensure a standard git-backed BB project has a linked `bb tasks` tracker project
 * so an `orchestrator` thread never falls back to ad-hoc manual commits/helpers.
 */
export async function ensureTrackerProjectLinked(
  projectId: string,
  deps: {
    bbCli: OnboardingCli;
    onLinked?: () => void;
    log?: OnboardingLog;
    localHostId?: () => Promise<string | null> | string | null;
  },
): Promise<{ ok: boolean; prefix?: string; created?: boolean; reason?: string }> {
  if (!projectId) {
    return { ok: false, reason: "personal-or-empty" };
  }
  if (verifiedLinkedProjects.has(projectId)) {
    return { ok: true, created: false };
  }
  if (permanentFailedProjects.has(projectId)) {
    return { ok: false, reason: permanentFailedProjects.get(projectId)! };
  }
  const existing = inFlightOnboarding.get(projectId);
  if (existing) return existing;

  const work = (async () => {
    try {
      const listRes = await deps.bbCli.run(
        ["tasks", "project", "list", "--json"],
        { timeoutMs: 15_000 },
      );
      if (listRes.exitCode !== 0) {
        deps.log?.warn?.(
          `orchestrator: tracker project list failed: code ${listRes.exitCode}: ${listRes.stderr.trim()}`,
        );
        return { ok: false, reason: `tasks-list-failed:${listRes.exitCode}` };
      }
      const parsed = JSON.parse(listRes.stdout) as
        | Array<{ prefix?: string; linkedBbProjectId?: string | null }>
        | { projects?: Array<{ prefix?: string; linkedBbProjectId?: string | null }> };
      const trackerProjects = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.projects)
          ? parsed.projects
          : [];
      const linked = trackerProjects.find(
        (p) => p.linkedBbProjectId === projectId,
      );
      if (linked) {
        verifiedLinkedProjects.add(projectId);
        return { ok: true, prefix: linked.prefix, created: false };
      }

      const projRes = await deps.bbCli.run(["project", "list", "--json"], {
        timeoutMs: 15_000,
      });
      if (projRes.exitCode !== 0) {
        deps.log?.warn?.(
          `orchestrator: bb project list failed: code ${projRes.exitCode}: ${projRes.stderr.trim()}`,
        );
        return { ok: false, reason: `project-list-failed:${projRes.exitCode}` };
      }
      const bbProjects = JSON.parse(projRes.stdout) as Array<{
        id?: string;
        name?: string;
        kind?: string;
        sources?: Array<{ type?: string; path?: string; hostId?: string }>;
      }>;
      const bbProj = Array.isArray(bbProjects)
        ? bbProjects.find((p) => p.id === projectId)
        : undefined;
      if (!bbProj || bbProj.kind === "personal") {
        permanentFailedProjects.set(projectId, "project-not-standard");
        return { ok: false, reason: "project-not-standard" };
      }
      const localHost = deps.localHostId
        ? typeof deps.localHostId === "function"
          ? String((await deps.localHostId()) ?? "")
          : String(deps.localHostId)
        : "";
      const hasLocalSource = (bbProj.sources ?? []).some(
        (s) =>
          s.type === "local_path" &&
          Boolean(s.path) &&
          (!s.hostId || (Boolean(localHost) && s.hostId === localHost)) &&
          existsSync(s.path!),
      );
      if (!hasLocalSource) {
        if (localHost) permanentFailedProjects.set(projectId, "no-local-source");
        return { ok: false, reason: "no-local-source" };
      }

      const taken = new Set(
        trackerProjects
          .map((p) => (p.prefix ?? "").toUpperCase())
          .filter(Boolean),
      );
      const name = bbProj.name?.trim() || projectId;
      const prefix = deriveTaskPrefix(name, taken);

      const createRes = await deps.bbCli.run(
        [
          "tasks",
          "project",
          "create",
          "--name",
          name,
          "--prefix",
          prefix,
          "--link-bb-project",
          projectId,
          "--json",
        ],
        { timeoutMs: 15_000 },
      );
      if (createRes.exitCode !== 0) {
        deps.log?.warn?.(
          `orchestrator: tracker project create failed: ${createRes.stderr.trim()}`,
        );
        return { ok: false, reason: `create-failed:${createRes.stderr.trim()}` };
      }
      verifiedLinkedProjects.add(projectId);
      deps.log?.info?.(
        `orchestrator: auto-linked tracker project ${prefix} (${name}) -> ${projectId}`,
      );
      deps.onLinked?.();
      return { ok: true, prefix, created: true };
    } catch (e) {
      deps.log?.warn?.(
        `orchestrator: tracker project auto-link exception: ${e instanceof Error ? e.message : String(e)}`,
      );
      return {
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
      };
    } finally {
      inFlightOnboarding.delete(projectId);
    }
  })();

  inFlightOnboarding.set(projectId, work);
  return work;
}

type HeredocSpec = { delimiter: string; stripTabs: boolean; quoted: boolean };
type ShellQuoteState = { char: "'" | '"'; ansi: boolean };

function scanHeredocOpeners(line: string): HeredocSpec[] {
  const found: HeredocSpec[] = [];
  let quote: ShellQuoteState | null = null;
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (quote) {
      if ((quote.char === '"' || quote.ansi) && c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote.char) quote = null;
      i++;
      continue;
    }
    if (c === "$" && (line[i + 1] === "'" || line[i + 1] === '"')) {
      quote = { char: line[i + 1] as "'" | '"', ansi: line[i + 1] === "'" };
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = { char: c, ansi: false };
      i++;
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c !== "<" || line[i + 1] !== "<") {
      i++;
      continue;
    }
    if (line[i + 2] === "<") {
      i += 3;
      continue;
    }

    let j = i + 2;
    let stripTabs = false;
    if (line[j] === "-") {
      stripTabs = true;
      j++;
    }
    while (line[j] === " " || line[j] === "\t") j++;

    let rawDelimiter = "";
    let delimiterQuoted = false;
    while (j < line.length) {
      const ch = line[j]!;
      if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
        break;
      }
      if (ch === "\\" && j + 1 < line.length) {
        delimiterQuoted = true;
        rawDelimiter += ch + line[j + 1]!;
        j += 2;
        continue;
      }
      if (
        ch === "'" ||
        ch === '"' ||
        (ch === "$" && (line[j + 1] === "'" || line[j + 1] === '"'))
      ) {
        const quoted = scanShellQuotedRaw(line, j);
        delimiterQuoted = true;
        rawDelimiter += line.slice(j, quoted.end);
        j = quoted.end;
        continue;
      }
      rawDelimiter += ch;
      j++;
    }
    const delimiter = unquote(rawDelimiter);
    if (delimiter) {
      found.push({ delimiter, stripTabs, quoted: delimiterQuoted });
      i = j;
      continue;
    }
    i++;
  }
  return found;
}

function endsWithUnquotedHeredocContinuation(line: string): boolean {
  let slashes = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) {
    slashes++;
  }
  return slashes % 2 === 1;
}

type LogicalShellLine = { text: string; endIdx: number };

function isShellOperatorChar(ch: string): boolean {
  return (
    ch === ";" ||
    ch === "|" ||
    ch === "&" ||
    ch === "(" ||
    ch === ")" ||
    ch === "<" ||
    ch === ">"
  );
}

function readLogicalShellLine(lines: string[], startIdx: number): LogicalShellLine {
  let text = "";
  let quote: ShellQuoteState | null = null;
  let wordCanStart = true;

  for (let lineIdx = startIdx; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    let i = 0;
    let trailingEscape = false;
    while (i < line.length) {
      const ch = line[i]!;
      if (quote?.char === "'") {
        if (quote.ansi && ch === "\\" && i + 1 < line.length) {
          text += ch + line[i + 1]!;
          i += 2;
          continue;
        }
        text += ch;
        if (ch === "'") quote = null;
        i++;
        continue;
      }
      if (quote?.char === '"') {
        if (ch === "\\") {
          if (i + 1 < line.length) {
            text += ch + line[i + 1]!;
            i += 2;
          } else {
            trailingEscape = true;
            i++;
          }
          continue;
        }
        text += ch;
        if (ch === '"') quote = null;
        i++;
        continue;
      }
      if (ch === "#" && wordCanStart) {
        break;
      }
      if (ch === "$" && (line[i + 1] === "'" || line[i + 1] === '"')) {
        quote = { char: line[i + 1] as "'" | '"', ansi: line[i + 1] === "'" };
        text += ch + line[i + 1]!;
        wordCanStart = false;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = { char: ch, ansi: false };
        text += ch;
        wordCanStart = false;
        i++;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 < line.length) {
          text += ch + line[i + 1]!;
          wordCanStart = false;
          i += 2;
        } else {
          trailingEscape = true;
          i++;
        }
        continue;
      }
      text += ch;
      wordCanStart = /\s/.test(ch) || isShellOperatorChar(ch);
      i++;
    }

    if (lineIdx + 1 >= lines.length) {
      if (trailingEscape) text += "\\";
      return { text, endIdx: lineIdx };
    }
    if (trailingEscape) {
      continue;
    }
    if (quote) {
      text += "\n";
      continue;
    }
    return { text, endIdx: lineIdx };
  }

  return { text, endIdx: lines.length - 1 };
}

/** Strip heredoc body contents from multi-line shell text. */
export function stripHeredocs(input: string): string {
  const lines = input.split("\n");
  const result: string[] = [];
  const pending: HeredocSpec[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (pending.length > 0) {
      const current = pending[0]!;
      let bodyLine = line;
      let bodyEndIdx = lineIdx;
      while (
        !current.quoted &&
        endsWithUnquotedHeredocContinuation(bodyLine) &&
        bodyEndIdx + 1 < lines.length
      ) {
        bodyEndIdx++;
        bodyLine = bodyLine.slice(0, -1) + lines[bodyEndIdx]!;
      }
      const delimiterLine = current.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine;
      if (delimiterLine === current.delimiter) pending.shift();
      lineIdx = bodyEndIdx;
      continue;
    }

    const logicalLine = readLogicalShellLine(lines, lineIdx);
    for (let pushIdx = lineIdx; pushIdx <= logicalLine.endIdx; pushIdx++) {
      result.push(lines[pushIdx]!);
    }
    pending.push(...scanHeredocOpeners(logicalLine.text));
    lineIdx = logicalLine.endIdx;
  }
  return result.join("\n");
}

/** Remove shell comments and line continuations outside single quotes. */
function collapseShellContinuations(input: string): string {
  let out = "";
  let quote: ShellQuoteState | null = null;
  let wordCanStart = true;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (quote?.char === "'") {
      if (quote.ansi && ch === "\\" && next !== undefined) {
        out += ch + next;
        i += 2;
        continue;
      }
      out += ch;
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote?.char === '"') {
      if (ch === "\\" && next === "\n") {
        i += 2;
        continue;
      }
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (ch === "#" && wordCanStart) {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "$" && (next === "'" || next === '"')) {
      quote = { char: next, ansi: next === "'" };
      out += ch + next;
      wordCanStart = false;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = { char: ch, ansi: false };
      out += ch;
      wordCanStart = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      if (next === "\n") {
        i += 2;
        continue;
      }
      out += ch;
      if (next !== undefined) {
        out += next;
        i += 2;
      } else {
        i++;
      }
      wordCanStart = false;
      continue;
    }
    out += ch;
    wordCanStart = /\s/.test(ch) || isShellOperatorChar(ch);
    i++;
  }
  return out;
}

const SHELL_REDIRECTION_OPERATORS = [
  "&>>",
  "<<<",
  "<<",
  "<&",
  "<>",
  ">>",
  ">&",
  ">|",
  "&>",
  "<",
  ">",
] as const;

function shellRedirectionOperatorAt(s: string, pos: number): string | null {
  for (const op of SHELL_REDIRECTION_OPERATORS) {
    if (s.startsWith(op, pos)) return op;
  }
  return null;
}

/** Tokenize shell input into words, quotes, redirections, and command separators. */
export function tokenizeShell(s: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i]!;
    if (/\s/.test(c)) {
      if (c === "\n") tokens.push("\n");
      i++;
      continue;
    }
    if (c === "#") {
      while (i < n && s[i] !== "\n") i++;
      continue;
    }
    if (/\d/.test(c)) {
      let fdEnd = i;
      while (fdEnd < n && /\d/.test(s[fdEnd]!)) fdEnd++;
      const redir = shellRedirectionOperatorAt(s, fdEnd);
      if (fdEnd > i && redir) {
        tokens.push(s.slice(i, fdEnd) + redir);
        i = fdEnd + redir.length;
        continue;
      }
    }
    if (c === "{") {
      const fdName = /^\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(s.slice(i));
      const redir = fdName ? shellRedirectionOperatorAt(s, i + fdName[0].length) : null;
      if (fdName && redir) {
        tokens.push(fdName[0] + redir);
        i += fdName[0].length + redir.length;
        continue;
      }
    }
    const redir = shellRedirectionOperatorAt(s, i);
    if (redir) {
      tokens.push(redir);
      i += redir.length;
      continue;
    }
    if (s.slice(i, i + 2) === "&&" || s.slice(i, i + 2) === "||" || s.slice(i, i + 2) === "$(") {
      tokens.push(s.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      tokens.push(c);
      i++;
      continue;
    }
    const start = i;
    while (
      i < n &&
      !/\s/.test(s[i]!) &&
      s[i] !== ";" &&
      s[i] !== "|" &&
      s[i] !== "&" &&
      s[i] !== "(" &&
      s[i] !== ")" &&
      s[i] !== "<" &&
      s[i] !== ">"
    ) {
      if (s.slice(i, i + 2) === "$(") {
        break;
      }
      if (s[i] === "\\") {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if (
        s[i] === "'" ||
        s[i] === '"' ||
        (s[i] === "$" && (s[i + 1] === "'" || s[i + 1] === '"'))
      ) {
        const dollarPrefixed = s[i] === "$";
        if (dollarPrefixed) i++;
        const q = s[i]!;
        const ansi = dollarPrefixed && q === "'";
        i++;
        while (i < n) {
          if (s[i] === "\\" && (q === '"' || ansi)) {
            i += 2;
            continue;
          }
          if (s[i] === q) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      i++;
    }
    tokens.push(s.slice(start, i));
  }
  return tokens;
}

type ShellQuotedScan = {
  end: number;
  closed: boolean;
  quote: "'" | '"';
  dollarPrefixed: boolean;
  bodyStart: number;
  bodyEnd: number;
};

function scanShellQuotedRaw(s: string, start: number): ShellQuotedScan {
  let i = start;
  let dollarPrefixed = false;
  if (s[i] === "$" && (s[i + 1] === "'" || s[i + 1] === '"')) {
    dollarPrefixed = true;
    i++;
  }
  const quote = s[i] as "'" | '"';
  const bodyStart = i + 1;
  i++;
  while (i < s.length) {
    if (s[i] === quote) {
      return {
        end: i + 1,
        closed: true,
        quote,
        dollarPrefixed,
        bodyStart,
        bodyEnd: i,
      };
    }
    if (s[i] === "\\" && (quote === '"' || dollarPrefixed)) {
      i += i + 1 < s.length ? 2 : 1;
      continue;
    }
    i++;
  }
  return {
    end: s.length,
    closed: false,
    quote,
    dollarPrefixed,
    bodyStart,
    bodyEnd: s.length,
  };
}

function decodeDoubleQuotedBody(body: string): string {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === "\\" && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === '"' || next === "\\" || next === "$" || next === "`") {
        out += next;
      } else {
        out += ch + next;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function decodeAnsiCBody(body: string): string {
  let out = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch !== "\\") {
      out += ch;
      i++;
      continue;
    }
    if (i + 1 >= body.length) {
      out += ch;
      i++;
      continue;
    }
    const esc = body[i + 1]!;
    const simple: Record<string, string> = {
      a: "\x07",
      b: "\b",
      e: "\x1b",
      E: "\x1b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "\\": "\\",
      "'": "'",
      '"': '"',
      "?": "?",
    };
    if (simple[esc] !== undefined) {
      out += simple[esc]!;
      i += 2;
      continue;
    }
    if (esc === "x" || esc === "u" || esc === "U") {
      const maxDigits = esc === "x" ? 2 : esc === "u" ? 4 : 8;
      let end = i + 2;
      while (end < body.length && end < i + 2 + maxDigits && /[0-9A-Fa-f]/.test(body[end]!)) {
        end++;
      }
      if (end === i + 2) {
        out += ch + esc;
        i += 2;
        continue;
      }
      const code = parseInt(body.slice(i + 2, end), 16);
      out += code <= 0x10ffff ? String.fromCodePoint(code) : ch + esc + body.slice(i + 2, end);
      i = end;
      continue;
    }
    if (/[0-7]/.test(esc)) {
      let end = i + 2;
      while (end < body.length && end < i + 4 && /[0-7]/.test(body[end]!)) {
        end++;
      }
      out += String.fromCodePoint(parseInt(body.slice(i + 1, end), 8));
      i = end;
      continue;
    }
    if (esc === "c" && i + 2 < body.length) {
      out += String.fromCodePoint(body[i + 2]!.toUpperCase().charCodeAt(0) & 0x1f);
      i += 3;
      continue;
    }
    out += ch + esc;
    i += 2;
  }
  return out;
}

function unquote(tok: string): string {
  let out = "";
  let i = 0;
  while (i < tok.length) {
    const ch = tok[i]!;
    if (ch === "\\") {
      if (i + 1 < tok.length) {
        out += tok[i + 1]!;
        i += 2;
      } else {
        out += ch;
        i++;
      }
      continue;
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "$" && (tok[i + 1] === "'" || tok[i + 1] === '"'))
    ) {
      const quoted = scanShellQuotedRaw(tok, i);
      if (!quoted.closed) return tok;
      const body = tok.slice(quoted.bodyStart, quoted.bodyEnd);
      if (quoted.quote === "'") {
        out += quoted.dollarPrefixed ? decodeAnsiCBody(body) : body;
      } else {
        out += decodeDoubleQuotedBody(body);
      }
      i = quoted.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}


type DollarParenScan = { end: number; content: string; arithmetic: boolean };

/** Scan a `$()` command substitution, honoring nested quotes and parentheses. */
function scanDollarParenSubstitution(s: string, start: number): DollarParenScan {
  const contentStart = start + 2;
  const arithmetic = s[contentStart] === "(";
  let depth = 1;
  let quote: ShellQuoteState | null = null;
  let wordCanStart = true;
  const caseDepths: number[] = [];
  let i = contentStart;

  while (i < s.length) {
    const ch = s[i]!;
    const next = s[i + 1];
    if (quote?.char === "'") {
      if (quote.ansi && ch === "\\" && next !== undefined) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote?.char === '"') {
      if (
        ch === "\\" &&
        (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n")
      ) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (ch === "#" && wordCanStart) {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    const wordAfterCase = s[i + 4];
    const caseBoundary = wordAfterCase === undefined || !/[A-Za-z0-9_]/.test(wordAfterCase);
    if (wordCanStart && caseBoundary && s.startsWith("case", i)) {
      caseDepths.push(depth);
      wordCanStart = false;
      i += 4;
      continue;
    }
    if (wordCanStart && caseBoundary && s.startsWith("esac", i)) {
      caseDepths.pop();
      wordCanStart = false;
      i += 4;
      continue;
    }
    if (ch === "$" && (next === "'" || next === '"')) {
      quote = { char: next, ansi: next === "'" };
      wordCanStart = false;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = { char: ch, ansi: false };
      wordCanStart = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += i + 1 < s.length ? 2 : 1;
      wordCanStart = false;
      continue;
    }
    if (ch === "$" && next === "(") {
      depth++;
      wordCanStart = false;
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth++;
      wordCanStart = true;
      i++;
      continue;
    }
    if (ch === ")") {
      if (caseDepths[caseDepths.length - 1] === depth) {
        i++;
        wordCanStart = true;
        continue;
      }
      depth--;
      i++;
      if (depth === 0) {
        return {
          end: i,
          content: s.slice(contentStart, i - 1),
          arithmetic,
        };
      }
      wordCanStart = true;
      continue;
    }
    wordCanStart = /\s/.test(ch) || isShellOperatorChar(ch);
    i++;
  }

  return { end: s.length, content: s.slice(contentStart), arithmetic };
}

/** Scan legacy backtick substitution and decode the outer backtick quoting layer. */
function scanBacktickSubstitution(
  s: string,
  start: number,
): { end: number; content: string } {
  let content = "";
  let i = start + 1;
  while (i < s.length) {
    const ch = s[i]!;
    const next = s[i + 1];
    if (ch === "`") {
      return { end: i + 1, content };
    }
    if (ch === "\\" && next !== undefined) {
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "`" || next === "$" || next === "\\") {
        content += next;
        i += 2;
        continue;
      }
      content += ch + next;
      i += 2;
      continue;
    }
    content += ch;
    i++;
  }
  return { end: s.length, content };
}

/**
 * Collect command sources executed inside `$()` and legacy backticks.
 * Single quotes suppress substitution; double quotes do not.
 */
function collectExecutableSubstitutions(input: string): string[] {
  const substitutions: string[] = [];
  let quote: ShellQuoteState | null = null;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (quote?.char === "'") {
      if (quote.ansi && ch === "\\" && next !== undefined) {
        i += 2;
        continue;
      }
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote?.char === '"') {
      if (
        ch === "\\" &&
        (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n")
      ) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "$" && next === "(") {
        const scanned = scanDollarParenSubstitution(input, i);
        if (scanned.arithmetic) {
          substitutions.push(...collectExecutableSubstitutions(scanned.content));
        } else {
          substitutions.push(scanned.content);
        }
        i = scanned.end;
        continue;
      }
      if (ch === "`") {
        const scanned = scanBacktickSubstitution(input, i);
        substitutions.push(scanned.content);
        i = scanned.end;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "\\") {
      i += next !== undefined ? 2 : 1;
      continue;
    }
    if (ch === "$" && (next === "'" || next === '"')) {
      quote = { char: next, ansi: next === "'" };
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = { char: ch, ansi: false };
      i++;
      continue;
    }
    if (ch === "$" && next === "(") {
      const scanned = scanDollarParenSubstitution(input, i);
      if (scanned.arithmetic) {
        substitutions.push(...collectExecutableSubstitutions(scanned.content));
      } else {
        substitutions.push(scanned.content);
      }
      i = scanned.end;
      continue;
    }
    if (ch === "`") {
      const scanned = scanBacktickSubstitution(input, i);
      substitutions.push(scanned.content);
      i = scanned.end;
      continue;
    }
    i++;
  }
  return substitutions;
}


/** Collect substitution sources in unquoted heredoc bodies, where expansions execute. */
function collectExecutableSubstitutionsInHeredoc(input: string): string[] {
  const substitutions: string[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (ch === "\\") {
      if (next === "$" || next === "`" || next === "\\" || next === "\n") {
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (ch === "$" && next === "(") {
      const scanned = scanDollarParenSubstitution(input, i);
      if (scanned.arithmetic) {
        substitutions.push(...collectExecutableSubstitutions(scanned.content));
      } else {
        substitutions.push(scanned.content);
      }
      i = scanned.end;
      continue;
    }
    if (ch === "`") {
      const scanned = scanBacktickSubstitution(input, i);
      substitutions.push(scanned.content);
      i = scanned.end;
      continue;
    }
    i++;
  }
  return substitutions;
}

/**
 * Collect bodies of heredocs whose delimiters are unquoted. Shell does not run
 * those lines as commands, but it does perform command substitution inside them.
 */
function collectUnquotedHeredocBodies(input: string): string[] {
  const lines = input.split("\n");
  const pending: Array<HeredocSpec & { body: string[] }> = [];
  const bodies: string[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (pending.length > 0) {
      const current = pending[0]!;
      let bodyLine = line;
      let bodyEndIdx = lineIdx;
      while (
        !current.quoted &&
        endsWithUnquotedHeredocContinuation(bodyLine) &&
        bodyEndIdx + 1 < lines.length
      ) {
        bodyEndIdx++;
        bodyLine = bodyLine.slice(0, -1) + lines[bodyEndIdx]!;
      }
      const delimiterLine = current.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine;
      if (delimiterLine === current.delimiter) {
        if (!current.quoted) bodies.push(current.body.join("\n"));
        pending.shift();
      } else {
        for (let bodyLineIdx = lineIdx; bodyLineIdx <= bodyEndIdx; bodyLineIdx++) {
          current.body.push(lines[bodyLineIdx]!);
        }
      }
      lineIdx = bodyEndIdx;
      continue;
    }

    const logicalLine = readLogicalShellLine(lines, lineIdx);
    for (const opener of scanHeredocOpeners(logicalLine.text)) {
      pending.push({ ...opener, body: [] });
    }
    lineIdx = logicalLine.endIdx;
  }

  // An unterminated heredoc is a syntax error in strict POSIX mode, but bash may
  // still expand the partial body in some input paths; scanning it is conservative.
  for (const item of pending) {
    if (!item.quoted) bodies.push(item.body.join("\n"));
  }
  return bodies;
}

/**
 * Split GNU env `-S`/`--split-string` text into argv words.
 * This is argv splitting, not shell parsing: quotes group words, `\\_` outside
 * quotes is a separator, `#` at the start of a word starts a comment, and `\\c`
 * outside quotes discards the rest. Returns null when env would reject input.
 */
function splitEnvString(input: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  let i = 0;

  const commit = () => {
    if (!started) return;
    words.push(current);
    current = "";
    started = false;
  };

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        i++;
        continue;
      }
      if (ch === "\\" && (next === "'" || next === "\\")) {
        current += next;
        i += 2;
        continue;
      }
      current += ch;
      started = true;
      i++;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "\\") {
        if (next === undefined) return null;
        const escaped: Record<string, string> = {
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
          v: "\v",
          "#": "#",
          $: "$",
          '"': '"',
          "'": "'",
          "\\": "\\",
          _: " ",
        };
        const decoded = escaped[next];
        if (decoded === undefined) return null;
        current += decoded;
        started = true;
        i += 2;
        continue;
      }
      if (ch === "$") {
        if (next !== "{") return null;
        const close = input.indexOf("}", i + 2);
        if (close < 0) return null;
        // Expansion happens inside the same argv word and is not re-split.
        // Its value is environment-dependent, so the static detector treats it as empty.
        started = true;
        i = close + 1;
        continue;
      }
      current += ch;
      started = true;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      commit();
      i++;
      continue;
    }
    if (ch === "#" && !started) {
      break;
    }
    if (ch === "'") {
      quote = "'";
      started = true;
      i++;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      started = true;
      i++;
      continue;
    }
    if (ch === "\\") {
      if (next === undefined) return null;
      if (next === "c") {
        break;
      }
      if (next === "_") {
        commit();
        i += 2;
        continue;
      }
      const escaped: Record<string, string> = {
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
        v: "\v",
        "#": "#",
        $: "$",
        '"': '"',
        "'": "'",
        "\\": "\\",
      };
      const decoded = escaped[next];
      if (decoded === undefined) return null;
      current += decoded;
      started = true;
      i += 2;
      continue;
    }
    if (ch === "$") {
      if (next !== "{") return null;
      const close = input.indexOf("}", i + 2);
      if (close < 0) return null;
      // See the double-quoted branch above: environment-dependent and not re-split.
      started = true;
      i = close + 1;
      continue;
    }
    current += ch;
    started = true;
    i++;
  }

  commit();
  return words;
}

const ENV_LONG_OPTIONS = [
  "ignore-environment",
  "null",
  "unset",
  "chdir",
  "split-string",
  "block-signal",
  "default-signal",
  "ignore-signal",
  "list-signal-handling",
  "debug",
  "help",
  "version",
] as const;

type EnvLongOption = (typeof ENV_LONG_OPTIONS)[number];

function resolveEnvLongOption(name: string): EnvLongOption | null {
  const exact = ENV_LONG_OPTIONS.find((option) => option === name);
  if (exact) return exact;
  const matches = ENV_LONG_OPTIONS.filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0]! : null;
}

function parseEnvLongToken(
  token: string,
): { valid: boolean; option?: EnvLongOption; value?: string; hasEquals: boolean } {
  if (!token.startsWith("--") || token === "--") return { valid: false, hasEquals: false };
  const body = token.slice(2);
  const eq = body.indexOf("=");
  const name = eq >= 0 ? body.slice(0, eq) : body;
  const option = resolveEnvLongOption(name);
  if (!option) return { valid: false, hasEquals: eq >= 0 };
  return {
    valid: true,
    option,
    value: eq >= 0 ? body.slice(eq + 1) : undefined,
    hasEquals: eq >= 0,
  };
}

function envSplitOptionValue(token: string): { found: boolean; value?: string } {
  if (token === "-S") return { found: true };
  if (token.startsWith("--")) {
    const parsed = parseEnvLongToken(token);
    if (!parsed.valid || parsed.option !== "split-string") return { found: false };
    return parsed.hasEquals ? { found: true, value: parsed.value ?? "" } : { found: true };
  }
  if (!token.startsWith("-")) return { found: false };
  for (let i = 1; i < token.length; i++) {
    const ch = token[i]!;
    if (ch === "v" || ch === "i" || ch === "0") continue;
    if (ch === "u" || ch === "C") return { found: false };
    if (ch === "S") {
      const value = token.slice(i + 1);
      return value ? { found: true, value } : { found: true };
    }
    return { found: false };
  }
  return { found: false };
}

/** Expand `-S` arguments in the option prefix of env argv. */
function expandEnvSplitArguments(args: readonly string[]): string[] {
  const input = [...args];
  const output: string[] = [];
  let optionsOpen = true;
  let idx = 0;

  while (idx < input.length) {
    const token = input[idx]!;
    if (!optionsOpen) {
      output.push(token);
      idx++;
      continue;
    }
    if (!token.startsWith("-")) {
      // GNU env does not permute options after the first operand. Even a
      // NAME=VALUE assignment closes the option prefix; later -S is argv data.
      optionsOpen = false;
      output.push(token);
      idx++;
      continue;
    }

    const split = envSplitOptionValue(token);
    if (!split.found) {
      output.push(token);
      idx++;
      if (token === "--") optionsOpen = false;
      let consumesNext = token === "-u" || token === "-C";
      if (token.startsWith("--")) {
        const parsed = parseEnvLongToken(token);
        consumesNext =
          parsed.valid &&
          (parsed.option === "unset" || parsed.option === "chdir") &&
          !parsed.hasEquals;
      }
      if (consumesNext && idx < input.length) {
        output.push(input[idx]!);
        idx++;
      }
      continue;
    }

    let value = split.value;
    let consumed = 1;
    if (value === undefined) {
      value = idx + 1 < input.length ? input[idx + 1]! : undefined;
      consumed = 2;
    }
    if (value === undefined) return [];
    const splitWords = splitEnvString(value);
    if (!splitWords) return [];
    input.splice(idx, consumed, ...splitWords);
  }
  return output;
}

function skipNiceArguments(words: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < words.length) {
    const word = words[idx]!;
    if (word === "--") return idx + 1;
    if (word === "-n" || word === "--adjustment") {
      idx += 2;
      continue;
    }
    if (
      word.startsWith("--adjustment=") ||
      (word.startsWith("-n") && word.length > 2) ||
      /^-\d+$/.test(word) ||
      word.startsWith("-")
    ) {
      idx++;
      continue;
    }
    break;
  }
  return idx;
}

function skipTimeArguments(words: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < words.length) {
    const word = words[idx]!;
    if (word === "--") return idx + 1;
    if (word === "-o" || word === "--output" || word === "-f" || word === "--format") {
      idx += 2;
      continue;
    }
    if (word.startsWith("--output=") || word.startsWith("--format=")) {
      idx++;
      continue;
    }
    if (word.startsWith("-")) {
      idx++;
      continue;
    }
    break;
  }
  return idx;
}

function skipExecArguments(words: readonly string[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < words.length) {
    const word = words[idx]!;
    if (word === "--") return idx + 1;
    if (word === "-a") {
      idx += 2;
      continue;
    }
    if (word.startsWith("-a") || word === "-c" || word === "-l" || word.startsWith("-")) {
      idx++;
      continue;
    }
    break;
  }
  return idx;
}

const SHELL_CONTROL_PREFIX_WORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
]);

const SHELL_REDIRECTION_TOKEN_RE =
  /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<|<&|<>|<|>>|>&|>\||>|&>>|&>)$/;

function redirectionTokenLength(segment: readonly string[], idx: number): number {
  if (!SHELL_REDIRECTION_TOKEN_RE.test(segment[idx]!)) return 0;
  return idx + 1 < segment.length ? 2 : 1;
}

function shellCommandBasename(cmd: string): string {
  const slash = cmd.lastIndexOf("/");
  return slash >= 0 ? cmd.slice(slash + 1) : cmd;
}

/**
 * Detect shell commands executed by a coordinator (`role = orchestrator`) that
 * bypass `bb orchestrator release` (e.g. `gh pr merge`, `gh api .../pulls/N/merge`,
 * `git push --no-verify`, or `git -c core.hooksPath=...`).
 */

type BypassDetection = { bypassed: true; rule: string } | { bypassed: false };

const NO_BYPASS: BypassDetection = { bypassed: false };
const MAX_SHELL_ANALYSIS_DEPTH = 8;

function analyzeGitOrGhWords(
  cmd: string,
  commandWords: readonly string[],
): BypassDetection {
  const args: string[] = [];
  for (let argIdx = 0; argIdx < commandWords.length; argIdx++) {
    const arg = commandWords[argIdx]!;
    if (arg === "-m" || arg === "--message" || arg === "-b" || arg === "--body") {
      argIdx++; // skip flag and message value
      continue;
    }
    if (arg.startsWith("--message=") || arg.startsWith("--body=")) {
      continue;
    }
    if (arg.startsWith("-m") && arg.length > 2 && !arg.startsWith("-m=")) {
      continue;
    }
    if (/^-[a-zA-Z]*m$/.test(arg)) {
      argIdx++;
      args.push(arg);
      continue;
    }
    args.push(arg);
  }

  if (cmd === "gh") {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "pr" && i + 1 < args.length && args[i + 1] === "merge") {
        return { bypassed: true, rule: "gh-pr-merge" };
      }
    }
    if (args.includes("api")) {
      for (const a of args) {
        if (/(?:^|\/)pulls\/\d+\/merge\b/.test(a)) {
          return { bypassed: true, rule: "gh-api-pull-merge" };
        }
      }
    }
    return NO_BYPASS;
  }

  if (cmd !== "git") return NO_BYPASS;

  const configValueIsHooksOverride = (value: string | undefined) =>
    value !== undefined && /^core\.hooksPath\s*=/i.test(value);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" && configValueIsHooksOverride(args[i + 1])) {
      return { bypassed: true, rule: "git-hooks-override" };
    }
    if (/^-c\s*core\.hooksPath\s*=/i.test(args[i]!)) {
      return { bypassed: true, rule: "git-hooks-override" };
    }
    if (args[i] === "--config-env" && configValueIsHooksOverride(args[i + 1])) {
      return { bypassed: true, rule: "git-hooks-override" };
    }
    if (
      args[i]!.startsWith("--config-env=") &&
      configValueIsHooksOverride(args[i]!.slice("--config-env=".length))
    ) {
      return { bypassed: true, rule: "git-hooks-override" };
    }
  }

  let subcmd: string | null = null;
  let subcmdIdx = -1;
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (
      a === "-C" ||
      a === "-c" ||
      a === "--git-dir" ||
      a === "--work-tree" ||
      a === "--namespace" ||
      a === "--config-env"
    ) {
      i += 2;
      continue;
    }
    if (a.startsWith("-C") || a.startsWith("-c")) {
      i += 1;
      continue;
    }
    if (
      a.startsWith("--git-dir=") ||
      a.startsWith("--work-tree=") ||
      a.startsWith("--namespace=") ||
      a.startsWith("--config-env=") ||
      a.startsWith("--exec-path=")
    ) {
      i += 1;
      continue;
    }
    if (
      a === "--exec-path" ||
      a === "--html-path" ||
      a === "--man-path" ||
      a === "--info-path"
    ) {
      return NO_BYPASS;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    subcmd = a;
    subcmdIdx = i;
    break;
  }

  if (subcmd === "commit") {
    for (const a of args.slice(subcmdIdx + 1)) {
      if (a === "--no-verify") {
        return { bypassed: true, rule: "git-no-verify" };
      }
      if (a.startsWith("-") && !a.startsWith("--")) {
        let hasN = false;
        const flags = a.slice(1);
        for (let j = 0; j < flags.length; j++) {
          const ch = flags[j]!;
          if (ch === "n") {
            hasN = true;
            break;
          }
          if (
            ch === "u" ||
            ch === "m" ||
            ch === "F" ||
            ch === "c" ||
            ch === "C" ||
            ch === "t"
          ) {
            break;
          }
        }
        if (hasN) {
          return { bypassed: true, rule: "git-no-verify" };
        }
      }
    }
  } else if (subcmd === "push") {
    for (const a of args.slice(subcmdIdx + 1)) {
      if (a === "--no-verify") {
        return { bypassed: true, rule: "git-no-verify" };
      }
    }
  }
  return NO_BYPASS;
}

function envCommandStartIndex(words: readonly string[]): number {
  let idx = 0;
  let optionsOpen = true;
  while (idx < words.length) {
    const word = words[idx]!;
    if (optionsOpen && word === "--") {
      optionsOpen = false;
      idx++;
      continue;
    }
    // GNU env treats every operand containing '=' before COMMAND as an assignment,
    // even when it is not a valid shell variable name. The first such operand
    // closes getopt processing: a later -S/-i is the command or its argument.
    if (word.includes("=")) {
      optionsOpen = false;
      idx++;
      continue;
    }
    if (optionsOpen && word.startsWith("-")) {
      if (word === "-u" || word === "-C") {
        idx += 2;
        continue;
      }
      if (word.startsWith("--")) {
        const parsed = parseEnvLongToken(word);
        if (!parsed.valid) return words.length;
        if (parsed.option === "unset" || parsed.option === "chdir") {
          idx += parsed.hasEquals ? 1 : 2;
          continue;
        }
        if (parsed.option === "help" || parsed.option === "version") {
          return words.length;
        }
        idx++;
        continue;
      }
      idx++;
      continue;
    }
    break;
  }
  return idx;
}

function analyzeEnvWords(words: readonly string[], depth: number): BypassDetection {
  const expanded = expandEnvSplitArguments(words);
  const commandIdx = envCommandStartIndex(expanded);
  if (commandIdx >= expanded.length) return NO_BYPASS;
  return analyzeCommandWords(expanded.slice(commandIdx), depth + 1, false);
}

function analyzeCommandWords(
  words: readonly string[],
  depth: number,
  shellSyntax: boolean,
): BypassDetection {
  if (depth > MAX_SHELL_ANALYSIS_DEPTH) return NO_BYPASS;
  let idx = 0;

  while (idx < words.length) {
    const word = words[idx]!;
    if (shellSyntax && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      idx++;
      continue;
    }
    if (shellSyntax && (word === "!" || word === "{" || word === "}")) {
      idx++;
      continue;
    }
    if (shellSyntax && SHELL_CONTROL_PREFIX_WORDS.has(word)) {
      idx++;
      continue;
    }
    if (shellSyntax && word === "coproc") {
      idx++;
      continue;
    }
    if (shellSyntax && word === "function") {
      idx++;
      if (idx < words.length) idx++; // function name; its body follows
      continue;
    }

    const prefixCmd = shellCommandBasename(word);
    if (prefixCmd === "env") {
      return analyzeEnvWords(words.slice(idx + 1), depth + 1);
    }
    if (shellSyntax && prefixCmd === "command") {
      let next = idx + 1;
      let lookupOnly = false;
      while (next < words.length) {
        const option = words[next]!;
        if (option === "--") {
          next++;
          break;
        }
        if (option === "-v" || option === "-V") {
          lookupOnly = true;
          next++;
          continue;
        }
        if (option.startsWith("-")) {
          next++;
          continue;
        }
        break;
      }
      if (lookupOnly) return NO_BYPASS;
      idx = next;
      continue;
    }
    if (prefixCmd === "nice") {
      idx = skipNiceArguments(words, idx);
      continue;
    }
    if (prefixCmd === "nohup") {
      idx++;
      if (words[idx] === "--") idx++;
      continue;
    }
    if (prefixCmd === "time") {
      idx = skipTimeArguments(words, idx);
      continue;
    }
    if (shellSyntax && prefixCmd === "exec") {
      idx = skipExecArguments(words, idx);
      continue;
    }
    if (shellSyntax && prefixCmd === "builtin") {
      const target = idx + 1 < words.length ? shellCommandBasename(words[idx + 1]!) : "";
      if (target !== "eval" && target !== "command" && target !== "exec" && target !== "builtin") {
        return NO_BYPASS;
      }
      idx++;
      continue;
    }
    break;
  }

  if (idx >= words.length) return NO_BYPASS;
  const cmd = shellCommandBasename(words[idx]!);
  const args = words.slice(idx + 1);

  if (shellSyntax && cmd === "eval") {
    if (args.length === 0) return NO_BYPASS;
    return analyzeShellSource(args.join(" "), depth + 1);
  }

  return analyzeGitOrGhWords(cmd, args);
}

function analyzeShellSegment(seg: readonly string[], depth: number): BypassDetection {
  const words: string[] = [];
  let idx = 0;
  while (idx < seg.length) {
    const redirLen = redirectionTokenLength(seg, idx);
    if (redirLen > 0) {
      idx += redirLen;
      continue;
    }
    words.push(unquote(seg[idx]!));
    idx++;
  }
  return analyzeCommandWords(words, depth, true);
}

function analyzeShellSource(rawCommand: string, depth: number): BypassDetection {
  if (!rawCommand || depth > MAX_SHELL_ANALYSIS_DEPTH) return NO_BYPASS;

  for (const body of collectUnquotedHeredocBodies(rawCommand)) {
    for (const substitution of collectExecutableSubstitutionsInHeredoc(body)) {
      const heredocHit = analyzeShellSource(substitution, depth + 1);
      if (heredocHit.bypassed) return heredocHit;
    }
  }

  const stripped = stripHeredocs(rawCommand);
  const collapsed = collapseShellContinuations(stripped);

  for (const substitution of collectExecutableSubstitutions(collapsed)) {
    const substitutionHit = analyzeShellSource(substitution, depth + 1);
    if (substitutionHit.bypassed) return substitutionHit;
  }

  const tokens = tokenizeShell(collapsed);
  const segments: string[][] = [];
  let curr: string[] = [];
  for (const t of tokens) {
    if (
      t === ";" ||
      t === "&&" ||
      t === "||" ||
      t === "|" ||
      t === "&" ||
      t === "\n" ||
      t === "(" ||
      t === ")" ||
      t === "$("
    ) {
      if (curr.length > 0) {
        segments.push(curr);
        curr = [];
      }
    } else {
      curr.push(t);
    }
  }
  if (curr.length > 0) {
    segments.push(curr);
  }

  for (const seg of segments) {
    const hit = analyzeShellSegment(seg, depth);
    if (hit.bypassed) return hit;
  }
  return NO_BYPASS;
}

export function detectCoordinatorBypassCommand(
  rawCommand: string,
): { bypassed: true; rule: string } | { bypassed: false } {
  return analyzeShellSource(rawCommand, 0);
}

export interface CoordinatorBypassEvent {
  id?: string;
  createdAt?: number | string;
  data?: { item?: { type?: string; id?: string; command?: string } };
}

/** Filter and detect coordinator bypass events strictly newer than process startup. */
export function filterCoordinatorBypassEvents(
  events: readonly CoordinatorBypassEvent[],
  processStartTime: number,
  seen: Set<string>,
): Array<{ eventId: string; command: string; rule: string }> {
  const hits: Array<{ eventId: string; command: string; rule: string }> = [];
  for (const ev of events) {
    if (ev.createdAt !== undefined) {
      const evTime =
        typeof ev.createdAt === "number"
          ? ev.createdAt
          : new Date(ev.createdAt).getTime();
      if (evTime < processStartTime) continue;
    }
    const item = ev?.data?.item;
    if (item?.type !== "commandExecution" || typeof item.command !== "string") {
      continue;
    }
    const key = ev.id ?? item.id ?? item.command.slice(0, 80);
    if (seen.has(key)) continue;
    const hit = detectCoordinatorBypassCommand(item.command);
    if (!hit.bypassed) continue;
    seen.add(key);
    hits.push({ eventId: key, command: item.command, rule: hit.rule });
  }
  return hits;
}

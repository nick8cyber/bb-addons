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

function scanHeredocOpenerAt(
  s: string,
  start: number,
): { spec: HeredocSpec; end: number } | null {
  if (s[start] !== "<" || s[start + 1] !== "<" || s[start + 2] === "<") {
    return null;
  }

  let j = start + 2;
  let stripTabs = false;
  if (s[j] === "-") {
    stripTabs = true;
    j++;
  }
  while (s[j] === " " || s[j] === "\t") j++;

  let rawDelimiter = "";
  let delimiterQuoted = false;
  while (j < s.length) {
    const ch = s[j]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
      break;
    }
    if (ch === "\\" && j + 1 < s.length) {
      delimiterQuoted = true;
      rawDelimiter += ch + s[j + 1]!;
      j += 2;
      continue;
    }
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "$" && (s[j + 1] === "'" || s[j + 1] === '"'))
    ) {
      const quoted = scanShellQuotedRaw(s, j);
      delimiterQuoted = true;
      rawDelimiter += s.slice(j, quoted.end);
      j = quoted.end;
      continue;
    }
    rawDelimiter += ch;
    j++;
  }
  const delimiter = unquote(rawDelimiter);
  return delimiter
    ? { spec: { delimiter, stripTabs, quoted: delimiterQuoted }, end: j }
    : null;
}

type HeredocOpenerScan = { spec: HeredocSpec; start: number; end: number };

function scanHeredocOpenersDetailed(line: string): HeredocOpenerScan[] {
  const found: HeredocOpenerScan[] = [];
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
    const arithmeticEnd = arithmeticConstructEndAt(line, i);
    if (arithmeticEnd !== null) {
      i = arithmeticEnd;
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

    const opener = scanHeredocOpenerAt(line, i);
    if (opener) {
      found.push({ spec: opener.spec, start: i, end: opener.end });
      i = opener.end;
      continue;
    }
    i++;
  }
  return found;
}

function scanHeredocOpeners(line: string): HeredocSpec[] {
  return scanHeredocOpenersDetailed(line).map((opener) => opener.spec);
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

function scanArithmeticParenEnd(s: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === "\\") {
      i += i + 1 < s.length ? 2 : 1;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < s.length && s[i] !== "'") i++;
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === "\\") {
          i += i + 1 < s.length ? 2 : 1;
          continue;
        }
        if (s[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return s.length;
}

function scanArithmeticBracketEnd(s: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === "\\") {
      i += i + 1 < s.length ? 2 : 1;
      continue;
    }
    if (ch === "[") depth++;
    if (ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return s.length;
}

function arithmeticConstructEndAt(s: string, pos: number): number | null {
  if (s.startsWith("$((", pos)) return scanArithmeticParenEnd(s, pos + 1);
  if (s.startsWith("$[", pos)) return scanArithmeticBracketEnd(s, pos + 1);
  if (s.startsWith("((", pos)) return scanArithmeticParenEnd(s, pos);
  return null;
}

function readLogicalShellLine(lines: string[], startIdx: number): LogicalShellLine {
  let text = "";
  let quote: ShellQuoteState | null = null;
  let wordCanStart = true;
  const remainingInput = lines.slice(startIdx).join("\n");
  const lineOffsets: number[] = [];
  {
    let offset = 0;
    for (let lineIdx = startIdx; lineIdx < lines.length; lineIdx++) {
      lineOffsets.push(offset);
      offset += lines[lineIdx]!.length + 1;
    }
  }
  const locateRemainingPosition = (position: number): { lineIdx: number; col: number } => {
    let lineIdx = startIdx;
    while (
      lineIdx + 1 < lines.length &&
      position >= lineOffsets[lineIdx + 1 - startIdx]!
    ) {
      lineIdx++;
    }
    return { lineIdx, col: position - lineOffsets[lineIdx - startIdx]! };
  };

  for (let lineIdx = startIdx; lineIdx < lines.length; lineIdx++) {
    let line = lines[lineIdx]!;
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
      if (
        line.startsWith("$((", i) ||
        line.startsWith("$[", i) ||
        (wordCanStart && line.startsWith("((", i))
      ) {
        const position = lineOffsets[lineIdx - startIdx]! + i;
        const arithmeticEnd = arithmeticConstructEndAt(remainingInput, position);
        if (arithmeticEnd !== null && arithmeticEnd > position + 1) {
          text += remainingInput.slice(position, arithmeticEnd);
          const endPosition = locateRemainingPosition(arithmeticEnd);
          lineIdx = endPosition.lineIdx;
          line = lines[lineIdx]!;
          i = endPosition.col;
          wordCanStart = false;
          continue;
        }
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

function stripHeredocsForAnalysis(
  input: string,
  registry: ShellExpansionRegistry,
): string {
  const lines = input.split("\n");
  const result: string[] = [];
  const pending: Array<HeredocSpec & { body: string[]; expansionIndex: number }> = [];

  const finalizeHeredoc = (
    item: HeredocSpec & { body: string[]; expansionIndex: number },
  ): void => {
    if (item.quoted) return;
    registry.heredocs[item.expansionIndex]!.sources =
      collectExecutableSubstitutionsInHeredoc(item.body.join("\n"));
  };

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
        finalizeHeredoc(current);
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
    let text = logicalLine.text;
    const openers = scanHeredocOpenersDetailed(text);
    const created: Array<{ spec: HeredocSpec; end: number; expansionIndex: number }> = [];
    for (const opener of openers) {
      const expansionIndex = registry.heredocs.length;
      registry.heredocs.push({ sources: [] });
      created.push({ spec: opener.spec, end: opener.end, expansionIndex });
    }
    for (const opener of [...created].sort((a, b) => b.end - a.end)) {
      text =
        text.slice(0, opener.end) +
        shellHeredocMarker(opener.expansionIndex) +
        text.slice(opener.end);
    }
    result.push(text);
    for (const opener of created) {
      pending.push({ ...opener.spec, body: [], expansionIndex: opener.expansionIndex });
    }
    lineIdx = logicalLine.endIdx;
  }

  for (const item of pending) finalizeHeredoc(item);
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

function shellReservedWordAt(s: string, pos: number): string | null {
  const rest = s.slice(pos);
  const match = /^[A-Za-z]+/.exec(rest);
  if (!match) return null;
  const word = match[0]!;
  const after = s[pos + word.length];
  if (after !== undefined && /[A-Za-z0-9_]/.test(after)) return null;
  switch (word) {
    case "if":
    case "then":
    case "elif":
    case "else":
    case "fi":
    case "for":
    case "select":
    case "while":
    case "until":
    case "do":
    case "done":
    case "case":
    case "esac":
    case "in":
    case "time":
    case "coproc":
      return word;
    default:
      return null;
  }
}

/** Scan a `$()` command substitution, honoring nested quotes, parentheses, and heredocs. */
function scanDollarParenSubstitution(s: string, start: number): DollarParenScan {
  const contentStart = start + 2;
  const arithmetic = s[contentStart] === "(";
  let depth = 1;
  let quote: ShellQuoteState | null = null;
  let wordCanStart = true;
  let commandPosition = true;
  const caseDepths: number[] = [];
  const pendingHeredocs: HeredocSpec[] = [];
  let activeHeredoc: HeredocSpec | null = null;
  let i = contentStart;

  while (i < s.length) {
    if (activeHeredoc) {
      // Heredoc bodies are not shell command syntax: parentheses and quotes there
      // must not affect the search for the closing parenthesis of `$()`.
      let lineEnd = s.indexOf("\n", i);
      let nextPos = lineEnd < 0 ? s.length : lineEnd + 1;
      let logicalLine = s.slice(i, lineEnd < 0 ? s.length : lineEnd);
      while (
        !activeHeredoc.quoted &&
        endsWithUnquotedHeredocContinuation(logicalLine) &&
        nextPos < s.length
      ) {
        logicalLine = logicalLine.slice(0, -1);
        lineEnd = s.indexOf("\n", nextPos);
        logicalLine += s.slice(nextPos, lineEnd < 0 ? s.length : lineEnd);
        nextPos = lineEnd < 0 ? s.length : lineEnd + 1;
      }
      const delimiterLine = activeHeredoc.stripTabs
        ? logicalLine.replace(/^\t+/, "")
        : logicalLine;
      if (delimiterLine === activeHeredoc.delimiter) {
        activeHeredoc = pendingHeredocs.shift() ?? null;
        wordCanStart = true;
      }
      i = nextPos;
      continue;
    }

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
    if (ch === "\n") {
      if (pendingHeredocs.length > 0) {
        activeHeredoc = pendingHeredocs.shift()!;
      }
      wordCanStart = true;
      commandPosition = true;
      i++;
      continue;
    }
    if (ch === "#" && wordCanStart) {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    const reservedWord: string | null =
      !arithmetic && commandPosition ? shellReservedWordAt(s, i) : null;
    if (reservedWord === "case") {
      caseDepths.push(depth);
      wordCanStart = false;
      commandPosition = false;
      i += reservedWord.length;
      continue;
    }
    if (reservedWord === "esac") {
      caseDepths.pop();
      wordCanStart = false;
      commandPosition = false;
      i += reservedWord.length;
      continue;
    }
    if (reservedWord) {
      wordCanStart = false;
      commandPosition =
        reservedWord === "if" ||
        reservedWord === "then" ||
        reservedWord === "elif" ||
        reservedWord === "else" ||
        reservedWord === "while" ||
        reservedWord === "until" ||
        reservedWord === "do" ||
        reservedWord === "time" ||
        reservedWord === "coproc";
      i += reservedWord.length;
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
    if (!arithmetic) {
      const nestedArithmeticEnd = arithmeticConstructEndAt(s, i);
      if (nestedArithmeticEnd !== null) {
        i = nestedArithmeticEnd;
        wordCanStart = false;
        commandPosition = false;
        continue;
      }
    }
    if (!arithmetic && ch === "<" && next === "<") {
      const opener = scanHeredocOpenerAt(s, i);
      if (opener) {
        pendingHeredocs.push(opener.spec);
        wordCanStart = false;
        commandPosition = false;
        i = opener.end;
        continue;
      }
    }
    if (ch === "$" && next === "(") {
      depth++;
      wordCanStart = false;
      commandPosition = false;
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth++;
      wordCanStart = true;
      commandPosition = true;
      i++;
      continue;
    }
    if (ch === ")") {
      if (caseDepths[caseDepths.length - 1] === depth) {
        i++;
        wordCanStart = true;
        commandPosition = true;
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
      commandPosition = true;
      continue;
    }
    wordCanStart = /\s/.test(ch) || isShellOperatorChar(ch);
    if (!/\s/.test(ch)) {
      if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
        commandPosition = true;
      } else if ((ch === "!" || ch === "{" || ch === "}") && commandPosition) {
        commandPosition = true;
      } else if (ch !== "<" && ch !== ">") {
        commandPosition = false;
      }
    }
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

function shellSubstitutionMarker(index: number): string {
  return `\x00S${index}\x00`;
}

function shellHeredocMarker(index: number): string {
  return `\x00H${index}\x00`;
}

function registerExecutableSubstitution(
  registry: ShellExpansionRegistry,
  scanned: DollarParenScan | { content: string; arithmetic?: false },
): string {
  const sources = scanned.arithmetic
    ? collectExecutableSubstitutions(scanned.content)
    : [scanned.content];
  const index = registry.substitutions.length;
  registry.substitutions.push({ sources });
  return shellSubstitutionMarker(index);
}

function maskExecutableSubstitutions(
  input: string,
  registry: ShellExpansionRegistry,
): string {
  let out = "";
  let quote: ShellQuoteState | null = null;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (quote?.char === "'") {
      out += ch;
      if (quote.ansi && ch === "\\" && next !== undefined) {
        out += next;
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
        out += ch + next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        out += ch;
        quote = null;
        i++;
        continue;
      }
      if (ch === "$" && next === "(") {
        const scanned = scanDollarParenSubstitution(input, i);
        out += registerExecutableSubstitution(registry, scanned);
        i = scanned.end;
        continue;
      }
      if (ch === "`") {
        const scanned = scanBacktickSubstitution(input, i);
        out += registerExecutableSubstitution(registry, scanned);
        i = scanned.end;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    if (ch === "\\") {
      out += ch;
      if (next !== undefined) {
        out += next;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (ch === "$" && (next === "'" || next === '"')) {
      quote = { char: next, ansi: next === "'" };
      out += ch + next;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = { char: ch, ansi: false };
      out += ch;
      i++;
      continue;
    }
    if (ch === "$" && next === "(") {
      const scanned = scanDollarParenSubstitution(input, i);
      out += registerExecutableSubstitution(registry, scanned);
      i = scanned.end;
      continue;
    }
    if (ch === "`") {
      const scanned = scanBacktickSubstitution(input, i);
      out += registerExecutableSubstitution(registry, scanned);
      i = scanned.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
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

function skipNiceArguments(words: readonly ShellWord[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < words.length) {
    const word = words[idx]!.value;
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

function skipTimeArguments(words: readonly ShellWord[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < words.length) {
    const word = words[idx]!.value;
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

function skipExecArguments(words: readonly ShellWord[], startIdx: number): number {
  let idx = startIdx + 1;
  while (idx < words.length) {
    const word = words[idx]!.value;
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
const DEPTH_LIMIT_BYPASS: BypassDetection = {
  bypassed: true,
  rule: "shell-analysis-depth",
};

function isGitNoVerifyLongOption(arg: string): boolean {
  // git parse-options accepts unambiguous long-option abbreviations. For
  // --no-verify the shortest unambiguous forms are --no-veri and --no-verif;
  // shorter prefixes are rejected as ambiguous by git 2.43+.
  return arg === "--no-verify" || arg === "--no-veri" || arg === "--no-verif";
}

type ShellWord = { raw: string; value: string };

type EnvOperation =
  | { type: "clear" }
  | { type: "unset"; name: string }
  | { type: "set"; name: string; value: string }
  | { type: "append"; name: string; value: string };

type EnvVarState =
  | { kind: "unknown"; suffix: string }
  | { kind: "absent" }
  | { kind: "exact"; value: string };

function isGitConfigEnvName(name: string): boolean {
  return (
    name === "GIT_CONFIG_PARAMETERS" ||
    name === "GIT_CONFIG_COUNT" ||
    /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)
  );
}

function defaultGitEnvState(cleared: boolean): EnvVarState {
  return cleared ? { kind: "absent" } : { kind: "unknown", suffix: "" };
}

function collectGitEnvStates(
  operations: readonly EnvOperation[],
): Map<string, EnvVarState> {
  let lastClear = -1;
  for (let i = 0; i < operations.length; i++) {
    if (operations[i]!.type === "clear") lastClear = i;
  }
  const cleared = lastClear >= 0;
  const states = new Map<string, EnvVarState>();

  for (const op of operations.slice(lastClear + 1)) {
    if (op.type === "clear") continue;
    if (!isGitConfigEnvName(op.name)) continue;
    if (op.type === "unset") {
      states.set(op.name, { kind: "absent" });
      continue;
    }
    if (op.type === "set") {
      states.set(op.name, { kind: "exact", value: op.value });
      continue;
    }
    const current = states.get(op.name) ?? defaultGitEnvState(cleared);
    if (current.kind === "exact") {
      states.set(op.name, { kind: "exact", value: current.value + op.value });
    } else if (current.kind === "absent") {
      states.set(op.name, { kind: "exact", value: op.value });
    } else {
      states.set(op.name, { kind: "unknown", suffix: current.suffix + op.value });
    }
  }
  return states;
}

function gitEnvState(
  states: ReadonlyMap<string, EnvVarState>,
  operations: readonly EnvOperation[],
  name: string,
): EnvVarState {
  const existing = states.get(name);
  if (existing) return existing;
  const cleared = operations.some((op) => op.type === "clear");
  return defaultGitEnvState(cleared);
}

type GitConfigParameterEntry = {
  key: string;
  value: string | null;
};

/**
 * Dequote one sq_quote() word from git's internal GIT_CONFIG_PARAMETERS format.
 * Unlike shell words in general, these entries must start with a single quote;
 * unquoted entries are rejected by git as bogus before the command runs.
 */
function parseGitSqStep(
  input: string,
  start: number,
): { value: string; end: number } | null {
  if (input[start] !== "'") return null;
  let value = "";
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch !== "'") {
      value += ch;
      i++;
      continue;
    }
    // sq_quote() represents a literal apostrophe or exclamation mark as
    // '<closing quote>\<char><reopening quote>'.
    if (
      input[i + 1] === "\\" &&
      (input[i + 2] === "'" || input[i + 2] === "!") &&
      input[i + 3] === "'"
    ) {
      value += input[i + 2];
      i += 4;
      continue;
    }
    return { value, end: i + 1 };
  }
  return null;
}

function skipGitConfigParameterWhitespace(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && /\s/.test(input[i]!)) i++;
  return i;
}

/**
 * Parse the strict internal format documented in git's config.c:
 * space-separated sq-quoted entries, either old-style `'key=value'` or
 * new-style `'key'='value'`. A missing value is represented as null; for
 * core.hooksPath that makes git fail before executing the command.
 */
function parseGitConfigParameters(input: string): GitConfigParameterEntry[] | null {
  const entries: GitConfigParameterEntry[] = [];
  let pos = 0;
  while (pos < input.length) {
    const keyScan = parseGitSqStep(input, pos);
    if (!keyScan) return null;
    pos = keyScan.end;

    if (pos >= input.length || /\s/.test(input[pos]!)) {
      // Old style: the complete flattened `key=value` pair was quoted as one
      // word and is split at the first equals sign after dequoting.
      const eq = keyScan.value.indexOf("=");
      entries.push({
        key: eq >= 0 ? keyScan.value.slice(0, eq) : keyScan.value,
        value: eq >= 0 ? keyScan.value.slice(eq + 1) : null,
      });
      pos = skipGitConfigParameterWhitespace(input, pos);
      continue;
    }

    if (input[pos] !== "=") return null;
    pos++;
    if (pos >= input.length || /\s/.test(input[pos]!)) {
      // New-style implicit Boolean NULL value ('key'=). This is not a valid
      // string value for core.hooksPath and git exits before running the command.
      entries.push({ key: keyScan.value, value: null });
      pos = skipGitConfigParameterWhitespace(input, pos);
      continue;
    }
    if (input[pos] !== "'") return null;
    const valueScan = parseGitSqStep(input, pos);
    if (!valueScan) return null;
    pos = valueScan.end;
    if (pos < input.length && !/\s/.test(input[pos]!)) return null;
    entries.push({ key: keyScan.value, value: valueScan.value });
    pos = skipGitConfigParameterWhitespace(input, pos);
  }
  return entries;
}

function gitConfigParametersValueOverridesHooks(value: string): boolean {
  if (!/core\.hookspath/i.test(value)) return false;
  const entries = parseGitConfigParameters(value);
  if (!entries) {
    // A malformed exact value makes git exit before executing the command. An
    // unknown append suffix is handled separately by the caller; for exact
    // input malformed means no bypass rather than a reason to block.
    return false;
  }
  return entries.some(
    (entry) =>
      entry.value !== null &&
      entry.key.trim().toLowerCase() === "core.hookspath",
  );
}

function gitConfigParametersStateOverridesHooks(state: EnvVarState): boolean {
  if (state.kind === "exact") {
    return gitConfigParametersValueOverridesHooks(state.value);
  }
  if (state.kind === "unknown" && state.suffix) {
    // With an inherited unknown prefix the exact concatenation is unknowable.
    // If the literal suffix can complete or contain a hooksPath entry, close
    // the bypass instead of depending on environment state outside the command.
    return /(?:^|[\s'\"])core\.hookspath\s*=/i.test(state.suffix) ||
      gitConfigParametersValueOverridesHooks(state.suffix);
  }
  return false;
}

function gitConfigKeyStateMayBeHooksPath(state: EnvVarState): boolean {
  if (state.kind === "exact") {
    // Unlike flattened GIT_CONFIG_PARAMETERS entries, the KEY_n variable is
    // used as the key verbatim: surrounding whitespace makes git reject the
    // config before the command runs.
    return state.value.toLowerCase() === "core.hookspath";
  }
  if (state.kind === "unknown") {
    return /core\.hookspath/i.test(state.suffix);
  }
  return false;
}

function parseGitConfigCount(value: string): bigint | null {
  // git uses strtol-like parsing: leading whitespace and an explicit plus are
  // accepted, trailing whitespace or junk makes the whole command fail.
  const match = /^[\t\n\v\f\r ]*([+-]?\d+)$/.exec(value);
  if (!match) return null;
  const count = BigInt(match[1]!);
  return count >= 0n ? count : null;
}

function gitConfigCountMayInclude(state: EnvVarState, index: bigint): boolean {
  if (state.kind === "unknown") return true;
  if (state.kind === "absent") return false;
  const count = parseGitConfigCount(state.value);
  return count !== null && count > index;
}

function gitEnvOperationsOverrideHooks(operations: readonly EnvOperation[]): boolean {
  const affectsGitEnv = operations.some((op) => {
    if (op.type === "clear") return true;
    return isGitConfigEnvName(op.name);
  });
  if (!affectsGitEnv) return false;
  const states = collectGitEnvStates(operations);
  const parameters = gitEnvState(states, operations, "GIT_CONFIG_PARAMETERS");
  if (gitConfigParametersStateOverridesHooks(parameters)) return true;

  for (const [name, keyState] of states) {
    const match = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
    // git iterates decimal indices 0..count-1 without leading zeroes. Names
    // such as GIT_CONFIG_KEY_00 are never read and missing KEY_0 is an error.
    if (!match || !/^(?:0|[1-9]\d*)$/.test(match[1]!)) continue;
    if (!gitConfigKeyStateMayBeHooksPath(keyState)) continue;
    const index = BigInt(match[1]!);
    const countState = gitEnvState(states, operations, "GIT_CONFIG_COUNT");
    if (!gitConfigCountMayInclude(countState, index)) continue;
    const valueState = gitEnvState(states, operations, `GIT_CONFIG_VALUE_${index}`);
    if (valueState.kind !== "absent") return true;
  }
  return false;
}

type ShellAssignmentPrefix = {
  name: string;
  append: boolean;
  valueRaw: string;
  isArray: boolean;
};

function scanArraySubscriptClose(raw: string, openIdx: number): number {
  let depth = 1;
  let quote: ShellQuoteState | null = null;
  let i = openIdx + 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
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
      if (ch === "\\" && next !== undefined) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i++;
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
    if (ch === "\\") {
      i += next !== undefined ? 2 : 1;
      continue;
    }
    if (ch === "[") depth++;
    if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Recognize bash assignment words before quote removal. In particular, `A+=x`
 * and array forms are command prefixes, while `A\=x` and `"A"=x` are not
 * assignments at all and must not make the following word a command.
 */
function scanShellAssignmentPrefix(raw: string): ShellAssignmentPrefix | null {
  if (!/^[A-Za-z_]/.test(raw)) return null;
  let i = 1;
  while (i < raw.length && /[A-Za-z0-9_]/.test(raw[i]!)) i++;
  const name = raw.slice(0, i);
  let isArray = false;
  if (raw[i] === "[") {
    const close = scanArraySubscriptClose(raw, i);
    if (close < 0) return null;
    isArray = true;
    i = close + 1;
  }

  let append = false;
  if (raw[i] === "+" && raw[i + 1] === "=") {
    append = true;
    i += 2;
  } else if (raw[i] === "=") {
    i++;
  } else {
    return null;
  }
  return { name, append, valueRaw: raw.slice(i), isArray };
}

type ShellFunctionDefinition = {
  bodyTokens: string[];
  conditionalDefinition: boolean;
};

type ShellExpansionRegistry = {
  substitutions: Array<{ sources: string[] }>;
  heredocs: Array<{ sources: string[] }>;
};

function createShellExpansionRegistry(): ShellExpansionRegistry {
  return { substitutions: [], heredocs: [] };
}

type ShellExecutionState = {
  shellVars: Map<string, EnvVarState>;
  exported: Set<string>;
  readonlyVars: Set<string>;
  exportOperations: EnvOperation[];
  functions: Map<string, ShellFunctionDefinition>;
  invocationScopes: ShellInvocationScope[];
  expansions: ShellExpansionRegistry;
};

function createShellExecutionState(): ShellExecutionState {
  return {
    shellVars: new Map(),
    exported: new Set(),
    readonlyVars: new Set(),
    exportOperations: [],
    functions: new Map(),
    invocationScopes: [],
    expansions: createShellExpansionRegistry(),
  };
}

function cloneShellInvocationScope(scope: ShellInvocationScope): ShellInvocationScope {
  return {
    kind: scope.kind,
    names: new Set(scope.names),
    localNames: new Set(scope.localNames),
    invocationNames: new Set(scope.invocationNames),
    globalized: new Set(scope.globalized),
    snapshots: new Map(scope.snapshots),
    operationStart: scope.operationStart,
  };
}

function cloneShellExecutionState(state: ShellExecutionState): ShellExecutionState {
  return {
    shellVars: new Map(state.shellVars),
    exported: new Set(state.exported),
    readonlyVars: new Set(state.readonlyVars),
    exportOperations: [...state.exportOperations],
    functions: new Map(state.functions),
    invocationScopes: state.invocationScopes.map(cloneShellInvocationScope),
    expansions: state.expansions,
  };
}

type MutableEnvOperation = Exclude<EnvOperation, { type: "clear" }>;

function pushShellExportOperation(
  state: ShellExecutionState,
  op: MutableEnvOperation,
): void {
  if (isGitConfigEnvName(op.name)) state.exportOperations.push(op);
}

function applyShellAssignmentToState(
  state: ShellExecutionState,
  assignment: ShellAssignmentPrefix,
): boolean {
  if (assignment.isArray || !isGitConfigEnvName(assignment.name)) return false;
  if (state.readonlyVars.has(assignment.name)) return false;
  const value = unquote(assignment.valueRaw);
  let next: EnvVarState;
  if (!assignment.append) {
    next = { kind: "exact", value };
  } else {
    const current: EnvVarState = state.shellVars.get(assignment.name) ?? {
      kind: "unknown",
      suffix: "",
    };
    if (current.kind === "exact") {
      next = { kind: "exact", value: current.value + value };
    } else if (current.kind === "absent") {
      next = { kind: "exact", value };
    } else {
      next = { kind: "unknown", suffix: current.suffix + value };
    }
  }
  state.shellVars.set(assignment.name, next);
  if (state.exported.has(assignment.name)) {
    pushShellExportOperation(state, {
      type: assignment.append ? "append" : "set",
      name: assignment.name,
      value,
    });
  }
  return true;
}

function exportShellVariable(state: ShellExecutionState, name: string): void {
  if (!isGitConfigEnvName(name)) return;
  for (let idx = state.invocationScopes.length - 1; idx >= 0; idx--) {
    const scope = state.invocationScopes[idx]!;
    if (scope.localNames.has(name) && !scope.invocationNames.has(name)) break;
    if (scope.names.has(name)) scope.globalized.add(name);
  }
  state.exported.add(name);
  const variable = state.shellVars.get(name);
  if (variable?.kind === "exact") {
    pushShellExportOperation(state, { type: "set", name, value: variable.value });
  } else if (variable?.kind === "unknown" && variable.suffix) {
    pushShellExportOperation(state, { type: "append", name, value: variable.suffix });
  }
}

function unexportShellVariable(state: ShellExecutionState, name: string): void {
  if (!isGitConfigEnvName(name)) return;
  state.exported.delete(name);
  pushShellExportOperation(state, { type: "unset", name });
}

function unsetShellVariable(state: ShellExecutionState, name: string): void {
  if (!isGitConfigEnvName(name)) return;
  if (state.readonlyVars.has(name)) return;
  state.shellVars.set(name, { kind: "absent" });
  state.exported.delete(name);
  pushShellExportOperation(state, { type: "unset", name });
}

function isShellVariableName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function applyExportBuiltin(
  words: readonly ShellWord[],
  state: ShellExecutionState,
): void {
  let unexportMode = false;
  let optionsOpen = true;
  for (const word of words) {
    const value = word.value;
    if (optionsOpen && value === "--") {
      optionsOpen = false;
      continue;
    }
    if (optionsOpen && value.startsWith("-") && value.length > 1) {
      if (value.includes("n")) unexportMode = true;
      continue;
    }
    optionsOpen = false;
    const assignment = scanShellAssignmentPrefix(word.raw);
    if (assignment && !assignment.isArray) {
      applyShellAssignmentToState(state, assignment);
      if (unexportMode) unexportShellVariable(state, assignment.name);
      else exportShellVariable(state, assignment.name);
      continue;
    }
    if (!isShellVariableName(value)) continue;
    if (unexportMode) unexportShellVariable(state, value);
    else exportShellVariable(state, value);
  }
}

function innermostShellFunctionScope(
  state: ShellExecutionState,
): ShellInvocationScope | null {
  for (let idx = state.invocationScopes.length - 1; idx >= 0; idx--) {
    const scope = state.invocationScopes[idx]!;
    if (scope.kind === "function") return scope;
  }
  return null;
}

function localizeShellVariable(
  state: ShellExecutionState,
  scope: ShellInvocationScope,
  name: string,
): void {
  if (!isGitConfigEnvName(name)) return;
  if (state.readonlyVars.has(name) && !scope.localNames.has(name)) return;
  rememberInvocationVariable(state, scope, name);
  scope.localNames.add(name);
}

function applyDeclareLikeBuiltin(
  words: readonly ShellWord[],
  state: ShellExecutionState,
  forceLocal: boolean,
): void {
  let exportAttr = false;
  let unexportAttr = false;
  let readonlyAttr = false;
  let globalAttr = false;
  let idx = 0;
  while (idx < words.length) {
    const value = words[idx]!.value;
    if (value === "--") {
      idx++;
      break;
    }
    if (!/^[-+]/.test(value)) break;
    const removing = value.startsWith("+");
    for (const flag of value.slice(1)) {
      if (flag === "x") {
        if (removing) unexportAttr = true;
        else exportAttr = true;
      } else if (flag === "r" && !removing) {
        readonlyAttr = true;
      } else if (flag === "g" && !removing) {
        globalAttr = true;
      }
    }
    idx++;
  }

  const functionScope = innermostShellFunctionScope(state);
  if (forceLocal && !functionScope) return;
  const makeLocal = Boolean(functionScope) && (forceLocal || !globalAttr);

  for (; idx < words.length; idx++) {
    const word = words[idx]!;
    const assignment = scanShellAssignmentPrefix(word.raw);
    const name = assignment && !assignment.isArray ? assignment.name : word.value;
    if (!isShellVariableName(name)) continue;
    if (makeLocal && functionScope) localizeShellVariable(state, functionScope, name);
    if (assignment && !assignment.isArray) {
      applyShellAssignmentToState(state, assignment);
    }
    if (readonlyAttr) state.readonlyVars.add(name);
    if (unexportAttr) unexportShellVariable(state, name);
    else if (exportAttr) exportShellVariable(state, name);
  }
}

function applyReadonlyBuiltin(
  words: readonly ShellWord[],
  state: ShellExecutionState,
): void {
  let idx = 0;
  let functionsOnly = false;
  while (idx < words.length) {
    const value = words[idx]!.value;
    if (value === "--") {
      idx++;
      break;
    }
    if (!/^[-+]/.test(value)) break;
    if (value.includes("f")) functionsOnly = true;
    idx++;
  }
  if (functionsOnly) return;
  for (; idx < words.length; idx++) {
    const word = words[idx]!;
    const assignment = scanShellAssignmentPrefix(word.raw);
    const name = assignment && !assignment.isArray ? assignment.name : word.value;
    if (!isShellVariableName(name)) continue;
    if (assignment && !assignment.isArray) {
      applyShellAssignmentToState(state, assignment);
    }
    state.readonlyVars.add(name);
  }
}

function applyUnsetBuiltin(
  words: readonly ShellWord[],
  state: ShellExecutionState,
): void {
  for (const word of words) {
    if (isShellVariableName(word.value)) unsetShellVariable(state, word.value);
  }
}

type ShellInvocationScope = {
  kind: "function" | "eval";
  names: Set<string>;
  localNames: Set<string>;
  invocationNames: Set<string>;
  globalized: Set<string>;
  snapshots: Map<
    string,
    { hadValue: boolean; value?: EnvVarState; exported: boolean; readonly: boolean }
  >;
  operationStart: number;
};

function rememberInvocationVariable(
  state: ShellExecutionState,
  scope: ShellInvocationScope,
  name: string,
): void {
  if (!isGitConfigEnvName(name) || scope.snapshots.has(name)) return;
  scope.snapshots.set(name, {
    hadValue: state.shellVars.has(name),
    value: state.shellVars.get(name),
    exported: state.exported.has(name),
    readonly: state.readonlyVars.has(name),
  });
  scope.names.add(name);
}

function appendShellValue(current: EnvVarState | undefined, value: string): EnvVarState {
  if (current?.kind === "exact") return { kind: "exact", value: current.value + value };
  if (current?.kind === "absent") return { kind: "exact", value };
  return { kind: "unknown", suffix: (current?.kind === "unknown" ? current.suffix : "") + value };
}

function beginShellInvocationScope(
  state: ShellExecutionState,
  operations: readonly EnvOperation[],
  kind: "function" | "eval",
): ShellInvocationScope {
  const scope: ShellInvocationScope = {
    kind,
    names: new Set(),
    localNames: new Set(),
    invocationNames: new Set(),
    globalized: new Set(),
    snapshots: new Map(),
    operationStart: state.exportOperations.length,
  };
  for (const op of operations) {
    if (op.type !== "clear" && isGitConfigEnvName(op.name)) scope.invocationNames.add(op.name);
    if (op.type !== "clear") rememberInvocationVariable(state, scope, op.name);
  }
  for (const op of operations) {
    if (op.type === "clear") {
      for (const name of new Set([...state.shellVars.keys(), ...state.exported])) {
        rememberInvocationVariable(state, scope, name);
        state.shellVars.set(name, { kind: "absent" });
        state.exported.delete(name);
      }
      state.exportOperations.push(op);
      continue;
    }
    if (!isGitConfigEnvName(op.name)) continue;
    if (state.readonlyVars.has(op.name)) continue;
    if (op.type === "unset") {
      state.shellVars.set(op.name, { kind: "absent" });
      state.exported.delete(op.name);
    } else if (op.type === "set") {
      state.shellVars.set(op.name, { kind: "exact", value: op.value });
      state.exported.add(op.name);
    } else {
      state.shellVars.set(op.name, appendShellValue(state.shellVars.get(op.name), op.value));
      state.exported.add(op.name);
    }
    pushShellExportOperation(state, op);
  }
  return scope;
}

function endShellInvocationScope(state: ShellExecutionState, scope: ShellInvocationScope): void {
  const scopedOperations = state.exportOperations.slice(scope.operationStart);
  const persistentOperations = scopedOperations.filter(
    (op) =>
      op.type !== "clear" &&
      (!scope.names.has(op.name) || scope.globalized.has(op.name)),
  );
  state.exportOperations.splice(
    scope.operationStart,
    scopedOperations.length,
    ...persistentOperations,
  );
  for (const [name, snapshot] of scope.snapshots) {
    if (scope.globalized.has(name)) continue;
    if (snapshot.hadValue) state.shellVars.set(name, snapshot.value!);
    else state.shellVars.delete(name);
    if (snapshot.exported) state.exported.add(name);
    else state.exported.delete(name);
    if (snapshot.readonly) state.readonlyVars.add(name);
    else state.readonlyVars.delete(name);
  }
}

function analyzeWithShellInvocationScope(
  state: ShellExecutionState,
  operations: readonly EnvOperation[],
  kind: "function" | "eval",
  analyze: () => BypassDetection,
): BypassDetection {
  const scope = beginShellInvocationScope(state, operations, kind);
  state.invocationScopes.push(scope);
  try {
    return analyze();
  } finally {
    state.invocationScopes.pop();
    endShellInvocationScope(state, scope);
  }
}

function analyzeGitOrGhWords(
  cmd: string,
  commandWords: readonly string[],
  envOperations: readonly EnvOperation[],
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

  if (gitEnvOperationsOverrideHooks(envOperations)) {
    return { bypassed: true, rule: "git-hooks-override" };
  }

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
      if (isGitNoVerifyLongOption(a)) {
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
      if (isGitNoVerifyLongOption(a)) {
        return { bypassed: true, rule: "git-no-verify" };
      }
    }
  }
  return NO_BYPASS;
}

type EnvParseResult = {
  valid: boolean;
  commandIdx: number;
  operations: EnvOperation[];
  argv: string[];
};

function invalidEnvParse(): EnvParseResult {
  return { valid: false, commandIdx: 0, operations: [], argv: [] };
}

function expandEnvSplitInArgv(
  argv: string[],
  optionIdx: number,
  consumed: number,
  value: string,
): boolean {
  const splitWords = splitEnvString(value);
  if (!splitWords) return false;
  argv.splice(optionIdx, consumed, ...splitWords);
  return true;
}

/**
 * Parse GNU env argv closely enough for command-position analysis. Short
 * options are clusters: u/C/S consume the rest of their cluster when present,
 * otherwise the next argv word. `-S` expansions are inserted back into argv and
 * parsed in place; once the first operand is seen, later dashes are command
 * argv rather than env options.
 */
function parseEnvArguments(initialArgs: readonly string[]): EnvParseResult {
  const argv = [...initialArgs];
  const operations: EnvOperation[] = [];
  let idx = 0;
  let optionsOpen = true;

  while (idx < argv.length) {
    const word = argv[idx]!;
    if (optionsOpen && word === "--") {
      optionsOpen = false;
      idx++;
      continue;
    }
    if (optionsOpen && word === "-") {
      operations.push({ type: "clear" });
      idx++;
      continue;
    }

    if (optionsOpen && word.startsWith("-") && word.length > 1) {
      if (word.startsWith("--")) {
        const parsed = parseEnvLongToken(word);
        if (!parsed.valid || !parsed.option) return invalidEnvParse();
        const option = parsed.option;
        if (option === "help" || option === "version") {
          return { valid: true, commandIdx: argv.length, operations, argv };
        }
        if (option === "ignore-environment") {
          if (parsed.hasEquals) return invalidEnvParse();
          operations.push({ type: "clear" });
          idx++;
          continue;
        }
        if (option === "unset" || option === "chdir" || option === "split-string") {
          let value = parsed.value;
          let consumed = 1;
          if (!parsed.hasEquals) {
            if (idx + 1 >= argv.length) return invalidEnvParse();
            value = argv[idx + 1]!;
            consumed = 2;
          }
          if (value === undefined) return invalidEnvParse();
          if (option === "unset") {
            operations.push({ type: "unset", name: value });
          } else if (option === "split-string") {
            if (!expandEnvSplitInArgv(argv, idx, consumed, value)) {
              return invalidEnvParse();
            }
            continue;
          }
          idx += consumed;
          continue;
        }
        if (
          (option === "null" ||
            option === "debug" ||
            option === "list-signal-handling") &&
          parsed.hasEquals
        ) {
          return invalidEnvParse();
        }
        idx++;
        continue;
      }

      let pos = 1;
      let invalid = false;
      let restartAtSplit = false;
      let consumedExtra = 0;
      while (pos < word.length) {
        const ch = word[pos]!;
        if (ch === "i") {
          operations.push({ type: "clear" });
          pos++;
          continue;
        }
        if (ch === "0" || ch === "v") {
          pos++;
          continue;
        }
        if (ch === "u" || ch === "C" || ch === "S") {
          let value: string;
          let consumed = 1;
          if (pos + 1 < word.length) {
            value = word.slice(pos + 1);
          } else if (idx + 1 < argv.length) {
            value = argv[idx + 1]!;
            consumed = 2;
            consumedExtra = 1;
          } else {
            invalid = true;
            break;
          }
          if (ch === "u") {
            operations.push({ type: "unset", name: value });
          } else if (ch === "S") {
            if (!expandEnvSplitInArgv(argv, idx, consumed, value)) {
              invalid = true;
              break;
            }
            restartAtSplit = true;
            break;
          }
          pos = word.length;
          continue;
        }
        invalid = true;
        break;
      }
      if (invalid) return invalidEnvParse();
      if (restartAtSplit) continue;
      idx += 1 + consumedExtra;
      continue;
    }

    // GNU env treats operands containing '=' before COMMAND as assignments,
    // even when the name would not be a valid shell identifier. The first
    // operand closes option processing.
    if (word.includes("=")) {
      const eq = word.indexOf("=");
      operations.push({
        type: "set",
        name: word.slice(0, eq),
        value: word.slice(eq + 1),
      });
      optionsOpen = false;
      idx++;
      continue;
    }
    break;
  }

  return { valid: true, commandIdx: idx, operations, argv };
}

function shellWordFromArgv(value: string): ShellWord {
  return { raw: value, value };
}

function analyzeEnvWords(
  words: readonly ShellWord[],
  depth: number,
  inheritedOperations: readonly EnvOperation[],
  shellState?: ShellExecutionState,
): BypassDetection {
  let argvWords = words.map((word) => word.value);
  const envOperations = [...inheritedOperations];
  for (;;) {
    const parsed = parseEnvArguments(argvWords);
    if (!parsed.valid || parsed.commandIdx >= parsed.argv.length) return NO_BYPASS;
    envOperations.push(...parsed.operations);
    const commandArgv = parsed.argv.slice(parsed.commandIdx).map(shellWordFromArgv);
    if (shellCommandBasename(commandArgv[0]!.value) !== "env") {
      return analyzeCommandWords(
        commandArgv,
        depth + 1,
        false,
        envOperations,
        shellState,
      );
    }
    argvWords = commandArgv.slice(1).map((word) => word.value);
  }
}

function flattenSimpleEvalChain(source: string): string {
  let current = source;
  for (;;) {
    const tokens = tokenizeShell(current);
    if (
      tokens.length < 2 ||
      tokens.some(
        (token) => isShellProgramSeparator(token) || SHELL_REDIRECTION_TOKEN_RE.test(token),
      ) ||
      unquote(tokens[0]!) !== "eval"
    ) {
      return current;
    }
    current = tokens.slice(1).map((token) => unquote(token)).join(" ");
  }
}


type ShellMutationMode = "definite" | "possible" | "impossible";

type ShellMutationSnapshot = {
  shellVars: Map<string, EnvVarState>;
  exported: Set<string>;
  readonlyVars: Set<string>;
  exportOperations: EnvOperation[];
  scopes: Array<{
    scope: ShellInvocationScope;
    names: Set<string>;
    localNames: Set<string>;
    invocationNames: Set<string>;
    globalized: Set<string>;
    snapshots: Map<
      string,
      { hadValue: boolean; value?: EnvVarState; exported: boolean; readonly: boolean }
    >;
  }>;
};

function snapshotShellMutationState(state: ShellExecutionState): ShellMutationSnapshot {
  return {
    shellVars: new Map(state.shellVars),
    exported: new Set(state.exported),
    readonlyVars: new Set(state.readonlyVars),
    exportOperations: [...state.exportOperations],
    scopes: state.invocationScopes.map((scope) => ({
      scope,
      names: new Set(scope.names),
      localNames: new Set(scope.localNames),
      invocationNames: new Set(scope.invocationNames),
      globalized: new Set(scope.globalized),
      snapshots: new Map(scope.snapshots),
    })),
  };
}

function restoreShellMutationState(
  state: ShellExecutionState,
  snapshot: ShellMutationSnapshot,
): void {
  state.shellVars = new Map(snapshot.shellVars);
  state.exported = new Set(snapshot.exported);
  state.readonlyVars = new Set(snapshot.readonlyVars);
  state.exportOperations = [...snapshot.exportOperations];
  for (const scopeSnapshot of snapshot.scopes) {
    scopeSnapshot.scope.names = new Set(scopeSnapshot.names);
    scopeSnapshot.scope.localNames = new Set(scopeSnapshot.localNames);
    scopeSnapshot.scope.invocationNames = new Set(scopeSnapshot.invocationNames);
    scopeSnapshot.scope.globalized = new Set(scopeSnapshot.globalized);
    scopeSnapshot.scope.snapshots = new Map(scopeSnapshot.snapshots);
  }
}

function gitConfigShellVariableRiskRank(
  name: string,
  variable: EnvVarState | undefined,
  exported: boolean,
): number {
  const state = variable ?? { kind: "absent" as const };
  let base = 0;
  if (name === "GIT_CONFIG_PARAMETERS") {
    if (state.kind !== "absent") {
      base = gitConfigParametersStateOverridesHooks(state) ? 3 : 1;
    }
  } else if (name === "GIT_CONFIG_COUNT") {
    if (state.kind === "unknown") base = 102;
    else if (state.kind === "exact") {
      const count = parseGitConfigCount(state.value);
      base = count === null ? 1 : 2 + Number(count > 99n ? 99n : count);
    }
  } else if (/^GIT_CONFIG_KEY_\d+$/.test(name)) {
    if (state.kind !== "absent") {
      base = gitConfigKeyStateMayBeHooksPath(state) ? 3 : state.kind === "unknown" ? 2 : 1;
    }
  } else if (/^GIT_CONFIG_VALUE_\d+$/.test(name)) {
    base = state.kind === "absent" ? 0 : 1;
  }
  return base * 2 + (exported ? 1 : 0);
}

function shellMutationWeakensGitConfigState(
  before: ShellMutationSnapshot,
  after: ShellExecutionState,
): boolean {
  const names = new Set([...before.shellVars.keys(), ...after.shellVars.keys()]);
  for (const name of names) {
    if (!isGitConfigEnvName(name)) continue;
    const beforeRank = gitConfigShellVariableRiskRank(
      name,
      before.shellVars.get(name),
      before.exported.has(name),
    );
    const afterRank = gitConfigShellVariableRiskRank(
      name,
      after.shellVars.get(name),
      after.exported.has(name),
    );
    if (afterRank < beforeRank) return true;
  }
  return false;
}

function shellStatePotentialHooksOverride(state: ShellExecutionState): boolean {
  if (gitEnvOperationsOverrideHooks(state.exportOperations)) return true;
  const parameters = state.shellVars.get("GIT_CONFIG_PARAMETERS");
  if (parameters && gitConfigParametersStateOverridesHooks(parameters)) return true;
  for (const [name, keyState] of state.shellVars) {
    const match = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
    if (!match || !/^(?:0|[1-9]\d*)$/.test(match[1]!)) continue;
    if (!gitConfigKeyStateMayBeHooksPath(keyState)) continue;
    const index = BigInt(match[1]!);
    const countState = state.shellVars.get("GIT_CONFIG_COUNT") ?? {
      kind: "unknown",
      suffix: "",
    };
    if (!gitConfigCountMayInclude(countState, index)) continue;
    const valueState = state.shellVars.get(`GIT_CONFIG_VALUE_${index}`) ?? {
      kind: "unknown",
      suffix: "",
    };
    if (valueState.kind !== "absent") return true;
  }
  return false;
}

function applyShellStateMutation(
  state: ShellExecutionState,
  mode: ShellMutationMode,
  mutate: () => void,
): void {
  if (mode === "impossible") return;
  if (mode === "definite") {
    mutate();
    return;
  }
  const before = shellStatePotentialHooksOverride(state);
  const snapshot = snapshotShellMutationState(state);
  mutate();
  if (
    (before && !shellStatePotentialHooksOverride(state)) ||
    shellMutationWeakensGitConfigState(snapshot, state)
  ) {
    restoreShellMutationState(state, snapshot);
  }
}

function analyzeCommandWords(
  words: readonly ShellWord[],
  depth: number,
  shellSyntax: boolean,
  inheritedOperations: readonly EnvOperation[] = [],
  shellState?: ShellExecutionState,
  mutationMode: ShellMutationMode = "definite",
): BypassDetection {
  if (depth > MAX_SHELL_ANALYSIS_DEPTH) return DEPTH_LIMIT_BYPASS;
  let idx = 0;
  const envOperations = [...inheritedOperations];
  const assignmentPrefixes: ShellAssignmentPrefix[] = [];
  let functionLookupAllowed = shellSyntax;
  let shellBuiltinAllowed = shellSyntax;

  while (idx < words.length) {
    const shellWord = words[idx]!;
    const word = shellWord.value;
    if (shellSyntax) {
      const assignment = scanShellAssignmentPrefix(shellWord.raw);
      if (assignment) {
        if (!assignment.isArray && isGitConfigEnvName(assignment.name)) {
          assignmentPrefixes.push(assignment);
          envOperations.push({
            type: assignment.append ? "append" : "set",
            name: assignment.name,
            value: unquote(assignment.valueRaw),
          });
        }
        idx++;
        continue;
      }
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
      // In bash a coprocess name is valid before a compound command. Most
      // importantly, `coproc NAME { cmd; }` must not make NAME look like the
      // command and hide cmd. A simple command after coproc is not a name:
      // `coproc gh pr merge …` executes gh itself.
      if (
        idx < words.length &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[idx]!.raw) &&
        words[idx + 1]?.value === "{"
      ) {
        idx++;
      }
      continue;
    }
    if (shellSyntax && word === "function") {
      idx++;
      if (idx < words.length) idx++; // function name; its body follows
      continue;
    }

    const prefixCmd = shellCommandBasename(word);
    if (prefixCmd === "env") {
      return analyzeEnvWords(words.slice(idx + 1), depth + 1, envOperations, shellState);
    }
    if (shellSyntax && prefixCmd === "command") {
      functionLookupAllowed = false;
      let next = idx + 1;
      let lookupOnly = false;
      while (next < words.length) {
        const option = words[next]!.value;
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
      functionLookupAllowed = false;
      shellBuiltinAllowed = false;
      idx = skipNiceArguments(words, idx);
      continue;
    }
    if (prefixCmd === "nohup") {
      functionLookupAllowed = false;
      shellBuiltinAllowed = false;
      idx++;
      if (words[idx]?.value === "--") idx++;
      continue;
    }
    if (prefixCmd === "time") {
      idx = skipTimeArguments(words, idx);
      continue;
    }
    if (shellSyntax && prefixCmd === "exec") {
      functionLookupAllowed = false;
      shellBuiltinAllowed = false;
      idx = skipExecArguments(words, idx);
      continue;
    }
    if (shellSyntax && prefixCmd === "builtin") {
      const target = idx + 1 < words.length ? shellCommandBasename(words[idx + 1]!.value) : "";
      if (
        target !== "eval" &&
        target !== "command" &&
        target !== "exec" &&
        target !== "builtin" &&
        target !== "export" &&
        target !== "declare" &&
        target !== "typeset" &&
        target !== "local" &&
        target !== "readonly" &&
        target !== "unset"
      ) {
        return NO_BYPASS;
      }
      idx++;
      continue;
    }
    break;
  }

  if (idx >= words.length) {
    if (shellSyntax && shellState) {
      applyShellStateMutation(shellState, mutationMode, () => {
        for (const assignment of assignmentPrefixes) {
          applyShellAssignmentToState(shellState, assignment);
        }
      });
    }
    return NO_BYPASS;
  }
  const invokedName = words[idx]!.value;
  const cmd = shellCommandBasename(invokedName);
  const args = words.slice(idx + 1).map((word) => word.value);

  if (shellSyntax && shellState && shellBuiltinAllowed && invokedName === cmd) {
    if (
      cmd === "export" ||
      cmd === "declare" ||
      cmd === "typeset" ||
      cmd === "local" ||
      cmd === "readonly"
    ) {
      applyShellStateMutation(shellState, mutationMode, () => {
        if (cmd === "export") applyExportBuiltin(words.slice(idx + 1), shellState);
        else if (cmd === "readonly") applyReadonlyBuiltin(words.slice(idx + 1), shellState);
        else applyDeclareLikeBuiltin(words.slice(idx + 1), shellState, cmd === "local");
      });
      return NO_BYPASS;
    }
    if (cmd === "unset") {
      applyShellStateMutation(shellState, mutationMode, () => {
        applyUnsetBuiltin(words.slice(idx + 1), shellState);
      });
      return NO_BYPASS;
    }
  }

  if (shellSyntax && shellState && functionLookupAllowed) {
    const definition = shellState.functions.get(invokedName);
    if (definition) {
      const invocationMutationMode =
        definition.conditionalDefinition && mutationMode === "definite"
          ? "possible"
          : mutationMode;
      return analyzeWithShellInvocationScope(shellState, envOperations, "function", () =>
        analyzeShellTokenProgram(
          definition.bodyTokens,
          depth + 1,
          [],
          shellState,
          invocationMutationMode,
        ),
      );
    }
  }

  if (shellSyntax && cmd === "eval") {
    if (args.length === 0) return NO_BYPASS;
    if (!shellState) {
      return analyzeShellSource(
        flattenSimpleEvalChain(args.join(" ")),
        depth + 1,
        envOperations,
        shellState,
      );
    }
    return analyzeWithShellInvocationScope(shellState, envOperations, "eval", () =>
      analyzeShellSource(
        flattenSimpleEvalChain(args.join(" ")),
        depth + 1,
        [],
        shellState,
        mutationMode,
      ),
    );
  }

  const effectiveEnvOperations = shellState
    ? [...shellState.exportOperations, ...envOperations]
    : envOperations;
  return analyzeGitOrGhWords(cmd, args, effectiveEnvOperations);
}

function isShellProgramSeparator(token: string): boolean {
  return (
    token === ";" ||
    token === "&&" ||
    token === "||" ||
    token === "|" ||
    token === "&" ||
    token === "\n" ||
    token === "(" ||
    token === ")" ||
    token === "$("
  );
}

function shellFunctionName(raw: string): string | null {
  const value = unquote(raw);
  if (!value || /\s/.test(value) || /[;|&()<>]/.test(value)) return null;
  if (
    value === "if" ||
    value === "then" ||
    value === "elif" ||
    value === "else" ||
    value === "fi" ||
    value === "time" ||
    value === "for" ||
    value === "in" ||
    value === "until" ||
    value === "while" ||
    value === "do" ||
    value === "done" ||
    value === "case" ||
    value === "esac" ||
    value === "coproc" ||
    value === "select" ||
    value === "function" ||
    value === "{" ||
    value === "}" ||
    value === "!"
  ) {
    return null;
  }
  return value;
}

function parseShellFunctionDefinition(
  tokens: readonly string[],
  startIdx: number,
): { name: string; bodyTokens: string[]; endIdx: number } | null {
  let idx = startIdx;
  let name: string | null = null;
  if (tokens[idx] === "function") {
    idx++;
    if (idx >= tokens.length) return null;
    name = shellFunctionName(tokens[idx]!);
    if (!name) return null;
    idx++;
    if (tokens[idx] === "(" && tokens[idx + 1] === ")") idx += 2;
  } else {
    name = shellFunctionName(tokens[idx] ?? "");
    if (!name) return null;
    if (tokens[idx + 1] !== "(" || tokens[idx + 2] !== ")") return null;
    idx += 3;
  }

  while (tokens[idx] === "\n") idx++;
  if (tokens[idx] === "(") {
    let parenDepth = 0;
    const caseDepths: number[] = [];
    for (let j = idx; j < tokens.length; j++) {
      const token = tokens[j]!;
      if (token === "case") {
        caseDepths.push(parenDepth);
        continue;
      }
      if (token === "esac") {
        caseDepths.pop();
        continue;
      }
      if (token === "(" || token === "$(") {
        parenDepth++;
        continue;
      }
      if (token !== ")") continue;
      if (caseDepths[caseDepths.length - 1] !== parenDepth) parenDepth--;
      if (parenDepth === 0) {
        return {
          name,
          bodyTokens: tokens.slice(idx, j + 1),
          endIdx: j + 1,
        };
      }
    }
    return null;
  }
  if (tokens[idx] !== "{") return null;
  let braceDepth = 0;
  for (let j = idx; j < tokens.length; j++) {
    if (tokens[j] === "{") braceDepth++;
    if (tokens[j] !== "}") continue;
    braceDepth--;
    if (braceDepth === 0) {
      return {
        name,
        bodyTokens: tokens.slice(idx + 1, j),
        endIdx: j + 1,
      };
    }
  }
  return null;
}

function shellTokensAllowCommandStart(tokens: readonly string[]): boolean {
  return tokens.every((raw) => {
    const value = unquote(raw);
    return (
      raw === "!" ||
      raw === "{" ||
      raw === "}" ||
      SHELL_CONTROL_PREFIX_WORDS.has(value)
    );
  });
}

function skipCommandSubstitutionTokens(
  tokens: readonly string[],
  startIdx: number,
): number {
  let depth = 1;
  const caseDepths: number[] = [];
  for (let idx = startIdx + 1; idx < tokens.length; idx++) {
    const token = tokens[idx]!;
    if (token === "case") {
      caseDepths.push(depth);
      continue;
    }
    if (token === "esac") {
      caseDepths.pop();
      continue;
    }
    if (token === "$(" || token === "(") {
      depth++;
      continue;
    }
    if (token === ")") {
      if (caseDepths[caseDepths.length - 1] !== depth) depth--;
      if (depth === 0) return idx + 1;
    }
  }
  return tokens.length;
}

type ShellControlFrame = {
  kind: "if" | "loop" | "case";
  body: boolean;
  bodyMode: ShellMutationMode;
  conditionStatus?: boolean | null;
  elifSeen?: boolean;
};

function shellSegmentWords(seg: readonly string[]): ShellWord[] {
  const words: ShellWord[] = [];
  let idx = 0;
  while (idx < seg.length) {
    const redirLen = redirectionTokenLength(seg, idx);
    if (redirLen > 0) {
      idx += redirLen;
      continue;
    }
    const raw = seg[idx]!;
    words.push({ raw, value: unquote(raw) });
    idx++;
  }
  return words;
}

function controlKeywordOfSegment(seg: readonly string[]): string | null {
  for (const word of shellSegmentWords(seg)) {
    if (word.value === "!" || word.value === "{" || word.value === "}") continue;
    return word.value;
  }
  return null;
}

function staticShellSegmentStatus(seg: readonly string[]): boolean | null {
  const words = shellSegmentWords(seg);
  let idx = 0;
  while (idx < words.length && scanShellAssignmentPrefix(words[idx]!.raw)) idx++;
  while (idx < words.length && SHELL_CONTROL_PREFIX_WORDS.has(words[idx]!.value)) idx++;
  if (idx >= words.length) return null;
  const cmd = shellCommandBasename(words[idx]!.value);
  const argCount = words.length - idx - 1;
  if ((cmd === "true" || cmd === ":") && argCount === 0) return true;
  if (cmd === "false" && argCount === 0) return false;
  return null;
}

function updateControlFramesBeforeSegment(
  keyword: string | null,
  frames: ShellControlFrame[],
  lastCommandStatus: boolean | null,
): void {
  if (keyword === "if") {
    frames.push({ kind: "if", body: false, bodyMode: "possible" });
    return;
  }
  if (keyword === "while" || keyword === "until" || keyword === "for" || keyword === "select") {
    frames.push({ kind: "loop", body: false, bodyMode: "possible" });
    return;
  }
  if (keyword === "case") {
    frames.push({ kind: "case", body: true, bodyMode: "possible" });
    return;
  }
  const top = frames[frames.length - 1];
  if (!top) return;
  if (keyword === "then" && top.kind === "if") {
    top.body = true;
    if (!top.elifSeen) top.conditionStatus = lastCommandStatus;
    top.bodyMode = top.elifSeen
      ? "possible"
      : lastCommandStatus === false
        ? "impossible"
        : lastCommandStatus === true
          ? "definite"
          : "possible";
  }
  if (keyword === "else" && top.kind === "if") {
    top.body = true;
    top.bodyMode = top.elifSeen
      ? "possible"
      : top.conditionStatus === true
        ? "impossible"
        : top.conditionStatus === false
          ? "definite"
          : "possible";
  }
  if (keyword === "elif" && top.kind === "if") {
    top.elifSeen = true;
    top.body = true;
    top.bodyMode = "possible";
  }
  if (keyword === "do" && top.kind === "loop") {
    top.body = true;
    top.bodyMode = "possible";
  }
}

function popControlFrame(frames: ShellControlFrame[], kind: ShellControlFrame["kind"]): void {
  for (let idx = frames.length - 1; idx >= 0; idx--) {
    if (frames[idx]!.kind === kind) {
      frames.splice(idx, 1);
      return;
    }
  }
}

function updateControlFramesAfterSegment(
  keyword: string | null,
  frames: ShellControlFrame[],
): void {
  if (keyword === "fi") popControlFrame(frames, "if");
  else if (keyword === "done") popControlFrame(frames, "loop");
  else if (keyword === "esac") popControlFrame(frames, "case");
}

function analyzeShellTokenProgram(
  tokens: readonly string[],
  depth: number,
  inheritedOperations: readonly EnvOperation[],
  shellState: ShellExecutionState,
  initialMutationMode: ShellMutationMode = "definite",
): BypassDetection {
  if (depth > MAX_SHELL_ANALYSIS_DEPTH) return DEPTH_LIMIT_BYPASS;
  let idx = 0;
  let curr: string[] = [];
  let previousSeparator = "";
  let activeState = shellState;
  const subshellStates: ShellExecutionState[] = [];
  const caseDepths: number[] = [];
  const controlFrames: ShellControlFrame[] = [];
  let connectorMutationMode: ShellMutationMode = "definite";
  let lastCommandStatus: boolean | null = null;

  const currentMutationMode = (): ShellMutationMode => {
    if (initialMutationMode === "impossible" || connectorMutationMode === "impossible") {
      return "impossible";
    }
    let controlMode: ShellMutationMode = "definite";
    for (const frame of controlFrames) {
      if (!frame.body) continue;
      if (frame.bodyMode === "impossible") return "impossible";
      if (frame.bodyMode === "possible") controlMode = "possible";
    }
    if (
      initialMutationMode === "possible" ||
      connectorMutationMode === "possible" ||
      controlMode === "possible"
    ) {
      return "possible";
    }
    return "definite";
  };

  const flushSegment = (isolateState: boolean): BypassDetection => {
    if (curr.length === 0) return NO_BYPASS;
    const keyword = controlKeywordOfSegment(curr);
    updateControlFramesBeforeSegment(keyword, controlFrames, lastCommandStatus);
    const segmentState = isolateState ? cloneShellExecutionState(activeState) : activeState;
    const mutationMode = isolateState ? "definite" : currentMutationMode();
    const hit = analyzeShellSegment(
      curr,
      depth,
      inheritedOperations,
      segmentState,
      mutationMode,
    );
    const segmentStatus = staticShellSegmentStatus(curr);
    if (mutationMode === "definite") {
      lastCommandStatus = segmentStatus;
    } else if (mutationMode === "possible" && segmentStatus !== lastCommandStatus) {
      lastCommandStatus = null;
    }
    updateControlFramesAfterSegment(keyword, controlFrames);
    curr = [];
    return hit;
  };

  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (token === "$(") {
      curr = [];
      idx = skipCommandSubstitutionTokens(tokens, idx);
      previousSeparator = "";
      continue;
    }
    if (token === "(") {
      const hit = flushSegment(false);
      if (hit.bypassed) return hit;
      subshellStates.push(activeState);
      activeState = cloneShellExecutionState(activeState);
      previousSeparator = token;
      idx++;
      continue;
    }
    if (token === ")") {
      const closesCasePattern = caseDepths[caseDepths.length - 1] === subshellStates.length;
      const hit = flushSegment(previousSeparator === "|");
      if (hit.bypassed) return hit;
      if (!closesCasePattern && subshellStates.length > 0) {
        activeState = subshellStates.pop()!;
      }
      previousSeparator = token;
      idx++;
      continue;
    }
    if (isShellProgramSeparator(token)) {
      const isolateState =
        token === "|" || token === "&" || previousSeparator === "|";
      const hit = flushSegment(isolateState);
      if (hit.bypassed) return hit;
      if (token === "&&") {
        connectorMutationMode =
          lastCommandStatus === false
            ? "impossible"
            : lastCommandStatus === true
              ? "definite"
              : "possible";
      } else if (token === "||") {
        connectorMutationMode =
          lastCommandStatus === true
            ? "impossible"
            : lastCommandStatus === false
              ? "definite"
              : "possible";
      } else if (token === ";" || token === "\n" || token === ")" || token === "(") {
        connectorMutationMode = "definite";
      } else if (token === "|" || token === "&") {
        connectorMutationMode = "definite";
      }
      previousSeparator = token;
      idx++;
      continue;
    }

    const definition = parseShellFunctionDefinition(tokens, idx);
    if (definition && shellTokensAllowCommandStart(curr)) {
      curr = [];
      const definitionMutationMode = currentMutationMode();
      if (definitionMutationMode !== "impossible") {
        activeState.functions.set(definition.name, {
          bodyTokens: definition.bodyTokens,
          conditionalDefinition: definitionMutationMode === "possible",
        });
      }
      const definitionState = cloneShellExecutionState(activeState);
      const definitionHit = analyzeWithShellInvocationScope(
        definitionState,
        [],
        "function",
        () =>
          analyzeShellTokenProgram(
            definition.bodyTokens,
            depth + 1,
            inheritedOperations,
            definitionState,
          ),
      );
      if (definitionHit.bypassed) return definitionHit;
      idx = definition.endIdx;
      previousSeparator = "";
      continue;
    }

    if (shellTokensAllowCommandStart(curr)) {
      if (token === "case") caseDepths.push(subshellStates.length);
      if (token === "esac") caseDepths.pop();
    }
    curr.push(token);
    idx++;
  }

  return flushSegment(previousSeparator === "|");
}

function analyzeShellExpansionMarkers(
  seg: readonly string[],
  depth: number,
  inheritedOperations: readonly EnvOperation[],
  shellState?: ShellExecutionState,
  assignmentOnly = false,
): BypassDetection {
  if (!shellState) return NO_BYPASS;
  const markerRe = /\x00([SH])(\d+)\x00/g;
  const seen = new Set<string>();
  const expansionState = assignmentOnly
    ? cloneShellExecutionState(shellState)
    : shellState;
  for (const token of seg) {
    for (const match of token.matchAll(markerRe)) {
      const kind = match[1]!;
      const index = Number(match[2]!);
      const key = `${kind}${index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry =
        kind === "S"
          ? expansionState.expansions.substitutions[index]
          : expansionState.expansions.heredocs[index];
      if (!entry) continue;
      for (const source of entry.sources) {
        const hit = analyzeShellSource(
          source,
          depth + 1,
          inheritedOperations,
          cloneShellExecutionState(expansionState),
        );
        if (hit.bypassed) return hit;
      }
    }
    if (assignmentOnly) {
      const assignment = scanShellAssignmentPrefix(token);
      if (assignment) applyShellAssignmentToState(expansionState, assignment);
    }
  }
  return NO_BYPASS;
}

function analyzeShellSegment(
  seg: readonly string[],
  depth: number,
  inheritedOperations: readonly EnvOperation[],
  shellState?: ShellExecutionState,
  mutationMode: ShellMutationMode = "definite",
): BypassDetection {
  const words: ShellWord[] = [];
  let idx = 0;
  while (idx < seg.length) {
    const redirLen = redirectionTokenLength(seg, idx);
    if (redirLen > 0) {
      idx += redirLen;
      continue;
    }
    const raw = seg[idx]!;
    words.push({ raw, value: unquote(raw) });
    idx++;
  }
  const assignmentOnly =
    words.length > 0 && words.every((word) => scanShellAssignmentPrefix(word.raw));
  const expansionHit = analyzeShellExpansionMarkers(
    seg,
    depth,
    inheritedOperations,
    shellState,
    assignmentOnly,
  );
  if (expansionHit.bypassed) return expansionHit;
  return analyzeCommandWords(
    words,
    depth,
    true,
    inheritedOperations,
    shellState,
    mutationMode,
  );
}

function analyzeShellSource(
  rawCommand: string,
  depth: number,
  inheritedOperations: readonly EnvOperation[] = [],
  shellState?: ShellExecutionState,
  initialMutationMode: ShellMutationMode = "definite",
): BypassDetection {
  if (!rawCommand) return NO_BYPASS;
  if (depth > MAX_SHELL_ANALYSIS_DEPTH) return DEPTH_LIMIT_BYPASS;
  const state = shellState ?? createShellExecutionState();
  const stripped = stripHeredocsForAnalysis(rawCommand, state.expansions);
  const collapsed = collapseShellContinuations(stripped);
  const tokens = tokenizeShell(maskExecutableSubstitutions(collapsed, state.expansions));
  return analyzeShellTokenProgram(
    tokens,
    depth,
    inheritedOperations,
    state,
    initialMutationMode,
  );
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

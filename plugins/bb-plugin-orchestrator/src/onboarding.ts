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

function scanHeredocOpeners(line: string): HeredocSpec[] {
  const found: HeredocSpec[] = [];
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (quote) {
      if (quote === '"' && c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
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

    let delimiter = "";
    let delimiterQuoted = false;
    let delimiterQuote: "'" | '"' | null = null;
    while (j < line.length) {
      const ch = line[j]!;
      if (delimiterQuote) {
        if (ch === delimiterQuote) {
          delimiterQuote = null;
        } else {
          delimiter += ch;
        }
        j++;
        continue;
      }
      if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
        break;
      }
      if (ch === "'" || ch === '"') {
        delimiterQuoted = true;
        delimiterQuote = ch;
        j++;
        continue;
      }
      if (ch === "\\" && j + 1 < line.length) {
        delimiterQuoted = true;
        delimiter += line[j + 1]!;
        j += 2;
        continue;
      }
      delimiter += ch;
      j++;
    }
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

function readLogicalShellLine(lines: string[], startIdx: number): LogicalShellLine {
  let text = "";
  let quote: "'" | '"' | null = null;

  for (let lineIdx = startIdx; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    let i = 0;
    let trailingEscape = false;
    while (i < line.length) {
      const ch = line[i]!;
      if (quote === "'") {
        text += ch;
        if (ch === "'") quote = null;
        i++;
        continue;
      }
      if (quote === '"') {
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
      if (ch === "'" || ch === '"') {
        quote = ch;
        text += ch;
        i++;
        continue;
      }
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

/** Remove shell line continuations outside single quotes. */
function collapseShellContinuations(input: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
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
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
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
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Tokenize shell input into words, quotes, and command separators. */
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
    while (i < n && !/\s/.test(s[i]!) && s[i] !== ";" && s[i] !== "|" && s[i] !== "&" && s[i] !== "(" && s[i] !== ")") {
      if (s.slice(i, i + 2) === "&&" || s.slice(i, i + 2) === "||" || s.slice(i, i + 2) === "$(") {
        break;
      }
      if (s[i] === "'" || s[i] === '"') {
        const q = s[i]!;
        i++;
        while (i < n) {
          if (s[i] === "\\" && q === '"') {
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
    if (ch !== "'" && ch !== '"') {
      out += ch;
      i++;
      continue;
    }

    const quote = ch;
    i++;
    let closed = false;
    while (i < tok.length) {
      const inner = tok[i]!;
      if (inner === quote) {
        closed = true;
        i++;
        break;
      }
      if (quote === '"' && inner === "\\" && i + 1 < tok.length) {
        const next = tok[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
        } else {
          out += inner + next;
        }
        i += 2;
        continue;
      }
      out += inner;
      i++;
    }
    if (!closed) return tok;
  }
  return out;
}

/**
 * Detect shell commands executed by a coordinator (`role = orchestrator`) that
 * bypass `bb orchestrator release` (e.g. `gh pr merge`, `gh api .../pulls/N/merge`,
 * `git push --no-verify`, or `git -c core.hooksPath=...`).
 */
export function detectCoordinatorBypassCommand(
  rawCommand: string,
): { bypassed: true; rule: string } | { bypassed: false } {
  if (!rawCommand) return { bypassed: false };
  const stripped = stripHeredocs(rawCommand);
  const tokens = tokenizeShell(collapseShellContinuations(stripped));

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
    let idx = 0;
    while (idx < seg.length) {
      const tok = unquote(seg[idx]!);
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx++;
        continue;
      }
      if (tok === "env" || tok === "command") {
        idx++;
        while (idx < seg.length && unquote(seg[idx]!).startsWith("-")) {
          idx++;
        }
        continue;
      }
      break;
    }
    if (idx >= seg.length) continue;

    const cmd = unquote(seg[idx]!);
    idx++;
    if (cmd !== "git" && cmd !== "gh") {
      continue;
    }

    const args: string[] = [];
    while (idx < seg.length) {
      const rawArg = seg[idx]!;
      const arg = unquote(rawArg);
      if (arg === "-m" || arg === "--message" || arg === "-b" || arg === "--body") {
        idx += 2; // skip flag and message value
        continue;
      }
      if (arg.startsWith("--message=") || arg.startsWith("--body=")) {
        idx++;
        continue;
      }
      if (arg.startsWith("-m") && arg.length > 2 && !arg.startsWith("-m=")) {
        idx++;
        continue;
      }
      if (/^-[a-zA-Z]*m$/.test(unquote(rawArg))) {
        idx += 2;
        args.push(unquote(rawArg));
        continue;
      }
      args.push(arg);
      idx++;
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
    } else if (cmd === "git") {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-c" && i + 1 < args.length) {
          if (/^core\.hooksPath\s*=/i.test(args[i + 1]!)) {
            return { bypassed: true, rule: "git-hooks-override" };
          }
        }
        if (/^-c\s*core\.hooksPath\s*=/i.test(args[i]!)) {
          return { bypassed: true, rule: "git-hooks-override" };
        }
      }

      let subcmd: string | null = null;
      let subcmdIdx = -1;
      let i = 0;
      while (i < args.length) {
        const a = args[i]!;
        if (a === "-C" || a === "-c") {
          i += 2;
          continue;
        }
        if (a.startsWith("-C") || a.startsWith("-c")) {
          i += 1;
          continue;
        }
        if (
          a.startsWith("--git-dir") ||
          a.startsWith("--work-tree") ||
          a.startsWith("--namespace")
        ) {
          i += 1;
          continue;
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
    }
  }

  return { bypassed: false };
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

/**
 * Zero-Leak §3.2 п.3 (PLUG-460): `touchesConfidentialPaths` over every
 * work and target path of a task — `--attach`, the stored task paths and
 * the files changed on the task branch (`git diff --name-only <base>
 * <head>` from the exact task base, or the `release-audit` range).
 *
 * Fail-closed: with a non-empty `confidentialPaths`, a declared branch or
 * range whose diff cannot be read counts as a confidential touch.
 */
import type { CmdRunner } from "./cmd.js";
import { matchesConfidentialPaths } from "./zero-leak-gate.js";
import { normalizeGlob } from "./zero-leak-glob.js";

const GIT_TIMEOUT_MS = 30_000;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,250}$/;

/** One diff of a task: `head` is the task branch tip (or the range end),
 * `base` the exact task base (or range start). Without `base` the base is
 * `merge-base origin/<defaultBranch> <head>`. */
export interface TaskDiffSource {
  repoRoot?: string | null;
  base?: string | null;
  head?: string | null;
  /** `origin/<defaultBranch>` override; `origin/HEAD` (then main/master)
   * is resolved otherwise. */
  defaultBranch?: string | null;
}

/** The diff sources of one task: the exact declared range `<base> <head>`
 * (spec_review `baseSha..headSha`, an explicit `--base-sha/--head-sha`)
 * and, when the task branch tip differs from that range end (or no range
 * is declared), the task branch against `merge-base origin/<default>`.
 * With both bounds the exact range is always diffed — a head already
 * merged into `origin/<default>` must not hide a confidential change. */
export function taskDiffSourcesFor(args: {
  repoRoot?: string | null;
  base?: string | null;
  head?: string | null;
  /** The task branch tip (`continue_from` / `--from` / last result). */
  taskHead?: string | null;
  defaultBranch?: string | null;
}): TaskDiffSource[] {
  const clean = (v: string | null | undefined) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const base = clean(args.base);
  const taskHead = clean(args.taskHead);
  const head = clean(args.head) ?? taskHead;
  if (!head) return [];
  const repoRoot = args.repoRoot ?? null;
  const defaultBranch = args.defaultBranch ?? null;
  const sources: TaskDiffSource[] = [{ repoRoot, base, head, defaultBranch }];
  if (taskHead && taskHead !== head) sources.push({ repoRoot, base: null, head: taskHead, defaultBranch });
  return sources;
}

export interface TouchInput {
  confidentialPaths: readonly string[] | null | undefined;
  /** `--attach` and the stored task paths. */
  paths?: readonly string[];
  /** A touch already recorded for the task (kept: fail-closed). */
  storedTouch?: boolean;
  diffs?: readonly (TaskDiffSource | null | undefined)[];
  cmd?: CmdRunner;
}

const validRef = (ref: string | null | undefined): ref is string =>
  typeof ref === "string" && REF_RE.test(ref) && !ref.includes("..") && !ref.startsWith("-");

async function gitOut(cmd: CmdRunner, repoRoot: string, args: string[]): Promise<string | null> {
  const res = await cmd.run("git", ["-C", repoRoot, ...args], { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
  return res.exitCode === 0 ? res.stdout : null;
}

async function defaultBaseRef(
  cmd: CmdRunner,
  repoRoot: string,
  defaultBranch: string | null | undefined,
): Promise<string | null> {
  const candidates: string[] = [];
  if (validRef(defaultBranch)) {
    candidates.push(defaultBranch.startsWith("origin/") ? defaultBranch : `origin/${defaultBranch}`);
  } else {
    const sym = (await gitOut(cmd, repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]))?.trim();
    if (sym && validRef(sym)) candidates.push(sym);
    candidates.push("origin/main", "origin/master");
  }
  for (const ref of candidates) {
    const ok = await gitOut(cmd, repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (ok?.trim()) return ref;
  }
  return null;
}

/** Changed paths of one task diff, or `null` when it cannot be read. */
export async function taskDiffPaths(
  cmd: CmdRunner | undefined,
  source: TaskDiffSource,
): Promise<string[] | null> {
  if (!cmd || !source.repoRoot || !validRef(source.head)) return null;
  try {
    let base = source.base;
    if (!base) {
      const ref = await defaultBaseRef(cmd, source.repoRoot, source.defaultBranch);
      if (!ref) return null;
      base = (await gitOut(cmd, source.repoRoot, ["merge-base", ref, source.head]))?.trim() || null;
    }
    if (!validRef(base)) return null;
    const out = await gitOut(cmd, source.repoRoot, [
      "diff", "--name-only", "--no-renames", "-z", base, source.head, "--",
    ]);
    if (out === null) return null;
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

/** §3.2 п.3: does any task path — declared, stored or changed on the task
 * branch — hit the CURRENT `confidentialPaths`? */
export async function resolveTouchesConfidentialPaths(input: TouchInput): Promise<boolean> {
  const patterns = (input.confidentialPaths ?? []).filter(
    (p) => typeof p === "string" && normalizeGlob(p).length > 0,
  );
  if (!patterns.length) return false;
  if (input.storedTouch === true) return true;
  if (matchesConfidentialPaths(input.paths ?? [], patterns)) return true;
  for (const source of input.diffs ?? []) {
    if (!source || !source.head) continue;
    const changed = await taskDiffPaths(input.cmd, source);
    if (changed === null) return true; // declared branch/range, unreadable diff
    if (matchesConfidentialPaths(changed, patterns)) return true;
  }
  return false;
}

/** The task diffs read ahead of a final policy read (so the policy read,
 * the gate decision and the refusal stay in one turn). */
export interface CollectedTaskDiffs {
  /** A branch/range was declared for the task. */
  declared: boolean;
  /** The diffs were not read (no `confidentialPaths` at collection time). */
  skipped: boolean;
  /** A declared diff could not be read. */
  unreadable: boolean;
  paths: string[];
}

export async function collectTaskDiffs(
  cmd: CmdRunner | undefined,
  diffs: readonly (TaskDiffSource | null | undefined)[],
  opts: { skip?: boolean } = {},
): Promise<CollectedTaskDiffs> {
  const declared = diffs.filter((d): d is TaskDiffSource => Boolean(d?.head));
  if (!declared.length) return { declared: false, skipped: false, unreadable: false, paths: [] };
  if (opts.skip) return { declared: true, skipped: true, unreadable: false, paths: [] };
  const paths: string[] = [];
  for (const source of declared) {
    const changed = await taskDiffPaths(cmd, source);
    if (changed === null) return { declared: true, skipped: false, unreadable: true, paths };
    paths.push(...changed);
  }
  return { declared: true, skipped: false, unreadable: false, paths };
}

/** The synchronous half: the touch under the policy read right before the
 * gate. A declared diff that was skipped or unreadable is a touch as soon
 * as `confidentialPaths` is non-empty (fail-closed). */
export function touchesFromCollected(
  collected: CollectedTaskDiffs,
  input: Pick<TouchInput, "confidentialPaths" | "paths" | "storedTouch">,
): boolean {
  const patterns = (input.confidentialPaths ?? []).filter(
    (p) => typeof p === "string" && normalizeGlob(p).length > 0,
  );
  if (!patterns.length) return false;
  if (input.storedTouch === true) return true;
  if (matchesConfidentialPaths(input.paths ?? [], patterns)) return true;
  if (collected.declared && (collected.skipped || collected.unreadable)) return true;
  return matchesConfidentialPaths(collected.paths, patterns);
}

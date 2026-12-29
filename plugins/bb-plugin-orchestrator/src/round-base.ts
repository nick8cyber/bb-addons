/**
 * §50 (r34.78, PLUG-608): a round result is accepted only when it contains
 * the base the round was dispatched on. The base has one reader
 * (`continueBaseRef`), one resolver (`resolveContinueBase`) and one check
 * (`resultContainsBase`), shared by the local probe (`probeRoundResult`) and
 * the remote quarantine pull (`pullRemoteDelegationIntoQuarantine`).
 */
import { attachContinueBase } from "./zero-leak-gate.js";
import type { DelegationRow } from "./store.js";

export interface GitResult {
  /** `null` or any code other than 0/1 — git itself did not answer. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Non-throwing git bound to one repository: the exit code is the answer. */
export type GitResultRunner = (args: string[]) => Promise<GitResult>;

export type BaseContainment = "contained" | "missing" | "unknown";

/** The base of a round as its result snapshot saw it. */
export interface RoundBaseCheck {
  /** The base as stored: a full SHA or the ref the caller typed. */
  ref: string;
  /** Full SHA of the base; null when the ref did not resolve. */
  sha: string | null;
  state: BaseContainment;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
/** `HEAD`, `@` and everything derived from them (`HEAD~1`, `@{1}`, …). */
const CURRENT_TIP_REF_RE = /^(?:HEAD|@)(?:$|[~^@{:])/;

/** §50.1 п.3: the pinned SHA outranks `continue_from` everywhere. */
export function continueBaseRef(
  row: Pick<DelegationRow, "attach" | "continue_from">,
): string | null {
  return attachContinueBase(row.attach) ?? (row.continue_from?.trim() || null);
}

const runSafe = async (run: GitResultRunner, args: string[]): Promise<GitResult> => {
  try {
    return await run(args);
  } catch (e) {
    return { exitCode: null, stdout: "", stderr: e instanceof Error ? e.message : String(e) };
  }
};

/**
 * §50.1 п.5: the full SHA of a base ref, or null when it is not determined.
 * Refs relative to the current tip never resolve here: by the end of the
 * round they already name another commit.
 */
export async function resolveContinueBase(
  run: GitResultRunner,
  ref: string,
): Promise<string | null> {
  const name = ref.trim();
  if (FULL_SHA_RE.test(name)) return name.toLowerCase();
  if (!name || name.startsWith("-") || CURRENT_TIP_REF_RE.test(name)) return null;
  const res = await runSafe(run, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
  const sha = res.stdout.trim();
  return res.exitCode === 0 && FULL_SHA_RE.test(sha) ? sha : null;
}

/**
 * §50.2 п.1: does `resultSha` contain `base` (an ancestor or the same
 * commit)? `resultSha` must exist in the repository — the caller checks it.
 */
export async function resultContainsBase(
  run: GitResultRunner,
  base: string,
  resultSha: string,
): Promise<BaseContainment> {
  if (CURRENT_TIP_REF_RE.test(base)) return "unknown";
  const exists = await runSafe(run, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (exists.exitCode !== 0) {
    return exists.exitCode === 1 && FULL_SHA_RE.test(base) ? "missing" : "unknown";
  }
  const ancestor = await runSafe(run, ["merge-base", "--is-ancestor", base, resultSha]);
  if (ancestor.exitCode === 0) return "contained";
  return ancestor.exitCode === 1 ? "missing" : "unknown";
}

/** Resolve the stored base and check the result against it. */
export async function checkRoundBase(
  run: GitResultRunner,
  ref: string,
  resultSha: string,
): Promise<RoundBaseCheck> {
  const sha = await resolveContinueBase(run, ref);
  return {
    ref,
    sha,
    state: sha ? await resultContainsBase(run, sha, resultSha) : "unknown",
  };
}

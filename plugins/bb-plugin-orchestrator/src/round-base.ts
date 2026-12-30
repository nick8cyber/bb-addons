/**
 * §50 (r34.78, PLUG-608): a round result is accepted only when it contains
 * the base the round was dispatched on. The base has one reader
 * (`continueBaseRef`), one resolver (`resolveContinueBase`) and one check
 * (`resultContainsBase`), shared by the local probe (`probeRoundResult`) and
 * the remote quarantine pull (`pullRemoteDelegationIntoQuarantine`).
 */
import { attachContinueBase } from "./zero-leak-gate.js";
import { isCodePath } from "./spec-gate.js";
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

export interface SpecRoundOwnCodeLog {
  info?(message: string): void;
  warn?(message: string): void;
}

export interface SpecRoundOwnCodeInput {
  run: GitResultRunner;
  start: string | null;
  head: string;
  targetBranch: string;
  fetchTarget: () => Promise<GitResult>;
  log?: SpecRoundOwnCodeLog;
  delegationId?: number;
}

export interface SpecRoundOwnCodeResult {
  checked: boolean;
  codePaths: string[];
}

const parseNullPaths = (stdout: string): string[] =>
  stdout.split("\0").filter((p) => p.length > 0);

const parseShaLines = (stdout: string): string[] =>
  stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => FULL_SHA_RE.test(line))
    .map((line) => line.toLowerCase());

async function runSafeFetch(fetchTarget: () => Promise<GitResult>): Promise<GitResult> {
  try {
    return await fetchTarget();
  } catch (e) {
    return {
      exitCode: null,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
    };
  }
}

async function resolveCommitSha(
  run: GitResultRunner,
  ref: string,
): Promise<string | null> {
  const trimmed = ref.trim();
  if (FULL_SHA_RE.test(trimmed)) return trimmed.toLowerCase();
  if (!trimmed) return null;
  const res = await runSafe(run, ["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`]);
  const sha = res.stdout.trim();
  return res.exitCode === 0 && FULL_SHA_RE.test(sha) ? sha.toLowerCase() : null;
}

async function readTreeEntries(
  run: GitResultRunner,
  treeish: string,
  paths: readonly string[],
): Promise<Map<string, string> | null> {
  const entries = new Map<string, string>();
  const BATCH = 200;
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH).map((p) => `:(literal)${p}`);
    const res = await runSafe(run, ["ls-tree", "-z", treeish, "--", ...batch]);
    if (res.exitCode !== 0) return null;
    for (const rec of res.stdout.split("\0")) {
      if (!rec) continue;
      const tab = rec.indexOf("\t");
      if (tab < 0) continue;
      entries.set(rec.slice(tab + 1), rec.slice(0, tab));
    }
  }
  return entries;
}

/**
 * §56.2 (r34.84, PLUG-579): code paths authored by the spec writer, excluding
 * files that came cleanly from `origin/<targetBranch>`.
 *
 * Fail-closed: any reconciliation failure after step 1 falls back to the
 * step-1 code list (with a warning in `log`); any failure at step 7 keeps all
 * step-6 candidates.
 */
export async function specRoundOwnCode(
  input: SpecRoundOwnCodeInput,
): Promise<SpecRoundOwnCodeResult> {
  const { run, log } = input;
  const cleanTarget =
    (input.targetBranch?.trim() || "main").replace(/^origin\//, "").trim() || "main";
  const logTag =
    input.delegationId !== undefined
      ? `orchestrator: spec round #${input.delegationId}`
      : "orchestrator: spec round";
  const startRef = input.start?.trim() || null;

  // Step 1: §35.8 п.6 list with `--no-renames -z` (§56.2 п.1).
  // Failure here behaves as before: the round is not rejected (§56.2 п.6).
  const files = new Set<string>();
  if (startRef) {
    const diffRes = await runSafe(run, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${startRef}..${input.head}`,
    ]);
    const logRes = await runSafe(run, [
      "log",
      "--no-merges",
      "--name-only",
      "--pretty=format:",
      "--no-renames",
      "-z",
      `${startRef}..${input.head}`,
    ]);
    if (diffRes.exitCode !== 0 || logRes.exitCode !== 0) {
      log?.warn?.(
        `${logTag}: step 1 failed (diff=${String(diffRes.exitCode)}, log=${String(logRes.exitCode)})`,
      );
      return { checked: false, codePaths: [] };
    }
    for (const p of parseNullPaths(diffRes.stdout)) files.add(p);
    for (const p of parseNullPaths(logRes.stdout)) files.add(p);
  } else {
    const dtRes = await runSafe(run, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "-r",
      "-z",
      input.head,
    ]);
    if (dtRes.exitCode !== 0) {
      log?.warn?.(`${logTag}: step 1 diff-tree failed (exit=${String(dtRes.exitCode)})`);
      return { checked: false, codePaths: [] };
    }
    for (const p of parseNullPaths(dtRes.stdout)) files.add(p);
  }

  const suspects = [...files].filter((p) => isCodePath(p));
  if (suspects.length === 0) {
    return { checked: true, codePaths: [] };
  }

  // Step 2: fetch `origin/<target>` once, then read `T` once.
  const fetchRes = await runSafeFetch(input.fetchTarget);
  if (fetchRes.exitCode !== 0) {
    log?.warn?.(
      `${logTag}: fetch origin/${cleanTarget} failed (exit=${String(fetchRes.exitCode)}): ${
        fetchRes.stderr.trim() || "error"
      }`,
    );
  }

  const targetRef = `refs/remotes/origin/${cleanTarget}`;
  const targetSha = await resolveCommitSha(run, targetRef);
  if (!targetSha) {
    log?.warn?.(`${logTag}: ${targetRef} unavailable — falling back to step 1 list`);
    return { checked: true, codePaths: suspects };
  }

  const headSha = await resolveCommitSha(run, input.head);
  if (!headSha) {
    log?.warn?.(`${logTag}: cannot resolve head ${input.head} — falling back to step 1 list`);
    return { checked: true, codePaths: suspects };
  }
  const startSha = startRef ? await resolveCommitSha(run, startRef) : null;
  if (startRef && !startSha) {
    log?.warn?.(`${logTag}: cannot resolve start ${startRef} — falling back to step 1 list`);
    return { checked: true, codePaths: suspects };
  }

  // Step 3: `M = git merge-base --all H T` — must be strictly one base.
  const mRes = await runSafe(run, ["merge-base", "--all", headSha, targetSha]);
  const mBases = mRes.exitCode === 0 ? parseShaLines(mRes.stdout) : [];
  if (mRes.exitCode !== 0 || mBases.length !== 1) {
    log?.warn?.(
      `${logTag}: merge-base --all H T failed or ambiguous (exit=${String(mRes.exitCode)}, count=${mBases.length}) — falling back to step 1 list`,
    );
    return { checked: true, codePaths: suspects };
  }
  const M = mBases[0]!;

  // Step 4: if `S` is absent or an ancestor of `T`, `S := M`.
  let effectiveS = M;
  if (startSha) {
    const ancRes = await runSafe(run, ["merge-base", "--is-ancestor", startSha, targetSha]);
    if (ancRes.exitCode === 0) {
      effectiveS = M;
    } else if (ancRes.exitCode === 1) {
      effectiveS = startSha;
    } else {
      log?.warn?.(
        `${logTag}: merge-base --is-ancestor S T failed (exit=${String(ancRes.exitCode)}) — falling back to step 1 list`,
      );
      return { checked: true, codePaths: suspects };
    }
  }

  // Step 5: clean merge tree `E` and conflicts `K` of `S` and `M`.
  const mtRes = await runSafe(run, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    effectiveS,
    M,
  ]);
  if (mtRes.exitCode !== 0 && mtRes.exitCode !== 1) {
    log?.warn?.(
      `${logTag}: merge-tree failed (exit=${String(mtRes.exitCode)}): ${
        mtRes.stderr.trim() || "error"
      } — falling back to step 1 list`,
    );
    return { checked: true, codePaths: suspects };
  }
  const mtParts = mtRes.stdout.split("\0");
  const expectedTree = (mtParts[0] ?? "").trim();
  if (!FULL_SHA_RE.test(expectedTree)) {
    log?.warn?.(`${logTag}: merge-tree returned invalid tree OID — falling back to step 1 list`);
    return { checked: true, codePaths: suspects };
  }
  const conflictPaths: string[] = [];
  for (const p of mtParts.slice(1)) {
    if (!p) break;
    conflictPaths.push(p);
  }

  // Step 6: candidates — `isCodePath` over `K` and `git diff --name-only --no-renames -z E H`.
  const ehRes = await runSafe(run, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    expectedTree,
    headSha,
  ]);
  if (ehRes.exitCode !== 0) {
    log?.warn?.(
      `${logTag}: diff E H failed (exit=${String(ehRes.exitCode)}) — falling back to step 1 list`,
    );
    return { checked: true, codePaths: suspects };
  }
  const conflictCode = new Set(conflictPaths.filter((p) => isCodePath(p)));
  const diffCode = parseNullPaths(ehRes.stdout).filter((p) => isCodePath(p));
  const candidates = [...new Set([...conflictCode, ...diffCode])];
  if (candidates.length === 0) {
    log?.info?.(
      `${logTag}: ${suspects.length} code paths came from origin/${cleanTarget} @${targetSha.slice(0, 7)}`,
    );
    return { checked: true, codePaths: [] };
  }

  // Step 7: clear candidates (never `K`, §56.2 п.4) where `H == T` and `S == B`.
  // Failure or ambiguous `B` keeps all step-6 candidates (never falls back to step 1).
  const clearable = candidates.filter((p) => !conflictCode.has(p));
  if (clearable.length === 0) {
    return { checked: true, codePaths: candidates };
  }

  const bRes = await runSafe(run, ["merge-base", "--all", effectiveS, targetSha]);
  const bBases = bRes.exitCode === 0 ? parseShaLines(bRes.stdout) : [];
  if (bRes.exitCode !== 0 || bBases.length !== 1) {
    log?.warn?.(
      `${logTag}: merge-base --all S T failed or ambiguous (exit=${String(bRes.exitCode)}, count=${bBases.length}) — keeping all step 6 candidates`,
    );
    return { checked: true, codePaths: candidates };
  }
  const B = bBases[0]!;

  const entriesH = await readTreeEntries(run, headSha, clearable);
  const entriesT = entriesH ? await readTreeEntries(run, targetSha, clearable) : null;
  const entriesS =
    entriesH && entriesT && effectiveS !== B
      ? await readTreeEntries(run, effectiveS, clearable)
      : null;
  const entriesB =
    entriesH && entriesT && effectiveS !== B && entriesS
      ? await readTreeEntries(run, B, clearable)
      : null;
  if (!entriesH || !entriesT || (effectiveS !== B && (!entriesS || !entriesB))) {
    log?.warn?.(`${logTag}: ls-tree failed in step 7 — keeping all step 6 candidates`);
    return { checked: true, codePaths: candidates };
  }

  const removed = new Set<string>();
  for (const p of clearable) {
    const sameHT = entriesH.get(p) === entriesT.get(p);
    const sameSB = effectiveS === B ? true : entriesS!.get(p) === entriesB!.get(p);
    if (sameHT && sameSB) removed.add(p);
  }

  const remaining = candidates.filter((p) => !removed.has(p));
  if (remaining.length === 0) {
    log?.info?.(
      `${logTag}: ${suspects.length} code paths came from origin/${cleanTarget} @${targetSha.slice(0, 7)}`,
    );
  }
  return { checked: true, codePaths: remaining };
}

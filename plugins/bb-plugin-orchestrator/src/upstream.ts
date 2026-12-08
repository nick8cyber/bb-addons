/**
 * §5.6 (r34.1, PLUG-317): shared upstream-merge detection — used by the
 * coordinator watchdog's `reconcileUpstreamPass`/`reconcileHistoryOnce`,
 * by `merge --mark-merged` (§14) and by the `merged-upstream` release
 * path (release §2 п.0.2). A result counts as landed on
 * `origin/<targetBranch>` when either `result_sha` is an ancestor of it
 * or a trial `git merge-tree --write-tree` produces EXACTLY the target
 * tree (the squash-merge of several commits into one upstream commit).
 */
import { OrchestratorError } from "./errors.js";
import type { CmdRunner } from "./cmd.js";

export type ProbeRemoteEmptyResult =
  | { state: "empty" }
  | { state: "has-heads"; heads: string[] }
  | { state: "no-origin" }
  | { state: "unknown" };

/**
 * §37.1 (PLUG-478): determine whether `origin` is provably empty.
 * Fail-closed: any error, timeout (30s), or non-zero exit yields `unknown`,
 * never `empty`. Never leaks the `origin` URL.
 */
export async function probeRemoteEmpty(
  cmd: CmdRunner,
  repoRoot: string,
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cleanEnv?: boolean },
): Promise<ProbeRemoteEmptyResult> {
  const runGit = (args: string[], timeoutMs: number) =>
    cmd.run("git", ["-C", repoRoot, ...args], {
      timeoutMs,
      ...(opts?.cleanEnv
        ? { cleanEnv: true, env: opts.env }
        : { env: { GIT_TERMINAL_PROMPT: "0", ...opts?.env } }),
    });
  try {
    const urlRes = await runGit(["remote", "get-url", "origin"], 15_000);
    if (urlRes.timedOut || urlRes.exitCode === 127) {
      return { state: "unknown" };
    }
    if (urlRes.exitCode !== 0 || !urlRes.stdout.trim()) {
      const remRes = await runGit(["remote"], 15_000);
      if (remRes.timedOut || remRes.exitCode !== 0) {
        return { state: "unknown" };
      }
      const remotes = remRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      return remotes.includes("origin") ? { state: "unknown" } : { state: "no-origin" };
    }
    const lsRes = await runGit(
      ["ls-remote", "--heads", "origin"],
      opts?.timeoutMs ?? 30_000,
    );
    if (lsRes.timedOut || lsRes.exitCode !== 0) {
      return { state: "unknown" };
    }
    const lines = lsRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      return { state: "empty" };
    }
    const heads: string[] = [];
    for (const line of lines) {
      const tab = line.indexOf("\t");
      if (tab < 0) return { state: "unknown" };
      const ref = line.slice(tab + 1).trim();
      if (ref.startsWith("refs/heads/")) {
        heads.push(ref.slice("refs/heads/".length));
      } else if (ref) {
        heads.push(ref);
      }
    }
    return { state: "has-heads", heads };
  } catch {
    return { state: "unknown" };
  }
}

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** `git` inside a repo — never throws, mirrors `MergeGit`. */
export type UpstreamGit = (
  repo: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<GitResult>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * `git fetch origin <branch>` — one retry when the fetch lost a ref
 * lock race (`cannot lock ref`, `another process`), per spec §5.6.
 */
export async function fetchTargetBranch(
  git: UpstreamGit,
  repo: string,
  branch: string,
  opts?: { timeoutMs?: number },
): Promise<GitResult> {
  const run = () =>
    git(repo, ["fetch", "origin", branch], {
      timeoutMs: opts?.timeoutMs ?? 60_000,
    });
  const res = await run();
  if (res.exitCode === 0) return res;
  const out = `${res.stderr}\n${res.stdout}`;
  if (/cannot lock ref|lock ref|another process/i.test(out)) {
    return run();
  }
  return res;
}

/** True when `sha` exists in the repo's object store. */
export async function shaObjectExists(
  git: UpstreamGit,
  repo: string,
  sha: string,
): Promise<boolean> {
  const res = await git(repo, ["cat-file", "-e", sha], { timeoutMs: 30_000 });
  return res.exitCode === 0;
}

export async function isAncestor(
  git: UpstreamGit,
  repo: string,
  sha: string,
  ref: string,
): Promise<boolean> {
  const res = await git(repo, ["merge-base", "--is-ancestor", sha, ref], {
    timeoutMs: 30_000,
  });
  return res.exitCode === 0;
}

/** `git rev-parse <ref>` — trimmed stdout or null on failure. */
async function revParse(
  git: UpstreamGit,
  repo: string,
  ref: string,
): Promise<string | null> {
  const res = await git(repo, ["rev-parse", "--verify", "--quiet", ref], {
    timeoutMs: 30_000,
  });
  const out = res.stdout.trim().split("\n")[0] ?? "";
  return res.exitCode === 0 && out ? out : null;
}

/**
 * Trial merge: does merging `sha` into `ref` produce `ref`'s tree
 * EXACTLY? True ⇒ every change `sha` carries is already in `ref`
 * (squash/rebase landing). `git merge-tree --write-tree` prints the
 * result tree on stdout (optionally followed by conflict info).
 */
export async function mergeTreeEqualsRef(
  git: UpstreamGit,
  repo: string,
  ref: string,
  sha: string,
): Promise<boolean> {
  const refTree = await revParse(git, repo, `${ref}^{tree}`);
  if (!refTree) return false;
  const res = await git(repo, ["merge-tree", "--write-tree", ref, sha], {
    timeoutMs: 60_000,
  });
  if (res.exitCode !== 0) return false;
  const tree = res.stdout.trim().split("\n")[0] ?? "";
  return tree === refTree;
}

export interface UpstreamContainment {
  merged: boolean;
  /** `ancestor` — sha is in the target history; `tree` — the changes
   * landed through a squash/rebase (sha itself is not on the branch). */
  via: "ancestor" | "tree" | null;
  /** `origin/<branch>` tip after the (already done) fetch. */
  targetTip: string | null;
}

/**
 * Is `sha`'s content on `origin/<branch>`? Ancestor check first, then
 * the tree-equality probe for squash-landed work.
 */
export async function upstreamContains(
  git: UpstreamGit,
  repo: string,
  branch: string,
  sha: string,
): Promise<UpstreamContainment> {
  const target = `origin/${branch}`;
  const targetTip = await revParse(git, repo, target);
  if (!targetTip) return { merged: false, via: null, targetTip: null };
  if (await isAncestor(git, repo, sha, target)) {
    return { merged: true, via: "ancestor", targetTip };
  }
  if (await mergeTreeEqualsRef(git, repo, target, sha)) {
    return { merged: true, via: "tree", targetTip };
  }
  return { merged: false, via: null, targetTip };
}

/** §14 `--mark-merged`: the recorded upstream sha — the explicit sha
 * when given, else the result sha (ancestor) or the target tip (squash). */
export function upstreamMergedSha(
  explicitSha: string | undefined,
  resultSha: string,
  c: UpstreamContainment,
): string {
  return explicitSha ?? (c.via === "ancestor" ? resultSha : c.targetTip!);
}

/** The 15 s per-repo budget of reconcileUpstreamPass — every git call
 * of one repository visit runs under it. */
export const UPSTREAM_REPO_TIMEOUT_MS = 15_000;

/** Wrap a git runner so a whole repository visit shares one deadline. */
export function budgetGit(
  git: UpstreamGit,
  budgetMs: number = UPSTREAM_REPO_TIMEOUT_MS,
): UpstreamGit {
  const deadline = Date.now() + budgetMs;
  return async (repo, args, opts) => {
    const left = deadline - Date.now();
    if (left <= 0) {
      return {
        exitCode: 124,
        stdout: "",
        stderr: `upstream repo budget ${budgetMs}ms exhausted`,
      };
    }
    return git(repo, args, {
      timeoutMs: Math.min(opts?.timeoutMs ?? 60_000, left),
    });
  };
}

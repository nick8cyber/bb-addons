import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getNewestMtimeMs, hasBbEnvironmentInDir, hasProcessInDir } from "./fs-utils.js";

const execFileAsync = promisify(execFile);

export interface GitWorktreeInfo {
  path: string;
  branch: string;
  isClean: boolean;
  isMerged: boolean;
  idleMs: number;
}

export interface GitProjectConfig {
  baseBranch?: string;
  protectedBranches?: string[];
  idleDays?: number;
}

async function git(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
  return stdout;
}

function parseWorktreeList(output: string): Array<{ path: string; branch?: string }> {
  const result: Array<{ path: string; branch?: string }> = [];
  let current: { path?: string; branch?: string } = {};
  const flush = () => {
    if (current.path) result.push({ path: current.path, branch: current.branch });
    current = {};
  };
  for (const line of output.split("\n")) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) current.path = line.slice("worktree ".length);
    if (line.startsWith("branch refs/heads/")) current.branch = line.slice("branch refs/heads/".length);
  }
  flush();
  return result;
}

export async function listGitWorktrees(
  repoRoot: string,
  config: GitProjectConfig,
  nowMs = Date.now(),
): Promise<GitWorktreeInfo[]> {
  const baseBranch = config.baseBranch || "main";
  const protectedBranches = new Set(["main", "master", "dev", baseBranch, ...(config.protectedBranches ?? [])]);
  const output = await git(["-C", repoRoot, "worktree", "list", "--porcelain"]);
  const rows = parseWorktreeList(output);
  let mergedOutput = "";
  try {
    mergedOutput = await git(["-C", repoRoot, "branch", "--merged", baseBranch, "--format", "%(refname:short)"]);
  } catch {
    // If the base branch is missing/unreadable no branch can be proven merged.
    mergedOutput = "";
  }
  const mergedBranches = new Set(mergedOutput.split("\n").map((line) => line.trim()).filter(Boolean));

  const result: GitWorktreeInfo[] = [];
  for (const row of rows) {
    if (row.path === repoRoot || !row.branch || protectedBranches.has(row.branch)) continue;
    let isClean = false;
    try {
      isClean = (await git(["-C", row.path, "status", "--porcelain"])).trim() === "";
    } catch {
      isClean = false;
    }
    let newest = 0;
    try {
      newest = await getNewestMtimeMs(row.path, 3);
    } catch {
      newest = nowMs;
    }
    result.push({
      path: row.path,
      branch: row.branch,
      isClean,
      isMerged: mergedBranches.has(row.branch),
      idleMs: Math.max(0, nowMs - newest),
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  }
  return result;
}

/** Re-check clean+merged state and remove the worktree, then delete the merged branch. */
export async function removeGitWorktree(
  repoRoot: string,
  worktree: { path: string; branch: string },
  config: GitProjectConfig,
  guards?: {
    hasBbEnvironmentInDir?: (path: string) => Promise<boolean>;
    hasProcessInDir?: (path: string) => Promise<boolean | null>;
  },
): Promise<void> {
  const baseBranch = config.baseBranch || "main";
  const protectedBranches = new Set(["main", "master", "dev", baseBranch, ...(config.protectedBranches ?? [])]);
  if (protectedBranches.has(worktree.branch)) throw new Error(`protected branch: ${worktree.branch}`);

  // Invariant §5.4 / §6.3: Path with BB environment must be cleaned by BB itself
  const checkBbEnv = guards?.hasBbEnvironmentInDir ?? hasBbEnvironmentInDir;
  if (await checkBbEnv(worktree.path)) {
    throw new Error(`worktree contains BB environment (§5.4, §6.3): ${worktree.path}`);
  }

  // Invariant §5.5: Process with cwd inside the directory blocks deletion
  const checkProc = guards?.hasProcessInDir ?? hasProcessInDir;
  const procInDir = await checkProc(worktree.path);
  if (procInDir !== false) {
    throw new Error(`worktree has active running process or unprovable state (§5.5): ${worktree.path}`);
  }

  const status = await git(["-C", worktree.path, "status", "--porcelain"]);
  if (status.trim() !== "") throw new Error("worktree is dirty at removal time");
  const mergedOutput = await git(["-C", repoRoot, "branch", "--merged", baseBranch, "--format", "%(refname:short)"]);
  const merged = new Set(mergedOutput.split("\n").map((line) => line.trim()).filter(Boolean));
  if (!merged.has(worktree.branch)) throw new Error(`branch is not merged into ${baseBranch}`);
  await git(["-C", repoRoot, "worktree", "remove", worktree.path]);
  await git(["-C", repoRoot, "branch", "-d", worktree.branch]);
}

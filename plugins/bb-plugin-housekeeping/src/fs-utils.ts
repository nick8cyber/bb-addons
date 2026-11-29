import { access, lstat, readdir, realpath, rm, statfs } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function listDir(path: string): Promise<string[]> {
  return readdir(path);
}

export async function removePath(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

export async function diskFreeGb(path: string): Promise<number> {
  const stats = await statfs(path);
  return (Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024 * 1024);
}

const yieldEventLoop = () => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 0));

/**
 * Newest mtime inside a directory tree. The directory entry itself counts too:
 * an old directory containing a fresh file must be treated as fresh (§5.3).
 * Symlinks are inspected as entries but never followed.
 *
 * Fail-closed: on FS errors (EACCES/EPERM) or when subdirectories exist beyond
 * maxDepth, returns Date.now() so caller will NOT delete the directory (§5.2, §5.3).
 */
export async function getNewestMtimeMs(path: string, maxDepth = 4): Promise<number> {
  let newest = 0;
  let operations = 0;
  let encounteredErrorOrExceededDepth = false;

  async function walk(current: string, depth: number): Promise<void> {
    if (encounteredErrorOrExceededDepth) return;
    operations++;
    if (operations % 25 === 0) await yieldEventLoop();

    let entry;
    try {
      entry = await lstat(current);
    } catch {
      encounteredErrorOrExceededDepth = true;
      return;
    }
    newest = Math.max(newest, entry.mtimeMs);
    if (!entry.isDirectory() || entry.isSymbolicLink()) return;

    if (depth >= maxDepth) {
      try {
        const children = await readdir(current, { withFileTypes: true });
        if (children.some((c) => c.isDirectory())) {
          encounteredErrorOrExceededDepth = true;
          return;
        }
        for (const child of children) {
          try {
            const childStat = await lstat(join(current, child.name));
            newest = Math.max(newest, childStat.mtimeMs);
          } catch {
            encounteredErrorOrExceededDepth = true;
            return;
          }
        }
      } catch {
        encounteredErrorOrExceededDepth = true;
      }
      return;
    }

    let children: string[] = [];
    try {
      children = await readdir(current);
    } catch {
      encounteredErrorOrExceededDepth = true;
      return;
    }
    for (const child of children) {
      await walk(join(current, child), depth + 1);
      if (encounteredErrorOrExceededDepth) return;
    }
  }

  await walk(path, 0);
  if (encounteredErrorOrExceededDepth) {
    return Date.now();
  }
  return newest;
}

export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(normalizedRoot + sep);
}

/**
 * Same-owner /proc scan used by host.tmp. Returns null when the negative cannot
 * be proven; callers must treat null as protected (fail closed).
 */
export async function hasProcessInDir(root: string): Promise<boolean | null> {
  let realRoot = root;
  try {
    realRoot = await realpath(root);
  } catch {
    return false;
  }

  let entries: string[] = [];
  try {
    entries = await readdir("/proc");
  } catch {
    return null;
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid === null) return null;
  const roots = Array.from(new Set([realRoot, root]));
  let scanned = 0;

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    scanned++;
    if (scanned % 20 === 0) await yieldEventLoop();
    const procDir = join("/proc", entry);
    try {
      const procStat = await lstat(procDir);
      if (procStat.uid !== uid) continue;
      const cwd = await realpath(join(procDir, "cwd"));
      if (roots.some((candidateRoot) => isPathInside(candidateRoot, cwd))) return true;
    } catch {
      // Process exited or cwd is not readable — it proves nothing either way.
    }
  }
  return false;
}

export async function hasBbEnvironmentInDir(root: string): Promise<boolean> {
  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch {
    return false;
  }
  if (!rootStat.isDirectory()) {
    return false;
  }

  const markers = [".bb", "bb-environment.json", "environment.json"];
  for (const marker of markers) {
    if (await pathExists(join(root, marker))) return true;
  }

  // BB environments can be one level below a checkout/worktree directory.
  try {
    const children = await readdir(root, { withFileTypes: true });
    let inspected = 0;
    for (const child of children) {
      if (!child.isDirectory()) continue;
      inspected++;
      if (inspected % 20 === 0) await yieldEventLoop();
      for (const marker of markers) {
        if (await pathExists(join(root, child.name, marker))) return true;
      }
    }
  } catch {
    return true; // fail closed when the directory cannot be inspected
  }
  return false;
}

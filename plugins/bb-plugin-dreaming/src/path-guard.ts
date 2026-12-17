import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

export type PathGuardFailureReason =
  | "bad-root"
  | "absolute"
  | "bad-segment"
  | "outside-root"
  | "symlink"
  | "contract-path"
  | "not-markdown"
  | "plugin-owned";

export type PathGuardResult =
  | { ok: true; canonicalPath: string; rootReal: string }
  | { ok: false; reason: PathGuardFailureReason };

export interface CheckKbPathInput {
  roots: readonly string[];
  rootPath: string;
  relPath: string;
  mode: "edit" | "create";
  dreamsExportPath?: string | null;
  allowExportFile?: boolean;
}

const CONTRACT_BASENAMES = new Set(["agents.md", "claude.md", "role.md"]);

function splitNormalizedSegments(p: string): string[] {
  return p
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => s.toLowerCase());
}

/**
 * Contract denylist (§10 p.4): applied case-insensitively to canonical path segments.
 * - Basename AGENTS.md, CLAUDE.md, ROLE.md at any depth
 * - Segment sequences docs/specs, docs/adr, .bb/orchestrator at any depth
 * - Segment .git anywhere
 */
export function isContractPath(absPath: string): boolean {
  const segments = splitNormalizedSegments(absPath);
  if (segments.length === 0) return false;

  const base = segments[segments.length - 1];
  if (CONTRACT_BASENAMES.has(base)) return true;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === ".git") return true;
    const next = segments[i + 1];
    if (seg === "docs" && (next === "specs" || next === "adr")) {
      return true;
    }
    if (seg === ".bb" && next === "orchestrator") {
      return true;
    }
  }

  return false;
}

function isStrictlyInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = path.relative(rootReal, targetPath);
  if (rel === "") return false;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) {
    return false;
  }
  if (path.isAbsolute(rel)) return false;
  return true;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Hard Path Guard (§10).
 * Validates that (rootPath, relPath) resolves strictly inside an accepted canonical
 * knowledge root, without symlinks, traversal, contract paths, non-markdown files,
 * or plugin-owned export targets.
 */
export async function checkKbPath(input: CheckKbPathInput): Promise<PathGuardResult> {
  const { roots, rootPath, relPath, mode, dreamsExportPath, allowExportFile } = input;

  // 1. rootPath must match one of the currently accepted canonical roots
  if (!rootPath || !roots.includes(rootPath)) {
    return { ok: false, reason: "bad-root" };
  }

  let rootReal: string;
  try {
    const rootStat = await lstat(rootPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { ok: false, reason: "bad-root" };
    }
    rootReal = await realpath(rootPath);
    if (rootReal !== rootPath || isContractPath(rootReal)) {
      return { ok: false, reason: "bad-root" };
    }
  } catch {
    return { ok: false, reason: "bad-root" };
  }

  // 2. relPath syntax checks
  if (!relPath || relPath.includes("\0")) {
    return { ok: false, reason: "bad-segment" };
  }
  if (relPath.startsWith("/") || relPath.startsWith("~") || path.isAbsolute(relPath)) {
    return { ok: false, reason: "absolute" };
  }
  if (relPath.includes("\\")) {
    return { ok: false, reason: "bad-segment" };
  }

  const segments = relPath.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return { ok: false, reason: "bad-segment" };
    }
  }

  // 3. Component-by-component lstat & realpath check
  let current = rootReal;
  let existingPrefix = rootReal;
  let remainingIndex = segments.length;

  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: "symlink" };
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        return { ok: false, reason: "bad-segment" };
      }
      existingPrefix = current;
    } catch (err) {
      if (isEnoent(err)) {
        remainingIndex = i;
        break;
      }
      return { ok: false, reason: "outside-root" };
    }
  }

  let canonicalPath: string;
  try {
    const resolvedExisting = await realpath(existingPrefix);
    if (resolvedExisting !== rootReal && !isStrictlyInsideRoot(rootReal, resolvedExisting)) {
      return { ok: false, reason: "outside-root" };
    }
    if (remainingIndex < segments.length) {
      canonicalPath = path.join(resolvedExisting, ...segments.slice(remainingIndex));
    } else {
      canonicalPath = resolvedExisting;
    }
  } catch {
    return { ok: false, reason: "outside-root" };
  }

  if (!isStrictlyInsideRoot(rootReal, canonicalPath)) {
    return { ok: false, reason: "outside-root" };
  }

  // 4. Contract denylist
  if (isContractPath(canonicalPath)) {
    return { ok: false, reason: "contract-path" };
  }

  // 5. Extension & plugin-owned export guard (skipped for DREAMS.md export itself)
  if (!allowExportFile) {
    if (!canonicalPath.toLowerCase().endsWith(".md")) {
      return { ok: false, reason: "not-markdown" };
    }
    if (dreamsExportPath && dreamsExportPath.trim() !== "") {
      const normalizedExport = path.resolve(dreamsExportPath.trim());
      if (canonicalPath === normalizedExport) {
        return { ok: false, reason: "plugin-owned" };
      }
      try {
        const exportParentReal = await realpath(path.dirname(normalizedExport));
        const exportCanonical = path.join(exportParentReal, path.basename(normalizedExport));
        if (canonicalPath === exportCanonical) {
          return { ok: false, reason: "plugin-owned" };
        }
      } catch {
        // Export directory may not exist yet; raw path check above still applies.
      }
    }
  }

  // Keep mode referenced for exhaustive typing clarity
  void mode;

  return { ok: true, canonicalPath, rootReal };
}

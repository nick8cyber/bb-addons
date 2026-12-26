/**
 * §37 (PLUG-478, ADR-0061): `bb orchestrator bootstrap` — controlled
 * initialization of an empty `origin` repository without `--no-verify`.
 *
 * Publishes either a clean existing linear history (whitelisted docs/config
 * files, ≤200 commits, raw-blob + path-name + isolated `gitleaks dir` scan,
 * strict visibility & identity) or a new empty root commit signed from
 * the repository's git config, using the same one-time push token through
 * the shared `pre-push` hook.
 */
import { randomBytes } from "node:crypto";
import { constants as fsConstants, rmSync } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { hostname as osHostname, homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCoordinator, type ThreadFacts } from "./agent-config.js";
import type { CmdRunner } from "./cmd.js";
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import { resolveInstanceState } from "./instance-state.js";
import { isLiveCheckoutMigrating } from "./live-checkout.js";
import {
  acquireCopyLock,
  assertLockOwned,
  BOOTSTRAP_COPY_LOCK_PREFIX,
  type MergeGit,
} from "./merge.js";
import { resolveProject } from "./release-config.js";
import {
  applyEffectiveReleasePublic,
  assertInstalledHookFresh,
  checkPrProvider,
  clearPushToken,
  resolveEffectiveReleasePublic,
  settingsProjectId,
  writePushToken,
  type ReleaseDeps,
} from "./release.js";
import {
  EMPTY_TREE_SHA,
  formatFinding,
  isAllowed,
  readCommitMetaByShas,
  scanCommitMeta,
  type CommitMeta,
  type IdentityResolution,
  type ScanFinding,
} from "./scan.js";
import { probeRemoteEmpty } from "./upstream.js";
import {
  BUILTIN_ALLOW,
  isSyntheticSecret,
  personalEmailHits,
  scanAddedLinesCore,
  secretValues,
  type AddedLine,
  type CoreFinding,
} from "../hooks/leak-scan.js";

export const BOOTSTRAP_MAX_COMMITS = 200;
export const BOOTSTRAP_MAX_BLOB_BYTES = 256 * 1024;
export const BOOTSTRAP_MAX_UNIQUE_BYTES = 8 * 1024 * 1024;
export const BOOTSTRAP_MAX_EXPORT_BYTES = 16 * 1024 * 1024;

export const BOOTSTRAP_GIT_ENV_KEEP = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_ASKPASS",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
]);

const DEFAULT_PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BOOTSTRAP_SCAN_PREFIX = "orch-bootstrap-scan-";
const BOOTSTRAP_LOCK_NAME = "orchestrator-bootstrap.lock";
const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const GITLEAKS_MIN_MAJOR = 8;
const GITLEAKS_MIN_MINOR = 19;
const REQUIRED_GITLEAKS_FLAGS = [
  "--ignore-gitleaks-allow",
  "--gitleaks-ignore-path",
  "--config",
  "--redact",
  "--exit-code",
  "--report-path",
] as const;

const activeScanDirs = new Set<string>();
let cleanupRegistered = false;

function registerSyncCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  const sweep = () => {
    for (const dir of activeScanDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    activeScanDirs.clear();
  };
  process.on("exit", sweep);
  process.on("SIGINT", sweep);
  process.on("SIGTERM", sweep);
}

/** §37.6: strip every `GIT_*` variable except `BOOTSTRAP_GIT_ENV_KEEP`,
 * then set `GIT_TERMINAL_PROMPT=0` and `GIT_NO_REPLACE_OBJECTS=1`. */
export function buildBootstrapGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const k of Object.keys(env)) {
    if (k.startsWith("GIT_") && !BOOTSTRAP_GIT_ENV_KEEP.has(k)) {
      delete env[k];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = v;
    }
  }
  return env;
}

/** §37.13: additionally remove every `GITLEAKS_*` variable. */
export function buildBootstrapGitleaksEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = buildBootstrapGitEnv(baseEnv);
  for (const k of Object.keys(env)) {
    if (k.startsWith("GITLEAKS_")) {
      delete env[k];
    }
  }
  return env;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

/** §37.4: reclaim crashed `orch-bootstrap-scan-*` temp directories owned by
 * our uid (never follow symlinks, never touch another uid's entries, never log paths). */
export async function reclaimOrphanBootstrapScanDirs(
  opts?: {
    tmpRoot?: string;
    nowMs?: number;
    /** The uid whose entries may be reclaimed — `process.getuid()` by
     * default; another uid's directory is never touched. */
    uid?: number;
    log?: { warn?(msg: string): void };
  },
): Promise<number> {
  const baseTmp = opts?.tmpRoot ?? tmpdir();
  const nowMs = opts?.nowMs ?? Date.now();
  const myUid = opts?.uid ?? process.getuid?.();
  let removed = 0;
  try {
    const entries = await readdir(baseTmp, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.name.startsWith(BOOTSTRAP_SCAN_PREFIX)) continue;
      const full = join(baseTmp, ent.name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (myUid !== undefined && st.uid !== myUid) continue;
        let owner: { pid?: unknown; startedAt?: unknown } | null = null;
        try {
          const raw = await readFile(join(full, "owner.json"), "utf8");
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object") {
            owner = parsed as { pid?: unknown; startedAt?: unknown };
          }
        } catch {
          owner = null;
        }
        const mtimeAge = nowMs - st.mtimeMs;
        let shouldRemove = false;
        if (!owner) {
          shouldRemove = mtimeAge > 60 * 60 * 1000;
        } else {
          const startedAge =
            typeof owner.startedAt === "number" ? nowMs - owner.startedAt : 0;
          if (Math.max(mtimeAge, startedAge) > 2 * 60 * 60 * 1000) {
            shouldRemove = true;
          } else if (typeof owner.pid === "number" && !isPidAlive(owner.pid)) {
            shouldRemove = true;
          }
        }
        if (shouldRemove) {
          await rm(full, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        opts?.log?.warn?.("orchestrator: bootstrap temp reclaim failed");
      }
    }
  } catch {
    opts?.log?.warn?.("orchestrator: bootstrap temp scan failed");
  }
  return removed;
}

function isInsideDir(child: string, parent: string): boolean {
  if (child === parent) return true;
  const p = parent.endsWith("/") ? parent : `${parent}/`;
  return child.startsWith(p);
}

async function writeExclusiveFile(
  path: string,
  content: string | Buffer,
  mode = 0o600,
): Promise<void> {
  const fh = await open(path, "wx", mode);
  try {
    await fh.writeFile(content);
    await fh.chmod(mode);
  } finally {
    await fh.close();
  }
}

async function createBootstrapScanTempDir(
  copy: string,
  repoRoot: string,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
): Promise<{
  tmpDir: string;
  tmpDirReal: string;
  scanDir: string;
  cfgDir: string;
  ignoreDir: string;
  cfgFile: string;
}> {
  registerSyncCleanup();
  let tmpDir: string;
  try {
    tmpDir = await mkdtemp(join(tmpdir(), BOOTSTRAP_SCAN_PREFIX));
  } catch {
    throw new OrchestratorError("scan-failed", "scan-failed: failed to create temp scan dir");
  }
  try {
    const tmpDirReal = await realpath(tmpDir);
    const copyReal = await realpath(copy).catch(() => resolve(copy));
    const rootReal = await realpath(repoRoot).catch(() => resolve(repoRoot));
    const pkgReal = await realpath(pluginRoot).catch(() => resolve(pluginRoot));
    if (
      isInsideDir(tmpDirReal, copyReal) ||
      isInsideDir(tmpDirReal, rootReal) ||
      isInsideDir(tmpDirReal, pkgReal)
    ) {
      throw new OrchestratorError("scan-failed", "scan-failed: temp scan dir inside protected tree");
    }
    let st = await lstat(tmpDir);
    const myUid = process.getuid?.();
    if (
      st.isSymbolicLink() ||
      !st.isDirectory() ||
      (myUid !== undefined && st.uid !== myUid)
    ) {
      throw new OrchestratorError("scan-failed", "scan-failed: temp scan dir ownership/type invalid");
    }
    if ((st.mode & 0o777) !== 0o700) {
      await chmod(tmpDir, 0o700);
      st = await lstat(tmpDir);
      if ((st.mode & 0o777) !== 0o700) {
        throw new OrchestratorError("scan-failed", "scan-failed: temp scan dir permissions invalid");
      }
    }
    activeScanDirs.add(tmpDir);
    await writeExclusiveFile(
      join(tmpDir, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        nonce: randomBytes(8).toString("hex"),
      }),
      0o600,
    );
    const scanDir = join(tmpDir, "scan");
    const cfgDir = join(tmpDir, "cfg");
    const ignoreDir = join(cfgDir, "ignore");
    await mkdir(scanDir, { mode: 0o700 });
    await mkdir(cfgDir, { mode: 0o700 });
    await mkdir(ignoreDir, { mode: 0o700 });
    const cfgFile = join(cfgDir, "gitleaks.toml");
    return { tmpDir, tmpDirReal, scanDir, cfgDir, ignoreDir, cfgFile };
  } catch (e) {
    activeScanDirs.delete(tmpDir);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    if (e instanceof OrchestratorError) throw e;
    throw new OrchestratorError("scan-failed", "scan-failed: failed to initialize temp scan dir");
  }
}

function scrubTempPath(text: string, tmpDir: string, tmpDirReal: string): string {
  let out = text;
  for (const p of [tmpDirReal, tmpDir]) {
    if (p) out = out.split(p).join("<scan>");
  }
  return out;
}

/** §37.4: validate path characters and segment safety. */
export function isValidBootstrapPathChars(pathBuf: Buffer): { ok: true; path: string } | { ok: false } {
  if (pathBuf.length === 0 || pathBuf.length > 1024) return { ok: false };
  for (let i = 0; i < pathBuf.length; i += 1) {
    const b = pathBuf[i]!;
    if (b < 0x20 || b === 0x7f) return { ok: false };
  }
  let path: string;
  try {
    path = new TextDecoder("utf-8", { fatal: true }).decode(pathBuf);
  } catch {
    return { ok: false };
  }
  if (!path || path.startsWith("/") || path.endsWith("/") || path.includes("\\")) {
    return { ok: false };
  }
  const segs = path.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) {
    return { ok: false };
  }
  return { ok: true, path };
}

/** §37.4: whitelist of initial-history paths (NO `.gitattributes`, NO `.editorconfig`). */
export function isBootstrapAllowedPath(p: string): boolean {
  if (p === ".gitignore" || p === "AGENTS.md") return true;
  if (/^README(?:\.(?:md|markdown|txt|rst|adoc))?$/i.test(p)) return true;
  if (p.startsWith("docs/")) {
    if (!/\.(?:md|markdown|txt|rst|adoc)$/i.test(p)) return false;
    const segs = p.split("/");
    if (segs.some((s) => s.startsWith("."))) return false;
    return true;
  }
  return false;
}

const RAW_ENTRY_RE =
  /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([0-9a-f]{40}(?:[0-9a-f]{24})?) ([A-Z][0-9]*)$/;

interface BootstrapRawEntry {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: string;
  pathBuf: Buffer;
}

function parseBootstrapDiffTreeZ(buf: Buffer): BootstrapRawEntry[] {
  if (buf.length === 0) return [];
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length && buf.subarray(start).length > 0) {
    throw new Error("raw diff-tree -z output missing trailing NUL");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries: BootstrapRawEntry[] = [];
  let i = 0;
  while (i < parts.length) {
    const rawHeader = decoder.decode(parts[i]!);
    if (!rawHeader) {
      i += 1;
      continue;
    }
    const header = /^[0-9a-f]{40,64}\n:/.test(rawHeader)
      ? rawHeader.slice(rawHeader.indexOf("\n") + 1)
      : /^[0-9a-f]{40,64}$/.test(rawHeader)
        ? null
        : rawHeader;
    if (header === null) {
      i += 1;
      continue;
    }
    const m = RAW_ENTRY_RE.exec(header);
    if (!m) throw new Error(`malformed diff-tree entry: ${header}`);
    const status = m[5]!;
    if (status.startsWith("R") || status.startsWith("C")) {
      throw new Error(`unexpected rename/copy status ${status}`);
    }
    if (status !== "A" && status !== "M" && status !== "T" && status !== "D") {
      throw new Error(`unexpected diff-tree status ${status}`);
    }
    if (i + 1 >= parts.length) {
      throw new Error(`missing path for diff-tree entry ${header}`);
    }
    entries.push({
      oldMode: m[1]!,
      newMode: m[2]!,
      oldOid: m[3]!,
      newOid: m[4]!,
      status,
      pathBuf: parts[i + 1]!,
    });
    i += 2;
  }
  return entries;
}

export function parseLsRemoteExactRef(stdout: string, fullRef: string): string[] {
  const shas: string[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const sha = line.slice(0, tab);
    const ref = line.slice(tab + 1);
    if (ref === fullRef) {
      shas.push(sha);
    }
  }
  return shas;
}

function parseSemver3(raw: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

async function checkBootstrapGitleaks(
  cmd: CmdRunner,
  ignoreDir: string,
  env: NodeJS.ProcessEnv,
  t: T,
): Promise<void> {
  const verRes = await cmd.run("gitleaks", ["version"], {
    cwd: ignoreDir,
    cleanEnv: true,
    env,
    timeoutMs: 15_000,
  });
  if (verRes.exitCode === 127) {
    throw new OrchestratorError(
      "gitleaks-missing",
      t("scan.gitleaksMissing"),
      t("scan.gitleaksMissingHint"),
    );
  }
  const verRaw = verRes.stdout.trim();
  const ver = verRes.exitCode === 0 && !verRes.timedOut ? parseSemver3(verRaw) : null;
  if (
    !ver ||
    ver[0] < GITLEAKS_MIN_MAJOR ||
    (ver[0] === GITLEAKS_MIN_MAJOR && ver[1] < GITLEAKS_MIN_MINOR)
  ) {
    throw new OrchestratorError(
      "scan-failed",
      t("scan.gitleaksTooOld", { version: verRaw || "unknown" }),
    );
  }
  const helpRes = await cmd.run("gitleaks", ["dir", "--help"], {
    cwd: ignoreDir,
    cleanEnv: true,
    env,
    timeoutMs: 15_000,
  });
  if (helpRes.exitCode === 127) {
    throw new OrchestratorError(
      "gitleaks-missing",
      t("scan.gitleaksMissing"),
      t("scan.gitleaksMissingHint"),
    );
  }
  const helpOut = `${helpRes.stdout}\n${helpRes.stderr}`;
  if (
    helpRes.exitCode !== 0 ||
    helpRes.timedOut ||
    REQUIRED_GITLEAKS_FLAGS.some((flag) => !helpOut.includes(flag))
  ) {
    throw new OrchestratorError(
      "scan-failed",
      t("scan.gitleaksTooOld", { version: verRaw || "unknown" }),
    );
  }
}

export interface BootstrapInput {
  from?: string;
  emptyRoot?: boolean;
  dryRun?: boolean;
  resume?: boolean;
  caller: ThreadFacts;
}

export interface BootstrapDeps extends ReleaseDeps {
  pluginRoot?: string;
}

export interface BootstrapResult {
  ok: true;
  branch: string;
  sha?: string;
  dryRun?: boolean;
  resumed?: boolean;
  alreadyDone?: boolean;
  localDiverged?: boolean;
  wouldCreateRoot: boolean;
  emptyRootLocalKept?: boolean;
  commits: number;
  files: string[];
  findings: ScanFinding[];
  warnings: ScanFinding[];
  visibility: {
    effectivePublic: boolean;
    source: string;
    forcedBlock: boolean;
  };
  identity: {
    state: IdentityResolution["state"];
  };
  safePrefix?: string | null;
}

interface ContentValidationFailure {
  ok: false;
  kind: "content";
  reason: string;
  detail: string;
  earliestIdx: number; // 1-based in checked chain
}

interface ScanRefusalFailure {
  ok: false;
  kind: "refused";
  findings: ScanFinding[];
  earliestIdx: number; // 1-based in checked chain
}

type HistoryCheckOutcome =
  | {
      ok: true;
      files: string[];
      findings: ScanFinding[];
      warnings: ScanFinding[];
      visibility: { effectivePublic: boolean; source: string; forcedBlock: boolean };
      identity: IdentityResolution;
    }
  | ContentValidationFailure
  | ScanRefusalFailure;

interface GitleaksDirHit {
  RuleID?: string;
  File?: string;
  StartLine?: number | string;
}

type ScanSourceMapEntry =
  | {
      kind: "blob";
      oid: string;
      paths: string[];
      firstCommitIdx: number;
      firstCommitSha: string;
      canaryLine: number;
    }
  | {
      kind: "names";
      paths: string[];
      firstCommitIndices: number[];
      firstCommitShas: string[];
      canaryLine: number;
    }
  | {
      kind: "commit-msg";
      sha: string;
      commitIdx: number;
      canaryLine: number;
    };

function buildGitleaksToml(): string {
  return [
    "[extend]",
    "useDefault = true",
    "",
    "[[rules]]",
    'id = "orch-bootstrap-canary"',
    'description = "Orchestrator bootstrap scan completeness canary"',
    "regex = '''ORCHCANARY-[0-9a-f]{32}-[0-9]+'''",
    "",
  ].join("\n");
}

function mapCoreFindingsToScan(
  core: readonly CoreFinding[],
  leaks: { machine: "block" | "warn"; bbIds: "block" | "warn" },
  t: T,
): ScanFinding[] {
  const out: ScanFinding[] = [];
  for (const f of core) {
    switch (f.kind) {
      case "secret-file":
        out.push({
          category: 1,
          file: f.file,
          line: f.line,
          rule: f.rule,
          problem: t("scan.secretFile"),
          severity: "block",
        });
        break;
      case "secret":
        out.push({
          category: 1,
          file: f.file,
          line: f.line,
          rule: f.rule,
          problem: t("scan.possibleSecret", { rule: f.rule, text: f.fragment }),
          severity: "block",
        });
        break;
      case "personal-email":
        out.push({
          category: 2,
          file: f.file,
          line: f.line,
          rule: f.rule,
          problem: t("scan.personalEmail"),
          severity: "block",
        });
        break;
      case "machine":
        out.push({
          category: 3,
          file: f.file,
          line: f.line,
          rule: f.rule,
          problem: t("scan.machine", { rule: f.rule, text: f.fragment }),
          severity: leaks.machine,
        });
        break;
      case "bbid":
        out.push({
          category: 4,
          file: f.file,
          line: f.line,
          rule: f.rule,
          problem: t("scan.bbId", { rule: f.rule }),
          severity: leaks.bbIds,
        });
        break;
    }
  }
  return out;
}

function resolveBootstrapVisibilityAndIdentity(
  project: ReturnType<typeof resolveProject>,
  visibility: Awaited<ReturnType<typeof resolveEffectiveReleasePublic>>,
): {
  effLeaks: ReturnType<typeof applyEffectiveReleasePublic>["leaks"];
  forcedBlock: boolean;
} {
  const applied = applyEffectiveReleasePublic(project, visibility);
  if (visibility.effectivePublic) {
    return {
      effLeaks: {
        ...applied.leaks,
        machine: "block",
        bbIds: "block",
      },
      forcedBlock: true,
    };
  }
  return {
    effLeaks: applied.leaks,
    forcedBlock: false,
  };
}

/** §37.6: read user.name / user.email strictly from git config in cleaned env. */
async function readRepoGitIdentity(
  cmd: CmdRunner,
  copy: string,
  env: NodeJS.ProcessEnv,
): Promise<{ name: string; email: string } | null> {
  const nameRes = await cmd.run("git", ["-C", copy, "config", "--get", "user.name"], {
    cleanEnv: true,
    env,
    timeoutMs: 15_000,
  });
  const emailRes = await cmd.run("git", ["-C", copy, "config", "--get", "user.email"], {
    cleanEnv: true,
    env,
    timeoutMs: 15_000,
  });
  const name = nameRes.exitCode === 0 ? nameRes.stdout.trim() : "";
  const email = emailRes.exitCode === 0 ? emailRes.stdout.trim() : "";
  if (!name || !email) return null;
  return { name, email };
}

async function resolveBootstrapCommitIdentity(
  cmd: CmdRunner,
  copy: string,
  commitIdentity: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<IdentityResolution> {
  if (!commitIdentity) return { state: "unset" };
  if (commitIdentity !== "repo") {
    const m = /^([^\n<>]+?)\s*<([^\s<>]+@[^\s<>]+)>\s*$/.exec(commitIdentity);
    return m
      ? { state: "resolved", name: m[1]!, email: m[2]! }
      : { state: "invalid" };
  }
  const repoId = await readRepoGitIdentity(cmd, copy, env);
  if (!repoId) return { state: "repo-unset" };
  return { state: "resolved", name: repoId.name, email: repoId.email };
}

export function checkBootstrapCommitMeta(
  commits: readonly CommitMeta[],
  identity: IdentityResolution,
  effLeaks: ReturnType<typeof applyEffectiveReleasePublic>["leaks"],
  effectivePublic: boolean,
  project: ReturnType<typeof resolveProject>,
  hostname: string,
  t: T,
): Array<{ finding: ScanFinding; sha: string }> {
  const baseFindings = scanCommitMeta(
    commits,
    identity,
    effLeaks,
    hostname,
    project.threadIds,
    project.allowedTrailers,
    project.allowedEmails,
    t,
  );
  const out: Array<{ finding: ScanFinding; sha: string }> = [];
  // Map baseFindings back to their commit by sha prefix or attach sequentially
  for (const f of baseFindings) {
    let adjusted = f;
    // §37.6: in public mode (incl. fail-closed), unset commitIdentity is BLOCK
    if (effectivePublic && f.rule === "commit-identity" && identity.state === "unset") {
      adjusted = { ...f, severity: "block" };
    }
    const shaPrefix = /^commit ([0-9a-f]{8}):|^коммит ([0-9a-f]{8}):/.exec(f.problem);
    const short8 = shaPrefix?.[1] ?? shaPrefix?.[2] ?? "";
    // A finding without a SHA prefix (e.g. an identity-level one) is
    // attributed to the OLDEST commit: `git log` lists newest first, so
    // that is the last entry — the safe prefix can never include it.
    const oldest = commits[commits.length - 1]?.sha ?? "";
    const matchedCommit = short8
      ? (commits.find((c) => c.sha.startsWith(short8))?.sha ?? oldest)
      : oldest;
    out.push({ finding: adjusted, sha: matchedCommit });
  }
  // §37.6: personal email in author or committer is BLOCK at ANY visibility
  for (const c of commits) {
    const authorHit = personalEmailHits(c.authorEmail, project.allowedEmails).length > 0;
    const committerHit = personalEmailHits(c.committerEmail, project.allowedEmails).length > 0;
    if (authorHit || committerHit) {
      const who = authorHit ? c.authorEmail : c.committerEmail;
      out.push({
        sha: c.sha,
        finding: {
          category: 2,
          file: null,
          line: null,
          rule: "personal-identity",
          problem: t("scan.personalIdentity", {
            sha: c.sha.slice(0, 8),
            who: who.replace(/^[^@]+/, "***"),
          }),
          severity: "block",
        },
      });
    }
  }
  return out;
}

async function checkHooksForBootstrap(
  deps: BootstrapDeps,
  copy: string,
  bootstrapEnv: NodeJS.ProcessEnv,
  t: T,
): Promise<void> {
  const hooksDir = deps.hooksDir();
  const missingErr = () =>
    new OrchestratorError(
      "bootstrap-hooks-missing",
      t("bootstrap.hooksMissing"),
      t("bootstrap.hooksMissingHint"),
    );
  for (const name of ["pre-push", "pre-commit"]) {
    try {
      await access(join(hooksDir, name), fsConstants.X_OK);
    } catch {
      throw missingErr();
    }
  }
  assertInstalledHookFresh(deps);

  const scopesRes = await deps.cmd.run(
    "git",
    ["-C", copy, "config", "--show-scope", "--get-all", "core.hooksPath"],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
  );
  if (scopesRes.timedOut || (scopesRes.exitCode !== 0 && scopesRes.exitCode !== 1)) {
    throw missingErr();
  }
  if (scopesRes.exitCode === 0) {
    for (const line of scopesRes.stdout.split("\n")) {
      const m = /^(\w+)\t(.*)$/.exec(line);
      if (m && (m[1] === "local" || m[1] === "worktree" || m[1] === "command")) {
        throw missingErr();
      }
    }
  }

  const revRes = await deps.cmd.run(
    "git",
    ["-C", copy, "rev-parse", "--path-format=absolute", "--git-path", "hooks", "--show-toplevel"],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
  );
  if (revRes.exitCode !== 0 || revRes.timedOut) {
    throw missingErr();
  }
  const lines = revRes.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  const rawHooks = lines[0];
  const top = lines[1] || copy;
  if (!rawHooks) throw missingErr();
  const expanded = rawHooks.startsWith("~/")
    ? join(homedir(), rawHooks.slice(2))
    : isAbsolute(rawHooks)
      ? rawHooks
      : resolve(top, rawHooks);
  const want = await realpath(hooksDir).catch(() => resolve(hooksDir));
  const eff = await realpath(expanded).catch(() => resolve(expanded));
  if (eff !== want) throw missingErr();
}

async function syncLocalRefsStep13b(
  cmd: CmdRunner,
  copy: string,
  branch: string,
  sha: string,
  bootstrapEnv: NodeJS.ProcessEnv,
  t: T,
): Promise<void> {
  const failSync = () =>
    new OrchestratorError(
      "bootstrap-sync-incomplete",
      t("bootstrap.syncIncomplete", { branch }),
      t("bootstrap.syncIncompleteHint", { branch }),
      { published: true, branch, sha },
    );

  const fetchRes = await cmd.run(
    "git",
    ["-C", copy, "fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 60_000 },
  );
  if (fetchRes.exitCode !== 0 || fetchRes.timedOut) throw failSync();

  const setHeadRes = await cmd.run(
    "git",
    ["-C", copy, "remote", "set-head", "origin", branch],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 30_000 },
  );
  if (setHeadRes.exitCode !== 0 || setHeadRes.timedOut) throw failSync();

  const refVerify = await cmd.run(
    "git",
    ["-C", copy, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
  );
  if (refVerify.exitCode !== 0 || refVerify.stdout.trim() !== sha) throw failSync();

  const headVerify = await cmd.run(
    "git",
    ["-C", copy, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
  );
  if (
    headVerify.exitCode !== 0 ||
    headVerify.stdout.trim() !== `refs/remotes/origin/${branch}`
  ) {
    throw failSync();
  }
}

export async function runBootstrap(
  input: BootstrapInput,
  deps: BootstrapDeps,
): Promise<BootstrapResult> {
  const t = deps.t ?? T_RU;
  const now = deps.now ?? (() => Date.now());
  const pluginRoot = deps.pluginRoot ?? DEFAULT_PLUGIN_ROOT;

  if (input.from && input.emptyRoot) {
    throw new OrchestratorError(
      "invalid-args",
      t("bootstrap.badArgs", { detail: "--from and --empty-root are mutually exclusive" }),
    );
  }
  if (input.resume && (input.from || input.emptyRoot || input.dryRun)) {
    throw new OrchestratorError(
      "invalid-args",
      t("bootstrap.badArgs", { detail: "--resume cannot be combined with --from, --empty-root, or --dry-run" }),
    );
  }

  // Step 1: coordinator only
  if (!isCoordinator(input.caller, deps.probes)) {
    throw new OrchestratorError(
      "not-a-coordinator",
      `thread ${input.caller.threadId} is not a coordinator`,
      "bootstrap is only available to coordinator threads",
    );
  }

  // Step 2: release config (exact step 1 of release)
  const cfg = deps.loadReleaseConfig();
  if (cfg.empty) {
    throw new OrchestratorError(
      "release-disabled",
      t("rel.disabled"),
      t("rel.disabledHint"),
    );
  }
  if (!cfg.config) {
    const first = cfg.errors[0];
    throw new OrchestratorError(
      "release-config-invalid",
      t("rel.cfgInvalid", {
        detail: first ? `${first.path}: ${first.message}` : "invalid",
      }),
      t("rel.cfgInvalidHint"),
    );
  }

  const bootstrapEnv = buildBootstrapGitEnv(process.env);
  const gitleaksEnv = buildBootstrapGitleaksEnv(process.env);

  // Step 3: caller coordinator's working copy & repoRoot
  const callerThread = await deps.threads.get({ threadId: input.caller.threadId });
  const copy = callerThread.environmentPath?.trim() || "";
  if (!copy) {
    throw new OrchestratorError("bootstrap-no-copy", t("bootstrap.noCopy"));
  }
  const commonRes = await deps.cmd.run(
    "git",
    ["-C", copy, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
  );
  if (commonRes.exitCode !== 0 || commonRes.timedOut || !commonRes.stdout.trim()) {
    throw new OrchestratorError("bootstrap-no-copy", t("bootstrap.noCopy"));
  }
  const commonDir = commonRes.stdout.trim();
  const repoRoot = dirname(commonDir);

  if (
    isLiveCheckoutMigrating(deps.store, repoRoot) ||
    isLiveCheckoutMigrating(deps.store, copy)
  ) {
    throw new OrchestratorError(
      "live-checkout-migrating",
      "live-checkout-migrating: идёт миграция служебной копии live-checkout",
    );
  }

  // Step 4: settings project & target branch
  const settingsProj = await settingsProjectId(
    deps,
    copy,
    input.caller.projectId ?? "",
    cfg.config,
  );
  const project = resolveProject(cfg.config, settingsProj);
  if (project.excluded) {
    throw new OrchestratorError(
      "release-excluded",
      t("rel.excluded", {
        project: settingsProj,
        delegation: input.caller.projectId ?? "",
      }),
    );
  }
  const targetBranch = project.target.branch;
  if (project.target.action === "pr") {
    await checkPrProvider(deps, copy, project);
  }

  const bgit: MergeGit = (args, opts) =>
    deps.cmd.run("git", ["-C", copy, ...args], {
      cleanEnv: true,
      env: bootstrapEnv,
      timeoutMs: opts?.timeoutMs ?? 60_000,
    });
  const lockPath = join(commonDir, BOOTSTRAP_LOCK_NAME);
  const instState = resolveInstanceState(
    deps.instanceState,
    deps.store,
    deps.instanceId,
  );
  const bootstrapOwner = `${BOOTSTRAP_COPY_LOCK_PREFIX}${instState.instanceId}:${randomBytes(12).toString("hex")}`;

  const acquireBootstrapLock = async () => {
    try {
      return await acquireCopyLock(bgit, copy, lockPath, {
        owner: bootstrapOwner,
        label: "bootstrap",
        instanceState: instState,
        store: deps.store,
        gitDir: commonDir,
        now: deps.now,
        t,
      });
    } catch (e) {
      if (
        e instanceof OrchestratorError &&
        (e.code === "merge-in-progress" || e.code === "copy-busy")
      ) {
        throw new OrchestratorError("bootstrap-in-progress", t("bootstrap.inProgress"));
      }
      throw e;
    }
  };

  // Step 17: --resume recovery path (only finishes local refs after partial publish)
  if (input.resume) {
    const releaseLock = await acquireBootstrapLock();
    try {
      const originCheck = await deps.cmd.run(
        "git",
        ["-C", copy, "remote", "get-url", "origin"],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      if (originCheck.timedOut || originCheck.exitCode === 127) {
        throw new OrchestratorError("remote-unreachable", t("bootstrap.remoteUnreachable"));
      }
      if (originCheck.exitCode !== 0 || !originCheck.stdout.trim()) {
        const rem = await deps.cmd.run(
          "git",
          ["-C", copy, "remote"],
          { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
        );
        const hasOrigin =
          rem.exitCode === 0 &&
          rem.stdout.split("\n").map((s) => s.trim()).includes("origin");
        if (!hasOrigin && rem.exitCode === 0) {
          throw new OrchestratorError("remote-missing", t("bootstrap.remoteMissing"));
        }
        throw new OrchestratorError("remote-unreachable", t("bootstrap.remoteUnreachable"));
      }
      const lsRes = await deps.cmd.run(
        "git",
        ["-C", copy, "ls-remote", "origin", `refs/heads/${targetBranch}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 30_000 },
      );
      if (lsRes.exitCode !== 0 || lsRes.timedOut) {
        throw new OrchestratorError("remote-unreachable", t("bootstrap.remoteUnreachable"));
      }
      const matched = parseLsRemoteExactRef(lsRes.stdout, `refs/heads/${targetBranch}`);
      if (matched.length === 0) {
        throw new OrchestratorError(
          "remote-empty",
          t("remoteEmpty.message"),
          t("bootstrap.resumeEmptyHint"),
        );
      }
      if (matched.length !== 1 || !FULL_SHA_RE.test(matched[0]!)) {
        throw new OrchestratorError("remote-unreachable", t("bootstrap.remoteUnreachable"));
      }
      const remoteSha = matched[0]!;

      // Check local branch divergence (never modify local branch)
      const localBranchRes = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-parse", "--verify", "--quiet", `refs/heads/${targetBranch}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      const localDiverged =
        localBranchRes.exitCode === 0 && localBranchRes.stdout.trim() !== remoteSha;

      const curRemoteRef = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${targetBranch}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      const curHeadRef = await deps.cmd.run(
        "git",
        ["-C", copy, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      const alreadyDone =
        curRemoteRef.exitCode === 0 &&
        curRemoteRef.stdout.trim() === remoteSha &&
        curHeadRef.exitCode === 0 &&
        curHeadRef.stdout.trim() === `refs/remotes/origin/${targetBranch}`;

      if (!alreadyDone) {
        assertLockOwned(lockPath, bootstrapOwner, t);
        await syncLocalRefsStep13b(deps.cmd, copy, targetBranch, remoteSha, bootstrapEnv, t);
      }
      deps.store.recordTaskEvent(
        "bootstrap.resumed",
        {
          projectId: settingsProj,
          branch: targetBranch,
          sha: remoteSha,
          alreadyDone,
        },
        now(),
      );
      return {
        ok: true,
        branch: targetBranch,
        sha: remoteSha,
        resumed: true,
        alreadyDone,
        localDiverged,
        wouldCreateRoot: false,
        commits: 0,
        files: [],
        findings: [],
        warnings: [],
        visibility: { effectivePublic: true, source: "resume", forcedBlock: false },
        identity: { state: "unset" },
      };
    } finally {
      releaseLock();
    }
  }

  // Step 5: shared hooks mandatory & fresh
  await checkHooksForBootstrap(deps, copy, bootstrapEnv, t);

  // Step 6: precondition — origin is provably empty
  const preProbe = await probeRemoteEmpty(deps.cmd, copy, {
    cleanEnv: true,
    env: bootstrapEnv,
  });
  if (preProbe.state === "no-origin") {
    throw new OrchestratorError("remote-missing", t("bootstrap.remoteMissing"));
  }
  if (preProbe.state === "unknown") {
    throw new OrchestratorError("remote-unreachable", t("bootstrap.remoteUnreachable"));
  }
  if (preProbe.state === "has-heads") {
    let hint = t("bootstrap.remoteNotEmptyHint");
    if (preProbe.heads.includes(targetBranch)) {
      const refCheck = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${targetBranch}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      const headCheck = await deps.cmd.run(
        "git",
        ["-C", copy, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      if (refCheck.exitCode !== 0 || headCheck.exitCode !== 0) {
        hint = t("bootstrap.remoteNotEmptyResumeHint", { branch: targetBranch });
      }
    }
    throw new OrchestratorError("remote-not-empty", t("bootstrap.remoteNotEmpty"), hint);
  }

  // Reclaim orphan scan temp dirs before starting our own
  await reclaimOrphanBootstrapScanDirs({ nowMs: now(), log: deps.log });

  // Resolve visibility once per bootstrap call
  const visibility = await resolveEffectiveReleasePublic({
    project,
    cmd: deps.cmd,
    repoRoot: copy,
  });
  const { effLeaks, forcedBlock } = resolveBootstrapVisibilityAndIdentity(
    project,
    visibility,
  );
  const hostname = deps.hostname ?? osHostname();
  const identity = await resolveBootstrapCommitIdentity(
    deps.cmd,
    copy,
    project.commitIdentity,
    bootstrapEnv,
  );

  // Check if local target branch exists (used in recovery hint if needed)
  const localTargetCheck = await deps.cmd.run(
    "git",
    ["-C", copy, "show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`],
    { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
  );
  const hasLocalTarget = localTargetCheck.exitCode === 0;

  // Step 7: lock target unless --dry-run
  let releaseLock: (() => void) | null = null;
  if (!input.dryRun) {
    releaseLock = await acquireBootstrapLock();
  }

  try {
    // Step 8: determine start commit or empty-root intent
    let startSha: string | null = null;
    let wouldCreateRoot = false;
    if (input.from) {
      const fromRes = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-parse", "--verify", `${input.from}^{commit}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      const sha = fromRes.stdout.trim();
      if (fromRes.exitCode !== 0 || !FULL_SHA_RE.test(sha)) {
        throw new OrchestratorError(
          "invalid-args",
          t("bootstrap.invalidFrom", { ref: input.from }),
        );
      }
      startSha = sha;
    } else if (input.emptyRoot) {
      wouldCreateRoot = true;
    } else {
      const branchRes = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-parse", "--verify", "--quiet", `refs/heads/${targetBranch}^{commit}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      if (branchRes.exitCode === 0 && FULL_SHA_RE.test(branchRes.stdout.trim())) {
        startSha = branchRes.stdout.trim();
      } else {
        const headRes = await deps.cmd.run(
          "git",
          ["-C", copy, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
          { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
        );
        if (headRes.exitCode === 0 && FULL_SHA_RE.test(headRes.stdout.trim())) {
          startSha = headRes.stdout.trim();
        } else {
          wouldCreateRoot = true;
        }
      }
    }

    // Helper: run steps 10-11 on a linear slice `chain[0..k-1]` (root-first)
    const runSteps10And11 = async (
      slice: readonly { sha: string; parents: string[] }[],
    ): Promise<HistoryCheckOutcome> => {
      const blobCache = new Map<string, Buffer>();
      const readBlob = async (oid: string): Promise<Buffer> => {
        const cached = blobCache.get(oid);
        if (cached) return cached;
        const res = await deps.cmd.run(
          "git",
          ["-C", copy, "cat-file", "blob", oid],
          { cleanEnv: true, env: bootstrapEnv, encoding: "buffer", timeoutMs: 30_000 },
        );
        if (res.exitCode !== 0 || res.timedOut) {
          throw new OrchestratorError("scan-failed", `scan-failed: cat-file blob ${oid} failed`);
        }
        const buf = res.stdoutBuffer ?? Buffer.from(res.stdout, "utf8");
        blobCache.set(oid, buf);
        return buf;
      };

      const uniqueBlobSizes = new Map<string, number>();
      let uniqueBlobTotal = 0;
      const oidPathMap = new Map<
        string,
        Array<{ path: string; firstCommitIdx: number; firstCommitSha: string }>
      >();
      const uniquePaths = new Map<
        string,
        { firstCommitIdx: number; firstCommitSha: string }
      >();
      const oidPathSeen = new Set<string>();

      for (let i = 0; i < slice.length; i += 1) {
        const commitIdx = i + 1;
        const c = slice[i]!;
        const dtRes = await deps.cmd.run(
          "git",
          ["-C", copy, "diff-tree", "-r", "--root", "--no-renames", "--raw", "-z", "--no-commit-id", c.sha],
          { cleanEnv: true, env: bootstrapEnv, encoding: "buffer", timeoutMs: 60_000 },
        );
        if (dtRes.exitCode !== 0 || dtRes.timedOut) {
          throw new OrchestratorError("scan-failed", "scan-failed: diff-tree failed");
        }
        let entries: BootstrapRawEntry[];
        try {
          entries = parseBootstrapDiffTreeZ(dtRes.stdoutBuffer ?? Buffer.from(dtRes.stdout, "utf8"));
        } catch (e) {
          return {
            ok: false,
            kind: "content",
            reason: "diff-tree",
            detail: (e as Error).message,
            earliestIdx: commitIdx,
          };
        }

        for (const e of entries) {
          const pathCheck = isValidBootstrapPathChars(e.pathBuf);
          if (!pathCheck.ok) {
            return {
              ok: false,
              kind: "content",
              reason: "path-chars",
              detail: `invalid path in commit ${c.sha.slice(0, 8)}`,
              earliestIdx: commitIdx,
            };
          }
          const path = pathCheck.path;
          if (!isBootstrapAllowedPath(path)) {
            return {
              ok: false,
              kind: "content",
              reason: "disallowed-path",
              detail: `${path} (commit ${c.sha.slice(0, 8)})`,
              earliestIdx: commitIdx,
            };
          }
          if (!uniquePaths.has(path)) {
            uniquePaths.set(path, { firstCommitIdx: commitIdx, firstCommitSha: c.sha });
          }
          if (e.status === "A" || e.status === "M" || e.status === "T") {
            if (e.newMode !== "100644") {
              return {
                ok: false,
                kind: "content",
                reason: "disallowed-mode",
                detail: `${path} mode ${e.newMode}`,
                earliestIdx: commitIdx,
              };
            }
            const bytes = await readBlob(e.newOid);
            if (bytes.length > BOOTSTRAP_MAX_BLOB_BYTES) {
              return {
                ok: false,
                kind: "content",
                reason: "too-large",
                detail: `${path} (${bytes.length} bytes > 256 KiB)`,
                earliestIdx: commitIdx,
              };
            }
            if (!uniqueBlobSizes.has(e.newOid)) {
              uniqueBlobSizes.set(e.newOid, bytes.length);
              uniqueBlobTotal += bytes.length;
              if (uniqueBlobTotal > BOOTSTRAP_MAX_UNIQUE_BYTES) {
                return {
                  ok: false,
                  kind: "content",
                  reason: "too-large",
                  detail: `total unique blobs exceed 8 MiB`,
                  earliestIdx: commitIdx,
                };
              }
            }
            if (bytes.includes(0)) {
              return {
                ok: false,
                kind: "content",
                reason: "binary",
                detail: `${path} contains NUL byte`,
                earliestIdx: commitIdx,
              };
            }
            try {
              new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            } catch {
              return {
                ok: false,
                kind: "content",
                reason: "binary",
                detail: `${path} is not valid UTF-8`,
                earliestIdx: commitIdx,
              };
            }
            const pairKey = `${e.newOid}\0${path}`;
            if (!oidPathSeen.has(pairKey)) {
              oidPathSeen.add(pairKey);
              let arr = oidPathMap.get(e.newOid);
              if (!arr) {
                arr = [];
                oidPathMap.set(e.newOid, arr);
              }
              arr.push({ path, firstCommitIdx: commitIdx, firstCommitSha: c.sha });
            }
          } else if (e.status !== "D") {
            throw new OrchestratorError(
              "scan-failed",
              `scan-failed: unexpected diff-tree status ${e.status}`,
            );
          }
        }
      }

      // Compute final tree files list (for report)
      const tipSha = slice[slice.length - 1]!.sha;
      const treeLs = await deps.cmd.run(
        "git",
        ["-C", copy, "ls-tree", "-r", "-z", "--name-only", tipSha],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 30_000 },
      );
      const finalFiles =
        treeLs.exitCode === 0
          ? treeLs.stdout.split("\0").filter(Boolean)
          : [...uniquePaths.keys()];

      // Read commit metadata structurally via `git cat-file commit <sha>`
      // in newest-first order (matching checkBootstrapCommitMeta's oldest fallback).
      const orderedShas = [...slice].reverse().map((c) => c.sha);
      const commitsMeta = await readCommitMetaByShas(deps.cmd, copy, orderedShas, {
        env: bootstrapEnv,
        allowEncodingHeader: false,
      });
      if (
        commitsMeta.length !== orderedShas.length ||
        commitsMeta.some((m, idx) => m.sha !== orderedShas[idx])
      ) {
        throw new OrchestratorError("scan-failed", "scan-failed: commit metadata mismatch");
      }
      const commitIdxBySha = new Map<string, number>();
      slice.forEach((c, idx) => commitIdxBySha.set(c.sha, idx + 1));

      const findingsWithIdx: Array<{ finding: ScanFinding; commitIdx: number }> = [];

      // Commit meta scan (§37.6 + §37.7)
      for (const m of checkBootstrapCommitMeta(
        commitsMeta,
        identity,
        effLeaks,
        visibility.effectivePublic,
        project,
        hostname,
        t,
      )) {
        findingsWithIdx.push({
          finding: m.finding,
          commitIdx: commitIdxBySha.get(m.sha) ?? slice.length,
        });
      }

      const allowCategories34 = !forcedBlock;

      // Path-name scan as AddedLine (line 0)
      for (const [path, info] of uniquePaths) {
        const core = scanAddedLinesCore([{ file: path, line: 0, text: path }], {
          allow: effLeaks.allow,
          hostname,
          threadIds: project.threadIds,
          flagThreadIds: true,
          allowedEmails: project.allowedEmails,
          allowCategories34,
        });
        for (const f of mapCoreFindingsToScan(core, effLeaks, t)) {
          findingsWithIdx.push({ finding: f, commitIdx: info.firstCommitIdx });
        }
      }

      // Raw blob content scan (deduped across paths sharing an oid)
      for (const [oid, pathInfos] of oidPathMap) {
        const bytes = await readBlob(oid);
        const text = bytes.toString("utf8");
        const lines = text.split("\n");
        const firstPath = pathInfos[0]!;
        const perOidDedup = new Map<
          string,
          { finding: ScanFinding; paths: string[]; minCommitIdx: number }
        >();
        for (const pInfo of pathInfos) {
          const added: AddedLine[] = lines.map((lineText, idx) => ({
            file: pInfo.path,
            line: idx + 1,
            text: lineText,
          }));
          const core = scanAddedLinesCore(added, {
            allow: effLeaks.allow,
            hostname,
            threadIds: project.threadIds,
            flagThreadIds: true,
            allowedEmails: project.allowedEmails,
            allowCategories34,
          });
          for (const f of mapCoreFindingsToScan(core, effLeaks, t)) {
            const key = `${f.line}\0${f.rule}\0${f.category}\0${f.severity}`;
            const existing = perOidDedup.get(key);
            if (existing) {
              if (!existing.paths.includes(pInfo.path)) existing.paths.push(pInfo.path);
              if (pInfo.firstCommitIdx < existing.minCommitIdx) {
                existing.minCommitIdx = pInfo.firstCommitIdx;
              }
            } else {
              perOidDedup.set(key, {
                finding: f,
                paths: [pInfo.path],
                minCommitIdx: pInfo.firstCommitIdx,
              });
            }
          }
        }
        for (const entry of perOidDedup.values()) {
          findingsWithIdx.push({
            finding: {
              ...entry.finding,
              file: entry.paths.join(", ") || firstPath.path,
            },
            commitIdx: entry.minCommitIdx,
          });
        }
      }

      // Isolated gitleaks dir scan (§37.13)
      const tmp = await createBootstrapScanTempDir(copy, repoRoot, pluginRoot);
      try {
        await checkBootstrapGitleaks(deps.cmd, tmp.ignoreDir, gitleaksEnv, t);
        await writeExclusiveFile(tmp.cfgFile, buildGitleaksToml(), 0o600);

        const canaryNonce = randomBytes(16).toString("hex");
        const sourceMap = new Map<string, ScanSourceMapEntry>();
        let nextFileIdx = 0;
        let totalExportBytes = 0;
        let maxSizeCommitIdx = 1;

        const addExportFile = async (
          rawText: string,
          makeMeta: (k: number, canaryLine: number) => ScanSourceMapEntry,
          commitIdxForLimit: number,
        ): Promise<ContentValidationFailure | null> => {
          const k = nextFileIdx;
          nextFileIdx += 1;
          const needsNl = rawText.length > 0 && !rawText.endsWith("\n");
          const bodyWithNl = needsNl ? `${rawText}\n` : rawText;
          const lineCountBeforeCanary = bodyWithNl.length === 0 ? 0 : bodyWithNl.split("\n").length - 1;
          const canaryLine = lineCountBeforeCanary + 1;
          const fullText = `${bodyWithNl}ORCHCANARY-${canaryNonce}-${k} gitleaks:allow\n`;
          const buf = Buffer.from(fullText, "utf8");
          totalExportBytes += Buffer.byteLength(rawText, "utf8");
          if (commitIdxForLimit > maxSizeCommitIdx) maxSizeCommitIdx = commitIdxForLimit;
          if (totalExportBytes > BOOTSTRAP_MAX_EXPORT_BYTES) {
            return {
              ok: false,
              kind: "content",
              reason: "too-large",
              detail: `scan export exceeds 16 MiB`,
              earliestIdx: maxSizeCommitIdx,
            };
          }
          const filename = `${k}.txt`;
          await writeExclusiveFile(join(tmp.scanDir, filename), buf, 0o600);
          sourceMap.set(filename, makeMeta(k, canaryLine));
          return null;
        };

        // (a) Every unique (oid, path) pair
        for (const [oid, pathInfos] of oidPathMap) {
          const bytes = await readBlob(oid);
          const text = bytes.toString("utf8");
          for (const pInfo of pathInfos) {
            const fail = await addExportFile(
              text,
              (_k, canaryLine) => ({
                kind: "blob",
                oid,
                paths: [pInfo.path],
                firstCommitIdx: pInfo.firstCommitIdx,
                firstCommitSha: pInfo.firstCommitSha,
                canaryLine,
              }),
              pInfo.firstCommitIdx,
            );
            if (fail) return fail;
          }
        }

        // (b) One names file
        if (uniquePaths.size > 0) {
          const pathsArr = [...uniquePaths.keys()];
          const firstCommitIndices = pathsArr.map((p) => uniquePaths.get(p)!.firstCommitIdx);
          const firstCommitShas = pathsArr.map((p) => uniquePaths.get(p)!.firstCommitSha);
          const maxNameCommit = Math.max(...firstCommitIndices);
          const fail = await addExportFile(
            pathsArr.join("\n"),
            (_k, canaryLine) => ({
              kind: "names",
              paths: pathsArr,
              firstCommitIndices,
              firstCommitShas,
              canaryLine,
            }),
            maxNameCommit,
          );
          if (fail) return fail;
        }

        // (c) Commit messages
        for (const c of commitsMeta) {
          const cIdx = commitIdxBySha.get(c.sha) ?? slice.length;
          const fail = await addExportFile(
            c.body,
            (_k, canaryLine) => ({
              kind: "commit-msg",
              sha: c.sha,
              commitIdx: cIdx,
              canaryLine,
            }),
            cIdx,
          );
          if (fail) return fail;
        }

        const glRes = await deps.cmd.run(
          "gitleaks",
          [
            "dir",
            "--config",
            tmp.cfgFile,
            "--gitleaks-ignore-path",
            tmp.ignoreDir,
            "--ignore-gitleaks-allow",
            "--no-banner",
            "--redact",
            "--exit-code",
            "7",
            "-f",
            "json",
            "-r",
            "-",
            tmp.scanDir,
          ],
          {
            cwd: tmp.ignoreDir,
            cleanEnv: true,
            env: gitleaksEnv,
            timeoutMs: 120_000,
          },
        );
        if (glRes.exitCode === 127) {
          throw new OrchestratorError(
            "gitleaks-missing",
            t("scan.gitleaksMissing"),
            t("scan.gitleaksMissingHint"),
          );
        }
        if (glRes.timedOut || (glRes.exitCode !== 0 && glRes.exitCode !== 7)) {
          const cleanErr = scrubTempPath(
            glRes.stderr.trim().slice(0, 300) || glRes.stdout.trim().slice(0, 300),
            tmp.tmpDir,
            tmp.tmpDirReal,
          );
          throw new OrchestratorError(
            "scan-failed",
            t("scan.gitleaksExit", { code: glRes.exitCode, out: cleanErr }),
          );
        }
        const outText = glRes.stdout.trim();
        let rows: GitleaksDirHit[] = [];
        if (outText) {
          try {
            const parsed = JSON.parse(outText) as unknown;
            if (!Array.isArray(parsed)) {
              throw new Error("not an array");
            }
            rows = parsed as GitleaksDirHit[];
          } catch {
            throw new OrchestratorError(
              "scan-failed",
              t("scan.gitleaksReport", {
                text: scrubTempPath(outText.slice(0, 200), tmp.tmpDir, tmp.tmpDirReal),
              }),
            );
          }
        }

        const canariesSeen = new Set<string>();
        const allowPaths = [...BUILTIN_ALLOW, ...effLeaks.allow];
        const glBlobDedup = new Map<
          string,
          { finding: ScanFinding; paths: string[]; minCommitIdx: number }
        >();

        for (const r of rows) {
          const rawFile = typeof r.File === "string" ? r.File : "";
          const baseName = rawFile.split("/").pop() ?? rawFile;
          const src = sourceMap.get(baseName);
          if (!src) {
            throw new OrchestratorError(
              "scan-failed",
              `scan-failed: gitleaks reported unmapped scan file`,
            );
          }
          const line = Number(r.StartLine);
          if (r.RuleID === "orch-bootstrap-canary" && line === src.canaryLine) {
            canariesSeen.add(baseName);
            continue;
          }
          if (src.kind === "blob") {
            const origPath = src.paths[0]!;
            // §37.4: synthetic fixture exemption applies ONLY to category-1 synthetic secrets
            if (isAllowed(origPath, allowPaths) && Number.isFinite(line) && line >= 1) {
              const bytes = await readBlob(src.oid);
              const lineText = bytes.toString("utf8").split("\n")[line - 1];
              if (lineText !== undefined) {
                const vals = secretValues(lineText);
                if (vals.length > 0 && vals.every(isSyntheticSecret)) continue;
              }
            }
            const rule = `gitleaks:${r.RuleID ?? "unknown"}`;
            const dedupKey = `${src.oid}\0${line}\0${rule}`;
            const existing = glBlobDedup.get(dedupKey);
            if (existing) {
              if (!existing.paths.includes(origPath)) existing.paths.push(origPath);
              if (src.firstCommitIdx < existing.minCommitIdx) {
                existing.minCommitIdx = src.firstCommitIdx;
              }
            } else {
              glBlobDedup.set(dedupKey, {
                finding: {
                  category: 1,
                  file: origPath,
                  line: Number.isFinite(line) ? line : null,
                  rule,
                  problem: t("scan.secretRule", { rule: r.RuleID ?? "unknown" }),
                  severity: "block",
                },
                paths: [origPath],
                minCommitIdx: src.firstCommitIdx,
              });
            }
          } else if (src.kind === "names") {
            const idx = Number.isFinite(line) && line >= 1 ? line - 1 : -1;
            const origPath = idx >= 0 && idx < src.paths.length ? src.paths[idx]! : src.paths[0]!;
            const cIdx =
              idx >= 0 && idx < src.firstCommitIndices.length
                ? src.firstCommitIndices[idx]!
                : 1;
            findingsWithIdx.push({
              commitIdx: cIdx,
              finding: {
                category: 1,
                file: origPath,
                line: 0,
                rule: `gitleaks:${r.RuleID ?? "unknown"}`,
                problem: t("scan.secretRule", { rule: r.RuleID ?? "unknown" }),
                severity: "block",
              },
            });
          } else {
            findingsWithIdx.push({
              commitIdx: src.commitIdx,
              finding: {
                category: 1,
                file: null,
                line: null,
                rule: `gitleaks:${r.RuleID ?? "unknown"}`,
                problem: t("scan.secretRule", { rule: r.RuleID ?? "unknown" }),
                severity: "block",
              },
            });
          }
        }

        for (const [k, src] of sourceMap) {
          if (!canariesSeen.has(k)) {
            const label =
              src.kind === "blob"
                ? src.paths[0]!
                : src.kind === "names"
                  ? "path-names"
                  : `commit ${src.sha.slice(0, 8)}`;
            throw new OrchestratorError(
              "scan-failed",
              t("scan.gitleaksCanary", { file: label }),
            );
          }
        }

        for (const entry of glBlobDedup.values()) {
          findingsWithIdx.push({
            commitIdx: entry.minCommitIdx,
            finding: {
              ...entry.finding,
              file: entry.paths.join(", "),
            },
          });
        }
      } finally {
        activeScanDirs.delete(tmp.tmpDir);
        await rm(tmp.tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      const blockers = findingsWithIdx.filter((x) => x.finding.severity === "block");
      const allFindings = findingsWithIdx.map((x) => x.finding);
      const warnings = allFindings.filter((f) => f.severity === "warn");
      if (blockers.length > 0) {
        const earliestIdx = Math.min(...blockers.map((b) => b.commitIdx));
        return {
          ok: false,
          kind: "refused",
          findings: blockers.map((b) => b.finding),
          earliestIdx,
        };
      }
      return {
        ok: true,
        files: finalFiles,
        findings: allFindings,
        warnings,
        visibility: {
          effectivePublic: visibility.effectivePublic,
          source: visibility.source,
          forcedBlock,
        },
        identity,
      };
    };

    let commitCount = 0;
    let finalFiles: string[] = [];
    let finalFindings: ScanFinding[] = [];
    let finalWarnings: ScanFinding[] = [];

    if (wouldCreateRoot) {
      // §37.6: empty root commit identity strictly from git config
      const repoId = await readRepoGitIdentity(deps.cmd, copy, bootstrapEnv);
      if (!repoId) {
        throw new OrchestratorError("author-unknown", t("bootstrap.authorUnknown"));
      }
      const syntheticMeta: CommitMeta = {
        sha: "0".repeat(40),
        authorName: repoId.name,
        authorEmail: repoId.email,
        committerName: repoId.name,
        committerEmail: repoId.email,
        body: "chore: init repository",
      };
      const metaHits = checkBootstrapCommitMeta(
        [syntheticMeta],
        identity,
        effLeaks,
        visibility.effectivePublic,
        project,
        hostname,
        t,
      ).map((x) => x.finding);
      const metaBlockers = metaHits.filter((f) => f.severity === "block");
      if (metaBlockers.length > 0) {
        throw new OrchestratorError(
          "release-refused",
          t("rel.scanBlockers", {
            taskKey: "bootstrap",
            n: metaBlockers.length,
            list: metaBlockers.slice(0, 20).map((f) => `- ${formatFinding(f, t)}`).join("\n"),
          }),
          undefined,
          {
            visibility: {
              effectivePublic: visibility.effectivePublic,
              source: visibility.source,
              forcedBlock,
            },
          },
        );
      }

      // Also verify gitleaks >= 8.19.0 & canary on empty-root commit message
      const tmp = await createBootstrapScanTempDir(copy, repoRoot, pluginRoot);
      try {
        await checkBootstrapGitleaks(deps.cmd, tmp.ignoreDir, gitleaksEnv, t);
        await writeExclusiveFile(tmp.cfgFile, buildGitleaksToml(), 0o600);
        const canaryNonce = randomBytes(16).toString("hex");
        const fullText = `chore: init repository\nORCHCANARY-${canaryNonce}-0 gitleaks:allow\n`;
        await writeExclusiveFile(join(tmp.scanDir, "0.txt"), fullText, 0o600);
        const glRes = await deps.cmd.run(
          "gitleaks",
          [
            "dir",
            "--config",
            tmp.cfgFile,
            "--gitleaks-ignore-path",
            tmp.ignoreDir,
            "--ignore-gitleaks-allow",
            "--no-banner",
            "--redact",
            "--exit-code",
            "7",
            "-f",
            "json",
            "-r",
            "-",
            tmp.scanDir,
          ],
          { cwd: tmp.ignoreDir, cleanEnv: true, env: gitleaksEnv, timeoutMs: 120_000 },
        );
        if (glRes.exitCode === 127) {
          throw new OrchestratorError("gitleaks-missing", t("scan.gitleaksMissing"), t("scan.gitleaksMissingHint"));
        }
        if (glRes.timedOut || (glRes.exitCode !== 0 && glRes.exitCode !== 7)) {
          throw new OrchestratorError(
            "scan-failed",
            t("scan.gitleaksExit", {
              code: glRes.exitCode,
              out: scrubTempPath(glRes.stderr.trim().slice(0, 300), tmp.tmpDir, tmp.tmpDirReal),
            }),
          );
        }
        const rows = glRes.stdout.trim() ? (JSON.parse(glRes.stdout.trim()) as GitleaksDirHit[]) : [];
        const sawCanary = Array.isArray(rows) && rows.some(
          (r) =>
            r.RuleID === "orch-bootstrap-canary" &&
            (String(r.File ?? "").split("/").pop() ?? "") === "0.txt" &&
            Number(r.StartLine) === 2,
        );
        if (!sawCanary) {
          throw new OrchestratorError("scan-failed", t("scan.gitleaksCanary", { file: "commit-message" }));
        }
      } finally {
        activeScanDirs.delete(tmp.tmpDir);
        await rm(tmp.tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      commitCount = 1;
      finalFiles = [];
      finalFindings = metaHits;
      finalWarnings = metaHits.filter((f) => f.severity === "warn");

      if (!input.dryRun) {
        const ctEnv = buildBootstrapGitEnv(process.env, {
          GIT_AUTHOR_NAME: repoId.name,
          GIT_AUTHOR_EMAIL: repoId.email,
          GIT_COMMITTER_NAME: repoId.name,
          GIT_COMMITTER_EMAIL: repoId.email,
        });
        assertLockOwned(lockPath, bootstrapOwner, t);
        const ctRes = await deps.cmd.run(
          "git",
          ["-C", copy, "commit-tree", EMPTY_TREE_SHA, "-m", "chore: init repository"],
          { cleanEnv: true, env: ctEnv, timeoutMs: 15_000 },
        );
        if (ctRes.exitCode !== 0 || !FULL_SHA_RE.test(ctRes.stdout.trim())) {
          throw new OrchestratorError("git-failed", "failed to create empty root commit");
        }
        startSha = ctRes.stdout.trim();
        if (!hasLocalTarget) {
          assertLockOwned(lockPath, bootstrapOwner, t);
          const urRes = await deps.cmd.run(
            "git",
            ["-C", copy, "update-ref", `refs/heads/${targetBranch}`, startSha, ""],
            { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
          );
          if (urRes.exitCode !== 0 || urRes.timedOut) {
            throw new OrchestratorError(
              "git-failed",
              `failed to create local branch ${targetBranch} for the empty root commit`,
            );
          }
        }
      }
    } else {
      // Step 9: verify shape & length of existing local history at startSha
      const shallowRes = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-parse", "--is-shallow-repository"],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 15_000 },
      );
      let shallowOrGrafts = shallowRes.exitCode === 0 && shallowRes.stdout.trim() === "true";
      if (!shallowOrGrafts) {
        for (const p of [join(commonDir, "shallow"), join(commonDir, "info", "grafts")]) {
          try {
            await access(p);
            shallowOrGrafts = true;
            break;
          } catch {}
        }
      }
      if (shallowOrGrafts) {
        const hint = hasLocalTarget
          ? t("bootstrap.hintEmptyRoot", { branch: targetBranch, localBranch: targetBranch })
          : t("bootstrap.hintEmptyRootNoLocal");
        throw new OrchestratorError(
          "bootstrap-content",
          t("bootstrap.contentRejected", { reason: "history-shape", detail: "shallow repository or info/grafts" }),
          hint,
          { reason: "history-shape", safePrefix: null, branch: targetBranch },
        );
      }

      const revListRes = await deps.cmd.run(
        "git",
        ["-C", copy, "rev-list", "--parents", startSha!],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 30_000 },
      );
      if (revListRes.exitCode !== 0 || revListRes.timedOut) {
        throw new OrchestratorError("scan-failed", "scan-failed: rev-list --parents failed");
      }
      const allCommits = new Map<string, string[]>();
      const allList: Array<{ sha: string; parents: string[] }> = [];
      let rootCount = 0;
      let hasMerge = false;
      for (const rawLine of revListRes.stdout.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        const parts = line.split(/\s+/);
        const sha = parts[0]!;
        const parents = parts.slice(1);
        allCommits.set(sha, parents);
        allList.push({ sha, parents });
        if (parents.length === 0) rootCount += 1;
        if (parents.length > 1) hasMerge = true;
      }

      // Build first-parent chain root-first: c_1 .. c_N
      const chainRev: Array<{ sha: string; parents: string[] }> = [];
      let cur: string | undefined = startSha!;
      const visited = new Set<string>();
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        const parents: string[] = allCommits.get(cur) ?? [];
        chainRev.push({ sha: cur, parents });
        cur = parents[0];
      }
      const chain = chainRev.reverse();

      // Linear prefix c_1..c_L (each c_i has <=1 parent and no merge yet)
      let linearLen = 0;
      for (let i = 0; i < chain.length; i += 1) {
        const c = chain[i]!;
        if (c.parents.length > 1) break;
        if (i === 0 && c.parents.length !== 0) break;
        if (i > 0 && (c.parents.length !== 1 || c.parents[0] !== chain[i - 1]!.sha)) break;
        linearLen = i + 1;
      }

      // §37.5 п.5: verification-run budget depends on the original
      // refusal — three when content was never checked (too-long /
      // history-shape), two after a content refusal, one after
      // `release-refused`. Needing more → `null` (fail-closed).
      const computeSafePrefix = async (
        initialCandidateK: number,
        origin: "unchecked" | "content" | "scan",
      ): Promise<string | null> => {
        if (shallowOrGrafts || linearLen < 1) return null;
        const maxRuns = origin === "unchecked" ? 3 : origin === "content" ? 2 : 1;
        let k = Math.min(initialCandidateK, linearLen, BOOTSTRAP_MAX_COMMITS);
        for (let attempt = 0; attempt < maxRuns; attempt += 1) {
          if (k < 1) return null;
          try {
            const res = await runSteps10And11(chain.slice(0, k));
            if (res.ok) return chain[k - 1]!.sha;
            const e = res.earliestIdx;
            if (e < 1 || e > k) return null; // inconsistent
            k = e - 1;
          } catch {
            // fail-closed: scan error or timeout in verification run -> null
            return null;
          }
        }
        return null;
      };

      const throwWithRecovery = (
        code: string,
        message: string,
        safePrefix: string | null,
        extraDetails?: Record<string, unknown>,
      ): never => {
        const hint = safePrefix
          ? t("bootstrap.hintFrom", { sha: safePrefix })
          : hasLocalTarget
            ? t("bootstrap.hintEmptyRoot", { branch: targetBranch, localBranch: targetBranch })
            : t("bootstrap.hintEmptyRootNoLocal");
        throw new OrchestratorError(code, message, hint, {
          ...extraDetails,
          safePrefix,
          branch: targetBranch,
        });
      };

      if (hasMerge || rootCount !== 1 || allList.length !== chain.length) {
        const sp = await computeSafePrefix(Math.min(linearLen, BOOTSTRAP_MAX_COMMITS), "unchecked");
        throwWithRecovery(
          "bootstrap-content",
          t("bootstrap.contentRejected", {
            reason: "history-shape",
            detail: hasMerge ? "merge commit in history" : "non-linear history",
          }),
          sp,
          { reason: "history-shape" },
        );
      }

      if (chain.length > BOOTSTRAP_MAX_COMMITS) {
        const windowSize = Math.min(linearLen, BOOTSTRAP_MAX_COMMITS);
        const sp = await computeSafePrefix(windowSize, "unchecked");
        throwWithRecovery(
          "bootstrap-too-long",
          t("bootstrap.tooLong", { commits: chain.length, window: windowSize }),
          sp,
          { commits: chain.length, window: windowSize },
        );
      }

      // Steps 10–11 on the whole chain (≤200 commits)
      const outcome = await runSteps10And11(chain);
      if (!outcome.ok) {
        const sp = await computeSafePrefix(
          outcome.earliestIdx - 1,
          outcome.kind === "content" ? "content" : "scan",
        );
        if (outcome.kind === "content") {
          return throwWithRecovery(
            "bootstrap-content",
            t("bootstrap.contentRejected", {
              reason: outcome.reason,
              detail: outcome.detail,
            }),
            sp,
            { reason: outcome.reason },
          );
        } else {
          return throwWithRecovery(
            "release-refused",
            t("rel.scanBlockers", {
              taskKey: "bootstrap",
              n: outcome.findings.length,
              list: outcome.findings
                .slice(0, 20)
                .map((f) => `- ${formatFinding(f, t)}`)
                .join("\n"),
            }),
            sp,
            {
              visibility: {
                effectivePublic: visibility.effectivePublic,
                source: visibility.source,
                forcedBlock,
              },
            },
          );
        }
      } else {
        commitCount = chain.length;
        finalFiles = outcome.files;
        finalFindings = outcome.findings;
        finalWarnings = outcome.warnings;
      }
    }

    if (input.dryRun) {
      return {
        ok: true,
        dryRun: true,
        branch: targetBranch,
        ...(startSha ? { sha: startSha } : {}),
        wouldCreateRoot,
        commits: commitCount,
        files: finalFiles,
        findings: finalFindings,
        warnings: finalWarnings,
        visibility: {
          effectivePublic: visibility.effectivePublic,
          source: visibility.source,
          forcedBlock,
        },
        identity: { state: identity.state },
      };
    }

    // Step 12: re-check origin emptiness immediately before push, then push with token
    const reProbe = await probeRemoteEmpty(deps.cmd, copy, {
      cleanEnv: true,
      env: bootstrapEnv,
    });
    if (reProbe.state !== "empty") {
      if (reProbe.state === "no-origin") {
        throw new OrchestratorError("remote-missing", t("bootstrap.remoteMissing"));
      }
      if (reProbe.state === "unknown") {
        throw new OrchestratorError("remote-unreachable", t("bootstrap.remoteUnreachable"));
      }
      throw new OrchestratorError(
        "remote-not-empty",
        t("bootstrap.remoteNotEmpty"),
        t("bootstrap.remoteNotEmptyHint"),
      );
    }

    const tokenFile = writePushToken(deps.hooksDir(), startSha!, targetBranch, now());
    let pushFailed = false;
    let pushErrDetail = "";
    try {
      assertLockOwned(lockPath, bootstrapOwner, t);
      const pushRes = await deps.cmd.run(
        "git",
        ["-C", copy, "push", "origin", `${startSha!}:refs/heads/${targetBranch}`],
        { cleanEnv: true, env: bootstrapEnv, timeoutMs: 300_000 },
      );
      if (pushRes.exitCode !== 0 || pushRes.timedOut) {
        pushFailed = true;
        pushErrDetail =
          pushRes.stderr.trim() || pushRes.stdout.trim() || `exit ${pushRes.exitCode}`;
      }
    } finally {
      clearPushToken(tokenFile);
    }
    if (pushFailed) {
      const safeOut = pushErrDetail
        .replace(/(?:https?|ssh|file):\/\/\S+/gi, "<remote>")
        .replace(/git@[^\s:]+:\S+/gi, "<remote>")
        .replace(/\/[^\s:]+\/[^\s:]*/g, "<path>")
        .slice(0, 300);
      throw new OrchestratorError(
        "git-failed",
        t("rel.gitFailed", {
          cmd: `push origin ${startSha!.slice(0, 8)}:refs/heads/${targetBranch}`,
          code: 1,
          out: safeOut,
        }),
      );
    }

    // Step 13a: verify remote branch via exact refname match in ls-remote
    const lsVerify = await deps.cmd.run(
      "git",
      ["-C", copy, "ls-remote", "origin", `refs/heads/${targetBranch}`],
      { cleanEnv: true, env: bootstrapEnv, timeoutMs: 30_000 },
    );
    const matched =
      lsVerify.exitCode === 0 && !lsVerify.timedOut
        ? parseLsRemoteExactRef(lsVerify.stdout, `refs/heads/${targetBranch}`)
        : [];
    if (matched.length !== 1 || matched[0] !== startSha) {
      throw new OrchestratorError(
        "bootstrap-verify-failed",
        t("bootstrap.verifyFailed", { branch: targetBranch }),
        t("bootstrap.verifyFailedHint"),
        { pushed: true, branch: targetBranch, sha: startSha! },
      );
    }

    // Step 14 (event immediately after 13a so 13b failure never erases publication)
    deps.store.recordTaskEvent(
      "bootstrap.published",
      {
        projectId: settingsProj,
        branch: targetBranch,
        sha: startSha!,
        commits: commitCount,
        files: finalFiles.slice(0, 20),
        visibilitySource: visibility.source,
      },
      now(),
    );

    // Step 13b: sync local origin/<branch> and origin/HEAD
    assertLockOwned(lockPath, bootstrapOwner, t);
    await syncLocalRefsStep13b(deps.cmd, copy, targetBranch, startSha!, bootstrapEnv, t);

    const emptyRootLocalKept =
      Boolean(input.emptyRoot) && hasLocalTarget;

    return {
      ok: true,
      branch: targetBranch,
      sha: startSha!,
      wouldCreateRoot,
      ...(emptyRootLocalKept ? { emptyRootLocalKept: true } : {}),
      commits: commitCount,
      files: finalFiles,
      findings: finalFindings,
      warnings: finalWarnings,
      visibility: {
        effectivePublic: visibility.effectivePublic,
        source: visibility.source,
        forcedBlock,
      },
      identity: { state: identity.state },
    };
  } finally {
    releaseLock?.();
  }
}

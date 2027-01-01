/**
 * The range of a public result that a code review has to answer for
 * (orchestrator §64.7 п.3 and п.6, r34.96, PLUG-648).
 *
 * The same checks run twice: when the result comes back, on the tree not yet
 * committed, and again before a review's OK opens it for the host.
 */
import { readFile, writeFile } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import path from "node:path";
import {
  isBuiltinUserdiffDriver,
  isGitattributesPath,
  isGitTextBlob,
  parsePatchWithCompleteness,
  parseRawDiffZ,
  SCAN_DIFF_FLAGS,
  scanAddedLinesCore,
  scanGitConfigArgs,
  unsafeGitattributes,
  userdiffDriverConfigRegex,
  type RawDiffEntry,
} from "../hooks/leak-scan.js";
import {
  hasInvisibleReviewChars,
  isStaticReviewHiddenPath,
  loadStaticReviewProjectRules,
  reviewMaskingHidesChange,
  STATIC_REVIEW_MAX_DIFF_BYTES,
  type StaticReviewMaskRule,
} from "./public-review-rules.js";
import {
  openPrivateGitCopy,
  projectConfigHas,
  projectConfigValue,
  projectGit,
  PublicGitUnsafeError,
  TrustedGitError,
  trustedGitEnv,
  type PrivateGitCopy,
} from "./trusted-git.js";

/**
 * Строка закрепления диапазона ревью публичного результата (§64.7 п.6).
 * Её пишет только оркестратор; разбирает веб-провайдер
 * (provider-web-gemini-inner-agent §4.1 r30), и негодную строку он встречает
 * отказом хода. Форма не переводится: читатель у неё один.
 */
export function publicReviewRangeLine(base: string, head: string): string {
  return `Диапазон проверки кода: ${base}..${head}`;
}

/** The reviewer would not see the change whole, or it is outside what the
 * delegation may touch. Carries no path and no text on purpose. */
export class PublicScopeViolationError extends Error {
  readonly code = "public-scope-violation" as const;
  constructor(reason: string) {
    super(`public-scope-violation: ${reason}`);
    this.name = "PublicScopeViolationError";
  }
}

/** A finding, a hidden text or a check that could not be made (§37.11–§37.12). */
export class PublicDlpViolationError extends Error {
  readonly code = "dlp-violation" as const;
  constructor(reason: string) {
    super(`dlp-violation: ${reason}`);
    this.name = "PublicDlpViolationError";
  }
}

const NO_OID = /^0+$/;
/** Parameters of the provider's own diff (`DIFF_OPTIONS` of review-git.mjs). */
const REVIEW_DIFF_OPTIONS = [
  "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--no-renames", "--submodule=short",
] as const;
const REVIEW_BATCH_BYTES = 64_000;

const decodeText = (bytes: Buffer): string | null => {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** Effective attributes the project gives its files from outside the tree. */
export interface ProjectAttributes {
  /** `-c core.attributesFile=…` of the project, the user's files included. */
  config: string[];
}

/** §64.7 п.3: attributes that act in the project from outside the tree are
 * taken as data — a copy of `info/attributes` and the name of the attributes
 * file. Failing to establish them closes the return. */
export async function installProjectAttributes(copy: PrivateGitCopy): Promise<ProjectAttributes> {
  const read = async (file: string) => {
    try {
      return await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  try {
    const info = await read(await copy.gitPath("info/attributes"));
    if (info) await writeFile(path.join(copy.workTree, ".git", "info", "attributes"), info);
    const configured = await projectConfigValue(copy.projectRoot, "core.attributesFile", "path");
    const outside = await read(configured
      ? path.resolve(copy.projectRoot, configured)
      : path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "git", "attributes"));
    if (!outside) return { config: [] };
    const own = path.join(copy.tempDir, "attributes");
    await writeFile(own, outside);
    return { config: ["-c", `core.attributesFile=${own}`] };
  } catch {
    throw new PublicDlpViolationError("project attributes cannot be established");
  }
}

/** The system attributes file is in force for the project, so for the checks too. */
function attributesEnv(tree: string, index?: string): NodeJS.ProcessEnv {
  return trustedGitEnv({
    ...(index ? { GIT_INDEX_FILE: index } : { GIT_ATTR_SOURCE: tree }),
  });
}

export interface PublicReviewView {
  base: string;
  tree: string;
  entries: RawDiffEntry[];
  /** New-side contents of the changed files, by object id. */
  blobs: Map<string, Buffer>;
  stat: string;
  patch: string;
}

/** What the reviewer will be shown for `base..tree`, or a refusal when a
 * path, a mode, a content or the size keeps a part of it away from them. */
export async function collectPublicReviewView(
  copy: PrivateGitCopy,
  attributes: ProjectAttributes,
  base: string,
  tree: string,
  maxBytes = STATIC_REVIEW_MAX_DIFF_BYTES,
): Promise<PublicReviewView> {
  const refuse = (reason: string): never => { throw new PublicScopeViolationError(reason); };
  const options = { env: attributesEnv(tree) };
  let entries: RawDiffEntry[] = [];
  try {
    entries = parseRawDiffZ((await copy.git(
      ["diff-tree", "-r", "--raw", "-z", "--no-abbrev", "--no-renames", base, tree],
    )).stdout);
  } catch (error) {
    if (error instanceof TrustedGitError && !error.tooLarge) throw error;
    refuse("the list of changes cannot be read");
  }
  for (const entry of entries) {
    if (isStaticReviewHiddenPath(entry.path)) refuse("a path the review does not show");
    for (const [mode, oid] of [[entry.oldMode, entry.oldOid], [entry.newMode, entry.newOid]]) {
      if (NO_OID.test(oid!) && mode === "000000") continue;
      if (mode !== "100644" && mode !== "100755") refuse("not a regular file");
    }
  }
  const sides = entries.flatMap((entry) => [entry.oldOid, entry.newOid]).filter((oid) => !NO_OID.test(oid));
  let blobs = new Map<string, Buffer>();
  try {
    blobs = await copy.readBlobs(sides);
  } catch (error) {
    if (error instanceof TrustedGitError && error.tooLarge) refuse("the change is too large");
    throw error;
  }
  for (const bytes of blobs.values()) if (decodeText(bytes) === null) refuse("binary content");

  let stat = "";
  let patch = "";
  const literal = (file: string) => `:(top,literal)${file}`;
  const diff = async (extra: readonly string[], files: readonly string[]): Promise<Buffer> => {
    try {
      return (await copy.git(
        [...attributes.config, "diff", ...REVIEW_DIFF_OPTIONS, base, tree, ...extra, "--", ...files.map(literal)],
        { ...options, maxBytes: maxBytes + 1 },
      )).stdout;
    } catch (error) {
      if (error instanceof TrustedGitError && error.tooLarge) return refuse("the change is too large");
      throw error;
    }
  };
  const removed = new Set(entries.filter((entry) => entry.status === "D").map((entry) => entry.path));
  let batch: string[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    stat += decodeText(await diff(["--stat", "--stat-width=4096"], batch)) ?? refuse("binary content");
    patch += decodeText(await diff(["-U10"], batch)) ?? refuse("binary content");
    if (Buffer.byteLength(stat) + Buffer.byteLength(patch) > maxBytes) refuse("the change is too large");
    // A changed or added text hidden like this is found by the scan below.
    for (const line of (await diff(["--numstat", "-z"], batch)).toString("utf8").split("\0")) {
      if (line.startsWith("-\t-\t") && removed.has(line.slice(4))) refuse("only the statistics of a removal are shown");
    }
    batch = [];
    batchBytes = 0;
  };
  for (const { path: file } of entries) {
    const size = Buffer.byteLength(literal(file)) + 16;
    if (batchBytes + size > REVIEW_BATCH_BYTES) await flush();
    batch.push(file);
    batchBytes += size;
  }
  await flush();
  return { base, tree, entries, blobs, stat, patch };
}

/** §64.7 п.3, after the scan: invisible characters, then the masking. */
export function checkPublicReviewText(view: PublicReviewView, projectRules: readonly StaticReviewMaskRule[]): void {
  const added = parsePatchWithCompleteness(view.patch).addedLineNumbersByFile;
  for (const entry of view.entries) {
    if (hasInvisibleReviewChars(entry.path)) throw new PublicScopeViolationError("an invisible character");
    const numbers = added.get(entry.path);
    if (!numbers?.size) continue;
    // The bytes of the blob, not the patch: there a CR at the very end of a
    // file without LF looks like a CRLF.
    const lines = decodeText(view.blobs.get(entry.newOid)!)!.split("\n");
    for (const number of numbers) {
      const line = lines[number - 1];
      if (line === undefined) throw new PublicScopeViolationError("the diff does not match the tree");
      const ended = number < lines.length;
      if (hasInvisibleReviewChars(ended && line.endsWith("\r") ? line.slice(0, -1) : line)) {
        throw new PublicScopeViolationError("an invisible character");
      }
    }
  }
  if (reviewMaskingHidesChange(view, projectRules)) {
    throw new PublicScopeViolationError("the review masking hides a part of the change");
  }
}

/** §37.11 and §37.12 for a fixed tree: attribute files, effective attributes,
 * and every changed text present in the patch. Returns the added lines. */
export async function checkPublicTreeAttributes(
  copy: PrivateGitCopy,
  attributes: ProjectAttributes,
  view: Pick<PublicReviewView, "base" | "tree" | "entries" | "blobs">,
) {
  const refuse = (reason: string): never => { throw new PublicDlpViolationError(reason); };
  const changed = view.entries.filter((entry) => entry.status !== "D");
  for (const entry of changed) {
    if (!isGitattributesPath(entry.path)) continue;
    if (entry.newMode !== "100644" || unsafeGitattributes(view.blobs.get(entry.newOid)!).length) {
      refuse("a forbidden attribute file");
    }
  }
  if (changed.length) {
    const index = path.join(copy.tempDir, `attributes-${view.tree}.index`);
    const env = attributesEnv(view.tree, index);
    await copy.git(["read-tree", view.tree], { env });
    const { stdout } = await copy.git(
      [...attributes.config, "check-attr", "-z", "--stdin", "--cached", "diff", "filter"],
      { env, input: `${changed.map((entry) => entry.path).join("\0")}\0` },
    );
    const fields = stdout.toString("utf8").split("\0");
    const values = new Map<string, string>();
    for (let i = 0; i + 2 < fields.length; i += 3) values.set(`${fields[i + 1]}\0${fields[i]}`, fields[i + 2]!);
    for (const entry of changed) {
      const filter = values.get(`filter\0${entry.path}`);
      const driver = values.get(`diff\0${entry.path}`);
      if (filter === undefined || driver === undefined) refuse("incomplete attribute check");
      if (filter !== "unspecified") refuse("an attribute hides the content");
      if (driver === "unspecified" || driver === "set" || !isGitTextBlob(view.blobs.get(entry.newOid)!)) continue;
      if (!isBuiltinUserdiffDriver(driver!) ||
        await projectConfigHas(copy.projectRoot, userdiffDriverConfigRegex(driver!))) {
        refuse("an attribute hides the content");
      }
    }
  }
  const { stdout } = await copy.git(
    [...scanGitConfigArgs(), ...attributes.config, "diff", ...SCAN_DIFF_FLAGS, "--unified=0", view.base, view.tree],
    { env: attributesEnv(view.tree) },
  );
  const text = decodeText(stdout) ?? refuse("the diff is not text");
  const parsed = parsePatchWithCompleteness(text);
  for (const entry of changed) {
    const bytes = view.blobs.get(entry.newOid)!;
    if (entry.newOid !== entry.oldOid && bytes.length && isGitTextBlob(bytes) && !parsed.filesWithValidHunk.has(entry.path)) {
      refuse("the diff hides a text");
    }
  }
  return parsed.addedLines;
}

/** The project's `leaks` settings as the shared pre-commit gate sees them.
 * `excluded` is ignored on purpose: it does not lift this scan. */
async function projectLeakRules(projectRoot: string) {
  const dir = (await projectGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
    .stdout.toString("utf8").replace(/\n$/, "");
  let raw: string;
  try {
    raw = await readFile(path.join(dir, "orchestrator-leaks.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const snapshot = JSON.parse(raw) as Record<string, unknown>;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
  return {
    allow: strings(snapshot.allow),
    allowedEmails: strings(snapshot.allowedEmails),
    ...(typeof snapshot.threadIds === "boolean" ? { threadIds: snapshot.threadIds } : {}),
    ...(typeof snapshot.hostname === "string" && snapshot.hostname ? { hostname: snapshot.hostname } : {}),
  };
}

/** §64.7 п.3: the last scan before the commit. Any finding of any category,
 * a hidden or incomplete diff and an unavailable check all block. */
export async function scanPublicTree(
  copy: PrivateGitCopy,
  attributes: ProjectAttributes,
  view: PublicReviewView,
  scan: typeof scanAddedLinesCore = scanAddedLinesCore,
): Promise<void> {
  let findings: number;
  try {
    const added = await checkPublicTreeAttributes(copy, attributes, view);
    findings = scan(added, {
      hostname: osHostname(), ...await projectLeakRules(copy.projectRoot), flagThreadIds: true,
    }).length;
  } catch (error) {
    if (error instanceof PublicDlpViolationError) throw error;
    throw new PublicDlpViolationError("a mandatory check is unavailable");
  }
  if (findings) throw new PublicDlpViolationError(`${findings} finding(s) in the added lines`);
}

/** §64.7 п.6, the second barrier: could the static reviewer see all of
 * `base..head`? `null` — yes; otherwise the refusal code. Anything that
 * cannot be established is a refusal as well. */
export async function publicReviewRangeProblem(input: {
  repoRoot: string;
  base: string;
  head: string;
  projectId: string | null;
}): Promise<string | null> {
  let copy: PrivateGitCopy | null = null;
  try {
    copy = await openPrivateGitCopy(input.repoRoot);
    const attributes = await installProjectAttributes(copy);
    const tree = await copy.line(["rev-parse", "--verify", "--quiet", "--end-of-options", `${input.head}^{tree}`]);
    const view = await collectPublicReviewView(copy, attributes, input.base, tree);
    await checkPublicTreeAttributes(copy, attributes, view);
    checkPublicReviewText(view, await loadStaticReviewProjectRules(input.projectId));
    return null;
  } catch (error) {
    return error instanceof PublicScopeViolationError || error instanceof PublicDlpViolationError ||
      error instanceof PublicGitUnsafeError
      ? error.code
      : "public-review-range-unreadable";
  } finally {
    await copy?.close().catch(() => undefined);
  }
}

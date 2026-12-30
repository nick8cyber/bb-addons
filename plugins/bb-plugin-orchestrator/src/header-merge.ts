/**
 * §57.3–§57.5 (r34.89, PLUG-607): merging a document header (`updated:`,
 * `revision:`, the preamble status line) when the task and the target branch
 * both added their own revision record.
 *
 * `resolveHeaderConflicts` turns three texts into one text or a refusal. The
 * rest works on an unfinished `git merge`: release (`planHeaderMerge` +
 * `stageHeaderMerge`) takes every conflict or nothing, the executor's
 * `bb orchestrator resolve-header` (`runResolveHeader`) leaves body conflicts
 * in place with their markers.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { BbCliResult } from "./bb-cli.js";
import type { CmdRunner, CmdRunOptions } from "./cmd.js";
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import type { OrchestratorInstanceState } from "./instance-state.js";
import {
  MERGE_COPY_LOCK_PREFIX,
  MERGE_LOCK_NAME,
  acquireCopyLock,
} from "./merge.js";
import {
  HEADER_TAIL_SEP_RE,
  MAX_THREE_WAY_BLOB_BYTES,
  MAX_THREE_WAY_CONFLICT_HUNKS,
  PREAMBLE_STATUS_PREFIX_RE,
  computeSafeMarkerSize,
  detectFirstH2Index,
  detectFrontmatterEnd,
  diffTokensMinimal,
  extractLeadingRevision,
  extractYamlKey,
  isDocOrSpecPath,
  isLineOwnedBySide,
  normalizeTokenEdits,
  parseDiff3MergeOutput,
  parseFrontmatterRevisionValue,
  replaceStrictRevisionInDelta,
  shiftedInsertionTokens,
  splitLinesExact,
  stripCommonPrefixSuffixTriple,
  stripTrailingCR,
  tokenizeHeaderLine,
  verifyAdditiveHeaderLineMerge,
  verifyConflictResolution,
  type AdditiveHeaderLineZone,
  type Diff3ConflictHunk,
  type NormalizedTokenEdit,
  type SideLineSets,
} from "./spec-gate.js";
import type { DelegationStore } from "./store.js";

// ── §57.3: three texts → one text ──────────────────────────────────────

export type HeaderMergeReason =
  /** A conflict outside the header zones (`allowBodyConflicts` off). */
  | "body-conflict"
  /** Nothing to merge: no conflict sits in the header. */
  | "no-header-conflict"
  | "date-format"
  | "revision-format"
  | "revision-parts"
  | "quotes"
  | "line-endings"
  /** A side rewrote or removed a part of the base record. */
  | "not-single-insert"
  | "different-places"
  /** Two header lines ask for different numbers. */
  | "revision-mismatch"
  | "self-check"
  | "too-large"
  | "not-text"
  | "too-many-conflicts"
  | "git-error";

export type ResolveHeaderConflictsResult =
  | {
      ok: true;
      text: string;
      /** Conflicts left in `text` with diff3 markers. */
      bodyConflicts: number;
      /** The task's revision number before and after; null — no number. */
      oldRev: string | null;
      newRev: string | null;
    }
  | { ok: false; reason: HeaderMergeReason };

type LineMerge =
  | { ok: true; line: string; rev: { from: string; to: string } | null }
  | { ok: false; reason: HeaderMergeReason };

const DATE_LINE_RE = /^(?:updated|date)\s*:\s*(["']?)(\d{4}-\d{2}-\d{2})\1\s*$/;
const HEADER_KEYS: ReadonlySet<string> = new Set(["updated", "date", "revision"]);

/** Later of the two dates; the whole line of the side that has it. */
function mergeDateLine(spec: string, target: string): LineMerge {
  if (spec === target) return { ok: true, line: spec, rev: null };
  const s = DATE_LINE_RE.exec(stripTrailingCR(spec));
  const t = DATE_LINE_RE.exec(stripTrailingCR(target));
  if (!s || !t) return { ok: false, reason: "date-format" };
  return { ok: true, line: t[2]! > s[2]! ? target : spec, rev: null };
}

function revisionParts(rev: string): bigint[] | null {
  const parts = rev.split(".");
  // `34.09` + 1 has no obvious spelling — refuse instead of guessing.
  if (parts.some((part) => !/^(?:0|[1-9]\d*)$/.test(part))) return null;
  return parts.map((part) => BigInt(part));
}

/** §57.3 п.3: the number the merged line gets. */
function mergedRevision(
  baseRev: string,
  specRev: string,
  targetRev: string,
): { ok: true; rev: string } | { ok: false; reason: HeaderMergeReason } {
  // The task edited the record without taking a number of its own: there is
  // nothing to renumber, and the document check accepts only the target's one.
  if (specRev === baseRev) return { ok: true, rev: targetRev };
  const s = revisionParts(specRev);
  const t = revisionParts(targetRev);
  if (!s || !t) return { ok: false, reason: "revision-format" };
  if (s.length !== t.length) return { ok: false, reason: "revision-parts" };
  const at = s.findIndex((part, i) => part !== t[i]);
  if (at >= 0 && s[at]! > t[at]!) return { ok: true, rev: specRev };
  return { ok: true, rev: [...t.slice(0, -1), t[t.length - 1]! + 1n].join(".") };
}

type SideInsertion =
  | { kind: "none" }
  | { kind: "insert"; edit: NormalizedTokenEdit }
  | { kind: "rewrite" };

function sideInsertion(baseTokens: string[], sideText: string): SideInsertion {
  const raw = diffTokensMinimal(baseTokens, tokenizeHeaderLine(sideText));
  if (!raw) return { kind: "rewrite" };
  if (raw.length === 0) return { kind: "none" };
  const edits = normalizeTokenEdits(baseTokens, raw);
  return edits.length === 1 && edits[0]!.isPureInsert
    ? { kind: "insert", edit: edits[0]! }
    : { kind: "rewrite" };
}

/** §57.3 п.4: the task's insertion, then the target's, the rest from the base. */
function mergeTails(
  base: string,
  spec: string,
  target: string,
  renumber: (text: string) => string,
): { ok: true; tail: string } | { ok: false; reason: HeaderMergeReason } {
  if (base.trim() === "") {
    const s = /^ \((.+)\)$/.exec(spec);
    const t = /^ \((.+)\)$/.exec(target);
    if (s && t) return { ok: true, tail: ` (${renumber(s[1]!)}; ${t[1]})` };
  }
  const tokens = tokenizeHeaderLine(base);
  const s = sideInsertion(tokens, spec);
  const t = sideInsertion(tokens, target);
  if (s.kind === "rewrite" || t.kind === "rewrite") {
    return { ok: false, reason: "not-single-insert" };
  }
  const sLo = s.kind === "insert" ? s.edit.pMin : 0;
  const sHi = s.kind === "insert" ? s.edit.pMax : tokens.length;
  const tLo = t.kind === "insert" ? t.edit.pMin : 0;
  const tHi = t.kind === "insert" ? t.edit.pMax : tokens.length;
  const at = Math.max(sLo, tLo);
  if (at > Math.min(sHi, tHi)) return { ok: false, reason: "different-places" };
  const specText = s.kind === "insert" ? shiftedInsertionTokens(s.edit, at).join("") : "";
  const targetText = t.kind === "insert" ? shiftedInsertionTokens(t.edit, at).join("") : "";
  return {
    ok: true,
    tail:
      tokens.slice(0, at).join("") +
      renumber(specText) +
      targetText +
      tokens.slice(at).join(""),
  };
}

function mergeRevisionLine(
  base: string,
  spec: string,
  target: string,
  zone: AdditiveHeaderLineZone,
): LineMerge {
  const b = extractLeadingRevision(stripTrailingCR(base), zone);
  const s = extractLeadingRevision(stripTrailingCR(spec), zone);
  const t = extractLeadingRevision(stripTrailingCR(target), zone);
  if (spec === target || spec === base) return { ok: true, line: target, rev: null };
  if (target === base) {
    return {
      ok: true,
      line: spec,
      rev: b && s && s.rev !== b.rev ? { from: s.rev, to: s.rev } : null,
    };
  }

  const cr = base.endsWith("\r");
  if (spec.endsWith("\r") !== cr || target.endsWith("\r") !== cr) {
    return { ok: false, reason: "line-endings" };
  }
  let quote = "";
  if (zone === "frontmatter-revision") {
    const quotes = [base, spec, target].map(
      (line) => parseFrontmatterRevisionValue(stripTrailingCR(line))?.quote,
    );
    if (quotes.some((q) => q === undefined || q !== quotes[0])) {
      return { ok: false, reason: "quotes" };
    }
    quote = quotes[0]!;
  }
  if (!b || !s || !t || b.head !== s.head || s.head !== t.head) {
    return { ok: false, reason: "revision-format" };
  }
  const number = mergedRevision(b.rev, s.rev, t.rev);
  if (!number.ok) return number;
  const renumber = (text: string): string =>
    number.rev !== s.rev && s.rev !== b.rev
      ? replaceStrictRevisionInDelta(text, s.rev, number.rev)
      : text;

  let tail = mergeTails(b.tail, s.tail, t.tail, renumber);
  if (!tail.ok) {
    // «Ревизия 12 — …»: the same separator after the number on every side.
    const sep = [b.tail, s.tail, t.tail].map((x) => HEADER_TAIL_SEP_RE.exec(x)?.[1]);
    if (sep[0] !== undefined && sep[0] === sep[1] && sep[1] === sep[2]) {
      const cut = sep[0].length;
      const stripped = mergeTails(
        b.tail.slice(cut),
        s.tail.slice(cut),
        t.tail.slice(cut),
        renumber,
      );
      if (stripped.ok) tail = { ok: true, tail: sep[0] + stripped.tail };
    }
  }
  if (!tail.ok) return tail;
  const line = `${b.head}${number.rev}${tail.tail}${quote}${cr ? "\r" : ""}`;
  if (
    !verifyAdditiveHeaderLineMerge({
      baseLine: base,
      specLine: spec,
      targetLine: target,
      resolvedLine: line,
      zone,
    })
  ) {
    return { ok: false, reason: "self-check" };
  }
  return {
    ok: true,
    line,
    rev: s.rev !== b.rev ? { from: s.rev, to: number.rev } : null,
  };
}

type HunkZone =
  | { zone: "frontmatter" }
  | { zone: "status"; prefix: string[]; suffix: string[]; base: string; spec: string; target: string }
  | { zone: "body" };

/** §57.3 п.1: which zone each conflict belongs to. */
function classifyHunks(cleanSegments: string[][], hunks: Diff3ConflictHunk[]): HunkZone[] {
  // The merged file as the task sees it: line positions for the zone borders.
  const view: string[] = [...cleanSegments[0]!];
  const starts: number[] = [];
  hunks.forEach((hunk, i) => {
    starts.push(view.length);
    view.push(...hunk.specLines, ...cleanSegments[i + 1]!);
  });
  const isFence = (line: string) => stripTrailingCR(line) === "---";
  const opened = cleanSegments[0]!.length > 0 && isFence(cleanSegments[0]![0]!);
  const fmEnd = opened ? detectFrontmatterEnd(view) : -1;
  const afterFm = fmEnd + 1;
  const firstH2 = detectFirstH2Index(view, afterFm);
  // A conflict over the closing `---` moves the border itself.
  const borderUnsure = hunks.some(
    (hunk, i) =>
      starts[i]! <= Math.max(fmEnd, 0) &&
      [...hunk.specLines, ...hunk.baseLines, ...hunk.targetLines].some(isFence),
  );

  return hunks.map((hunk, i): HunkZone => {
    const { baseLines, specLines, targetLines } = hunk;
    if (borderUnsure) return { zone: "body" };
    const start = starts[i]!;
    if (fmEnd > 0 && start >= 1 && start < fmEnd) {
      const sameKeys =
        baseLines.length > 0 &&
        baseLines.length === specLines.length &&
        specLines.length === targetLines.length &&
        baseLines.every((line, j) => {
          const key = extractYamlKey(line);
          return (
            key !== null &&
            HEADER_KEYS.has(key) &&
            extractYamlKey(specLines[j]!) === key &&
            extractYamlKey(targetLines[j]!) === key
          );
        });
      return { zone: sameKeys ? "frontmatter" : "body" };
    }
    const { prefix, suffix, baseCore, specCore, targetCore } =
      stripCommonPrefixSuffixTriple(baseLines, specLines, targetLines);
    if (baseCore.length === 1 && specCore.length === 1 && targetCore.length === 1) {
      const at = start + prefix.length;
      const core = [baseCore[0]!, specCore[0]!, targetCore[0]!];
      if (
        at >= afterFm &&
        at < firstH2 &&
        at < afterFm + 30 &&
        core.every((line) => PREAMBLE_STATUS_PREFIX_RE.test(stripTrailingCR(line).trimStart()))
      ) {
        return {
          zone: "status",
          prefix,
          suffix,
          base: core[0]!,
          spec: core[1]!,
          target: core[2]!,
        };
      }
    }
    return { zone: "body" };
  });
}

/** `revision:` of the frontmatter, else the number of the preamble status line. */
function documentRevision(text: string): string | null {
  const { lines } = splitLinesExact(text);
  const fmEnd = detectFrontmatterEnd(lines);
  for (const line of lines.slice(1, Math.max(fmEnd, 1))) {
    if (extractYamlKey(line) !== "revision") continue;
    return extractLeadingRevision(stripTrailingCR(line), "frontmatter-revision")?.rev ?? null;
  }
  const preamble = lines.slice(fmEnd + 1, Math.min(detectFirstH2Index(lines, fmEnd + 1), fmEnd + 31));
  const status = preamble.find((line) =>
    PREAMBLE_STATUS_PREFIX_RE.test(stripTrailingCR(line).trimStart()),
  );
  return status
    ? extractLeadingRevision(stripTrailingCR(status), "preamble-status")?.rev ?? null
    : null;
}

/** The merged file with conflicts in diff3 form, by the document check's own command. */
async function mergeFileDiff3(
  cmd: CmdRunner,
  cwd: string,
  texts: { base: string; spec: string; target: string },
  markerSize: number,
): Promise<BbCliResult | null> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "bb-orch-header-merge-"));
    const paths = { spec: join(dir, "spec"), base: join(dir, "base"), target: join(dir, "target") };
    await Promise.all([
      writeFile(paths.spec, texts.spec, "utf8"),
      writeFile(paths.base, texts.base, "utf8"),
      writeFile(paths.target, texts.target, "utf8"),
    ]);
    return await cmd.run(
      "git",
      [
        "merge-file", "--diff3", `--marker-size=${markerSize}`, "-p",
        "-L", "__ORCH_SPEC__", "-L", "__ORCH_BASE__", "-L", "__ORCH_TARGET__",
        paths.spec, paths.base, paths.target,
      ],
      { cwd },
    );
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const gitAnswered = (res: BbCliResult | null): res is BbCliResult =>
  Boolean(res) && !res!.timedOut && !res!.signal && !res!.spawnError;

/**
 * §57.3: merges the header conflicts of one document. With
 * `allowBodyConflicts` the other conflicts stay in the text between ordinary
 * diff3 markers; without it any of them is a refusal.
 */
export async function resolveHeaderConflicts(params: {
  cmd: CmdRunner;
  cwd: string;
  baseText: string;
  specText: string;
  targetText: string;
  allowBodyConflicts?: { spec: string; base: string; target: string };
}): Promise<ResolveHeaderConflictsResult> {
  const { cmd, cwd, baseText, specText, targetText, allowBodyConflicts: labels } = params;
  const fail = (reason: HeaderMergeReason): ResolveHeaderConflictsResult => ({ ok: false, reason });
  const texts = [baseText, specText, targetText];
  if (texts.some((text) => Buffer.byteLength(text, "utf8") > MAX_THREE_WAY_BLOB_BYTES)) {
    return fail("too-large");
  }
  if (texts.some((text) => text.includes("\0"))) return fail("not-text");

  const markerSize = computeSafeMarkerSize(...texts);
  const merged = await mergeFileDiff3(
    cmd,
    cwd,
    { base: baseText, spec: specText, target: targetText },
    markerSize,
  );
  if (!gitAnswered(merged) || merged.exitCode < 0 || merged.exitCode > 127) return fail("git-error");
  if (merged.exitCode === 0) return fail("no-header-conflict");
  if (merged.exitCode > MAX_THREE_WAY_CONFLICT_HUNKS) return fail("too-many-conflicts");
  const parsed = parseDiff3MergeOutput(merged.stdout, markerSize);
  if (!parsed.ok || parsed.hunks.length !== merged.exitCode) return fail("git-error");

  const { cleanSegments, hunks } = parsed;
  const zones = classifyHunks(cleanSegments, hunks);
  const bodyConflicts = zones.filter((z) => z.zone === "body").length;
  if (bodyConflicts > 0 && !labels) return fail("body-conflict");
  if (bodyConflicts === hunks.length) return fail("no-header-conflict");

  // Header lines first: they decide the task's new number.
  const revisions: Array<{ from: string; to: string }> = [];
  const resolved: Array<string[] | null> = [];
  for (let i = 0; i < hunks.length; i++) {
    const zone = zones[i]!;
    const hunk = hunks[i]!;
    if (zone.zone === "body") {
      resolved.push(null);
      continue;
    }
    const lines: LineMerge[] =
      zone.zone === "status"
        ? [mergeRevisionLine(zone.base, zone.spec, zone.target, "preamble-status")]
        : hunk.baseLines.map((base, j) =>
            extractYamlKey(base) === "revision"
              ? mergeRevisionLine(
                  base,
                  hunk.specLines[j]!,
                  hunk.targetLines[j]!,
                  "frontmatter-revision",
                )
              : mergeDateLine(hunk.specLines[j]!, hunk.targetLines[j]!),
          );
    const out: string[] = [];
    for (const line of lines) {
      if (!line.ok) return fail(line.reason);
      out.push(line.line);
      if (line.rev) revisions.push(line.rev);
    }
    resolved.push(
      zone.zone === "status" ? [...zone.prefix, ...out, ...zone.suffix] : out,
    );
  }
  const rev = revisions[0] ?? null;
  if (rev && revisions.some((r) => r.from !== rev.from || r.to !== rev.to)) {
    return fail("revision-mismatch");
  }

  // §57.3 п.5: the task's own lines follow the new number, nobody else's do.
  const sets: SideLineSets = {
    base: new Set(splitLinesExact(baseText).lines),
    spec: new Set(splitLinesExact(specText).lines),
    target: new Set(splitLinesExact(targetText).lines),
  };
  const renumberOwn = (line: string): string =>
    rev && rev.from !== rev.to && isLineOwnedBySide(line, "spec", sets)
      ? replaceStrictRevisionInDelta(line, rev.from, rev.to)
      : line;

  const eol = cleanSegments[0]?.[0]?.endsWith("\r") ? "\r" : "";
  const out: string[] = cleanSegments[0]!.map(renumberOwn);
  hunks.forEach((hunk, i) => {
    const header = resolved[i];
    if (header) {
      out.push(...header);
    } else {
      out.push(
        `<<<<<<< ${labels!.spec}${eol}`,
        ...hunk.specLines.map(renumberOwn),
        `||||||| ${labels!.base}${eol}`,
        ...hunk.baseLines,
        `=======${eol}`,
        ...hunk.targetLines,
        `>>>>>>> ${labels!.target}${eol}`,
      );
    }
    out.push(...cleanSegments[i + 1]!.map(renumberOwn));
  });
  const text = out.join("\n") + (parsed.endsWithNewline ? "\n" : "");

  // A clean `revision:` line the renumbering could not reach (quoted value).
  const newRev = documentRevision(text);
  if (rev && rev.from !== rev.to && newRev === rev.from) return fail("revision-mismatch");
  if (bodyConflicts === 0) {
    const check = verifyConflictResolution({
      parsed,
      publishedText: text,
      baseEndsWithNewline: baseText.endsWith("\n"),
      specEndsWithNewline: specText.endsWith("\n"),
      targetEndsWithNewline: targetText.endsWith("\n"),
      baseText,
      specText,
      targetText,
    });
    if (!check.ok) return fail("self-check");
  }
  return { ok: true, text, bodyConflicts, oldRev: documentRevision(specText), newRev };
}

export const headerMergeReasonText = (reason: HeaderMergeReason, t: T = T_RU): string =>
  t(`hdr.${reason}`);

// ── Unfinished merge: reading and writing the copy ─────────────────────

const SHA_RE = /^[0-9a-f]{40,64}$/;

interface StageEntry {
  mode: string;
  oid: string;
}

export interface UnmergedEntry {
  path: string;
  base?: StageEntry;
  spec?: StageEntry;
  target?: StageEntry;
}

const runGit = (
  cmd: CmdRunner,
  cwd: string,
  args: string[],
  opts: CmdRunOptions = {},
): Promise<BbCliResult | null> => cmd.run("git", args, { ...opts, cwd }).catch(() => null);

/** Conflicted paths of the index; null — git gave no answer. */
export async function listUnmergedEntries(
  cmd: CmdRunner,
  cwd: string,
): Promise<UnmergedEntry[] | null> {
  const res = await runGit(cmd, cwd, ["ls-files", "-u", "-z"]);
  if (!gitAnswered(res) || res.exitCode !== 0) return null;
  const byPath = new Map<string, UnmergedEntry>();
  for (const record of res.stdout.split("\0")) {
    if (!record) continue;
    const m = /^([0-7]{6}) ([0-9a-f]{40,64}) ([123])\t([\s\S]+)$/.exec(record);
    if (!m) return null;
    const entry = byPath.get(m[4]!) ?? { path: m[4]! };
    const side = m[3] === "1" ? "base" : m[3] === "2" ? "spec" : "target";
    entry[side] = { mode: m[1]!, oid: m[2]! };
    byPath.set(entry.path, entry);
  }
  return [...byPath.values()];
}

/** Exact text of a git object; `not-text` when it does not survive UTF-8. */
async function readBlobText(
  cmd: CmdRunner,
  cwd: string,
  object: string,
): Promise<{ ok: true; text: string } | { ok: false; reason: HeaderMergeReason }> {
  const size = await runGit(cmd, cwd, ["cat-file", "-s", object]);
  if (!gitAnswered(size) || size.exitCode !== 0) return { ok: false, reason: "git-error" };
  // Conflict markers make the merged file longer than any of its versions.
  if (Number(size.stdout.trim()) > MAX_THREE_WAY_BLOB_BYTES * 3) {
    return { ok: false, reason: "too-large" };
  }
  const res = await runGit(cmd, cwd, ["cat-file", "blob", object], { encoding: "buffer" });
  if (!gitAnswered(res) || res.exitCode !== 0) return { ok: false, reason: "git-error" };
  if (res.stdoutBuffer && !Buffer.from(res.stdout, "utf8").equals(res.stdoutBuffer)) {
    return { ok: false, reason: "not-text" };
  }
  return { ok: true, text: res.stdout };
}

const isPlainDocument = (entry: UnmergedEntry): boolean =>
  [entry.base, entry.spec, entry.target].every((stage) => stage?.mode === "100644");

async function resolveUnmergedEntry(
  cmd: CmdRunner,
  cwd: string,
  entry: UnmergedEntry,
  allowBodyConflicts?: { spec: string; base: string; target: string },
): Promise<ResolveHeaderConflictsResult> {
  const texts: string[] = [];
  for (const stage of [entry.base!, entry.spec!, entry.target!]) {
    const blob = await readBlobText(cmd, cwd, stage.oid);
    if (!blob.ok) return blob;
    texts.push(blob.text);
  }
  return resolveHeaderConflicts({
    cmd,
    cwd,
    baseText: texts[0]!,
    specText: texts[1]!,
    targetText: texts[2]!,
    allowBodyConflicts,
  });
}

export interface HeaderMergeFile {
  path: string;
  text: string;
  oldRev: string | null;
  newRev: string | null;
}

export type HeaderMergePlan =
  | { ok: true; files: HeaderMergeFile[] }
  /** `bodyPaths` — files with a conflict outside the header; else `reason`. */
  | { ok: false; bodyPaths: string[]; reason?: string };

/**
 * §57.4 п.1: can the stopped merge be finished by header rules alone. Reads
 * only; an empty conflict list is a refusal — the merge failed for another
 * reason (timeout, hook), and there is nothing to resolve.
 */
export async function planHeaderMerge(
  cmd: CmdRunner,
  cwd: string,
  t: T = T_RU,
): Promise<HeaderMergePlan> {
  const entries = await listUnmergedEntries(cmd, cwd);
  if (!entries) return { ok: false, bodyPaths: [], reason: headerMergeReasonText("git-error", t) };
  if (entries.length === 0) return { ok: false, bodyPaths: [] };
  const files: HeaderMergeFile[] = [];
  const bodyPaths: string[] = [];
  let reason: string | undefined;
  for (const entry of entries) {
    if (
      !/\.md$/i.test(entry.path) ||
      !isDocOrSpecPath(entry.path) ||
      !isPlainDocument(entry)
    ) {
      bodyPaths.push(entry.path);
      continue;
    }
    const res = await resolveUnmergedEntry(cmd, cwd, entry);
    if (res.ok) {
      files.push({ path: entry.path, text: res.text, oldRev: res.oldRev, newRev: res.newRev });
    } else if (res.reason === "body-conflict" || res.reason === "no-header-conflict") {
      bodyPaths.push(entry.path);
    } else {
      reason ??= `${entry.path}: ${headerMergeReasonText(res.reason, t)}`;
    }
  }
  return bodyPaths.length > 0 || reason
    ? { ok: false, bodyPaths, reason }
    : { ok: true, files };
}

/**
 * Writes the files and stages the finished ones in one `git add`. Any failure
 * puts the previous contents back. Answers the staged object ids by path.
 */
async function writeAndStage(
  cmd: CmdRunner,
  cwd: string,
  files: Array<{ path: string; text: string; stage: boolean }>,
): Promise<Map<string, string> | null> {
  const originals: Array<{ file: string; content: Buffer }> = [];
  try {
    for (const { path, text } of files) {
      const file = join(cwd, path);
      if (!(await lstat(file)).isFile()) throw new Error(`not a regular file: ${path}`);
      originals.push({ file, content: await readFile(file) });
      await writeFile(file, text, "utf8");
    }
    const staged = files.filter((f) => f.stage);
    const oids = new Map<string, string>();
    for (const { path, text } of staged) {
      const hash = await runGit(cmd, cwd, ["hash-object", "--stdin"], { stdin: text });
      const oid = hash?.stdout.trim() ?? "";
      if (!gitAnswered(hash) || hash.exitCode !== 0 || !SHA_RE.test(oid)) {
        throw new Error(`git hash-object: ${path}`);
      }
      oids.set(path, oid);
    }
    if (staged.length > 0) {
      const add = await runGit(cmd, cwd, [
        "add", "--", ...staged.map((f) => `:(literal)${f.path}`),
      ]);
      if (!gitAnswered(add) || add.exitCode !== 0) throw new Error("git add");
    }
    return oids;
  } catch {
    for (const { file, content } of originals) {
      await writeFile(file, content).catch(() => {});
    }
    return null;
  }
}

/** §57.4 п.2: writes and stages the plan; true — the index holds exactly it. */
export async function stageHeaderMerge(
  cmd: CmdRunner,
  cwd: string,
  files: HeaderMergeFile[],
): Promise<Map<string, string> | null> {
  const oids = await writeAndStage(cmd, cwd, files.map((f) => ({ ...f, stage: true })));
  if (!oids) return null;
  const left = await listUnmergedEntries(cmd, cwd);
  if (!left || left.length > 0) return null;
  return (await treeHoldsFiles(cmd, cwd, "", oids)) ? oids : null;
}

/** Every path of `oids` has that very content in `<rev>` (`""` — the index). */
export async function treeHoldsFiles(
  cmd: CmdRunner,
  cwd: string,
  rev: string,
  oids: ReadonlyMap<string, string>,
): Promise<boolean> {
  for (const [path, oid] of oids) {
    const res = await runGit(cmd, cwd, ["rev-parse", "--verify", "--quiet", `${rev}:${path}`]);
    if (!gitAnswered(res) || res.exitCode !== 0 || res.stdout.trim() !== oid) return false;
  }
  return true;
}

// ── §57.5: `bb orchestrator resolve-header` ────────────────────────────

export const HEADER_MERGE_REFUSED_CODE = "header-merge-refused";

export interface ResolveHeaderDeps {
  cmd: CmdRunner;
  store?: DelegationStore;
  /** The caller thread's working copy and the host it lives on. */
  environment(threadId: string): Promise<{ path?: string | null; hostId?: string | null } | null>;
  localHostId(): Promise<string | null | undefined> | string | null | undefined;
  /** The branch the thread's project publishes to (§44.1 п.1). */
  targetBranch(threadId: string): Promise<string> | string;
  instanceId: string;
  instanceState?: OrchestratorInstanceState;
  now?: () => number;
  t?: T;
}

export interface ResolveHeaderOutcome {
  ok: true;
  /** Merged completely and staged. */
  resolved: Array<{ path: string; oldRev: string | null; newRev: string | null }>;
  /** Still conflicted; `headerResolved` — only body conflicts are left. */
  remaining: Array<{ path: string; headerResolved: boolean; reason: string }>;
}

/** The merged file without marker labels: git names the sides differently. */
const withoutMarkerLabels = (text: string): string =>
  text.replace(/^(<{7,}|\|{7,}|>{7,}) [^\r\n]*/gm, "$1");

const CONFLICT_STYLES = ["merge", "diff3", "zdiff3"] as const;

/**
 * §57.5 п.2: the file is what git itself wrote when the merge stopped. The
 * reference is a clean `merge-tree` in every conflict style: the style may
 * come from the command line or a config that has changed since.
 */
async function createUntouchedCheck(
  cmd: CmdRunner,
  cwd: string,
  mergeHead: string,
): Promise<((path: string, current: string) => Promise<boolean>) | null> {
  const trees = await Promise.all(
    CONFLICT_STYLES.map(async (style) => {
      const res = await runGit(cmd, cwd, [
        "-c", `merge.conflictStyle=${style}`, "merge-tree", "--write-tree", "HEAD", mergeHead,
      ]);
      if (!gitAnswered(res) || (res.exitCode !== 0 && res.exitCode !== 1)) return null;
      const tree = (res.stdout.split(/\r?\n/)[0] ?? "").trim();
      return SHA_RE.test(tree) ? tree : null;
    }),
  );
  const known = [...new Set(trees.filter((tree): tree is string => tree !== null))];
  // An old git may not know a style; no reference at all — no answer.
  if (known.length === 0) return null;
  return async (path, current) => {
    const mine = withoutMarkerLabels(current);
    for (const tree of known) {
      const blob = await readBlobText(cmd, cwd, `${tree}:${path}`);
      if (blob.ok && withoutMarkerLabels(blob.text) === mine) return true;
    }
    return false;
  };
}

export async function runResolveHeader(
  threadId: string,
  deps: ResolveHeaderDeps,
): Promise<ResolveHeaderOutcome> {
  const t = deps.t ?? T_RU;
  const { cmd } = deps;
  const refuse = (reason: string): OrchestratorError =>
    new OrchestratorError(
      HEADER_MERGE_REFUSED_CODE,
      `${HEADER_MERGE_REFUSED_CODE}: ${reason}`,
      t("hdr.refusedHint"),
    );

  const env = await deps.environment(threadId).catch(() => null);
  if (!env?.path) throw refuse(t("hdr.noCopy"));
  const localHost = (await deps.localHostId()) ?? null;
  if (env.hostId && localHost && env.hostId !== localHost) throw refuse(t("hdr.otherHost"));

  const revParse = async (cwd: string, args: string[]): Promise<string> => {
    const res = await runGit(cmd, cwd, ["rev-parse", ...args]);
    if (!gitAnswered(res) || res.exitCode !== 0 || !res.stdout.trim()) {
      throw refuse(headerMergeReasonText("git-error", t));
    }
    return res.stdout.trim();
  };
  // Index paths are relative to the root of the copy.
  const repo = await revParse(env.path, ["--show-toplevel"]);
  const gitDir = await revParse(repo, ["--absolute-git-dir"]);
  const lockPath = join(gitDir, MERGE_LOCK_NAME);
  // A leftover lock is not ours to break here: breaking it restores the copy,
  // and that would throw away the very merge this command works on.
  if (existsSync(lockPath) || deps.instanceState?.heldCopyLocks.has(lockPath)) {
    throw refuse(t("hdr.copyLocked"));
  }
  const releaseLock = await acquireCopyLock(
    async (args, opts) =>
      (await runGit(cmd, repo, args, opts)) ?? { exitCode: 1, stdout: "", stderr: "" },
    repo,
    lockPath,
    {
      owner: `${MERGE_COPY_LOCK_PREFIX}${deps.instanceId}:${randomBytes(12).toString("hex")}`,
      label: "resolve-header",
      instanceState: deps.instanceState,
      store: deps.store,
      gitDir,
      now: deps.now,
      t,
    },
  ).catch((e: unknown) => {
    if (e instanceof OrchestratorError && e.code === "merge-in-progress") {
      throw refuse(t("hdr.copyLocked"));
    }
    throw e;
  });
  try {
    const mergeHeadPath = await revParse(repo, ["--git-path", "MERGE_HEAD"]);
    const mergeHeads = (
      await readFile(
        isAbsolute(mergeHeadPath) ? mergeHeadPath : resolve(repo, mergeHeadPath),
        "utf8",
      ).catch(() => "")
    )
      .split(/\r?\n/)
      .filter(Boolean);
    if (mergeHeads.length === 0) throw refuse(t("hdr.noMerge"));
    if (mergeHeads.length > 1 || !SHA_RE.test(mergeHeads[0]!)) throw refuse(t("hdr.octopus"));
    const mergeHead = mergeHeads[0]!;

    const target = await deps.targetBranch(threadId);
    const published = await runGit(cmd, repo, [
      "merge-base", "--is-ancestor", mergeHead, `refs/remotes/origin/${target}`,
    ]);
    if (!gitAnswered(published) || published.exitCode !== 0) {
      throw refuse(t("hdr.notTarget", { target }));
    }

    const entries = await listUnmergedEntries(cmd, repo);
    if (!entries) throw refuse(headerMergeReasonText("git-error", t));
    const outcome: ResolveHeaderOutcome = { ok: true, resolved: [], remaining: [] };
    const files: Array<HeaderMergeFile & { stage: boolean }> = [];
    for (const entry of entries) {
      const leave = (reason: string) =>
        outcome.remaining.push({ path: entry.path, headerResolved: false, reason });
      if (!/\.md$/i.test(entry.path)) {
        leave(t("hdr.notDocument"));
        continue;
      }
      if (!isPlainDocument(entry)) {
        leave(t("hdr.missingVersion"));
        continue;
      }
      const res = await resolveUnmergedEntry(cmd, repo, entry, {
        spec: "HEAD",
        base: "base",
        target: `origin/${target}`,
      });
      if (!res.ok) {
        leave(headerMergeReasonText(res.reason, t));
        continue;
      }
      files.push({
        path: entry.path,
        text: res.text,
        oldRev: res.oldRev,
        newRev: res.newRev,
        stage: res.bodyConflicts === 0,
      });
      if (res.bodyConflicts === 0) {
        outcome.resolved.push({ path: entry.path, oldRev: res.oldRev, newRev: res.newRev });
      } else {
        outcome.remaining.push({
          path: entry.path,
          headerResolved: true,
          reason: t("hdr.bodyLeft", { n: res.bodyConflicts }),
        });
      }
    }

    if (files.length > 0) {
      const untouched = await createUntouchedCheck(cmd, repo, mergeHead);
      if (!untouched) throw refuse(headerMergeReasonText("git-error", t));
      for (const { path } of files) {
        const file = join(repo, path);
        const current = await lstat(file)
          .then((st) => (st.isFile() ? readFile(file) : null))
          .catch(() => null);
        const text = current?.toString("utf8");
        if (
          !current ||
          text === undefined ||
          !Buffer.from(text, "utf8").equals(current) ||
          !(await untouched(path, text))
        ) {
          throw refuse(t("hdr.edited", { path }));
        }
      }
      if (!(await writeAndStage(cmd, repo, files))) throw refuse(t("hdr.writeFailed"));
    }
    return outcome;
  } finally {
    releaseLock();
  }
}

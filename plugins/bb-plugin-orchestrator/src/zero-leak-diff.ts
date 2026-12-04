/**
 * Strict unified-diff parser shared by the zero-leak DLP validators.
 * The parser is deliberately fail-closed: callers must not try to repair
 * or reinterpret output that does not have the canonical git shape.
 */

export interface ParsedDiffContentLine {
  prefix: " " | "+" | "-";
  text: string;
  rawIndex: number;
  noNewline: boolean;
}

export interface ParsedDiffHunk {
  header: string;
  rawIndex: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedDiffContentLine[];
}

export interface ParsedDiffFile {
  rawIndex: number;
  oldFilePath: string;
  newFilePath: string;
  extendedHeaders: string[];
  hunks: ParsedDiffHunk[];
  renameLike: boolean;
  oldMode: string | null;
  newMode: string | null;
  newFileMode: string | null;
  deletedFileMode: string | null;
  indexMode: string | null;
}

export interface ParsedUnifiedDiff {
  files: ParsedDiffFile[];
  lines: string[];
  trailingNewline: boolean;
}

export type DiffParseResult =
  | { ok: true; diff: ParsedUnifiedDiff }
  | { ok: false; message: string; line?: number };

function malformed(message: string, line?: number): DiffParseResult {
  return { ok: false, message, ...(line === undefined ? {} : { line }) };
}

function unquoteGitPath(token: string): string | null {
  if (!token.startsWith('"')) return token;
  if (token.length < 2 || !token.endsWith('"')) return null;
  const body = token.slice(1, -1);
  const bytes: number[] = [];
  let text = "";
  const flush = () => {
    if (!bytes.length) return;
    text += Buffer.from(bytes).toString("utf8");
    bytes.length = 0;
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch !== "\\") {
      if (bytes.length) {
        if (ch.charCodeAt(0) > 0x7f) return null;
        bytes.push(ch.charCodeAt(0));
      } else text += ch;
      continue;
    }
    i += 1;
    if (i >= body.length) return null;
    const esc = body[i]!;
    if (/[0-7]/.test(esc)) {
      let oct = esc;
      for (let n = 0; n < 2 && i + 1 < body.length && /[0-7]/.test(body[i + 1]!); n += 1) {
        i += 1;
        oct += body[i]!;
      }
      const value = Number.parseInt(oct, 8);
      if (value > 255) return null;
      bytes.push(value);
      continue;
    }
    flush();
    switch (esc) {
      case "n": text += "\n"; break;
      case "r": text += "\r"; break;
      case "t": text += "\t"; break;
      case "b": text += "\b"; break;
      case "a": text += "\x07"; break;
      case "f": text += "\f"; break;
      case "v": text += "\v"; break;
      case "\\": text += "\\"; break;
      case '"': text += '"'; break;
      case "'": text += "'"; break;
      default: return null;
    }
  }
  flush();
  return text;
}

/** Parse the path part of a `---`/`+++` header. `side` is the expected
 * git prefix letter (`a` for old, `b` for new). */
export function parseDiffFilePath(
  rawTokenInput: string,
  side: "a" | "b",
): string | null {
  const rawToken = rawTokenInput.endsWith("\t") ? rawTokenInput.slice(0, -1) : rawTokenInput;
  if (rawToken.length === 0 || /[\x00-\x1f\x7f]/.test(rawToken)) return null;
  const unquoted = unquoteGitPath(rawToken);
  if (unquoted === null) return null;
  if (unquoted === "/dev/null") return unquoted;
  if (!unquoted.startsWith(`${side}/`)) return null;
  const path = unquoted.slice(2);
  if (!validRelativePatchPath(path)) return null;
  return path;
}

export function validRelativePatchPath(path: string): boolean {
  if (!path || path.includes("\0") || path.startsWith("/")) return false;
  if (/^[a-z]:[\\/]/i.test(path)) return false;
  return !path.split("/").some((part) => part === "" || part === "." || part === "..");
}

function quoteGitDiffPath(prefix: "a" | "b", path: string): string {
  const raw = `${prefix}/${path}`;
  let quoted = "";
  let needsQuote = false;
  for (const byte of Buffer.from(raw, "utf8")) {
    if (byte === 0x5c || byte === 0x22) {
      quoted += `\\${String.fromCharCode(byte)}`;
      needsQuote = true;
    } else if (byte < 0x20 || byte >= 0x7f) {
      quoted += `\\${byte.toString(8).padStart(3, "0")}`;
      needsQuote = true;
    } else {
      quoted += String.fromCharCode(byte);
    }
  }
  return needsQuote ? `"${quoted}"` : raw;
}

function diffGitHeaderMatches(
  line: string,
  oldFilePath: string,
  newFilePath: string,
): boolean {
  const payload = line.slice("diff --git ".length);
  const oldHeaderPath = oldFilePath === "/dev/null" ? newFilePath : oldFilePath;
  const newHeaderPath = newFilePath === "/dev/null" ? oldFilePath : newFilePath;
  const oldToken = quoteGitDiffPath("a", oldHeaderPath);
  const newToken = quoteGitDiffPath("b", newHeaderPath);
  return payload === `${oldToken} ${newToken}`;
}

function parseHunkHeader(
  line: string,
): { oldStart: number; oldCount: number; newStart: number; newCount: number } | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newCount: m[4] === undefined ? 1 : Number(m[4]),
  };
}

/** Parse canonical git unified output. The result keeps the original
 * `lines` array mutable so validators can substitute controlled values
 * and serialize the exact same patch shape afterwards. */
export function parseUnifiedDiff(text: string): DiffParseResult {
  if (text.includes("\0")) return malformed("malformed NUL byte in diff");
  const trailingNewline = text.endsWith("\n");
  const lines = text.length === 0 ? [] : text.split("\n");
  if (trailingNewline) lines.pop();
  if (lines.length === 0) {
    return { ok: true, diff: { files: [], lines, trailingNewline } };
  }

  const files: ParsedDiffFile[] = [];
  const seenPaths = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.startsWith("diff --git ")) {
      return malformed("malformed diff header", i + 1);
    }
    const fileStart = i;
    i += 1;

    const extendedHeaders: string[] = [];
    let renameLike = false;
    let oldMode: string | null = null;
    let newMode: string | null = null;
    let newFileMode: string | null = null;
    let deletedFileMode: string | null = null;
    let indexMode: string | null = null;
    let oldFilePath: string | null = null;
    let newFilePath: string | null = null;

    for (; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.startsWith("diff --git ")) {
        return malformed("file header lacks ---/+++ paths", fileStart + 1);
      }
      if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) {
        return malformed("binary or non-unified patch form is prohibited", i + 1);
      }
      if (line.startsWith("--- ")) {
        oldFilePath = parseDiffFilePath(line.slice(4), "a");
        if (oldFilePath === null) {
          return malformed("malformed old file path", i + 1);
        }
        i += 1;
        if (i >= lines.length || !lines[i]!.startsWith("+++ ")) {
          return malformed("missing +++ file path", i + 1);
        }
        newFilePath = parseDiffFilePath(lines[i]!.slice(4), "b");
        if (newFilePath === null) {
          return malformed("malformed new file path", i + 1);
        }
        i += 1;
        break;
      }
      const mode =
        /^old mode (\d{6})$/.exec(line) ??
        /^new mode (\d{6})$/.exec(line) ??
        /^new file mode (\d{6})$/.exec(line) ??
        /^deleted file mode (\d{6})$/.exec(line);
      if (mode) {
        if (line.startsWith("old mode ")) oldMode = mode[1]!;
        else if (line.startsWith("new mode ")) newMode = mode[1]!;
        else if (line.startsWith("new file mode ")) newFileMode = mode[1]!;
        else deletedFileMode = mode[1]!;
        extendedHeaders.push(line);
        continue;
      }
      if (
        line.startsWith("similarity index ") ||
        line.startsWith("dissimilarity index ") ||
        line.startsWith("rename from ") ||
        line.startsWith("rename to ") ||
        line.startsWith("copy from ") ||
        line.startsWith("copy to ")
      ) {
        renameLike = true;
        extendedHeaders.push(line);
        continue;
      }
      if (line.startsWith("index ")) {
        const indexModeMatch = /^index \S+\.\.\S+(?: (\d{6}))?$/.exec(line);
        if (!indexModeMatch) return malformed("malformed index header", i + 1);
        indexMode = indexModeMatch[1] ?? null;
        extendedHeaders.push(line);
        continue;
      }
      return malformed("malformed extended diff header", i + 1);
    }

    if (oldFilePath === null || newFilePath === null) {
      return malformed("missing unified file paths", fileStart + 1);
    }
    const file: ParsedDiffFile = {
      rawIndex: fileStart,
      oldFilePath,
      newFilePath,
      extendedHeaders,
      hunks: [],
      renameLike,
      oldMode,
      newMode,
      newFileMode,
      deletedFileMode,
      indexMode,
    };
    if (!diffGitHeaderMatches(lines[fileStart]!, oldFilePath, newFilePath)) {
      return malformed("diff --git header paths do not match unified paths", fileStart + 1);
    }
    for (const filePath of affectedPatchPaths(file)) {
      if (seenPaths.has(filePath)) return malformed("duplicate file patch", fileStart + 1);
      seenPaths.add(filePath);
    }

    while (i < lines.length && !lines[i]!.startsWith("diff --git ")) {
      const header = lines[i]!;
      const h = parseHunkHeader(header);
      if (!h) return malformed("malformed hunk header", i + 1);
      const hunk: ParsedDiffHunk = {
        header,
        rawIndex: i,
        ...h,
        lines: [],
      };
      i += 1;
      let oldLeft = h.oldCount;
      let newLeft = h.newCount;
      while (oldLeft > 0 || newLeft > 0 || lines[i]?.startsWith("\\")) {
        if (i >= lines.length) return malformed("truncated hunk", i + 1);
        const raw = lines[i]!;
        if (raw.startsWith("\\")) {
          const previous = hunk.lines.at(-1);
          if (raw !== "\\ No newline at end of file" || !previous || previous.noNewline) {
            return malformed("invalid no-newline marker", i + 1);
          }
          previous.noNewline = true;
          i += 1;
          continue;
        }
        const prefix = raw[0];
        if (prefix !== " " && prefix !== "+" && prefix !== "-") {
          return malformed("hunk line lacks a valid unified prefix", i + 1);
        }
        if (prefix === " " || prefix === "-") oldLeft -= 1;
        if (prefix === " " || prefix === "+") newLeft -= 1;
        if (oldLeft < 0 || newLeft < 0) {
          return malformed("hunk line count exceeds its header", i + 1);
        }
        hunk.lines.push({
          prefix,
          text: raw.slice(1),
          rawIndex: i,
          noNewline: false,
        });
        i += 1;
      }
      file.hunks.push(hunk);
    }
    if (!file.hunks.length) return malformed("file patch lacks hunks", fileStart + 1);
    files.push(file);
  }

  return { ok: true, diff: { files, lines, trailingNewline } };
}

export function serializeUnifiedDiff(diff: ParsedUnifiedDiff): string {
  if (diff.lines.length === 0) return "";
  return diff.lines.join("\n") + (diff.trailingNewline ? "\n" : "");
}

/** Apply at the declared coordinates, allowing neither shifted context nor
 * overlapping hunks. Ranges are post-image character offsets that map to
 * contiguous, untouched bytes of the input, including line endings. */
export function applyDiffToSnapshot(original: string, file: ParsedDiffFile): {
  text: string;
  unchanged: { start: number; end: number }[];
  postToPreLine: (number | null)[];
} | null {
  const before = original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const after: string[] = [];
  const unchanged: { start: number; end: number }[] = [];
  // Both the array index and the original line number are 1-based.
  const postToPreLine: (number | null)[] = [null];
  let cursor = 0;
  let outputLength = 0;
  let carryRange = false;
  const append = (line: string, preLine: number | null): boolean => {
    if (after.length && !after.at(-1)!.endsWith("\n")) return false;
    const fromOriginal = preLine !== null;
    if (fromOriginal) {
      if (!carryRange) unchanged.push({ start: outputLength, end: outputLength });
      unchanged.at(-1)!.end += line.length;
    }
    carryRange = fromOriginal;
    outputLength += line.length;
    after.push(line);
    postToPreLine.push(preLine);
    return true;
  };
  for (const hunk of file.hunks) {
    // An empty range names the line preceding the insertion/deletion.
    const oldIndex = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const newIndex = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    if (oldIndex < cursor || oldIndex > before.length ||
        newIndex !== after.length + (oldIndex - cursor)) return null;
    for (; cursor < oldIndex; cursor += 1) {
      if (!append(before[cursor]!, cursor + 1)) return null;
    }
    for (const line of hunk.lines) {
      const text = line.noNewline ? line.text : `${line.text}\n`;
      if (line.text.includes("\n")) return null;
      if (line.prefix !== "+" && before[cursor++] !== text) return null;
      if (line.prefix === "-") carryRange = false;
      else if (!append(text, line.prefix === " " ? cursor : null)) return null;
    }
  }
  for (; cursor < before.length; cursor += 1) {
    if (!append(before[cursor]!, cursor + 1)) return null;
  }
  if (file.newFilePath === "/dev/null" && after.length) return null;
  return { text: after.join(""), unchanged, postToPreLine };
}

export function fileIsSymlinkPatch(file: ParsedDiffFile): boolean {
  return [file.oldMode, file.newMode, file.newFileMode, file.deletedFileMode, file.indexMode]
    .some((mode) => mode === "120000");
}

export function affectedPatchPaths(file: ParsedDiffFile): string[] {
  return [...new Set([file.oldFilePath, file.newFilePath])]
    .filter((p) => p !== "/dev/null");
}

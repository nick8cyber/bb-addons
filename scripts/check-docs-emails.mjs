#!/usr/bin/env node
/**
 * Check all files under `docs/` in HEAD for email addresses outside
 * ALLOWED_EMAIL_DOMAINS (spec docs/specs/orchestrator-release.md §4 r11.37).
 *
 * Reads strictly from Git objects (HEAD tree + `git cat-file --batch` stream),
 * never from the working copy, and never prints a matched address, its local
 * part, its domain, or the matching line.
 *
 * Exit codes:
 *   0 — clean
 *   1 — at least one disallowed email address found
 *   2 — check could not complete (unknown arg, Git error, unreadable object)
 */

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "attacker.tld",
  "users.noreply.github.com",
]);

const MAX_FINDINGS = 15;
const MAX_LOCAL_LEN = 64;
const BINARY_PROBE_BYTES = 8000;

// Put `\@` BEFORE `@`, otherwise `user\@domain.test` matches the bare `@`
// after `\` and sees zero local-part characters on the left.
const SEPARATOR_RE = /\\@|@|%40|&#64;|&#x40;|&commat;/gi;
const LOCAL_PART_RE = /[\p{L}\p{N}._%+'-]{1,64}$/u;
const DOMAIN_TOKEN_RE = /^[\p{L}\p{N}.-]+/u;
const LABEL_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;
const LAST_LABEL_RE = /^[\p{L}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;
const VERSION_DOMAIN_RE = /^\d+\.\d+\.\d+(?:$|-)/;

function longestValidDomainPrefix(rawDomain) {
  const labels = rawDomain.split(".");
  let bestIndex = -1;
  let bestLast = "";

  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (i >= 1) {
      // As the final label of a candidate prefix, ignore trailing hyphens
      // glued onto the address (e.g. `example.com-`, `example.com.zqx-`).
      let end = label.length;
      while (end > 0 && label.charCodeAt(end - 1) === 0x2d) end--;
      const candidateLast = end === label.length ? label : label.slice(0, end);
      if (LAST_LABEL_RE.test(candidateLast)) {
        bestIndex = i;
        bestLast = candidateLast;
      }
    }
    if (!LABEL_RE.test(label)) {
      break;
    }
  }

  if (bestIndex === -1) return null;
  if (bestIndex === 1) return `${labels[0]}.${bestLast}`;
  return `${labels.slice(0, bestIndex).join(".")}.${bestLast}`;
}

function hasDisallowedEmail(text) {
  for (const m of text.matchAll(SEPARATOR_RE)) {
    const sepIndex = m.index;
    const sepEnd = sepIndex + m[0].length;

    // Bounded lookback window prevents quadratic behavior on long lines.
    const winStart = Math.max(0, sepIndex - MAX_LOCAL_LEN * 2);
    const leftWindow = text.slice(winStart, sepIndex);
    if (!LOCAL_PART_RE.test(leftWindow)) continue;

    // Greedy linear scan over valid domain/dot characters, then pick the
    // longest valid §4 п.4 prefix so glued tails like `-`, `.1`, `.2026`,
    // `...next`, `.-x` cannot suppress a real domain (while keeping
    // `example.com.1` and `example.com-` resolved to `example.com`).
    const tokenMatch = text.slice(sepEnd).match(DOMAIN_TOKEN_RE);
    if (!tokenMatch) continue;
    const rawDomain = tokenMatch[0].replace(/\.+$/, "");
    if (!rawDomain) continue;

    if (VERSION_DOMAIN_RE.test(rawDomain)) continue;

    const domain = longestValidDomainPrefix(rawDomain);
    if (!domain) continue;

    if (!ALLOWED_EMAIL_DOMAINS.has(domain.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function safeDisplayPath(filePath) {
  const parts = filePath.split("/");
  for (let i = 0; i < parts.length; i++) {
    if (hasDisallowedEmail(parts[i])) {
      const displayPath =
        i > 0 ? `${parts.slice(0, i).join("/")}/<name hidden>` : "<name hidden>";
      return { displayPath, pathHasLeak: true };
    }
  }
  return { displayPath: filePath, pathHasLeak: false };
}

function runGitCapture(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8").trim(),
      });
    });
  });
}

function createBatchReader() {
  const child = spawn("git", ["cat-file", "--batch"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderrText = "";
  child.stderr.on("data", (chunk) => {
    if (stderrText.length < 4096) {
      stderrText += chunk.toString("utf8");
    }
  });

  let closed = false;
  let processClosed = false;
  let closeCode = null;
  let closeSignal = null;
  let closeError = null;
  let buffered = Buffer.alloc(0);
  let waiters = [];
  let closeWaiters = [];

  function notify() {
    const current = waiters;
    waiters = [];
    for (const w of current) w();
  }

  function notifyClose() {
    notify();
    const current = closeWaiters;
    closeWaiters = [];
    for (const w of current) w();
  }

  function batchClosedError(prefix) {
    return new Error(
      `${prefix}${stderrText ? `: ${stderrText.trim()}` : ""}`,
    );
  }

  child.stdin.on("error", (err) => {
    if (!closeError) closeError = err;
    closed = true;
    processClosed = true;
    notifyClose();
  });
  child.stdout.on("data", (chunk) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    notify();
  });
  child.stdout.on("end", () => {
    closed = true;
    notifyClose();
  });
  child.on("error", (err) => {
    if (!closeError) closeError = err;
    closed = true;
    processClosed = true;
    notifyClose();
  });
  child.on("close", (code, signal) => {
    closeCode = code;
    closeSignal = signal;
    closed = true;
    processClosed = true;
    notifyClose();
  });

  function waitForMore() {
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  }

  async function readLine() {
    while (true) {
      const nl = buffered.indexOf(0x0a);
      if (nl !== -1) {
        const line = buffered.subarray(0, nl).toString("utf8");
        buffered = buffered.subarray(nl + 1);
        return line;
      }
      if (closeError) throw closeError;
      if (closed) {
        throw new Error(
          `unexpected EOF from git cat-file --batch${stderrText ? `: ${stderrText.trim()}` : ""}`,
        );
      }
      await waitForMore();
    }
  }

  async function readExact(size, onChunk) {
    let remaining = size;
    while (remaining > 0) {
      if (buffered.length === 0) {
        if (closeError) throw closeError;
        if (closed) {
          throw new Error(
            `truncated object from git cat-file --batch${stderrText ? `: ${stderrText.trim()}` : ""}`,
          );
        }
        await waitForMore();
        continue;
      }
      const take = Math.min(remaining, buffered.length);
      const slice = buffered.subarray(0, take);
      buffered = buffered.subarray(take);
      remaining -= take;
      onChunk(slice);
    }
    // Consume trailing newline emitted by `git cat-file --batch`.
    while (buffered.length === 0) {
      if (closeError) throw closeError;
      if (closed) {
        throw new Error("missing trailing newline from git cat-file --batch");
      }
      await waitForMore();
    }
    if (buffered[0] !== 0x0a) {
      throw new Error("protocol error: expected newline after object payload");
    }
    buffered = buffered.subarray(1);
  }

  async function writeRequest(sha) {
    if (closeError) throw closeError;
    if (closed || processClosed || child.stdin.destroyed) {
      throw batchClosedError("git cat-file --batch closed while writing");
    }
    let drained = false;
    try {
      drained = child.stdin.write(`${sha}\n`);
    } catch (err) {
      if (!closeError) closeError = err;
      closed = true;
      processClosed = true;
      notifyClose();
      throw err;
    }
    if (closeError) throw closeError;
    if (!drained) {
      await new Promise((resolve, reject) => {
        const finish = (err) => {
          child.stdin.off("drain", onDrain);
          const idx = closeWaiters.indexOf(onAbort);
          if (idx !== -1) closeWaiters.splice(idx, 1);
          if (err) reject(err);
          else resolve();
        };
        const onDrain = () => finish(null);
        const onAbort = () =>
          finish(
            closeError ?? batchClosedError("git cat-file --batch closed while writing"),
          );
        closeWaiters.push(onAbort);
        child.stdin.once("drain", onDrain);
      });
    }
  }

  async function requestObject(sha, onChunk) {
    await writeRequest(sha);
    const header = await readLine();
    const parts = header.split(" ");
    if (parts.length < 3 || parts[1] !== "blob") {
      throw new Error(`unreadable git object ${sha.slice(0, 12)}: ${parts[1] ?? "invalid"}`);
    }
    const size = Number.parseInt(parts[2], 10);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`invalid object size for ${sha.slice(0, 12)}`);
    }
    await readExact(size, onChunk);
  }

  async function close() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
    while (!processClosed && !closeError) {
      await new Promise((resolve) => closeWaiters.push(resolve));
    }
    if (closeError) throw closeError;
    if (closeSignal !== null) {
      throw batchClosedError(`git cat-file --batch killed by ${closeSignal}`);
    }
    if (closeCode !== 0) {
      throw batchClosedError(`git cat-file --batch exited with ${closeCode}`);
    }
  }

  function abort() {
    try {
      child.stdin.destroy();
    } catch {
      // ignore teardown errors
    }
    if (!processClosed) {
      try {
        child.kill();
      } catch {
        // ignore teardown errors
      }
    }
  }

  return { requestObject, close, abort };
}

async function scanBlob(reader, sha, recordFinding) {
  let bytesSeen = 0;
  let isBinary = false;
  let probeDone = false;
  let probeChunks = [];
  const decoder = new StringDecoder("utf8");
  let lineNo = 0;
  let carry = "";

  function processText(text) {
    if (!text) return;
    const combined = carry + text;
    const lines = combined.split("\n");
    carry = lines.pop() ?? "";
    for (let i = 0; i < lines.length; i++) {
      lineNo++;
      const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
      if (hasDisallowedEmail(line)) {
        recordFinding(lineNo);
      }
    }
  }

  await reader.requestObject(sha, (chunk) => {
    if (isBinary) return;
    if (!probeDone) {
      const checkLen = Math.min(chunk.length, BINARY_PROBE_BYTES - bytesSeen);
      if (chunk.subarray(0, checkLen).includes(0)) {
        isBinary = true;
        probeChunks = [];
        return;
      }
      bytesSeen += chunk.length;
      if (bytesSeen < BINARY_PROBE_BYTES) {
        probeChunks.push(chunk);
        return;
      }
      probeDone = true;
      for (const prev of probeChunks) {
        processText(decoder.write(prev));
      }
      probeChunks = [];
      processText(decoder.write(chunk));
      return;
    }
    processText(decoder.write(chunk));
  });

  if (isBinary) return { binary: true };

  if (!probeDone) {
    for (const prev of probeChunks) {
      processText(decoder.write(prev));
    }
    probeChunks = [];
  }
  const tail = carry + decoder.end();
  if (tail.length > 0) {
    lineNo++;
    const line = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
    if (hasDisallowedEmail(line)) {
      recordFinding(lineNo);
    }
  }
  return { binary: false };
}

async function main() {
  if (process.argv.length > 2) {
    console.error("check-docs-emails: unexpected argument (no arguments supported)");
    process.exitCode = 2;
    return;
  }

  const headCheck = await runGitCapture(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (headCheck.code !== 0) {
    console.error("check-docs-emails: cannot resolve HEAD commit");
    process.exitCode = 2;
    return;
  }

  const docsEntry = await runGitCapture(["ls-tree", "--full-tree", "-z", "HEAD", "--", "docs"]);
  if (docsEntry.code !== 0) {
    console.error(`check-docs-emails: git ls-tree failed: ${docsEntry.stderr || docsEntry.code}`);
    process.exitCode = 2;
    return;
  }
  if (docsEntry.stdout.length === 0) {
    console.log("check-docs-emails: OK (0 files, binary skipped: 0)");
    process.exitCode = 0;
    return;
  }

  const docsType = await runGitCapture(["cat-file", "-t", "HEAD:docs"]);
  if (docsType.code !== 0 || docsType.stdout.toString("utf8").trim() !== "tree") {
    console.error("check-docs-emails: HEAD:docs is not a tree");
    process.exitCode = 2;
    return;
  }

  const listing = await runGitCapture(["ls-tree", "--full-tree", "-r", "-z", "HEAD", "--", "docs"]);
  if (listing.code !== 0) {
    console.error(`check-docs-emails: git ls-tree failed: ${listing.stderr || listing.code}`);
    process.exitCode = 2;
    return;
  }

  const entries = [];
  const rawRecords = listing.stdout.toString("utf8").split("\0");
  for (const rec of rawRecords) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab === -1) {
      console.error("check-docs-emails: malformed git ls-tree output");
      process.exitCode = 2;
      return;
    }
    const meta = rec.slice(0, tab).split(" ");
    const filePath = rec.slice(tab + 1);
    if (meta.length < 3) {
      console.error("check-docs-emails: malformed git ls-tree metadata");
      process.exitCode = 2;
      return;
    }
    const [mode, type, sha] = meta;
    // Skip submodules; inspect regular blobs and symlinks (mode 120000).
    if (type === "commit" || mode === "160000") continue;
    if (type !== "blob") {
      console.error(`check-docs-emails: unexpected git object type '${type}'`);
      process.exitCode = 2;
      return;
    }
    entries.push({ sha, filePath });
  }

  const reader = createBatchReader();
  const printedFindings = [];
  let totalFindings = 0;
  let binarySkipped = 0;

  try {
    for (const { sha, filePath } of entries) {
      const { displayPath, pathHasLeak } = safeDisplayPath(filePath);
      const recordFinding = (lineNo) => {
        totalFindings++;
        if (printedFindings.length < MAX_FINDINGS) {
          printedFindings.push(`${displayPath}:${lineNo}`);
        }
      };
      if (pathHasLeak) {
        recordFinding(0);
      }
      const res = await scanBlob(reader, sha, recordFinding);
      if (res.binary) binarySkipped++;
    }
    await reader.close();
  } catch (err) {
    reader.abort();
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`check-docs-emails: ${msg.replace(/\r?\n/g, " ")}`);
    process.exitCode = 2;
    return;
  }

  if (totalFindings > 0) {
    for (const loc of printedFindings) {
      console.error(`check-docs-emails: ${loc}: email address not in the allowlist`);
    }
    if (totalFindings > MAX_FINDINGS) {
      console.error(`check-docs-emails: … and ${totalFindings - MAX_FINDINGS} more`);
    }
    console.error(
      "check-docs-emails: replace it with a neutral label (a1, a2) or an address at example.com; the address is not printed on purpose",
    );
    process.exitCode = 1;
    return;
  }

  console.log(`check-docs-emails: OK (${entries.length} files, binary skipped: ${binarySkipped})`);
  process.exitCode = 0;
}

// Fail closed if the event loop ever drains before main() picks an outcome.
process.exitCode = 2;

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`check-docs-emails: ${msg.replace(/\r?\n/g, " ")}`);
  process.exitCode = 2;
});

import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { MemoryClient, MemoryRecord } from "./memory-client.js";
import { isContractPath } from "./path-guard.js";

const defaultExecFileAsync = promisify(nodeExecFile);

export type SignalCode =
  | "memory.broken-path"
  | "kb.broken-link"
  | "kb.broken-wikilink"
  | "memory.stale-relative-date"
  | "kb.stale-relative-date"
  | "memory.duplicate-name"
  | "memory.duplicate-tags"
  | "claude.orphan-memory";

export interface DreamSignal {
  code: SignalCode;
  scope: "memory" | "kb" | "claude";
  ref: string;
  projectId: string | null;
  detail: string;
  evidence?: string;
}

export interface ContractDoc {
  relPath: string;
  content: string;
  truncated: boolean;
}

export interface KnowledgeFile {
  rootPath: string;
  relPath: string;
  canonicalPath: string;
  content: string;
  mtimeMs: number;
  sizeBytes: number;
  sha256: string;
}

export type ScannerExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface PreScanContext {
  projectId: string;
  projectRepoRoot: string | null;
  knowledgeRoots: readonly string[];
  scanClaudeMemory: boolean;
  claudeMemoryRoots: readonly string[];
  memoryClient: MemoryClient;
  execFile?: ScannerExecFileFn;
  now?: number;
}

export interface PreScanResult {
  signals: DreamSignal[];
  memories: MemoryRecord[];
  contracts: ContractDoc[];
  knowledgeFiles: KnowledgeFile[];
  summary: {
    skippedLargeKbFiles: number;
    skippedKbLimit: boolean;
    gitTreeLoaded: boolean;
  };
}

export const RELATIVE_DATE_PATTERNS: readonly string[] = [
  "сегодня",
  "вчера",
  "завтра",
  "сейчас",
  "на этой неделе",
  "на прошлой неделе",
  "в этом месяце",
  "today",
  "yesterday",
  "tomorrow",
  "this week",
  "last week",
  "this month",
  "right now",
] as const;

const RELATIVE_DATE_REGEXES = RELATIVE_DATE_PATTERNS.map(
  (phrase) => ({
    phrase,
    re: new RegExp(
      `(?<![\\p{L}\\p{N}_])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}_])`,
      "iu",
    ),
  }),
);

const STALE_RELATIVE_DATE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_KB_FILES = 5000;
const MAX_KB_FILE_BYTES = 1024 * 1024;
const MAX_CONTRACT_BYTES = 64 * 1024;
const GIT_ENV_STRIP_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
] as const;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_ENV_STRIP_KEYS) {
    delete env[key];
  }
  return env;
}

async function runGitLsTreeHead(
  repoRoot: string,
  execFn?: ScannerExecFileFn,
): Promise<Set<string> | null> {
  const runner: ScannerExecFileFn =
    execFn ??
    (async (file, args, options) => {
      const res = await defaultExecFileAsync(file, [...args], {
        env: options.env,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        encoding: "utf8",
      });
      return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    });

  try {
    const { stdout } = await runner(
      "git",
      ["-C", repoRoot, "ls-tree", "-r", "--name-only", "-z", "HEAD"],
      {
        env: cleanGitEnv(),
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const files = new Set<string>();
    for (const entry of stdout.split("\0")) {
      if (entry.length > 0) {
        files.add(entry);
      }
    }
    return files;
  } catch {
    return null;
  }
}

export function normalizeMemoryName(name: string): string {
  return name.toLowerCase().replace(/[-_.]/g, "");
}

function findRelativeDateMatch(text: string): string | null {
  for (const { phrase, re } of RELATIVE_DATE_REGEXES) {
    if (re.test(text)) {
      return phrase;
    }
  }
  return null;
}

const ABS_PATH_CANDIDATE_RE = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;
const REL_PATH_CANDIDATE_RE = /^(?:\.{1,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,10}$/;

function cleanCandidateToken(raw: string): string {
  return raw
    .trim()
    .replace(/^[("'[\s]+/, "")
    .replace(/[)"'\].,;:!?]+$/, "");
}

function isValidPathToken(token: string): boolean {
  if (!token) return false;
  if (token.includes("://") || token.startsWith("mailto:") || token.startsWith("//")) return false;
  if (token.includes("*") || token.includes("<") || token.includes(">")) return false;
  if (token.includes("\n") || token.includes("\r") || token.includes(" ")) return false;
  if (ABS_PATH_CANDIDATE_RE.test(token)) return true;
  if (REL_PATH_CANDIDATE_RE.test(token)) return true;
  return false;
}

/**
 * Extracts file path tokens from memory text (§5.2):
 * absolute paths and relative paths with `/` and a file extension, in backticks or
 * standalone words; skips URLs and tokens containing `*`, `<`, `>`.
 */
export function extractPathTokens(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const addIfValid = (raw: string) => {
    const cleaned = cleanCandidateToken(raw);
    if (!isValidPathToken(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  // 1. Backticked spans
  const backtickRe = /`([^`\r\n]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = backtickRe.exec(text)) !== null) {
    const inner = m[1].trim();
    if (!inner.includes(" ")) {
      addIfValid(inner);
    } else {
      for (const word of inner.split(/\s+/)) {
        addIfValid(word);
      }
    }
  }

  // 2. Standalone words (outside backticks too)
  const stripped = text.replace(/`[^`\r\n]+`/g, " ");
  for (const word of stripped.split(/\s+/)) {
    if (!word) continue;
    // Also check markdown link target like [label](path/to/file.ts)
    const mdTarget = /^\[[^\]]*\]\(([^)]+)\)$/.exec(word);
    if (mdTarget) {
      addIfValid(mdTarget[1].split("#")[0]);
      continue;
    }
    addIfValid(word);
  }

  return out;
}

async function pathExistsOnDisk(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch {
    return false;
  }
}

function stripFencedCodeBlocks(md: string): string {
  return md.replace(/(^|\r?\n)(```|~~~)[^\r\n]*\r?\n[\s\S]*?(?:\r?\n\2[ \t]*(?=\r?\n|$)|$)/g, "$1");
}

function stripInlineCode(md: string): string {
  return md.replace(/`[^`\r\n]+`/g, "");
}

function hasUriScheme(target: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target);
}

async function scanKnowledgeRoot(
  rootPath: string,
  state: { count: number; skippedLarge: number; hitLimit: boolean },
): Promise<KnowledgeFile[]> {
  const files: KnowledgeFile[] = [];

  async function walk(dirPath: string): Promise<void> {
    if (state.count >= MAX_KB_FILES) {
      state.hitLimit = true;
      return;
    }
    let entries: string[];
    try {
      entries = await readdir(dirPath);
    } catch {
      return;
    }
    entries.sort();

    for (const entry of entries) {
      if (state.count >= MAX_KB_FILES) {
        state.hitLimit = true;
        return;
      }
      if (entry === ".git" || entry === "node_modules") continue;
      const fullPath = path.join(dirPath, entry);
      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      // Never open or traverse symbolic links (§5.1 p.2)
      if (st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!st.isFile()) continue;
      if (!entry.toLowerCase().endsWith(".md")) continue;

      if (st.size > MAX_KB_FILE_BYTES) {
        state.skippedLarge++;
        continue;
      }

      try {
        const content = await readFile(fullPath, "utf8");
        const relPath = path.relative(rootPath, fullPath).split(path.sep).join("/");
        state.count++;
        files.push({
          rootPath,
          relPath,
          canonicalPath: fullPath,
          content,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
          sha256: sha256Hex(content),
        });
      } catch {
        // Ignore unreadable file
      }
    }
  }

  await walk(rootPath);
  return files;
}

async function loadContracts(
  projectRepoRoot: string,
  gitTreeFiles: ReadonlySet<string>,
): Promise<ContractDoc[]> {
  const docs: ContractDoc[] = [];
  const sorted = [...gitTreeFiles].sort();

  for (const relPath of sorted) {
    const absPath = path.join(projectRepoRoot, relPath);
    if (!isContractPath(absPath)) continue;
    try {
      const st = await lstat(absPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const buf = await readFile(absPath);
      const truncated = buf.byteLength > MAX_CONTRACT_BYTES;
      const content = (truncated ? buf.subarray(0, MAX_CONTRACT_BYTES) : buf).toString("utf8");
      docs.push({ relPath, content, truncated });
    } catch {
      // File may be in HEAD but deleted on working tree; skip silently.
    }
  }

  return docs;
}

function extractFirstMarkdownHeading(content: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line.trim());
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  return null;
}

async function findClaudeMemoryFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(dirPath: string, insideClaude: boolean): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(dirPath);
    } catch {
      return;
    }
    entries.sort();

    for (const entry of entries) {
      if (entry === ".git" || entry === "node_modules") continue;
      const fullPath = path.join(dirPath, entry);
      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        if (insideClaude && entry === "memory") {
          // Read *.md directly inside this memory directory
          let memEntries: string[];
          try {
            memEntries = await readdir(fullPath);
          } catch {
            continue;
          }
          memEntries.sort();
          for (const f of memEntries) {
            if (!f.toLowerCase().endsWith(".md")) continue;
            const memFile = path.join(fullPath, f);
            try {
              const fst = await lstat(memFile);
              if (!fst.isSymbolicLink() && fst.isFile()) {
                results.push(memFile);
              }
            } catch {
              // ignore
            }
          }
        } else {
          await walk(fullPath, insideClaude || entry === ".claude");
        }
      }
    }
  }

  await walk(rootDir, path.basename(rootDir) === ".claude");
  return results;
}

/**
 * Stage 1 Pre-Scanner (§5): deterministic, 0 LLM tokens, read-only.
 */
export async function runPreScan(ctx: PreScanContext): Promise<PreScanResult> {
  const now = ctx.now ?? Date.now();
  const signals: DreamSignal[] = [];

  // 1. Memories in scope: projectId === ctx.projectId OR scope === "global"
  const allMemories = await ctx.memoryClient.listMemories();
  const memories = allMemories.filter(
    (m) => m.scope === "global" || m.projectId === ctx.projectId,
  );

  // 2. Knowledge base files
  const kbState = { count: 0, skippedLarge: 0, hitLimit: false };
  const knowledgeFiles: KnowledgeFile[] = [];
  for (const root of ctx.knowledgeRoots) {
    const files = await scanKnowledgeRoot(root, kbState);
    knowledgeFiles.push(...files);
  }

  // 3. Git tree & contracts from default project repo root
  let gitTreeFiles: Set<string> | null = null;
  let contracts: ContractDoc[] = [];
  if (ctx.projectRepoRoot) {
    gitTreeFiles = await runGitLsTreeHead(ctx.projectRepoRoot, ctx.execFile);
    if (gitTreeFiles) {
      contracts = await loadContracts(ctx.projectRepoRoot, gitTreeFiles);
    }
  }

  // 4. Memory checks: broken paths (§5.2) & stale relative dates (§5.4)
  for (const mem of memories) {
    const combinedText = `${mem.summary}\n${mem.details}`;

    // §5.2 memory.broken-path
    const tokens = extractPathTokens(combinedText);
    for (const token of tokens) {
      if (token.startsWith("/")) {
        const exists = await pathExistsOnDisk(token);
        if (!exists) {
          signals.push({
            code: "memory.broken-path",
            scope: "memory",
            ref: mem.id,
            projectId: mem.projectId,
            detail: `Absolute path not found on disk: ${token}`,
            evidence: token,
          });
        }
      } else if (ctx.projectRepoRoot) {
        const normalizedRel = token.replace(/^\.\//, "");
        const inHead = gitTreeFiles ? gitTreeFiles.has(normalizedRel) : false;
        if (!inHead) {
          const absOnDisk = path.resolve(ctx.projectRepoRoot, normalizedRel);
          const existsDisk = await pathExistsOnDisk(absOnDisk);
          if (!existsDisk) {
            signals.push({
              code: "memory.broken-path",
              scope: "memory",
              ref: mem.id,
              projectId: mem.projectId,
              detail: `Path not found on disk or in git HEAD: ${token}`,
              evidence: token,
            });
          }
        }
      }
    }

    // §5.4 memory.stale-relative-date
    if (now - mem.updatedAt > STALE_RELATIVE_DATE_MS) {
      const phrase = findRelativeDateMatch(combinedText);
      if (phrase) {
        signals.push({
          code: "memory.stale-relative-date",
          scope: "memory",
          ref: mem.id,
          projectId: mem.projectId,
          detail: `Relative date "${phrase}" in memory older than 7 days`,
          evidence: phrase,
        });
      }
    }
  }

  // 5. Memory duplicates (§5.5)
  // 5a. duplicate-name
  const byNormName = new Map<string, MemoryRecord[]>();
  for (const mem of memories) {
    const norm = normalizeMemoryName(mem.name);
    const list = byNormName.get(norm) ?? [];
    list.push(mem);
    byNormName.set(norm, list);
  }
  for (const [norm, group] of byNormName.entries()) {
    if (group.length < 2) continue;
    const distinctScopeKeys = new Set(group.map((m) => `${m.scope}:${m.projectId ?? ""}`));
    const distinctRawNames = new Set(group.map((m) => m.name));
    if (distinctScopeKeys.size >= 2 || distinctRawNames.size >= 2) {
      const sortedIds = group.map((m) => m.id).sort();
      signals.push({
        code: "memory.duplicate-name",
        scope: "memory",
        ref: sortedIds.join(","),
        projectId: ctx.projectId,
        detail: `Duplicate normalized memory name "${norm}" across ${group.length} records`,
        evidence: group.map((m) => `${m.name} (${m.scope})`).join(", "),
      });
    }
  }

  // 5b. duplicate-tags: same kind, >= 3 tags each, Jaccard >= 0.8
  for (let i = 0; i < memories.length; i++) {
    const a = memories[i];
    const tagsA = new Set(a.tags.map((t) => t.toLowerCase()));
    if (tagsA.size < 3) continue;

    for (let j = i + 1; j < memories.length; j++) {
      const b = memories[j];
      if (a.kind !== b.kind) continue;
      const tagsB = new Set(b.tags.map((t) => t.toLowerCase()));
      if (tagsB.size < 3) continue;

      let intersection = 0;
      for (const t of tagsA) {
        if (tagsB.has(t)) intersection++;
      }
      const union = tagsA.size + tagsB.size - intersection;
      const jaccard = union === 0 ? 0 : intersection / union;
      if (jaccard >= 0.8) {
        const sortedIds = [a.id, b.id].sort();
        signals.push({
          code: "memory.duplicate-tags",
          scope: "memory",
          ref: sortedIds.join(","),
          projectId: ctx.projectId,
          detail: `High tag overlap (Jaccard ${jaccard.toFixed(2)}) for kind "${a.kind}"`,
          evidence: [...tagsA].filter((t) => tagsB.has(t)).sort().join(", "),
        });
      }
    }
  }

  // 6. KB checks: broken markdown links, broken wikilinks (§5.3), stale relative dates (§5.4)
  // Build basename index per knowledge root for wikilinks
  const basenamesByRoot = new Map<string, Set<string>>();
  for (const file of knowledgeFiles) {
    const set = basenamesByRoot.get(file.rootPath) ?? new Set<string>();
    set.add(path.basename(file.relPath).toLowerCase());
    basenamesByRoot.set(file.rootPath, set);
  }

  for (const file of knowledgeFiles) {
    const kbRef = `kb:${file.rootPath}/${file.relPath}`;
    const cleaned = stripInlineCode(stripFencedCodeBlocks(file.content));

    // §5.3 p.1 Markdown links [text](target)
    const mdLinkRe = /\[[^\]]*\]\(([^)\r\n]+)\)/g;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = mdLinkRe.exec(cleaned)) !== null) {
      let target = linkMatch[1].trim();
      // Strip optional title inside markdown link: (path "title")
      const spaceIdx = target.search(/\s+/);
      if (spaceIdx > 0) {
        target = target.slice(0, spaceIdx);
      }
      if (target.startsWith("<") && target.endsWith(">")) {
        target = target.slice(1, -1);
      }
      if (!target || target.startsWith("#") || hasUriScheme(target)) continue;
      const withoutHash = target.split("#")[0].split("?")[0];
      if (!withoutHash) continue;

      let decoded = withoutHash;
      try {
        decoded = decodeURIComponent(withoutHash);
      } catch {
        // use raw if invalid percent-encoding
      }

      const resolved = path.resolve(path.dirname(file.canonicalPath), decoded);
      const relToRoot = path.relative(file.rootPath, resolved);
      const insideRoot =
        relToRoot !== "" && !relToRoot.startsWith("..") && !path.isAbsolute(relToRoot);
      const exists = insideRoot && (await pathExistsOnDisk(resolved));
      if (!exists) {
        signals.push({
          code: "kb.broken-link",
          scope: "kb",
          ref: kbRef,
          projectId: ctx.projectId,
          detail: `Broken markdown link target "${target}" in ${file.relPath}`,
          evidence: linkMatch[0],
        });
      }
    }

    // §5.3 p.2 Wikilinks [[Name]], [[Name|label]], [[Name#section]]
    const wikiRe = /\[\[([^\]\r\n]+)\]\]/g;
    let wikiMatch: RegExpExecArray | null;
    const rootBasenames = basenamesByRoot.get(file.rootPath) ?? new Set<string>();
    while ((wikiMatch = wikiRe.exec(cleaned)) !== null) {
      const rawInner = wikiMatch[1];
      const namePart = rawInner.split("|")[0].split("#")[0].trim();
      if (!namePart) continue;
      const expectedFile = namePart.toLowerCase().endsWith(".md")
        ? namePart.toLowerCase()
        : `${namePart.toLowerCase()}.md`;
      if (!rootBasenames.has(expectedFile)) {
        signals.push({
          code: "kb.broken-wikilink",
          scope: "kb",
          ref: kbRef,
          projectId: ctx.projectId,
          detail: `Broken wikilink "[[${namePart}]]" in ${file.relPath}`,
          evidence: wikiMatch[0],
        });
      }
    }

    // §5.4 kb.stale-relative-date
    if (now - file.mtimeMs > STALE_RELATIVE_DATE_MS) {
      const phrase = findRelativeDateMatch(cleaned);
      if (phrase) {
        signals.push({
          code: "kb.stale-relative-date",
          scope: "kb",
          ref: kbRef,
          projectId: ctx.projectId,
          detail: `Relative date "${phrase}" in KB file older than 7 days`,
          evidence: phrase,
        });
      }
    }
  }

  // 7. Orphan .claude/**/memory/*.md (§5.7)
  if (ctx.scanClaudeMemory) {
    const claudeRoots: string[] = [];
    const seenRoots = new Set<string>();
    for (const r of [ctx.projectRepoRoot, ...ctx.claudeMemoryRoots]) {
      if (!r || seenRoots.has(r)) continue;
      seenRoots.add(r);
      claudeRoots.push(r);
    }

    const memoryNormNames = new Set(memories.map((m) => normalizeMemoryName(m.name)));
    const memoryTextsLower = memories.map((m) => `${m.summary}\n${m.details}`.toLowerCase());

    const seenClaudeFiles = new Set<string>();
    for (const rootDir of claudeRoots) {
      const foundFiles = await findClaudeMemoryFiles(rootDir);
      for (const filePath of foundFiles) {
        if (seenClaudeFiles.has(filePath)) continue;
        seenClaudeFiles.add(filePath);
        try {
          const content = await readFile(filePath, "utf8");
          const baseNoExt = path.basename(filePath, path.extname(filePath));
          const normBase = normalizeMemoryName(baseNoExt);
          if (memoryNormNames.has(normBase)) continue;

          const firstHeading = extractFirstMarkdownHeading(content);
          if (firstHeading) {
            const headingLower = firstHeading.toLowerCase();
            if (memoryTextsLower.some((t) => t.includes(headingLower))) {
              continue;
            }
          }

          signals.push({
            code: "claude.orphan-memory",
            scope: "claude",
            ref: filePath,
            projectId: ctx.projectId,
            detail: `Orphan .claude memory file not represented in bb memory: ${path.basename(filePath)}`,
            evidence: firstHeading ?? baseNoExt,
          });
        } catch {
          // ignore unreadable
        }
      }
    }
  }

  return {
    signals,
    memories,
    contracts,
    knowledgeFiles,
    summary: {
      skippedLargeKbFiles: kbState.skippedLarge,
      skippedKbLimit: kbState.hitLimit,
      gitTreeLoaded: gitTreeFiles !== null,
    },
  };
}

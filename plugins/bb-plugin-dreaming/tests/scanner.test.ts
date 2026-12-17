import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { MemoryClient, MemoryRecord } from "../src/memory-client.js";
import { runPreScan, type ScannerExecFileFn } from "../src/scanner.js";
import { resolveKnowledgeRoots } from "../src/settings.js";

const execFileAsync = promisify(execFile);

function makeMemory(overrides: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "mem_example01",
    scope: "project",
    projectId: "proj_demo",
    name: "sample-note",
    summary: "Summary",
    details: "Details",
    kind: "fact",
    tags: ["alpha"],
    importance: 50,
    pinned: false,
    sourceThreadId: null,
    writeReason: "test",
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("D2 scanner: detects broken paths (disk & HEAD), broken links/wikilinks, stale dates, duplicates, symlinks, and orphan .claude files without git fetch or LLM", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-scan-"));
  try {
    const repoDir = path.join(tmp, "repo");
    const kbDir = path.join(tmp, "kb");
    const outsideDir = path.join(tmp, "outside");
    await mkdir(path.join(repoDir, "src"), { recursive: true });
    await mkdir(path.join(repoDir, ".claude", "projects", "demo", "memory"), { recursive: true });
    await mkdir(kbDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    // Initialize temp git repo with a committed file that is later removed from working tree (exists ONLY in HEAD)
    await writeFile(path.join(repoDir, "AGENTS.md"), "# Contract ground truth\n", "utf8");
    await writeFile(path.join(repoDir, "src", "only-in-head.ts"), "export const x = 1;\n", "utf8");
    await writeFile(path.join(repoDir, "src", "present.ts"), "export const y = 2;\n", "utf8");
    await execFileAsync("git", ["-C", repoDir, "init"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Test User"]);
    await execFileAsync("git", ["-C", repoDir, "add", "."]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "initial"]);
    // Delete only-in-head.ts from working tree so it exists ONLY in HEAD
    await rm(path.join(repoDir, "src", "only-in-head.ts"));

    // KB files: good target, note with broken link & broken wikilink & stale relative date, symlink
    await writeFile(path.join(kbDir, "existing.md"), "# Existing\n", "utf8");
    const brokenKbFile = path.join(kbDir, "guide.md");
    await writeFile(
      brokenKbFile,
      [
        "# Guide",
        "Good link [ok](./existing.md) and good wiki [[Existing]].",
        "Bad link [missing](./nope.md) and bad wiki [[MissingPage|alias]].",
        "Updated yesterday in production.",
      ].join("\n"),
      "utf8",
    );
    const now = Date.now();
    const tenDaysAgoSec = (now - 10 * 86_400_000) / 1000;
    await utimes(brokenKbFile, tenDaysAgoSec, tenDaysAgoSec);

    // Symlink inside KB root pointing outside — must NEVER be opened
    await writeFile(path.join(outsideDir, "trap.md"), "Yesterday [broken](./x.md) [[Nope]]\n", "utf8");
    await symlink(path.join(outsideDir, "trap.md"), path.join(kbDir, "symlink-trap.md"));

    // Orphan .claude memory file
    const orphanPath = path.join(repoDir, ".claude", "projects", "demo", "memory", "orphan-note.md");
    const orphanOriginal = "# Unimported Discovery\nImportant detail.\n";
    await writeFile(orphanPath, orphanOriginal, "utf8");

    const memories: MemoryRecord[] = [
      makeMemory({
        id: "mem_broken_path",
        name: "broken-ref",
        summary: "Look at `src/does-not-exist.ts`",
        details: "Missing path",
        updatedAt: now - 1000,
      }),
      makeMemory({
        id: "mem_head_only",
        name: "head-only-ref",
        summary: "Exists in HEAD: `src/only-in-head.ts`",
        details: "Still tracked in HEAD",
        updatedAt: now - 1000,
      }),
      makeMemory({
        id: "mem_stale_date",
        name: "stale-date",
        summary: "Вчера обновили конфигурацию",
        details: "No path",
        updatedAt: now - 10 * 86_400_000,
      }),
      makeMemory({
        id: "mem_fresh_date",
        name: "fresh-date",
        summary: "Today we deployed",
        details: "Recent note",
        updatedAt: now - 2 * 86_400_000,
      }),
      makeMemory({
        id: "mem_dup_global",
        scope: "global",
        projectId: null,
        name: "deploy-rules",
        kind: "procedure",
        tags: ["deploy", "ci", "ops", "release"],
        updatedAt: now - 1000,
      }),
      makeMemory({
        id: "mem_dup_proj",
        scope: "project",
        projectId: "proj_demo",
        name: "deploy_rules",
        kind: "procedure",
        tags: ["deploy", "ci", "ops", "release"],
        updatedAt: now - 1000,
      }),
    ];

    const memoryClient: MemoryClient = {
      listMemories: async () => memories,
      updateMemory: async () => {
        throw new Error("should not update during scan");
      },
      deleteMemory: async () => {
        throw new Error("should not delete during scan");
      },
      createMemory: async () => {
        throw new Error("should not create during scan");
      },
    };

    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const trackingExecFile: ScannerExecFileFn = async (file, args, opts) => {
      execCalls.push({ file, args });
      const res = await execFileAsync(file, [...args], {
        env: opts.env,
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
        encoding: "utf8",
      });
      return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    };

    const { accepted } = await resolveKnowledgeRoots([kbDir]);

    // First scan with scanClaudeMemory: false
    const scanOff = await runPreScan({
      projectId: "proj_demo",
      projectRepoRoot: repoDir,
      knowledgeRoots: accepted,
      scanClaudeMemory: false,
      claudeMemoryRoots: [],
      memoryClient,
      execFile: trackingExecFile,
      now,
    });

    assert.equal(
      scanOff.signals.some((s) => s.code === "claude.orphan-memory"),
      false,
      "Should not emit claude.orphan-memory when scanClaudeMemory is false",
    );

    // Second scan with scanClaudeMemory: true
    const scan = await runPreScan({
      projectId: "proj_demo",
      projectRepoRoot: repoDir,
      knowledgeRoots: accepted,
      scanClaudeMemory: true,
      claudeMemoryRoots: [],
      memoryClient,
      execFile: trackingExecFile,
      now,
    });

    // Broken path found for missing file, NOT for HEAD-only file
    assert.ok(
      scan.signals.some((s) => s.code === "memory.broken-path" && s.ref === "mem_broken_path"),
    );
    assert.equal(
      scan.signals.some((s) => s.code === "memory.broken-path" && s.ref === "mem_head_only"),
      false,
    );

    // Broken markdown link & broken wikilink found
    assert.ok(scan.signals.some((s) => s.code === "kb.broken-link"));
    assert.ok(scan.signals.some((s) => s.code === "kb.broken-wikilink"));

    // Symlink inside KB root was NOT opened
    assert.equal(
      scan.knowledgeFiles.some((f) => f.relPath === "symlink-trap.md"),
      false,
    );

    // Relative dates: >7d flagged, <=7d NOT flagged
    assert.ok(
      scan.signals.some((s) => s.code === "memory.stale-relative-date" && s.ref === "mem_stale_date"),
    );
    assert.equal(
      scan.signals.some((s) => s.code === "memory.stale-relative-date" && s.ref === "mem_fresh_date"),
      false,
    );
    assert.ok(scan.signals.some((s) => s.code === "kb.stale-relative-date"));

    // Duplicate name across scopes & duplicate tags
    assert.ok(
      scan.signals.some(
        (s) => s.code === "memory.duplicate-name" && s.ref === "mem_dup_global,mem_dup_proj",
      ),
    );
    assert.ok(
      scan.signals.some(
        (s) => s.code === "memory.duplicate-tags" && s.ref === "mem_dup_global,mem_dup_proj",
      ),
    );

    // Orphan .claude file detected and NOT modified
    assert.ok(scan.signals.some((s) => s.code === "claude.orphan-memory" && s.ref === orphanPath));
    assert.equal(await readFile(orphanPath, "utf8"), orphanOriginal);

    // Contracts loaded as ground truth
    assert.ok(scan.contracts.some((c) => c.relPath === "AGENTS.md"));

    // Never invoked `git fetch`
    assert.ok(execCalls.length > 0);
    for (const call of execCalls) {
      assert.equal(call.args.includes("fetch"), false);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("D2 scanner: loadContracts checks relPath, not ancestor segments of projectRepoRoot", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-scan-ancestor-"));
  try {
    // Repo located inside a parent directory containing `docs/specs`
    const repoDir = path.join(tmp, "docs", "specs", "my-repo");
    await mkdir(path.join(repoDir, "src"), { recursive: true });
    await writeFile(path.join(repoDir, "AGENTS.md"), "# Agent Rules\n", "utf8");
    await writeFile(path.join(repoDir, "src", "app.ts"), "export const x = 1;\n", "utf8");

    await execFileAsync("git", ["init", "-q"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["add", "AGENTS.md", "src/app.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const memoryClient: MemoryClient = {
      async listMemories() {
        return [];
      },
      async updateMemory() {
        throw new Error("not used");
      },
      async deleteMemory() {
        throw new Error("not used");
      },
      async createMemory() {
        throw new Error("not used");
      },
    };

    const scan = await runPreScan({
      projectId: "proj_demo",
      projectRepoRoot: repoDir,
      knowledgeRoots: [],
      scanClaudeMemory: false,
      claudeMemoryRoots: [],
      memoryClient,
    });

    assert.deepEqual(
      scan.contracts.map((c) => c.relPath),
      ["AGENTS.md"],
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkKbPath, isContractPath } from "../src/path-guard.js";
import { resolveKnowledgeRoots } from "../src/settings.js";

test("D5 path-guard: blocks all contract paths case-insensitively at any depth", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dreaming-pg-"));
  try {
    const kbRoot = path.join(tmp, "kb");
    const outsideDir = path.join(tmp, "outside");
    await mkdir(path.join(kbRoot, "nested"), { recursive: true });
    await mkdir(path.join(kbRoot, "docs", "specs"), { recursive: true });
    await mkdir(path.join(kbRoot, "docs", "adr"), { recursive: true });
    await mkdir(path.join(kbRoot, ".bb", "orchestrator"), { recursive: true });
    await mkdir(path.join(kbRoot, ".git"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(kbRoot, "note.md"), "# Note\n", "utf8");
    await writeFile(path.join(outsideDir, "secret.md"), "# Outside\n", "utf8");
    await symlink(outsideDir, path.join(kbRoot, "link-out"));

    const { accepted } = await resolveKnowledgeRoots([kbRoot]);
    assert.equal(accepted.length, 1);
    const rootReal = accepted[0];

    const exportPath = path.join(rootReal, "DREAMS.md");

    // Valid markdown file passes
    const okRes = await checkKbPath({
      roots: accepted,
      rootPath: rootReal,
      relPath: "note.md",
      mode: "edit",
      dreamsExportPath: exportPath,
    });
    assert.equal(okRes.ok, true);

    // Contract paths rejected
    const contractCases = [
      "AGENTS.md",
      "nested/agents.md",
      "CLAUDE.md",
      "nested/Claude.MD",
      "ROLE.md",
      "nested/role.md",
      "docs/specs/x.md",
      "docs/adr/x.md",
      ".bb/orchestrator/x.md",
      ".git/x.md",
    ];
    for (const relPath of contractCases) {
      const r = await checkKbPath({
        roots: accepted,
        rootPath: rootReal,
        relPath,
        mode: "create",
        dreamsExportPath: exportPath,
      });
      assert.equal(r.ok, false, `Expected contract rejection for ${relPath}`);
      assert.equal(r.reason, "contract-path", `Wrong reason for ${relPath}: ${r.reason}`);
    }

    // Traversal, absolute, backslash, symlink, non-md, DREAMS.md export
    const rDotDot = await checkKbPath({ roots: accepted, rootPath: rootReal, relPath: "../outside/secret.md", mode: "edit" });
    assert.deepEqual(rDotDot, { ok: false, reason: "bad-segment" });

    const rAbs = await checkKbPath({ roots: accepted, rootPath: rootReal, relPath: "/etc/passwd.md", mode: "edit" });
    assert.deepEqual(rAbs, { ok: false, reason: "absolute" });

    const rSym = await checkKbPath({ roots: accepted, rootPath: rootReal, relPath: "link-out/secret.md", mode: "edit" });
    assert.deepEqual(rSym, { ok: false, reason: "symlink" });

    const rNonMd = await checkKbPath({ roots: accepted, rootPath: rootReal, relPath: "script.ts", mode: "create" });
    assert.deepEqual(rNonMd, { ok: false, reason: "not-markdown" });

    const rExport = await checkKbPath({
      roots: accepted,
      rootPath: rootReal,
      relPath: "DREAMS.md",
      mode: "create",
      dreamsExportPath: exportPath,
    });
    assert.deepEqual(rExport, { ok: false, reason: "plugin-owned" });

    // Root inside docs/adr is rejected by resolveKnowledgeRoots
    const adrRoot = path.join(kbRoot, "docs", "adr");
    const resolvedBad = await resolveKnowledgeRoots([adrRoot]);
    assert.equal(resolvedBad.accepted.length, 0);
    assert.equal(resolvedBad.rejected.length, 1);
    assert.equal(resolvedBad.rejected[0].reason, "contract-path");
    assert.equal(isContractPath(adrRoot), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

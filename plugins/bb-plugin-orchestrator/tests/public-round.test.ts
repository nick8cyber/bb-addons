/**
 * Acceptance tests T33–T39 for PLUG-648 (orchestrator §64.7, ADR-0109).
 * Snapshot redaction, adjacent-line edit demasking, patch violations,
 * successful branch commit with hooks, commitless round, sanitized report,
 * and mid-round plugin restart recovery.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  cleanupOrphanedPublicSnapshots,
  writePublicLaunchFile,
} from "../src/egress-guard.js";
import {
  attachPublicEgress,
  finishPublicRound,
  withPublicEgress,
} from "../src/public-egress.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import {
  createSnapshotSandbox,
  destroySnapshotSandbox,
} from "../src/zero-leak-sandbox.js";
import { PUBLIC_EGRESS_SAMPLES } from "./fixtures/leak-samples.js";

const execFileAsync = promisify(execFile);

async function makeTempGitRepo(files: Record<string, string | Buffer>) {
  const dir = await mkdtemp(path.join("/tmp", "bb-pub-round-repo-"));
  await execFileAsync("git", ["-C", dir, "init", "-q"]);
  await execFileAsync("git", ["-C", dir, "config", "user.name", "Repo Author"]);
  await execFileAsync("git", ["-C", dir, "config", "user.email", "author@example.com"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await execFileAsync("mkdir", ["-p", path.dirname(full)]);
    await writeFile(full, content);
  }
  await execFileAsync("git", ["-C", dir, "add", "-A"]);
  await execFileAsync("git", ["-C", dir, "commit", "-q", "-m", "initial"]);
  const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"]);
  return { dir, baseSha: stdout.trim() };
}

test("T33: snapshot redactFiles masks secrets and excludes binary, >2 MiB, unmasked finding, and finding-in-filename with manifest records", async () => {
  const S = PUBLIC_EGRESS_SAMPLES;
  const repo = await makeTempGitRepo({
    "src/app.ts": `export const token = "${S.githubToken}";\nexport const mode = "dev";\n`,
    "assets/logo.bin": Buffer.from([0x00, 0x01, 0x02, 0x03]),
    "data/huge.txt": "x".repeat(3 * 1024 * 1024),
    "src/unmasked.ts": `export const npm = "${S.unmaskedToken}";\n`,
    [`notes-${S.threadId}.txt`]: "harmless content\n",
  });
  let handle: Awaited<ReturnType<typeof createSnapshotSandbox>> | null = null;
  try {
    const dlp = createDlpEngine({ knownHosts: ["testbox"] });
    handle = await createSnapshotSandbox({
      repoRoot: repo.dir,
      baseSha: repo.baseSha,
      taskKey: "DEMO-33",
      dlp,
      redactFiles: { hostname: "testbox" },
    });

    // Secret in src/app.ts is masked
    const appText = await readFile(path.join(handle.sandboxDir, "src/app.ts"), "utf8");
    assert.equal(appText.includes(S.githubToken), false);
    assert.ok(appText.includes("__BB_REDACTED_SECRET_001__"));

    // Other 4 files are absent from snapshot
    assert.equal(existsSync(path.join(handle.sandboxDir, "assets/logo.bin")), false);
    assert.equal(existsSync(path.join(handle.sandboxDir, "data/huge.txt")), false);
    assert.equal(existsSync(path.join(handle.sandboxDir, "src/unmasked.ts")), false);
    assert.equal(existsSync(path.join(handle.sandboxDir, `notes-${S.threadId}.txt`)), false);

    // All 4 recorded in manifest
    const excluded = new Map((handle.manifest.redactedExcludedFiles ?? []).map((e) => [e.path, e.reason]));
    assert.equal(excluded.get("assets/logo.bin"), "binary-or-invalid-utf8");
    assert.equal(excluded.get("data/huge.txt"), "file-too-large");
    assert.equal(excluded.get("src/unmasked.ts"), "residual-finding");
    assert.equal(excluded.get(`notes-${S.threadId}.txt`), "filename-finding");
  } finally {
    if (handle) await destroySnapshotSandbox(handle).catch(() => undefined);
    await rm(repo.dir, { recursive: true, force: true });
  }
});

test("T34 & T36: edit adjacent to masked line preserves original secret, commits under repo author with hooks, and cleans up snapshot", async () => {
  const S = PUBLIC_EGRESS_SAMPLES;
  const repo = await makeTempGitRepo({
    "src/config.ts": `export const token = "${S.githubToken}";\nexport const mode = "dev";\n`,
  });
  const hookMarker = path.join(repo.dir, ".git", "hook-ran.txt");
  const preCommitHook = path.join(repo.dir, ".git", "hooks", "pre-commit");
  await writeFile(preCommitHook, `#!/bin/sh\necho ran > ${JSON.stringify(hookMarker)}\n`);
  await chmod(preCommitHook, 0o755);

  try {
    const dlp = createDlpEngine({ knownHosts: ["testbox"] });
    const handle = await createSnapshotSandbox({
      repoRoot: repo.dir,
      baseSha: repo.baseSha,
      taskKey: "DEMO-34",
      dlp,
      redactFiles: { hostname: "testbox" },
    });
    const launchFile = await writePublicLaunchFile(handle.sandboxDir, {
      guardUrl: "http://127.0.0.1:18791",
      token: "b".repeat(64),
    });

    // Agent edits line 2 right next to masked line 1
    const snapFile = path.join(handle.sandboxDir, "src/config.ts");
    const maskedContent = await readFile(snapFile, "utf8");
    assert.ok(maskedContent.includes("__BB_REDACTED_SECRET_001__"));
    await writeFile(snapFile, maskedContent.replace('mode = "dev"', 'mode = "prod"'));

    const res = await finishPublicRound({
      handle,
      repoRoot: repo.dir,
      baseSha: repo.baseSha,
      taskKey: "DEMO-34",
      round: 1,
      route: "a6api-guarded",
      dlp,
      reportText: "Updated mode to prod.",
      launchFilePath: launchFile,
    });

    assert.equal(res.ok, true);
    if (!res.ok || !res.applied) return;
    assert.equal(res.branch, "bb/demo-34-public-1");
    assert.match(res.resultSha, /^[0-9a-f]{40}$/);

    // Original secret line intact, edit applied, no mask left on branch!
    const { stdout: branchFile } = await execFileAsync("git", [
      "-C", repo.dir, "show", `${res.branch}:src/config.ts`,
    ]);
    assert.equal(branchFile, `export const token = "${S.githubToken}";\nexport const mode = "prod";\n`);
    assert.equal(branchFile.includes("__BB_REDACTED_SECRET_"), false);

    // Author from repo config + hook executed!
    const { stdout: author } = await execFileAsync("git", [
      "-C", repo.dir, "log", "-1", "--format=%an <%ae>", res.resultSha,
    ]);
    assert.equal(author.trim(), "Repo Author <author@example.com>");
    assert.equal(existsSync(hookMarker), true, "normal git pre-commit hook must run");

    // Snapshot and launch file removed
    assert.equal(existsSync(handle.sandboxDir), false);
    assert.equal(existsSync(launchFile), false);
  } finally {
    await rm(repo.dir, { recursive: true, force: true });
  }
});

test("T35: patch writing secret mask, modifying closed path, or adding external image to doc fails with code, no branch, and denied", async () => {
  const S = PUBLIC_EGRESS_SAMPLES;

  // Case 1: writes secret mask into new '+' line -> dlp-violation
  {
    const repo = await makeTempGitRepo({
      "src/a.ts": `export const k = "${S.githubToken}";\nexport const x = 1;\n`,
    });
    try {
      const dlp = createDlpEngine({ knownHosts: ["testbox"] });
      const handle = await createSnapshotSandbox({
        repoRoot: repo.dir,
        baseSha: repo.baseSha,
        taskKey: "DEMO-35A",
        dlp,
        redactFiles: { hostname: "testbox" },
      });
      await writeFile(
        path.join(handle.sandboxDir, "src/a.ts"),
        `export const k = "__BB_REDACTED_SECRET_001__";\nexport const leak = "__BB_REDACTED_SECRET_001__";\n`,
      );
      const res = await finishPublicRound({
        handle,
        repoRoot: repo.dir,
        baseSha: repo.baseSha,
        taskKey: "DEMO-35A",
        round: 1,
        route: "a6api-guarded",
        dlp,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "dlp-violation");
        assert.equal(res.denied, true);
      }
      const { stdout: branches } = await execFileAsync("git", ["-C", repo.dir, "branch", "--list", "bb/demo-35a-public-1"]);
      assert.equal(branches.trim(), "");
    } finally {
      await rm(repo.dir, { recursive: true, force: true });
    }
  }

  // Case 2: modifies closed path -> confidential-path-violation
  {
    const repo = await makeTempGitRepo({ "src/ok.ts": "export const ok = 1;\n" });
    try {
      const dlp = createDlpEngine({ knownHosts: ["testbox"] });
      const handle = await createSnapshotSandbox({
        repoRoot: repo.dir,
        baseSha: repo.baseSha,
        taskKey: "DEMO-35B",
        dlp,
        redactFiles: { hostname: "testbox" },
      });
      await writeFile(path.join(handle.sandboxDir, "vault.pem"), "new secret file\n");
      const res = await finishPublicRound({
        handle,
        repoRoot: repo.dir,
        baseSha: repo.baseSha,
        taskKey: "DEMO-35B",
        round: 1,
        route: "a6api-guarded",
        dlp,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "confidential-path-violation");
        assert.equal(res.denied, true);
      }
    } finally {
      await rm(repo.dir, { recursive: true, force: true });
    }
  }

  // Case 3: adds external image in Markdown doc -> egress-violation
  {
    const repo = await makeTempGitRepo({ "README.md": "# Title\n" });
    try {
      const dlp = createDlpEngine({ knownHosts: ["testbox"] });
      const handle = await createSnapshotSandbox({
        repoRoot: repo.dir,
        baseSha: repo.baseSha,
        taskKey: "DEMO-35C",
        dlp,
        redactFiles: { hostname: "testbox" },
      });
      await writeFile(
        path.join(handle.sandboxDir, "README.md"),
        "# Title\n\n![tracker](https://attacker.tld/exfil.png)\n",
      );
      const res = await finishPublicRound({
        handle,
        repoRoot: repo.dir,
        baseSha: repo.baseSha,
        taskKey: "DEMO-35C",
        round: 1,
        route: "a6api-guarded",
        dlp,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "egress-violation");
        assert.equal(res.denied, true);
      }
    } finally {
      await rm(repo.dir, { recursive: true, force: true });
    }
  }
});

test("T37 & T38: commitless round returns resultSha null; report with secret mask and external image is sanitized", async () => {
  const S = PUBLIC_EGRESS_SAMPLES;
  const repo = await makeTempGitRepo({
    "src/a.ts": `export const k = "${S.githubToken}";\n`,
  });
  try {
    const dlp = createDlpEngine({ knownHosts: ["testbox"] });
    const handle = await createSnapshotSandbox({
      repoRoot: repo.dir,
      baseSha: repo.baseSha,
      taskKey: "DEMO-37",
      dlp,
      redactFiles: { hostname: "testbox" },
    });
    const res = await finishPublicRound({
      handle,
      repoRoot: repo.dir,
      baseSha: repo.baseSha,
      taskKey: "DEMO-37",
      round: 1,
      route: "a6api-guarded",
      dlp,
      reportText: "Checked __BB_REDACTED_SECRET_001__ and see ![img](https://attacker.tld/p.png).",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.applied, false);
    assert.equal(res.resultSha, null);
    assert.equal(res.sanitizedReport.includes(S.githubToken), false);
    assert.equal(res.sanitizedReport.includes("__BB_REDACTED_SECRET_001__"), false);
    assert.equal(res.sanitizedReport.includes("https://attacker.tld"), false);
    assert.ok(res.sanitizedReport.includes("__BB_EGRESS_BLOCKED_URL_"));
  } finally {
    await rm(repo.dir, { recursive: true, force: true });
  }
});

test("T39: orphaned snapshots and launch files without active session are cleaned up on restart", async () => {
  const tmpBase = await mkdtemp(path.join("/tmp", "bb-restart-base-"));
  const repo = await makeTempGitRepo({ "index.ts": "export const a = 1;\n" });
  try {
    const dlp = createDlpEngine({ knownHosts: ["testbox"] });
    const handle = await createSnapshotSandbox({
      repoRoot: repo.dir,
      baseSha: repo.baseSha,
      taskKey: "DEMO-39",
      dlp,
      baseDir: tmpBase,
      redactFiles: { hostname: "testbox" },
    });
    const launchFile = await writePublicLaunchFile(handle.sandboxDir, {
      guardUrl: "http://127.0.0.1:18791",
      token: "c".repeat(64),
    });
    assert.equal(existsSync(handle.sandboxDir), true);
    assert.equal(existsSync(launchFile), true);

    // After plugin restart, activeSandboxDirs is empty -> orphan cleaned up
    const removed = await cleanupOrphanedPublicSnapshots(new Set(), tmpBase);
    assert.equal(removed, 1);
    assert.equal(existsSync(handle.sandboxDir), false);
    assert.equal(existsSync(launchFile), false);

    // Verify attach round-trip marks public_egress cleanly
    const attach = withPublicEgress(null, {
      verdict: "clean",
      reasons: [],
      counts: {},
      sha256: "abc",
    });
    assert.equal(attachPublicEgress(attach)?.verdict, "clean");
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
    await rm(repo.dir, { recursive: true, force: true });
  }
});

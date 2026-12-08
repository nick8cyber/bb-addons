import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { OrchestratorError } from "../src/errors.js";
import {
  inspectSpecReviewRange,
  resolveExecutorBaseSha,
} from "../src/spec-gate.js";

function initRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Agent"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "agent@example.test"]);
}

function commitFile(dir: string, relPath: string, content: string, msg: string): string {
  mkdirSync(dirname(join(dir, relPath)), { recursive: true });
  writeFileSync(join(dir, relPath), content);
  execFileSync("git", ["-C", dir, "add", relPath]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", msg], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

test("§37.2 resolveExecutorBaseSha: empty origin -> remote-empty with bootstrap hint (never --no-verify)", async () => {
  const tmp = makeTempDir("sg-empty-");
  const bare = join(tmp, "origin.git");
  const repo = join(tmp, "repo");
  mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", bare]);
  initRepo(repo);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);

  await assert.rejects(
    resolveExecutorBaseSha({ cmd: createCmd(), repoRoot: repo }),
    (e: unknown) => {
      assert.ok(e instanceof OrchestratorError);
      assert.equal(e.code, "remote-empty");
      assert.match(e.hint ?? "", /bb orchestrator bootstrap/);
      assert.doesNotMatch(e.message, /--no-verify/);
      assert.doesNotMatch(e.hint ?? "", /--no-verify/);
      return true;
    },
  );
});

test("§37.2 resolveExecutorBaseSha: non-empty origin without target branch and unknown origin -> spec-gate-violation", async () => {
  const tmp = makeTempDir("sg-nonempty-");
  const bare = join(tmp, "origin.git");
  const repo = join(tmp, "repo");
  mkdirSync(bare, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", bare]);
  initRepo(repo, "other");
  commitFile(repo, "README.md", "# hi\n", "init");
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);
  execFileSync("git", ["-C", repo, "push", "-q", "origin", "other"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });

  await assert.rejects(
    resolveExecutorBaseSha({ cmd: createCmd(), repoRoot: repo, baseBranch: "main" }),
    (e: unknown) => {
      assert.ok(e instanceof OrchestratorError);
      assert.equal(e.code, "spec-gate-violation");
      assert.doesNotMatch(e.message, /--no-verify/);
      return true;
    },
  );

  // Unknown origin (ls-remote failure) -> spec-gate-violation, NOT remote-empty
  const unreachableCmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("remote") && args.length === 1) return { exitCode: 0, stdout: "origin\n", stderr: "" };
      if (args.includes("get-url")) return { exitCode: 0, stdout: "https://example.test/x.git\n", stderr: "" };
      if (args.includes("ls-remote")) return { exitCode: 128, stdout: "", stderr: "network error" };
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  };
  await assert.rejects(
    resolveExecutorBaseSha({ cmd: unreachableCmd, repoRoot: repo, fetchRemote: false }),
    (e: unknown) => (e as OrchestratorError).code === "spec-gate-violation",
  );
});

test("§37.9 inspectSpecReviewRange: root .gitignore/.editorconfig/safe .gitattributes are companionDocs; unsafe .gitattributes & nested .gitignore block; sole .gitignore -> no-spec-files", async () => {
  const tmp = makeTempDir("sg-comp-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const base = commitFile(repo, "README.md", "# base\n", "base");

  // 1) docs/specs/x.md + .gitignore
  const c1 = commitFile(repo, "docs/specs/x.md", "# spec\n", "spec");
  const c2 = commitFile(repo, ".gitignore", "dist/\n", "gitignore");
  const res1 = await inspectSpecReviewRange(createCmd(), repo, base, c2);
  assert.equal(res1.ok, true);
  assert.deepEqual(res1.specPaths, ["docs/specs/x.md"]);
  assert.ok(res1.companionDocPaths.includes(".gitignore"));
  assert.equal(res1.blockingPaths.length, 0);

  // 2) + .editorconfig
  const c3 = commitFile(repo, ".editorconfig", "root = true\n", "editorconfig");
  const res2 = await inspectSpecReviewRange(createCmd(), repo, base, c3);
  assert.equal(res2.ok, true);
  assert.ok(res2.companionDocPaths.includes(".editorconfig"));

  // 3) + safe .gitattributes (* linguist-documentation)
  const c4 = commitFile(repo, ".gitattributes", "* linguist-documentation\n", "safe gitattributes");
  const res3 = await inspectSpecReviewRange(createCmd(), repo, base, c4);
  assert.equal(res3.ok, true);
  assert.ok(res3.companionDocPaths.includes(".gitattributes"));

  // 4) unsafe .gitattributes (* -diff) in intermediate commit, then replaced by safe one -> still blocking-paths (gitattributes-unsafe)
  const c5 = commitFile(repo, ".gitattributes", "* -diff\n", "unsafe gitattributes");
  const res4 = await inspectSpecReviewRange(createCmd(), repo, base, c5);
  assert.equal(res4.ok, false);
  assert.equal(res4.reason, "blocking-paths");
  assert.ok(res4.blockingPaths.includes(".gitattributes"));
  assert.equal(res4.blockingReasons?.[".gitattributes"], "gitattributes-unsafe");

  const c6 = commitFile(repo, ".gitattributes", "* linguist-documentation\n", "fixed gitattributes");
  const res5 = await inspectSpecReviewRange(createCmd(), repo, base, c6);
  assert.equal(res5.ok, false);
  assert.equal(res5.reason, "blocking-paths");
  assert.equal(res5.blockingReasons?.[".gitattributes"], "gitattributes-unsafe");

  // 5) nested sub/.gitignore -> blocking-paths
  const c7 = commitFile(repo, "sub/.gitignore", "*.log\n", "nested gitignore");
  const res6 = await inspectSpecReviewRange(createCmd(), repo, c6, c7);
  assert.equal(res6.ok, false);
  assert.equal(res6.reason, "blocking-paths");
  assert.ok(res6.blockingPaths.includes("sub/.gitignore"));

  // 6) only .gitignore (no normative spec/ADR) -> no-spec-files
  const onlyGitignore = commitFile(repo, ".gitignore", "dist/\n*.tmp\n", "only gitignore");
  const res7 = await inspectSpecReviewRange(createCmd(), repo, c7, onlyGitignore);
  assert.equal(res7.ok, false);
  assert.equal(res7.reason, "no-spec-files");
  assert.deepEqual(res7.specPaths, []);
});

test("§37.11 / §37.12 inspectSpecReviewRange: typechange T on .gitattributes and unknown diff-tree status", async () => {
  const unhookedEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

  // 1) regular safe .gitattributes -> symlink (status T, mode 120000) -> blocking-paths (gitattributes-unsafe)
  {
    const tmp = makeTempDir("sg-t-r2s-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const base = commitFile(repo, ".gitattributes", "* linguist-documentation\n", "base attr");
    commitFile(repo, "docs/specs/s.md", "# spec\n", "spec");
    rmSync(join(repo, ".gitattributes"));
    symlinkSync("target", join(repo, ".gitattributes"));
    execFileSync("git", ["-C", repo, "add", ".gitattributes"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "typechange attr to symlink"], { env: unhookedEnv });
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const res = await inspectSpecReviewRange(createCmd(), repo, base, head);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "blocking-paths");
    assert.ok(res.blockingPaths.includes(".gitattributes"));
    assert.equal(res.blockingReasons?.[".gitattributes"], "gitattributes-unsafe");
  }

  // 2) symlink .gitattributes -> regular unsafe (* -diff, status T) -> blocking-paths; -> regular safe -> ok
  {
    const tmp = makeTempDir("sg-t-s2r-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    symlinkSync("target", join(repo, ".gitattributes"));
    execFileSync("git", ["-C", repo, "add", ".gitattributes"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "base symlink attr"], { env: unhookedEnv });
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    commitFile(repo, "docs/specs/s.md", "# spec\n", "spec");
    rmSync(join(repo, ".gitattributes"));
    writeFileSync(join(repo, ".gitattributes"), "* -diff\n");
    execFileSync("git", ["-C", repo, "add", ".gitattributes"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "typechange attr to unsafe"], { env: unhookedEnv });
    const badHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const badRes = await inspectSpecReviewRange(createCmd(), repo, base, badHead);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.reason, "blocking-paths");
    assert.ok(badRes.blockingPaths.includes(".gitattributes"));
    assert.equal(badRes.blockingReasons?.[".gitattributes"], "gitattributes-unsafe");

    // Branch from base and replace symlink with safe regular .gitattributes (T -> 100644 safe)
    execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "safe-t", base]);
    commitFile(repo, "docs/specs/s.md", "# spec\n", "spec");
    rmSync(join(repo, ".gitattributes"));
    writeFileSync(join(repo, ".gitattributes"), "* linguist-documentation\n");
    execFileSync("git", ["-C", repo, "add", ".gitattributes"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "typechange attr to safe"], { env: unhookedEnv });
    const okHead = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const okRes = await inspectSpecReviewRange(createCmd(), repo, base, okHead);
    assert.equal(okRes.ok, true);
    assert.ok(okRes.companionDocPaths.includes(".gitattributes"));
  }

  // 3) Unknown diff-tree status (U, X) during .gitattributes inspection -> fail-closed git-error
  for (const badStatus of ["U", "X"]) {
    const tmp = makeTempDir(`sg-unk-${badStatus}-`);
    const repo = join(tmp, "repo");
    initRepo(repo);
    const base = commitFile(repo, "README.md", "# base\n", "base");
    commitFile(repo, "docs/specs/s.md", "# spec\n", "spec");
    const head = commitFile(repo, ".gitattributes", "* linguist-documentation\n", "safe attr");

    const real = createCmd();
    const wrapped: CmdRunner = {
      async run(file, args, opts) {
        const r = await real.run(file, args, opts);
        if (file === "git" && args.includes("diff-tree") && args.includes("--raw")) {
          const fakeBuf = Buffer.from(
            `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} ${badStatus}\0.gitattributes\0`,
            "utf8",
          );
          return { ...r, exitCode: 0, stdout: fakeBuf.toString("utf8"), stdoutBuffer: fakeBuf };
        }
        return r;
      },
    };
    const res = await inspectSpecReviewRange(wrapped, repo, base, head);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "git-error");
  }
});

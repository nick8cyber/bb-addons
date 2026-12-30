/** §50.6 п.1 (PLUG-608): the base check against real git repositories. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  checkRoundBase,
  continueBaseRef,
  resolveContinueBase,
  resultContainsBase,
  specRoundOwnCode,
  type GitResultRunner,
} from "../src/round-base.js";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { withContinueBase, withExecutionMode } from "../src/zero-leak-gate.js";
import { makeTempDir } from "./helpers/temp.js";

const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

const runner = (repo: string): GitResultRunner => async (args) => {
  const res = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
};

const commit = (repo: string, name: string) => {
  writeFileSync(join(repo, `${name}.txt`), name);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", name);
  return git(repo, "rev-parse", "HEAD");
};

/** `main`: m0 → m1; `prev` (the previous round): m0 → base. */
function makeRepo() {
  const repo = makeTempDir("round-base-");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.name", "Agent");
  git(repo, "config", "user.email", "agent@example.invalid");
  const m0 = commit(repo, "m0");
  git(repo, "checkout", "-qb", "prev");
  const base = commit(repo, "base");
  git(repo, "checkout", "-q", "main");
  const m1 = commit(repo, "m1");
  return { repo, m0, base, m1, run: runner(repo) };
}

test("PLUG-608: resultContainsBase — ancestor, same commit, missing, rewritten, absent object", async () => {
  const { repo, m0, base, m1, run } = makeRepo();
  assert.equal(await resultContainsBase(run, m0, m1), "contained", "ancestor");
  assert.equal(await resultContainsBase(run, base, base), "contained", "the same commit");
  assert.equal(await resultContainsBase(run, base, m1), "missing", "tip of main");
  assert.equal(git(repo, "rev-list", "--count", `${base}..${m0}`), "0");
  assert.equal(await resultContainsBase(run, base, m0), "missing", "zero commits is not containment");
  git(repo, "checkout", "-q", "prev");
  git(repo, "commit", "-q", "--amend", "-m", "rewritten");
  assert.equal(await resultContainsBase(run, base, git(repo, "rev-parse", "HEAD")), "missing");
  assert.equal(await resultContainsBase(run, "1".repeat(40), m1), "missing", "no such object");
});

test("PLUG-608: resultContainsBase — git that did not answer is unknown, never missing", async () => {
  const { base, m1, run } = makeRepo();
  assert.equal(await resultContainsBase(runner(makeTempDir("not-a-repo-")), base, m1), "unknown");
  const ok = { exitCode: 0, stdout: "", stderr: "" };
  for (const exitCode of [null, 124, 128]) {
    const broken = { exitCode, stdout: "", stderr: "timed out" };
    assert.equal(await resultContainsBase(async () => broken, base, m1), "unknown");
    assert.equal(
      await resultContainsBase(async (a) => (a[0] === "rev-parse" ? ok : broken), base, m1),
      "unknown",
    );
  }
  assert.equal(
    await resultContainsBase(async () => { throw new Error("boom"); }, base, m1),
    "unknown",
  );
  assert.equal(await resultContainsBase(run, "no-such-branch", m1), "unknown");
});

test("PLUG-608: base refs — short SHA and branch resolve, refs of the current tip never do", async () => {
  const { base, m1, run } = makeRepo();
  assert.equal(await resolveContinueBase(run, base), base);
  assert.equal(await resolveContinueBase(run, base.slice(0, 8)), base);
  assert.equal(await resolveContinueBase(run, "prev"), base);
  assert.equal(await resolveContinueBase(run, "no-such-branch"), null);
  for (const ref of ["HEAD", "@", "HEAD~1", "HEAD^", "@~1", "@{1}", "HEAD@{1}"]) {
    assert.equal(await resolveContinueBase(run, ref), null, ref);
    assert.equal(await resultContainsBase(run, ref, m1), "unknown", ref);
    assert.deepEqual(await checkRoundBase(run, ref, m1), { ref, sha: null, state: "unknown" });
  }
  assert.deepEqual(await checkRoundBase(run, "prev", m1), { ref: "prev", sha: base, state: "missing" });
});

test("PLUG-608: continueBaseRef — the pinned SHA outranks continue_from and survives attach rewrites", () => {
  const sha = "a".repeat(40);
  const attach = withContinueBase(JSON.stringify({ paths: ["a.md"] }), sha);
  assert.equal(continueBaseRef({ attach, continue_from: "prev" }), sha);
  assert.equal(
    continueBaseRef({ attach: withExecutionMode(attach, "snapshot-sandbox"), continue_from: "prev" }),
    sha,
  );
  assert.deepEqual(JSON.parse(attach!).paths, ["a.md"]);
  assert.equal(continueBaseRef({ attach: null, continue_from: " prev " }), "prev");
  assert.equal(continueBaseRef({ attach: withContinueBase(null, "prev"), continue_from: "prev" }), "prev");
  assert.equal(continueBaseRef({ attach: null, continue_from: null }), null);
});

// ── §56.6 п.1 (PLUG-579): specRoundOwnCode against real git repos ─────

function writeFile(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commitFiles(repo: string, files: Record<string, string>, msg: string): string {
  for (const [rel, content] of Object.entries(files)) {
    writeFile(repo, rel, content);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", msg);
  return git(repo, "rev-parse", "HEAD");
}

function makeSpecOriginFixture(targetBranch = "main") {
  const root = makeTempDir("spec-own-code-");
  const origin = join(root, "origin.git");
  const maintainer = join(root, "maintainer");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", targetBranch, origin]);
  execFileSync("git", ["clone", "-q", origin, maintainer]);
  git(maintainer, "config", "user.name", "Maintainer");
  git(maintainer, "config", "user.email", "maint@example.invalid");
  const m0 = commitFiles(
    maintainer,
    {
      "docs/spec.md": "# Spec v0\n",
      "src/app.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
      "src/keep.ts": "export const keep = 1;\n",
    },
    "initial",
  );
  git(maintainer, "push", "-q", "origin", targetBranch);
  execFileSync("git", ["clone", "-q", origin, work]);
  git(work, "config", "user.name", "Writer");
  git(work, "config", "user.email", "writer@example.invalid");

  const advanceMain = (files: Record<string, string>, msg: string) => {
    const sha = commitFiles(maintainer, files, msg);
    git(maintainer, "push", "-q", "origin", targetBranch);
    return sha;
  };
  const realFetch = (repoPath: string, branch = targetBranch) => async () =>
    runner(repoPath)([
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
  return { root, origin, maintainer, work, m0, targetBranch, advanceMain, realFetch };
}

test("PLUG-579 (R1–R6, table §56.2): merged target branch, fresh copy, squash, double merge, main ahead, reverted edit, docs-only skip fetch", async () => {
  // R1: merge origin/main on top of previous round, edit docs only -> [] + info log
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-spec");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# Spec v1\n" }, "round 1 spec");
    const m1 = f.advanceMain({ "src/main-new.ts": "export const m = 1;\n" }, "main code 1");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = commitFiles(f.work, { "docs/spec.md": "# Spec v2\n" }, "round 2 spec");
    const infos: string[] = [];
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
      log: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
      delegationId: 42,
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
    assert.equal(warns.length, 0);
    assert.equal(infos.length, 1);
    assert.match(infos[0]!, new RegExp(`orchestrator: spec round #42: 1 code paths came from origin/main @${m1.slice(0, 7)}`));
  }

  // R2: copy created from new origin/main, merged previous round base S into it, docs only -> []
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "prev-round");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# Spec r1\n" }, "round 1");
    f.advanceMain({ "src/main-change.ts": "export const x = 2;\n" }, "main ahead");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "checkout", "-qb", "demo-1-r2", "origin/main");
    git(f.work, "merge", "-q", "--no-edit", prevBase);
    const head = commitFiles(f.work, { "docs/spec.md": "# Spec r2\n" }, "round 2");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
  }

  // R3: no own commits, H === origin/main (both S = old main and S = null) -> []
  {
    const f = makeSpecOriginFixture();
    const m1 = f.advanceMain({ "src/main-r3.ts": "export const r3 = 1;\n" }, "main r3");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "checkout", "-qb", "demo-1-r3", "origin/main");
    for (const start of [f.m0, null]) {
      const res = await specRoundOwnCode({
        run: runner(f.work),
        start,
        head: m1,
        targetBranch: "main",
        fetchTarget: f.realFetch(f.work),
      });
      assert.deepEqual(res, { checked: true, codePaths: [] });
    }
  }

  // R4: S contains task code; main changed other lines of the same file; clean merge -> []
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r4");
    const taskBase = commitFiles(
      f.work,
      { "src/app.ts": "export const a = 100;\nexport const b = 2;\nexport const c = 3;\n" },
      "task code",
    );
    f.advanceMain(
      { "src/app.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 300;\n" },
      "main edits bottom line",
    );
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = commitFiles(f.work, { "docs/spec.md": "# Updated\n" }, "docs update");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: taskBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
  }

  // R5a: merge --squash of origin/main -> []
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-squash");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/squashed.ts": "export const sq = 1;\n" }, "main squash target");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--squash", "origin/main");
    git(f.work, "commit", "-qm", "squash main");
    const head = commitFiles(f.work, { "docs/spec.md": "# r2\n" }, "r2");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
  }

  // R5b: two merges in a row + origin/main moves ahead after merge -> []
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-double");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/m1.ts": "export const m1 = 1;\n" }, "m1");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    f.advanceMain({ "src/m2.ts": "export const m2 = 2;\n" }, "m2");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = commitFiles(f.work, { "docs/spec.md": "# r2\n" }, "r2");
    // main moves further ahead after the writer's merge
    f.advanceMain({ "src/m3.ts": "export const m3 = 3;\n" }, "m3 after merge");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
  }

  // Table §56.2: edited code file and reverted it back -> []
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-revert");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    commitFiles(f.work, { "src/keep.ts": "export const keep = 999;\n" }, "oops code");
    const head = commitFiles(f.work, { "src/keep.ts": "export const keep = 1;\n" }, "revert code");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
  }

  // R6: docs-only range -> [], fetchTarget NOT called
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-docs");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    const head = commitFiles(f.work, { "docs/spec.md": "# r2\n" }, "r2");
    let fetchCalls = 0;
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: async () => {
        fetchCalls++;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
    assert.equal(fetchCalls, 0);
  }
});

test("PLUG-579 (R7–R13): genuine writer code edits, evil merge, -s ours, task code revert, conflict, foreign branch, rename/delete/cyrillic", async () => {
  // R7: R1 + own code file -> only own file
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r7");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/from-main.ts": "export const m = 1;\n" }, "main");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = commitFiles(
      f.work,
      { "docs/spec.md": "# r2\n", "src/own.ts": "export const own = 1;\n" },
      "r2 with code",
    );
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/own.ts"] });
  }

  // R8: code file edited inside merge commit -> that file
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r8");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/from-main.ts": "export const m = 1;\n" }, "main");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-commit", "--no-ff", "origin/main");
    writeFile(f.work, "src/evil.ts", "export const evil = 1;\n");
    git(f.work, "add", "src/evil.ts");
    git(f.work, "commit", "-qm", "evil merge");
    const head = git(f.work, "rev-parse", "HEAD");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/evil.ts"] });
  }

  // R9: merge -s ours of main with code -> dropped files
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r9");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/dropped.ts": "export const d = 1;\n" }, "main adds dropped");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "-s", "ours", "--no-edit", "origin/main");
    const head = git(f.work, "rev-parse", "HEAD");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/dropped.ts"] });
  }

  // R10: task code reverted to origin/main version -> that file
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r10");
    const taskBase = commitFiles(f.work, { "src/keep.ts": "export const keep = 42;\n" }, "task code");
    f.advanceMain({ "src/other.ts": "export const o = 1;\n" }, "main other");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    git(f.work, "checkout", "origin/main", "--", "src/keep.ts");
    git(f.work, "commit", "-qm", "revert task code to main");
    const head = git(f.work, "rev-parse", "HEAD");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: taskBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/keep.ts"] });
  }

  // R11: conflict in code file resolved by writer (including taking one side) -> that file
  for (const side of ["ours", "theirs"] as const) {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", `demo-1-r11-${side}`);
    const taskBase = commitFiles(f.work, { "src/keep.ts": "export const keep = 2;\n" }, "task edits keep");
    f.advanceMain({ "src/keep.ts": "export const keep = 3;\n" }, "main edits keep");
    git(f.work, "fetch", "-q", "origin");
    const m = spawnSync("git", ["-C", f.work, "merge", "origin/main"], { encoding: "utf8" });
    assert.equal(m.status, 1, "merge must conflict");
    git(f.work, "checkout", `--${side}`, "--", "src/keep.ts");
    git(f.work, "add", "src/keep.ts");
    git(f.work, "commit", "-qm", `resolve taking ${side}`);
    const head = git(f.work, "rev-parse", "HEAD");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: taskBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/keep.ts"] }, side);
  }

  // R12: merged foreign branch not in origin/main -> its code files
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "foreign-branch");
    commitFiles(f.work, { "src/foreign.ts": "export const foreign = 1;\n" }, "foreign code");
    git(f.work, "checkout", "-qb", "demo-1-r12", f.m0);
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    git(f.work, "merge", "-q", "--no-edit", "foreign-branch");
    const head = git(f.work, "rev-parse", "HEAD");
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/foreign.ts"] });
  }

  // R13: rename code to docs -> original path; delete code -> path; cyrillic code -> path
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r13");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    git(f.work, "mv", "src/keep.ts", "docs/keep.md");
    git(f.work, "commit", "-qm", "move code to docs");
    const headRename = git(f.work, "rev-parse", "HEAD");
    const resRename = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head: headRename,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(resRename, { checked: true, codePaths: ["src/keep.ts"] });

    rmSync(join(f.work, "src/app.ts"));
    git(f.work, "add", "-A");
    git(f.work, "commit", "-qm", "delete code");
    const headDel = git(f.work, "rev-parse", "HEAD");
    const resDel = await specRoundOwnCode({
      run: runner(f.work),
      start: headRename,
      head: headDel,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(resDel, { checked: true, codePaths: ["src/app.ts"] });

    const headCyr = commitFiles(f.work, { "src/модуль.ts": "export const k = 1;\n" }, "cyrillic");
    const resCyr = await specRoundOwnCode({
      run: runner(f.work),
      start: headDel,
      head: headCyr,
      targetBranch: "main",
      fetchTarget: f.realFetch(f.work),
    });
    assert.deepEqual(resCyr, { checked: true, codePaths: ["src/модуль.ts"] });
  }
});

test("PLUG-579 (R14, R15, R24): fetch failure with/without ref, two M bases, merge-tree 129, ambiguous/zero/error B keeps candidates", async () => {
  // R14: fetch fails, existing origin/main already has merged commits -> done + warn
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r14");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/m.ts": "export const m = 1;\n" }, "main");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = commitFiles(f.work, { "docs/spec.md": "# r2\n" }, "r2");
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 124, stdout: "", stderr: "timed out" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: [] });
    assert.ok(warns.some((w) => w.includes("fetch")));
  }

  // R15a: fetch fails AND origin/main ref missing -> step 1 fallback + warn
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r15a");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/m.ts": "export const m = 1;\n" }, "main");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = git(f.work, "rev-parse", "HEAD");
    git(f.work, "update-ref", "-d", "refs/remotes/origin/main");
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 128, stdout: "", stderr: "offline" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/m.ts"] });
    assert.ok(warns.length >= 2);
  }

  // R15b: two merge-bases M (crisscross merge) -> step 1 fallback + warn
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "a", f.m0);
    const a1 = commitFiles(f.work, { "docs/a.md": "a1\n" }, "a1");
    git(f.work, "checkout", "-qb", "b", f.m0);
    const b1 = commitFiles(f.work, { "src/b1.ts": "export const b1 = 1;\n" }, "b1");
    git(f.work, "checkout", "-q", "a");
    git(f.work, "merge", "-q", "--no-edit", b1);
    const head = git(f.work, "rev-parse", "HEAD");
    git(f.work, "checkout", "-q", "b");
    git(f.work, "merge", "-q", "--no-edit", a1);
    const tipB = git(f.work, "rev-parse", "HEAD");
    git(f.work, "update-ref", "refs/remotes/origin/main", tipB);
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: a1,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/b1.ts"] });
    assert.ok(warns.some((w) => w.includes("merge-base --all H T")));
  }

  // R15c: merge-tree returns 129 -> step 1 fallback + warn
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r15c");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/m.ts": "export const m = 1;\n" }, "main");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--no-edit", "origin/main");
    const head = git(f.work, "rev-parse", "HEAD");
    const realRun = runner(f.work);
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: async (args) =>
        args[0] === "merge-tree"
          ? { exitCode: 129, stdout: "", stderr: "unknown option --write-tree" }
          : realRun(args),
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/m.ts"] });
    assert.ok(warns.some((w) => w.includes("merge-tree")));
  }

  // R24a: 0 merge-bases B (git merge-base --all S T returns exit 1 / empty), file in H matches T -> candidate NOT cleared
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r24a");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/from-t.ts": "export const t = 1;\n" }, "main t");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--squash", "origin/main");
    git(f.work, "commit", "-qm", "squash main");
    const head = git(f.work, "rev-parse", "HEAD");
    const realRun = runner(f.work);
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: async (args) => {
        if (args[0] === "merge-base" && args[1] === "--all" && args[2] === prevBase) {
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        return realRun(args);
      },
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/from-t.ts"] });
    assert.ok(warns.some((w) => w.includes("merge-base --all S T")));
  }

  // R24b: 2 merge-bases B (crisscross between S and T) while M is unique, file in H matches T -> candidate NOT cleared
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "side-a", f.m0);
    const a1 = commitFiles(f.work, { "docs/a.md": "a\n" }, "a1");
    git(f.work, "checkout", "-qb", "side-b", f.m0);
    const b1 = commitFiles(f.work, { "docs/b.md": "b\n" }, "b1");
    git(f.work, "checkout", "-q", "side-a");
    git(f.work, "merge", "-q", "--no-edit", b1);
    const sCriss = git(f.work, "rev-parse", "HEAD");
    git(f.work, "checkout", "-q", "side-b");
    git(f.work, "merge", "-q", "--no-edit", a1);
    const tBase = git(f.work, "rev-parse", "HEAD");
    const tTip = commitFiles(f.work, { "src/from-t2.ts": "export const t2 = 1;\n" }, "tTip");
    git(f.work, "update-ref", "refs/remotes/origin/main", tTip);
    // H merges tBase on top of sCriss so M = merge-base(H, tTip) = tBase (unique!),
    // then copies src/from-t2.ts (matching tTip). B = merge-base --all sCriss tTip has 2 bases (a1, b1)!
    git(f.work, "checkout", "-q", "side-a");
    git(f.work, "merge", "-q", "--no-edit", tBase);
    const head = commitFiles(f.work, { "src/from-t2.ts": "export const t2 = 1;\n" }, "copy t2");
    assert.equal(git(f.work, "merge-base", "--all", head, tTip), tBase);
    const bList = git(f.work, "merge-base", "--all", sCriss, tTip).split("\n").filter(Boolean);
    assert.equal(bList.length, 2, "B must have 2 merge bases");
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: runner(f.work),
      start: sCriss,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/from-t2.ts"] });
    assert.ok(warns.some((w) => w.includes("merge-base --all S T")));
  }

  // R24c: git merge-base --all S T returns error (exit 128) -> candidate NOT cleared
  {
    const f = makeSpecOriginFixture();
    git(f.work, "checkout", "-qb", "demo-1-r24c");
    const prevBase = commitFiles(f.work, { "docs/spec.md": "# r1\n" }, "r1");
    f.advanceMain({ "src/sq.ts": "export const sq = 1;\n" }, "main sq");
    git(f.work, "fetch", "-q", "origin");
    git(f.work, "merge", "-q", "--squash", "origin/main");
    git(f.work, "commit", "-qm", "squash main");
    const head = git(f.work, "rev-parse", "HEAD");
    const realRun = runner(f.work);
    const warns: string[] = [];
    const res = await specRoundOwnCode({
      run: async (args) => {
        if (args[0] === "merge-base" && args[1] === "--all" && args[2] === prevBase) {
          return { exitCode: 128, stdout: "", stderr: "fatal: injected error" };
        }
        return realRun(args);
      },
      start: prevBase,
      head,
      targetBranch: "main",
      fetchTarget: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      log: { warn: (m) => warns.push(m) },
    });
    assert.deepEqual(res, { checked: true, codePaths: ["src/sq.ts"] });
    assert.ok(warns.some((w) => w.includes("merge-base --all S T")));
  }
});

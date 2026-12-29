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
  type GitResultRunner,
} from "../src/round-base.js";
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

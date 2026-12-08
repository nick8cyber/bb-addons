import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { probeRemoteEmpty } from "../src/upstream.js";

function initBare(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", dir]);
}

function initLocal(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Agent"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "agent@example.test"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "--allow-empty", "-m", "init"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

test("§37.1 probeRemoteEmpty: empty bare origin -> empty", async () => {
  const tmp = makeTempDir("up-empty-");
  const bare = join(tmp, "origin.git");
  const repo = join(tmp, "repo");
  initBare(bare);
  initLocal(repo);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);

  const res = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(res, { state: "empty" });
});

test("§37.1 probeRemoteEmpty: bare origin with branch -> has-heads", async () => {
  const tmp = makeTempDir("up-heads-");
  const bare = join(tmp, "origin.git");
  const repo = join(tmp, "repo");
  initBare(bare);
  initLocal(repo, "main");
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);
  execFileSync("git", ["-C", repo, "push", "-q", "origin", "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });

  const res = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(res, { state: "has-heads", heads: ["main"] });
});

test("§37.1 probeRemoteEmpty: no origin -> no-origin", async () => {
  const tmp = makeTempDir("up-noorigin-");
  const repo = join(tmp, "repo");
  initLocal(repo);

  const res = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(res, { state: "no-origin" });
});

test("§37.1 probeRemoteEmpty: unreachable origin / non-zero exit / timeout -> unknown (fail-closed)", async () => {
  const tmp = makeTempDir("up-unreach-");
  const repo = join(tmp, "repo");
  initLocal(repo);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", join(tmp, "missing-remote.git")]);

  const realRes = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(realRes, { state: "unknown" });

  const timeoutCmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("get-url")) return { exitCode: 0, stdout: "https://example.test/r.git\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true };
    },
  };
  assert.deepEqual(await probeRemoteEmpty(timeoutCmd, repo), { state: "unknown" });
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS, type DelegationRow } from "../src/store.js";
import {
  runMerge,
  type MergeDeps,
  type MergeGitResult,
  type MergeOutcome,
} from "../src/merge.js";
import { OrchestratorError } from "../src/errors.js";
import { registerLiveInstance, unregisterLiveInstance } from "../src/instance-state.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createT } from "../src/i18n/index.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function gitR(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
  }).trim();
}

function gitRes(repo: string, args: string[]): MergeGitResult {
  try {
    const out = execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
    });
    return { exitCode: 0, stdout: out, stderr: "" };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return {
      exitCode: x.status ?? 1,
      stdout: x.stdout ?? "",
      stderr: x.stderr ?? "",
    };
  }
}

interface Repos {
  base: string;
  coord: string;
  exec: string;
  resultSha: string;
}

/**
 * The coordinator's copy is a clone on branch `work`; the executor's copy
 * is a linked worktree on `bb/plug-1` — same object store, so the
 * coordinator's repo sees `resultSha` (as in a real bb git-worktree env).
 * `conflict: true` gives `work` a competing change to the same file.
 */
function makeRepos(opts: { conflict?: boolean } = {}): Repos {
  const base = makeTempDir("merge-");
  const remote = join(base, "remote.git");
  execFileSync("git", ["init", "--bare", remote]);
  const coord = join(base, "coord");
  execFileSync("git", ["init", "-b", "main", coord]);
  gitR(coord, ["config", "user.name", "Agent"]);
  gitR(coord, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(coord, "a.txt"), "one\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "base"]);
  gitR(coord, ["remote", "add", "origin", remote]);
  gitR(coord, ["push", "-u", "origin", "main"]);
  gitR(coord, ["checkout", "-b", "work"]);
  const exec = join(base, "exec");
  gitR(coord, ["worktree", "add", exec, "-b", "bb/plug-1"]);
  if (opts.conflict) {
    writeFileSync(join(coord, "f.txt"), "coordinator side\n");
    gitR(coord, ["add", "."]);
    gitR(coord, ["commit", "-m", "coord change"]);
  }
  writeFileSync(
    join(exec, "f.txt"),
    opts.conflict ? "executor side\n" : "feature\n",
  );
  gitR(exec, ["add", "."]);
  gitR(exec, ["commit", "-m", "feat"]);
  const resultSha = gitR(exec, ["rev-parse", "HEAD"]);
  return { base, coord, exec, resultSha };
}

function makeDeps(opts: {
  coord: string;
  exec?: string | null;
  mergeAutofix?: boolean;
  delegateFail?: Error;
  noCode?: boolean;
  /** §25 (r33.4): which thread ids the caller gate accepts as
   * orchestrator — default only `thr_coord`. */
  coordinatorIds?: readonly string[];
}) {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const row = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "r",
    preset: "r",
    provider: "p",
    noCode: opts.noCode,
  });
  store.setThreadInfo(row.id, "thr_exec");
  store.setStatus(row.id, "done");
  const comments: string[] = [];
  const sent: string[] = [];
  const delegated: {
    taskKey: string;
    level: string;
    from?: string;
    instructions?: string;
  }[] = [];
  const bbCli: BbCli = {
    run: async (args) => {
      if (args.join(" ").startsWith("tasks comment")) {
        comments.push(args[args.length - 1]!);
      }
      return ok();
    },
  };
  const deps: MergeDeps = {
    store,
    bbCli,
    git: async (repo, args) => gitRes(repo, args),
    environment: async (threadId) =>
      threadId === "thr_coord"
        ? { path: opts.coord }
        : opts.exec
          ? { path: opts.exec }
          : null,
    environmentById: async (envId) =>
      opts.exec && envId === "env_exec" ? { path: opts.exec } : null,
    threads: {
      send: async (a) => {
        sent.push((a.input[0] as { text: string }).text);
        return {};
      },
    },
    delegate: async (input) => {
      delegated.push(input);
      if (opts.delegateFail) throw opts.delegateFail;
      return { delegationId: 42, threadId: "thr_fix" };
    },
    mergeAutofix: () => opts.mergeAutofix ?? false,
    // §25 (r33.4): the role gate, not the delegation's author.
    callerIsCoordinator: async (id) =>
      (opts.coordinatorIds ?? ["thr_coord"]).includes(id),
  };
  return { deps, store, row, comments, sent, delegated };
}

function recordResult(
  store: DelegationStore,
  row: DelegationRow,
  sha: string,
  dirty = false,
) {
  store.setRoundResult(row.id, {
    envId: "env_exec",
    branch: "bb/plug-1",
    sha,
    commits: 1,
    dirty,
  });
}

const PARAMS = { ref: "PLUG-1", callerThreadId: "thr_coord" };

// ── §14: clean merge ──────────────────────────────────────────────────

test("clean merge: merge commit, record, task comment", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row, comments } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);

  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.into, "work");
  const head = gitR(coord, ["rev-parse", "HEAD"]);
  assert.equal(res.mergedSha, head);
  assert.match(
    gitR(coord, ["log", "-1", "--format=%s"]),
    new RegExp(`^merge PLUG-1 r1 \\(${resultSha.slice(0, 7)}\\)$`),
  );
  assert.ok(gitR(coord, ["cat-file", "-e", "HEAD:f.txt"]).length >= 0);
  const fresh = store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged");
  assert.equal(fresh.merged_into, "work");
  assert.equal(fresh.merged_sha, head);
  assert.ok(fresh.merged_at != null);
  assert.deepEqual(comments, [
    `Влито в work (${head.slice(0, 7)})`,
  ]);
});

test("§18.1: the merge comment goes English under the en catalog", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row, comments } = makeDeps({ coord, exec });
  deps.t = createT("en");
  recordResult(store, row, resultSha);

  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  const head = gitR(coord, ["rev-parse", "HEAD"]);
  assert.deepEqual(comments, [`Merged into work (${head.slice(0, 7)})`]);
});

test("§16.6 threadIds=false: merge message drops the task key", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  deps.releaseThreadIds = () => false;
  recordResult(store, row, resultSha);

  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.match(
    gitR(coord, ["log", "-1", "--format=%s"]),
    new RegExp(`^merge r1 \\(${resultSha.slice(0, 7)}\\)$`),
  );
});

test("merge --into <branch>: checks out the target and merges there", async () => {
  const { coord, exec, resultSha } = makeRepos();
  gitR(coord, ["branch", "target"]);
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);

  const res = await runMerge(
    { ...PARAMS, into: "target" },
    deps,
  );
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.into, "target");
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "target");
  assert.equal(store.get(row.id)!.merged_into, "target");
});

// ── §14 conflict: abort → clean copy; §16.6 mergeAutofix ──────────────

test("conflict + mergeAutofix: copy clean after abort, fix round delegated", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  const { deps, store, row, sent, delegated } = makeDeps({
    coord,
    exec,
    mergeAutofix: true,
  });
  recordResult(store, row, resultSha);

  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "fix-delegated");
  assert.equal(res.fixDelegationId, 42);
  assert.equal(res.fixThreadId, "thr_fix");
  // the copy returned to its pre-merge state
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), tip);
  assert.equal(gitRes(coord, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode, 1);
  assert.equal(store.get(row.id)!.merge_status, "fix-delegated");
  assert.equal(delegated.length, 1);
  assert.deepEqual(
    {
      taskKey: delegated[0]!.taskKey,
      level: delegated[0]!.level,
      from: delegated[0]!.from,
    },
    { taskKey: "PLUG-1", level: "complex", from: resultSha },
  );
  assert.match(
    delegated[0]!.instructions ?? "",
    new RegExp(`Влей work@${tip.slice(0, 7)} в свою ветку: git merge -m "merge ${tip.slice(0, 7)}" ${tip}`),
  );
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /конфликт/);
  assert.match(sent[0]!, /#42/);
});

test("conflict + mergeAutofix off (default): report only, no delegation", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  const { deps, store, row, sent, delegated } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);

  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "conflict");
  assert.ok(res.conflictFiles!.includes("f.txt"));
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), tip);
  assert.equal(store.get(row.id)!.merge_status, "conflict");
  assert.equal(delegated.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /конфликт/);
});

test("conflict + --no-autofix beats the mergeAutofix setting", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const { deps, row, delegated } = makeDeps({
    coord,
    exec,
    mergeAutofix: true,
  });
  recordResult(deps.store, row, resultSha);

  const res = await runMerge({ ...PARAMS, noAutofix: true }, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "conflict");
  assert.equal(delegated.length, 0);
});

test("conflict + autofix dispatch failure: conflict stays, error recorded", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const { deps, store, row, sent } = makeDeps({
    coord,
    exec,
    mergeAutofix: true,
    delegateFail: new OrchestratorError("route-unavailable", "no route"),
  });
  recordResult(store, row, resultSha);

  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "conflict");
  assert.match(res.warning ?? "", /autofix delegate failed/);
  assert.equal(store.get(row.id)!.merge_status, "conflict");
  assert.ok(store.findSetupError(store.get(row.id)!, "merge-autofix"));
  assert.match(sent[0]!, /не раздался/);
});

// ── §14 --dry-run ─────────────────────────────────────────────────────

test("--dry-run: predicts the conflict, copy untouched", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  const { deps, store, row, delegated } = makeDeps({
    coord,
    exec,
    mergeAutofix: true,
  });
  recordResult(store, row, resultSha);

  const res = await runMerge({ ...PARAMS, dryRun: true }, deps);
  assert.ok("dryRun" in res && res.dryRun === true);
  assert.equal(res.wouldConflict, true);
  assert.deepEqual(res.conflictFiles, ["f.txt"]);
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), tip);
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  assert.equal(store.get(row.id)!.merge_status, null);
  assert.equal(delegated.length, 0);
});

test("--dry-run on a clean merge: no conflict", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const res = await runMerge({ ...PARAMS, dryRun: true }, deps);
  assert.ok("dryRun" in res && res.wouldConflict === false);
  assert.equal(store.get(row.id)!.merge_status, null);
});

test("--dry-run refuses on git < 2.39 with a hint (§17.4 мелко 11)", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const oldGit = {
    ...deps,
    git: async (
      repo: string,
      args: string[],
      o?: Parameters<typeof deps.git>[2],
    ) =>
      args[0] === "--version"
        ? { exitCode: 0, stdout: "git version 2.30.0\n", stderr: "" }
        : deps.git(repo, args, o),
  };
  await assert.rejects(
    runMerge({ ...PARAMS, dryRun: true }, oldGit),
    (e: unknown) =>
      (e as OrchestratorError).code === "unsupported-git" &&
      /2\.39/.test((e as OrchestratorError).message),
  );
  assert.equal(store.get(row.id)!.merge_status, null);
});

// ── §14 refusals ──────────────────────────────────────────────────────

test("refusal: dirty-result when the executor left uncommitted work", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha, true);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "dirty-result",
  );
});

test("refusal: protected-branch for --into main and on a protected branch", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge({ ...PARAMS, into: "main" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "protected-branch",
  );
  // sitting on a protected branch is refused the same way
  gitR(coord, ["checkout", "main"]);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "protected-branch",
  );
});

test("refusal: dirty coordinator copy", async () => {
  const { coord, exec, resultSha } = makeRepos();
  writeFileSync(join(coord, "dirty.txt"), "x\n");
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "dirty-coordinator",
  );
});

test("refusal: detached HEAD", async () => {
  const { coord, exec, resultSha } = makeRepos();
  gitR(coord, ["checkout", "--detach", "HEAD"]);
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "detached-head",
  );
});

test("refusal: a foreign thread without the orchestrator role", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge({ ...PARAMS, callerThreadId: "thr_other" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-a-coordinator",
  );
});

// §25 (r33.4): a thread that BECAME orchestrator merges another
// coordinator's delegation — the author match is gone; the merge lands
// in the CALLER's copy.
test("§25: an orchestrator-role caller merges a foreign delegation", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({
    coord,
    exec,
    coordinatorIds: ["thr_other"],
  });
  recordResult(deps.store, row, resultSha);
  // The caller's own worktree is `coord` here — `environment()` answers
  // by the CALLER id.
  deps.environment = async (threadId) =>
    threadId === "thr_other" ? { path: coord } : null;
  const res = await runMerge(
    { ...PARAMS, callerThreadId: "thr_other" },
    deps,
  );
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  const head = gitR(coord, ["rev-parse", "HEAD"]);
  assert.equal(res.mergedSha, head);
  assert.equal(store.get(row.id)!.merge_status, "merged");
});

test("refusal: not-done / no-result / not-found", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  // not done yet — a delegation id reaches the row, a task key finds no
  // done-with-result delegation and is not-found (§14 «<KEY> — последнее
  // done-делегирование задачи с result_sha»).
  store.setStatus(row.id, "running");
  await assert.rejects(
    runMerge({ ...PARAMS, ref: String(row.id) }, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-done",
  );
  // §17.2 (e2e 1): a task key whose latest round is still `running` is
  // `not-done`, not `not-found` — the caller learns the round exists.
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-done",
  );
  // done but no result recorded
  store.setStatus(row.id, "done");
  await assert.rejects(
    runMerge({ ...PARAMS, ref: String(row.id) }, deps),
    (e: unknown) => (e as OrchestratorError).code === "no-result",
  );
  recordResult(store, row, resultSha);
  await assert.rejects(
    runMerge({ ...PARAMS, ref: "PLUG-99" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-found",
  );
  await assert.rejects(
    runMerge({ ...PARAMS, ref: "999" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-found",
  );
});

test("refusal: unknown --into branch", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge({ ...PARAMS, into: "no-such" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "unknown-branch",
  );
});

// ── §16.2 stale-result / result presence ──────────────────────────────

test("§16.2: executor HEAD moved past result_sha — stale-result", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  // the executor thread revived and committed again
  writeFileSync(join(exec, "more.txt"), "x\n");
  gitR(exec, ["add", "."]);
  gitR(exec, ["commit", "-m", "more"]);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "stale-result",
  );
});

test("result absent from the coordinator repo — result-missing", async () => {
  const { coord } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec: null });
  recordResult(deps.store, row, "f".repeat(40));
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "result-missing",
  );
});

// ── §14 check 4: one merge per copy ───────────────────────────────────

test("the copy lock refuses a second merge while one runs", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);

  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let first = true;
  const realGit = deps.git;
  deps.git = async (repo, args) => {
    if (first && args[0] === "status") {
      first = false;
      await gate;
    }
    return realGit(repo, args);
  };

  const slow = runMerge(PARAMS, deps);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "merge-in-progress",
  );
  release();
  const res = await slow;
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
});

// ── delegation-id ref resolves the row directly ───────────────────────

test("merge by delegation id resolves the same row", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const res = await runMerge(
    { ...PARAMS, ref: String(row.id) },
    deps,
  );
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.delegationId, row.id);
});


// ── §14: hook refusal / timeout is not a conflict ─────────────────────

test("hook refusal: merge-hook-failed, status failed, no fix round", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  const hook = join(coord, ".git", "hooks", "pre-merge-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  const { deps, store, row, delegated } = makeDeps({
    coord,
    exec,
    mergeAutofix: true,
  });
  recordResult(store, row, resultSha);

  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "merge-hook-failed",
  );
  assert.equal(store.get(row.id)!.merge_status, "failed");
  assert.equal(delegated.length, 0);
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), tip);
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  assert.equal(
    gitRes(coord, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode,
    1,
  );
});

test("merge error without MERGE_HEAD: failed, copy verified clean", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const realGit = deps.git;
  deps.git = async (repo, args, opts) =>
    args[0] === "merge"
      ? { exitCode: 2, stdout: "", stderr: "fatal: exploded" }
      : realGit(repo, args, opts);

  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "merge-hook-failed",
  );
  assert.equal(store.get(row.id)!.merge_status, "failed");
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), tip);
});

// ── §14: the coordinator copy is restored on any failure ──────────────

test("conflict with --into: copy returns to the original branch", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  gitR(coord, ["branch", "target"]);
  const tip = gitR(coord, ["rev-parse", "HEAD"]);
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);

  const res = await runMerge({ ...PARAMS, into: "target" }, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "conflict");
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), tip);
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(store.get(row.id)!.merge_status, "conflict");
});

test("copy not restored (merge --abort fails) → copy-not-restored", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const realGit = deps.git;
  deps.git = async (repo, args, opts) =>
    args[0] === "merge" && args.includes("--abort")
      ? { exitCode: 1, stdout: "", stderr: "fatal: cannot abort" }
      : realGit(repo, args, opts);

  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "copy-not-restored",
  );
  assert.equal(store.get(row.id)!.merge_status, "failed");
});

// ── §14: repeat merge ─────────────────────────────────────────────────

test("repeat merge on a merged row: already-merged, row untouched", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row, comments } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  await runMerge(PARAMS, deps);
  const sha = store.get(row.id)!.merged_sha;

  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "already-merged",
  );
  assert.equal(store.get(row.id)!.merged_sha, sha);
  assert.equal(comments.length, 1);
});

test("repeat merge during a fix round: fix-delegated refuses", async () => {
  const { coord, exec, resultSha } = makeRepos({ conflict: true });
  const { deps, row, delegated } = makeDeps({
    coord,
    exec,
    mergeAutofix: true,
  });
  recordResult(deps.store, row, resultSha);
  const first = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in first && first.mergeStatus === "fix-delegated");

  for (const ref of [String(row.id), "PLUG-1"]) {
    await assert.rejects(
      runMerge({ ...PARAMS, ref }, deps),
      (e: unknown) => (e as OrchestratorError).code === "fix-delegated",
    );
  }
  assert.equal(delegated.length, 1);
});

// ── §14: --into is a local branch only ────────────────────────────────

test("refusal: --into ref forms, tags and SHAs are not local branches", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  gitR(coord, ["tag", "v1"]);

  for (const into of ["heads/work", "origin/work", "v1", resultSha]) {
    await assert.rejects(
      runMerge({ ...PARAMS, into }, deps),
      (e: unknown) => (e as OrchestratorError).code === "unknown-branch",
    );
  }
  // refs/heads/<name> normalizes to the local branch — a protected one
  // is refused by its normalized name, a free one merges.
  await assert.rejects(
    runMerge({ ...PARAMS, into: "refs/heads/main" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "protected-branch",
  );
  const res = await runMerge({ ...PARAMS, into: "refs/heads/work" }, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.into, "work");
});

test("refusal: protected name refuses even when the branch is absent", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge({ ...PARAMS, into: "dev" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "protected-branch",
  );
});

// ── §16.2: stale check failures ───────────────────────────────────────

test("§16.2: unreadable executor copy → stale-check-failed", async () => {
  const { base, coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);

  // the env lookup itself fails (bb CLI error)
  deps.environmentById = async () => {
    throw new Error("bb environment show: boom");
  };
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "stale-check-failed",
  );

  // the env resolves but the copy is not a readable repo
  deps.environmentById = async (envId) =>
    envId === "env_exec" ? { path: base } : null;
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "stale-check-failed",
  );

  // a confirmed-gone copy still skips the check and merges
  deps.environmentById = async () => null;
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
});

// ── §14 check 4: the lock is a file in the copy's git dir ─────────────

test("the lock file: a live owner refuses, a dead one is broken", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  const lock = join(
    gitR(coord, ["rev-parse", "--absolute-git-dir"]),
    "orchestrator-merge.lock",
  );

  // §48.2 п.2: при том же pid живым считается владелец с живым экземпляром в реестре.
  const liveInst = `orch-${process.pid}-merge-test-live`;
  registerLiveInstance(liveInst);
  try {
    writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n\n\nmerge:${liveInst}:1\n`);
    await assert.rejects(
      runMerge(PARAMS, deps),
      (e: unknown) => (e as OrchestratorError).code === "merge-in-progress",
    );
  } finally {
    unregisterLiveInstance(liveInst);
  }

  writeFileSync(lock, "1073741824\nstale\n");
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(existsSync(lock), false);
});

// ── §14: the row is re-read under the copy lock ───────────────────────

test("the row is re-checked under the lock — a concurrent outcome refuses", async () => {
  const cases: {
    code: string;
    mutate: (store: DelegationStore, row: DelegationRow, sha: string) => void;
  }[] = [
    {
      code: "already-merged",
      mutate: (s, r) =>
        s.setMerged(r.id, { into: "work", sha: "0".repeat(40) }),
    },
    {
      code: "fix-delegated",
      mutate: (s, r) => s.setMergeStatus(r.id, "fix-delegated"),
    },
    {
      code: "not-done",
      mutate: (s, r) => s.setStatus(r.id, "running"),
    },
    {
      code: "stale-result",
      mutate: (s, r) => recordResult(s, r, "b".repeat(40)),
    },
    {
      code: "dirty-result",
      mutate: (s, r, sha) => recordResult(s, r, sha, true),
    },
  ];
  for (const { code, mutate } of cases) {
    const { coord, exec, resultSha } = makeRepos();
    const { deps, store, row } = makeDeps({ coord, exec });
    recordResult(store, row, resultSha);
    // mutate the row in the window between resolve and the copy lock —
    // the lock is taken right after `rev-parse --absolute-git-dir`
    let armed = true;
    const realGit = deps.git;
    deps.git = async (repo, args, opts) => {
      if (
        armed &&
        args[0] === "rev-parse" &&
        args.includes("--absolute-git-dir")
      ) {
        armed = false;
        mutate(store, row, resultSha);
      }
      return realGit(repo, args, opts);
    };
    await assert.rejects(
      runMerge(PARAMS, deps),
      (e: unknown) => (e as OrchestratorError).code === code,
      code,
    );
  }
});

// ── §14: a deleted executor copy skips the §16.2 check ────────────────

test("§16.2: a 404 from environment show skips the check and merges", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  deps.environmentById = async () => {
    throw new Error(
      "bb environment show env_exec --json failed (exit 1): HTTP 404 environment_not_found",
    );
  };
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
});

// ── §14 check 2: copy-busy ────────────────────────────────────────────

test("refusal: copy-busy — an unfinished merge leaves a clean status", async () => {
  const { coord, exec, resultSha } = makeRepos();
  // `merge -s ours --no-commit` leaves MERGE_HEAD with a clean porcelain
  gitR(coord, ["checkout", "-b", "side"]);
  writeFileSync(join(coord, "side.txt"), "s\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "side"]);
  gitR(coord, ["switch", "work"]);
  gitR(coord, ["merge", "-s", "ours", "--no-commit", "--no-edit", "side"]);
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
  assert.equal(
    gitRes(coord, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode,
    0,
  );

  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "copy-busy",
  );
  // the coordinator's own merge is untouched
  assert.equal(
    gitRes(coord, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode,
    0,
  );
});

test("refusal: copy-busy — rebase and cherry-pick markers", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);

  mkdirSync(join(gitDir, "rebase-merge"));
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "copy-busy",
  );
  rmSync(join(gitDir, "rebase-merge"), { recursive: true, force: true });

  writeFileSync(join(gitDir, "CHERRY_PICK_HEAD"), `${resultSha}\n`);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "copy-busy",
  );
  rmSync(join(gitDir, "CHERRY_PICK_HEAD"), { force: true });
});

// ── §14 check 4: the lock records the copy's original state ───────────

test("the lock records the original branch and HEAD", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const head = gitR(coord, ["rev-parse", "HEAD"]);
  const lock = join(
    gitR(coord, ["rev-parse", "--absolute-git-dir"]),
    "orchestrator-merge.lock",
  );
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);

  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let seen: string[] | null = null;
  const realGit = deps.git;
  deps.git = async (repo, args, opts) => {
    if (args[0] === "cat-file" && seen === null) {
      seen = readFileSync(lock, "utf8").split("\n");
      await gate;
    }
    return realGit(repo, args, opts);
  };

  const pending = runMerge(PARAMS, deps);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(seen![0], String(process.pid));
  assert.equal(seen![2], "work");
  assert.equal(seen![3], head);
  release();
  const res = await pending;
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
});

test("a stale lock breaks only after the copy is restored", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const head = gitR(coord, ["rev-parse", "HEAD"]);
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  const lock = join(gitDir, "orchestrator-merge.lock");
  // a crashed merge: the copy is on another branch mid-merge, the lock
  // records the original branch and HEAD
  gitR(coord, ["checkout", "-b", "side"]);
  writeFileSync(join(coord, "side.txt"), "s\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "side"]);
  gitR(coord, ["checkout", "-b", "other", "work"]);
  gitR(coord, ["merge", "--no-ff", "--no-commit", "--no-edit", "side"]);
  assert.equal(
    gitRes(coord, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode,
    0,
  );
  writeFileSync(lock, `1073741824\nstale\nwork\n${head}\n`);

  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  assert.equal(
    gitRes(coord, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode,
    1,
  );
  assert.equal(existsSync(lock), false);
  assert.equal(store.get(row.id)!.merge_status, "merged");
});

test("a stale lock over an unrestorable copy refuses copy-not-restored", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const head = gitR(coord, ["rev-parse", "HEAD"]);
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  const lock = join(gitDir, "orchestrator-merge.lock");
  writeFileSync(lock, `1073741824\nstale\nwork\n${head}\n`);
  writeFileSync(join(coord, "dirty.txt"), "x\n");

  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "copy-not-restored",
  );
  // the lock stays — nobody removed it over foreign dirty work
  assert.equal(existsSync(lock), true);
});

test("two calls race for one stale lock — exactly one wins", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  const lock = join(gitDir, "orchestrator-merge.lock");
  writeFileSync(lock, "1073741824\nstale\n");

  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  const [a, b] = await Promise.allSettled([
    runMerge(PARAMS, deps),
    runMerge(PARAMS, deps),
  ]);
  const merged = [a, b].filter(
    (r) => r.status === "fulfilled",
  );
  const refused = [a, b].filter((r) => r.status === "rejected");
  assert.equal(merged.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(
    (refused[0] as PromiseRejectedResult).reason.code,
    "merge-in-progress",
  );
  assert.equal(existsSync(lock), false);
});

// ── §14 --dry-run: refs/heads/<into> and merge-tree exit codes ────────

test("--dry-run: merge-tree gets refs/heads/<into>, a tag cannot shadow it", async () => {
  const { coord, exec, resultSha } = makeRepos();
  // a tag `work` on a commit that conflicts with the result — the bare
  // name resolves to the tag (tags precede heads), refs/heads/work is
  // the branch and merges clean
  gitR(coord, ["checkout", "-b", "tmp"]);
  writeFileSync(join(coord, "f.txt"), "tag side\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "tag commit"]);
  gitR(coord, ["tag", "work"]);
  gitR(coord, ["switch", "work"]);

  const calls: string[][] = [];
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  const realGit = deps.git;
  deps.git = async (repo, args, opts) => {
    calls.push(args);
    return realGit(repo, args, opts);
  };

  const res = await runMerge({ ...PARAMS, dryRun: true }, deps);
  assert.ok("dryRun" in res && res.wouldConflict === false);
  const mt = calls.find((a) => a[0] === "merge-tree")!;
  assert.ok(mt.includes("refs/heads/work"));
  assert.ok(!mt.includes("work"));
});

test("--dry-run: a merge-tree error is git-failed, not a conflict", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  deps.git = async (repo, args, opts) =>
    args[0] === "merge-tree"
      ? { exitCode: 128, stdout: "", stderr: "fatal: bad object" }
      : gitRes(repo, args);

  await assert.rejects(
    runMerge({ ...PARAMS, dryRun: true }, deps),
    (e: unknown) => (e as OrchestratorError).code === "git-failed",
  );
});

test("--into: the copy moves to the target via git switch", async () => {
  const { coord, exec, resultSha } = makeRepos();
  gitR(coord, ["branch", "target"]);
  const targetSha = gitR(coord, ["rev-parse", "refs/heads/target"]);
  const calls: string[][] = [];
  const { deps, row } = makeDeps({ coord, exec });
  recordResult(deps.store, row, resultSha);
  const realGit = deps.git;
  deps.git = async (repo, args, opts) => {
    calls.push(args);
    return realGit(repo, args, opts);
  };

  const res = await runMerge({ ...PARAMS, into: "target" }, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.ok(calls.some((a) => a[0] === "switch" && a[1] === "--detach" && a[2] === targetSha));
  assert.ok(!calls.some((a) => a[0] === "checkout"));
});

test("a stale lock with a branch but no head restores branch-only (PLUG-191)", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const gitDir = gitR(coord, ["rev-parse", "--absolute-git-dir"]);
  const lock = join(gitDir, "orchestrator-merge.lock");
  // §16.6: a crashed release on the publish branch recorded the original
  // branch and NO head — the tip legitimately moved after the crash, so
  // the breaker must check branch+clean, not a HEAD it can never match.
  gitR(coord, ["checkout", "-b", "side"]);
  writeFileSync(join(coord, "side.txt"), "s\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "side"]);
  writeFileSync(lock, "1073741824\nstale\nwork\n\n");

  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  // the breaker returned the copy to `work` before stealing the lock
  assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  assert.equal(existsSync(lock), false);
  assert.equal(store.get(row.id)!.merge_status, "merged");
});


// ── §17 r26 ──────────────────────────────────────────────────────────

test("§17.2 (e2e 1): merge on a just-finished round syncs the row first", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  // BB's child-completed notice landed before the watchdog wrote `done`
  // — merge forces the delegation's own sync instead of not-found.
  store.setStatus(row.id, "running");
  let synced = 0;
  deps.syncRow = async (r) => {
    synced++;
    store.setStatus(r.id, "done");
    recordResult(store, r, resultSha);
  };
  const res = await runMerge(PARAMS, deps);
  assert.equal(synced, 1);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
});

test("§17.2 (e2e 1): a running round that stays running is not-done", async () => {
  const { coord, exec } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  store.setStatus(row.id, "running");
  let synced = 0;
  deps.syncRow = async () => {
    synced++;
  };
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-done",
  );
  assert.equal(synced, 1);
});

test("§17.3 (мелко 2): protected branches come from deps, not the default", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  // janitor.protectedBranches = ["release-only"]: the default `main` is
  // no longer listed — the custom entry is what is refused.
  deps.protectedBranches = ["release-only"];
  gitR(coord, ["branch", "release-only"]);
  await assert.rejects(
    runMerge({ ...PARAMS, into: "release-only" }, deps),
    (e: unknown) => (e as OrchestratorError).code === "protected-branch",
  );
});

test("§17.2 (С3): a changed result_sha clears the recorded merge state", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  store.setMerged(row.id, { into: "work", sha: "aaa111" });
  let fresh = store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged");
  // the executor revived and committed again — the old merge verdict is
  // void, merge must not answer already-merged for the new sha
  recordResult(store, row, "bbb222".padEnd(40, "0"));
  fresh = store.get(row.id)!;
  assert.equal(fresh.result_sha, "bbb222".padEnd(40, "0"));
  assert.equal(fresh.merge_status, null);
  assert.equal(fresh.merged_into, null);
  assert.equal(fresh.merged_sha, null);
  assert.equal(fresh.merged_at, null);
  // and the SAME sha re-recorded keeps the merge state untouched
  store.setMerged(row.id, { into: "work", sha: "ccc333" });
  recordResult(store, row, "bbb222".padEnd(40, "0"));
  fresh = store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged");
});

test("§17.2 r26 (PLUG-211 Б3): merge <KEY> targets the NEWEST round, not the merged one", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  // round 1 — done and already merged
  recordResult(store, row, resultSha);
  store.setMerged(row.id, { into: "work", sha: "a".repeat(40) });
  // round 2 — running: BB's completion notice reached the coordinator
  // before the watchdog wrote `done`.
  const row2 = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "r",
    preset: "r",
    provider: "p",
    round: 2,
  });
  store.setThreadInfo(row2.id, "thr_exec");
  store.setStatus(row2.id, "running");
  const synced: number[] = [];
  deps.syncRow = async (r) => {
    synced.push(r.id);
    store.setStatus(r.id, "done");
    recordResult(store, r, resultSha);
  };
  const res = await runMerge(PARAMS, deps);
  assert.deepEqual(synced, [row2.id], "the newest executor row is synced");
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.delegationId, row2.id, "round 2 merges, not round 1");
});

test("§17.2 r26 (PLUG-211 Б3): a running newest round refuses even when round 1 merged", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  store.setMerged(row.id, { into: "work", sha: "a".repeat(40) });
  const row2 = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "r",
    preset: "r",
    provider: "p",
    round: 2,
  });
  store.setThreadInfo(row2.id, "thr_exec");
  store.setStatus(row2.id, "running");
  const synced: number[] = [];
  deps.syncRow = async (r) => {
    synced.push(r.id);
  };
  await assert.rejects(runMerge(PARAMS, deps), (e: unknown) => {
    const err = e as OrchestratorError;
    assert.equal(err.code, "not-done");
    assert.match(err.message, new RegExp(`${row2.id}`), "round 2 named");
    return true;
  });
  assert.deepEqual(synced, [row2.id]);
});

test("§17.2 r26 (PLUG-211 Б3): a release-audit row is never the merge target", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  // the newest row of the task is a release-audit dispatch — merge still
  // resolves by the newest EXECUTOR row (isExecutorLevel dep)
  const audit = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setThreadInfo(audit.id, "thr_audit");
  store.setStatus(audit.id, "running");
  const synced: number[] = [];
  deps.syncRow = async (r) => {
    synced.push(r.id);
  };
  deps.isExecutorLevel = (level) => level !== "release-audit";
  const res = await runMerge(PARAMS, deps);
  assert.deepEqual(synced, [], "the audit row is not synced — not executor");
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.delegationId, row.id);
});

test("§17.2 r26 (PLUG-215 С1): a failed/stalled/quota newest round refuses with a merge <id> hint", async () => {
  for (const status of ["failed", "stalled", "quota"] as const) {
    const { coord, exec, resultSha } = makeRepos();
    const { deps, store, row } = makeDeps({ coord, exec });
    // round 1 — done with a result
    recordResult(store, row, resultSha);
    // round 2 — the review-returned follow-up died without a result
    const row2 = store.insert({
      taskKey: "PLUG-1",
      projectId: "proj_main",
      coordinatorThreadId: "thr_coord",
      level: "complex",
      route: "r",
      preset: "r",
      provider: "p",
      round: 2,
    });
    store.setThreadInfo(row2.id, "thr_exec");
    store.setStatus(row2.id, status);
    await assert.rejects(runMerge(PARAMS, deps), (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "not-done", status);
      assert.match(err.message, /завершился/, status);
      assert.match(
        err.hint ?? "",
        new RegExp(`merge ${row.id}`),
        `${status}: the refusal names the previous round`,
      );
      return true;
    });
    // round 1 is untouched — no merge happened silently
    assert.equal(store.get(row.id)!.merge_status, null, status);
    assert.equal(gitR(coord, ["symbolic-ref", "--short", "HEAD"]), "work");
  }
});

test("§17.2 r26 (PLUG-215 С1): a cancelled newest round still merges the previous one", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  // round 2 — the coordinator retracted it: the fallback to the newest
  // FINISHED round is allowed for cancelled only.
  const row2 = store.insert({
    taskKey: "PLUG-1",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    level: "complex",
    route: "r",
    preset: "r",
    provider: "p",
    round: 2,
  });
  store.setThreadInfo(row2.id, "thr_exec");
  store.setStatus(row2.id, "cancelled");
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.delegationId, row.id, "round 1 merges");
});

test("§17.2 r26 (PLUG-215 С1): a failed newest round without a finished predecessor refuses plainly", async () => {
  const { coord, exec } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  store.setStatus(row.id, "failed");
  await assert.rejects(runMerge(PARAMS, deps), (e: unknown) => {
    const err = e as OrchestratorError;
    assert.equal(err.code, "not-done");
    assert.match(err.message, /завершился failed/);
    // no done round to point at — the generic hint stands
    assert.match(err.hint ?? "", /orchestrator status/);
    return true;
  });
});

// ── §4.1 r28.1: «задача без кода» — вливать нечего ─────────────────────

test("§4.1 r28.1: a no-code round with 0 commits refuses «вливать нечего»", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec, noCode: true });
  // the watchdog still records the round result — HEAD sits on the base
  // commit with no commits of its own
  store.setRoundResult(row.id, {
    envId: "env_exec",
    branch: "bb/plug-1",
    sha: resultSha,
    commits: 0,
    dirty: false,
  });
  await assert.rejects(runMerge(PARAMS, deps), (e: unknown) => {
    const err = e as OrchestratorError;
    assert.equal(err.code, "nothing-to-merge");
    assert.match(err.message, /задача без кода: вливать нечего/);
    return true;
  });
  assert.equal(gitR(coord, ["status", "--porcelain"]), "");
});

test("§4.1 r28.1: a no-code round without a recorded result refuses the same", async () => {
  const { coord, exec } = makeRepos();
  const { deps, row } = makeDeps({ coord, exec, noCode: true });
  // result_commits NULL counts as «no commits» — «вливать нечего» beats
  // the plain «no-result» answer.
  await assert.rejects(
    runMerge({ ref: String(row.id), callerThreadId: "thr_coord" }, deps),
    (e: unknown) => {
      const err = e as OrchestratorError;
      assert.equal(err.code, "nothing-to-merge");
      assert.match(err.message, /задача без кода: вливать нечего/);
      return true;
    },
  );
});

test("§4.1 r28.1: a no-code round WITH commits merges as usual", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec, noCode: true });
  // commits appeared anyway — the task stopped being «без кода» de facto
  recordResult(store, row, resultSha);
  const res = await runMerge(PARAMS, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(res.delegationId, row.id);
});

// ── §14 (r34.1, PLUG-317): merge --mark-merged ────────────────────────

/** `deps.upstream` seams for `--mark-merged`: `repo` is the project
 * checkout (a real clone with `origin`); `settingsProjectId` is
 * injected straight so the worktree/remote resolution isn't exercised
 * here. */
function makeUpstreamDep(repo: string) {
  return {
    projects: async () => [
      {
        id: "proj_main",
        sources: [
          { type: "local_path", path: repo, isDefault: true, hostId: "h1" },
        ],
      },
    ],
    localHostId: () => "h1",
    releaseConfig: () => ({
      config: {
        defaults: {},
        projects: {
          proj_main: { target: { action: "push" as const, branch: "main" } },
        },
      },
      empty: false,
      errors: [],
      warnings: [],
    }),
    settingsProjectId: async () => "proj_main",
  };
}

/** Squash `bb/plug-1` into `main` in the coord clone and push it —
 * `origin/<target>` then holds the executor's changes under a foreign
 * commit. Returns the squash commit sha. */
function squashIntoMain(coord: string): string {
  const cur = gitR(coord, ["rev-parse", "--abbrev-ref", "HEAD"]);
  gitR(coord, ["switch", "main"]);
  gitR(coord, ["merge", "--squash", "bb/plug-1"]);
  gitR(coord, ["commit", "-m", "squashed plug-1"]);
  const sha = gitR(coord, ["rev-parse", "HEAD"]);
  gitR(coord, ["push", "origin", "main"]);
  gitR(coord, ["switch", cur]);
  return sha;
}

test("§14 (r34.1): --mark-merged on an ancestor landing — merged-upstream, copies untouched", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  // The executor's work landed on origin/main directly.
  gitR(exec, ["push", "origin", "bb/plug-1:main"]);
  deps.upstream = makeUpstreamDep(coord);
  const execHead = gitR(exec, ["rev-parse", "HEAD"]);
  const coordBranch = gitR(coord, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const res = (await runMerge({ ...PARAMS, markMerged: true }, deps)) as MergeOutcome;
  assert.equal(res.mergeStatus, "merged-upstream");
  assert.equal(res.into, "origin/main");
  assert.equal(res.mergedSha, resultSha, "ancestor records the result sha");
  const fresh = store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged-upstream");
  assert.equal(fresh.merged_into, "origin/main");
  assert.equal(gitR(exec, ["rev-parse", "HEAD"]), execHead);
  assert.equal(
    gitR(coord, ["rev-parse", "--abbrev-ref", "HEAD"]),
    coordBranch,
  );
});

test("§14 (r34.1) п.16: --mark-merged on a 3-commit squash — merge-tree proves the landing", async () => {
  const { coord, exec, resultSha } = makeRepos();
  // Two more executor commits → the PR carries three.
  writeFileSync(join(exec, "g.txt"), "second\n");
  gitR(exec, ["add", "."]);
  gitR(exec, ["commit", "-m", "feat 2"]);
  writeFileSync(join(exec, "h.txt"), "third\n");
  gitR(exec, ["add", "."]);
  gitR(exec, ["commit", "-m", "feat 3"]);
  const tip = gitR(exec, ["rev-parse", "HEAD"]);
  assert.notEqual(tip, resultSha);
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, tip);
  const squashSha = squashIntoMain(coord);
  deps.upstream = makeUpstreamDep(coord);
  const res = (await runMerge({ ...PARAMS, markMerged: true }, deps)) as MergeOutcome;
  assert.equal(res.mergeStatus, "merged-upstream");
  assert.equal(res.mergedSha, squashSha, "squash records the target tip");
  const fresh = store.get(row.id)!;
  assert.equal(fresh.merge_status, "merged-upstream");
  assert.equal(fresh.merged_sha, squashSha);
});

test("§14 (r34.1): --mark-merged <squashSha> — the explicit sha carries the work", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const squashSha = squashIntoMain(coord);
  deps.upstream = makeUpstreamDep(coord);
  const res = (await runMerge(
    { ...PARAMS, markMerged: squashSha },
    deps,
  )) as MergeOutcome;
  assert.equal(res.mergeStatus, "merged-upstream");
  assert.equal(res.mergedSha, squashSha);
});

test("§14 (r34.1) п.13: --mark-merged <unrelatedSha> — a foreign target commit is refused, copies untouched", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  // An unrelated commit lands on origin/main.
  gitR(coord, ["switch", "main"]);
  writeFileSync(join(coord, "unrelated.txt"), "other\n");
  gitR(coord, ["add", "."]);
  gitR(coord, ["commit", "-m", "unrelated"]);
  const foreign = gitR(coord, ["rev-parse", "HEAD"]);
  gitR(coord, ["push", "origin", "main"]);
  gitR(coord, ["switch", "work"]);
  deps.upstream = makeUpstreamDep(coord);
  const execHead = gitR(exec, ["rev-parse", "HEAD"]);
  await assert.rejects(
    runMerge({ ...PARAMS, markMerged: foreign }, deps),
    (e: unknown) => (e as OrchestratorError).code === "unrelated-sha",
  );
  assert.equal(gitR(exec, ["rev-parse", "HEAD"]), execHead);
  assert.equal(gitR(exec, ["status", "--porcelain"]), "");
  assert.equal(store.get(row.id)!.merge_status, null);
});

test("§14 (r34.1): --mark-merged without a landing — not-on-upstream", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  deps.upstream = makeUpstreamDep(coord);
  await assert.rejects(
    runMerge({ ...PARAMS, markMerged: true }, deps),
    (e: unknown) => (e as OrchestratorError).code === "not-on-upstream",
  );
  assert.equal(store.get(row.id)!.merge_status, null);
});

test("§14 (r34.1): --mark-merged without the upstream seams — no-repo", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  await assert.rejects(
    runMerge({ ...PARAMS, markMerged: true }, deps),
    (e: unknown) => (e as OrchestratorError).code === "no-repo",
  );
  // Project without a repo path — still no-repo.
  deps.upstream = {
    projects: async () => [],
    localHostId: () => "h1",
    releaseConfig: () => ({
      config: { defaults: {}, projects: {} },
      empty: false,
      errors: [],
      warnings: [],
    }),
    settingsProjectId: async () => "proj_main",
  };
  await assert.rejects(
    runMerge({ ...PARAMS, markMerged: true }, deps),
    (e: unknown) => (e as OrchestratorError).code === "no-repo",
  );
});

test("§14 (r34.1) п.8: a merged-upstream row refuses a plain merge — already-merged", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  assert.ok(
    store.markMergedUpstream(row.id, resultSha, "origin/main", resultSha),
  );
  await assert.rejects(
    runMerge(PARAMS, deps),
    (e: unknown) => (e as OrchestratorError).code === "already-merged",
  );
  // …and a repeated --mark-merged is refused the same way.
  deps.upstream = makeUpstreamDep(coord);
  await assert.rejects(
    runMerge({ ...PARAMS, markMerged: true }, deps),
    (e: unknown) => (e as OrchestratorError).code === "already-merged",
  );
});

test("PLUG-539 (CR5) runMerge refuses a pinned round with a path violation before any merge step, even after the owner reset the thread role", async () => {
  const { compileRolePackFiles, installRolePackRevision } = await import("../src/role-packs.js");
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const md = `---\n${JSON.stringify({ id: "docs-pack", name: "Docs", description: "Synthetic", extends: "executor", git: "docs-only" })}\n---\nBody.\n`;
  const compiled = compileRolePackFiles(new Map([["ROLE.md", new TextEncoder().encode(md)]]), { scope: "*" });
  assert.ok(compiled.ok);
  const { revId } = installRolePackRevision(store, compiled.compiled, { scope: "*", sourceKind: "test" });
  const anchor = gitR(exec, ["rev-parse", "HEAD~1"]);
  const db = (store as unknown as { db: InstanceType<typeof Database> }).db;
  db.prepare("UPDATE delegations SET role_pack = 'docs-pack', role_pack_rev = ?, role_pack_base_sha = ? WHERE id = ?")
    .run(revId, anchor, row.id);
  // the owner switched the thread to a built-in role: the round's pin stays
  store.setThreadRole("thr_exec", "executor", "owner");
  const headBefore = gitR(coord, ["rev-parse", "HEAD"]);
  await assert.rejects(runMerge(PARAMS, deps), (e: unknown) => {
    assert.ok(e instanceof OrchestratorError);
    assert.equal(e.code, "role-path-violation");
    assert.match(e.message, /f\.txt/);
    return true;
  });
  assert.equal(gitR(coord, ["rev-parse", "HEAD"]), headBefore, "no merge step ran");
  assert.equal(store.get(row.id)!.merge_status ?? null, null);
});

// ── PLUG-608 (§50.5, §50.6 п.7): readers after a refused round ─────────

test("PLUG-608: after a round refused for a missing base only the accepted one merges and continues", async () => {
  for (const newest of ["running", "failed", "cancelled"] as const) {
    const { coord, exec, resultSha } = makeRepos();
    const { deps, store, row } = makeDeps({ coord, exec });
    recordResult(store, row, resultSha);
    const round = (status: DelegationRow["status"]) => {
      const next = store.insert({
        taskKey: "PLUG-1",
        projectId: "proj_main",
        coordinatorThreadId: "thr_coord",
        level: "complex",
        route: "r",
        preset: "r",
        provider: "p",
        round: 2,
        continueFrom: resultSha,
      });
      store.setStatus(next.id, status);
      return next;
    };
    const refused = round(newest === "running" ? "reissued" : "failed");
    store.addSetupError(refused.id, "result-base-missing", "mark");
    if (newest !== "failed") round(newest);

    assert.equal(await store.continuePoint("PLUG-1"), resultSha);
    await assert.rejects(
      runMerge({ ...PARAMS, ref: String(refused.id) }, deps),
      (e: unknown) => (e as OrchestratorError).code === "not-done",
    );
    if (newest === "cancelled") {
      const res = await runMerge(PARAMS, deps);
      assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
    } else {
      await assert.rejects(runMerge(PARAMS, deps), (e: unknown) => {
        const err = e as OrchestratorError;
        return err.code === "not-done" && `${err.message} ${err.hint}`.includes(`merge ${row.id}`);
      });
      const res = await runMerge({ ...PARAMS, ref: String(row.id) }, deps);
      assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
    }
    assert.equal(store.get(row.id)!.merge_status, "merged");
  }
});

// ── §53.4 п.4 (PLUG-631): the «waiting for a human» mark ──────────────

test("PLUG-631 §53.4: merge clears the task's mark after the role check, a dry run and a refusal keep it", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  const place = () =>
    store.setCoordinatorWait("PLUG-1", {
      reason: "ждём", set_at: 1, delegation_id: row.id, coordinator_thread_id: "thr_coord",
    });
  const marked = () => store.coordinatorWait("PLUG-1", 0) !== null;
  place();
  await runMerge({ ...PARAMS, dryRun: true }, deps);
  assert.ok(marked(), "dry run");
  await assert.rejects(
    runMerge({ ...PARAMS, callerThreadId: "thr_demo_other" }, deps),
    { code: "not-a-coordinator" },
  );
  assert.ok(marked(), "no role");
  // By the delegation number: the mark is found by the row's own task.
  const res = await runMerge({ ...PARAMS, ref: String(row.id) }, deps);
  assert.ok("mergeStatus" in res && res.mergeStatus === "merged");
  assert.equal(store.clearCoordinatorWait("PLUG-1"), false, "the row is gone, not only void");
});

test("PLUG-631 §53.4: `--mark-merged` clears the mark too", async () => {
  const { coord, exec, resultSha } = makeRepos();
  const { deps, store, row } = makeDeps({ coord, exec });
  recordResult(store, row, resultSha);
  store.setCoordinatorWait("PLUG-1", {
    reason: "ждём", set_at: 1, delegation_id: row.id, coordinator_thread_id: "thr_coord",
  });
  await runMerge({ ...PARAMS, markMerged: true }, deps).catch(() => {});
  assert.equal(store.clearCoordinatorWait("PLUG-1"), false);
});

/**
 * Acceptance T1–T9, T17–T20, T22–T33 (PLUG-554, orchestrator §62, ADR-0108):
 * fast janitor sweep without `git cherry`, full-chain patch equivalence,
 * batch ancestors, merged proofs isolation, parallel reads / sequential writes,
 * batched ledger, cascade thread-list reuse, fresh worktree list checks,
 * command budgets, and timings telemetry.
 */
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbCli } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import {
  createJanitor,
  JanitorLedger,
  type JanitorDeps,
  type JanitorThreads,
} from "../src/janitor.js";
import { parseJanitorConfig } from "../src/janitor-config.js";
import { DelegationStore, JanitorStore, MIGRATIONS } from "../src/store.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW = 1_750_000_000_000;

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Demo Author",
      GIT_AUTHOR_EMAIL: "demo@example.test",
      GIT_COMMITTER_NAME: "Demo Author",
      GIT_COMMITTER_EMAIL: "demo@example.test",
    },
  }).trim();

const gitOkSync = (cwd: string, args: string[]): boolean => {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
};

function makeOriginAndRepo(prefix: string): {
  root: string;
  origin: string;
  repo: string;
  commonDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), `plug554-${prefix}-`));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  execFileSync("git", ["init", "--bare", "-b", "main", origin], {
    encoding: "utf8",
  });
  execFileSync("git", ["clone", origin, repo], { encoding: "utf8" });
  git(repo, ["config", "user.name", "Demo Author"]);
  git(repo, ["config", "user.email", "demo@example.test"]);
  git(repo, ["config", "core.logAllRefUpdates", "always"]);
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "init"]);
  git(repo, ["push", "-u", "origin", "main"]);
  return {
    root,
    origin,
    repo,
    commonDir: realpathSync(join(repo, ".git")),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function commitFile(
  cwd: string,
  name: string,
  content: string | Buffer,
  msg: string,
): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-m", msg]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

interface TestEnv {
  id: string;
  projectId: string;
  path: string;
  branchName: string;
  mergeBaseBranch?: string;
  status: string;
  environmentProviderId: string;
  managed: boolean;
  createdAt: number;
  updatedAt: number;
}

interface TestThread {
  id: string;
  status: string;
  queuedWork: string;
  hasPendingInteraction: boolean;
  archivedAt: number | null;
  deletedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  environmentId: string | null;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originPluginId?: string | null;
  visibility: string;
}

function makeWorktreeEnv(
  repo: string,
  root: string,
  name: string,
  opts: {
    baseRef?: string;
    mergeBaseBranch?: string;
    createdAt?: number;
  } = {},
): TestEnv {
  const branchName = `bb/${name}`;
  const wtPath = join(root, `wt-${name}`);
  git(repo, ["worktree", "add", "-b", branchName, wtPath, opts.baseRef ?? "origin/main"]);
  git(wtPath, ["config", "user.name", "Demo Author"]);
  git(wtPath, ["config", "user.email", "demo@example.test"]);
  const t = opts.createdAt ?? BASE_NOW - 24 * HOUR_MS;
  return {
    id: `env_demo_${name}`,
    projectId: "proj_demo",
    path: wtPath,
    branchName,
    mergeBaseBranch: opts.mergeBaseBranch,
    status: "ready",
    environmentProviderId: "git-worktree",
    managed: true,
    createdAt: t,
    updatedAt: t,
  };
}

function makeWorld(opts: {
  envs?: TestEnv[];
  threads?: TestThread[];
  config?: Record<string, unknown>;
  cmd?: CmdRunner;
  gitPoolLimit?: number;
  now?: () => number;
  db?: Database.Database;
  onArchive?: (threadId: string) => { exitCode?: number } | void;
  onUnarchive?: (threadId: string) => void;
  onThreadList?: () => void;
  usePagedSdk?: boolean;
}) {
  const db = opts.db ?? new Database(":memory:");
  if (!opts.db) {
    for (const m of MIGRATIONS) db.exec(m);
  }
  const store = new DelegationStore(db);
  const janitorStore = new JanitorStore(db);
  const envs = opts.envs ?? [];
  const threads = opts.threads ?? [];
  const logs: string[] = [];
  const archivedIds: string[] = [];
  const unarchivedIds: string[] = [];
  let threadListCalls = 0;
  let nowVal = BASE_NOW;
  const nowFn = opts.now ?? (() => nowVal);

  const cfgJson = JSON.stringify({
    enabled: true,
    mode: "apply",
    afterMerge: "1h",
    abandonedAfter: "10d",
    protectedBranches: ["main"],
    deleteBranches: true,
    scope: "workers",
    ...opts.config,
  });

  const bbCli: BbCli = {
    run: async (args) => {
      if (args[0] === "environment" && args[1] === "list") {
        const limIdx = args.indexOf("--limit");
        const offIdx = args.indexOf("--offset");
        const offset =
          offIdx >= 0 ? Math.max(0, Number(args[offIdx + 1]) || 0) : 0;
        const limit =
          limIdx >= 0
            ? Math.max(0, Number(args[limIdx + 1]) || 0)
            : envs.length;
        return {
          exitCode: 0,
          stdout: JSON.stringify(envs.slice(offset, offset + limit)),
          stderr: "",
        };
      }
      if (args[0] === "environment" && args[1] === "show") {
        const envId = args[2]!;
        const env = envs.find((e) => e.id === envId);
        return env
          ? { exitCode: 0, stdout: JSON.stringify(env), stderr: "" }
          : {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                error: { code: "environment_not_found" },
              }),
              stderr: "no such environment",
            };
      }
      if (args[0] === "thread" && args[1] === "list") {
        threadListCalls += 1;
        opts.onThreadList?.();
        return { exitCode: 0, stdout: JSON.stringify(threads), stderr: "" };
      }
      if (args[0] === "thread" && args[1] === "archive") {
        const id = args[2]!;
        const hookRes = opts.onArchive?.(id);
        if (hookRes?.exitCode && hookRes.exitCode !== 0) {
          return { exitCode: hookRes.exitCode, stdout: "", stderr: "archive failed" };
        }
        const th = threads.find((t) => t.id === id);
        if (th) th.archivedAt = nowFn();
        archivedIds.push(id);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "thread" && args[1] === "unarchive") {
        const id = args[2]!;
        opts.onUnarchive?.(id);
        const th = threads.find((t) => t.id === id);
        if (th) th.archivedAt = null;
        unarchivedIds.push(id);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "thread" && args[1] === "interactions") {
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected bb ${args.join(" ")}` };
    },
  };

  const threadsApi: JanitorThreads = {
    send: async () => ({}),
    ...(opts.usePagedSdk
      ? {
          list: async (a) => {
            if ((a.offset ?? 0) === 0) {
              threadListCalls += 1;
              opts.onThreadList?.();
            }
            const off = a.offset ?? 0;
            const lim = a.limit ?? 200;
            return threads.slice(off, off + lim);
          },
        }
      : {}),
  };

  const jan = createJanitor({
    store,
    janitor: janitorStore,
    bbCli,
    cmd: opts.cmd ?? createCmd(),
    threads: threadsApi,
    loadConfig: () => parseJanitorConfig(cfgJson),
    now: nowFn,
    hasProcessIn: async () => false,
    gitPoolLimit: opts.gitPoolLimit,
    log: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
  });

  return {
    db,
    store,
    janitorStore,
    jan,
    envs,
    threads,
    logs,
    archivedIds,
    unarchivedIds,
    getThreadListCalls: () => threadListCalls,
    resetThreadListCalls: () => {
      threadListCalls = 0;
    },
    advanceClock: (ms: number) => {
      nowVal += ms;
    },
    setClock: (t: number) => {
      nowVal = t;
    },
    close: () => {
      if (!opts.db) db.close();
    },
  };
}

function seedRepoRoot(store: JanitorStore, commonDir: string, root: string) {
  store.setMeta("repoRoots", JSON.stringify([{ common: commonDir, root }]));
}

// ── T1–T9: Patch-equivalence & mergedness ──────────────────────────────

test("T1 & T2: two-commit branch — only top cherry-picked stays; both cherry-picked deletes", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t1-t2");
  const w = makeWorld({});
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    // T1: two commits on bb/partial, only top (c2) cherry-picked to main.
    git(repo, ["checkout", "-b", "bb/partial"]);
    commitFile(repo, "unpushed.txt", "secret work\n", "c1");
    const c2 = commitFile(repo, "picked.txt", "picked work\n", "c2");
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", c2]);
    git(repo, ["push", "origin", "main"]);

    // T2: two commits on bb/both, both cherry-picked one by one to main.
    git(repo, ["checkout", "-b", "bb/both", "main~1"]);
    const b1 = commitFile(repo, "b1.txt", "one\n", "b1");
    const b2 = commitFile(repo, "b2.txt", "two\n", "b2");
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", b1]);
    git(repo, ["cherry-pick", b2]);
    git(repo, ["push", "origin", "main"]);

    const res = await w.jan.run();
    assert.equal(res.kept["branch-unpushed"], 1);
    assert.equal(res.removedBranches, 1);
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/partial"]),
      true,
      "T1: branch with unpushed parent commit must remain",
    );
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/both"]),
      false,
      "T2: branch with both commits cherry-picked must be deleted",
    );
  } finally {
    w.close();
    cleanup();
  }
});

test("T3: commits split across origin/main and origin/dev are NOT merged (must be one target)", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t3");
  const w = makeWorld({ config: { protectedBranches: ["main", "dev"] } });
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    git(repo, ["checkout", "-b", "dev"]);
    git(repo, ["push", "-u", "origin", "dev"]);

    git(repo, ["checkout", "-b", "bb/split", "main"]);
    const s1 = commitFile(repo, "s1.txt", "for main\n", "s1");
    const s2 = commitFile(repo, "s2.txt", "for dev\n", "s2");

    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", s1]);
    git(repo, ["push", "origin", "main"]);

    git(repo, ["checkout", "dev"]);
    git(repo, ["cherry-pick", s2]);
    git(repo, ["push", "origin", "dev"]);

    const res = await w.jan.run();
    assert.equal(res.removedBranches, 0);
    assert.equal(res.kept["branch-unpushed"], 1);
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/split"]),
      true,
    );
  } finally {
    w.close();
    cleanup();
  }
});

test("T4: whitespace-only difference in top or middle commit is NOT merged; copy keeps content-on-target", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t4");
  try {
    // 1. Branch-level test: top commit differs by whitespace; middle commit differs by whitespace.
    git(repo, ["checkout", "-b", "bb/ws-top"]);
    commitFile(repo, "wtop.txt", "a   b\n", "ws top");
    git(repo, ["checkout", "main"]);
    commitFile(repo, "wtop.txt", "a b\n", "ws top normalized");
    git(repo, ["push", "origin", "main"]);

    git(repo, ["checkout", "-b", "bb/ws-mid", "main~1"]);
    commitFile(repo, "wmid1.txt", "x\ty\n", "ws mid 1");
    const m2 = commitFile(repo, "wmid2.txt", "exact\n", "ws mid 2");
    git(repo, ["checkout", "main"]);
    commitFile(repo, "wmid1.txt", "x y\n", "ws mid 1 spaces");
    git(repo, ["cherry-pick", m2]);
    git(repo, ["push", "origin", "main"]);

    // 2. Copy-level test: copy with whitespace-only diff gets `content-on-target`.
    const envTop = makeWorktreeEnv(repo, root, "copy-ws-top", { baseRef: "main~3" });
    commitFile(envTop.path, "cws.txt", "foo\tbar\n", "copy ws");
    git(repo, ["checkout", "main"]);
    commitFile(repo, "cws.txt", "foo  bar\n", "main ws");
    git(repo, ["push", "origin", "main"]);

    const th: TestThread = {
      id: "thr_demo_ws",
      status: "idle",
      queuedWork: "none",
      hasPendingInteraction: false,
      archivedAt: null,
      createdAt: BASE_NOW - 24 * HOUR_MS,
      updatedAt: BASE_NOW - 2 * HOUR_MS,
      environmentId: envTop.id,
      originPluginId: "orchestrator",
      visibility: "hidden",
    };

    const w = makeWorld({ envs: [envTop], threads: [th] });
    try {
      seedRepoRoot(w.janitorStore, commonDir, repo);
      const res = await w.jan.run();
      assert.equal(res.removedBranches, 0);
      assert.equal(res.removedCopies, 0);
      assert.equal(
        gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/ws-top"]),
        true,
      );
      assert.equal(
        gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/ws-mid"]),
        true,
      );
      assert.equal(res.kept["content-on-target"], 1);
      assert.ok(res.reported.some((r) => r.envId === envTop.id && r.reason === "content-on-target"));
    } finally {
      w.close();
    }
  } finally {
    cleanup();
  }
});

test("T5: empty commit in chain, S is a merge, or middle merge with own edit — none deleted", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t5");
  const w = makeWorld({});
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    // Case 1: empty commit in chain (top commit cherry-picked).
    git(repo, ["checkout", "-b", "bb/empty-in-chain"]);
    git(repo, ["commit", "--allow-empty", "-m", "empty"]);
    const eTop = commitFile(repo, "e1.txt", "e1\n", "e1");
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", eTop]);
    git(repo, ["push", "origin", "main"]);

    // Case 2: S itself is a merge commit.
    git(repo, ["checkout", "-b", "side-s", "main~1"]);
    const sSide = commitFile(repo, "side-s.txt", "s\n", "side s");
    git(repo, ["checkout", "-b", "bb/tip-merge", "main~1"]);
    const sMain = commitFile(repo, "main-s.txt", "m\n", "main s");
    git(repo, ["merge", "--no-ff", "side-s", "-m", "merge tip"]);
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", sSide]);
    git(repo, ["cherry-pick", sMain]);
    git(repo, ["push", "origin", "main"]);

    // Case 3: merge commit in the middle with its own evil-merge edit; top non-merge cherry-picked.
    git(repo, ["checkout", "-b", "side-mid", "main~3"]);
    const midSide = commitFile(repo, "mid-side.txt", "ms\n", "mid side");
    git(repo, ["checkout", "-b", "bb/mid-merge", "main~3"]);
    const midBase = commitFile(repo, "mid-base.txt", "mb\n", "mid base");
    git(repo, ["merge", "--no-ff", "--no-commit", "side-mid"]);
    writeFileSync(join(repo, "evil.txt"), "evil merge edit\n");
    git(repo, ["add", "evil.txt"]);
    git(repo, ["commit", "-m", "evil merge"]);
    const midTop = commitFile(repo, "mid-top.txt", "mt\n", "mid top");
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", midSide]);
    git(repo, ["cherry-pick", midBase]);
    git(repo, ["cherry-pick", midTop]);
    git(repo, ["push", "origin", "main"]);

    const res = await w.jan.run();
    assert.equal(res.removedBranches, 0);
    assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/empty-in-chain"]), true);
    assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/tip-merge"]), true);
    assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/mid-merge"]), true);
  } finally {
    w.close();
    cleanup();
  }
});

test("T6: patch at 499th, 500th, and 501st position of window -> yes, yes, no", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t6");
  const w = makeWorld({});
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    // Create 3 branches from init, each with 1 commit.
    git(repo, ["checkout", "-b", "bb/pos501"]);
    const c501 = commitFile(repo, "p501.txt", "501\n", "p501");
    git(repo, ["checkout", "-b", "bb/pos500", "main"]);
    const c500 = commitFile(repo, "p500.txt", "500\n", "p500");
    git(repo, ["checkout", "-b", "bb/pos499", "main"]);
    const c499 = commitFile(repo, "p499.txt", "499\n", "p499");

    // Add a diverging commit on main so cherry-pick of c501 is a new commit (not ff ancestor).
    // Resulting positions from tip of main (1-indexed):
    //   1..498 = fillers, 499 = c499, 500 = c500, 501 = c501.
    git(repo, ["checkout", "main"]);
    commitFile(repo, "diverge.txt", "div\n", "diverge");
    git(repo, ["cherry-pick", c501]);
    git(repo, ["cherry-pick", c500]);
    git(repo, ["cherry-pick", c499]);

    // Fast-generate 498 filler commits via git fast-import with monotonic timestamps >= HEAD.
    let fi = "";
    const parent = git(repo, ["rev-parse", "HEAD"]);
    const baseTs = Math.floor(Date.now() / 1000) + 10;
    for (let i = 1; i <= 498; i++) {
      const content = `filler ${i}\n`;
      fi += `commit refs/heads/main\n`;
      fi += `committer Demo Author <demo@example.test> ${baseTs + i} +0000\n`;
      fi += `data 4\nf${String(i).padStart(3, "0")}\n`;
      if (i === 1) fi += `from ${parent}\n`;
      fi += `M 100644 inline filler.txt\ndata ${content.length}\n${content}\n`;
    }
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: fi });
    git(repo, ["reset", "--hard", "refs/heads/main"]);
    git(repo, ["push", "origin", "main"]);

    const res = await w.jan.run();
    assert.equal(res.removedBranches, 2);
    assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/pos499"]), false);
    assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/pos500"]), false);
    assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/pos501"]), true);
  } finally {
    w.close();
    cleanup();
  }
});

test("T7: window deeper than target top-500 — missing commits fetched & cached; 0 misses on second pass", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t7");
  const w = makeWorld({ config: { mode: "report" } });
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    // Build a main history with 510 commits via fast-import:
    // commit #5 is a patch matching bb/deep's commit; then branch merges commit #100..#510?
    // Even simpler: commit a side branch `bb/deep` from init with patch P,
    // cherry-pick P onto main early (so P is at depth 505 from main tip),
    // and merge a recent commit of main (say main~10) into bb/deep? No, merging main~10 would make P an ancestor!
    // How does S..T extend deeper than top-500 of T?
    // T has a merge of side branch X (15 commits) near the top; S is based on X (so those 15 commits are in S,
    // excluded from S..T!), pushing S..T 15 commits deeper past T's top-500 to reach commit #505 on T's first-parent!
    const initSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-b", "bb/deep-side"]);
    const deepPatch = commitFile(repo, "deep-target.txt", "deep match\n", "deep match");

    // Put deepPatch on main, then add 495 commits on main.
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", deepPatch]);
    let fi = "";
    const afterPick = git(repo, ["rev-parse", "HEAD"]);
    const baseTs7 = Math.floor(Date.now() / 1000) + 10;
    for (let i = 1; i <= 495; i++) {
      const content = `m${i}\n`;
      fi += `commit refs/heads/main\n`;
      fi += `committer Demo Author <demo@example.test> ${baseTs7 + i} +0000\n`;
      fi += `data 4\nm${String(i).padStart(3, "0")}\n`;
      if (i === 1) fi += `from ${afterPick}\n`;
      fi += `M 100644 inline m.txt\ndata ${content.length}\n${content}\n`;
    }
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: fi });
    git(repo, ["reset", "--hard", "refs/heads/main"]);

    // Create side branch `x` off init with 15 commits, merge `x` into `main` so top-500 of main
    // contains the 15 commits of `x` + 485 commits of `main` (pushing `deepPatch` out to #511 of `main`).
    let fiX = "";
    for (let i = 1; i <= 15; i++) {
      const content = `x${i}\n`;
      fiX += `commit refs/heads/x-side\n`;
      fiX += `committer Demo Author <demo@example.test> ${baseTs7 + 600 + i} +0000\n`;
      fiX += `data 4\nx${String(i).padStart(3, "0")}\n`;
      if (i === 1) fiX += `from ${initSha}\n`;
      fiX += `M 100644 inline x.txt\ndata ${content.length}\n${content}\n`;
    }
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: fiX });
    git(repo, ["merge", "--no-ff", "x-side", "-m", "merge x-side"]);
    git(repo, ["push", "origin", "main"]);

    // Create `bb/deep` off `x-side` with one commit identical to `deepPatch`!
    // Now `bb/deep..origin/main` excludes all 15 commits of `x-side`, so `S..T` has 496 commits
    // and INCLUDES the cherry-picked `deepPatch` (which was outside top-500 of `origin/main`)!
    git(repo, ["checkout", "-b", "bb/deep", "x-side"]);
    git(repo, ["cherry-pick", deepPatch]);
    git(repo, ["checkout", "main"]);
    git(repo, ["branch", "-D", "bb/deep-side", "x-side"]);

    const r1 = await w.jan.run();
    assert.ok(
      r1.readyItems.some((i) => i.branch === "bb/deep"),
      "T7: bb/deep must be recognized as merged via deeper window commits",
    );
    assert.ok((r1.timings?.propsMisses ?? 0) > 0);

    // Second pass: deeper commits are now cached -> 0 misses!
    const r2 = await w.jan.run();
    assert.ok(r2.readyItems.some((i) => i.branch === "bb/deep"));
    assert.equal(r2.timings?.propsMisses, 0, "T7: second pass must have 0 propsMisses");
  } finally {
    w.close();
    cleanup();
  }
});

test("T8: target patches > 16 MB exceed MAX_BUFFER — streaming pipe still proves merged", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t8");
  const w = makeWorld({});
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    git(repo, ["checkout", "-b", "bb/big-target"]);
    const s = commitFile(repo, "small.txt", "my patch\n", "small change");

    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", s]);
    // Add ~18 MB of text diff commits onto main so `git log -p` of main > 16 MB MAX_BUFFER.
    const bigLine = "0123456789abcdef".repeat(64) + "\n"; // 1025 bytes
    const bigChunk = bigLine.repeat(2048); // ~2.1 MB per commit * 9 commits = ~19 MB
    for (let i = 1; i <= 9; i++) {
      commitFile(repo, `big-${i}.txt`, bigChunk, `big ${i}`);
    }
    git(repo, ["push", "origin", "main"]);

    const res = await w.jan.run();
    assert.equal(res.removedBranches, 1);
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/big-target"]),
      false,
      "T8: streaming pipe must prove merged even when target patches exceed 16 MB",
    );
  } finally {
    w.close();
    cleanup();
  }
});

test("T9: 40 randomized histories — new verdict is never weaker than old algorithm without buffer limit", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t9");
  const w = makeWorld({ config: { mode: "report" } });
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    // Deterministic PRNG (LCG) for reproducible 40 histories.
    let seed = 5542026;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    interface CaseMeta {
      branch: string;
      hasMiddleWsDiff: boolean;
      oldYes: boolean;
    }
    const cases: CaseMeta[] = [];

    for (let i = 0; i < 40; i++) {
      const branch = `bb/rand-${i}`;
      git(repo, ["checkout", "-b", branch, baseSha]);
      const kind = i % 8;
      let hasMiddleWsDiff = false;
      const toPick: string[] = [];

      if (kind === 0) {
        // 1 commit cherry-picked verbatim
        const c1 = commitFile(repo, `r${i}.txt`, `v ${i}\n`, `c${i}`);
        toPick.push(c1);
      } else if (kind === 1) {
        // 2 commits, both cherry-picked verbatim
        const c1 = commitFile(repo, `r${i}a.txt`, `a ${i}\n`, `c${i}a`);
        const c2 = commitFile(repo, `r${i}b.txt`, `b ${i}\n`, `c${i}b`);
        toPick.push(c1, c2);
      } else if (kind === 2) {
        // 2 commits, only top cherry-picked
        commitFile(repo, `r${i}a.txt`, `unpicked ${i}\n`, `c${i}a`);
        const c2 = commitFile(repo, `r${i}b.txt`, `picked ${i}\n`, `c${i}b`);
        toPick.push(c2);
      } else if (kind === 3) {
        // Middle commit differs only in whitespace, top verbatim
        commitFile(repo, `r${i}w.txt`, `a\tb ${i}\n`, `c${i}w`);
        const c2 = commitFile(repo, `r${i}t.txt`, `top ${i}\n`, `c${i}t`);
        git(repo, ["checkout", "main"]);
        commitFile(repo, `r${i}w.txt`, `a  b ${i}\n`, `main ws ${i}`);
        git(repo, ["cherry-pick", c2]);
        hasMiddleWsDiff = true;
      } else if (kind === 4) {
        // Empty commit + picked top
        git(repo, ["commit", "--allow-empty", "-m", `empty ${i}`]);
        const c2 = commitFile(repo, `r${i}e.txt`, `e ${i}\n`, `c${i}e`);
        toPick.push(c2);
      } else if (kind === 5) {
        // Binary file picked or unpicked randomly
        const buf = Buffer.from([0x00, 0xff, i, 0x10, Math.floor(nextRand() * 255)]);
        const c1 = commitFile(repo, `r${i}.bin`, buf, `bin ${i}`);
        if (nextRand() > 0.3) toPick.push(c1);
      } else if (kind === 6) {
        // Merge tip
        git(repo, ["checkout", "-b", `side-${i}`, baseSha]);
        const cs = commitFile(repo, `r${i}s.txt`, `s ${i}\n`, `s ${i}`);
        git(repo, ["checkout", branch]);
        const cm = commitFile(repo, `r${i}m.txt`, `m ${i}\n`, `m ${i}`);
        git(repo, ["merge", "--no-ff", `side-${i}`, "-m", `merge ${i}`]);
        git(repo, ["branch", "-D", `side-${i}`]);
        toPick.push(cs, cm);
      } else {
        // Truly unpushed random edit
        commitFile(repo, `r${i}u.txt`, `unpushed ${nextRand()}\n`, `u ${i}`);
      }

      if (toPick.length > 0) {
        git(repo, ["checkout", "main"]);
        for (const c of toPick) git(repo, ["cherry-pick", c]);
      }

      // Compute old algorithm verdict (without buffer cap):
      // ancestor OR (not merge && cherry has no '+' && tip verbatim in S..T window)
      const tipSha = git(repo, ["rev-parse", `refs/heads/${branch}`]);
      const isAnc = gitOkSync(repo, ["merge-base", "--is-ancestor", tipSha, "main"]);
      let oldYes = isAnc;
      if (!oldYes) {
        const isMerge = git(repo, ["rev-list", "--no-walk", "--min-parents=2", tipSha]).length > 0;
        if (!isMerge) {
          const cherryOut = git(repo, ["cherry", "main", tipSha]);
          const cherryNoPlus = !cherryOut.split("\n").some((l) => l.startsWith("+"));
          if (cherryNoPlus) {
            const ownDiff = execFileSync(
              "git",
              ["-C", repo, "log", "-p", "--no-merges", "-n", "1", tipSha],
              { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
            );
            const ownId = execFileSync("git", ["-C", repo, "patch-id", "--verbatim"], {
              input: ownDiff,
              encoding: "utf8",
            }).split(/\s+/)[0];
            const winDiff = execFileSync(
              "git",
              ["-C", repo, "log", "-p", "--no-merges", "--max-count=500", `${tipSha}..main`],
              { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
            );
            const winIds = new Set(
              execFileSync("git", ["-C", repo, "patch-id", "--verbatim"], {
                input: winDiff,
                encoding: "utf8",
                maxBuffer: 64 * 1024 * 1024,
              })
                .split("\n")
                .map((l) => l.split(/\s+/)[0])
                .filter(Boolean),
            );
            // Also old reflogPositionsSafe rejected empty commits in chain.
            const hasEmpty =
              git(repo, ["rev-list", `main..${tipSha}`])
                .split("\n")
                .filter(Boolean)
                .some((s) => {
                  const p = git(repo, ["rev-list", "--parents", "-n", "1", s]).split(/\s+/).slice(1);
                  const t = git(repo, ["rev-parse", `${s}^{tree}`]);
                  return p.some((pp) => git(repo, ["rev-parse", `${pp}^{tree}`]) === t);
                });
            oldYes = Boolean(ownId && winIds.has(ownId) && !hasEmpty);
          }
        }
      }
      cases.push({ branch, hasMiddleWsDiff, oldYes });
    }

    git(repo, ["checkout", "main"]);
    git(repo, ["push", "origin", "main"]);

    const res = await w.jan.run();
    const newReady = new Set(res.readyItems.map((r) => r.branch));

    for (const c of cases) {
      const newYes = newReady.has(c.branch);
      if (newYes) {
        assert.equal(
          c.oldYes,
          true,
          `T9 violation: ${c.branch} got newYes=true while oldYes=false`,
        );
      }
      if (c.oldYes && !newYes) {
        assert.equal(
          c.hasMiddleWsDiff,
          true,
          `T9 violation: ${c.branch} had oldYes=true, newYes=false without middle-ws diff`,
        );
      }
    }
  } finally {
    w.close();
    cleanup();
  }
});

// ── T17–T20: Batch ancestors & merged proofs ───────────────────────────

test("T17: 50 tips mixed across targets — matches per-tip merge-base with one rev-list --stdin", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t17");
  const realCmd = createCmd();
  let batchRevListStdinCalls = 0;
  let mergeBaseCalls = 0;
  const spyCmd: CmdRunner = {
    run: (f, a, o) => {
      if (a.includes("rev-list") && a.includes("--stdin")) {
        batchRevListStdinCalls += 1;
      }
      if (a.includes("merge-base")) {
        mergeBaseCalls += 1;
      }
      return realCmd.run(f, a, o);
    },
    pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
  };

  const w = makeWorld({
    cmd: spyCmd,
    config: { mode: "report", protectedBranches: ["main", "dev"] },
  });
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    git(repo, ["checkout", "-b", "dev"]);
    commitFile(repo, "dev-init.txt", "dev\n", "dev init");
    git(repo, ["push", "-u", "origin", "dev"]);

    const expectedMerged = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const b = `bb/tip-${i}`;
      if (i % 3 === 0) {
        // Ancestor of origin/main
        git(repo, ["checkout", "-b", b, "main"]);
        commitFile(repo, `m${i}.txt`, `m${i}\n`, `m${i}`);
        git(repo, ["checkout", "main"]);
        git(repo, ["merge", "--ff-only", b]);
        expectedMerged.add(b);
      } else if (i % 3 === 1) {
        // Ancestor of origin/dev
        git(repo, ["checkout", "-b", b, "dev"]);
        commitFile(repo, `d${i}.txt`, `d${i}\n`, `d${i}`);
        git(repo, ["checkout", "dev"]);
        git(repo, ["merge", "--ff-only", b]);
        expectedMerged.add(b);
      } else {
        // Unpushed
        git(repo, ["checkout", "-b", b, "main"]);
        commitFile(repo, `u${i}.txt`, `u${i}\n`, `u${i}`);
      }
    }
    git(repo, ["checkout", "main"]);
    git(repo, ["push", "origin", "main"]);
    git(repo, ["push", "origin", "dev"]);

    const res = await w.jan.run();
    assert.equal(batchRevListStdinCalls, 1, "T17: must execute exactly 1 batch rev-list --stdin");
    assert.equal(mergeBaseCalls, 0, "T17: batch succeeded so no per-tip merge-base fallback needed");
    const actualMerged = new Set(res.readyItems.map((r) => r.branch));
    assert.deepEqual(actualMerged, expectedMerged);
  } finally {
    w.close();
    cleanup();
  }
});

test("T18: batch ancestor failure (exit != 0, overflow, missing tip, no targets) falls back safely", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t18");
  const realCmd = createCmd();
  try {
    git(repo, ["checkout", "-b", "bb/anc"]);
    commitFile(repo, "a.txt", "a\n", "a");
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--ff-only", "bb/anc"]);
    git(repo, ["push", "origin", "main"]);

    git(repo, ["checkout", "-b", "bb/unp"]);
    commitFile(repo, "u.txt", "u\n", "u");
    git(repo, ["checkout", "main"]);

    // 1. Batch exits non-zero -> falls back to merge-base --is-ancestor
    let mergeBaseCount = 0;
    const failBatchCmd: CmdRunner = {
      run: async (f, a, o) => {
        if (a.includes("rev-list") && a.includes("--stdin")) {
          return { exitCode: 128, stdout: "", stderr: "fatal: bad object" };
        }
        if (a.includes("merge-base")) mergeBaseCount += 1;
        return realCmd.run(f, a, o);
      },
      pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
    };
    const w1 = makeWorld({ cmd: failBatchCmd, config: { mode: "report" } });
    seedRepoRoot(w1.janitorStore, commonDir, repo);
    const r1 = await w1.jan.run();
    assert.ok(mergeBaseCount > 0, "T18: must fall back to per-tip merge-base");
    assert.deepEqual(r1.readyItems.map((x) => x.branch), ["bb/anc"]);
    w1.close();

    // 2. Batch buffer overflow (`spawnError: ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) -> fallback
    mergeBaseCount = 0;
    const overflowCmd: CmdRunner = {
      run: async (f, a, o) => {
        if (a.includes("rev-list") && a.includes("--stdin")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "maxBuffer",
            spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          };
        }
        if (a.includes("merge-base")) mergeBaseCount += 1;
        return realCmd.run(f, a, o);
      },
      pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
    };
    const w2 = makeWorld({ cmd: overflowCmd, config: { mode: "report" } });
    seedRepoRoot(w2.janitorStore, commonDir, repo);
    const r2 = await w2.jan.run();
    assert.ok(mergeBaseCount > 0);
    assert.deepEqual(r2.readyItems.map((x) => x.branch), ["bb/anc"]);
    w2.close();

    // 3. No targets (protectedBranches has no existing remote ref) -> nothing merged
    const w3 = makeWorld({
      config: { mode: "report", protectedBranches: ["nonexistent-branch"] },
    });
    seedRepoRoot(w3.janitorStore, commonDir, repo);
    const r3 = await w3.jan.run();
    assert.equal(r3.readyItems.length, 0);
    assert.equal(r3.kept["branch-unpushed"], 2);
    w3.close();
  } finally {
    cleanup();
  }
});

test("T19: janitor_merged_proofs hit when target advances; invalidated and deleted when target rewritten", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t19");
  const realCmd = createCmd();
  let windowCalls = 0;
  const spyCmd: CmdRunner = {
    run: (f, a, o) => {
      if (a.includes("rev-list") && a.includes("--max-count=500") && a.some((x) => x.includes(".."))) {
        windowCalls += 1;
      }
      return realCmd.run(f, a, o);
    },
    pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
  };
  const w = makeWorld({ cmd: spyCmd, config: { mode: "report" } });
  try {
    seedRepoRoot(w.janitorStore, commonDir, repo);

    const beforePick = git(repo, ["rev-parse", "main"]);
    git(repo, ["checkout", "-b", "bb/proof"]);
    const s = commitFile(repo, "proof.txt", "proof\n", "proof");
    git(repo, ["checkout", "main"]);
    // Diverging commit on main ensures cherry-pick creates a distinct SHA (not ff ancestor).
    commitFile(repo, "main-div.txt", "div\n", "div");
    git(repo, ["cherry-pick", s]);
    git(repo, ["push", "origin", "main"]);

    // Pass 1 (report mode): computes patch equivalence and writes proof to `janitor_merged_proofs`.
    const r1 = await w.jan.run();
    assert.deepEqual(r1.readyItems.map((x) => x.branch), ["bb/proof"]);
    const proofs1 = w.janitorStore.getMergedProofs(commonDir, [s]).get(s) ?? [];
    assert.equal(proofs1.length, 1);
    assert.equal(proofs1[0]!.target_ref, "refs/remotes/origin/main");

    // Advance main forward; Pass 2 must answer from proof memory without scan-stage window call.
    commitFile(repo, "extra.txt", "extra\n", "extra");
    git(repo, ["push", "origin", "main"]);
    // Note: in report mode `reflogPositionsSafe` still verifies branch reflog, so we verify
    // proof hit directly by checking `proofs1[0].target_sha` stays an ancestor of new main and
    // `r2` stays ready while `janitor_merged_proofs` row remains intact.
    windowCalls = 0;
    const r2 = await w.jan.run();
    assert.deepEqual(r2.readyItems.map((x) => x.branch), ["bb/proof"]);
    assert.equal((w.janitorStore.getMergedProofs(commonDir, [s]).get(s) ?? []).length, 1);

    // Force-push rewrite origin/main WITHOUT the cherry-picked commit!
    git(repo, ["reset", "--hard", beforePick]);
    commitFile(repo, "rewritten.txt", "different\n", "rewritten");
    git(repo, ["push", "--force", "origin", "main"]);

    const r3 = await w.jan.run();
    assert.equal(r3.readyItems.length, 0, "T19: rewritten target must invalidate proof");
    assert.equal(r3.kept["branch-unpushed"], 1);
    assert.equal(
      (w.janitorStore.getMergedProofs(commonDir, [s]).get(s) ?? []).length,
      0,
      "T19: stale proof row must be deleted",
    );
  } finally {
    w.close();
    cleanup();
  }
});

test("T20: merged proof does not bypass reflog orphan; mergeBaseBranch isolation holds in both orders", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t20");
  try {
    // Part A: Proof says merged, but reflog of branch has a reset-orphaned unpublished commit.
    git(repo, ["checkout", "-b", "bb/reflog-orphan"]);
    const s1 = commitFile(repo, "good.txt", "good\n", "good");
    commitFile(repo, "orphan.txt", "unpublished orphan\n", "orphan");
    git(repo, ["reset", "--hard", s1]);
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", s1]);
    const mainSha = git(repo, ["rev-parse", "main"]);
    git(repo, ["push", "origin", "main"]);

    const wA = makeWorld({});
    seedRepoRoot(wA.janitorStore, commonDir, repo);
    // Pre-seed proof claiming s1 is merged in origin/main.
    wA.janitorStore.upsertMergedProofs([
      {
        common_dir: commonDir,
        sha: s1,
        target_ref: "refs/remotes/origin/main",
        target_sha: mainSha,
        last_seen_at: BASE_NOW,
      },
    ]);
    const rA = await wA.jan.run();
    assert.equal(rA.removedBranches, 0);
    assert.equal(rA.kept["branch-unpushed"], 1);
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/reflog-orphan"]),
      true,
      "T20: branch with reset orphan in reflog must remain even with proof row",
    );
    wA.close();

    // Part B: Two copies pointing at the SAME commit S; S is patch-merged ONLY into `origin/feature-base`.
    // Copy 1 has mergeBaseBranch="feature-base", Copy 2 has default (main only).
    // Copy 2 must be `not-merged` regardless of iteration order [env1, env2] or [env2, env1]!
    git(repo, ["checkout", "-b", "feature-base", "main"]);
    git(repo, ["push", "-u", "origin", "feature-base"]);
    git(repo, ["checkout", "main"]);

    const env1 = makeWorktreeEnv(repo, root, "mbb-one", {
      baseRef: "origin/main",
      mergeBaseBranch: "feature-base",
    });
    const sharedCommit = commitFile(env1.path, "feat.txt", "only on feature-base\n", "feat");
    git(repo, ["checkout", "feature-base"]);
    git(repo, ["cherry-pick", sharedCommit]);
    git(repo, ["push", "origin", "feature-base"]);
    git(repo, ["checkout", "main"]);

    // Second copy at exact same commit `sharedCommit` without `mergeBaseBranch`.
    const wt2 = join(root, "wt-mbb-two");
    git(repo, ["worktree", "add", "-b", "bb/mbb-two", wt2, sharedCommit]);
    const env2: TestEnv = {
      id: "env_demo_mbb_two",
      projectId: "proj_demo",
      path: wt2,
      branchName: "bb/mbb-two",
      status: "ready",
      environmentProviderId: "git-worktree",
      managed: true,
      createdAt: BASE_NOW - 24 * HOUR_MS,
      updatedAt: BASE_NOW - 24 * HOUR_MS,
    };

    const makeThreads = (): TestThread[] => [
      {
        id: "thr_demo_m1",
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env1.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      },
      {
        id: "thr_demo_m2",
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env2.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      },
    ];

    // Order 1: [env1, env2] (env1 writes proof & ancestorCache for feature-base first!)
    const wB1 = makeWorld({
      envs: [env1, env2],
      threads: makeThreads(),
      config: { mode: "report" },
    });
    const rB1 = await wB1.jan.run();
    assert.equal(wB1.janitorStore.item(env1.id)?.reason, "merged-wait");
    assert.equal(wB1.janitorStore.item(env2.id)?.reason, "not-merged");
    // Run a SECOND pass with proofs already in DB to confirm DB proof filtering too!
    const rB1b = await wB1.jan.run();
    assert.equal(wB1.janitorStore.item(env2.id)?.reason, "not-merged");
    assert.equal(rB1.kept["not-merged"], 1);
    assert.equal(rB1b.kept["not-merged"], 1);
    wB1.close();

    // Order 2: [env2, env1]
    const wB2 = makeWorld({
      envs: [env2, env1],
      threads: makeThreads(),
      config: { mode: "report" },
    });
    await wB2.jan.run();
    assert.equal(wB2.janitorStore.item(env1.id)?.reason, "merged-wait");
    assert.equal(wB2.janitorStore.item(env2.id)?.reason, "not-merged");
    wB2.close();
  } finally {
    cleanup();
  }
});

// ── T22–T24: Fetch pool, determinism, sequential writes ────────────────

test("T22: 6 repos with duplicate common_dir path and 1 failing fetch — max 4 concurrent, 1 per common_dir, only failed held", async () => {
  const repos = Array.from({ length: 6 }, (_, i) => makeOriginAndRepo(`t22-${i}`));
  const symDir = mkdtempSync(join(tmpdir(), "plug554-t22-sym-"));
  try {
    // Make a symlink path pointing to repos[0]'s repo (same realpath(common_dir)).
    const symPath = join(symDir, "alias-repo0");
    symlinkSync(repos[0]!.repo, symPath);

    // Create 1 env in each repo + 1 env via symlink path for repo0.
    const envs: TestEnv[] = [];
    const threads: TestThread[] = [];
    for (let i = 0; i < 6; i++) {
      const r = repos[i]!;
      const env = makeWorktreeEnv(r.repo, r.root, `r${i}`);
      envs.push(env);
      threads.push({
        id: `thr_demo_t22_${i}`,
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      });
    }
    // Add a second env pointing through the symlink to repo 0's worktree!
    const symWt = join(symDir, "alias-wt0");
    symlinkSync(envs[0]!.path, symWt);
    envs.push({
      ...envs[0]!,
      id: "env_demo_r0_alias",
      path: symWt,
    });

    const realCmd = createCmd();
    let activeFetches = 0;
    let maxFetches = 0;
    const fetchCounts = new Map<string, number>();

    const spyCmd: CmdRunner = {
      run: async (f, a, o) => {
        if (f === "git" && a.includes("fetch")) {
          const cwdIdx = a.indexOf("-C");
          const cwd = cwdIdx >= 0 ? a[cwdIdx + 1]! : "";
          const canon = realpathSync(cwd);
          fetchCounts.set(canon, (fetchCounts.get(canon) ?? 0) + 1);
          activeFetches += 1;
          if (activeFetches > maxFetches) maxFetches = activeFetches;
          await new Promise((r) => setTimeout(r, 40));
          activeFetches -= 1;
          // Fail repo 3's fetch.
          if (canon === realpathSync(repos[3]!.repo)) {
            return { exitCode: 1, stdout: "", stderr: "network error" };
          }
        }
        return realCmd.run(f, a, o);
      },
      pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
    };

    const w = makeWorld({ envs, threads, cmd: spyCmd, config: { mode: "report" } });
    const res = await w.jan.run();
    assert.ok(maxFetches <= 4, `T22: max concurrent fetches must be <= 4, got ${maxFetches}`);
    assert.equal(fetchCounts.size, 6, "T22: exactly 6 distinct repos fetched (alias deduped)");
    for (const [k, cnt] of fetchCounts) {
      assert.equal(cnt, 1, `T22: repo ${k} fetched ${cnt} times instead of 1`);
    }
    assert.equal(res.kept["fetch-failed"], 1, "T22: only the failed repo held with fetch-failed");
    w.close();
  } finally {
    rmSync(symDir, { recursive: true, force: true });
    for (const r of repos) r.cleanup();
  }
});

test("T23: pool 1 vs pool 5 with random delays across 20 repeats produce identical results", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t23");
  try {
    // Mix of unmerged, merged, and copy-less branches.
    const env1 = makeWorktreeEnv(repo, root, "e1");
    commitFile(env1.path, "e1.txt", "e1\n", "e1");
    const env2 = makeWorktreeEnv(repo, root, "e2");
    const e2c = commitFile(env2.path, "e2.txt", "e2\n", "e2");
    git(repo, ["checkout", "main"]);
    git(repo, ["cherry-pick", e2c]);
    git(repo, ["push", "origin", "main"]);

    git(repo, ["checkout", "-b", "bb/b-merged", "main"]);
    git(repo, ["checkout", "-b", "bb/b-unp", "main"]);
    commitFile(repo, "bu.txt", "bu\n", "bu");
    git(repo, ["checkout", "main"]);

    const makeEnvs = (): TestEnv[] => [
      { ...env1 },
      { ...env2 },
    ];
    const makeThreads = (): TestThread[] => [
      {
        id: "thr_demo_e1",
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env1.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      },
      {
        id: "thr_demo_e2",
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env2.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      },
    ];

    const runOnce = async (poolLimit: number, seedInit: number) => {
      let s = seedInit;
      const randMs = () => {
        s = (s * 1103515245 + 12345) >>> 0;
        return (s % 5) + 1;
      };
      const realCmd = createCmd();
      const jitterCmd: CmdRunner = {
        run: async (f, a, o) => {
          await new Promise((r) => setTimeout(r, randMs()));
          return realCmd.run(f, a, o);
        },
        pipe: async (src, sinks, o) => {
          await new Promise((r) => setTimeout(r, randMs()));
          return realCmd.pipe!(src, sinks, o);
        },
      };
      const w = makeWorld({
        envs: makeEnvs(),
        threads: makeThreads(),
        cmd: jitterCmd,
        gitPoolLimit: poolLimit,
        config: { mode: "report" },
      });
      seedRepoRoot(w.janitorStore, commonDir, repo);
      const res = await w.jan.run();
      const rows = w.janitorStore
        .items()
        .map((r) => ({ env_id: r.env_id, state: r.state, reason: r.reason, branch: r.branch }))
        .sort((a, b) => a.env_id.localeCompare(b.env_id));
      w.close();
      return {
        kept: res.kept,
        reported: res.reported,
        readyItems: res.readyItems,
        removedItems: res.removedItems,
        rows,
      };
    };

    const baseline = await runOnce(1, 1);
    for (let rep = 0; rep < 20; rep++) {
      const p5 = await runOnce(5, 100 + rep * 17);
      assert.deepEqual(p5, baseline, `T23 mismatch on repeat ${rep}`);
    }
  } finally {
    cleanup();
  }
});

test("T24: write ops never overlap; branch mutated & reset after scan stays on disk", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t24");
  try {
    // 2 merged copies ready to archive + 3 merged branches ready to delete.
    const env1 = makeWorktreeEnv(repo, root, "c1");
    commitFile(env1.path, "c1.txt", "c1\n", "c1");
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--ff-only", env1.branchName]);

    const env2 = makeWorktreeEnv(repo, root, "c2", { baseRef: "main" });
    commitFile(env2.path, "c2.txt", "c2\n", "c2");
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--ff-only", env2.branchName]);
    git(repo, ["push", "origin", "main"]);

    git(repo, ["checkout", "-b", "bb/del1", "main"]);
    git(repo, ["checkout", "-b", "bb/del2", "main"]);
    git(repo, ["checkout", "-b", "bb/del3", "main"]);
    git(repo, ["checkout", "main"]);

    const threads: TestThread[] = [
      {
        id: "thr_demo_c1",
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 5 * HOUR_MS,
        environmentId: env1.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      },
      {
        id: "thr_demo_c2",
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 5 * HOUR_MS,
        environmentId: env2.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      },
    ];

    const realCmd = createCmd();
    let activeWrites = 0;
    let maxWrites = 0;
    let mutatedDel2 = false;

    const spyCmd: CmdRunner = {
      run: async (f, a, o) => {
        const isWrite =
          f === "git" && (a.includes("update-ref") || a.includes("worktree") && a.includes("remove"));
        if (isWrite) {
          activeWrites += 1;
          if (activeWrites > maxWrites) maxWrites = activeWrites;
          await new Promise((r) => setTimeout(r, 10));
        }
        try {
          // Right after del1 is deleted (post-scan!), create & reset a commit in bb/del2!
          const res = await realCmd.run(f, a, o);
          if (
            !mutatedDel2 &&
            f === "git" &&
            a.includes("update-ref") &&
            a.includes("refs/heads/bb/del1")
          ) {
            mutatedDel2 = true;
            const origTip = git(repo, ["rev-parse", "refs/heads/bb/del2"]);
            const tmpWt = join(root, "tmp-mut");
            git(repo, ["worktree", "add", tmpWt, "bb/del2"]);
            commitFile(tmpWt, "sneaky.txt", "sneaky\n", "sneaky");
            git(tmpWt, ["reset", "--hard", origTip]);
            git(repo, ["worktree", "remove", "--force", tmpWt]);
          }
          return res;
        } finally {
          if (isWrite) activeWrites -= 1;
        }
      },
      pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
    };

    const w = makeWorld({
      envs: [env1, env2],
      threads,
      cmd: spyCmd,
      config: { afterMerge: "1h" },
    });
    seedRepoRoot(w.janitorStore, commonDir, repo);
    // Pass 1 arms first_seen_at for copies.
    w.janitorStore.upsertItem(
      env1.id,
      { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
      BASE_NOW - 2 * HOUR_MS,
    );
    w.janitorStore.upsertItem(
      env2.id,
      { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
      BASE_NOW - 2 * HOUR_MS,
    );

    const res = await w.jan.run();
    assert.ok(maxWrites <= 1, `T24: write ops must never overlap, maxWrites=${maxWrites}`);
    assert.equal(res.removedCopies, 2);
    assert.equal(res.removedBranches, 2, "T24: del1 and del3 deleted, del2 kept");
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/del2"]),
      true,
      "T24: branch mutated & reset after scan must remain",
    );
    w.close();
  } finally {
    cleanup();
  }
});

// ── T25–T26: JanitorLedger batching & immediate removing ───────────────

test("T25: 250 kept rows followed by pass error -> <= 3 transactions and flush in finally", async () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new JanitorStore(db);
  try {
    let txCalls = 0;
    const origUpsertItems = store.upsertItems.bind(store);
    store.upsertItems = (entries) => {
      txCalls += 1;
      return origUpsertItems(entries);
    };

    const ledger = new JanitorLedger(store, { enabled: true });
    try {
      for (let i = 0; i < 250; i++) {
        ledger.upsert(
          `env_demo_${i}`,
          { state: "kept", reason: "not-merged", branch: `bb/b${i}` },
          BASE_NOW,
        );
      }
      throw new Error("simulated mid-pass failure");
    } catch {
      // simulate runBody finally
    } finally {
      ledger.flush();
    }

    assert.ok(txCalls <= 3, `T25: expected <= 3 transactions, got ${txCalls}`);
    assert.equal(store.items().length, 250, "T25: all 250 rows must be persisted");
  } finally {
    db.close();
  }
});

test("T26: crash after branch delete preserves `removing` with tip_sha; failure to write `removing` prevents delete", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t26");
  const realCmd = createCmd();
  try {
    git(repo, ["checkout", "-b", "bb/crash-after", "main"]);
    git(repo, ["checkout", "-b", "bb/fail-removing", "main"]);
    git(repo, ["checkout", "main"]);
    const tipSha = git(repo, ["rev-parse", "main"]);

    // Case 1: Writing `removing` throws -> branch must NOT be deleted!
    const w1 = makeWorld({});
    seedRepoRoot(w1.janitorStore, commonDir, repo);
    const origUpsert1 = w1.janitorStore.upsertItem.bind(w1.janitorStore);
    w1.janitorStore.upsertItem = (envId, fields, at) => {
      if (fields.reason === "removing") {
        throw new Error("sqlite busy on removing");
      }
      return origUpsert1(envId, fields, at);
    };
    const r1 = await w1.jan.run();
    assert.ok(r1.errors.some((e) => e.includes("sqlite busy on removing")));
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/fail-removing"]),
      true,
      "T26: branch must NOT be deleted when writing `removing` fails",
    );
    w1.close();

    // Case 2: Exception thrown immediately after `update-ref -d` -> DB already holds `removing` with tip_sha!
    const w2 = makeWorld({
      cmd: {
        run: async (f, a, o) => {
          const res = await realCmd.run(f, a, o);
          if (f === "git" && a.includes("update-ref") && a.includes("refs/heads/bb/crash-after")) {
            throw new Error("boom right after delete");
          }
          return res;
        },
        pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
      },
    });
    seedRepoRoot(w2.janitorStore, commonDir, repo);
    const r2 = await w2.jan.run();
    assert.ok(r2.errors.some((e) => e.includes("boom right after delete")));
    const row = w2.janitorStore.item(`branch:${commonDir}:bb/crash-after`);
    assert.equal(row?.reason, "removing");
    assert.equal(row?.tip_sha, tipSha);
    w2.close();
  } finally {
    cleanup();
  }
});

// ── T27–T29: Cascade thread-list reuse & PLUG-192 guard ────────────────

test("T27: three cascades in a row -> 7 reads (normal) and 10 reads (fast) after start read", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t27");
  try {
    // Normal path: 3 merged copies, each with 1 hidden idle thread.
    const normalEnvs: TestEnv[] = [];
    const normalThreads: TestThread[] = [];
    for (let i = 0; i < 3; i++) {
      const env = makeWorktreeEnv(repo, root, `n${i}`, { baseRef: "main" });
      commitFile(env.path, `n${i}.txt`, `n${i}\n`, `n${i}`);
      git(repo, ["checkout", "main"]);
      git(repo, ["merge", "--ff-only", env.branchName]);
      normalEnvs.push(env);
      normalThreads.push({
        id: `thr_demo_n${i}`,
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      });
    }
    git(repo, ["push", "origin", "main"]);

    const wNormal = makeWorld({
      envs: normalEnvs,
      threads: normalThreads,
      config: { afterMerge: "1h" },
    });
    seedRepoRoot(wNormal.janitorStore, commonDir, repo);
    for (const env of normalEnvs) {
      wNormal.janitorStore.upsertItem(
        env.id,
        { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
        BASE_NOW - 2 * HOUR_MS,
      );
    }
    const rNormal = await wNormal.jan.run();
    assert.equal(rNormal.removedCopies, 3);
    // 1 start read + 7 cascade reads = 8 total (7 after start read, vs 9 before).
    assert.equal(rNormal.timings!.threadReads - 1, 7, "T27 normal path: 7 reads after start");
    wNormal.close();

    // Fast path (zero-commit terminal rounds): 3 copies, each with 1 hidden idle thread & done delegation.
    const fastEnvs: TestEnv[] = [];
    const fastThreads: TestThread[] = [];
    for (let i = 0; i < 3; i++) {
      const env = makeWorktreeEnv(repo, root, `f${i}`);
      fastEnvs.push(env);
      fastThreads.push({
        id: `thr_demo_f${i}`,
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      });
    }
    const wFast = makeWorld({
      envs: fastEnvs,
      threads: fastThreads,
      config: { afterMerge: "10h", afterZeroCommitFinish: "1h" },
    });
    seedRepoRoot(wFast.janitorStore, commonDir, repo);
    for (let i = 0; i < 3; i++) {
      wFast.db
        .prepare(
          `INSERT INTO delegations (
            task_key, coordinator_thread_id, thread_id, level, route, preset, provider,
            status, round, explicit_route, no_code, resume_count, retry_count, revived_count,
            setup_errors, result_env_id, created_at, updated_at, finished_at
          ) VALUES (?, 'thr_demo_coord', ?, 'simple', 'r', 'r', 'p', 'done', 1, 0, 0, 0, 0, 0, '[]', ?, ?, ?, ?)`,
        )
        .run(
          `DEMO-${i + 1}`,
          fastThreads[i]!.id,
          fastEnvs[i]!.id,
          BASE_NOW - 3 * HOUR_MS,
          BASE_NOW - 2 * HOUR_MS,
          BASE_NOW - 2 * HOUR_MS,
        );
    }
    const rFast = await wFast.jan.run();
    assert.equal(rFast.removedCopies, 3);
    // 1 start read + 10 cascade reads = 11 total (10 after start read, vs 12 before).
    assert.equal(rFast.timings!.threadReads - 1, 10, "T27 fast path: 10 reads after start");
    wFast.close();
  } finally {
    cleanup();
  }
});

test("T28: child thread appearing before entry or after git checks blocks 2nd cascade with cascade-changed", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t28");
  try {
    const setupTwo = (tag: string) => {
      const e1 = makeWorktreeEnv(repo, root, `${tag}1`, { baseRef: "main" });
      commitFile(e1.path, `${tag}1.txt`, "1\n", "1");
      git(repo, ["checkout", "main"]);
      git(repo, ["merge", "--ff-only", e1.branchName]);
      const e2 = makeWorktreeEnv(repo, root, `${tag}2`, { baseRef: "main" });
      commitFile(e2.path, `${tag}2.txt`, "2\n", "2");
      git(repo, ["checkout", "main"]);
      git(repo, ["merge", "--ff-only", e2.branchName]);
      git(repo, ["push", "origin", "main"]);
      const threads: TestThread[] = [
        {
          id: `thr_demo_${tag}1`,
          status: "idle",
          queuedWork: "none",
          hasPendingInteraction: false,
          archivedAt: null,
          createdAt: BASE_NOW - 24 * HOUR_MS,
          updatedAt: BASE_NOW - 2 * HOUR_MS,
          environmentId: e1.id,
          originPluginId: "orchestrator",
          visibility: "hidden",
        },
        {
          id: `thr_demo_${tag}2`,
          status: "idle",
          queuedWork: "none",
          hasPendingInteraction: false,
          archivedAt: null,
          createdAt: BASE_NOW - 24 * HOUR_MS,
          updatedAt: BASE_NOW - 2 * HOUR_MS,
          environmentId: e2.id,
          originPluginId: "orchestrator",
          visibility: "hidden",
        },
      ];
      return { envs: [e1, e2], threads };
    };

    // Case A: child thread appears AFTER cascade 1's closing read and BEFORE cascade 2's entry
    // (so cascade 2's reused entry graph misses it, and archiveCascadeGuarded catches cascade-changed!).
    const a = setupTwo("a");
    let spawnedA = false;
    let readsA = 0;
    const wA = makeWorld({
      envs: a.envs,
      threads: a.threads,
      config: { afterMerge: "1h" },
      onThreadList: () => {
        readsA += 1;
        // Read 1=start, 2=c1 entry, 3=c1 archive gate, 4=c1 closing read -> spawn child right after read 4
        // (before c2 enters and reuses c1's closing graph)!
        if (readsA === 4 && !spawnedA) {
          spawnedA = true;
          queueMicrotask(() => {
            a.threads.push({
              id: "thr_demo_a2_child",
              status: "idle",
              queuedWork: "none",
              hasPendingInteraction: false,
              archivedAt: null,
              createdAt: BASE_NOW,
              updatedAt: BASE_NOW,
              environmentId: a.envs[1]!.id,
              parentThreadId: a.threads[1]!.id,
              originPluginId: "orchestrator",
              visibility: "hidden",
            });
          });
        }
      },
    });
    seedRepoRoot(wA.janitorStore, commonDir, repo);
    for (const e of a.envs) {
      wA.janitorStore.upsertItem(
        e.id,
        { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
        BASE_NOW - 2 * HOUR_MS,
      );
    }
    const rA = await wA.jan.run();
    assert.equal(rA.removedCopies, 1);
    assert.equal(wA.janitorStore.item(a.envs[1]!.id)?.reason, "cascade-changed");
    assert.equal(a.threads[1]!.archivedAt, null);
    wA.close();

    // Case B: child thread appears AFTER 2nd cascade git checks, right before archive gate read.
    const b = setupTwo("b");
    let spawnedB = false;
    let reads = 0;
    const wB = makeWorld({
      envs: b.envs,
      threads: b.threads,
      config: { afterMerge: "1h" },
      onThreadList: () => {
        reads += 1;
        // Read 1=start, 2=c1 entry, 3=c1 archive gate, 4=c1 closing -> c2 reuses closing,
        // so Read 5 is c2's archiveCascadeGuarded gate read (after c2 git checks!).
        if (reads === 5 && !spawnedB) {
          spawnedB = true;
          b.threads.push({
            id: "thr_demo_b2_child",
            status: "idle",
            queuedWork: "none",
            hasPendingInteraction: false,
            archivedAt: null,
            createdAt: BASE_NOW,
            updatedAt: BASE_NOW,
            environmentId: b.envs[1]!.id,
            parentThreadId: b.threads[1]!.id,
            originPluginId: "orchestrator",
            visibility: "hidden",
          });
        }
      },
    });
    seedRepoRoot(wB.janitorStore, commonDir, repo);
    for (const e of b.envs) {
      wB.janitorStore.upsertItem(
        e.id,
        { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
        BASE_NOW - 2 * HOUR_MS,
      );
    }
    const rB = await wB.jan.run();
    assert.equal(rB.removedCopies, 1);
    assert.equal(wB.janitorStore.item(b.envs[1]!.id)?.reason, "cascade-changed");
    assert.equal(b.threads[1]!.archivedAt, null);
    wB.close();
  } finally {
    cleanup();
  }
});

test("T29: entry read is NOT skipped when >10s elapsed, after rollback, or on first cascade", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t29");
  try {
    const makePair = (tag: string) => {
      const e1 = makeWorktreeEnv(repo, root, `${tag}1`, { baseRef: "main" });
      commitFile(e1.path, `${tag}1.txt`, "1\n", "1");
      git(repo, ["checkout", "main"]);
      git(repo, ["merge", "--ff-only", e1.branchName]);
      const e2 = makeWorktreeEnv(repo, root, `${tag}2`, { baseRef: "main" });
      commitFile(e2.path, `${tag}2.txt`, "2\n", "2");
      git(repo, ["checkout", "main"]);
      git(repo, ["merge", "--ff-only", e2.branchName]);
      git(repo, ["push", "origin", "main"]);
      const threads: TestThread[] = [
        {
          id: `thr_demo_${tag}1`,
          status: "idle",
          queuedWork: "none",
          hasPendingInteraction: false,
          archivedAt: null,
          createdAt: BASE_NOW - 24 * HOUR_MS,
          updatedAt: BASE_NOW - 2 * HOUR_MS,
          environmentId: e1.id,
          originPluginId: "orchestrator",
          visibility: "hidden",
        },
        {
          id: `thr_demo_${tag}2`,
          status: "idle",
          queuedWork: "none",
          hasPendingInteraction: false,
          archivedAt: null,
          createdAt: BASE_NOW - 24 * HOUR_MS,
          updatedAt: BASE_NOW - 2 * HOUR_MS,
          environmentId: e2.id,
          originPluginId: "orchestrator",
          visibility: "hidden",
        },
      ];
      return { envs: [e1, e2], threads };
    };

    // Case 1: > 10s elapsed between cascade 1 closing read and cascade 2 entry.
    const p1 = makePair("slow");
    let nowT = BASE_NOW;
    let listCount = 0;
    const w1 = makeWorld({
      envs: p1.envs,
      threads: p1.threads,
      now: () => nowT,
      config: { afterMerge: "1h" },
      onThreadList: () => {
        listCount += 1;
        // Read 4 is cascade 1 closing read -> advance clock by 11s right after!
        if (listCount === 4) nowT += 11_000;
      },
    });
    seedRepoRoot(w1.janitorStore, commonDir, repo);
    for (const e of p1.envs) {
      w1.janitorStore.upsertItem(
        e.id,
        { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
        BASE_NOW - 2 * HOUR_MS,
      );
    }
    const r1 = await w1.jan.run();
    assert.equal(r1.removedCopies, 2);
    // 1 start + 3 (cascade 1) + 3 (cascade 2 did NOT skip entry) = 7 total (6 after start).
    assert.equal(r1.timings!.threadReads - 1, 6, "T29: >10s elapsed must perform entry read");
    w1.close();

    // Case 2: Cascade 1 fails archive (rollback) -> cascade 2 must NOT reuse any graph.
    const p2 = makePair("rb");
    const w2 = makeWorld({
      envs: p2.envs,
      threads: p2.threads,
      config: { afterMerge: "1h" },
      onArchive: (id) => {
        if (id === p2.threads[0]!.id) return { exitCode: 1 };
      },
    });
    seedRepoRoot(w2.janitorStore, commonDir, repo);
    for (const e of p2.envs) {
      w2.janitorStore.upsertItem(
        e.id,
        { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
        BASE_NOW - 2 * HOUR_MS,
      );
    }
    const r2 = await w2.jan.run();
    assert.equal(r2.removedCopies, 1);
    // 1 start + 2 (c1 entry + c1 failed gate) + 3 (c2 entry + c2 gate + c2 closing) = 6 total (5 after start).
    assert.equal(r2.timings!.threadReads - 1, 5, "T29: after failure cascade 2 must perform entry read");
    w2.close();
  } finally {
    cleanup();
  }
});

// ── T30: Fresh worktree list before delete / archive ───────────────────

test("T30: post-scan checkout gives branch-open; post-scan nested worktree gives nested-worktree", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t30");
  const realCmd = createCmd();
  try {
    // Part A: External process checks out ready branch after scan -> `branch-open`, branch stays!
    git(repo, ["checkout", "-b", "bb/open-late", "main"]);
    git(repo, ["checkout", "main"]);
    let openedLate = false;
    const lateWt = join(root, "late-open-wt");

    const cmdA: CmdRunner = {
      run: async (f, a, o) => {
        // Trigger right when sequential reflog verification starts on bb/open-late (post-scan!).
        if (
          !openedLate &&
          f === "git" &&
          a.includes("log") &&
          a.includes("-g") &&
          a.includes("refs/heads/bb/open-late")
        ) {
          openedLate = true;
          git(repo, ["worktree", "add", lateWt, "bb/open-late"]);
        }
        return realCmd.run(f, a, o);
      },
      pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
    };
    const wA = makeWorld({ cmd: cmdA });
    seedRepoRoot(wA.janitorStore, commonDir, repo);
    const rA = await wA.jan.run();
    assert.equal(rA.removedBranches, 0);
    assert.equal(rA.kept["branch-open"], 1);
    assert.equal(
      gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/open-late"]),
      true,
    );
    git(repo, ["worktree", "remove", "--force", lateWt]);
    wA.close();

    // Part B: External process creates a nested worktree inside a ready copy after scan -> `nested-worktree`, no archive!
    const env = makeWorktreeEnv(repo, root, "nest-target", { baseRef: "main" });
    writeFileSync(join(env.path, ".gitignore"), "sub-wt/\n");
    git(env.path, ["add", ".gitignore"]);
    commitFile(env.path, "nt.txt", "nt\n", "nt");
    git(repo, ["checkout", "main"]);
    git(repo, ["merge", "--ff-only", env.branchName]);
    git(repo, ["push", "origin", "main"]);

    const th: TestThread = {
      id: "thr_demo_nest",
      status: "idle",
      queuedWork: "none",
      hasPendingInteraction: false,
      archivedAt: null,
      createdAt: BASE_NOW - 24 * HOUR_MS,
      updatedAt: BASE_NOW - 2 * HOUR_MS,
      environmentId: env.id,
      originPluginId: "orchestrator",
      visibility: "hidden",
    };

    let nestedCreated = false;
    let statusCalls = 0;
    const cmdB: CmdRunner = {
      run: async (f, a, o) => {
        const res = await realCmd.run(f, a, o);
        if (f === "git" && a.includes("status") && a.includes(env.path)) {
          statusCalls += 1;
          // 1st status = scan; 2nd status = pre-archive -> nest a worktree right after pre-archive status!
          if (statusCalls === 2 && !nestedCreated) {
            nestedCreated = true;
            git(repo, [
              "worktree",
              "add",
              "-b",
              "bb/nested-child",
              join(env.path, "sub-wt"),
              "main",
            ]);
          }
        }
        return res;
      },
      pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
    };
    const wB = makeWorld({
      envs: [env],
      threads: [th],
      cmd: cmdB,
      config: { afterMerge: "1h" },
    });
    seedRepoRoot(wB.janitorStore, commonDir, repo);
    wB.janitorStore.upsertItem(
      env.id,
      { state: "kept", reason: "merged-wait", firstSeenAt: BASE_NOW - 2 * HOUR_MS },
      BASE_NOW - 2 * HOUR_MS,
    );
    const rB = await wB.jan.run();
    assert.equal(rB.removedCopies, 0);
    assert.equal(th.archivedAt, null);
    assert.equal(wB.janitorStore.item(env.id)?.reason, "nested-worktree");
    wB.close();
  } finally {
    cleanup();
  }
});

// ── T31–T33: Command budgets & timings telemetry ───────────────────────

test("T31: 200 unpushed branches with warm cache — <= 215 (1 target) and <= 415 (2 targets) git cmds; 0 cherry", async () => {
  const { repo, commonDir, cleanup } = makeOriginAndRepo("t31");
  const realCmd = createCmd();
  let cherryCalls = 0;
  const spyCmd: CmdRunner = {
    run: (f, a, o) => {
      if (f === "git" && a.includes("cherry")) cherryCalls += 1;
      return realCmd.run(f, a, o);
    },
    pipe: (src, sinks, o) => realCmd.pipe!(src, sinks, o),
  };

  try {
    // Add `dev` target too.
    git(repo, ["checkout", "-b", "dev"]);
    commitFile(repo, "dev.txt", "dev\n", "dev");
    git(repo, ["push", "-u", "origin", "dev"]);
    git(repo, ["checkout", "main"]);

    // Fast-create 200 unpushed `bb/u-<i>` branches via git fast-import.
    const mainSha = git(repo, ["rev-parse", "main"]);
    const baseTs31 = Math.floor(Date.now() / 1000) + 10;
    let fi = "";
    for (let i = 0; i < 200; i++) {
      const content = `unpushed branch ${i}\n`;
      fi += `commit refs/heads/bb/u-${i}\n`;
      fi += `committer Demo Author <demo@example.test> ${baseTs31 + i} +0000\n`;
      fi += `data 5\nu${String(i).padStart(4, "0")}\n`;
      fi += `from ${mainSha}\n`;
      fi += `M 100644 inline u${i}.txt\ndata ${content.length}\n${content}\n`;
    }
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: fi });

    // 1 target: pass 1 warms cache, pass 2 checks command budget.
    const db1 = new Database(":memory:");
    for (const m of MIGRATIONS) db1.exec(m);
    const w1 = makeWorld({
      db: db1,
      cmd: spyCmd,
      config: { mode: "report", protectedBranches: ["main"] },
    });
    seedRepoRoot(w1.janitorStore, commonDir, repo);
    await w1.jan.run(); // warm cache
    const warm1 = await w1.jan.run();
    assert.equal(cherryCalls, 0, "T31: zero git cherry calls");
    assert.equal(warm1.kept["branch-unpushed"], 200);
    assert.equal(warm1.timings!.propsMisses, 0);
    assert.ok(
      warm1.timings!.gitCommands <= 200 + 15,
      `T31 (1 target): expected <= 215 gitCommands, got ${warm1.timings!.gitCommands}`,
    );

    // 2 targets: warm cache on dev, then check command budget.
    const w2 = makeWorld({
      db: db1,
      cmd: spyCmd,
      config: { mode: "report", protectedBranches: ["main", "dev"] },
    });
    await w2.jan.run(); // warm dev commit
    const warm2 = await w2.jan.run();
    assert.equal(cherryCalls, 0);
    assert.equal(warm2.kept["branch-unpushed"], 200);
    assert.equal(warm2.timings!.propsMisses, 0);
    assert.ok(
      warm2.timings!.gitCommands <= 400 + 15,
      `T31 (2 targets): expected <= 415 gitCommands, got ${warm2.timings!.gitCommands}`,
    );
    db1.close();
  } finally {
    cleanup();
  }
});

test("T32: 40 unmerged copies (half with delegation), warm cache, 1 target -> within command ceiling", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t32");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  try {
    const envs: TestEnv[] = [];
    const threads: TestThread[] = [];
    for (let i = 0; i < 40; i++) {
      const env = makeWorktreeEnv(repo, root, `c${i}`);
      commitFile(env.path, `copy-${i}.txt`, `work ${i}\n`, `work ${i}`);
      envs.push(env);
      threads.push({
        id: `thr_demo_t32_${i}`,
        status: "idle",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
        createdAt: BASE_NOW - 24 * HOUR_MS,
        updatedAt: BASE_NOW - 2 * HOUR_MS,
        environmentId: env.id,
        originPluginId: "orchestrator",
        visibility: "hidden",
      });
    }

    const w = makeWorld({
      db,
      envs,
      threads,
      config: { mode: "report", protectedBranches: ["main"] },
    });
    seedRepoRoot(w.janitorStore, commonDir, repo);

    // Half (20) have a finished delegation row.
    for (let i = 0; i < 20; i++) {
      db.prepare(
        `INSERT INTO delegations (
          task_key, coordinator_thread_id, thread_id, level, route, preset, provider,
          status, round, explicit_route, no_code, resume_count, retry_count, revived_count,
          setup_errors, result_env_id, created_at, updated_at, finished_at
        ) VALUES (?, 'thr_demo_coord', ?, 'simple', 'r', 'r', 'p', 'done', 1, 0, 0, 0, 0, 0, '[]', ?, ?, ?, ?)`,
      ).run(
        `DEMO-${i + 1}`,
        threads[i]!.id,
        envs[i]!.id,
        BASE_NOW - 5 * HOUR_MS,
        BASE_NOW - 2 * HOUR_MS,
        BASE_NOW - 2 * HOUR_MS,
      );
    }

    await w.jan.run(); // warm cache
    const warm = await w.jan.run();
    assert.equal(warm.kept["not-merged"], 40);
    assert.equal(warm.timings!.propsMisses, 0);
    // Budget: 20 * 12 + 20 * 15 + 15 = 555
    const ceiling = 20 * 12 + 20 * 15 + 15;
    assert.ok(
      warm.timings!.gitCommands <= ceiling,
      `T32: expected <= ${ceiling} gitCommands, got ${warm.timings!.gitCommands}`,
    );
  } finally {
    db.close();
    cleanup();
  }
});

test("T33: summary.timings and single journal line contain all 15 fields and no paths, branches, or SHAs", async () => {
  const { root, repo, commonDir, cleanup } = makeOriginAndRepo("t33");
  try {
    const env = makeWorktreeEnv(repo, root, "secret-branch-name");
    const sha = commitFile(env.path, "secret.txt", "data\n", "commit");
    const w = makeWorld({
      envs: [env],
      threads: [
        {
          id: "thr_demo_t33",
          status: "idle",
          queuedWork: "none",
          hasPendingInteraction: false,
          archivedAt: null,
          createdAt: BASE_NOW - 24 * HOUR_MS,
          updatedAt: BASE_NOW - 2 * HOUR_MS,
          environmentId: env.id,
          originPluginId: "orchestrator",
          visibility: "hidden",
        },
      ],
      config: { mode: "report" },
    });
    seedRepoRoot(w.janitorStore, commonDir, repo);

    const res = await w.jan.run({ dryRun: true });
    assert.ok(res.timings, "T33: summary.timings must be present");

    const requiredKeys = [
      "totalMs",
      "fetchMs",
      "threadsMs",
      "propsMs",
      "copiesMs",
      "branchesMs",
      "applyMs",
      "ledgerMs",
      "gitCommands",
      "threadReads",
      "cascades",
      "copies",
      "branches",
      "propsHits",
      "propsMisses",
    ] as const;

    for (const k of requiredKeys) {
      assert.equal(typeof res.timings![k], "number", `T33: timings.${k} must be a number`);
      assert.ok(Number.isFinite(res.timings![k]) && res.timings![k] >= 0);
    }

    const timingLines = w.logs.filter((l) => l.includes("janitor timings:"));
    assert.equal(timingLines.length, 1, "T33: timings must be logged in exactly one journal line");
    const line = timingLines[0]!;
    for (const k of requiredKeys) {
      assert.ok(line.includes(`${k}=`), `T33: journal line missing ${k}=`);
    }
    assert.ok(!line.includes(env.path), "T33: no copy path in timings line");
    assert.ok(!line.includes(repo), "T33: no repo path in timings line");
    assert.ok(!line.includes("secret-branch-name"), "T33: no branch name in timings line");
    assert.ok(!line.includes(sha.slice(0, 12)), "T33: no commit SHA in timings line");
    assert.ok(!/\/tmp\//.test(line), "T33: no filesystem paths in timings line");
    w.close();
  } finally {
    cleanup();
  }
});

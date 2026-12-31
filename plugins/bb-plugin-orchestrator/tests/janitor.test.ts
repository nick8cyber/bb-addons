import assert from "node:assert/strict";
import test from "node:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { execFileSync, spawn } from "node:child_process";
import Database from "better-sqlite3";
import {
  CoordinatorWorktreeStore,
  DelegationStore,
  JanitorStore,
  MIGRATIONS,
} from "../src/store.js";
import { parseJanitorConfig } from "../src/janitor-config.js";
import {
  createJanitor,
  createPathInsideChecker,
  defaultHasProcessIn,
  resetProcessCwdCache,
  isServiceWorktreePath,
  evaluateServiceWorktreePrunable,
  UPDATE_INDEX_CLEAR_FLAGS_ARGS,
  UPDATE_INDEX_ADD_REMOVE_ARGS,
  UPDATE_INDEX_FORCE_REMOVE_ARGS,
  UPDATE_INDEX_ADD_ARGS,
  type JanitorDeps,
} from "../src/janitor.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner, type CmdRunOptions } from "../src/cmd.js";
import { createT, type T } from "../src/i18n/index.js";

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr = "boom"): BbCliResult => ({
  exitCode: 1,
  stdout: "",
  stderr,
});

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
  }).trim();
}

/** Same, with stdin (plumbing like `mktree`). */
function gitIn(repo: string, args: string[], input: string): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    input,
  }).trim();
}

/** Real runner: executes git/du against the temp repos — the
 * production one, so the GIT_* scrub (PLUG-204) applies here too. */
const realCmd: CmdRunner = createCmd();

interface EnvSpec {
  id: string;
  path: string;
  branchName: string;
  projectId: string;
  mergeBaseBranch: string;
  createdAt?: number;
  hostId?: string;
  /** env lifecycle phase — absent/`active` is live; `destroying` etc. is BB tearing it down. */
  lifecycle?: { phase?: string | null } | null;
}

interface ThreadSpec {
  id: string;
  status: string;
  queuedWork?: string | null;
  hasPendingInteraction?: boolean;
  archivedAt: number | null;
  updatedAt: number;
  /** §17.4 (PLUG-219): a thread created mid-listing is excused from the
   * two-pass comparison; absent → proves nothing → still counts. */
  createdAt?: number;
  environmentId?: string | null;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originPluginId?: string | null;
  visibility?: string | null;
  /** §16.4 r29: soft-deleted threads may still be reported — set
   * `deletedAt` counts as not-live. */
  deletedAt?: number | null;
}

const CFG = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    enabled: true,
    mode: "apply",
    afterMerge: "15m",
    abandonedAfter: "1d",
    intervalMinutes: 15,
    protectedBranches: ["main"],
    ...over,
  });

/** A repo: bare origin + one checkout on `main`, envs are its worktrees. */
function makeRepo(prefix = "jan-") {
  const base = makeTempDir(prefix);
  const origin = join(base, "origin.git");
  const repo = join(base, "repo");
  execFileSync("git", ["init", "--bare", origin]);
  execFileSync("git", ["init", "-b", "main", repo]);
  git(repo, ["config", "user.name", "Agent"]);
  git(repo, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(repo, "f.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: base"]);
  git(repo, ["remote", "add", "origin", origin]);
  git(repo, ["push", "-u", "origin", "main"]);
  return { base, origin, repo };
}

function addEnv(
  repo: string,
  base: string,
  name: string,
  over: Partial<EnvSpec> = {},
): EnvSpec {
  const path = join(base, "envs", name);
  mkdirSync(join(base, "envs"), { recursive: true });
  git(repo, ["worktree", "add", path, "-b", `bb/${name}`]);
  return {
    id: `env_${name}`,
    path,
    branchName: `bb/${name}`,
    projectId: "proj_1",
    mergeBaseBranch: "origin/main",
    ...over,
  };
}

function commitIn(path: string, file: string, msg: string) {
  writeFileSync(join(path, file), `${msg}\n`);
  git(path, ["add", "."]);
  git(path, ["commit", "-m", msg]);
}

/** A branch whose tip is a commit origin has never seen (unmerged). */
function unmergedBranch(repo: string, name: string) {
  const file = `wip-${name.replace(/\//g, "-")}.txt`;
  writeFileSync(join(repo, file), "unpushed\n");
  git(repo, ["add", file]);
  const tree = git(repo, ["write-tree"]);
  const sha = git(repo, [
    "commit-tree",
    tree,
    "-p",
    "HEAD",
    "-m",
    `wip: ${name}`,
  ]);
  git(repo, ["branch", name, sha]);
  git(repo, ["reset", "-q", "HEAD"]);
  rmSync(join(repo, file));
}

/** env work lands on origin/main: push the branch, merge it, push main. */
function mergeEnv(repo: string, env: EnvSpec) {
  git(env.path, ["push", "-u", "origin", env.branchName]);
  git(repo, ["merge", "--no-ff", "--no-edit", env.branchName]);
  git(repo, ["push", "origin", "main"]);
}

function envJson(e: EnvSpec, updatedAt: number) {
  return {
    id: e.id,
    hostId: e.hostId ?? null,
    projectId: e.projectId,
    path: e.path,
    branchName: e.branchName,
    mergeBaseBranch: e.mergeBaseBranch,
    createdAt: e.createdAt ?? updatedAt,
    managed: true,
    environmentProviderId: "git-worktree",
    status: "ready",
    updatedAt,
    ...(e.lifecycle !== undefined ? { lifecycle: e.lifecycle } : {}),
  };
}

function makeWorld(opts: {
  envs: EnvSpec[];
  threads?: Record<string, ThreadSpec[]>;
  extraThreads?: ThreadSpec[];
  interactions?: Record<string, unknown[]>;
  cleanupFailFor?: Set<string>;
  archiveFailFor?: Set<string>;
  unarchiveFailFor?: Set<string>;
  clock?: { t: number };
  config?: string;
  hasProcessIn?: (
    path: string,
    opts?: { fresh?: boolean },
  ) => Promise<boolean | null>;
  nestedReaddir?: JanitorDeps["nestedReaddir"];
  localHostId?: string;
  cmd?: CmdRunner;
  /** Invoked on every `thread list` call (1-based) — lets a test change
   * thread or repo state between the run-start snapshot and the
   * pre-archive re-read (§15 «Действие», PLUG-188). The paged SDK
   * variant also passes its page args, so a mutation can be armed
   * mid-pass (PLUG-213). */
  onThreadListCall?: (call: number, page?: { offset?: number }) => void;
  /** Set false to drop the paged SDK seam → CLI `thread list` fallback. */
  sdkList?: boolean;
  /** §16.9 (PLUG-392): thread_roles rows — `orchestrator` marks a
   * coordinator thread whose env the janitor must never touch. */
  roles?: Record<string, string>;
  /** §18.1: the language catalog under test (default — ru). */
  t?: T;
  /** §15.2: default visibility injected into thread DTOs unless the thread
   * spec explicitly defines `visibility` (set false to simulate old BB). */
  defaultVisibility?: string | null | false;
  worktreesRoot?: string;
  branchDeleteHooks?: JanitorDeps["branchDeleteHooks"];
  onArchive?: (threadId: string) => void;
  pathFs?: JanitorDeps["pathFs"];
  projectCoordinator?: JanitorDeps["projectCoordinator"];
}) {
  const clock = opts.clock ?? { t: Date.now() };
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  for (const [id, role] of Object.entries(opts.roles ?? {})) {
    store.setThreadRole(id, role, "hook");
  }
  const janitor = new JanitorStore(db);
  const worktrees = new CoordinatorWorktreeStore(db);
  const threads = opts.threads ?? {};
  const interactions = opts.interactions ?? {};
  const archivedCalls: string[] = [];
  const unarchivedCalls: string[] = [];
  const cleanedUp: string[] = [];
  const sent: { threadId: string; text: string }[] = [];
  const warns: string[] = [];
  const infos: string[] = [];

  let threadListCalls = 0;
  let cliThreadListCalls = 0;
  let sdkListCalls = 0;
  const sdkListArgs: {
    includeHidden?: boolean;
    archived?: boolean;
    limit?: number;
    offset?: number;
  }[] = [];
  const defaultVis =
    opts.defaultVisibility === undefined ? "hidden" : opts.defaultVisibility;
  const withDefaultVis = <T extends ThreadSpec>(t: T) => {
    if ("visibility" in t || defaultVis === false) return t;
    return { ...t, visibility: defaultVis };
  };
  const allThreads = () => {
    const all = Object.entries(threads).flatMap(([envId, list]) =>
      list.map((t) =>
        withDefaultVis({
          environmentId: envId,
          queuedWork: "none",
          ...t,
        }),
      ),
    );
    return [...all, ...(opts.extraThreads ?? []).map(withDefaultVis)];
  };
  const setSpecArchivedAt = (threadId: string, archivedAt: number | null) => {
    for (const list of Object.values(threads)) {
      for (const t of list) {
        if (t.id === threadId) t.archivedAt = archivedAt;
      }
    }
    for (const t of opts.extraThreads ?? []) {
      if (t.id === threadId) t.archivedAt = archivedAt;
    }
  };
  const bbCli: BbCli = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("environment list")) {
        const all = opts.envs.map((e) => envJson(e, clock.t));
        const limIdx = args.indexOf("--limit");
        const offIdx = args.indexOf("--offset");
        const offset =
          offIdx >= 0 ? Math.max(0, Number(args[offIdx + 1]) || 0) : 0;
        const limit =
          limIdx >= 0 ? Math.max(0, Number(args[limIdx + 1]) || 0) : all.length;
        return ok(JSON.stringify(all.slice(offset, offset + limit)));
      }
      if (key.startsWith("thread list")) {
        threadListCalls += 1;
        cliThreadListCalls += 1;
        opts.onThreadListCall?.(threadListCalls);
        if (args.includes("--environment")) {
          const envId = args[args.indexOf("--environment") + 1]!;
          return ok(JSON.stringify((threads[envId] ?? []).map(withDefaultVis)));
        }
        // global list (§16.3) — env-attached + cross-env extras
        return ok(JSON.stringify(allThreads()));
      }
      if (key.startsWith("environment show")) {
        const envId = args[args.indexOf("show") + 1]!;
        const env = opts.envs.find((e) => e.id === envId);
        return env
          ? ok(JSON.stringify(envJson(env, clock.t)))
          : {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                error: {
                  code: "environment_not_found",
                  message: `no such environment: ${envId}`,
                },
              }),
              stderr: "no such environment",
            };
      }
      if (key.startsWith("thread interactions")) {
        const tid = args[args.indexOf("list") + 1]!;
        return ok(JSON.stringify(interactions[tid] ?? []));
      }
      if (key.startsWith("thread archive")) {
        const tid = args[2]!;
        if (opts.archiveFailFor?.has(tid)) return fail("cannot archive");
        setSpecArchivedAt(tid, clock.t);
        archivedCalls.push(tid);
        opts.onArchive?.(tid);
        return ok();
      }
      if (key.startsWith("thread unarchive")) {
        const tid = args[2]!;
        if (opts.unarchiveFailFor?.has(tid)) return fail("cannot unarchive");
        setSpecArchivedAt(tid, null);
        unarchivedCalls.push(tid);
        return ok();
      }
      if (key.startsWith("environment cleanup")) {
        const envId = args[2]!;
        if (opts.cleanupFailFor?.has(envId)) return fail("refused");
        cleanedUp.push(envId);
        const env = opts.envs.find((e) => e.id === envId);
        if (env) rmSync(env.path, { recursive: true, force: true });
        return ok();
      }
      return ok();
    },
  };

  const deps: JanitorDeps = {
    store,
    janitor,
    bbCli,
    cmd: opts.cmd ?? realCmd,
    threads: {
      send: async (a) => {
        sent.push({
          threadId: a.threadId,
          text: (a.input[0] as { text: string }).text,
        });
        return {};
      },
      ...(opts.sdkList === false
        ? {}
        : {
            list: async (a: {
              includeHidden?: boolean;
              archived?: boolean;
              limit?: number;
              offset?: number;
            }) => {
              sdkListCalls += 1;
              threadListCalls += 1;
              opts.onThreadListCall?.(threadListCalls, a);
              sdkListArgs.push(a);
              const offset = a.offset ?? 0;
              return allThreads().slice(
                offset,
                a.limit === undefined ? undefined : offset + a.limit,
              );
            },
          }),
    },
    loadConfig: () => parseJanitorConfig(opts.config ?? CFG()),
    projectCoordinator: opts.projectCoordinator,
    now: () => clock.t,
    log: {
      info: (m) => infos.push(m),
      warn: (m) => warns.push(m),
    },
    hasProcessIn: opts.hasProcessIn ?? (async () => false),
    localHostId: () => opts.localHostId ?? "",
    worktrees,
    ...(opts.worktreesRoot ? { worktreesRoot: opts.worktreesRoot } : {}),
    ...(opts.branchDeleteHooks
      ? { branchDeleteHooks: opts.branchDeleteHooks }
      : {}),
    ...(opts.pathFs ? { pathFs: opts.pathFs } : {}),
    ...(opts.nestedReaddir ? { nestedReaddir: opts.nestedReaddir } : {}),
    ...(opts.t ? { t: opts.t } : {}),
  };
  return {
    deps,
    store,
    janitor,
    worktrees,
    clock,
    // live references — tests can add envs/threads between runs
    envSpecs: opts.envs,
    threadSpecs: threads,
    archivedCalls,
    unarchivedCalls,
    cleanedUp,
    sent,
    warns,
    infos,
    sdkListArgs,
    get sdkListCalls() {
      return sdkListCalls;
    },
    get cliThreadListCalls() {
      return cliThreadListCalls;
    },
    jan: createJanitor(deps),
  };
}

// a worker thread (§16.3 scope): has a parent, like a dispatch child
const idle = (clock: { t: number }, envId: string): ThreadSpec => ({
  id: `thr_${envId}`,
  status: "idle",
  archivedAt: null,
  updatedAt: clock.t - 60_000,
  parentThreadId: "thr_coord",
});

// ── config ───────────────────────────────────────────────────────────

test("janitor config: empty/disabled default, validation errors", () => {
  assert.equal(parseJanitorConfig("").config, null);
  // PLUG-185: a valid disabled document still yields a config — a
  // --dry-run preview must honor its excludeProjects/scope
  const off = parseJanitorConfig(
    '{"enabled": false, "excludeProjects": ["proj_x"], "scope": "all"}',
  ).config!;
  assert.equal(off.enabled, false);
  assert.deepEqual(off.excludeProjects, ["proj_x"]);
  assert.equal(off.scope, "all");
  const c = parseJanitorConfig(CFG()).config!;
  assert.equal(c.enabled, true);
  assert.equal(c.mode, "apply");
  assert.equal(c.afterMergeMs, 15 * 60_000);
  assert.equal(c.abandonedAfterMs, 24 * 60 * 60_000);
  assert.deepEqual(c.protectedBranches, ["main"]);
  const bad = parseJanitorConfig(
    JSON.stringify({ enabled: true, afterMerge: "1m", intervalMinutes: 5 }),
  );
  assert.ok(bad.config === null);
  assert.ok(bad.errors.some((e) => e.path === "afterMerge"));
  assert.ok(bad.errors.some((e) => e.path === "intervalMinutes"));
  assert.equal(parseJanitorConfig("{oops").config, null);
  assert.ok(parseJanitorConfig("{oops").errors.length > 0);
  // §15: mode missing or invalid → report, never an error
  assert.equal(
    parseJanitorConfig(JSON.stringify({ enabled: true })).config!.mode,
    "report",
  );
  assert.equal(
    parseJanitorConfig(JSON.stringify({ enabled: true, mode: "x" })).config!
      .mode,
    "report",
  );
  // unknown keys are a validation error — the janitor stays off
  const unknown = parseJanitorConfig(
    JSON.stringify({ enabled: true, mode: "apply", bogus: 1 }),
  );
  assert.equal(unknown.config, null);
  assert.ok(unknown.errors.some((e) => e.path === "bogus"));
  const typo = parseJanitorConfig(JSON.stringify({ enable: true }));
  assert.ok(typo.errors.some((e) => e.path === "enable"));
});

// ── runs against temp repos ──────────────────────────────────────────

test("merged clean copy older than afterMerge is removed with branch and thread", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  // first pass: marks the copy merged (afterMerge clock starts)
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "merged-wait");
  // second pass after afterMerge — §16.3: archive-only. BB frees the
  // copy itself ~5 min later; the branch goes on a *later* run.
  w.clock.t += 16 * 60_000;
  res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(res.archivedThreads, 1);
  assert.equal(res.removedBranches, 0);
  assert.deepEqual(w.cleanedUp, []); // environment cleanup is never called
  assert.deepEqual(w.archivedCalls, [`thr_${env.id}`]);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.state, "removed");
  // BB removes the worktree; the next run's sweep deletes the branch
  git(repo, ["worktree", "remove", "--force", env.path]);
  res = await w.jan.run();
  assert.equal(res.removedBranches, 1);
  assert.throws(() => git(repo, ["rev-parse", "--verify", env.branchName]));
  const run = w.janitor.latestRun()!;
  assert.equal(run.removed, 1);
  assert.ok(run.finished_at !== null);
});

test("merged copy younger than afterMerge stays", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 5 * 60_000; // < 15m
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "merged-wait");
});

test("merged only locally (not on origin) stays", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // merged into local main but never pushed; mergeBaseBranch names the
  // bare local branch — §15 counts only origin/* refs
  env.mergeBaseBranch = "main";
  git(repo, ["merge", "--no-ff", "--no-edit", env.branchName]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  const item = w.janitor.item(env.id)!;
  assert.equal(item.reason, "not-merged");
  assert.equal(item.first_seen_at, null);
});

test("a bare SHA mergeBaseBranch is ignored — no origin branch, no merge", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // the work IS on origin/main, but the only plausible target is the
  // env's mergeBaseBranch — a raw sha, which resolves to nothing under
  // refs/remotes/origin/ (protectedBranches point at a missing branch)
  env.mergeBaseBranch = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    config: CFG({ protectedBranches: ["nominal"] }),
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("a foreign unmerged bb/ branch does not block the copy", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // a side branch nobody merged — checked out nowhere, not on origin;
  // local branches are repo-shared, so it is not the copy's business
  unmergedBranch(repo, "bb/loose");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  // BB frees the copy later; the janitor only archived the thread
  assert.deepEqual(w.archivedCalls, [`thr_${env.id}`]);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
  // the unmerged branch itself survives — only merged bb/ are swept
  git(repo, ["rev-parse", "--verify", "bb/loose"]);
});

test("the copy's own unmerged branch keeps the copy", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // the executor switched the copy to another merged branch, while
  // env.branchName (bb/a) was moved onto a commit origin never saw —
  // real content, so «влита» fails on every sign and the copy must
  // stay so that work is not lost
  git(env.path, ["checkout", "-b", "bb/other"]);
  unmergedBranch(repo, "scratch/wip");
  const sha = git(repo, ["rev-parse", "scratch/wip"]);
  git(repo, ["branch", "-f", env.branchName, sha]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("dirty / untracked / unfinished-merge copies stay", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  // dirty tracked file
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "dirty");
  // untracked file counts as dirty too
  git(env.path, ["checkout", "--", "f.txt"]);
  writeFileSync(join(env.path, "untracked.txt"), "x\n");
  res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "dirty");
  // an in-progress merge blocks removal even when the tree is clean —
  // MERGE_HEAD lives in the worktree's own git dir
  rmSync(join(env.path, "untracked.txt"));
  const gd0 = git(env.path, ["rev-parse", "--git-dir"]);
  const gd = gd0.startsWith("/") ? gd0 : join(env.path, gd0);
  writeFileSync(join(gd, "MERGE_HEAD"), `${"0".repeat(40)}\n`);
  res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "unfinished-op");
});

test("status.showUntrackedFiles=no cannot hide an untracked file", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // repo-level config hides untracked files from a bare `git status
  // --porcelain` — the janitor's flags must override it
  git(repo, ["config", "status.showUntrackedFiles", "no"]);
  writeFileSync(join(env.path, "notes.txt"), "x\n");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "dirty");
});

test("a failed git status keeps the copy (cleanliness unproven)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const statusFails: CmdRunner = {
    run: async (file, args, o) =>
      file === "git" && args[2] === "status"
        ? fail("status boom")
        : realCmd.run(file, args, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: statusFails,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "status-failed");
});

test("copy without own commits younger than abandonedAfter stays", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a"); // branch at origin/main tip, no commits
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "no-commits-fresh");
});

test("origin moved ahead but the copy has no commits — fresh thread keeps it", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a"); // bb/a at the old origin/main tip
  // origin/main moved forward — the copy is still merged (an ancestor)
  // yet has zero own commits
  commitIn(repo, "g.txt", "feat: ahead");
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "no-commits-fresh");
});

test("same setup with an abandoned thread is removed", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(repo, "g.txt", "feat: ahead");
  git(repo, ["push", "origin", "main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("no reflog → no own commits, even when the branch gained commits after createdAt (§16.3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // no reflog data at all → §16.3 assumes zero own commits; env.createdAt
  // is NOT consulted (coordinator override of the §15 fallback)
  git(repo, ["reflog", "expire", "--expire=now", env.branchName]);
  const now = Date.now();
  const w = makeWorld({
    envs: [{ ...env, createdAt: now - 3_600_000 }],
    threads: { [env.id]: [idle({ t: now }, env.id)] },
    clock: { t: now },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "no-commits-fresh");
});

test("active thread or pending interaction keeps the copy", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const t1: ThreadSpec = {
    id: "thr_a",
    status: "active",
    archivedAt: null,
    updatedAt: clock.t,
    parentThreadId: "thr_coord",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [t1] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "threads-active");
  // idle thread with a pending request — also kept
  t1.status = "idle";
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [t1] },
    interactions: { thr_a: [{ id: "int_1", status: "pending" }] },
    clock,
  });
  await w2.jan.run();
  w2.clock.t += 16 * 60_000;
  res = await w2.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w2.janitor.item(env.id)!.reason, "interactions-pending");
  // a resolved interaction is history, not a pending request — if the
  // list ever returns it, it must not block the copy
  const w3 = makeWorld({
    envs: [env],
    threads: { [env.id]: [t1] },
    interactions: {
      thr_a: [
        { id: "int_1", status: "resolved" },
        { id: "int_2", status: "interrupted" },
      ],
    },
    clock,
  });
  await w3.jan.run();
  w3.clock.t += 16 * 60_000;
  res = await w3.jan.run();
  assert.equal(res.removedCopies, 1);
});

test("a delegation in dispatching/running keeps the env", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const d = w.store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, `thr_${env.id}`);
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "delegation-active");
});

test("defaultHasProcessIn matches a live process through a symlinked path", async (t) => {
  if (!existsSync("/proc")) return t.skip("/proc not available");
  const dir = makeTempDir("jan-proc-");
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link);
  // the kernel resolves the cwd symlink — /proc/<pid>/cwd shows `real`;
  // env.path handed to the janitor may be the `link` spelling
  const child = spawn("sleep", ["30"], { cwd: link, stdio: "ignore" });
  try {
    let found = false;
    resetProcessCwdCache();
    for (let i = 0; i < 40 && !found; i++) {
      found =
        (await defaultHasProcessIn(link, { fresh: true })) === true &&
        (await defaultHasProcessIn(real, { fresh: true })) === true;
      if (!found) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(found, "process with cwd inside the copy not detected");
    mkdirSync(join(dir, "empty"));
    assert.equal(await defaultHasProcessIn(join(dir, "empty"), { fresh: true }), false);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a failed fetch skips the whole repository", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  // break origin: fetch --prune fails now
  git(repo, ["remote", "set-url", "origin", join(base, "gone.git")]);
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.kept["fetch-failed"], 1);
  assert.ok(existsSync(env.path));
  // the merge streak pauses: the run never saw the copy merged
  assert.equal(w.janitor.item(env.id)!.reason, "merged-wait");
  assert.equal(w.janitor.item(env.id)!.first_seen_at, null);
  // fetch works again → a fresh merged-wait streak restarts
  git(repo, ["remote", "set-url", "origin", join(base, "origin.git")]);
  const res2 = await w.jan.run();
  assert.equal(res2.kept["merged-wait"], 1);
  assert.equal(w.janitor.item(env.id)!.first_seen_at, w.clock.t);
});

test("a failed thread archive rolls the cascade back", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  // one cascade: root thr_a1, child thr_a2 — children archive first;
  // the root's failure restores the child (§15/§16.3)
  const root: ThreadSpec = {
    id: "thr_a1",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  const child: ThreadSpec = { ...root, id: "thr_a2", parentThreadId: "thr_a1" };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [root, child] },
    archiveFailFor: new Set(["thr_a1"]),
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, ["thr_a2"]); // thr_a1 refused — not recorded
  assert.deepEqual(w.unarchivedCalls, ["thr_a2"]);
  assert.deepEqual(w.cleanedUp, []);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "archive-failed");
});

function mergedCascadeArchiveProbe(
  label: string,
  revive: (child: ThreadSpec) => void,
) {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, label);
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const root: ThreadSpec = {
    id: `thr_${label}_root`,
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  const child: ThreadSpec = {
    ...root,
    id: `thr_${label}_child`,
    parentThreadId: root.id,
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [root, child] },
    clock,
  });
  const baseRun = w.deps.bbCli.run;
  let revived = false;
  w.deps.bbCli.run = async (args: string[]) => {
    const out = await baseRun(args);
    if (out.exitCode === 0 && args.join(" ") === `thread archive ${child.id}`) {
      revive(child);
      revived = true;
    }
    return out;
  };
  return { env, w, child, isRevived: () => revived };
}

test("§15.2 guarded cascade: external unarchive as visible before the next archive stops the series", async () => {
  const probe = mergedCascadeArchiveProbe("unarchvis", (child) => {
    child.archivedAt = null;
    child.visibility = "visible";
  });
  await probe.w.jan.run();
  probe.w.clock.t += 16 * 60_000;
  const res = await probe.w.jan.run();
  assert.equal(probe.isRevived(), true, "probe did not revive the child between archive calls");
  assert.equal(res.removedCopies, 0);
  assert.equal(res.archivedThreads, 0);
  assert.deepEqual(probe.w.archivedCalls, [probe.child.id]);
  assert.deepEqual(probe.w.unarchivedCalls, []);
  assert.equal(probe.w.janitor.item(probe.env.id)!.reason, "visible-thread");
  assert.ok(existsSync(probe.env.path));
});

test("§15.2 guarded cascade: external hidden unarchive cancels conservatively without re-archiving", async () => {
  const probe = mergedCascadeArchiveProbe("unarchhidden", (child) => {
    child.archivedAt = null;
  });
  await probe.w.jan.run();
  probe.w.clock.t += 16 * 60_000;
  const res = await probe.w.jan.run();
  assert.equal(probe.isRevived(), true, "probe did not revive the child between archive calls");
  assert.equal(res.removedCopies, 0);
  assert.equal(res.archivedThreads, 0);
  assert.deepEqual(probe.w.archivedCalls, [probe.child.id]);
  assert.deepEqual(probe.w.unarchivedCalls, []);
  assert.equal(probe.w.janitor.item(probe.env.id)!.reason, "cascade-changed");
  assert.ok(existsSync(probe.env.path));
});

test("a rolled-back cascade member leaves archivedNow — its env is not «removed» (PLUG-204)", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const clock = { t: Date.now() };
  const root: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  // envB's cascade member is invisible to the run-start snapshot and
  // joins only through the pre-archive re-read (call #3). Its env never
  // enters memberEnvs, so «archive-failed» does not blame it — a stale
  // archivedNow id would write «removed» for a live thread.
  const late: ThreadSpec = {
    id: "thr_late",
    status: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    environmentId: envB.id,
    parentThreadId: "thr_a",
  };
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [root] },
    archiveFailFor: new Set(["thr_a"]),
    clock,
    // calls 5-6 are run 2's pre-archive re-read (each sweep is two
    // paged passes since PLUG-213 — run 1: 1-2, run 2: 3-4 start,
    // 5-6 re-read)
    onThreadListCall: (n) => {
      if (n >= 5) w.threadSpecs[envB.id] = [late];
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, ["thr_late"]);
  assert.deepEqual(w.unarchivedCalls, ["thr_late"]);
  assert.equal(w.janitor.item(envA.id)!.reason, "archive-failed");
  // live again after the rollback — kept, not «removed» (PLUG-204);
  // and not «готова» either — the live thread holds the copy
  // (§17.4 С9, PLUG-212)
  assert.equal(w.janitor.item(envB.id)!.reason, "threads-remaining");
});

test("removal is archive-only — `bb environment cleanup` is never called (§16.3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cleanupFailFor: new Set([env.id]), // would fail if ever invoked
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w.archivedCalls, [`thr_${env.id}`]);
  assert.deepEqual(w.unarchivedCalls, []);
  assert.deepEqual(w.cleanedUp, []);
  // BB has not freed the copy yet — the janitor never deletes it
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("report mode deletes nothing but writes «готова к удалению» rows (§17.4 С9)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    config: CFG({ mode: "report" }),
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.applied, false);
  assert.equal(res.removedCopies, 0);
  assert.equal(res.ready, 1);
  assert.ok(existsSync(env.path));
  git(repo, ["rev-parse", "--verify", env.branchName]);
  // §17.4 (С9): the ready copy IS a ledger row in report mode so
  // `janitor report` can list it — first_seen_at stays unset (report
  // never arms the merged clock, §15)
  const item = w.janitor.item(env.id)!;
  assert.equal(item.state, "kept");
  assert.equal(item.reason, "merged-ready");
  assert.equal(item.first_seen_at, null);
  // …and the run summary carries the row for `janitor run` output
  assert.equal(res.readyItems.length, 1);
  assert.equal(res.readyItems[0]!.envId, env.id);
  assert.equal(res.readyItems[0]!.reason, "merged-ready");
  const rep = await w.jan.report();
  assert.deepEqual(
    rep.ready.map((r) => r.envId),
    [env.id],
  );
  assert.ok(w.janitor.latestRun());
});

test("a --dry-run pass under apply mode writes no item rows", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  let res = await w.jan.run({ dryRun: true });
  assert.equal(res.ready, 0);
  w.clock.t += 16 * 60_000;
  res = await w.jan.run({ dryRun: true });
  assert.equal(res.ready, 1);
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  // the dry-run preview must not pre-arm the afterMerge clock: no
  // first_seen_at, no item row at all — but §15 (r25) has it write the
  // janitor_meta service marks (repoRoots and the notify bookkeeping)
  assert.equal(w.janitor.item(env.id), undefined);
  // §15: «--dry-run ничего не пишет» — no meta marks, no run row either
  assert.equal(w.janitor.meta("repoRoots"), undefined);
  assert.equal(w.janitor.latestRun(), undefined);
});

test("protected and non-bb/ branches are never deleted", async () => {
  const { repo, base } = makeRepo();
  // a merged bb/ branch without a copy → deleted by the sweep
  git(repo, ["branch", "bb/done-old"]);
  git(repo, ["branch", "-f", "bb/done-old", "main"]);
  // a merged non-bb/ branch → stays
  git(repo, ["branch", "people/keep"]);
  // an unmerged bb/ branch → stays (foreign to the copy, so the copy
  // is still cleaned up)
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  unmergedBranch(repo, "bb/wip");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  git(repo, ["rev-parse", "--verify", "people/keep"]);
  git(repo, ["rev-parse", "--verify", "bb/wip"]);
  assert.throws(() => git(repo, ["rev-parse", "--verify", "bb/done-old"]));
});

test("unmerged copy idle over abandonedAfter is reported, coordinator notified once a day", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work"); // never pushed/merged
  const clock = { t: Date.now() };
  const staleThread: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    parentThreadId: "thr_coord",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [staleThread] },
    clock,
  });
  const d = w.store.insert({
    taskKey: "PLUG-7",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.reason, "abandoned-unmerged");
  assert.equal(res.reported[0]!.isNew, true);
  assert.equal(w.janitor.item(env.id)!.state, "reported");
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.threadId, "thr_coord");
  assert.match(w.sent[0]!.text, /\[orchestrator\] уборщик: новых брошенных 1/);
  // §16.3: an env already reported is not re-announced — not same-day,
  // not next day either
  w.clock.t += 60_000;
  const res2 = await w.jan.run();
  assert.equal(res2.reported.length, 1);
  assert.equal(res2.reported[0]!.isNew, false);
  assert.equal(w.sent.length, 1);
  w.clock.t += 24 * 60 * 60_000;
  await w.jan.run();
  assert.equal(w.sent.length, 1);
  // a *new* abandoned env is announced — and only it
  const env2 = addEnv(repo, base, "b");
  commitIn(env2.path, "z.txt", "feat: other work");
  w.envSpecs.push(env2);
  w.threadSpecs[env2.id] = [
    { ...staleThread, id: "thr_b" },
  ];
  const d2 = w.store.insert({
    taskKey: "PLUG-7b",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d2.id, "thr_b");
  w.store.setStatus(d2.id, "done");
  await w.jan.run();
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1]!.text, /новых брошенных 1/);
  assert.match(w.sent[1]!.text, /bb\/b/);
  assert.ok(!w.sent[1]!.text.includes("bb/a"), "old env not re-announced");
  // the report exposes the abandoned list
  const rep = await w.jan.report();
  assert.equal(rep.abandoned.length, 2);
});

test("report mode still notifies once a day — watermark in janitor_meta (PLUG-185)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work"); // never pushed/merged
  const clock = { t: Date.now() };
  const staleThread: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    parentThreadId: "thr_coord",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [staleThread] },
    clock,
    config: CFG({ mode: "report" }),
  });
  const d = w.store.insert({
    taskKey: "PLUG-8",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  let res = await w.jan.run();
  assert.equal(res.reported.length, 1);
  assert.equal(w.sent.length, 1);
  // §17.4 (С9): report mode now writes the ledger row (the reported
  // env is visible in `janitor report`) — but the notify watermark and
  // the announced set are still janitor_meta service state, so a
  // plugin restart cannot resend the same message early
  assert.equal(w.janitor.item(env.id)!.state, "reported");
  assert.equal(w.janitor.meta("dailyNotify:thr_coord"), String(w.clock.t));
  assert.match(
    w.janitor.meta("announcedAbandoned") ?? "",
    new RegExp(env.id),
  );
  // same-day dedup and §16.3 new-only dedup both hold
  w.clock.t += 60_000;
  res = await w.jan.run();
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.isNew, false);
  assert.equal(w.sent.length, 1);
  w.clock.t += 24 * 60 * 60_000;
  await w.jan.run();
  assert.equal(w.sent.length, 1); // already reported — not re-announced
});

test("disabled janitor is a no-op; env in excludeProjects is ignored", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  const w = makeWorld({ envs: [env], config: '{"enabled": false}' });
  const res = await w.jan.run();
  assert.equal(res.skipped, "disabled");
  assert.equal(w.janitor.item(env.id), undefined);
  const w2 = makeWorld({
    envs: [env],
    config: CFG({ excludeProjects: ["proj_1"] }),
  });
  const res2 = await w2.jan.run();
  assert.equal(w2.janitor.item(env.id), undefined);
  assert.equal(res2.removedCopies, 0);
});

test("env whose threads are all archived with unmerged branch is reported", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: clock.t - 3 * 24 * 60 * 60_000,
          updatedAt: clock.t - 3 * 24 * 60 * 60_000,
        },
      ],
    },
    clock,
  });
  const res = await w.jan.run();
  assert.equal(res.reported[0]!.reason, "abandoned-archived");
  assert.equal(w.janitor.item(env.id)!.state, "reported");
});

// ── §16.3 scope & cascade ────────────────────────────────────────────

test("scope workers skips root chats; scope all removes them", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  // a root chat: no parent, no dispatch origin — not a worker (§16.3)
  const rootChat: ThreadSpec = {
    id: "thr_chat",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: null,
    originPluginId: null,
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [rootChat] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "threads-remaining");

  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [rootChat] },
    clock,
    config: CFG({ scope: "all" }),
  });
  await w2.jan.run();
  w2.clock.t += 16 * 60_000;
  res = await w2.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w2.archivedCalls, ["thr_chat"]);
});

test("cascade: a dirty child env blocks archiving the whole tree", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const clock = { t: Date.now() };
  const rootT: ThreadSpec = {
    id: "thr_p",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  const childT: ThreadSpec = { ...rootT, id: "thr_c", parentThreadId: "thr_p" };
  writeFileSync(join(envB.path, "dirty.txt"), "x\n"); // child env dirty
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [rootT], [envB.id]: [childT] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(envB.id)!.reason, "dirty");
  assert.equal(w.janitor.item(envA.id)!.reason, "cascade:dirty");

  // clean the child env → the whole cascade archives on the next run
  rmSync(join(envB.path, "dirty.txt"));
  const res2 = await w.jan.run();
  assert.equal(res2.removedCopies, 2);
  assert.deepEqual(w.archivedCalls, ["thr_c", "thr_p"]);
  assert.equal(w.janitor.item(envA.id)!.state, "removed");
  assert.equal(w.janitor.item(envB.id)!.state, "removed");
});

test("cascade: a hidden fork (sourceThreadId) is part of the cascade", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const clock = { t: Date.now() };
  const rootT: ThreadSpec = {
    id: "thr_p",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  // hidden fork of thr_p living in envB — linked via sourceThreadId
  const forkT: ThreadSpec = {
    id: "thr_fork",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    sourceThreadId: "thr_p",
    visibility: "hidden",
  };
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [rootT], [envB.id]: [forkT] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 2);
  assert.deepEqual(w.archivedCalls.sort(), ["thr_fork", "thr_p"].sort());
});

test("cascade: a child's pending interaction blocks the parent", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const clock = { t: Date.now() };
  const rootT: ThreadSpec = {
    id: "thr_p",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  const childT: ThreadSpec = { ...rootT, id: "thr_c", parentThreadId: "thr_p" };
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [rootT], [envB.id]: [childT] },
    interactions: { thr_c: [{ id: "int_1", status: "pending" }] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(
    w.janitor.item(envA.id)!.reason,
    "cascade:interactions-pending",
  );
});

test("squash-equivalent branch is «влита» via patch-id (§16.3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // squash-merge on main: same diff, a different sha — bb/a is not an
  // ancestor of origin/main, but its single commit is patch-identical
  // to the squash commit (`git cherry` «-»)
  writeFileSync(join(repo, "w.txt"), "feat: work\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: work (squashed)"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("orphan bb/ branch merged only by patch is swept", async () => {
  const { repo, base } = makeRepo();
  // a squash-merged bb/ branch, checked out nowhere — one commit, so
  // patch-id equivalence with the squash commit makes it «влита»
  git(repo, ["checkout", "-b", "bb/squashed"]);
  writeFileSync(join(repo, "s.txt"), "feat: squash\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: squash"]);
  git(repo, ["checkout", "main"]);
  writeFileSync(join(repo, "s.txt"), "feat: squash\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: squash (applied)"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.orphanBranches, 1);
  assert.equal(res.removedBranches, 1);
  assert.throws(() => git(repo, ["rev-parse", "--verify", "bb/squashed"]));
});

test("rescue refs under refs/orchestrator/ are never touched", async () => {
  const { repo, base } = makeRepo();
  const keep = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["update-ref", "refs/orchestrator/rescue/thr_keep", keep]);
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  await w.jan.run();
  assert.equal(
    git(repo, ["rev-parse", "refs/orchestrator/rescue/thr_keep"]),
    keep,
  );
});

test("env with no threads at all is kept, not removed", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({ envs: [env], threads: {} });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "no-threads");
});

// ── §16.4 rescue refs ────────────────────────────────────────────────

test("archived executor with a dirty copy gets a rescue ref + coordinator line", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n"); // modified tracked
  writeFileSync(join(env.path, "new.txt"), "untracked\n"); // untracked
  // §16.4 r29: a LIVE sibling thread would keep the shared env — the
  // env is retiring only once every thread of it is archived/deleted.
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        { ...idle({ t: Date.now() }, env.id), archivedAt: Date.now() },
      ],
    },
  });
  await w.jan.onThreadArchived({
    id: "thr_w",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const ref = "refs/orchestrator/rescue/thr_w";
  const sha = git(repo, ["rev-parse", "--verify", ref]);
  assert.match(sha, /^[0-9a-f]{40}$/);
  // the ref is a real stash object — `git stash apply` restores both
  // the tracked edit and the untracked file
  git(repo, ["stash", "apply", ref]);
  assert.equal(readFileSync(join(repo, "f.txt"), "utf8"), "dirty\n");
  assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "untracked\n");
  // coordinator got the restore command — into a NEW worktree, never
  // the main checkout (PLUG-185): worktree add <dir> <ref>^1, then
  // stash apply inside it
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.threadId, "thr_coord");
  const m =
    /worktree add '([^']+)' \S+\^1 && git -C '([^']+)' stash apply --index \S+/.exec(
      w.sent[0]!.text,
    );
  assert.ok(m, `restore command missing: ${w.sent[0]!.text}`);
  const [, rescueDir] = m;
  assert.match(rescueDir, /rescue-thr_w$/);
  // the advertised command actually restores both kinds of work
  git(repo, ["worktree", "add", rescueDir!, `${ref}^1`]);
  git(rescueDir!, ["stash", "apply", "--index", ref]);
  assert.equal(readFileSync(join(rescueDir!, "f.txt"), "utf8"), "dirty\n");
  assert.equal(readFileSync(join(rescueDir!, "new.txt"), "utf8"), "untracked\n");
  git(repo, ["worktree", "remove", "--force", rescueDir!]);
});

test("rescue restore command is shell-quoted — a space in the path still runs (PLUG-204)", async () => {
  const { repo, base } = makeRepo("jan sp-");
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        { ...idle({ t: Date.now() }, env.id), archivedAt: Date.now() },
      ],
    },
  });
  await w.jan.onThreadArchived({
    id: "thr_w",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const line = /Восстановление в новую копию: (git .+)$/.exec(
    w.sent[0]!.text,
  )?.[1];
  assert.ok(line, `restore command missing: ${w.sent[0]!.text}`);
  // every path is single-quoted…
  assert.match(
    line,
    /^git -C '[^']+' worktree add '[^']+' \S+\^1 && git -C '[^']+' stash apply --index \S+$/,
  );
  // …and the advertised command really restores the work under sh
  execFileSync("sh", ["-c", line]);
  const rescueDir = /worktree add '([^']+)'/.exec(line)![1]!;
  assert.equal(readFileSync(join(rescueDir, "f.txt"), "utf8"), "dirty\n");
  git(repo, ["worktree", "remove", "--force", rescueDir]);
});

test("rescue with only untracked files still restores them via stash apply", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "notes.txt"), "draft\n");
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        { ...idle({ t: Date.now() }, env.id), archivedAt: Date.now() },
      ],
    },
  });
  await w.jan.onThreadArchived({
    id: "thr_u",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const ref = "refs/orchestrator/rescue/thr_u";
  git(repo, ["rev-parse", "--verify", ref]);
  git(repo, ["stash", "apply", ref]);
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "draft\n");
});

test("rescue no-ops: clean copy, root chat, already-freed copy, no coordinator", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a"); // clean
  const dirty = addEnv(repo, base, "d");
  writeFileSync(join(dirty.path, "x.txt"), "x\n");
  const gone = addEnv(repo, base, "g");
  git(repo, ["worktree", "remove", "--force", gone.path]);
  const w = makeWorld({
    envs: [env, dirty, gone],
    threads: {},
  });
  const head = git(repo, ["rev-parse", "HEAD"]);
  await w.jan.onThreadArchived({
    id: "thr_clean",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  await w.jan.onThreadArchived({
    id: "thr_chat", // root chat — not an executor
    environmentId: dirty.id,
    parentThreadId: null,
    originPluginId: null,
  });
  await w.jan.onThreadArchived({
    id: "thr_gone", // BB already freed the copy — outside the window
    environmentId: gone.id,
    parentThreadId: "thr_coord",
  });
  await w.jan.onThreadArchived({
    id: "thr_orphan", // dirty but no coordinator anywhere
    environmentId: dirty.id,
  });
  assert.equal(
    git(repo, ["rev-parse", "HEAD"]),
    head,
    "no commits leaked into the repo",
  );
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_clean"]),
  );
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_chat"]),
  );
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_gone"]),
  );
  // the orphan's work is still rescued; only the notification is skipped
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_orphan"]);
  assert.equal(w.sent.length, 0);
});

// ── PLUG-185 review fixes ────────────────────────────────────────────

test("ff-only sync counts by the strict «Created from» formula — merged copy is removed (PLUG-195)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a"); // bb/a at the old origin tip
  // origin/main moves ahead; the copy fast-forwards — the standard
  // «fetch + ff-only base» first step. §16.3 (PLUG-195): own commits
  // are `rev-list --count <«Created from»>..<tip>` with no reflog-type
  // parsing — the commits arrived by the ff count too, so the copy no
  // longer waits for `abandonedAfter` (it is fully merged anyway).
  commitIn(repo, "g.txt", "feat: ahead");
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["merge", "--ff-only", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("a commit message starting with «Created from» is not a creation point (PLUG-204)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  // %gs of this entry is «commit: Created from …» — an unanchored
  // /Created from/ match would take the commit's own position as the
  // branch base and count zero own commits → «no-commits-fresh».
  commitIn(env.path, "w.txt", "Created from scratch");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("a real commit in the copy counts as own work (PLUG-185 B1)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(repo, "g.txt", "feat: ahead");
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["merge", "--ff-only", "origin/main"]);
  commitIn(env.path, "w.txt", "feat: work"); // reflog «commit: …»
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
});

test("starting/stopping/queued threads keep the copy (PLUG-185 B3)", async () => {
  for (const [status, queuedWork, reason] of [
    ["starting", "none", "threads-active"],
    ["stopping", "none", "threads-active"],
    ["pending", "none", "threads-active"],
    ["idle", "waiting", "queued-work"],
    ["error", "failed", "queued-work"],
  ] as const) {
    const { repo, base } = makeRepo();
    const env = addEnv(repo, base, "a");
    commitIn(env.path, "w.txt", "feat: work");
    mergeEnv(repo, env);
    const clock = { t: Date.now() };
    const w = makeWorld({
      envs: [env],
      threads: {
        [env.id]: [
          {
            id: "thr_a",
            status,
            queuedWork,
            archivedAt: null,
            updatedAt: clock.t - 60_000,
            parentThreadId: "thr_coord",
          },
        ],
      },
      clock,
    });
    await w.jan.run();
    w.clock.t += 16 * 60_000;
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 0, `${status}/${queuedWork}`);
    assert.equal(
      w.janitor.item(env.id)!.reason,
      reason,
      `${status}/${queuedWork}`,
    );
    assert.deepEqual(w.archivedCalls, []);
  }
});

test("a blocking non-cascade thread of the same env blocks the cascade (PLUG-185 M4)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const worker: ThreadSpec = {
    id: "thr_w",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  // a root chat in the same env — outside the workers-scope cascade,
  // but §15 cond 4 still counts it: active status blocks
  const chat: ThreadSpec = {
    id: "thr_chat",
    status: "active",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: null,
    originPluginId: null,
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [worker, chat] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "threads-active");
  // a queued message on the out-of-cascade thread also blocks
  chat.status = "idle";
  chat.queuedWork = "waiting";
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [worker, chat] },
    clock,
  });
  await w2.jan.run();
  w2.clock.t += 16 * 60_000;
  res = await w2.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w2.janitor.item(env.id)!.reason, "queued-work");
  // and a pending request reported by the thread-list field (no CLI
  // fallback needed)
  chat.queuedWork = "none";
  chat.hasPendingInteraction = true;
  const w3 = makeWorld({
    envs: [env],
    threads: { [env.id]: [worker, chat] },
    clock,
  });
  await w3.jan.run();
  w3.clock.t += 16 * 60_000;
  res = await w3.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w3.janitor.item(env.id)!.reason, "interactions-pending");
});

test("no /proc → process-unknown keeps the copy (PLUG-185 M5)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    hasProcessIn: async () => null,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "process-unknown");
});

test("cherry-equivalent branch with merge-only content is NOT «влита» (PLUG-185 L8)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // a side branch merged into bb/a with an extra resolution edit —
  // `git cherry` skips merge commits, so without the merge-tree guard
  // this content would be lost silently
  git(env.path, ["checkout", "-b", "bb/side"]);
  commitIn(env.path, "s.txt", "feat: side");
  git(env.path, ["checkout", env.branchName]);
  git(env.path, ["merge", "--no-ff", "--no-commit", "bb/side"]);
  writeFileSync(join(env.path, "m.txt"), "merge-only\n");
  git(env.path, ["add", "m.txt"]);
  git(env.path, ["commit", "-m", "merge: side + resolution edit"]);
  // origin/main gets patch-identical non-merge commits — every cherry
  // line is «-», yet merging bb/a still adds m.txt
  writeFileSync(join(repo, "w.txt"), "feat: work\n");
  writeFileSync(join(repo, "s.txt"), "feat: side\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: work + side (squashed)"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
  git(repo, ["rev-parse", "--verify", env.branchName]);
});

test("a failed git-dir probe keeps the copy — unfinished unknown (PLUG-185 L9)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const cmd: CmdRunner = {
    run: async (f, a, o) =>
      a.join(" ").includes("rev-parse --git-dir")
        ? fail("git-dir probe")
        : realCmd.run(f, a, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "unfinished-unknown");
});

test("a failed worktree list keeps the copy and skips the branch sweep (PLUG-185 L9)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["branch", "bb/gone"]); // merged orphan — would be swept
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const cmd: CmdRunner = {
    run: async (f, a, o) =>
      a.join(" ").includes("worktree list")
        ? fail("worktree list")
        : realCmd.run(f, a, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  // PLUG-202: without the list a nested worktree inside the copy is
  // unproven — the copy stays too, not only the orphan branch
  assert.equal(res.removedCopies, 0);
  assert.equal(res.kept["nested-unknown"], 1);
  assert.equal(res.orphanBranches, 0);
  assert.equal(res.removedBranches, 0);
  git(repo, ["rev-parse", "--verify", "bb/gone"]);
});

test("a failed unarchive on rollback is logged, not swallowed (PLUG-185 L9)", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const clock = { t: Date.now() };
  const rootT: ThreadSpec = {
    id: "thr_p",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  const childT: ThreadSpec = {
    ...rootT,
    id: "thr_c",
    parentThreadId: "thr_p",
  };
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [rootT], [envB.id]: [childT] },
    archiveFailFor: new Set(["thr_p"]),
    unarchiveFailFor: new Set(["thr_c"]),
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(
    w.warns.some((m) => m.includes("unarchive thr_c")),
    `warns: ${w.warns.join(" | ")}`,
  );
});

test("commits reachable only from the copy's HEAD reflog keep it (PLUG-185 L10)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // a commit on detached HEAD — unreachable from every ref, dies with
  // the copy
  git(env.path, ["checkout", "--detach", "HEAD"]);
  commitIn(env.path, "d.txt", "wip: detached");
  git(env.path, ["checkout", env.branchName]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "unpushed-commits");
});

test("envs of other hosts are skipped entirely (PLUG-185 L11)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const remote: EnvSpec = {
    id: "env_remote",
    path: "/nonexistent/remote-copy",
    branchName: "bb/remote",
    projectId: "proj_1",
    mergeBaseBranch: "origin/main",
    hostId: "host_other",
  };
  // without a local host id the remote env is processed and only earns
  // a bogus not-a-repo row
  const w0 = makeWorld({
    envs: [env, remote],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const r0 = await w0.jan.run();
  assert.equal(r0.kept["not-a-repo"], 1);
  // with the local host known the remote env never enters the list
  const w = makeWorld({
    envs: [env, remote],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    localHostId: "host_local",
  });
  const res = await w.jan.run();
  assert.equal(res.kept["not-a-repo"] ?? 0, 0);
  assert.equal(w.janitor.item("env_remote"), undefined);
});

test("the branch sweep honors excludeProjects (PLUG-185 L11)", async () => {
  const { repo, base } = makeRepo();
  // two merged orphan bb/ branches — one belongs to an excluded env
  git(repo, ["branch", "bb/exc", "main"]);
  git(repo, ["branch", "bb/free", "main"]);
  const env = addEnv(repo, base, "a");
  const excluded: EnvSpec = {
    id: "env_x",
    path: "/nonexistent/x",
    branchName: "bb/exc",
    projectId: "proj_x",
    mergeBaseBranch: "origin/main",
  };
  const w = makeWorld({
    envs: [env, excluded],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    config: CFG({ excludeProjects: ["proj_x"] }),
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 1);
  git(repo, ["rev-parse", "--verify", "bb/exc"]); // survived
  assert.throws(() => git(repo, ["rev-parse", "--verify", "bb/free"]));
});

test("--dry-run honors the disabled janitor's excludeProjects and scope (PLUG-185 L12)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work"); // unmerged
  const clock = { t: Date.now() };
  const stale: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    parentThreadId: "thr_coord",
  };
  // excluded → the dry-run does not even look at the env
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [stale] },
    clock,
    config: '{"enabled": false, "excludeProjects": ["proj_1"]}',
  });
  const res = await w.jan.run({ dryRun: true });
  assert.deepEqual(res.kept, {});
  assert.equal(res.reported.length, 0);
  // not excluded → the same disabled-config dry-run reports it
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [stale] },
    clock,
    config: '{"enabled": false, "abandonedAfter": "1d"}',
  });
  const res2 = await w2.jan.run({ dryRun: true });
  assert.equal(res2.reported.length, 1);
});

test("rescue fires with the janitor disabled or misconfigured (PLUG-185 B2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  for (const [tag, config] of [
    ["off", '{"enabled": false}'],
    ["bad", '{"enabled": true, "bogus": 1}'],
  ] as const) {
    const w = makeWorld({ envs: [env], threads: {}, config });
    await w.jan.onThreadArchived({
      id: `thr_${tag}`,
      environmentId: env.id,
      parentThreadId: "thr_coord",
    });
    git(repo, [
      "rev-parse",
      "--verify",
      `refs/orchestrator/rescue/thr_${tag}`,
    ]);
    assert.equal(w.sent.length, 1, tag);
  }
});

test("an incomplete or failed rescue tells the coordinator (PLUG-185 M7)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n"); // tracked edit
  writeFileSync(join(env.path, "n.txt"), "new\n"); // untracked
  // the untracked add fails → best-effort ref on `stash create`, flagged
  const partialCmd: CmdRunner = {
    run: async (f, a, o) =>
      a.includes("update-index") && a.includes("--add")
        ? fail("add")
        : realCmd.run(f, a, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: {},
    cmd: partialCmd,
  });
  await w.jan.onThreadArchived({
    id: "thr_p",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_p"]);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, /неполн/);
  // nothing at all could be snapshotted → a failure line, no ref
  const env2 = addEnv(repo, base, "b");
  writeFileSync(join(env2.path, "f.txt"), "dirty\n");
  const failCmd: CmdRunner = {
    run: async (f, a, o) =>
      a.includes("stash") || (a.includes("update-index") && a.includes("--add"))
        ? fail("boom")
        : realCmd.run(f, a, o),
  };
  const w2 = makeWorld({ envs: [env2], threads: {}, cmd: failCmd });
  await w2.jan.onThreadArchived({
    id: "thr_f",
    environmentId: env2.id,
    parentThreadId: "thr_coord",
  });
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_f"]),
  );
  assert.equal(w2.sent.length, 1);
  assert.match(w2.sent[0]!.text, /НЕ удался/);
});

// ── §16.4 r29: rescue on thread.deleted ──────────────────────────────

test("deleted executor with a dirty copy gets a rescue ref + «удалён» line", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({ envs: [env], threads: {} });
  await w.jan.onThreadDeleted({
    id: "thr_d",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_d"]);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, /удалён с несохранённой работой/);
  assert.doesNotMatch(w.sent[0]!.text, /заархивирован/);
});

test("archive → delete без правок: один ref, одна строка; с правкой: <id>-2 и <repo>-rescue-<id>-2", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({ envs: [env], threads: {} });
  const ev = {
    id: "thr_x",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  };
  await w.jan.onThreadArchived(ev);
  await w.jan.onThreadDeleted(ev);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_x"]);
  assert.throws(() =>
    git(repo, [
      "rev-parse",
      "--verify",
      "refs/orchestrator/rescue/thr_x-2",
    ]),
  );
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, /заархивирован/);
  // an edit between archive and delete → a second snapshot <id>-2
  writeFileSync(join(env.path, "f.txt"), "dirtier\n");
  writeFileSync(join(env.path, "m.txt"), "more\n");
  await w.jan.onThreadDeleted(ev);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_x-2"]);
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1]!.text, /удалён с несохранённой работой/);
  assert.match(w.sent[1]!.text, /refs\/orchestrator\/rescue\/thr_x-2/);
  // the restore directory carries -2 so it cannot collide with a
  // first snapshot already restored
  assert.match(w.sent[1]!.text, /-rescue-thr_x-2'/);
});

test("archive and delete racing → one ref, one line (per-thread queue)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({ envs: [env], threads: {} });
  const ev = {
    id: "thr_r",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  };
  await Promise.all([
    w.jan.onThreadArchived(ev),
    w.jan.onThreadDeleted(ev),
    w.jan.onThreadDeleted(ev),
  ]);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_r"]);
  assert.throws(() =>
    git(repo, [
      "rev-parse",
      "--verify",
      "refs/orchestrator/rescue/thr_r-2",
    ]),
  );
  assert.equal(w.sent.length, 1);
});

test("delete: silence on a shared env and a gone copy; foreign thread and clean copy do nothing", async () => {
  const { repo, base } = makeRepo();
  const shared = addEnv(repo, base, "s");
  writeFileSync(join(shared.path, "f.txt"), "dirty\n");
  const gone = addEnv(repo, base, "g");
  git(repo, ["worktree", "remove", "--force", gone.path]);
  const clean = addEnv(repo, base, "c");
  const t = Date.now();
  const w = makeWorld({
    envs: [shared, gone, clean],
    threads: {
      [shared.id]: [
        {
          id: "thr_del",
          status: "idle",
          archivedAt: null,
          deletedAt: t,
          updatedAt: t,
          parentThreadId: "thr_coord",
        },
        // another LIVE thread of the env — BB keeps a shared env,
        // so nothing is rescued
        { ...idle({ t }, shared.id), id: "thr_sib" },
      ],
    },
  });
  await w.jan.onThreadDeleted({
    id: "thr_del",
    environmentId: shared.id,
    parentThreadId: "thr_coord",
  });
  await w.jan.onThreadDeleted({
    id: "thr_g", // BB already freed the copy — journal only
    environmentId: gone.id,
    parentThreadId: "thr_coord",
  });
  await w.jan.onThreadDeleted({
    id: "thr_root", // root chat — not an executor
    environmentId: clean.id,
    parentThreadId: null,
    originPluginId: null,
  });
  await w.jan.onThreadDeleted({
    id: "thr_c", // clean copy — nothing to save
    environmentId: clean.id,
    parentThreadId: "thr_coord",
  });
  for (const id of ["thr_del", "thr_g", "thr_root", "thr_c"]) {
    assert.throws(() =>
      git(repo, ["rev-parse", "--verify", `refs/orchestrator/rescue/${id}`]),
    );
  }
  assert.equal(w.sent.length, 0);
});

test("archive of an active-phase env still rescues; an unproven thread list still rescues (r29 п.2)", async () => {
  const { repo, base } = makeRepo();
  // phase=active at the event — the turn may still run; rescue anyway
  const active = addEnv(repo, base, "a", {
    lifecycle: { phase: "active" },
  });
  writeFileSync(join(active.path, "f.txt"), "dirty\n");
  const t = Date.now();
  const w = makeWorld({
    envs: [active],
    threads: {
      [active.id]: [
        {
          id: "thr_a",
          status: "active",
          archivedAt: t,
          updatedAt: t,
          parentThreadId: "thr_coord",
        },
      ],
    },
  });
  await w.jan.onThreadArchived({
    id: "thr_a",
    environmentId: active.id,
    parentThreadId: "thr_coord",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_a"]);
  assert.equal(w.sent.length, 1);
  // «поля нет или ответ непонятен — спасать»: the env-thread list is
  // unproven, so the rescue runs rather than staying silent
  const env2 = addEnv(repo, base, "u");
  writeFileSync(join(env2.path, "f.txt"), "dirty\n");
  const w2 = makeWorld({
    envs: [env2],
    threads: {},
    onThreadListCall: () => {
      throw new Error("list broken");
    },
  });
  await w2.jan.onThreadDeleted({
    id: "thr_u",
    environmentId: env2.id,
    parentThreadId: "thr_coord",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_u"]);
  assert.equal(w2.sent.length, 1);
});

test("rescue ledger: every attempt recorded + `janitor report` shows it; deleted coordinator → journal + notified=0", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const t = Date.now();
  const w = makeWorld({
    envs: [env],
    threads: {},
    extraThreads: [
      {
        id: "thr_coord",
        status: "idle",
        archivedAt: null,
        updatedAt: t,
        environmentId: null,
        parentThreadId: null,
      },
    ],
  });
  await w.jan.onThreadDeleted({
    id: "thr_r",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const ref = "refs/orchestrator/rescue/thr_r";
  git(repo, ["rev-parse", "--verify", ref]);
  const rows = w.janitor.rescues();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.thread_id, "thr_r");
  assert.equal(rows[0]!.ref, ref);
  assert.equal(rows[0]!.reason, "удалён");
  assert.equal(rows[0]!.notified, 1);
  assert.ok(rows[0]!.repo_root);
  assert.equal(rows[0]!.error, null);
  const rep = await w.jan.report();
  assert.equal(rep.rescues.length, 1);
  assert.equal(rep.rescues[0]!.ref, ref);
  // coordinator deleted by the same cascade → warn + notified=0, the
  // saved ref stays findable in the ledger
  const env2 = addEnv(repo, base, "b");
  writeFileSync(join(env2.path, "f.txt"), "dirty\n");
  const w2 = makeWorld({ envs: [env2], threads: {} });
  await w2.jan.onThreadDeleted({
    id: "thr_orph",
    environmentId: env2.id,
    parentThreadId: "thr_coord",
  });
  const rows2 = w2.janitor.rescues();
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0]!.notified, 0);
  assert.equal(rows2[0]!.ref, "refs/orchestrator/rescue/thr_orph");
  assert.ok(
    w2.warns.some(
      (m) =>
        m.includes("thr_orph") &&
        m.includes("thr_coord") &&
        m.includes("rescue/thr_orph"),
    ),
    `expected a deleted-coordinator warn: ${w2.warns.join(" | ")}`,
  );
  const rep2 = await w2.jan.report();
  assert.equal(rep2.rescues.length, 1);
  assert.equal(rep2.rescues[0]!.notified, 0);
});

test("§18.1 (PLUG-247b): the ledger reason stays canonical («удалён») under the en catalog", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const t = Date.now();
  const w = makeWorld({
    envs: [env],
    threads: {},
    t: createT("en"),
    extraThreads: [
      {
        id: "thr_coord",
        status: "idle",
        archivedAt: null,
        updatedAt: t,
        environmentId: null,
        parentThreadId: null,
      },
    ],
  });
  await w.jan.onThreadDeleted({
    id: "thr_r",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const rows = w.janitor.rescues();
  assert.equal(rows.length, 1);
  // §7: the ledger value is a machine contract, never translated
  assert.equal(rows[0]!.reason, "удалён");
  // while the coordinator line and the journal go English
  assert.equal(w.sent.length, 1);
  assert.match(
    w.sent[0]!.text,
    /executor thr_r deleted with unsaved work/,
  );
});

test("a raced ref create: occupied by different content → <id>-2, by identical → silent (r29 п.4)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  // a competitor lands the base ref between our list and update-ref —
  // with DIFFERENT content, so the snapshot moves to <id>-2
  const other = git(repo, [
    "commit-tree",
    git(repo, ["write-tree"]),
    "-m",
    "other",
  ]);
  let armed = true;
  const raceCmd: CmdRunner = {
    run: async (f, a, o) => {
      const i = a.indexOf("update-ref");
      if (
        armed &&
        i >= 0 &&
        a[i + 1] === "refs/orchestrator/rescue/thr_o"
      ) {
        armed = false;
        await realCmd.run("git", [
          "-C",
          repo,
          "update-ref",
          "refs/orchestrator/rescue/thr_o",
          other,
        ]);
      }
      return realCmd.run(f, a, o);
    },
  };
  const w = makeWorld({ envs: [env], threads: {}, cmd: raceCmd });
  await w.jan.onThreadDeleted({
    id: "thr_o",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  assert.equal(git(repo, ["rev-parse", "refs/orchestrator/rescue/thr_o"]), other);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_o-2"]);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, /thr_o-2/);
  // the same race with IDENTICAL content (the competitor saved our
  // exact snapshot) — treated as done: no -2, no second line
  const env2 = addEnv(repo, base, "b");
  writeFileSync(join(env2.path, "f.txt"), "dirty\n");
  let armed2 = true;
  const raceCmd2: CmdRunner = {
    run: async (f, a, o) => {
      const i = a.indexOf("update-ref");
      if (
        armed2 &&
        i >= 0 &&
        a[i + 1] === "refs/orchestrator/rescue/thr_s"
      ) {
        armed2 = false;
        await realCmd.run("git", ["-C", repo, "update-ref", a[i + 1]!, a[i + 2]!]);
      }
      return realCmd.run(f, a, o);
    },
  };
  const w2 = makeWorld({ envs: [env2], threads: {}, cmd: raceCmd2 });
  await w2.jan.onThreadDeleted({
    id: "thr_s",
    environmentId: env2.id,
    parentThreadId: "thr_coord",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_s"]);
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_s-2"]),
  );
  assert.equal(w2.sent.length, 0);
});

test("a failed snapshot on delete → «НЕ удался» line carries the step (r29 п.5)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "f");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const failCmd: CmdRunner = {
    run: async (f, a, o) =>
      a.includes("stash") ? fail("boom") : realCmd.run(f, a, o),
  };
  const w = makeWorld({ envs: [env], threads: {}, cmd: failCmd });
  await w.jan.onThreadDeleted({
    id: "thr_f",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_f"]),
  );
  assert.equal(w.sent.length, 1);
  assert.match(
    w.sent[0]!.text,
    /удалён с несохранённой работой, снимок НЕ удался \(stash create: /,
  );
  const rows = w.janitor.rescues();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.ref, null);
  assert.match(rows[0]!.error ?? "", /stash create/);
});

test("a hole in ref numbers stays a hole — next ref is <id>-<maxN+1> (r29 п.3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  const w = makeWorld({ envs: [env], threads: {} });
  const ev = {
    id: "thr_g",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  };
  writeFileSync(join(env.path, "f.txt"), "v1\n");
  await w.jan.onThreadDeleted(ev);
  writeFileSync(join(env.path, "f.txt"), "v2\n");
  await w.jan.onThreadDeleted(ev);
  writeFileSync(join(env.path, "f.txt"), "v3\n");
  await w.jan.onThreadDeleted(ev);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_g-3"]);
  // -2 removed by hand: the freed number must NOT be reused — the п.3
  // comparison runs against the newest snapshot (-3), so the next
  // ref is -4
  git(repo, ["update-ref", "-d", "refs/orchestrator/rescue/thr_g-2"]);
  writeFileSync(join(env.path, "f.txt"), "v4\n");
  await w.jan.onThreadDeleted(ev);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_g-4"]);
  assert.throws(() =>
    git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_g-2"]),
  );
});

test("a neighbour missing archivedAt or a set deletedAt cannot prove live — rescue, not silence (r29 п.2)", async () => {
  const { repo, base } = makeRepo();
  const noField = addEnv(repo, base, "a");
  writeFileSync(join(noField.path, "f.txt"), "dirty\n");
  const deleted = addEnv(repo, base, "d");
  writeFileSync(join(deleted.path, "f.txt"), "dirty\n");
  const t = Date.now();
  const noArchivedAt = { ...idle({ t }, noField.id), id: "thr_sib1" };
  delete (noArchivedAt as { archivedAt?: number | null }).archivedAt;
  const w = makeWorld({
    envs: [noField, deleted],
    threads: {
      // an old-BB row without the field: «не в архиве» unproven → rescue
      [noField.id]: [noArchivedAt],
      // a soft-deleted neighbour still in the list → not live → rescue
      [deleted.id]: [{ ...idle({ t }, deleted.id), id: "thr_sib2", deletedAt: t }],
    },
  });
  await w.jan.onThreadDeleted({
    id: "thr_n1",
    environmentId: noField.id,
    parentThreadId: "thr_coord",
  });
  await w.jan.onThreadDeleted({
    id: "thr_n2",
    environmentId: deleted.id,
    parentThreadId: "thr_coord",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_n1"]);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_n2"]);
});

test("a soft-deleted coordinator still in the list counts as gone — warn + notified=0 (r29 п.6)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const t = Date.now();
  const w = makeWorld({
    envs: [env],
    threads: {},
    extraThreads: [
      {
        id: "thr_coord",
        status: "idle",
        archivedAt: null,
        deletedAt: t, // same liveness rule as the neighbour check
        updatedAt: t,
        environmentId: null,
        parentThreadId: null,
      },
    ],
  });
  await w.jan.onThreadDeleted({
    id: "thr_dc",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const rows = w.janitor.rescues();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.notified, 0);
  assert.ok(
    w.warns.some(
      (m) => m.includes("thr_dc") && m.includes("координатор thr_coord удалён"),
    ),
    `expected a deleted-coordinator warn: ${w.warns.join(" | ")}`,
  );
});

test("no coordinator anywhere — warn «координатор неизвестен» + notified=0 (r29 п.6)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({ envs: [env], threads: {} });
  await w.jan.onThreadDeleted({
    id: "thr_nc",
    environmentId: env.id,
    parentThreadId: null, // known executor (tasks child), no parent
    originPluginId: "tasks",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_nc"]);
  assert.equal(w.sent.length, 0);
  const rows = w.janitor.rescues();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.notified, 0);
  assert.ok(
    w.warns.some(
      (m) => m.includes("thr_nc") && m.includes("координатор неизвестен"),
    ),
    `expected an unknown-coordinator warn: ${w.warns.join(" | ")}`,
  );
});

test("the per-thread queue alone serializes rescues — a non-atomic update-ref would double the row (r29 п.4)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  // check-then-create update-ref: without the queue two racing
  // rescues both pass the empty check and both land → two lines, two
  // ledger rows. The queue makes the second one see the saved ref and
  // stay silent.
  const loose: CmdRunner = {
    run: async (f, a, o) => {
      const i = a.indexOf("update-ref");
      if (i >= 0 && a[i + 3] === "") {
        await new Promise((r) => setTimeout(r, 20));
        const probe = await realCmd.run(
          f,
          [...a.slice(0, i), "rev-parse", "--verify", "--quiet", a[i + 1]!],
          o,
        );
        if (probe.exitCode !== 0) {
          return realCmd.run(
            f,
            [...a.slice(0, i), "update-ref", a[i + 1]!, a[i + 2]!],
            o,
          );
        }
        return { exitCode: 1, stdout: "", stderr: "ref exists" };
      }
      return realCmd.run(f, a, o);
    },
  };
  const w = makeWorld({ envs: [env], threads: {}, cmd: loose });
  const ev = {
    id: "thr_q",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  };
  await Promise.all([w.jan.onThreadArchived(ev), w.jan.onThreadDeleted(ev)]);
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_q"]);
  assert.equal(w.sent.length, 1);
  assert.equal(w.janitor.rescues().length, 1);
});

// ── PLUG-188 review fixes ────────────────────────────────────────────

test("a commit-less rebase counts by the strict «Created from» formula — merged copy is removed (PLUG-195)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a"); // bb/a at the old origin tip
  // origin/main moves ahead; `git rebase origin/main` fast-forwards
  // bb/a — under the strict formula the foreign commits it lands on
  // count as own (no «rebase (finish) … onto» parsing, PLUG-195).
  commitIn(repo, "g.txt", "feat: ahead");
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["rebase", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("a rebase that replays commits counts them as own work (PLUG-188 B1)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  commitIn(repo, "g.txt", "feat: ahead"); // origin moves ahead
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["rebase", "origin/main"]); // replays feat: work on top
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
});

test("cascade member without an env still faces cond 4 — an active child blocks the archive (PLUG-188 B2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const root: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  // a child thread with NO environment of its own — BB still archives
  // it together with the root, so its state must be verified (P3)
  const kid: ThreadSpec = {
    id: "thr_kid",
    status: "active",
    queuedWork: "waiting",
    hasPendingInteraction: false,
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    environmentId: null,
    parentThreadId: "thr_a",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [root] },
    extraThreads: [kid],
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "threads-active");
  // the same env-less child, quiescent — archives with the parent
  kid.status = "idle";
  kid.queuedWork = "none";
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [root] },
    extraThreads: [kid],
    clock,
  });
  await w2.jan.run();
  w2.clock.t += 16 * 60_000;
  const res2 = await w2.jan.run();
  assert.equal(res2.removedCopies, 1);
  assert.deepEqual(w2.archivedCalls.sort(), ["thr_a", "thr_kid"].sort());
});

test("an unpublished pre-amend version keeps the copy — it is not on origin (PLUG-192 §16.3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // the amend changes the content, so the pre-amend commit's patch
  // never lands on origin — the copy cannot be proven loss-free and
  // stays («старая версия до amend, которой нет на origin»)
  writeFileSync(join(env.path, "w.txt"), "feat: work v2\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "--amend", "-m", "feat: work v2"]);
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 30 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.reason, "abandoned-unpushed");
  assert.equal(w.janitor.item(env.id)!.state, "reported");
});

test("a pre-amend version whose patch reached origin is patch-equivalent — copy is removed (PLUG-192)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // a message-only amend: the discarded commit's diff is identical to
  // the amended one that reaches origin — patch-id equivalence holds
  git(env.path, ["commit", "--amend", "-m", "feat: work (v2 msg)"]);
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("a real detached commit keeps a fresh copy and reports an abandoned one (PLUG-188 M3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  git(env.path, ["checkout", "--detach", "HEAD"]);
  commitIn(env.path, "d.txt", "wip: detached");
  git(env.path, ["checkout", env.branchName]);
  const clock = { t: Date.now() };
  // abandoned thread → «брошено» report, not a silent keep
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run(); // first pass only starts the merged-streak
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.reason, "abandoned-unpushed");
  assert.equal(w.janitor.item(env.id)!.state, "reported");
  // a fresh thread instead → kept, no report
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w2.jan.run();
  w2.clock.t += 16 * 60_000;
  const res2 = await w2.jan.run();
  assert.equal(res2.reported.length, 0);
  assert.equal(w2.janitor.item(env.id)!.reason, "unpushed-commits");
});

test("the whole HEAD reflog is scanned — a detached commit past the first 500 entries still counts (PLUG-188 L5)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // an orphan commit object nobody references — with a file origin
  // lacks (an empty-diff commit would be content-equal, not lost)
  writeFileSync(join(repo, "detached.txt"), "wip\n");
  git(repo, ["add", "detached.txt"]);
  const orphan = git(repo, [
    "commit-tree",
    git(repo, ["write-tree"]),
    "-p",
    "HEAD",
    "-m",
    "wip: ancient detached",
  ]);
  git(repo, ["reset", "-q", "HEAD"]);
  rmSync(join(repo, "detached.txt"));
  const head = git(repo, ["rev-parse", "HEAD"]);
  // 600 newest reflog lines are non-commit noise; the detached commit
  // sits in the 601st (oldest) position — a 500-entry slice would miss it
  const lines = [
    ...Array.from({ length: 600 }, () => head),
    orphan,
  ];
  const reflogCmd: CmdRunner = {
    run: async (f, a, o) =>
      a[2] === "log" && a[3] === "-g" && a[5] === "HEAD"
        ? ok(lines.join("\n") + "\n")
        : realCmd.run(f, a, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: reflogCmd,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "unpushed-commits");
});

test("a thread that comes alive between the snapshot and the archive re-check keeps the copy (PLUG-188 M4)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const t1: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  // the second `thread list` — the pre-archive re-read — sees it active
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [t1] },
    clock,
    onThreadListCall: (n) => {
      if (n >= 5) t1.status = "active";
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "threads-active");
});

test("a copy dirtied between the snapshot and the archive re-check is kept (PLUG-188 M4)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    onThreadListCall: (n) => {
      // dirtied after the run-start git status, before the archive
      // (calls 5-6 are the pre-archive re-read, PLUG-213 numbering)
      if (n >= 5) writeFileSync(join(env.path, "late.txt"), "x\n");
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "dirty");
});

test("a cascade member spawned between the snapshot and the re-read is checked and archived too (PLUG-188 M4)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const root: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  const kid: ThreadSpec = {
    id: "thr_late",
    status: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    environmentId: env.id,
    parentThreadId: "thr_a",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [root] },
    clock,
    onThreadListCall: (n) => {
      if (n >= 5) w.threadSpecs[env.id] = [root, kid];
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w.archivedCalls.sort(), ["thr_a", "thr_late"].sort());
});

test("--dry-run writes nothing and sends nothing (PLUG-192 M3)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work"); // never merged
  const clock = { t: Date.now() };
  const stale: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    parentThreadId: "thr_coord",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [stale] },
    clock,
    config: CFG({ mode: "report" }),
  });
  const d = w.store.insert({
    taskKey: "PLUG-9d",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  const res = await w.jan.run({ dryRun: true });
  // the preview still reports abandoned copies in its output…
  assert.equal(res.reported.length, 1);
  // …but §15 «--dry-run ничего не пишет и ничего не отправляет»: no
  // coordinator message, no janitor_meta marks, no item rows, no run row
  assert.equal(w.sent.length, 0);
  assert.equal(w.janitor.meta("dailyNotify:thr_coord"), undefined);
  assert.equal(w.janitor.meta("announcedAbandoned"), undefined);
  assert.equal(w.janitor.meta("repoRoots"), undefined);
  assert.equal(w.janitor.item(env.id), undefined);
  assert.equal(w.janitor.latestRun(), undefined);
  assert.equal(res.removedCopies, 0);
});

test("a branch checked out in a copy whose directory is already gone is NOT «open» (PLUG-188 L7)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  // BB deleted the copy's directory but left the worktree entry — the
  // branch shows in `worktree list` as prunable yet must not block
  // the sweep
  const stalePath = join(base, "envs", "stale");
  git(repo, ["worktree", "add", stalePath, "-b", "bb/stale"]);
  rmSync(stalePath, { recursive: true, force: true });
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.orphanBranches, 1);
  assert.equal(res.removedBranches, 1);
  assert.throws(() => git(repo, ["rev-parse", "--verify", "bb/stale"]));
});

test("an env that leaves «брошено» drops out of announcedAbandoned and is re-announced later (PLUG-188 L8)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work"); // never merged
  const clock = { t: Date.now() };
  const thread: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    parentThreadId: "thr_coord",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [thread] },
    clock,
  });
  const d = w.store.insert({
    taskKey: "PLUG-9e",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  await w.jan.run();
  assert.equal(w.sent.length, 1);
  assert.match(
    w.janitor.meta("announcedAbandoned") ?? "",
    new RegExp(env.id),
  );
  // the env stops being abandoned — the announced list forgets it
  thread.updatedAt = clock.t;
  await w.jan.run();
  assert.ok(
    !(w.janitor.meta("announcedAbandoned") ?? "").includes(env.id),
  );
  // abandoned again → announced again (past the daily watermark)
  thread.updatedAt = clock.t - 2 * 24 * 60 * 60_000;
  w.clock.t += 25 * 60 * 60_000;
  await w.jan.run();
  assert.equal(w.sent.length, 2);
});

test("probe B: a commit discarded by reset --hard keeps the copy — reflog still holds it (PLUG-192 B1)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: unique work"); // never pushed
  // the commit survives only in the copy's reflogs — deleting the copy
  // would lose it
  git(env.path, ["reset", "--hard", "HEAD~1"]);
  const clock = { t: Date.now() };
  // abandoned thread → «брошено» report, not a silent removal
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.reason, "abandoned-unpushed");
  assert.equal(w.janitor.item(env.id)!.state, "reported");
  // fresh thread → simply kept, no report
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w2.jan.run();
  w2.clock.t += 16 * 60_000;
  const res2 = await w2.jan.run();
  assert.equal(res2.removedCopies, 0);
  assert.equal(res2.reported.length, 0);
});

test("probe A: two rebases of published work — every reflog commit is on origin, copy is removed (PLUG-192 M2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  git(env.path, ["push", "-u", "origin", env.branchName]); // v1 published
  // two upstream moves + two rebases — the pre-rebase versions are
  // already on origin, so nothing is lost
  commitIn(repo, "g.txt", "feat: ahead1");
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["rebase", "origin/main"]);
  git(env.path, ["push", "-f", "origin", env.branchName]); // v2 published
  commitIn(repo, "h.txt", "feat: ahead2");
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["rebase", "origin/main"]);
  git(env.path, ["push", "-f", "origin", env.branchName]); // v3 published
  git(repo, ["merge", "--no-ff", "--no-edit", env.branchName]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(res.reported.length, 0);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("announcedAbandoned survives a transient run failure — no re-announce (PLUG-192 M4)", async () => {
  const { repo, base, origin } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work"); // never merged
  const clock = { t: Date.now() };
  const stale: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    parentThreadId: "thr_coord",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [stale] },
    clock,
  });
  const d = w.store.insert({
    taskKey: "PLUG-9f",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  await w.jan.run();
  assert.equal(w.sent.length, 1);
  assert.match(w.janitor.meta("announcedAbandoned") ?? "", new RegExp(env.id));
  // a transient fetch failure: the env is not evaluated this run, but
  // it must NOT drop out of the announced list
  git(repo, ["remote", "set-url", "origin", join(base, "gone.git")]);
  const res = await w.jan.run();
  assert.equal(res.reported.length, 0);
  assert.equal(res.kept["fetch-failed"], 1);
  assert.match(w.janitor.meta("announcedAbandoned") ?? "", new RegExp(env.id));
  // fetch recovers — the env is reported again but stays announced:
  // no second message, even past the daily watermark
  git(repo, ["remote", "set-url", "origin", origin]);
  w.clock.t += 25 * 60 * 60_000;
  const res2 = await w.jan.run();
  assert.equal(res2.reported.length, 1);
  assert.equal(w.sent.length, 1);
});

test("a copy whose HEAD moved between the snapshot and the archive is kept — head-changed (PLUG-192 L5)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    onThreadListCall: (n) => {
      // a commit lands after the run-start HEAD snapshot, on the
      // pre-archive re-read (list calls are cumulative across runs;
      // each sweep is two paged passes since PLUG-213: run 1 → #1-2,
      // run 2 → #3-4 start, #5-6 re-read) — the archive must be
      // cancelled
      if (n >= 5 && !existsSync(join(env.path, "late.txt"))) {
        commitIn(env.path, "late.txt", "feat: late");
      }
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "head-changed");
});

test("an env thread created mid-run outside the cascade keeps the copy — fresh-graph remaining (PLUG-192 L6)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const root: ThreadSpec = {
    id: "thr_a",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  };
  // appears between the snapshot and the archive: not a cascade member
  // (no parent, not a dispatch thread) but it holds the same copy
  const late: ThreadSpec = {
    id: "thr_late",
    status: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    environmentId: env.id,
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [root] },
    clock,
    onThreadListCall: (n) => {
      // calls 5-6 are run 2's pre-archive re-read (two paged passes
      // per sweep, PLUG-213) — `late` is invisible to the run-start
      // snapshot and appears only in the fresh graph
      if (n >= 5) w.threadSpecs[env.id] = [root, late];
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, ["thr_a"]);
  assert.equal(w.janitor.item(env.id)!.reason, "threads-remaining");
});

test("an unreadable HEAD reflog keeps the copy — unpushed-unknown (PLUG-192)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const reflogFail: CmdRunner = {
    run: async (f, a, o) =>
      a[2] === "log" && a[3] === "-g" && a[5] === "HEAD"
        ? fail("reflog gone")
        : realCmd.run(f, a, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: reflogFail,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "unpushed-unknown");
});

test("PROBE1: a reset-orphan in a copy-less bb/ branch's own reflog keeps it (PLUG-195)", async () => {
  const { repo, base } = makeRepo();
  // bb/o: commit U, then reset --hard — the tip is merged, but U lives
  // only in the branch reflog that `branch -D` would erase
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "u.txt"), "unpushed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: unpushed"]);
  const u = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["reset", "--hard", "HEAD~1"]);
  git(repo, ["checkout", "main"]);
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.orphanBranches, 0);
  assert.equal(res.kept["branch-unpushed"], 1);
  assert.equal(
    git(repo, ["rev-parse", "bb/o"]),
    git(repo, ["rev-parse", "main"]),
  );
  // U is still reachable from the branch reflog
  assert.ok(
    git(repo, ["log", "-g", "--format=%H", "refs/heads/bb/o"]).includes(u),
  );
});

test("a branch-unpushed orphan idle over abandonedAfter is reported (PLUG-195)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "u.txt"), "unpushed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: unpushed"]);
  git(repo, ["reset", "--hard", "HEAD~1"]);
  git(repo, ["checkout", "main"]);
  // age the branch reflog past abandonedAfter (1d in CFG)
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(join(repo, ".git", "logs", "refs", "heads", "bb", "o"), stale, stale);
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.kept["branch-unpushed"], 1);
  const item = res.reported.find((r) => r.branch === "bb/o");
  assert.ok(item);
  const key = `branch:${git(env.path, ["rev-parse", "--git-common-dir"])}:bb/o`;
  assert.equal(item.envId, key);
  assert.equal(item.reason, "branch-unpushed");
  assert.equal(w.janitor.item(key)!.state, "reported");
  // when the orphan commit is published the branch becomes sweepable
  // again and the «брошено» row closes
  const u = git(repo, ["rev-parse", "bb/o@{1}"]);
  git(repo, ["merge", "--ff-only", u]);
  git(repo, ["push", "origin", "main"]);
  const res2 = await w.jan.run();
  assert.equal(res2.removedBranches, 1);
  assert.equal(w.janitor.item(key)!.state, "removed");
  assert.throws(() => git(repo, ["rev-parse", "--verify", "bb/o"]));
});

test("U2: a squash of two or more commits stays — reported «содержимое совпадает с целью» (PLUG-201/250)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w1.txt", "feat: part 1");
  commitIn(env.path, "w2.txt", "feat: part 2");
  // a single squash commit on main holds both changes — no commit of
  // bb/a is patch-equivalent (`git cherry` says «+»), so the copy is
  // never «влита»; every file the branch changed sits on main at the
  // branch's version — the report flag says so, removal stays off
  // the table (§16.3: ancestry + patch-id --verbatim decide)
  writeFileSync(join(repo, "w1.txt"), "feat: part 1\n");
  writeFileSync(join(repo, "w2.txt"), "feat: part 2\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: squashed both parts"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  const item = res.reported.find((r) => r.envId === env.id);
  assert.ok(item);
  assert.equal(item.reason, "content-on-target");
  assert.equal(w.janitor.item(env.id)!.state, "reported");
  git(repo, ["rev-parse", "--verify", env.branchName]);
});

test("a commit rebuilt on merge (`git cherry` «+», identical code) — «содержимое совпадает с целью» flag (PLUG-250)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // the merge on main rebuilt the commit — different sha and patch
  // (a README hunk came along), `git cherry` stays «+», but every
  // file the branch changed matches its version on main: the copy is
  // flagged for a manual check, never removed (§16.3)
  writeFileSync(join(repo, "w.txt"), "feat: work\n");
  writeFileSync(join(repo, "README.md"), "release notes\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: work (rebuilt)"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  const item = res.reported.find((r) => r.envId === env.id);
  assert.ok(item);
  assert.equal(item.reason, "content-on-target");
});

test("a patch differing only in whitespace (`git cherry` «-», verbatim misses) — «содержимое совпадает с целью» flag (PLUG-250)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "w.txt"), "line\n  indented\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: work"]);
  // the same patch with a different indent — «-» to cherry's
  // --stable patch-id, a miss to --verbatim; the blobs differ too,
  // so only the cherry sign flags this copy
  writeFileSync(join(repo, "w.txt"), "line\n    indented\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: work"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  const item = res.reported.find((r) => r.envId === env.id);
  assert.ok(item);
  assert.equal(item.reason, "content-on-target");
});

test("a rename keeps the deleted old name on the checklist — no content flag (--no-renames, PLUG-250 r2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  git(env.path, ["mv", "f.txt", "g.txt"]);
  git(env.path, ["commit", "-m", "refactor: rename f to g"]);
  // the target has g.txt at the branch's version but keeps f.txt —
  // with rename detection on, the changed-file list holds only g.txt
  // and the un-checked deletion of f.txt fakes «content matches»
  writeFileSync(join(repo, "g.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: add g"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("a pathspec-magic name («:/x») is checked literally — no content flag (--literal-pathspecs, PLUG-250 r2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  // a directory literally named «:» — «:/x» is valid pathspec magic
  // («from the root, path x») and would silently check the wrong file
  mkdirSync(join(env.path, ":"));
  writeFileSync(join(env.path, ":", "x"), "magic\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: oddly named file"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("a file deleted on the target never flags — no content match (PLUG-250 r2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "branch version\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: branch edits f"]);
  // the target dropped the file — it cannot sit there «at the
  // branch's version»
  git(repo, ["rm", "-q", "f.txt"]);
  git(repo, ["commit", "-m", "chore: drop f"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("a partial squash keeps no flag — only part of the content is on the target (PLUG-250 r2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w1.txt", "feat: part 1");
  commitIn(env.path, "w2.txt", "feat: part 2");
  // the squash on main holds only part 1 — w2.txt is not on the
  // target at the branch's version (it is not there at all)
  writeFileSync(join(repo, "w1.txt"), "feat: part 1\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: squashed part 1 only"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("a binary file the target holds differently never flags (PLUG-250 r2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: add bin"]);
  writeFileSync(join(repo, "bin.dat"), Buffer.from([9, 8, 7, 6, 5]));
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: add bin"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("the target moving ahead on the same file keeps no flag (PLUG-250 r2)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: branch edits");
  // both sides touched w.txt — the target's version is not the
  // branch's
  writeFileSync(join(repo, "w.txt"), "target ahead\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: target edits w"]);
  git(repo, ["push", "origin", "main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("PROBE3: a commit + reset between the snapshot and the archive keeps the copy (PLUG-195)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    onThreadListCall: (n) => {
      // call #5 is run 2's pre-archive re-read (two paged passes per
      // sweep, PLUG-213): a process commits and resets right before
      // the archive — HEAD is unchanged and the tree stays clean, but
      // the reflog now holds an unpublished commit that would die
      // with the copy
      if (n === 5) {
        commitIn(env.path, "late.txt", "wip: late unpushed");
        git(env.path, ["reset", "--hard", "HEAD~1"]);
      }
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "unpushed-commits");
});

test("a pull-merge entry does not hide own commits — strict «Created from» count (PLUG-195)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // origin/main moves ahead; `git pull` writes «pull origin main:
  // Merge made by the 'ort' strategy.» — a reflog record the old
  // type-parser mistook for a commit-less move (own commits = 0)
  commitIn(repo, "g.txt", "feat: ahead");
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["pull", "--no-rebase", "--no-edit", "origin", "main"]);
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(env.id)!.state, "removed");
});

test("PX1: a commit + its revert nets to origin — the commit itself never reached it, copy stays (PLUG-197)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "a.txt", "feat: A");
  const a = git(env.path, ["rev-parse", "HEAD"]);
  // «A + revert A» leaves the tip tree equal to origin — the tip
  // merges as a no-op, so the copy gets the «похоже, влито squash»
  // report flag, but A's content never reached origin and the copy
  // is never deleted (PLUG-201)
  git(env.path, ["revert", "--no-edit", "HEAD"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.reason, "squash-suspect");
  // A survives only in the copy's reflogs — it must be found there
  assert.ok(
    git(env.path, ["log", "-g", "--format=%H", "HEAD"]).includes(a),
  );
  // the branch is still checked out in the copy — it stays too
  git(repo, ["rev-parse", "--verify", env.branchName]);
});

test("PX2: the same on a detached HEAD — the branch has no own commits, the idle copy stays (PLUG-197)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  git(env.path, ["checkout", "--detach"]);
  commitIn(env.path, "a.txt", "feat: A");
  const a = git(env.path, ["rev-parse", "HEAD"]);
  git(env.path, ["revert", "--no-edit", "HEAD"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "squash-suspect");
  assert.ok(
    git(env.path, ["log", "-g", "--format=%H", "HEAD"]).includes(a),
  );
});

test("PX3: a merge that discarded its own change (-X theirs) keeps the copy (PLUG-197)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "base\nmine\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: A edits f.txt"]);
  const a = git(env.path, ["rev-parse", "HEAD"]);
  // origin moves ahead with a conflicting f.txt; the merge resolves
  // 100% «theirs», so the tip tree equals origin — but A's content is
  // on origin nowhere
  writeFileSync(join(repo, "f.txt"), "base\norigin\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: origin edits f.txt"]);
  git(repo, ["push", "origin", "main"]);
  git(env.path, ["fetch", "origin"]);
  git(env.path, ["merge", "-X", "theirs", "--no-edit", "origin/main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "squash-suspect");
  assert.ok(
    git(env.path, ["log", "-g", "--format=%H", "HEAD"]).includes(a),
  );
});

test("PX4: a copy-less bb/ branch with «A + revert A» is not deleted (PLUG-197)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "o.txt"), "unpushed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: A"]);
  const a = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["revert", "--no-edit", "HEAD"]);
  git(repo, ["checkout", "main"]);
  // age the branch reflog past abandonedAfter — «брошено», not delete
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(join(repo, ".git", "logs", "refs", "heads", "bb", "o"), stale, stale);
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-unpushed"], 1);
  const key = `branch:${git(env.path, ["rev-parse", "--git-common-dir"])}:bb/o`;
  const item = res.reported.find((r) => r.envId === key);
  assert.ok(item);
  assert.equal(item.reason, "branch-unpushed");
  git(repo, ["rev-parse", "--verify", "bb/o"]);
  assert.ok(
    git(repo, ["log", "-g", "--format=%H", "refs/heads/bb/o"]).includes(a),
  );
});

test("a squash that rewrote an earlier commit keeps the copy — «брошено» when idle (PLUG-197)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "s.txt", "feat: v1");
  const a = git(env.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(env.path, "s.txt"), "feat: v2\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: v2 rewrites v1"]);
  // the squash on origin holds only the final content: the tip's
  // files match the target («содержимое совпадает с целью» — report
  // flag), but A's own content never reached origin and the copy is
  // never deleted
  writeFileSync(join(repo, "s.txt"), "feat: v2\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: squashed v2 only"]);
  git(repo, ["push", "origin", "main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "content-on-target");
  assert.ok(
    git(env.path, ["log", "-g", "--format=%H", "HEAD"]).includes(a),
  );
});

test("PX5: one repo never closes another repo's «брошено» branch row — key is branch:<commonDir>:<name> (PLUG-197)", async () => {
  const r1 = makeRepo();
  const r2 = makeRepo();
  // repo1: abandoned unpushed orphan bb/o (reset-orphan, aged reflog)
  git(r1.repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(r1.repo, "u.txt"), "unpushed\n");
  git(r1.repo, ["add", "."]);
  git(r1.repo, ["commit", "-m", "feat: unpushed"]);
  git(r1.repo, ["reset", "--hard", "HEAD~1"]);
  git(r1.repo, ["checkout", "main"]);
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(
    join(r1.repo, ".git", "logs", "refs", "heads", "bb", "o"),
    stale,
    stale,
  );
  const e1 = addEnv(r1.repo, r1.base, "a");
  const e2 = addEnv(r2.repo, r2.base, "b");
  const w = makeWorld({
    envs: [e1, e2], // repo1 first — its row must survive repo2's sweep
    threads: {
      [e1.id]: [idle({ t: Date.now() }, e1.id)],
      [e2.id]: [idle({ t: Date.now() }, e2.id)],
    },
  });
  const res = await w.jan.run();
  const c1 = git(e1.path, ["rev-parse", "--git-common-dir"]);
  const key = `branch:${c1}:bb/o`;
  // old key `branch:bb/o` was closed by repo2's pass (no bb/o there)
  assert.equal(w.janitor.item(key)!.state, "reported");
  const item = res.reported.find((r) => r.envId === key);
  assert.ok(item);
  assert.equal(item.branch, "bb/o");
  // a namesake in another repo gets its own row, not a collision
  const key2 = `branch:${git(e2.path, ["rev-parse", "--git-common-dir"])}:bb/o`;
  assert.notEqual(key, key2);
});

test("PX6: an announced abandoned branch survives a fetch-failed run — no repeat message (PLUG-197)", async () => {
  const { repo, base, origin } = makeRepo();
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "u.txt"), "unpushed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: unpushed"]);
  git(repo, ["reset", "--hard", "HEAD~1"]);
  git(repo, ["checkout", "main"]);
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(join(repo, ".git", "logs", "refs", "heads", "bb", "o"), stale, stale);
  const env = addEnv(repo, base, "a");
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
    clock,
  });
  const key = `branch:${git(env.path, ["rev-parse", "--git-common-dir"])}:bb/o`;
  // attribution for the daily message: the row's thread → delegation
  w.janitor.upsertItem(key, { threadId: "thr_a", state: "kept" }, clock.t);
  const d = w.store.insert({
    taskKey: "PLUG-197",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  await w.jan.run();
  assert.equal(w.sent.length, 1);
  assert.match(w.janitor.meta("announcedAbandoned") ?? "", new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // fetch down: the repo is not swept — the branch row is unproven
  // this run and must stay announced
  git(repo, ["remote", "set-url", "origin", join(base, "gone.git")]);
  const res2 = await w.jan.run();
  assert.equal(res2.reported.length, 0);
  assert.match(w.janitor.meta("announcedAbandoned") ?? "", /bb\/o/);
  // fetch back, past the daily watermark: reported again, but no
  // second message — the announcement never dropped
  git(repo, ["remote", "set-url", "origin", origin]);
  w.clock.t += 25 * 60 * 60_000;
  const res3 = await w.jan.run();
  assert.equal(res3.reported.filter((r) => r.envId === key).length, 1);
  assert.equal(w.sent.length, 1);
});

test("a process entering the copy between the snapshot and the archive keeps it (PLUG-197)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  let calls = 0;
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    // run 1 stops at the afterMerge gate before the probe; call 1 —
    // run-2 snapshot, call 2 — the pre-archive re-check: a process
    // cd'ed in meanwhile
    hasProcessIn: async () => ++calls > 1,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(env.id)!.reason, "process-inside");
});

test("Q1: after reflog expiry «A + revert A» still keeps the copy — ancestors count (PLUG-198)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "a.txt", "feat: A");
  const a = git(env.path, ["rev-parse", "HEAD"]);
  git(env.path, ["revert", "--no-edit", "HEAD"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  // while the reflog still names A the verdict is already reported —
  // the tip nets to origin, so the flag is «похоже, влито squash»
  let res = await w.jan.run();
  assert.equal(res.reported[0]!.reason, "squash-suspect");
  // `gc.reflogExpire` (90d) erases every position — A is reachable
  // only as an ancestor of the tip; it must still block removal
  git(env.path, ["reflog", "expire", "--expire=now", "--all"]);
  // the «reported» row keeps firstSeenAt (PLUG-199) — no merged-wait ↔
  // reported streak flip; the verdict itself is unchanged
  w.clock.t += 16 * 60_000;
  res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  w.clock.t += 16 * 60_000;
  res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "squash-suspect");
  assert.equal(res.removedBranches, 0);
  git(repo, ["rev-parse", "--verify", env.branchName]);
  assert.ok(git(env.path, ["rev-list", "HEAD"]).includes(a));
});

test("Q2: a copy-less bb/ branch without a reflog — «A + revert A» is not deleted (PLUG-198)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "o.txt"), "unpushed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: A"]);
  git(repo, ["revert", "--no-edit", "HEAD"]);
  git(repo, ["checkout", "main"]);
  // no reflog at all — the tip itself must stand in as a position
  git(repo, ["reflog", "expire", "--expire=now", "refs/heads/bb/o"]);
  rmSync(join(repo, ".git", "logs", "refs", "heads", "bb", "o"), {
    force: true,
  });
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-unpushed"], 1);
  git(repo, ["rev-parse", "--verify", "bb/o"]);
});

test("Q3: commits pulled --ff-only from a third clone keep the copy (PLUG-198)", async () => {
  const { repo, base, origin } = makeRepo();
  const env = addEnv(repo, base, "a");
  // a third clone holds X1 + «revert X1»; the copy fast-forwards to it —
  // the HEAD reflog records only the landing tip, X1 is never a
  // position, only an ancestor
  const clone = join(base, "clone3");
  execFileSync("git", ["clone", "-q", origin, clone]);
  git(clone, ["config", "user.name", "Agent"]);
  git(clone, ["config", "user.email", "agent@x.io"]);
  // bare origin's HEAD is not main — the clone checks nothing out;
  // base the work on the fetched origin/main so ff is possible
  git(clone, ["checkout", "-b", "main", "origin/main"]);
  const cbranch = git(clone, ["symbolic-ref", "--short", "-q", "HEAD"]);
  commitIn(clone, "x.txt", "feat: X1");
  const x1 = git(clone, ["rev-parse", "HEAD"]);
  git(clone, ["revert", "--no-edit", "HEAD"]);
  git(env.path, ["pull", "--ff-only", clone, cbranch]);
  rmSync(clone, { recursive: true, force: true });
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "squash-suspect");
  // X1 lives only on bb/a — the branch must stay too
  assert.equal(res.removedBranches, 0);
  assert.ok(git(env.path, ["rev-list", env.branchName]).includes(x1));
});

test("Q4: an empty commit has no content — the copy stays (PLUG-198)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  git(env.path, ["commit", "--allow-empty", "-m", "chore: empty"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  // an empty commit merges as a no-op — the tip is merge-tree equal,
  // so the copy gets the «похоже, влито squash» flag; an empty
  // commit is safe only as an ancestor, so it is never deleted
  assert.equal(res.reported[0]!.reason, "squash-suspect");
});

// ── PLUG-199 ─────────────────────────────────────────────────────────

test("M1: a merge driver from repo config cannot fake the content sign — the copy stays (PLUG-199)", async () => {
  const { repo, base } = makeRepo();
  // `db.yml merge=ours` + a silent `true` driver: merge-tree reproduces
  // the target tree for ANY commit touching db.yml — the content sign
  // must run with every configured driver disabled
  writeFileSync(join(repo, ".gitattributes"), "db.yml merge=ours\n");
  writeFileSync(join(repo, "db.yml"), "db: base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: attrs + db"]);
  git(repo, ["push", "origin", "main"]);
  git(repo, ["config", "merge.ours.driver", "true"]);
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "db.yml"), "db: local\n");
  git(env.path, ["add", "db.yml"]);
  git(env.path, ["commit", "-m", "feat: A edits db.yml"]);
  const a = git(env.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "db.yml"), "db: origin\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: origin edits db.yml"]);
  git(repo, ["push", "origin", "main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.archivedCalls.length, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-unmerged");
  // A is on no remote branch — a removal would have lost it
  assert.ok(!git(repo, ["branch", "-r", "--contains", a]).includes(a));
});

test("M1b: the same driver cannot fake a copy-less bb/ branch's safety — it stays (PLUG-199)", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, ".gitattributes"), "db.yml merge=ours\n");
  writeFileSync(join(repo, "db.yml"), "db: base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: attrs + db"]);
  git(repo, ["config", "merge.ours.driver", "true"]);
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "db.yml"), "db: local\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: A"]);
  git(repo, ["checkout", "main"]);
  writeFileSync(join(repo, "db.yml"), "db: origin\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: origin db"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  git(repo, ["rev-parse", "--verify", "bb/o"]);
});

test("S1: a copy with a submodule is never removed — its objects live in the copy (PLUG-199)", async () => {
  const { repo, base } = makeRepo();
  const subSrc = join(base, "subsrc");
  execFileSync("git", ["init", "-q", "-b", "main", subSrc]);
  git(subSrc, ["config", "user.name", "Agent"]);
  git(subSrc, ["config", "user.email", "agent@x.io"]);
  writeFileSync(join(subSrc, "s.txt"), "s\n");
  git(subSrc, ["add", "."]);
  git(subSrc, ["commit", "-qm", "feat: sub"]);
  const env = addEnv(repo, base, "a");
  git(env.path, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    subSrc,
    "sub",
  ]);
  git(env.path, ["commit", "-qm", "feat: add submodule"]);
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.archivedCalls.length, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-submodules");
});

test("P4: a patch-equivalent commit clears «ничего не теряется» even with merges in history (PLUG-199)", async () => {
  const { repo, base } = makeRepo();
  // a --no-ff merge in origin's history — a bare rev-list walk used to
  // find it and disable the patch-id sign entirely
  git(repo, ["checkout", "-b", "side"]);
  commitIn(repo, "side.txt", "feat: side");
  git(repo, ["checkout", "main"]);
  commitIn(repo, "m.txt", "feat: main work");
  git(repo, ["merge", "--no-ff", "-m", "merge: side", "side"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "c.txt", "feat: C");
  const c = git(env.path, ["rev-parse", "HEAD"]);
  // C reaches origin only by patch — cherry-picked, then its lines
  // edited so merge-tree conflicts (no content equality, no ancestry)
  git(repo, ["cherry-pick", "-x", c]);
  writeFileSync(join(repo, "c.txt"), "feat: C\nedited\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "fix: adjust C"]);
  git(repo, ["push", "origin", "main"]);
  // the copy's tip returns to its merge base — C lives on only in the
  // reflogs; the env is «влита», C must be proven by patch-id
  git(env.path, ["reset", "--hard", "HEAD~1"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w.archivedCalls, ["thr_a"]);
});

test("a branch moved between the check and the delete is not deleted — update-ref refuses (PLUG-199)", async () => {
  const { repo, base } = makeRepo();
  // bb/o at origin's tip — fully merged, safe to delete …
  const tip = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["branch", "bb/o", tip]);
  const env = addEnv(repo, base, "a");
  // … until a concurrent operator moves it between the janitor's
  // check and its `update-ref -d` — the delete must refuse
  const moved = git(repo, [
    "commit-tree",
    `${tip}^{tree}`,
    "-p",
    tip,
    "-m",
    "wip: moved",
  ]);
  const movingCmd: CmdRunner = {
    run: async (file, args, o) => {
      if (
        file === "git" &&
        args[0] === "-C" &&
        args[2] === "update-ref" &&
        args[3] === "-d" &&
        args[4] === "refs/heads/bb/o"
      ) {
        git(repo, ["branch", "-f", "bb/o", moved]);
      }
      return realCmd.run(file, args, o);
    },
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: movingCmd,
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-delete-failed"], 1);
  assert.equal(git(repo, ["rev-parse", "bb/o"]), moved);
  // PLUG-213 (ревью №2): the refused `update-ref -d` left the branch
  // alive — the journal row must not claim `removed` until a later
  // run actually deletes it
  const key = `branch:${git(env.path, ["rev-parse", "--git-common-dir"])}:bb/o`;
  const row = w.janitor.item(key);
  assert.equal(row?.state, "kept");
  assert.equal(row?.reason, "branch-delete-failed");
  assert.equal(row?.removed_at, null);
});

// ── PLUG-201 ─────────────────────────────────────────────────────────

test("U1: a built-in union merge driver cannot fake removal — the copy stays (PLUG-201)", async () => {
  const { repo, base } = makeRepo();
  // `merge=union` needs no `merge.<name>.driver` config at all — the
  // old per-driver `-c` overrides could never reach it. Only dropping
  // the content sign from the removal path makes the copy safe.
  writeFileSync(join(repo, ".gitattributes"), "db.yml merge=union\n");
  writeFileSync(join(repo, "db.yml"), "db: base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: attrs + db"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "db.yml"), "db: local\n");
  git(env.path, ["add", "db.yml"]);
  git(env.path, ["commit", "-m", "feat: A edits db.yml"]);
  const a = git(env.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "db.yml"), "db: origin\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: origin edits db.yml"]);
  git(repo, ["push", "origin", "main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.archivedCalls.length, 0);
  assert.ok(existsSync(env.path));
  // the union merge would keep BOTH lines — never the target tree, so
  // no «похоже, влито squash» flag either: plain «брошено» unmerged
  assert.equal(res.reported[0]!.reason, "abandoned-unmerged");
  assert.ok(!git(repo, ["branch", "-r", "--contains", a]).includes(a));
});

test("U1b: the same for a copy-less bb/ branch — union cannot sweep it (PLUG-201)", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, ".gitattributes"), "db.yml merge=union\n");
  writeFileSync(join(repo, "db.yml"), "db: base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: attrs + db"]);
  git(repo, ["checkout", "-b", "bb/o"]);
  writeFileSync(join(repo, "db.yml"), "db: local\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: A"]);
  git(repo, ["checkout", "main"]);
  writeFileSync(join(repo, "db.yml"), "db: origin\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: origin db"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-unpushed"], 1);
  git(repo, ["rev-parse", "--verify", "bb/o"]);
});

test("E1: a merge driver whose name holds «=» cannot fake removal (PLUG-201)", async () => {
  const { repo, base } = makeRepo();
  // `merge.we=ird.driver` is a real driver key, but `git -c` cannot
  // express it: `-c merge.we=ird.driver=false` splits at the FIRST
  // `=` and sets an unrelated key — the driver always ran. Attributes
  // disabled wholesale (`--attr-source`, `core.attributesFile`) is
  // the only override that reaches it.
  writeFileSync(join(repo, ".gitattributes"), "db.yml merge=we=ird\n");
  writeFileSync(join(repo, "db.yml"), "db: base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: attrs + db"]);
  git(repo, ["push", "origin", "main"]);
  git(repo, ["config", "merge.we=ird.driver", "cp %A %O"]);
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "db.yml"), "db: local\n");
  git(env.path, ["add", "db.yml"]);
  git(env.path, ["commit", "-m", "feat: A edits db.yml"]);
  const a = git(env.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "db.yml"), "db: origin\n");
  git(repo, ["add", "db.yml"]);
  git(repo, ["commit", "-m", "feat: origin edits db.yml"]);
  git(repo, ["push", "origin", "main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.archivedCalls.length, 0);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-unmerged");
  assert.ok(!git(repo, ["branch", "-r", "--contains", a]).includes(a));
});

// ── PLUG-202 ─────────────────────────────────────────────────────────

test("NW: a nested worktree inside the copy keeps it — «брошено» when idle (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  writeFileSync(join(env.path, ".gitignore"), ".worktrees/\n");
  git(env.path, ["add", ".gitignore"]);
  git(env.path, ["commit", "-m", "chore: ignore nested worktrees"]);
  mergeEnv(repo, env);
  // a linked worktree of the same repo inside an ignored dir — `git
  // status` of the copy stays clean while the nested worktree's
  // detached commit and dirty file die with the copy
  const nested = join(env.path, ".worktrees", "x");
  git(env.path, ["worktree", "add", "--detach", nested]);
  commitIn(nested, "draft.txt", "wip: nested");
  writeFileSync(join(nested, "unstaged.txt"), "dirty\n");
  assert.equal(git(env.path, ["status", "--porcelain"]), "");
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-nested-worktree");
});

test("NC: a clone inside an ignored directory keeps the copy (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  writeFileSync(join(env.path, ".gitignore"), "tmp/\n");
  git(env.path, ["add", ".gitignore"]);
  git(env.path, ["commit", "-m", "chore: ignore tmp"]);
  mergeEnv(repo, env);
  // a foreign clone under an ignored dir — its unpushed commit is
  // invisible to every check of the copy itself
  const clone = join(env.path, "tmp", "lib");
  execFileSync("git", ["clone", "-q", repo, clone]);
  git(clone, ["config", "user.name", "Agent"]);
  git(clone, ["config", "user.email", "agent@x.io"]);
  commitIn(clone, "c.txt", "wip: nested clone");
  assert.equal(git(env.path, ["status", "--porcelain"]), "");
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-nested-repo");
});

test("SW: skip-worktree / assume-unchanged edits keep the copy (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "cfg.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: cfg"]);
  git(repo, ["push", "origin", "main"]);
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: work a");
  commitIn(envB.path, "wb.txt", "feat: work b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  git(envA.path, ["update-index", "--skip-worktree", "cfg.txt"]);
  writeFileSync(join(envA.path, "cfg.txt"), "local secret\n");
  git(envB.path, ["update-index", "--assume-unchanged", "cfg.txt"]);
  writeFileSync(join(envB.path, "cfg.txt"), "local secret\n");
  // both copies look perfectly clean to `git status`
  assert.equal(git(envA.path, ["status", "--porcelain"]), "");
  assert.equal(git(envB.path, ["status", "--porcelain"]), "");
  const clock = { t: Date.now() };
  const stale = (id: string): ThreadSpec => ({
    id,
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  });
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [stale("thr_a")], [envB.id]: [stale("thr_b")] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(res.kept["hidden-changes"], 2);
  // idle past abandonedAfter both go to the «брошено» report
  w.threadSpecs[envA.id]![0]!.updatedAt = w.clock.t - 2 * 24 * 60 * 60_000;
  w.threadSpecs[envB.id]![0]!.updatedAt = w.clock.t - 2 * 24 * 60 * 60_000;
  const res2 = await w.jan.run();
  assert.equal(res2.reported.length, 2);
  assert.ok(
    res2.reported.every((r) => r.reason === "abandoned-hidden-changes"),
  );
});

test("rescue §16.4 covers hidden-flagged edits — they ride the untracked commit (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "cfg.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: cfg"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  git(env.path, ["update-index", "--skip-worktree", "cfg.txt"]);
  writeFileSync(join(env.path, "cfg.txt"), "local secret\n");
  // `git status` is clean — the only unsaved work hides behind the flag
  assert.equal(git(env.path, ["status", "--porcelain"]), "");
  const w = makeWorld({ envs: [env], threads: {} });
  const d = w.store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  await w.jan.onThreadArchived({
    id: "thr_a",
    environmentId: env.id,
    parentThreadId: "thr_coord",
  });
  const ref = "refs/orchestrator/rescue/thr_a";
  const sha = git(repo, ["rev-parse", "--verify", ref]);
  // r34.38 §16.4: hidden-flagged edits of tracked files live in the main snapshot tree S^{tree}
  const blob = git(env.path, ["hash-object", "cfg.txt"]);
  assert.ok(git(repo, ["ls-tree", `${sha}^{tree}`, "cfg.txt"]).includes(blob));
  assert.throws(() => git(repo, ["rev-parse", "--verify", `${sha}^3`]));
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.threadId, "thr_coord");
  assert.match(w.sent[0]!.text, /несохранённой работой/);
});

test("PW: «spaces → tab» is not patch-equivalent to «spaces → two spaces» — the copy stays (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "Makefile"), "all:\n    echo hi\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "chore: makefile"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "Makefile"), "all:\n\techo hi\n");
  git(env.path, ["add", "Makefile"]);
  git(env.path, ["commit", "-m", "fix: real tab in recipe"]);
  // origin gains «the same» change with 2 spaces: `git cherry` calls A
  // «-» (stable patch-ids ignore whitespace) — verbatim they differ,
  // so the tab is unpublished work; the cherry sign still flags the
  // copy for a manual check (report only — it is never removed,
  // PLUG-250)
  writeFileSync(join(repo, "Makefile"), "all:\n  echo hi\n");
  git(repo, ["add", "Makefile"]);
  git(repo, ["commit", "-m", "fix: two-space indent"]);
  git(repo, ["push", "origin", "main"]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "content-on-target");
});

test("WR: a commit held only by refs/worktree/* or refs/bisect/* keeps the copy (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: work a");
  commitIn(envB.path, "wb.txt", "feat: work b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  // K is built by commit-tree — it never touches HEAD or its reflog;
  // the only pointer to it is a copy-scoped ref that dies with the copy
  writeFileSync(join(envA.path, "k.txt"), "keep\n");
  git(envA.path, ["add", "k.txt"]);
  const kA = git(envA.path, [
    "commit-tree",
    git(envA.path, ["write-tree"]),
    "-p",
    "HEAD",
    "-m",
    "wip: K",
  ]);
  git(envA.path, ["reset", "-q", "HEAD", "--", "k.txt"]);
  rmSync(join(envA.path, "k.txt"));
  git(envA.path, ["update-ref", "refs/worktree/keep", kA]);
  writeFileSync(join(envB.path, "k2.txt"), "keep\n");
  git(envB.path, ["add", "k2.txt"]);
  const kB = git(envB.path, [
    "commit-tree",
    git(envB.path, ["write-tree"]),
    "-p",
    "HEAD",
    "-m",
    "wip: K2",
  ]);
  git(envB.path, ["reset", "-q", "HEAD", "--", "k2.txt"]);
  rmSync(join(envB.path, "k2.txt"));
  git(envB.path, ["update-ref", "refs/bisect/side", kB]);
  const clock = { t: Date.now() };
  const stale = (id: string): ThreadSpec => ({
    id,
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: "thr_coord",
  });
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [stale("thr_a")], [envB.id]: [stale("thr_b")] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(res.kept["unpushed-commits"], 2);
});

test("copy-less unmerged bb/ branches: daily message counts + first 10, full list in report (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  for (let i = 1; i <= 12; i += 1) {
    const name = `bb/o${String(i).padStart(2, "0")}`;
    unmergedBranch(repo, name);
    utimesSync(
      join(repo, ".git", "logs", "refs", "heads", "bb", name.slice(3)),
      stale,
      stale,
    );
  }
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle(clock, env.id)] },
    clock,
  });
  const d = w.store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, "thr_a");
  w.store.setStatus(d.id, "done");
  // every orphan branch is attributed through the ledger row of the
  // env that used to own it
  for (let i = 1; i <= 12; i += 1) {
    w.janitor.upsertItem(
      `env_old${i}`,
      {
        branch: `bb/o${String(i).padStart(2, "0")}`,
        threadId: "thr_a",
        state: "removed",
        reason: "removed",
      },
      clock.t,
    );
  }
  await w.jan.run(); // env_a still inside afterMerge
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1); // env_a archived — not reported
  const branchItems = res.reported.filter((r) =>
    r.envId.startsWith("branch:"),
  );
  assert.equal(branchItems.length, 12);
  assert.equal(w.sent.length, 1);
  const text = w.sent[0]!.text;
  assert.match(text, /брошенных веток bb\/ без копий: 12/);
  assert.ok(text.includes("bb/o01"));
  assert.ok(text.includes("bb/o10"));
  assert.ok(!text.includes("bb/o11"));
  assert.ok(!text.includes("bb/o12"));
  assert.match(text, /и ещё 2/);
  const rep = await w.jan.report();
  assert.equal(
    rep.abandoned.filter((i) => i.envId.startsWith("branch:")).length,
    12,
  );
});

test("git < 2.40: no --attr-source → no squash flag, one journal line (PLUG-202)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "a.txt", "feat: A");
  // «A + revert A»: the tip merges as a no-op — the only shape still
  // needing the merge-tree flag (PLUG-250: a real squash gets the
  // file-content flag, which needs no --attr-source)
  git(env.path, ["revert", "--no-edit", "HEAD"]);
  const oldGit: CmdRunner = {
    run: async (f, a, o) =>
      f === "git" && a[0] === "--version"
        ? ok("git version 2.39.3\n")
        : realCmd.run(f, a, o),
  };
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
    cmd: oldGit,
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  // no squash flag without --attr-source support — the copy is just
  // unmerged (and would be «похоже, влито squash» on git ≥ 2.40)
  assert.equal(res.reported[0]!.reason, "abandoned-unmerged");
  assert.equal(res.errors.length, 0);
  assert.ok(w.warns.some((m) => /attr-source/.test(m)));
});

// ── PLUG-203 ─────────────────────────────────────────────────────────

test("G1: a gitlink without .gitmodules keeps the copy — the nested repo dies with it (PLUG-203)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  // `git init` inside the copy + `git add` records a mode-160000
  // gitlink with no .gitmodules — a pattern agents hit often; the
  // nested repository's own objects die with the copy
  const sub = join(env.path, "sub");
  execFileSync("git", ["init", "-q", "-b", "main", sub]);
  git(sub, ["config", "user.name", "Agent"]);
  git(sub, ["config", "user.email", "agent@x.io"]);
  commitIn(sub, "inner.txt", "wip: inside sub");
  git(env.path, ["add", "sub"]);
  git(env.path, ["commit", "-m", "feat: add sub gitlink"]);
  mergeEnv(repo, env);
  assert.equal(git(env.path, ["status", "--porcelain"]), "");
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-submodules");
});

test("G3: a bare repository inside an ignored directory keeps the copy (PLUG-203)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  writeFileSync(join(env.path, ".gitignore"), "tmp/\n");
  git(env.path, ["add", ".gitignore"]);
  git(env.path, ["commit", "-m", "chore: ignore tmp"]);
  mergeEnv(repo, env);
  // a bare clone under an ignored dir: no `.git` NAME at all, only
  // the HEAD+objects+refs layout — `git status` stays clean while its
  // unpushed commit would die with the copy
  const bare = join(env.path, "tmp", "b.git");
  execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
  git(bare, ["config", "user.name", "Agent"]);
  git(bare, ["config", "user.email", "agent@x.io"]);
  const blob = gitIn(bare, ["hash-object", "-w", "--stdin"], "orphan\n");
  const tree = gitIn(
    bare,
    ["mktree"],
    `100644 blob ${blob}\torphan.txt\n`,
  );
  const sha = git(bare, ["commit-tree", tree, "-m", "wip: bare"]);
  git(bare, ["update-ref", "refs/heads/wip", sha]);
  assert.equal(git(env.path, ["status", "--porcelain"]), "");
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          id: "thr_a",
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 2 * 24 * 60 * 60_000,
          parentThreadId: "thr_coord",
        },
      ],
    },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  assert.equal(res.reported[0]!.reason, "abandoned-nested-repo");
});

test("P1: `git worktree prune` is never invoked — the orphan HEAD-reflog survives (PLUG-203)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // a manually deleted worktree leaves a `prunable` admin entry whose
  // worktrees/<id>/HEAD reflog is the last pointer to its commits —
  // pruning it (the old apply step) condemned them to gc
  const orphan = join(base, "orphan");
  git(repo, ["worktree", "add", "--detach", orphan]);
  commitIn(orphan, "draft.txt", "wip: orphan");
  const orphanGit = join(repo, ".git", "worktrees", "orphan");
  assert.ok(existsSync(orphanGit));
  rmSync(orphan, { recursive: true, force: true });
  const calls: string[] = [];
  const spy: CmdRunner = {
    run: async (f, a, o) => {
      if (f === "git") calls.push(a.join(" "));
      return realCmd.run(f, a, o);
    },
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: spy,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.ok(
    !calls.some((c) => /\bworktree\s+prune\b/.test(c)),
    `unexpected prune in: ${calls.join(" | ")}`,
  );
  assert.ok(existsSync(orphanGit)); // admin entry + HEAD reflog intact
});

test("WR2: a moved-away position of refs/worktree/* is protected by its reflog (PLUG-203)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["config", "core.logAllRefUpdates", "always"]);
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // K's only pointer ever was the worktree-ref's reflog: the ref moved
  // on to the merged tip — without the reflog read K would die unseen
  writeFileSync(join(env.path, "k.txt"), "keep\n");
  git(env.path, ["add", "k.txt"]);
  const k = git(env.path, [
    "commit-tree",
    git(env.path, ["write-tree"]),
    "-p",
    "HEAD",
    "-m",
    "wip: K",
  ]);
  git(env.path, ["reset", "-q", "HEAD", "--", "k.txt"]);
  rmSync(join(env.path, "k.txt"));
  git(env.path, ["update-ref", "refs/worktree/keep", k]);
  git(env.path, [
    "update-ref",
    "refs/worktree/keep",
    git(env.path, ["rev-parse", "HEAD"]),
  ]);
  const clock = { t: Date.now() };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle(clock, env.id)] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(res.kept["unpushed-commits"], 1);
});

test("a bb/ branch checked out between the snapshot and the delete stays (PLUG-203)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // run 1 marks the copy merged, run 2 archives it — the repo root is
  // then known via `repoRoots` even with the copy gone; run 3 sweeps
  const reopened = join(base, "reopened");
  let listsInRun = 0;
  let armed = false;
  const spy: CmdRunner = {
    run: async (f, a, o) => {
      const isList =
        f === "git" &&
        a.includes("worktree") &&
        a.includes("list") &&
        a.includes("--porcelain");
      if (isList) {
        listsInRun += 1;
        // «bb thread restore-environment» landing mid-run: the branch
        // is open again between the snapshot and update-ref -d
        if (armed && listsInRun === 2 && !existsSync(reopened)) {
          execFileSync("git", [
            "-C",
            repo,
            "worktree",
            "add",
            reopened,
            "bb/a",
          ]);
        }
      }
      return realCmd.run(f, a, o);
    },
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: spy,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res2 = await w.jan.run();
  assert.equal(res2.removedCopies, 1);
  git(repo, ["worktree", "remove", "--force", env.path]);
  listsInRun = 0;
  armed = true;
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-open"], 1);
  git(repo, ["rev-parse", "--verify", "bb/a"]);
});

// ── PLUG-209 (§17.4, ревизия 26) ─────────────────────────────────────

// С7: the SDK `threads.list` pages — one `bb thread list --json` dump
// stopped fitting the CLI buffer at ~5700 threads (аудит С7). 451
// threads → three 200-row pages; a live child on the LAST page must
// still block the parent's archive.
test("threads are read via paged SDK list — a child on a late page still counts (§17.4 С7)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  const extras: ThreadSpec[] = Array.from({ length: 449 }, (_, i) => ({
    id: `thr_x${i}`,
    status: "idle",
    archivedAt: null,
    updatedAt: t,
  }));
  // a live child of the env's thread — sits on the last page; a
  // truncated list would archive the parent and delete the copy
  extras.push({
    id: "thr_child",
    status: "running",
    archivedAt: null,
    updatedAt: t,
    parentThreadId: "thr_env_a",
  });
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.ok(w.sdkListCalls >= 3, `sdkListCalls=${w.sdkListCalls}`);
  assert.deepEqual(
    [...new Set(w.sdkListArgs.map((a) => a.offset))].slice(0, 3),
    [0, 200, 400],
  );
  assert.ok(
    w.sdkListArgs.every(
      (a) => a.includeHidden === true && a.limit === 200,
    ),
  );
  // the whole graph came from the SDK — no CLI dump at all
  assert.equal(w.cliThreadListCalls, 0);
  // the running child on page 3 blocked the archive → the copy stays
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
});

test("threads.list failure → every env is threads-unknown, nothing removed (§17.4 С7)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  w.deps.threads.list = async () => {
    throw new Error("sdk down");
  };
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.kept["threads-unknown"], 1);
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  // a non-array page is equally unprovable
  w.deps.threads.list = async () => ({ total: 5 });
  const res2 = await w.jan.run();
  assert.equal(res2.kept["threads-unknown"], 1);
});

test("without the SDK seam the CLI `thread list` fallback still works (§17.4 С7)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    sdkList: false,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(w.sdkListCalls, 0);
  assert.ok(w.cliThreadListCalls > 0);
  assert.equal(res.removedCopies, 1);
});

// С8: the FS walk is async (`fs/promises.readdir` + setImmediate per
// directory) so the server process is never blocked; the verdicts —
// nested repo found, failed read → nested-unknown — are unchanged.
test("async nested-storage walk: unreadable dir is nested-unknown, deep bare repo is nested-repo (§17.4 С8)", async () => {
  const { repo, base } = makeRepo();
  // ignored from main so the copies stay `git status`-clean yet the
  // walk still enters them (ignored dirs may hide nested repos)
  writeFileSync(join(repo, ".gitignore"), "locked/\ndeep/\n");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "chore: ignores"]);
  git(repo, ["push", "origin", "main"]);
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const denied = join(env.path, "locked", "sub");
  mkdirSync(denied, { recursive: true });
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  await w.jan.run(); // merged-wait — the streak arms
  w.clock.t += 16 * 60_000;
  chmodSync(denied, 0o000);
  try {
    const res = await w.jan.run();
    assert.equal(res.kept["nested-unknown"], 1);
    assert.equal(res.removedCopies, 0);
    assert.ok(existsSync(env.path));
  } finally {
    chmodSync(denied, 0o755);
  }
  // a bare repo three levels deep inside an ignored dir is still found
  const deep = join(env.path, "deep", "a", "b", "c");
  mkdirSync(deep, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", join(deep, "r.git")]);
  const res2 = await w.jan.run();
  assert.equal(res2.kept["nested-repo"], 1);
  assert.ok(existsSync(env.path));
});

// С9: --dry-run previews «готова к удалению» — the summary lists them,
// nothing reaches the db.
test("--dry-run lists «готова к удалению» but writes nothing (§17.4 С9)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  let res = await w.jan.run({ dryRun: true });
  assert.equal(res.ready, 0);
  w.clock.t += 16 * 60_000;
  res = await w.jan.run({ dryRun: true });
  assert.equal(res.ready, 1);
  assert.equal(res.readyItems.length, 1);
  assert.equal(res.readyItems[0]!.envId, env.id);
  assert.equal(res.readyItems[0]!.reason, "merged-ready");
  assert.equal(res.removedCopies, 0);
  // §15: «--dry-run ничего не пишет» — no item row, no run row, no meta
  assert.equal(w.janitor.item(env.id), undefined);
  assert.equal(w.janitor.latestRun(), undefined);
  assert.equal(w.janitor.meta("repoRoots"), undefined);
});

// мелко 8: a `ready` env whose recorded directory is gone — BB lost
// the copy (вживую 307 of 787 envs looked like this). `missing-dir`,
// not `not-a-repo`; reported when its threads are clear.
test("missing-dir: ready env with a gone directory is reported when nothing hangs on it (§17.4 мелко 8)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  rmSync(env.path, { recursive: true, force: true });
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.kept["missing-dir"], 1);
  assert.equal(res.reported.length, 1);
  assert.equal(res.reported[0]!.envId, env.id);
  assert.equal(res.reported[0]!.reason, "missing-dir");
  assert.equal(w.janitor.item(env.id)!.state, "reported");
});

test("missing-dir under teardown is kept, not reported — BB destroys it itself (§17.4 мелко 8)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a", {
    lifecycle: { phase: "destroying" },
  });
  rmSync(env.path, { recursive: true, force: true });
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const res = await w.jan.run();
  assert.equal(res.kept["missing-dir"], 1);
  assert.equal(res.reported.length, 0);
  assert.equal(w.janitor.item(env.id)!.state, "kept");
});

test("missing-dir stays out of the report with a live child or active delegation (§17.4 мелко 8)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  rmSync(env.path, { recursive: true, force: true });
  const t = Date.now();
  // env's thread has an unarchived child — the stale records are still
  // referenced, the janitor cannot decide
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: [
      {
        id: "thr_child",
        status: "idle",
        archivedAt: null,
        updatedAt: t,
        parentThreadId: "thr_env_a",
      },
    ],
    clock: { t },
  });
  const res = await w.jan.run();
  assert.equal(res.kept["missing-dir"], 1);
  assert.equal(res.reported.length, 0);
  // an active delegation on the env's thread — same answer
  const w2 = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    clock: { t },
  });
  const d = w2.store.insert({
    taskKey: "PLUG-8",
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w2.store.setThreadInfo(d.id, "thr_env_a");
  w2.store.setStatus(d.id, "running");
  const res2 = await w2.jan.run();
  assert.equal(res2.kept["missing-dir"], 1);
  assert.equal(res2.reported.length, 0);
});

// мелко 11: below the git floor `patch-id --verbatim` does not exist —
// the janitor refuses the pass with a hint instead of evaluating on a
// git whose «ничего не теряется» probe is missing.
test("git below 2.39 refuses the whole run with a hint (§17.4 мелко 11)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const oldGit: CmdRunner = {
    run: async (f, a, o) =>
      f === "git" && a[a.length - 1] === "--version"
        ? ok("git version 2.30.0\n")
        : realCmd.run(f, a, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: oldGit,
  });
  const res = await w.jan.run();
  assert.equal(res.skipped, "unsupported-git");
  assert.equal(res.removedCopies, 0);
  assert.ok(res.errors.some((e) => /2\.39/.test(e) && /git/.test(e)));
  assert.ok(w.warns.some((m) => /2\.39/.test(m)));
  assert.ok(existsSync(env.path));
  // §17.4 (PLUG-212): the refusal is a RECORDED run — `janitor
  // report` shows the failed pass instead of the last healthy one
  const row = w.janitor.latestRun();
  assert.ok(row, "the refused run is recorded");
  assert.match(row!.error ?? "", /2\.39/);
});

// ── PLUG-212/213 (§17.4 ревью) ───────────────────────────────────────

// Ревью №1 [блокер]: offset paging can silently lose a thread — a
// deletion or (un)pin on an already-read page shifts later rows up.
// The list is read twice and the deduplicated id sets compared
// (PLUG-213 — the count bracket was dropped: the SDK wrapper loses
// includeArchived/includeHidden). An unstable set retries the pair
// once, then the list is unproven — threads-unknown, never a hole.
test("a thread deleted between pages → threads-unknown, not a silent hole (PLUG-212)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  // 251 threads → two page fetches per sweep
  const extras: ThreadSpec[] = Array.from({ length: 250 }, (_, i) => ({
    id: `thr_x${i}`,
    status: "idle",
    archivedAt: null,
    updatedAt: t,
  }));
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
    // a thread vanishes on EVERY page fetch — the set shifts under
    // every traversal, so the list can never be proven
    onThreadListCall: () => {
      extras.pop();
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.kept["threads-unknown"], 1);
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  // the pair of passes ran exactly twice per run (one retry) and the
  // journal explains the refusal — the differing sets are logged
  assert.equal(w.sdkListCalls, 16);
  assert.ok(
    w.warns.some(
      (m) => /thread list unproven/.test(m) && /pass sets differ/.test(m),
    ),
    `warns: ${w.warns.join(" | ")}`,
  );
});

// Same review, positive side: a thread that moved to a LATER page
// (unpin) is read twice — dedup inside the pass keeps both id sets
// equal, so the verified list still stands.
test("a thread shifting to a later page is deduplicated — the verified list still counts (PLUG-212)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  const extras: ThreadSpec[] = Array.from({ length: 250 }, (_, i) => ({
    id: `thr_x${i}`,
    status: "idle",
    archivedAt: null,
    updatedAt: t,
  }));
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
    // mid-traversal the first row moves to the tail — it appears on
    // two pages; dedup keeps both pass sets identical
    onThreadListCall: (call) => {
      if (call === 2) extras.push(extras.shift()!);
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.kept["threads-unknown"] ?? 0, 0);
  assert.equal(res.removedCopies, 1);
});

// PLUG-213 [блокер]: the SDK `threads.count` wrapper drops
// includeArchived/includeHidden — live it counted 504 rows where the
// paged list saw 2400, so a count bracket would fail every sweep.
// The janitor never consults it: a count mock behaving exactly like
// the live SDK (visible-live only, flags ignored) must not steer or
// break the paged list.
test("a live-SDK count that drops archived/hidden is never consulted — the paged list stands (PLUG-213)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  const extras: ThreadSpec[] = [
    { id: "thr_arch", status: "idle", archivedAt: t - 1000, updatedAt: t },
    {
      id: "thr_hid",
      status: "idle",
      archivedAt: null,
      updatedAt: t,
      visibility: "hidden",
    },
  ];
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
  });
  // live-SDK semantics: archived and hidden rows are never counted,
  // whatever the flags — the number can never match the paged total
  let countCalls = 0;
  (
    w.deps.threads as { count?: () => Promise<unknown> }
  ).count = async () => {
    countCalls += 1;
    return { total: 1 };
  };
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(countCalls, 0);
  assert.equal(res.kept["threads-unknown"] ?? 0, 0);
  assert.equal(res.removedCopies, 1);
});

// PLUG-213 (ревью №3): the one combination a count bracket could never
// see — a thread deleted on an ALREADY-read page (rows shift up, the
// next row is skipped) while another is created on a still-unread
// page. Two back-to-back passes catch the changed set; instability
// through the retried pair → threads-unknown, never a silent hole.
test("deleted on a read page + created on an unread page → threads-unknown (PLUG-213)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  const extras: ThreadSpec[] = Array.from({ length: 250 }, (_, i) => ({
    id: `thr_x${i}`,
    status: "idle",
    archivedAt: null,
    updatedAt: t,
  }));
  let created = 0;
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
    // every later-page fetch: a row of the already-read first page is
    // deleted (the set shifts, the next row is skipped) and a fresh
    // thread lands on the still-unread tail — pass sets never match
    onThreadListCall: (_call, page) => {
      if ((page?.offset ?? 0) === 0) return;
      extras.shift();
      created += 1;
      extras.push({
        id: `thr_new${created}`,
        status: "idle",
        archivedAt: null,
        updatedAt: t,
      });
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.kept["threads-unknown"], 1);
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  // the journal explains why — set sizes and the differing ids
  assert.ok(
    w.warns.some(
      (m) => /thread list unproven/.test(m) && /only-in-/.test(m),
    ),
    `warns: ${w.warns.join(" | ")}`,
  );
});

// Ревью №2: `janitor report` lists rows of the LAST run — a row not
// refreshed by it (env deleted outside the janitor) no longer claims
// «готова к удалению».
test("janitor report lists only rows of the last run — a gone env's «готова» row drops (PLUG-212)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    config: CFG({ mode: "report" }),
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  await w.jan.run();
  assert.equal(w.janitor.item(env.id)!.reason, "merged-ready");
  let rep = await w.jan.report();
  assert.deepEqual(
    rep.ready.map((r) => r.envId),
    [env.id],
  );
  // BB deleted the env outside the janitor — its row goes stale
  w.envSpecs.splice(0, 1);
  rmSync(env.path, { recursive: true, force: true });
  w.clock.t += 60_000;
  await w.jan.run();
  rep = await w.jan.report();
  assert.ok(!rep.ready.some((r) => r.envId === env.id));
  // …while the env's merged branch — now copy-less — is a fresh
  // last-run row and still listed
  assert.ok(rep.ready.some((r) => r.branch === env.branchName));
});

// Ревью №2b: a manually deleted branch's ledger row closes under
// `ledger` — in report mode too, or it hangs as «готова» forever.
test("a manually deleted branch's ledger row closes in report mode too (PLUG-212)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["branch", "bb/gone", "main"]); // merged copy-less branch
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    config: CFG({ mode: "report" }),
  });
  await w.jan.run();
  const key = `branch:${git(env.path, ["rev-parse", "--git-common-dir"])}:bb/gone`;
  assert.equal(w.janitor.item(key)!.reason, "merged-ready");
  git(repo, ["branch", "-D", "bb/gone"]);
  w.clock.t += 60_000;
  await w.jan.run();
  // report mode wrote the closure — the row no longer says «готова»
  assert.equal(w.janitor.item(key)!.state, "removed");
  const rep = await w.jan.report();
  assert.ok(!rep.ready.some((r) => r.envId === key));
});

// Ревью №3: «готова к удалению» is only what `apply` truly removes.
// With deleteBranches:false the sweep never deletes the branch —
// branch-kept-config, never merged-ready.
test("deleteBranches:false — a merged copy-less branch is branch-kept-config, not «готова» (PLUG-212)", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["branch", "bb/keep", "main"]); // merged copy-less branch
  const env = addEnv(repo, base, "a");
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    config: CFG({ deleteBranches: false }),
  });
  const res = await w.jan.run();
  const key = `branch:${git(env.path, ["rev-parse", "--git-common-dir"])}:bb/keep`;
  assert.equal(res.orphanBranches, 1);
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-kept-config"], 1);
  assert.ok(res.readyItems.every((i) => i.envId !== key));
  assert.equal(w.janitor.item(key)!.state, "kept");
  assert.equal(w.janitor.item(key)!.reason, "branch-kept-config");
  const rep = await w.jan.report();
  assert.ok(!rep.ready.some((r) => r.envId === key));
  git(repo, ["rev-parse", "--verify", "bb/keep"]); // still there
});

// Same review, env side: an env apply cannot remove (a live thread
// joined its cascade on the pre-archive re-read) is kept
// `threads-remaining` — never «готова к удалению». The joining env's
// thread enters memberEnvs only via the stale run-start set, so the
// cascade failure blames the root's env alone — the second env is
// processed-but-live, which the old code mislabeled merged-ready.
test("apply leaves a copy held by live threads — not «готова» (PLUG-212)", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const t = Date.now();
  const rootT: ThreadSpec = {
    id: "thr_p",
    status: "idle",
    archivedAt: null,
    updatedAt: t - 60_000,
    parentThreadId: "thr_coord",
  };
  // envB's thread spawns mid-run and lands in thr_p's cascade on the
  // pre-archive re-read — a processed-but-live thread of envB
  const spawn: ThreadSpec = {
    id: "thr_new",
    status: "idle",
    queuedWork: "none",
    archivedAt: null,
    updatedAt: t,
    parentThreadId: "thr_p",
    environmentId: envB.id,
  };
  let injected = false;
  const w = makeWorld({
    envs: [envA, envB],
    threads: { [envA.id]: [rootT], [envB.id]: [] },
    archiveFailFor: new Set(["thr_p"]),
    clock: { t },
    // run1: calls 1-2. run2: calls 3-4 = run-start sweep, calls 5-6 =
    // the pre-archive re-read inside evalCascade (two paged passes
    // per sweep, PLUG-213) — the spawn lands there
    onThreadListCall: (call) => {
      if (call === 5 && !injected) {
        injected = true;
        w.threadSpecs[envB.id]!.push(spawn);
      }
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  // thr_new was archived, then rolled back — it stays live and
  // processed, so envB is held by live threads, not «готова»
  assert.equal(w.janitor.item(envB.id)!.reason, "threads-remaining");
  assert.ok(!res.readyItems.some((i) => i.envId === envB.id));
  assert.ok(existsSync(envB.path));
});

// ── PLUG-219 (§17.4, ревью PLUG-218): восстановимость удалений ───────

// Before a copy is removed its branch tip AND HEAD are recorded — the
// tip in `janitor_items.tip_sha`, both in the plugin journal
// (`removed copy <repo>:<branch> at <tip> head <head>`) and in
// `run --json`'s removedItems.
test("a removed copy stamps tip_sha, the journal carries HEAD too (§17.4 PLUG-219)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const head = git(env.path, ["rev-parse", "HEAD"]);
  const tip = git(repo, ["rev-parse", env.branchName]);
  const common = git(env.path, ["rev-parse", "--git-common-dir"]);
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  const row = w.janitor.item(env.id)!;
  assert.equal(row.state, "removed");
  assert.equal(row.tip_sha, tip);
  // журнал: одна строка на удаление — `removed copy <repo>:<ветка>
  // at <sha>` плюс HEAD копии
  assert.ok(
    w.infos.some(
      (m) =>
        m.includes(`removed copy ${common}:${env.branchName}`) &&
        m.includes(`at ${tip}`) &&
        m.includes(`head ${head}`),
    ),
    `infos: ${w.infos.join(" | ")}`,
  );
  // run --json: the removal and both SHAs are in the summary
  const item = res.removedItems.find((i) => i.envId === env.id);
  assert.deepEqual(item, {
    envId: env.id,
    branch: env.branchName,
    repo: common,
    tipSha: tip,
    headSha: head,
  });
});

// A swept copy-less `bb/` branch records its tip the same way — and a
// later «ветки больше нет» write must not erase it (fields ?? prev).
test("a swept branch records its tip; the gone-branch write keeps it (§17.4 PLUG-219)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const common = git(env.path, ["rev-parse", "--git-common-dir"]);
  const key = `branch:${common}:${env.branchName}`;
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  await w.jan.run();
  git(repo, ["worktree", "remove", "--force", env.path]);
  const tip = git(repo, ["rev-parse", env.branchName]);
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 1);
  assert.equal(w.janitor.item(key)!.tip_sha, tip);
  assert.ok(
    w.infos.some(
      (m) =>
        m.includes(`removed branch ${common}:${env.branchName}`) &&
        m.includes(`at ${tip}`),
    ),
    `infos: ${w.infos.join(" | ")}`,
  );
  const item = res.removedItems.find((i) => i.envId === key);
  assert.deepEqual(item, {
    envId: key,
    branch: env.branchName,
    repo: common,
    tipSha: tip,
    headSha: null,
  });
  // report --json: the ledger row carries tip_sha
  const rep = await w.jan.report();
  assert.equal(
    rep.items.find((i) => i.env_id === key)!.tip_sha,
    tip,
  );
  // a later run re-writes the closed row («ветки больше нет») without
  // a tip — the recorded SHA survives
  await w.jan.run();
  assert.equal(w.janitor.item(key)!.tip_sha, tip);
});

// §17.4 (ревью PLUG-218): a thread created after the first pass began
// is excused from the two-pass comparison — it can only ever sit in
// one set — yet still joins the proven list (the union). Without the
// excuse the first pair always differed and burned its single retry.
test("a thread created between the passes is excused and listed — not threads-unknown (§17.4 PLUG-219)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  const extras: ThreadSpec[] = [];
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
    onThreadListCall: (call) => {
      // run 1: call 1 = first pass, call 2 = second — a brand-new
      // thread (created after the first pass began) lands in the
      // second pass only; it is env-less, so it cannot block removal
      if (call === 2) {
        extras.push({
          id: "thr_new",
          status: "idle",
          archivedAt: null,
          updatedAt: t,
          createdAt: t + 1,
        });
      }
    },
  });
  await w.jan.run();
  // the first pair proved the list — no retry was needed (2 page
  // fetches for two one-page passes, not 4)
  assert.equal(w.sdkListCalls, 2);
  assert.ok(
    !w.warns.some((m) => /thread list unproven/.test(m)),
    `warns: ${w.warns.join(" | ")}`,
  );
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.kept["threads-unknown"] ?? 0, 0);
  assert.equal(res.removedCopies, 1);
});

// ── PLUG-220 (ревью PLUG-219): SHA пишется ДО удаления ───────────────

// §17.4 (ревью PLUG-219, блокер 1): the branch tip and the journal
// line are written BEFORE `update-ref -d` — a refused delete already
// finds `tip_sha` in the ledger, so a crash between the write and the
// delete cannot lose the SHA (the branch's own reflog dies with it).
test("a refused update-ref already finds tip_sha — stamped before the delete (§17.4 PLUG-220)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const refusing: CmdRunner = {
    run: async (file, args, o) =>
      file === "git" && args[2] === "update-ref" && args[3] === "-d"
        ? fail("update-ref refused")
        : realCmd.run(file, args, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: refusing,
  });
  const common = git(env.path, ["rev-parse", "--git-common-dir"]);
  const key = `branch:${common}:${env.branchName}`;
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  await w.jan.run();
  git(repo, ["worktree", "remove", "--force", env.path]);
  const tip = git(repo, ["rev-parse", env.branchName]);
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  assert.equal(res.kept["branch-delete-failed"], 1);
  const row = w.janitor.item(key)!;
  assert.equal(row.state, "kept");
  assert.equal(row.reason, "branch-delete-failed");
  // the SHA was stamped BEFORE the refused delete — it survives
  assert.equal(row.tip_sha, tip);
  assert.ok(
    w.infos.some(
      (m) =>
        m.includes(`removing branch ${common}:${env.branchName}`) &&
        m.includes(`at ${tip}`),
    ),
    `infos: ${w.infos.join(" | ")}`,
  );
});

// §17.4 (ревью PLUG-219, блокер 2): a copy's tip and HEAD go to the
// journal and the ledger BEFORE `thread archive` — the settle write
// only flips the row to «removed». A run dying between the archive
// and the settle (`du` here) leaves the stamped row behind.
test("a crash between archive and the settle write keeps tip_sha — stamped pre-archive (§17.4 PLUG-220)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  // `du` dies in the settle step — the archive already went through
  const duDies: CmdRunner = {
    run: async (file, args, o) =>
      file === "du"
        ? Promise.reject(new Error("du boom"))
        : realCmd.run(file, args, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: duDies,
  });
  const head = git(env.path, ["rev-parse", "HEAD"]);
  const tip = git(repo, ["rev-parse", env.branchName]);
  const common = git(env.path, ["rev-parse", "--git-common-dir"]);
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  // the run died in settle — the archive had already stamped the row
  assert.ok(
    res.errors.some((e) => e.includes("du boom")),
    `errors: ${res.errors.join(" | ")}`,
  );
  assert.deepEqual(w.archivedCalls, [`thr_${env.id}`]);
  const row = w.janitor.item(env.id)!;
  assert.equal(row.state, "kept");
  assert.equal(row.reason, "removing");
  assert.equal(row.tip_sha, tip);
  // журнал: `removing copy …` ушла ДО архива, с tip и HEAD копии
  assert.ok(
    w.infos.some(
      (m) =>
        m.includes(`removing copy ${common}:${env.branchName}`) &&
        m.includes(`at ${tip}`) &&
        m.includes(`head ${head}`),
    ),
    `infos: ${w.infos.join(" | ")}`,
  );
});

// ── PLUG-221 (ревью PLUG-219, неблокирующие 1 и 3) ────────────────────

// §17.4 (ревью PLUG-221 #1): a copy row left at «removing» by a crash
// between the archive and the settle closes as «removed» once the env
// is gone from BB's list — like the gone-branch closing pass. tip_sha
// stays and `report --json` shows it on the `removed` row.
test("a «removing» copy row whose env is gone closes as removed (§17.4 PLUG-221)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const duDies: CmdRunner = {
    run: async (file, args, o) =>
      file === "du"
        ? Promise.reject(new Error("du boom"))
        : realCmd.run(file, args, o),
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: duDies,
  });
  const tip = git(repo, ["rev-parse", env.branchName]);
  const common = git(env.path, ["rev-parse", "--git-common-dir"]);
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  await w.jan.run(); // crashes in settle — the row sits at «removing»
  assert.equal(w.janitor.item(env.id)!.reason, "removing");

  // BB freed the copy — the env is no longer listed; the next run
  // closes the dangling row as removed and `report --json` shows the SHA
  w.envSpecs.length = 0;
  const res = await w.jan.run();
  const row = w.janitor.item(env.id)!;
  assert.equal(row.state, "removed");
  assert.equal(row.reason, "removed");
  assert.equal(row.tip_sha, tip);
  assert.equal(res.removedCopies, 1);
  assert.ok(
    w.infos.some(
      (m) =>
        m.includes(`removed copy ${common}:${env.branchName}`) &&
        m.includes(`at ${tip}`) &&
        m.includes("(env gone)"),
    ),
    `infos: ${w.infos.join(" | ")}`,
  );
  const item = res.removedItems.find((i) => i.envId === env.id);
  assert.deepEqual(item, {
    envId: env.id,
    branch: env.branchName,
    repo: common,
    tipSha: tip,
    headSha: null,
  });
  const rep = await w.jan.report();
  assert.equal(
    rep.items.find((i) => i.env_id === env.id)!.tip_sha,
    tip,
  );
});

// §17.4 (ревью PLUG-226, PLUG-227): a «removing» copy row whose env is
// still listed in `environment list` is NOT closed as removed.
test("a «removing» copy row whose env is still listed is not closed as removed (§17.4 PLUG-227)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  const tip = git(repo, ["rev-parse", env.branchName]);
  // Place the row at «removing»
  w.janitor.upsertItem(
    env.id,
    {
      state: "kept",
      reason: "removing",
      path: env.path,
      branch: env.branchName,
      tipSha: tip,
      firstSeenAt: Date.now() - 20 * 60_000,
    },
    Date.now(),
  );

  // The env is still in envs, but has a live running thread blocking removal
  w.threadSpecs[env.id] = [
    {
      id: `thr_${env.id}`,
      status: "running",
      archivedAt: null,
      updatedAt: Date.now(),
      createdAt: Date.now(),
    },
  ];
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  const row = w.janitor.item(env.id)!;
  assert.equal(row.state, "kept");
  assert.equal(row.reason, "threads-remaining");
  assert.ok(!res.removedItems.some((i) => i.envId === env.id));
  assert.ok(!w.infos.some((m) => m.includes("(env gone)")));
});

// §17.4 (ревью PLUG-221 #3): a «removing copy» journal line gets a
// paired `kept copy … (removal cancelled: <reason>)` when the run ends
// up keeping the copy — here a failed archive rolled the members back.
test("a kept copy after «removing copy» gets a paired kept line (§17.4 PLUG-221)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    archiveFailFor: new Set([`thr_${env.id}`]),
  });
  const common = git(env.path, ["rev-parse", "--git-common-dir"]);
  const tip = git(repo, ["rev-parse", env.branchName]);
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.kept["archive-failed"], 1);
  assert.equal(w.janitor.item(env.id)!.reason, "archive-failed");
  // журнал: «removing copy …» followed by the paired «kept copy …»
  const removing = w.infos.findIndex((m) =>
    m.includes(`removing copy ${common}:${env.branchName}`),
  );
  const kept = w.infos.findIndex(
    (m) =>
      m.includes(`kept copy ${common}:${env.branchName}`) &&
      m.includes(`at ${tip}`) &&
      m.includes("removal cancelled: archive-failed"),
  );
  assert.ok(removing >= 0, `infos: ${w.infos.join(" | ")}`);
  assert.ok(kept > removing, `infos: ${w.infos.join(" | ")}`);
});

// §17.4 (ревью PLUG-220): a new thread seen only in the FIRST pass is
// excused from the sets comparison yet joins the union — and a copy it
// holds is NOT removed.
test("a new thread only in the first pass still holds its copy — the union counts (§17.4 PLUG-220)", async () => {
  const { repo, base } = makeRepo();
  const envA = addEnv(repo, base, "a");
  const envB = addEnv(repo, base, "b");
  commitIn(envA.path, "wa.txt", "feat: a");
  commitIn(envB.path, "wb.txt", "feat: b");
  mergeEnv(repo, envA);
  mergeEnv(repo, envB);
  const t = Date.now();
  const extras: ThreadSpec[] = [];
  const w = makeWorld({
    envs: [envA, envB],
    threads: {
      [envA.id]: [idle({ t }, envA.id)],
      [envB.id]: [idle({ t }, envB.id)],
    },
    extraThreads: extras,
    clock: { t },
    onThreadListCall: (call) => {
      // run 2: call 3 = the first run-start pass — a running thread
      // born mid-listing (createdAt > pass start) sits in this pass
      // only; call 4 = the second pass no longer sees it
      if (call === 3) {
        extras.push({
          id: "thr_new",
          status: "running",
          archivedAt: null,
          updatedAt: w.clock.t,
          createdAt: w.clock.t + 1,
          parentThreadId: "thr_coord",
          environmentId: envB.id,
        });
      } else if (call === 4) {
        extras.length = 0;
      }
    },
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  // the excused thread made the pair equal — no retry, no unproven list
  assert.ok(
    !w.warns.some((m) => /thread list unproven/.test(m)),
    `warns: ${w.warns.join(" | ")}`,
  );
  assert.equal(res.kept["threads-unknown"] ?? 0, 0);
  // envA's copy went; envB's stayed — the pass-1-only running thread
  // joined the union and blocked the cascade
  assert.equal(res.removedCopies, 1);
  assert.equal(w.janitor.item(envA.id)!.state, "removed");
  assert.equal(w.janitor.item(envB.id)!.reason, "threads-active");
});

// §17.4 (ревью PLUG-220): an OLD thread (no createdAt) that appears in
// only one pass is NOT excused — the sets differ, the retry pair
// differs too, and the run ends threads-unknown.
test("an old thread without createdAt seen in one pass makes the list unproven — threads-unknown (§17.4 PLUG-220)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const t = Date.now();
  const extras: ThreadSpec[] = [];
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t }, env.id)] },
    extraThreads: extras,
    clock: { t },
    onThreadListCall: (call) => {
      // the flap sits in odd calls (first pass of each attempt) and is
      // gone in even ones — without createdAt nothing excuses it, so
      // both attempts see different sets
      if (call % 2 === 1) {
        extras.push({
          id: "thr_flap",
          status: "idle",
          archivedAt: null,
          updatedAt: t - 60_000,
        });
      } else {
        extras.length = 0;
      }
    },
  });
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.kept["threads-unknown"], 1);
  // 2 attempts × 2 passes — the flap was not excused and burned the retry
  assert.equal(w.sdkListCalls, 4);
  assert.ok(
    w.warns.some((m) => /thread list unproven/.test(m)),
    `warns: ${w.warns.join(" | ")}`,
  );
});

test("an own-spawn executor (originPluginId=orchestrator) is a rescue candidate (r30 д)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({ envs: [env], threads: {} });
  await w.jan.onThreadDeleted({
    id: "thr_own",
    environmentId: env.id,
    parentThreadId: null, // the origin alone proves it is a worker
    sourceThreadId: null,
    originPluginId: "orchestrator",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/thr_own"]);
  assert.equal(w.janitor.rescues().length, 1);
});

test("scope workers treats an orchestrator-origin thread as a worker (r30 д)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  mergeEnv(repo, env);
  const clock = { t: Date.now() };
  const ownSpawn: ThreadSpec = {
    id: "thr_own",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 60_000,
    parentThreadId: null, // originPluginId alone must qualify it
    originPluginId: "orchestrator",
  };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [ownSpawn] },
    clock,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w.archivedCalls, ["thr_own"]);
});


// ── §15 (r33.7) / release §2 п.2 (r11.6): task-merged + автоочистка ──

/** Делегирование задачи, привязанное к копии (записанный результат). */
function bindDelegation(
  w: ReturnType<typeof makeWorld>,
  taskKey: string,
  env: EnvSpec,
  sha: string,
): number {
  const d = w.store.insert({
    taskKey,
    coordinatorThreadId: "thr_coord",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, `thr_${env.id}`);
  w.store.setRoundResult(d.id, {
    envId: env.id,
    branch: env.branchName,
    sha,
    commits: 1,
    dirty: false,
  });
  w.store.setStatus(d.id, "done");
  return d.id;
}

/** Подтверждённая выкладка задачи (published_sha — предок origin/<t>). */
function publishTask(
  w: ReturnType<typeof makeWorld>,
  taskKey: string,
  repo: string,
  sha: string,
  targetBranch = "main",
): void {
  const rel = w.store.insertRelease({
    taskKey,
    projectId: "p",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch,
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, {
    status: "published",
    publishedSha: sha,
  });
}

test("§15 r33.7: промежуточный заход опубликованной задачи — task-merged, копия уходит", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: intermediate attempt");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  // Финальная версия легла на origin ДРУГИМ коммитом — вершина копии
  // предком origin/main не является (re-review / squash-перепись).
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  bindDelegation(w, "PLUG-292", env, envTip);
  publishTask(w, "PLUG-292", repo, published);
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "merged-wait");
  w.clock.t += 16 * 60_000;
  res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(res.archivedThreads, 1);
});

test("§15 r33.7: заход НЕопубликованной задачи остаётся", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: intermediate attempt");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  bindDelegation(w, "PLUG-292", env, envTip);
  // выкладки published нет — только auditing
  w.store.insertRelease({
    taskKey: "PLUG-292",
    projectId: "p",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "not-merged");
});

test("§15 r33.7: task-merged не спасает копию с сиротой reflog вне вершин", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: intermediate attempt");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  // Сирота: коммит, потом reset назад — позиция reflog вне вершины,
  // на origin её нет и patch-эквивалента тоже.
  writeFileSync(join(env.path, "orphan.txt"), "orphan work\n");
  git(env.path, ["add", "."]);
  git(env.path, ["commit", "-m", "feat: orphaned work"]);
  git(env.path, ["reset", "--hard", envTip]);
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  bindDelegation(w, "PLUG-292", env, envTip);
  publishTask(w, "PLUG-292", repo, published);
  await w.jan.run();
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.ok(existsSync(env.path));
  const reason = w.janitor.item(env.id)!.reason;
  assert.ok(
    reason === "unpushed-commits" || reason === "abandoned-unpushed" ||
      reason === "unpushed-unknown" || reason === "squash-suspect" ||
      reason === "content-on-target",
    `unexpected reason: ${reason}`,
  );
});

test("§15 r33.7: squash-merged PR — task-merged через pr_merge_sha", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: intermediate attempt");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  // Squash-merge: голова PR-ветки (published_sha) предком origin/main
  // не является — влитие пришло отдельным коммитом (pr_merge_sha).
  const prHead = envTip;
  commitIn(repo, "final.txt", "feat: final version (squashed)");
  git(repo, ["push", "origin", "main"]);
  const mergeSha = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  bindDelegation(w, "PLUG-292", env, envTip);
  const rel = w.store.insertRelease({
    taskKey: "PLUG-292",
    projectId: "p",
    coordinatorThreadId: "thr_coord",
    repoPath: repo,
    branch: "main",
    targetAction: "pr",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, {
    status: "published",
    publishedSha: prHead,
  });
  w.store.setPrMergeSha(rel.id, mergeSha);
  // publishedReleases отдаёт коммит влития, а не голову PR-ветки
  const pub = w.store
    .publishedReleases()
    .find((r) => r.taskKey === "PLUG-292");
  assert.equal(pub!.publishedSha, mergeSha);
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "merged-wait");
  w.clock.t += 16 * 60_000;
  res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(res.archivedThreads, 1);
});

test("release §2 п.2: taskCleanup убирает копии задачи, грязную — через rescue, tip_sha в базе", async () => {
  const { repo, base } = makeRepo();
  const clean = addEnv(repo, base, "clean");
  commitIn(clean.path, "a.txt", "feat: clean attempt");
  const cleanTip = git(clean.path, ["rev-parse", "HEAD"]);
  const dirty = addEnv(repo, base, "dirty");
  commitIn(dirty.path, "b.txt", "feat: dirty attempt");
  const dirtyTip = git(dirty.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(dirty.path, "unsaved.txt"), "dirty work\n");
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [clean, dirty],
    threads: {
      [clean.id]: [idle({ t: Date.now() }, clean.id)],
      [dirty.id]: [idle({ t: Date.now() }, dirty.id)],
    },
  });
  bindDelegation(w, "PLUG-292", clean, cleanTip);
  bindDelegation(w, "PLUG-292", dirty, dirtyTip);
  publishTask(w, "PLUG-292", repo, published);
  const res = await w.jan.taskCleanup({
    taskKey: "PLUG-292",
    repoPath: clean.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(res.blocked, undefined);
  assert.equal(res.envsRemoved, 2);
  assert.equal(res.threadsArchived, 2);
  assert.equal(res.rescued, 1);
  assert.equal(res.branchesRemoved, 2);
  assert.deepEqual(res.kept, []);
  assert.ok(!existsSync(clean.path));
  assert.ok(!existsSync(dirty.path));
  assert.deepEqual(w.archivedCalls.sort(), [
    `thr_${clean.id}`,
    `thr_${dirty.id}`,
  ].sort());
  assert.deepEqual(w.cleanedUp.sort(), [clean.id, dirty.id].sort());
  // ветки удалены, вершины записаны в базу до удаления
  for (const [env, tip] of [[clean, cleanTip], [dirty, dirtyTip]] as const) {
    assert.throws(() => git(repo, ["rev-parse", "--verify", env.branchName]));
    assert.equal(w.janitor.item(env.id)!.state, "removed");
    assert.equal(w.janitor.item(env.id)!.tip_sha, tip);
    const branchItem = w.janitor
      .items()
      .find((i) => i.branch === env.branchName && i.state === "removed");
    assert.equal(branchItem?.tip_sha, tip);
  }
  // грязная копия спасена — rescue ref есть
  assert.ok(
    git(repo, ["for-each-ref", "refs/orchestrator/rescue/"]).length > 0,
  );
});

test("release §2 п.2: taskCleanup без подтверждения origin — blocked, ничего не трогает", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  bindDelegation(w, "PLUG-292", env, envTip);
  // «опубликованный» коммит не лежит на origin/main (не запушен)
  commitIn(repo, "final.txt", "feat: never pushed");
  const unpublished = git(repo, ["rev-parse", "HEAD"]);
  const res = await w.jan.taskCleanup({
    taskKey: "PLUG-292",
    repoPath: env.path,
    publishedSha: unpublished,
    targetBranch: "main",
  });
  assert.equal(res.blocked, "not-confirmed");
  assert.equal(res.envsRemoved, 0);
  assert.equal(res.branchesRemoved, 0);
  assert.ok(existsSync(env.path));
  assert.deepEqual(w.archivedCalls, []);
});

test("release §2 п.2: taskCleanup держит копию с живым процессом — остаток в kept", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    hasProcessIn: async () => true,
  });
  bindDelegation(w, "PLUG-292", env, envTip);
  publishTask(w, "PLUG-292", repo, published);
  const res = await w.jan.taskCleanup({
    taskKey: "PLUG-292",
    repoPath: env.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(res.envsRemoved, 0);
  assert.deepEqual(res.kept, [
    { kind: "env", id: env.id, reason: "process-inside" },
  ]);
  assert.ok(existsSync(env.path));
  assert.deepEqual(w.cleanedUp, []);
});

test("release §2 п.2: taskCleanup visibility flip between archive calls blocks the series and rolls back", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "tcvis");
  commitIn(env.path, "a.txt", "feat: cleanup probe");
  const tip = git(env.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const clock = { t: Date.now() };
  const first = { ...idle(clock, env.id), id: "thr_tcvis_first" };
  const second = { ...idle(clock, env.id), id: "thr_tcvis_second" };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [first, second] },
    clock,
  });
  bindDelegation(w, "T-TCVIS", env, tip);
  publishTask(w, "T-TCVIS", repo, published);

  const baseRun = w.deps.bbCli.run;
  let flipped = false;
  w.deps.bbCli.run = async (args: string[]) => {
    const out = await baseRun(args);
    if (args.join(" ") === `thread archive ${first.id}`) {
      second.visibility = "visible";
      flipped = true;
    }
    return out;
  };

  const res = await w.jan.taskCleanup({
    taskKey: "T-TCVIS",
    repoPath: env.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(flipped, true, "probe did not flip visibility between archive calls");
  assert.deepEqual(w.archivedCalls, [first.id]);
  assert.deepEqual(w.unarchivedCalls, [first.id]);
  assert.equal(res.threadsArchived, 0);
  assert.equal(res.envsRemoved, 0);
  assert.deepEqual(res.kept, [
    { kind: "env", id: env.id, reason: "visible-thread" },
  ]);
  assert.deepEqual(w.cleanedUp, []);
  assert.ok(existsSync(env.path));
});

test("release §2 п.2: taskCleanup external unarchive as visible blocks the series without a redundant unarchive", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "tcunvis");
  commitIn(env.path, "a.txt", "feat: cleanup probe");
  const tip = git(env.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const clock = { t: Date.now() };
  const first = { ...idle(clock, env.id), id: "thr_tcunvis_first" };
  const second = { ...idle(clock, env.id), id: "thr_tcunvis_second" };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [first, second] },
    clock,
  });
  bindDelegation(w, "T-TCUNVIS", env, tip);
  publishTask(w, "T-TCUNVIS", repo, published);

  const baseRun = w.deps.bbCli.run;
  let revived = false;
  w.deps.bbCli.run = async (args: string[]) => {
    const out = await baseRun(args);
    if (out.exitCode === 0 && args.join(" ") === `thread archive ${first.id}`) {
      first.archivedAt = null;
      first.visibility = "visible";
      revived = true;
    }
    return out;
  };

  const res = await w.jan.taskCleanup({
    taskKey: "T-TCUNVIS",
    repoPath: env.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(revived, true, "probe did not revive the first thread between archive calls");
  assert.deepEqual(w.archivedCalls, [first.id]);
  assert.deepEqual(w.unarchivedCalls, []);
  assert.equal(res.threadsArchived, 0);
  assert.equal(res.envsRemoved, 0);
  assert.deepEqual(res.kept, [
    { kind: "env", id: env.id, reason: "visible-thread" },
  ]);
  assert.deepEqual(w.cleanedUp, []);
  assert.ok(existsSync(env.path));
});

test("release §2 п.2: taskCleanup rollback skips the externally revived member and unarchives the rest", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "tcunroll");
  commitIn(env.path, "a.txt", "feat: cleanup probe");
  const tip = git(env.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const clock = { t: Date.now() };
  const zero = { ...idle(clock, env.id), id: "thr_tcunroll_zero" };
  const one = { ...idle(clock, env.id), id: "thr_tcunroll_one" };
  const two = { ...idle(clock, env.id), id: "thr_tcunroll_two" };
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [zero, one, two] },
    clock,
  });
  bindDelegation(w, "T-TCUNROLL", env, tip);
  publishTask(w, "T-TCUNROLL", repo, published);

  const baseRun = w.deps.bbCli.run;
  let revived = false;
  w.deps.bbCli.run = async (args: string[]) => {
    const out = await baseRun(args);
    if (out.exitCode === 0 && args.join(" ") === `thread archive ${one.id}`) {
      one.archivedAt = null;
      one.visibility = "visible";
      revived = true;
    }
    return out;
  };

  const res = await w.jan.taskCleanup({
    taskKey: "T-TCUNROLL",
    repoPath: env.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(revived, true, "probe did not revive the second archived thread");
  assert.deepEqual(w.archivedCalls, [zero.id, one.id]);
  assert.deepEqual(w.unarchivedCalls, [zero.id]);
  assert.equal(res.threadsArchived, 0);
  assert.equal(res.envsRemoved, 0);
  assert.deepEqual(res.kept, [
    { kind: "env", id: env.id, reason: "visible-thread" },
  ]);
  assert.deepEqual(w.cleanedUp, []);
  assert.ok(existsSync(env.path));
});

test("§34.2 (ADR-0037): isServiceWorktreePath and evaluateServiceWorktreePrunable identify and prune service worktrees", async () => {
  // Pattern matching
  assert.equal(isServiceWorktreePath("/repo/wt/release").isService, true);
  assert.equal(isServiceWorktreePath("/repo/wt/release/PLUG-123").isService, true);
  assert.equal(isServiceWorktreePath("/repo/wt/release/PLUG-123").taskKey, "PLUG-123");
  assert.equal(isServiceWorktreePath("/repo/wt/sync/PLUG-123").isService, true);
  assert.equal(isServiceWorktreePath("/repo/wt/sync/PLUG-123").taskKey, "PLUG-123");
  assert.equal(isServiceWorktreePath("/repo/wt/sync").isService, true);
  assert.equal(isServiceWorktreePath("/repo/wt/PLUG-123-1").isService, true);
  assert.equal(isServiceWorktreePath("/repo/wt/PLUG-123-1").taskKey, "PLUG-123");
  assert.equal(isServiceWorktreePath("/repo/worktrees/release-PLUG-123").isService, true);
  assert.equal(isServiceWorktreePath("/repo/worktrees/sync-PLUG-123").isService, true);
  assert.equal(isServiceWorktreePath("/repo/worktrees/PLUG-456-1").isService, true);
  assert.equal(isServiceWorktreePath("/repo/worktrees/PLUG-456-1").taskKey, "PLUG-456");
  assert.equal(isServiceWorktreePath("/repo/worktrees/PLUG-315-fix").isService, false);
  assert.equal(isServiceWorktreePath("/repo/worktrees/normal-user-copy").isService, false);
  assert.equal(isServiceWorktreePath("/repo/src").isService, false);

  // Prunability logic
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);

  // Insert a finished task PLUG-100
  store.insertTask({
    taskKey: "PLUG-100",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  });
  store.updateTask("PLUG-100", { status: "done" });

  const tempDir = makeTempDir("svc-wt");
  const resFinished = await evaluateServiceWorktreePrunable(
    join(tempDir, "wt/PLUG-100-1"),
    { store, cmd: createCmd() },
  );
  assert.equal(resFinished.prunable, true);
  assert.equal(resFinished.reason, "task-finished:done");

  // Active task PLUG-200 with finished delegations keeps copy
  store.insertTask({
    taskKey: "PLUG-200",
    projectId: "proj_main",
    coordinatorThreadId: "thr_coord",
    route: "feature",
    level: "complex",
  });
  store.updateTask("PLUG-200", { status: "running" });
  store.insert({
    taskKey: "PLUG-200",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_main",
    level: "complex",
    route: "route1",
    preset: "preset1",
    provider: "p1",
  });
  const del = store.delegationsByTask("PLUG-200")[0]!;
  store.setStatus(del.id, "done");

  mkdirSync(join(tempDir, "wt/PLUG-200-1"), { recursive: true });
  const resActive = await evaluateServiceWorktreePrunable(
    join(tempDir, "wt/PLUG-200-1"),
    { store, cmd: createCmd(), now: () => Date.now() },
    2 * 3600_000,
  );
  assert.equal(resActive.prunable, false);
  assert.equal(resActive.reason, "task-active");
});


// ── Coordinator worktrees (§16.9/§7, PLUG-392, ADR-0024) ───────────

test("§16.9: a bound coordinator env is kept «coordinator-live» — merged or not", async () => {
  const { repo, base } = makeRepo("jan-coord-");
  const env = addEnv(repo, base, "coord");
  commitIn(env.path, "w.txt", "feat: coordinator work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
  });
  w.worktrees.register(
    {
      projectId: env.projectId,
      coordinatorThreadId: "thr_coord",
      envId: env.id,
      worktreePath: env.path,
      branch: env.branchName,
    },
    w.clock.t,
  );
  // The copy is merged, clean and idle — a would-be removal candidate.
  let res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(env.id)!.reason, "coordinator-live");
  w.clock.t += 16 * 60_000;
  res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.removedBranches, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.deepEqual(w.cleanedUp, []);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "coordinator-live");
  assert.doesNotThrow(() =>
    git(repo, ["rev-parse", "--verify", env.branchName]),
  );
});

test("§16.9: env with a live orchestrator-role thread is protected without a binding", async () => {
  const { repo, base } = makeRepo("jan-coord-live-");
  const env = addEnv(repo, base, "coord");
  commitIn(env.path, "w.txt", "feat: coordinator work");
  mergeEnv(repo, env);
  const w = makeWorld({
    envs: [env],
    roles: { thr_coord: "orchestrator" },
    threads: {
      [env.id]: [
        {
          id: "thr_coord",
          status: "idle",
          archivedAt: null,
          updatedAt: Date.now() - 60_000,
          originPluginId: "orchestrator",
        },
      ],
    },
  });
  w.clock.t += 16 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
  assert.equal(w.janitor.item(env.id)!.reason, "coordinator-live");
});

test("§16.9/§7: an env BB no longer reports closes the binding — its branch stays protected", async () => {
  const { repo, base } = makeRepo("jan-coord-gone-");
  const env = addEnv(repo, base, "coord");
  commitIn(env.path, "w.txt", "feat: coordinator work");
  mergeEnv(repo, env);
  const w = makeWorld({ envs: [env], threads: {} });
  const binding = w.worktrees.register(
    {
      projectId: env.projectId,
      coordinatorThreadId: "thr_coord",
      envId: env.id,
      worktreePath: env.path,
      branch: env.branchName,
    },
    w.clock.t,
  );
  // BB retires the env itself — the binding follows it to
  // `env-removed`, and the merged bb/ branch is still shielded from
  // the sweep (state ≠ removed).
  w.envSpecs.length = 0;
  const res = await w.jan.run();
  assert.equal(w.worktrees.byId(binding.id)!.state, "env-removed");
  assert.equal(res.removedBranches, 0);
  assert.doesNotThrow(() =>
    git(repo, ["rev-parse", "--verify", env.branchName]),
  );
});

test("§16.9: taskCleanup keeps a bound coordinator env and branch (§22 п.5)", async () => {
  const { repo, base } = makeRepo("jan-coord-task-");
  const coord = addEnv(repo, base, "coord");
  commitIn(coord.path, "c.txt", "feat: coordinator copy");
  const worker = addEnv(repo, base, "worker");
  commitIn(worker.path, "w.txt", "feat: worker attempt");
  const workerTip = git(worker.path, ["rev-parse", "HEAD"]);
  const coordTip = git(coord.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [coord, worker],
    threads: {
      [coord.id]: [idle({ t: Date.now() }, coord.id)],
      [worker.id]: [idle({ t: Date.now() }, worker.id)],
    },
  });
  bindDelegation(w, "PLUG-392", worker, workerTip);
  // A delegation pointing at the coordinator env must not destroy it.
  bindDelegation(w, "PLUG-392", coord, coordTip);
  publishTask(w, "PLUG-392", repo, published);
  w.worktrees.register(
    {
      projectId: coord.projectId,
      coordinatorThreadId: "thr_coord",
      envId: coord.id,
      worktreePath: coord.path,
      branch: coord.branchName,
    },
    w.clock.t,
  );
  const res = await w.jan.taskCleanup({
    taskKey: "PLUG-392",
    repoPath: worker.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(res.envsRemoved, 1);
  assert.deepEqual(w.cleanedUp, [worker.id]);
  assert.ok(res.kept.some((k) => k.id === coord.id && k.reason === "coordinator-live"));
  assert.ok(existsSync(coord.path));
  assert.ok(!existsSync(worker.path));
  assert.doesNotThrow(() =>
    git(repo, ["rev-parse", "--verify", coord.branchName]),
  );
});

test("§16.9 п.1: taskCleanup keeps an env with a live coordinator thread — no binding yet", async () => {
  const { repo, base } = makeRepo("jan-coord-promoted-");
  // An executor promoted to coordinator: the env is still the task's
  // result env (§13.5 п.2), the thread now holds the orchestrator role
  // and the binding is not registered yet.
  const coord = addEnv(repo, base, "plug-392-promoted");
  commitIn(coord.path, "c.txt", "feat: promoted coordinator copy");
  const coordTip = git(coord.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [coord],
    roles: { [`thr_${coord.id}`]: "orchestrator" },
    threads: { [coord.id]: [idle({ t: Date.now() }, coord.id)] },
  });
  bindDelegation(w, "PLUG-392", coord, coordTip);
  publishTask(w, "PLUG-392", repo, published);
  const res = await w.jan.taskCleanup({
    taskKey: "PLUG-392",
    repoPath: coord.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(res.envsRemoved, 0);
  assert.ok(
    res.kept.some((k) => k.id === coord.id && k.reason === "coordinator-live"),
  );
  assert.ok(
    res.kept.some(
      (k) =>
        k.kind === "branch" &&
        k.id === coord.branchName &&
        k.reason === "coordinator-live",
    ),
  );
  assert.deepEqual(w.cleanedUp, []);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(coord.path));
  assert.doesNotThrow(() =>
    git(repo, ["rev-parse", "--verify", coord.branchName]),
  );
});

// ── §15.2 (r34.38, PLUG-474): 3 blind spots + visibility invariant ───

function addShellEnv(
  repo: string,
  shellsRoot: string,
  shellName: string,
  repoDirName: string,
  branchName: string,
  envId: string,
): EnvSpec {
  const shellDir = join(shellsRoot, shellName);
  mkdirSync(shellDir, { recursive: true });
  const wtPath = join(shellDir, repoDirName);
  git(repo, ["worktree", "add", wtPath, "-b", branchName]);
  return {
    id: envId,
    path: wtPath,
    branchName,
    projectId: "p_1",
    mergeBaseBranch: "origin/main",
  };
}

function addPlainDelegation(
  w: ReturnType<typeof makeWorld>,
  opts: {
    taskKey: string;
    env: EnvSpec;
    threadId: string;
    status: "done" | "reissued" | "cancelled" | "stalled" | "quota" | "failed" | "running";
    createdAt: number;
    finishedAt?: number | null;
    turnStartedAt?: number | null;
    setupErrors?: { step: string; message: string }[];
    reissueOf?: number | null;
  },
): number {
  const d = w.store.insert({
    taskKey: opts.taskKey,
    coordinatorThreadId: "c_1",
    level: "simple",
    route: "r",
    preset: "p",
    provider: "p",
  });
  w.store.setThreadInfo(d.id, opts.threadId);
  w.store.setRoundResult(d.id, {
    envId: opts.env.id,
    branch: opts.env.branchName,
    sha: git(opts.env.path, ["rev-parse", "HEAD"]),
    commits: 0,
    dirty: false,
  });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(
    `UPDATE delegations
     SET status = ?, created_at = ?, updated_at = ?, finished_at = ?,
         turn_started_at = ?, setup_errors = ?, reissue_of = ?
     WHERE id = ?`,
  ).run(
    opts.status,
    opts.createdAt,
    opts.finishedAt ?? opts.createdAt,
    opts.finishedAt === undefined ? opts.createdAt : opts.finishedAt,
    opts.turnStartedAt ?? null,
    JSON.stringify(opts.setupErrors ?? []),
    opts.reissueOf ?? null,
    d.id,
  );
  return d.id;
}

test("§15.2 config: afterZeroCommitFinish and supersededAfterTaskDone defaults, bounds and validation", () => {
  const def = parseJanitorConfig(JSON.stringify({ enabled: true })).config!;
  assert.equal(def.afterZeroCommitFinishMs, 3_600_000);
  assert.equal(def.supersededAfterTaskDoneMs, 48 * 3_600_000);

  const mins = parseJanitorConfig(
    JSON.stringify({
      enabled: true,
      afterZeroCommitFinish: "15m",
      supersededAfterTaskDone: "1h",
    }),
  ).config!;
  assert.equal(mins.afterZeroCommitFinishMs, 15 * 60_000);
  assert.equal(mins.supersededAfterTaskDoneMs, 3_600_000);

  const lowZero = parseJanitorConfig(
    JSON.stringify({ enabled: true, afterZeroCommitFinish: "14m" }),
  );
  assert.equal(lowZero.config, null);
  assert.ok(lowZero.errors.some((e) => e.path === "afterZeroCommitFinish"));

  const lowSup = parseJanitorConfig(
    JSON.stringify({ enabled: true, supersededAfterTaskDone: "59m" }),
  );
  assert.equal(lowSup.config, null);
  assert.ok(lowSup.errors.some((e) => e.path === "supersededAfterTaskDone"));

  const badFmt = parseJanitorConfig(
    JSON.stringify({
      enabled: true,
      afterZeroCommitFinish: "abc",
      supersededAfterTaskDone: "-1h",
    }),
  );
  assert.equal(badFmt.config, null);
  assert.ok(badFmt.errors.some((e) => e.path === "afterZeroCommitFinish"));
  assert.ok(badFmt.errors.some((e) => e.path === "supersededAfterTaskDone"));
});

test("§15.2 visibilityGate: visible and unknown-visibility threads are never auto-archived across all paths", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  // 1. Visible root chat with scope: "all", 0 own commits, idle > abandonedAfter -> visible-thread
  const eRoot = addEnv(repo, base, "vis-root", { createdAt: clock.t - 20 * 86_400_000 });
  const tRoot: ThreadSpec = {
    id: "t_vis_root",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 15 * 86_400_000,
    visibility: "visible",
  };

  // 2. Visible thread on afterZeroCommitFinish -> visible-thread
  const eZero = addEnv(repo, base, "vis-zero", { createdAt: clock.t - 2 * 3_600_000 });
  const tZero: ThreadSpec = {
    id: "t_vis_zero",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 3_600_000,
    parentThreadId: "c_1",
    visibility: "visible",
  };

  // 3. Visible thread on supersededAfterTaskDone -> visible-thread
  const eSup = addEnv(repo, base, "vis-sup", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eSup.path, "wip.txt", "feat: unmerged attempt");
  writeFileSync(join(eSup.path, "dirty.txt"), "unsaved\n");
  const tSup: ThreadSpec = {
    id: "t_vis_sup",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 80 * 3_600_000,
    parentThreadId: "c_1",
    visibility: "visible",
  };

  commitIn(repo, "pub.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);

  const w = makeWorld({
    envs: [eRoot, eZero, eSup],
    threads: {
      [eRoot.id]: [tRoot],
      [eZero.id]: [tZero],
      [eSup.id]: [tSup],
    },
    clock,
    config: CFG({ scope: "all", afterZeroCommitFinish: "1h", supersededAfterTaskDone: "48h" }),
  });
  addPlainDelegation(w, {
    taskKey: "T-VIS-Z",
    env: eZero,
    threadId: tZero.id,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-VIS-S",
    env: eSup,
    threadId: tSup.id,
    status: "done",
    createdAt: clock.t - 100 * 3_600_000,
    finishedAt: clock.t - 90 * 3_600_000,
  });
  const rel = w.store.insertRelease({
    taskKey: "T-VIS-S",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(
    clock.t - 60 * 3_600_000,
    rel.id,
  );

  await w.jan.run();
  w.clock.t += 20 * 60_000;
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.archivedThreads, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(eRoot.id)!.reason, "visible-thread");
  assert.equal(w.janitor.item(eZero.id)!.reason, "visible-thread");
  assert.equal(w.janitor.item(eSup.id)!.reason, "visible-thread");
  assert.equal(w.janitor.pendingBranches().length, 0);
  assert.equal(w.janitor.rescues().length, 0);

  // taskCleanup also refuses visible thread
  const tc = await w.jan.taskCleanup({
    taskKey: "T-VIS-S",
    repoPath: repo,
    publishedSha: pubSha,
    targetBranch: "main",
  });
  assert.equal(tc.envsRemoved, 0);
  assert.equal(tc.threadsArchived, 0);
  assert.ok(tc.kept.some((k) => k.id === eSup.id && k.reason === "visible-thread"));
});

test("§15.2 visibilityGate: missing/null/unknown visibility → visibility-unknown everywhere; owner-archived visible thread allowed", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  const eMerge = addEnv(repo, base, "unk-merge", { createdAt: clock.t - 3_600_000 });
  commitIn(eMerge.path, "m.txt", "feat: m");
  mergeEnv(repo, eMerge);

  const eZero = addEnv(repo, base, "unk-zero", { createdAt: clock.t - 2 * 3_600_000 });
  const eSup = addEnv(repo, base, "unk-sup", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eSup.path, "s.txt", "feat: s");

  const eCascade = addEnv(repo, base, "unk-casc", { createdAt: clock.t - 3_600_000 });
  commitIn(eCascade.path, "c.txt", "feat: c");
  mergeEnv(repo, eCascade);

  const eArchVis = addEnv(repo, base, "arch-vis", { createdAt: clock.t - 2 * 3_600_000 });

  commitIn(repo, "fin.txt", "feat: fin");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);

  const w = makeWorld({
    envs: [eMerge, eZero, eSup, eCascade, eArchVis],
    defaultVisibility: false,
    threads: {
      [eMerge.id]: [{ id: "t_um", status: "idle", archivedAt: null, updatedAt: clock.t - 15 * 86_400_000 }],
      [eZero.id]: [{ id: "t_uz", status: "idle", archivedAt: null, updatedAt: clock.t - 2 * 3_600_000, parentThreadId: "c_1", visibility: null }],
      [eSup.id]: [{ id: "t_us", status: "idle", archivedAt: null, updatedAt: clock.t - 80 * 3_600_000, parentThreadId: "c_1", visibility: "weird" }],
      [eCascade.id]: [
        { id: "t_cp", status: "idle", archivedAt: null, updatedAt: clock.t - 60_000, parentThreadId: "c_1", visibility: "hidden" },
        { id: "t_cc", status: "idle", archivedAt: null, updatedAt: clock.t - 60_000, parentThreadId: "t_cp" },
      ],
      [eArchVis.id]: [
        { id: "t_av_old", status: "idle", archivedAt: clock.t - 5000, updatedAt: clock.t - 5000, parentThreadId: "c_1", visibility: "visible" },
        { id: "t_av_hid", status: "idle", archivedAt: null, updatedAt: clock.t - 2 * 3_600_000, parentThreadId: "c_1", visibility: "hidden" },
      ],
    },
    clock,
    config: CFG({ scope: "all" }),
  });
  addPlainDelegation(w, {
    taskKey: "T-UZ",
    env: eZero,
    threadId: "t_uz",
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-US",
    env: eSup,
    threadId: "t_us",
    status: "done",
    createdAt: clock.t - 100 * 3_600_000,
    finishedAt: clock.t - 90 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-AV",
    env: eArchVis,
    threadId: "t_av_hid",
    status: "done",
    createdAt: clock.t - 50 * 60_000,
    finishedAt: clock.t - 50 * 60_000,
  });
  const rel = w.store.insertRelease({
    taskKey: "T-US",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(
    clock.t - 60 * 3_600_000,
    rel.id,
  );

  await w.jan.run();
  w.clock.t += 20 * 60_000;
  const res = await w.jan.run();
  // Only eArchVis (owner-archived visible + hidden live) is removed!
  assert.equal(res.removedCopies, 1);
  assert.deepEqual([...new Set(w.archivedCalls)], ["t_av_hid"]);
  assert.equal(w.janitor.item(eMerge.id)!.reason, "visibility-unknown");
  assert.equal(w.janitor.item(eZero.id)!.reason, "visibility-unknown");
  assert.equal(w.janitor.item(eSup.id)!.reason, "visibility-unknown");
  assert.equal(w.janitor.item(eCascade.id)!.reason, "visibility-unknown");

  const tc = await w.jan.taskCleanup({
    taskKey: "T-US",
    repoPath: repo,
    publishedSha: pubSha,
    targetBranch: "main",
  });
  assert.equal(tc.envsRemoved, 0);
  assert.ok(tc.kept.some((k) => k.id === eSup.id && k.reason === "visibility-unknown"));
});

test("§15.2 visibilityGate: thread becoming visible between scan and pre-archive re-read blocks archive", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const eZero = addEnv(repo, base, "race-vis", { createdAt: clock.t - 2 * 3_600_000 });
  const t: ThreadSpec = {
    id: "t_race",
    status: "idle",
    archivedAt: null,
    updatedAt: clock.t - 2 * 3_600_000,
    parentThreadId: "c_1",
    visibility: "hidden",
  };
  let calls = 0;
  const w = makeWorld({
    envs: [eZero],
    threads: { [eZero.id]: [t] },
    clock,
    onThreadListCall: (c) => {
      calls = c;
      // After initial double-pass (calls 1..2), flip to visible before pre-archive re-read
      if (c >= 3) t.visibility = "visible";
    },
  });
  addPlainDelegation(w, {
    taskKey: "T-RV",
    env: eZero,
    threadId: t.id,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  const res = await w.jan.run();
  assert.ok(calls >= 3);
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(eZero.id)!.reason, "visible-thread");
});

test("§15.2 afterZeroCommitFinish: terminal zero-commit rounds archive after 1h and defer branch deletion", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  const eDone = addEnv(repo, base, "z-done", { createdAt: clock.t - 2 * 3_600_000 });
  const eWait = addEnv(repo, base, "z-wait", { createdAt: clock.t - 30 * 60_000 });
  const eQuota = addEnv(repo, base, "z-quota", { createdAt: clock.t - 3 * 3_600_000 });
  const eUndecided = addEnv(repo, base, "z-undec", { createdAt: clock.t - 3 * 3_600_000 });
  const eCorrupt = addEnv(repo, base, "z-corrupt", { createdAt: clock.t - 3 * 3_600_000 });

  const w = makeWorld({
    envs: [eDone, eWait, eQuota, eUndecided, eCorrupt],
    threads: {
      [eDone.id]: [idle({ t: clock.t }, eDone.id)],
      [eWait.id]: [idle({ t: clock.t }, eWait.id)],
      [eQuota.id]: [idle({ t: clock.t }, eQuota.id)],
      [eUndecided.id]: [idle({ t: clock.t }, eUndecided.id)],
      [eCorrupt.id]: [idle({ t: clock.t }, eCorrupt.id)],
    },
    clock,
  });
  addPlainDelegation(w, {
    taskKey: "T-ZD",
    env: eDone,
    threadId: `thr_${eDone.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-ZW",
    env: eWait,
    threadId: `thr_${eWait.id}`,
    status: "cancelled",
    createdAt: clock.t - 30 * 60_000,
    finishedAt: clock.t - 30 * 60_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-ZQ",
    env: eQuota,
    threadId: `thr_${eQuota.id}`,
    status: "quota",
    createdAt: clock.t - 3 * 3_600_000,
    finishedAt: clock.t - 3 * 3_600_000,
    setupErrors: [{ step: "chain-exhausted", message: `no-next-route@${clock.t - 2 * 3_600_000}` }],
  });
  addPlainDelegation(w, {
    taskKey: "T-ZU",
    env: eUndecided,
    threadId: `thr_${eUndecided.id}`,
    status: "quota",
    createdAt: clock.t - 3 * 3_600_000,
    finishedAt: clock.t - 3 * 3_600_000,
    setupErrors: [{ step: "reissue-decision-pending", message: "watchdog" }],
  });
  const badId = addPlainDelegation(w, {
    taskKey: "T-ZC",
    env: eCorrupt,
    threadId: `thr_${eCorrupt.id}`,
    status: "stalled",
    createdAt: clock.t - 3 * 3_600_000,
    finishedAt: clock.t - 3 * 3_600_000,
  });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE delegations SET setup_errors = '{bad' WHERE id = ?`).run(badId);

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 2);
  assert.equal(res.removedBranches, 0);
  assert.deepEqual(w.cleanedUp, []);
  assert.deepEqual(w.archivedCalls.sort(), [`thr_${eDone.id}`, `thr_${eQuota.id}`].sort());
  assert.equal(w.janitor.item(eDone.id)!.reason, "branch-delete-pending");
  assert.equal(w.janitor.item(eWait.id)!.reason, "zero-commit-wait");
  assert.equal(w.janitor.item(eUndecided.id)!.reason, "reissue-undecided");
  assert.equal(w.janitor.item(eCorrupt.id)!.reason, "delegation-unknown");
  assert.equal(w.janitor.pendingBranches().length, 2);

  // Grace period passes -> BB removes worktrees -> next run deletes branches via transaction
  git(repo, ["worktree", "remove", "--force", eDone.path]);
  git(repo, ["worktree", "remove", "--force", eQuota.path]);
  const res2 = await w.jan.run();
  assert.equal(res2.removedBranches, 2);
  assert.equal(w.janitor.pendingBranches().length, 0);
  assert.equal(w.janitor.item(eDone.id)!.reason, "branch-deleted");
  assert.throws(() => git(repo, ["rev-parse", "--verify", eDone.branchName]));
  assert.throws(() => git(repo, ["rev-parse", "--verify", eQuota.branchName]));
});

test("§15.2 afterZeroCommitFinish: hidden files or untracked file between scan and archive hold copy", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const eHid = addEnv(repo, base, "z-hid", { createdAt: clock.t - 2 * 3_600_000 });
  const eUntracked = addEnv(repo, base, "z-ut", { createdAt: clock.t - 2 * 3_600_000 });

  const wHid = makeWorld({
    envs: [eHid],
    threads: { [eHid.id]: [idle({ t: clock.t }, eHid.id)] },
    clock,
    onThreadListCall: (c) => {
      if (c === 3) {
        git(eHid.path, ["update-index", "--skip-worktree", "f.txt"]);
        writeFileSync(join(eHid.path, "f.txt"), "hidden race\n");
      }
    },
  });
  addPlainDelegation(wHid, {
    taskKey: "T-ZH",
    env: eHid,
    threadId: `thr_${eHid.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  const resHid = await wHid.jan.run();
  assert.equal(resHid.removedCopies, 0);
  assert.deepEqual(wHid.archivedCalls, []);
  assert.equal(wHid.janitor.item(eHid.id)!.reason, "hidden-changes");

  const wUt = makeWorld({
    envs: [eUntracked],
    threads: { [eUntracked.id]: [idle({ t: clock.t }, eUntracked.id)] },
    clock,
    onThreadListCall: (c) => {
      if (c === 3) {
        writeFileSync(join(eUntracked.path, "new-untracked.txt"), "race\n");
      }
    },
  });
  addPlainDelegation(wUt, {
    taskKey: "T-ZU2",
    env: eUntracked,
    threadId: `thr_${eUntracked.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });

  const resUt = await wUt.jan.run();
  assert.equal(resUt.removedCopies, 0);
  assert.deepEqual(wUt.archivedCalls, []);
  assert.equal(wUt.janitor.item(eUntracked.id)!.reason, "tree-changed");
});

test("§15.2 reflogProof: disabled reflog (A->X->A) keeps copy on both fast paths without queue row", async () => {
  const { repo, base } = makeRepo();
  git(repo, ["config", "core.logAllRefUpdates", "false"]);
  const e = addEnv(repo, base, "no-reflog", { createdAt: 1_700_000_000_000 - 100 * 3_600_000 });
  // Create commit X then reset back to A while reflog is disabled
  const tipA = git(e.path, ["rev-parse", "HEAD"]);
  commitIn(e.path, "x.txt", "feat: commit X");
  const tipX = git(e.path, ["rev-parse", "HEAD"]);
  git(e.path, ["reset", "--hard", tipA]);

  commitIn(repo, "pub.txt", "feat: pub");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);

  const clock = { t: 1_700_000_000_000 };
  const w = makeWorld({
    envs: [e],
    threads: { [e.id]: [idle({ t: clock.t }, e.id)] },
    clock,
  });
  addPlainDelegation(w, {
    taskKey: "T-NR",
    env: e,
    threadId: `thr_${e.id}`,
    status: "done",
    createdAt: clock.t - 90 * 3_600_000,
    finishedAt: clock.t - 80 * 3_600_000,
  });
  const rel = w.store.insertRelease({
    taskKey: "T-NR",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(
    clock.t - 60 * 3_600_000,
    rel.id,
  );

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(w.janitor.item(e.id)!.reason, "reflog-disabled");
  assert.equal(w.janitor.pendingBranches().length, 0);
  assert.equal(w.janitor.rescues().length, 0);
  git(repo, ["cat-file", "-e", tipX]);
});

test("§15.2 supersededAfterTaskDone: intermediate round insured silently, PR timing/backfill, and comment wake vs real revive", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  // Round 1 (superseded, detached HEAD A, branch on unmerged B, dirty + hidden edit)
  const e1 = addEnv(repo, base, "sup-1", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(e1.path, "b.txt", "feat: branch B");
  const tipB = git(e1.path, ["rev-parse", "HEAD"]);
  git(e1.path, ["checkout", "--detach", "HEAD~1"]);
  commitIn(e1.path, "a.txt", "feat: detached A");
  const tipA = git(e1.path, ["rev-parse", "HEAD"]);
  writeFileSync(join(e1.path, "dirty.txt"), "unsaved\n");

  // Round 2 (clean detached A, unmerged B)
  const e2 = addEnv(repo, base, "sup-2", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(e2.path, "c2.txt", "feat: clean B");
  git(e2.path, ["checkout", "--detach", "HEAD~1"]);
  commitIn(e2.path, "a2.txt", "feat: clean A");

  // PR backfill env (no pr_closed_at and no pr.merged event; dirty so ordinary afterMerge skips it)
  const ePrOld = addEnv(repo, base, "sup-pr", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(ePrOld.path, "p.txt", "feat: pr attempt");
  writeFileSync(join(ePrOld.path, "pr-wip.txt"), "unsaved\n");

  // Revived env after release (turn_started_at > completedAt) with dirty WIP -> NOT superseded
  const eRev = addEnv(repo, base, "sup-rev", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eRev.path, "r.txt", "feat: revived");
  writeFileSync(join(eRev.path, "rev-wip.txt"), "revived-wip\n");

  commitIn(repo, "final.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);

  const t1: ThreadSpec = {
    id: "t_sup1",
    status: "idle",
    archivedAt: null,
    // Tracker comment bumped updatedAt AFTER release — must still be superseded!
    updatedAt: clock.t - 1_000,
    parentThreadId: "c_1",
    visibility: "hidden",
  };
  const w = makeWorld({
    envs: [e1, e2, ePrOld, eRev],
    threads: {
      [e1.id]: [t1],
      [e2.id]: [idle({ t: clock.t }, e2.id)],
      [ePrOld.id]: [idle({ t: clock.t }, ePrOld.id)],
      [eRev.id]: [idle({ t: clock.t }, eRev.id)],
    },
    clock,
  });

  const completedAt = clock.t - 60 * 3_600_000;
  addPlainDelegation(w, {
    taskKey: "T-SUP-1",
    env: e1,
    threadId: t1.id,
    status: "done",
    createdAt: completedAt - 30 * 3_600_000,
    finishedAt: completedAt - 20 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-SUP-1",
    env: e2,
    threadId: `thr_${e2.id}`,
    status: "done",
    createdAt: completedAt - 25 * 3_600_000,
    finishedAt: completedAt - 15 * 3_600_000,
  });
  const rel1 = w.store.insertRelease({
    taskKey: "T-SUP-1",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel1.id, { status: "published", publishedSha: pubSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  // Delete release.published event and shift updated_at forward — only terminal_at counts!
  db.prepare(`DELETE FROM events WHERE kind = 'release.published'`).run();
  db.prepare(`UPDATE releases SET terminal_at = ?, updated_at = ? WHERE id = ?`).run(
    completedAt,
    clock.t - 1_000,
    rel1.id,
  );

  // Old merged PR without pr_closed_at or pr.merged event
  addPlainDelegation(w, {
    taskKey: "T-SUP-PR",
    env: ePrOld,
    threadId: `thr_${ePrOld.id}`,
    status: "done",
    createdAt: clock.t - 90 * 3_600_000,
    finishedAt: clock.t - 80 * 3_600_000,
  });
  const relPr = w.store.insertRelease({
    taskKey: "T-SUP-PR",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "bb/pr-final",
    targetAction: "pr",
    targetBranch: "main",
    repoRoot: repo,
  });
  db.prepare(`UPDATE releases SET pr_state = 'open' WHERE id = ?`).run(relPr.id);
  assert.equal(w.store.transitionPrState(relPr.id, ["open"], "merged"), true);
  w.store.updateRelease(relPr.id, { status: "published", publishedSha: pubSha });
  db.prepare(`DELETE FROM events WHERE kind = 'pr.merged'`).run();
  db.prepare(`UPDATE releases SET pr_closed_at = NULL WHERE id = ?`).run(relPr.id);

  // Revived after release
  addPlainDelegation(w, {
    taskKey: "T-SUP-REV",
    env: eRev,
    threadId: `thr_${eRev.id}`,
    status: "done",
    createdAt: completedAt - 20 * 3_600_000,
    finishedAt: completedAt - 10 * 3_600_000,
    turnStartedAt: completedAt + 60_000,
  });
  const relRev = w.store.insertRelease({
    taskKey: "T-SUP-REV",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(relRev.id, { status: "published", publishedSha: pubSha });
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(completedAt, relRev.id);

  // Dry-run does NOT backfill pr_closed_at and writes NO refs
  const dryRes = await w.jan.run({ dryRun: true });
  assert.equal(dryRes.removedCopies, 0);
  assert.equal(w.store.getRelease(relPr.id)!.pr_closed_at, null);
  assert.equal(w.janitor.rescues().length, 0);
  assert.ok(dryRes.readyItems.some((i) => i.envId === e1.id && i.reason === "superseded-ready"));

  // Apply run: e1 and e2 archived + insured silently; ePrOld gets pr_closed_at backfilled & waits; eRev not superseded
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 2);
  assert.deepEqual(w.sent, []);
  assert.equal(w.store.getRelease(relPr.id)!.pr_closed_at, clock.t);
  assert.equal(w.janitor.item(ePrOld.id)!.reason, "superseded-wait");
  assert.notEqual(w.janitor.item(eRev.id)!.reason, "superseded-ready");

  // Verify refs for e1 (dirty -> rescue + rescue-tip for B) and e2 (clean -> two rescue-tip refs)
  const snapRef1 = `refs/orchestrator/rescue/${t1.id}`;
  assert.equal(git(repo, ["rev-parse", `${snapRef1}^1`]), tipA);
  git(repo, ["rev-parse", "--verify", `refs/orchestrator/rescue-tip/${t1.id}/${tipB}`]);
  const e2Tips = git(repo, ["for-each-ref", "--format=%(refname)", `refs/orchestrator/rescue-tip/thr_${e2.id}/`]);
  assert.equal(e2Tips.split("\n").filter(Boolean).length, 2);
  assert.equal(
    git(repo, ["for-each-ref", "--format=%(refname)", `refs/orchestrator/rescue/thr_${e2.id}`]),
    "",
  );
  assert.ok(w.janitor.rescues().every((r) => r.notified === 1));

  // Archive hook firing right after janitor on e1 is a silent no-op!
  await w.jan.onThreadArchived({
    id: t1.id,
    environmentId: e1.id,
    parentThreadId: "c_1",
  });
  assert.deepEqual(w.sent, []);
  assert.equal(
    git(repo, ["for-each-ref", "--format=%(refname)", `refs/orchestrator/rescue/${t1.id}`]).split("\n").filter(Boolean).length,
    1,
  );

  // 48h later ePrOld becomes superseded too (while revived dirty eRev is kept "dirty")
  const wLate = makeWorld({
    envs: [ePrOld, eRev],
    threads: {
      [ePrOld.id]: [idle({ t: clock.t }, ePrOld.id)],
      [eRev.id]: [idle({ t: clock.t }, eRev.id)],
    },
    clock: { t: clock.t + 48 * 3_600_000 + 1000 },
    config: CFG({ intervalMinutes: 1440 }),
  });
  const jLate = createJanitor({
    ...wLate.deps,
    janitor: new JanitorStore(db),
    store: new DelegationStore(db),
  });
  const resPr = await jLate.run();
  assert.equal(resPr.removedCopies, 1);
  assert.deepEqual(wLate.archivedCalls, [`thr_${ePrOld.id}`]);
  assert.equal(new JanitorStore(db).item(eRev.id)!.reason, "abandoned-dirty");
});

test("§15.2 snapshot + hiddenChangedFiles e2e on real git: skip-worktree, staged-only, deleted hidden, symlink, sparse-checkout, intent-to-add, update-index forms", async () => {
  const { repo, base } = makeRepo();

  // Regression check: normative update-index constants (--stdin is always last; wrong order exits 129)
  for (const args of [
    UPDATE_INDEX_CLEAR_FLAGS_ARGS,
    UPDATE_INDEX_ADD_REMOVE_ARGS,
    UPDATE_INDEX_FORCE_REMOVE_ARGS,
    UPDATE_INDEX_ADD_ARGS,
  ]) {
    assert.equal(args[args.length - 1], "--stdin");
  }
  const tmpRepo = makeTempDir("jan-ui-");
  execFileSync("git", ["init", "-b", "main", tmpRepo]);
  git(tmpRepo, ["config", "user.name", "A"]);
  git(tmpRepo, ["config", "user.email", "a@x.io"]);
  writeFileSync(join(tmpRepo, "a.txt"), "1\n");
  writeFileSync(join(tmpRepo, "del.txt"), "2\n");
  symlinkSync("target1", join(tmpRepo, "lnk"));
  git(tmpRepo, ["add", "."]);
  git(tmpRepo, ["commit", "-m", "init"]);
  const baseTree = git(tmpRepo, ["rev-parse", "HEAD^{tree}"]);
  const tmpIdx = join(makeTempDir("jan-idx-"), "idx");
  execFileSync("git", ["-C", tmpRepo, "read-tree", baseTree], {
    env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
  });
  writeFileSync(join(tmpRepo, "a.txt"), "1-mod\n");
  rmSync(join(tmpRepo, "del.txt"));
  rmSync(join(tmpRepo, "lnk"));
  symlinkSync("target2", join(tmpRepo, "lnk"));
  execFileSync("git", ["-C", tmpRepo, ...UPDATE_INDEX_CLEAR_FLAGS_ARGS], {
    env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
    input: "a.txt\0del.txt\0lnk\0",
  });
  execFileSync("git", ["-C", tmpRepo, ...UPDATE_INDEX_ADD_REMOVE_ARGS], {
    env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
    input: "a.txt\0del.txt\0lnk\0",
  });
  writeFileSync(join(tmpRepo, "extra.txt"), "e\n");
  execFileSync("git", ["-C", tmpRepo, ...UPDATE_INDEX_ADD_ARGS], {
    env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
    input: "extra.txt\0",
  });
  execFileSync("git", ["-C", tmpRepo, ...UPDATE_INDEX_FORCE_REMOVE_ARGS], {
    env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
    input: "extra.txt\0",
  });
  assert.throws(
    () =>
      execFileSync("git", ["-C", tmpRepo, "update-index", "-z", "--stdin", "--add", "--remove"], {
        env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
        input: "a.txt\0",
        stdio: "pipe",
      }),
    (err: { status?: number }) => err.status === 129,
  );

  // Full snapshot/restore tests across (а)..(ж)
  // Setup tracked files for hidden/staged/symlink/ita tests
  writeFileSync(join(repo, "hid.txt"), "hid-base\n");
  writeFileSync(join(repo, "staged.txt"), "staged-base\n");
  writeFileSync(join(repo, "delhid.txt"), "del-base\n");
  writeFileSync(join(repo, "target-a.txt"), "target-a\n");
  symlinkSync("target-a.txt", join(repo, "sym"));
  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(repo, "sub", "incone.txt"), "incone\n");
  mkdirSync(join(repo, "outside"), { recursive: true });
  writeFileSync(join(repo, "outside", "out.txt"), "out\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.tmp\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: fixtures"]);
  git(repo, ["push", "origin", "main"]);

  // (б)+(в)+(г)+(д)+(ж) combined in envSnap:
  const envSnap = addEnv(repo, base, "snap-e2e");
  // (а)/(б) skip-worktree edit
  git(envSnap.path, ["update-index", "--skip-worktree", "hid.txt"]);
  writeFileSync(join(envSnap.path, "hid.txt"), "hid-edited\n");
  // (в) staged-only: stage new content, then restore worktree to base
  writeFileSync(join(envSnap.path, "staged.txt"), "stagedmod\n");
  git(envSnap.path, ["add", "staged.txt"]);
  writeFileSync(join(envSnap.path, "staged.txt"), "staged-base\n");
  // (г) deleted hidden file (sparse-checkout off)
  git(envSnap.path, ["update-index", "--skip-worktree", "delhid.txt"]);
  rmSync(join(envSnap.path, "delhid.txt"));
  // (д) symlink with skip-worktree target changed
  git(envSnap.path, ["update-index", "--skip-worktree", "sym"]);
  rmSync(join(envSnap.path, "sym"));
  symlinkSync("target-b.txt", join(envSnap.path, "sym"));
  // (ж) intent-to-add: normal newf, ignored with -N -f, and deleted ita
  writeFileSync(join(envSnap.path, "newf.txt"), "ita-newf\n");
  git(envSnap.path, ["add", "-N", "newf.txt"]);
  writeFileSync(join(envSnap.path, "ignored.tmp"), "ita-ignored\n");
  git(envSnap.path, ["add", "-N", "-f", "ignored.tmp"]);
  writeFileSync(join(envSnap.path, "gone-ita.txt"), "gone\n");
  git(envSnap.path, ["add", "-N", "gone-ita.txt"]);
  rmSync(join(envSnap.path, "gone-ita.txt"));
  // untracked file
  writeFileSync(join(envSnap.path, "untracked.txt"), "untracked-data\n");

  const idxBeforeFiles = git(envSnap.path, ["ls-files", "-s", "-v"]);
  const idxBeforeDebug = git(envSnap.path, ["ls-files", "--debug"]);

  const w = makeWorld({
    envs: [envSnap],
    threads: {
      [envSnap.id]: [
        { ...idle({ t: Date.now() }, envSnap.id), archivedAt: Date.now() },
      ],
    },
  });
  await w.jan.onThreadArchived({
    id: "t_e2e",
    environmentId: envSnap.id,
    parentThreadId: "c_1",
  });
  // Real index entries and flags must not be altered by snapshot
  assert.equal(git(envSnap.path, ["ls-files", "-s", "-v"]), idxBeforeFiles);
  assert.equal(git(envSnap.path, ["ls-files", "--debug"]), idxBeforeDebug);

  const ref = "refs/orchestrator/rescue/t_e2e";
  const restoreDir = join(base, "restored-e2e");
  git(repo, ["worktree", "add", restoreDir, `${ref}^1`]);
  git(restoreDir, ["stash", "apply", "--index", ref]);
  assert.equal(readFileSync(join(restoreDir, "hid.txt"), "utf8"), "hid-edited\n");
  assert.equal(git(restoreDir, ["show", ":staged.txt"]), "stagedmod");
  assert.match(git(restoreDir, ["status", "--short"]), /MM staged\.txt/);
  assert.equal(existsSync(join(restoreDir, "delhid.txt")), false);
  assert.equal(execFileSync("readlink", [join(restoreDir, "sym")], { encoding: "utf8" }).trim(), "target-b.txt");
  assert.equal(readFileSync(join(restoreDir, "newf.txt"), "utf8"), "ita-newf\n");
  assert.equal(readFileSync(join(restoreDir, "ignored.tmp"), "utf8"), "ita-ignored\n");
  assert.equal(readFileSync(join(restoreDir, "untracked.txt"), "utf8"), "untracked-data\n");
  assert.equal(existsSync(join(restoreDir, "gone-ita.txt")), false);
  git(repo, ["worktree", "remove", "--force", restoreDir]);

  // (е) Cone sparse-checkout outside cone = clean (not deleted)
  const envSparse = addEnv(repo, base, "sparse");
  git(envSparse.path, ["sparse-checkout", "init", "--cone"]);
  git(envSparse.path, ["sparse-checkout", "set", "sub"]);
  assert.equal(existsSync(join(envSparse.path, "outside", "out.txt")), false);
  const wSparse = makeWorld({
    envs: [envSparse],
    threads: {
      [envSparse.id]: [
        { ...idle({ t: Date.now() }, envSparse.id), archivedAt: Date.now() },
      ],
    },
  });
  await wSparse.jan.onThreadArchived({
    id: "t_sparse",
    environmentId: envSparse.id,
    parentThreadId: "c_1",
  });
  assert.equal(
    git(repo, ["for-each-ref", "--format=%(refname)", "refs/orchestrator/rescue/t_sparse"]),
    "",
  );
  // Deleting inside cone is a real hidden change -> saved
  git(envSparse.path, ["update-index", "--skip-worktree", "sub/incone.txt"]);
  rmSync(join(envSparse.path, "sub", "incone.txt"));
  await wSparse.jan.onThreadArchived({
    id: "t_sparse2",
    environmentId: envSparse.id,
    parentThreadId: "c_1",
  });
  git(repo, ["rev-parse", "--verify", "refs/orchestrator/rescue/t_sparse2"]);

  // (з) stash create nonzero exit with empty stdout -> partial / rescue-failed
  const envFailStash = addEnv(repo, base, "fail-stash");
  writeFileSync(join(envFailStash.path, "hid.txt"), "dirty\n");
  const wFail = makeWorld({
    envs: [envFailStash],
    threads: {
      [envFailStash.id]: [
        { ...idle({ t: Date.now() }, envFailStash.id), archivedAt: Date.now() },
      ],
    },
    cmd: {
      run: async (f, a, o) =>
        a.includes("stash") && a.includes("create")
          ? { exitCode: 1, stdout: "", stderr: "" }
          : realCmd.run(f, a, o),
    },
  });
  await wFail.jan.onThreadArchived({
    id: "t_stash_fail",
    environmentId: envFailStash.id,
    parentThreadId: "c_1",
  });
  assert.equal(
    git(repo, ["for-each-ref", "--format=%(refname)", "refs/orchestrator/rescue/t_stash_fail"]),
    "",
  );
  assert.match(wFail.sent[0]!.text, /НЕ удался/);
});

test("§15.2 deferred branch queue: A->X->A races, restart with 0 envs, prunable wait, and held in report", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  // 1. Race (a): A -> X -> A between watermark check and prepare -> abort, held branch-reflog-changed
  const eRaceA = addEnv(repo, base, "race-a", { createdAt: clock.t - 2 * 3_600_000 });
  const tipA = git(eRaceA.path, ["rev-parse", "HEAD"]);
  let raceATriggered = false;
  const wA = makeWorld({
    envs: [eRaceA],
    threads: { [eRaceA.id]: [idle({ t: clock.t }, eRaceA.id)] },
    clock,
    branchDeleteHooks: {
      beforePrepare: ({ commonDir, branch }) => {
        if (raceATriggered || branch !== eRaceA.branchName) return;
        raceATriggered = true;
        writeFileSync(join(repo, "rx.txt"), "rx\n");
        const t = git(repo, ["rev-parse", "HEAD^{tree}"]);
        const xSha = git(repo, ["commit-tree", t, "-p", tipA, "-m", "race X"]);
        git(repo, ["update-ref", `refs/heads/${branch}`, xSha, tipA]);
        git(repo, ["update-ref", `refs/heads/${branch}`, tipA, xSha]);
        assert.ok(commonDir.length > 0);
      },
    },
  });
  addPlainDelegation(wA, {
    taskKey: "T-RA",
    env: eRaceA,
    threadId: `thr_${eRaceA.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await wA.jan.run();
  assert.equal(wA.janitor.pendingBranches().length, 1);
  git(repo, ["worktree", "remove", "--force", eRaceA.path]);
  await wA.jan.run();
  const rowA = wA.janitor.branchPendingRows()[0]!;
  assert.equal(rowA.state, "held");
  assert.equal(rowA.reason, "branch-reflog-changed");
  assert.equal(git(repo, ["rev-parse", `refs/heads/${eRaceA.branchName}`]), tipA);
  const repA = await wA.jan.report();
  assert.ok(repA.abandoned.some((i) => i.branch === eRaceA.branchName && i.reason === "branch-reflog-changed"));

  // 2. Race (b): attempt update-ref while prepare holds lock -> cannot lock ref; commit succeeds
  const eRaceB = addEnv(repo, base, "race-b", { createdAt: clock.t - 2 * 3_600_000 });
  const tipB = git(eRaceB.path, ["rev-parse", "HEAD"]);
  let lockDenied = false;
  const wB = makeWorld({
    envs: [eRaceB],
    threads: { [eRaceB.id]: [idle({ t: clock.t }, eRaceB.id)] },
    clock,
    branchDeleteHooks: {
      beforeCommit: ({ branch }) => {
        if (branch !== eRaceB.branchName) return;
        const xSha = git(repo, ["commit-tree", git(repo, ["rev-parse", "HEAD^{tree}"]), "-p", tipB, "-m", "locked X"]);
        try {
          execFileSync("git", ["-C", repo, "update-ref", `refs/heads/${branch}`, xSha], { stdio: "pipe" });
        } catch (err) {
          const msg = String((err as { stderr?: Buffer }).stderr ?? "");
          assert.match(msg, /cannot lock ref/i);
          lockDenied = true;
        }
      },
    },
  });
  addPlainDelegation(wB, {
    taskKey: "T-RB",
    env: eRaceB,
    threadId: `thr_${eRaceB.id}`,
    status: "cancelled",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await wB.jan.run();
  git(repo, ["worktree", "remove", "--force", eRaceB.path]);
  // New janitor instance with 0 envs and empty repoRoots -> processes via repo_common_dir
  const wB2 = makeWorld({
    envs: [],
    threads: {},
    clock,
    branchDeleteHooks: wB.deps.branchDeleteHooks,
  });
  const dbB = (wB.store as unknown as { db: import("better-sqlite3").Database }).db;
  const jB2 = createJanitor({
    ...wB2.deps,
    janitor: new JanitorStore(dbB),
    store: new DelegationStore(dbB),
  });
  const resB2 = await jB2.run();
  assert.equal(lockDenied, true);
  assert.equal(resB2.removedBranches, 1);
  assert.equal(new JanitorStore(dbB).branchPendingRows()[0]!.state, "deleted");
  assert.throws(() => git(repo, ["rev-parse", "--verify", eRaceB.branchName]));

  // 3. Race (c): drop stdin after prepare without commit -> branch & reflog intact, no .lock left, row stays pending
  const eRaceC = addEnv(repo, base, "race-c", { createdAt: clock.t - 2 * 3_600_000 });
  const wC = makeWorld({
    envs: [eRaceC],
    threads: { [eRaceC.id]: [idle({ t: clock.t }, eRaceC.id)] },
    clock,
    branchDeleteHooks: {
      beforeCommit: () => true,
    },
  });
  addPlainDelegation(wC, {
    taskKey: "T-RC",
    env: eRaceC,
    threadId: `thr_${eRaceC.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await wC.jan.run();
  git(repo, ["worktree", "remove", "--force", eRaceC.path]);
  await wC.jan.run();
  assert.equal(wC.janitor.branchPendingRows()[0]!.state, "pending");
  git(repo, ["rev-parse", "--verify", eRaceC.branchName]);
  assert.equal(existsSync(join(repo, ".git", "refs", "heads", `${eRaceC.branchName}.lock`)), false);
});

test("§15.2 empty shells: rmdir removes old empty thr_<id>-<n> shells, even at 0 envs; protects live/young/non-empty/non-matching", async () => {
  const { repo, base } = makeRepo();
  const shellsRoot = join(base, "wt-shells");
  mkdirSync(shellsRoot, { recursive: true });
  const clock = { t: 1_700_000_000_000 };

  const eDone = addShellEnv(repo, shellsRoot, "thr_abc1-1", "repo", "bb/sh1", "e_sh1");
  const eLive = addShellEnv(repo, shellsRoot, "thr_abc2-1", "repo", "bb/sh2", "e_sh2");
  const nonEmptyShell = join(shellsRoot, "thr_abc3-2");
  mkdirSync(nonEmptyShell, { recursive: true });
  writeFileSync(join(nonEmptyShell, "keep.txt"), "data\n");
  const youngShell = join(shellsRoot, "thr_abc4-1");
  mkdirSync(youngShell, { recursive: true });
  const foreignDir = join(shellsRoot, "not-a-shell");
  mkdirSync(foreignDir, { recursive: true });

  // Backdate mtime > 15m for old shells; keep youngShell fresh (< 15m)
  const oldSec = (clock.t - 20 * 60_000) / 1000;
  utimesSync(join(shellsRoot, "thr_abc1-1"), oldSec, oldSec);
  utimesSync(nonEmptyShell, oldSec, oldSec);
  utimesSync(foreignDir, oldSec, oldSec);
  const youngSec = (clock.t - 5 * 60_000) / 1000;
  utimesSync(youngShell, youngSec, youngSec);

  const w = makeWorld({
    envs: [eDone, eLive],
    threads: {
      [eDone.id]: [idle({ t: clock.t }, eDone.id)],
      [eLive.id]: [{ ...idle({ t: clock.t }, eLive.id), status: "active" }],
    },
    clock,
    worktreesRoot: shellsRoot,
  });
  addPlainDelegation(w, {
    taskKey: "T-SH1",
    env: eDone,
    threadId: `thr_${eDone.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });

  // First run archives eDone and saves worktreesRoots
  await w.jan.run();
  // Simulate BB retiring eDone's nested repo dir, leaving empty thr_abc1-1
  git(repo, ["worktree", "remove", "--force", eDone.path]);
  utimesSync(join(shellsRoot, "thr_abc1-1"), oldSec, oldSec);

  // Second run: even with 0 envs returned by BB, saved worktreesRoots triggers rmdir of thr_abc1-1!
  const w0 = createJanitor({
    ...w.deps,
    bbCli: {
      run: async (args) => {
        if (args.join(" ").startsWith("environment list")) return ok("[]");
        return w.deps.bbCli.run(args);
      },
    },
  });
  const res0 = await w0.run();
  assert.equal(res0.emptyShellsRemoved, 1);
  assert.equal(existsSync(join(shellsRoot, "thr_abc1-1")), false);
  assert.equal(existsSync(nonEmptyShell), true);
  assert.equal(existsSync(youngShell), true);
  assert.equal(existsSync(foreignDir), true);

  // If environment list fails, empty shells are NOT touched (fail-closed)
  const preEmpty = join(shellsRoot, "thr_abc5-1");
  mkdirSync(preEmpty, { recursive: true });
  utimesSync(preEmpty, oldSec, oldSec);
  const wFailEnv = createJanitor({
    ...w.deps,
    bbCli: {
      run: async (args) => {
        if (args.join(" ").startsWith("environment list")) return fail("api down");
        return w.deps.bbCli.run(args);
      },
    },
  });
  const resFail = await wFailEnv.run();
  assert.equal(resFail.emptyShellsRemoved, 0);
  assert.equal(existsSync(preEmpty), true);

  // Corrupt worktreesRoots skips shell cleanup without overwriting meta
  w.janitor.setMeta("worktreesRoots", "{corrupt");
  const resCorrupt = await w0.run();
  assert.equal(resCorrupt.emptyShellsRemoved, 0);
  assert.equal(existsSync(preEmpty), true);
  assert.equal(w.janitor.meta("worktreesRoots"), "{corrupt");
});

test("§15.2 afterZeroCommitFinish: crash-before-reissue, markFailedFinal, reissued, stalled-with-successor, deleted hidden, head-changed, expired reflog", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  const eCrash = addEnv(repo, base, "zc-crash", { createdAt: clock.t - 4 * 3_600_000 });
  const eFail = addEnv(repo, base, "zc-fail", { createdAt: clock.t - 4 * 3_600_000 });
  const eReissued = addEnv(repo, base, "zc-reis", { createdAt: clock.t - 4 * 3_600_000 });
  const eSucc = addEnv(repo, base, "zc-succ", { createdAt: clock.t - 4 * 3_600_000 });
  const eSuccChild = addEnv(repo, base, "zc-succ-c", { createdAt: clock.t - 4 * 3_600_000 });
  const eDelHid = addEnv(repo, base, "zc-delh", { createdAt: clock.t - 4 * 3_600_000 });
  git(eDelHid.path, ["update-index", "--skip-worktree", "f.txt"]);
  rmSync(join(eDelHid.path, "f.txt"));
  const eHeadMove = addEnv(repo, base, "zc-hmov", { createdAt: clock.t - 4 * 3_600_000 });
  const eExpired = addEnv(repo, base, "zc-exp", { createdAt: clock.t - 4 * 3_600_000 });
  git(eExpired.path, ["reflog", "expire", "--expire=now", `refs/heads/${eExpired.branchName}`]);

  let headMoved = false;
  const w = makeWorld({
    envs: [eCrash, eFail, eReissued, eSucc, eSuccChild, eDelHid, eExpired],
    threads: {
      [eCrash.id]: [idle({ t: clock.t }, eCrash.id)],
      [eFail.id]: [idle({ t: clock.t }, eFail.id)],
      [eReissued.id]: [idle({ t: clock.t }, eReissued.id)],
      [eSucc.id]: [idle({ t: clock.t }, eSucc.id)],
      [eSuccChild.id]: [{ ...idle({ t: clock.t }, eSuccChild.id), status: "active" }],
      [eDelHid.id]: [idle({ t: clock.t }, eDelHid.id)],
      [eExpired.id]: [idle({ t: clock.t }, eExpired.id)],
    },
    clock,
  });

  // 1. crash-before-reissue: setOutcomeStatus writes reissue-decision-pending, then finalizeChain sets decidedAt
  const dCrash = addPlainDelegation(w, {
    taskKey: "T-ZC1",
    env: eCrash,
    threadId: `thr_${eCrash.id}`,
    status: "running",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: null,
  });
  w.store.setOutcomeStatus(dCrash, "quota", clock.t - 3 * 3_600_000);

  // 2. markFailedFinal
  const dFail = addPlainDelegation(w, {
    taskKey: "T-ZC2",
    env: eFail,
    threadId: `thr_${eFail.id}`,
    status: "running",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: null,
  });
  w.store.markFailedFinal(dFail, "auto-fallback-off", clock.t - 2 * 3_600_000);

  // 3. reissued
  addPlainDelegation(w, {
    taskKey: "T-ZC3",
    env: eReissued,
    threadId: `thr_${eReissued.id}`,
    status: "reissued",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });

  // 4. stalled with chain-exhausted BUT active reissue_of successor
  const dSucc = addPlainDelegation(w, {
    taskKey: "T-ZC4",
    env: eSucc,
    threadId: `thr_${eSucc.id}`,
    status: "stalled",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: clock.t - 3 * 3_600_000,
    setupErrors: [{ step: "chain-exhausted", message: `stale@${clock.t - 2 * 3_600_000}` }],
  });
  addPlainDelegation(w, {
    taskKey: "T-ZC4",
    env: eSuccChild,
    threadId: `thr_${eSuccChild.id}`,
    status: "running",
    createdAt: clock.t - 30 * 60_000,
    finishedAt: null,
    reissueOf: dSucc,
  });

  // 5. deleted hidden sole change & 6. expired reflog
  addPlainDelegation(w, {
    taskKey: "T-ZC5",
    env: eDelHid,
    threadId: `thr_${eDelHid.id}`,
    status: "done",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-ZC6",
    env: eExpired,
    threadId: `thr_${eExpired.id}`,
    status: "done",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });

  const res1 = await w.jan.run();
  assert.equal(res1.removedCopies, 2);
  assert.deepEqual(w.archivedCalls.sort(), [`thr_${eFail.id}`, `thr_${eReissued.id}`].sort());
  assert.equal(w.janitor.item(eCrash.id)!.reason, "reissue-undecided");
  assert.equal(w.janitor.item(eSucc.id)!.reason, "reissue-undecided");
  assert.notEqual(w.janitor.item(eDelHid.id)!.reason, "zero-commit-ready");
  assert.equal(w.janitor.item(eExpired.id)!.reason, "reflog-unknown");

  // finalizeChain decides at current clock.t -> waits 1h from decidedAt, then removes
  w.store.finalizeChain(dCrash, "quota", "exhausted", w.clock.t);
  const wCrashOnly = makeWorld({
    envs: [eCrash],
    threads: { [eCrash.id]: [idle({ t: w.clock.t }, eCrash.id)] },
    clock: w.clock,
  });
  const dbCrash = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  const jCrashOnly = createJanitor({
    ...wCrashOnly.deps,
    janitor: new JanitorStore(dbCrash),
    store: new DelegationStore(dbCrash),
  });
  const resMid = await jCrashOnly.run();
  assert.equal(resMid.removedCopies, 0);
  assert.equal(new JanitorStore(dbCrash).item(eCrash.id)!.reason, "zero-commit-wait");

  w.clock.t += 61 * 60_000;
  const resAfterDecided = await jCrashOnly.run();
  assert.equal(resAfterDecided.removedCopies, 1);

  // HEAD moved between scan and pre-archive re-read -> head-changed
  const wHead = makeWorld({
    envs: [eHeadMove],
    threads: { [eHeadMove.id]: [idle({ t: clock.t }, eHeadMove.id)] },
    clock,
    onThreadListCall: (c) => {
      if (c === 3 && !headMoved) {
        headMoved = true;
        commitIn(eHeadMove.path, "race-head.txt", "feat: head moved");
      }
    },
  });
  addPlainDelegation(wHead, {
    taskKey: "T-ZHM",
    env: eHeadMove,
    threadId: `thr_${eHeadMove.id}`,
    status: "done",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  const resHead = await wHead.jan.run();
  assert.equal(resHead.removedCopies, 0);
  assert.equal(wHead.janitor.item(eHeadMove.id)!.reason, "head-changed");
});

test("§15.2 supersededAfterTaskDone: final/post-release/unfinalized/orphan/unfinished/null-terminal/hidden-only/sparse/symlink/pathspec edge cases", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n");
  writeFileSync(join(repo, "ignored.log"), "v1\n");
  symlinkSync("ignored.log", join(repo, "sym-link"));
  writeFileSync(join(repo, ":colon.txt"), "c0\n");
  writeFileSync(join(repo, "star*name.txt"), "s0\n");
  git(repo, ["--literal-pathspecs", "add", ".gitignore", "sym-link", ":colon.txt", "star*name.txt"]);
  git(repo, ["commit", "-m", "feat: base fixtures"]);
  git(repo, ["push", "origin", "main"]);

  const clock = { t: 1_700_000_000_000 };
  const completedAt = clock.t - 60 * 3_600_000;

  // A: Final round (branch === rel.branch) and post-release delegation are NEVER superseded
  const eFinal = addEnv(repo, base, "sup-fin", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eFinal.path, "fin.txt", "feat: final branch");
  git(repo, ["push", "origin", eFinal.branchName]);
  const finSha = git(eFinal.path, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "main"]);
  git(repo, ["merge", "--ff-only", eFinal.branchName]);
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);

  const ePost = addEnv(repo, base, "sup-post", { createdAt: completedAt + 1_000 });
  commitIn(ePost.path, "post.txt", "feat: after release");
  writeFileSync(join(ePost.path, "post-wip.txt"), "after-release\n");

  // B: Stalled without chain-exhausted -> reissue-undecided; reflog orphan -> unpushed-commits; null terminal_at -> superseded-time-unknown
  const eUnfinDel = addEnv(repo, base, "sup-udel", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eUnfinDel.path, "ud.txt", "feat: stalled no marker");
  const eOrphan = addEnv(repo, base, "sup-orph", { createdAt: clock.t - 100 * 3_600_000 });
  const baseOrph = git(eOrphan.path, ["rev-parse", "HEAD"]);
  commitIn(eOrphan.path, "lost.txt", "feat: orphan work");
  git(eOrphan.path, ["reset", "--hard", baseOrph]);
  commitIn(eOrphan.path, "top.txt", "feat: new tip");

  // C: Hidden-only superseded + pre-existing rescue gaps (<id> and <id>-3 -> picks <id>-4)
  const eHidOnly = addEnv(repo, base, "sup-hidonly", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eHidOnly.path, "h1.txt", "feat: hidden commit");
  git(eHidOnly.path, ["update-index", "--skip-worktree", ":colon.txt"]);
  writeFileSync(join(eHidOnly.path, ":colon.txt"), "c1\n");
  git(eHidOnly.path, ["update-index", "--assume-unchanged", "star*name.txt"]);
  writeFileSync(join(eHidOnly.path, "star*name.txt"), "s1\n");

  const fakeTree = git(repo, ["rev-parse", "HEAD^{tree}"]);
  const fakeParent = git(repo, ["rev-parse", "HEAD"]);
  const fakeCommit1 = git(repo, ["commit-tree", fakeTree, "-p", fakeParent, "-p", fakeParent, "-m", "old rescue 1"]);
  const fakeCommit3 = git(repo, ["commit-tree", fakeTree, "-p", fakeParent, "-p", fakeParent, "-m", "old rescue 3"]);
  git(repo, ["update-ref", `refs/orchestrator/rescue/thr_${eHidOnly.id}`, fakeCommit1]);
  git(repo, ["update-ref", `refs/orchestrator/rescue/thr_${eHidOnly.id}-3`, fakeCommit3]);

  const w = makeWorld({
    envs: [eFinal, ePost, eUnfinDel, eOrphan, eHidOnly],
    threads: {
      [eFinal.id]: [idle({ t: clock.t }, eFinal.id)],
      [ePost.id]: [idle({ t: clock.t }, ePost.id)],
      [eUnfinDel.id]: [idle({ t: clock.t }, eUnfinDel.id)],
      [eOrphan.id]: [idle({ t: clock.t }, eOrphan.id)],
      [eHidOnly.id]: [idle({ t: clock.t }, eHidOnly.id)],
    },
    clock,
  });
  addPlainDelegation(w, {
    taskKey: "T-SF",
    env: eFinal,
    threadId: `thr_${eFinal.id}`,
    status: "done",
    createdAt: completedAt - 10 * 3_600_000,
    finishedAt: completedAt - 5 * 3_600_000,
  });
  addPlainDelegation(w, {
    taskKey: "T-SF",
    env: ePost,
    threadId: `thr_${ePost.id}`,
    status: "done",
    createdAt: completedAt + 2_000,
    finishedAt: completedAt + 3_000,
  });
  const relFin = w.store.insertRelease({
    taskKey: "T-SF",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: eFinal.branchName,
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(relFin.id, { status: "published", publishedSha: pubSha, headSha: finSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(completedAt, relFin.id);

  // Separate tasks with no post-release delegations
  addPlainDelegation(w, {
    taskKey: "T-SUD",
    env: eUnfinDel,
    threadId: `thr_${eUnfinDel.id}`,
    status: "stalled",
    createdAt: completedAt - 10 * 3_600_000,
    finishedAt: completedAt - 5 * 3_600_000,
  });
  const relSud = w.store.insertRelease({
    taskKey: "T-SUD",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(relSud.id, { status: "published", publishedSha: pubSha });
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(completedAt, relSud.id);

  addPlainDelegation(w, {
    taskKey: "T-SO",
    env: eOrphan,
    threadId: `thr_${eOrphan.id}`,
    status: "failed",
    createdAt: completedAt - 10 * 3_600_000,
    finishedAt: completedAt - 5 * 3_600_000,
    setupErrors: [{ step: "chain-exhausted", message: `auto-fallback-off@${completedAt - 4 * 3_600_000}` }],
  });
  const relSo = w.store.insertRelease({
    taskKey: "T-SO",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(relSo.id, { status: "published", publishedSha: pubSha });
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(completedAt, relSo.id);

  addPlainDelegation(w, {
    taskKey: "T-SHO",
    env: eHidOnly,
    threadId: `thr_${eHidOnly.id}`,
    status: "failed",
    createdAt: completedAt - 10 * 3_600_000,
    finishedAt: completedAt - 5 * 3_600_000,
    setupErrors: [{ step: "chain-exhausted", message: `auto-fallback-off@${completedAt - 4 * 3_600_000}` }],
  });
  const relSho = w.store.insertRelease({
    taskKey: "T-SHO",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(relSho.id, { status: "published", publishedSha: pubSha });
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(completedAt, relSho.id);

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w.archivedCalls, [`thr_${eHidOnly.id}`]);
  assert.equal(w.janitor.item(eUnfinDel.id)!.reason, "reissue-undecided");
  assert.equal(w.janitor.item(eOrphan.id)!.reason, "unpushed-commits");
  assert.notEqual(w.janitor.item(ePost.id)!.reason, "superseded-ready");
  // Advance past afterMergeMs (15m) checking only ePost: post-release dirty copy stays "dirty" (never superseded)
  const wPostOnly = makeWorld({
    envs: [ePost],
    threads: { [ePost.id]: [idle({ t: clock.t }, ePost.id)] },
    clock: { t: clock.t + 20 * 60_000 },
  });
  const jPostOnly = createJanitor({
    ...wPostOnly.deps,
    janitor: new JanitorStore(db),
    store: new DelegationStore(db),
  });
  const resPost = await jPostOnly.run();
  assert.equal(resPost.removedCopies, 0);
  assert.equal(new JanitorStore(db).item(ePost.id)!.reason, "dirty");
  // Picked -4 (never filled gap -2) and restored :colon.txt + star*name.txt cleanly
  const rescueRef = `refs/orchestrator/rescue/thr_${eHidOnly.id}-4`;
  git(repo, ["rev-parse", "--verify", rescueRef]);
  const rDir = join(base, "r-hidonly");
  git(repo, ["worktree", "add", rDir, `${rescueRef}^1`]);
  git(rDir, ["stash", "apply", "--index", rescueRef]);
  assert.equal(readFileSync(join(rDir, ":colon.txt"), "utf8"), "c1\n");
  assert.equal(readFileSync(join(rDir, "star*name.txt"), "utf8"), "s1\n");
  git(repo, ["worktree", "remove", "--force", rDir]);

  // Symlink whose target text stayed equal while ignored target file changed -> clean (no rescue!)
  const eSym = addEnv(repo, base, "sym-target");
  git(eSym.path, ["update-index", "--skip-worktree", "sym-link"]);
  writeFileSync(join(eSym.path, "ignored.log"), "v2-modified-target\n");
  const wSym = makeWorld({
    envs: [eSym],
    threads: { [eSym.id]: [{ ...idle({ t: clock.t }, eSym.id), archivedAt: clock.t }] },
    clock,
  });
  await wSym.jan.onThreadArchived({ id: "t_sym_clean", environmentId: eSym.id, parentThreadId: "c_1" });
  assert.equal(git(repo, ["for-each-ref", "--format=%(refname)", "refs/orchestrator/rescue/t_sym_clean"]), "");
  assert.deepEqual(wSym.sent, []);

  // Non-cone sparse-checkout with deleted skip-worktree file -> hidden-unknown (fail-closed)
  const eNonCone = addEnv(repo, base, "noncone", { createdAt: clock.t - 4 * 3_600_000 });
  git(eNonCone.path, ["config", "core.sparseCheckout", "true"]);
  git(eNonCone.path, ["config", "core.sparseCheckoutCone", "false"]);
  git(eNonCone.path, ["update-index", "--skip-worktree", ":colon.txt"]);
  rmSync(join(eNonCone.path, ":colon.txt"));
  const wNonCone = makeWorld({
    envs: [eNonCone],
    threads: { [eNonCone.id]: [idle({ t: clock.t }, eNonCone.id)] },
    clock,
  });
  addPlainDelegation(wNonCone, {
    taskKey: "T-NC",
    env: eNonCone,
    threadId: `thr_${eNonCone.id}`,
    status: "done",
    createdAt: clock.t - 4 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  const resNc = await wNonCone.jan.run();
  assert.equal(resNc.removedCopies, 0);
  assert.equal(wNonCone.janitor.item(eNonCone.id)!.reason, "hidden-unknown");

  // Release with terminal_at IS NULL -> superseded-time-unknown (does not touch terminal_at)
  const eNullTerm = addEnv(repo, base, "sup-nullt", { createdAt: clock.t - 100 * 3_600_000 });
  commitIn(eNullTerm.path, "nt.txt", "feat: null terminal_at");
  const wNt = makeWorld({
    envs: [eNullTerm],
    threads: { [eNullTerm.id]: [idle({ t: clock.t }, eNullTerm.id)] },
    clock,
  });
  addPlainDelegation(wNt, {
    taskKey: "T-NT",
    env: eNullTerm,
    threadId: `thr_${eNullTerm.id}`,
    status: "done",
    createdAt: completedAt - 10 * 3_600_000,
    finishedAt: completedAt - 5 * 3_600_000,
  });
  const relNt = wNt.store.insertRelease({
    taskKey: "T-NT",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  wNt.store.updateRelease(relNt.id, { status: "published", publishedSha: pubSha });
  const dbNt = (wNt.store as unknown as { db: import("better-sqlite3").Database }).db;
  dbNt.prepare(`UPDATE releases SET terminal_at = NULL WHERE id = ?`).run(relNt.id);
  const resNt = await wNt.jan.run();
  assert.equal(resNt.removedCopies, 0);
  assert.equal(wNt.janitor.item(eNullTerm.id)!.reason, "superseded-time-unknown");
  assert.equal(wNt.store.getRelease(relNt.id)!.terminal_at, null);
});

test("§15.2 deferred queue & shells edge cases: branch-moved, prunable wait, repo-gone, expired reflog, held notify, symlink shell", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };

  // 1. branch-moved before queue dequeue -> held branch-moved
  const eMoved = addEnv(repo, base, "dq-moved", { createdAt: clock.t - 2 * 3_600_000 });
  const wM = makeWorld({
    envs: [eMoved],
    threads: { [eMoved.id]: [idle({ t: clock.t }, eMoved.id)] },
    clock,
  });
  addPlainDelegation(wM, {
    taskKey: "T-DQM",
    env: eMoved,
    threadId: `thr_${eMoved.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await wM.jan.run();
  const oldTip = git(eMoved.path, ["rev-parse", "HEAD"]);
  git(repo, ["worktree", "remove", "--force", eMoved.path]);
  const newTip = git(repo, ["commit-tree", git(repo, ["rev-parse", "HEAD^{tree}"]), "-p", oldTip, "-m", "moved"]);
  git(repo, ["update-ref", `refs/heads/${eMoved.branchName}`, newTip, oldTip]);
  const resM = await wM.jan.run();
  assert.equal(resM.removedBranches, 0);
  assert.equal(wM.janitor.branchPendingRows()[0]!.state, "held");
  assert.equal(wM.janitor.branchPendingRows()[0]!.reason, "branch-moved");
  assert.ok(resM.reported.some((r) => r.reason === "branch-moved"));
  assert.ok(wM.sent.length > 0);
  assert.equal(git(repo, ["rev-parse", `refs/heads/${eMoved.branchName}`]), newTip);

  // 2. prunable worktree keeps branch pending ("branch-open") without running git worktree prune
  const ePrun = addEnv(repo, base, "dq-prun", { createdAt: clock.t - 2 * 3_600_000 });
  const wP = makeWorld({
    envs: [ePrun],
    threads: { [ePrun.id]: [idle({ t: clock.t }, ePrun.id)] },
    clock,
  });
  addPlainDelegation(wP, {
    taskKey: "T-DQP",
    env: ePrun,
    threadId: `thr_${ePrun.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await wP.jan.run();
  rmSync(ePrun.path, { recursive: true, force: true }); // dir gone, metadata remains -> prunable!
  const resP = await wP.jan.run();
  assert.equal(resP.removedBranches, 0);
  assert.equal(wP.janitor.branchPendingRows()[0]!.state, "pending");
  assert.equal(wP.janitor.branchPendingRows()[0]!.reason, "branch-open");
  git(repo, ["rev-parse", "--verify", ePrun.branchName]);

  // 3. expired reflog on queued branch -> held reflog-unknown
  const eExpQ = addEnv(repo, base, "dq-exp", { createdAt: clock.t - 2 * 3_600_000 });
  const wE = makeWorld({
    envs: [eExpQ],
    threads: { [eExpQ.id]: [idle({ t: clock.t }, eExpQ.id)] },
    clock,
  });
  addPlainDelegation(wE, {
    taskKey: "T-DQE",
    env: eExpQ,
    threadId: `thr_${eExpQ.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await wE.jan.run();
  git(repo, ["worktree", "remove", "--force", eExpQ.path]);
  git(repo, ["reflog", "expire", "--expire=now", `refs/heads/${eExpQ.branchName}`]);
  await wE.jan.run();
  assert.equal(wE.janitor.branchPendingRows()[0]!.state, "held");
  assert.equal(wE.janitor.branchPendingRows()[0]!.reason, "reflog-unknown");

  // 4. missing repo_common_dir -> state = repo-gone
  wP.janitor.addBranchPending(
    {
      envId: "e_gone",
      threadId: "t_gone",
      taskKey: "T-GONE",
      repoCommonDir: join(base, "missing-repo-dir", ".git"),
      repoRoot: join(base, "missing-repo-dir"),
      branch: "bb/gone",
      tipSha: oldTip,
      reflogCount: 1,
      reflogTop: `${oldTip} 0 branch: Created`,
      reflogBase: `${oldTip} 0 branch: Created`,
      coverRefs: [],
    },
    clock.t,
  );
  git(repo, ["worktree", "prune"]);
  await wP.jan.run();
  assert.equal(wP.janitor.branchPendingRows().find((r) => r.branch === "bb/gone")!.state, "repo-gone");

  // 5. symlink shell matching /^thr_[a-z0-9]+-\d+$/ in worktreesRoot is NOT removed
  const shellsRoot = join(base, "sym-shells");
  const realTarget = join(base, "real-empty-target");
  mkdirSync(shellsRoot, { recursive: true });
  mkdirSync(realTarget, { recursive: true });
  const symShell = join(shellsRoot, "thr_sym1-1");
  symlinkSync(realTarget, symShell);
  const wSymSh = makeWorld({ envs: [], threads: {}, clock, worktreesRoot: shellsRoot });
  const resSymSh = await wSymSh.jan.run();
  assert.equal(resSymSh.emptyShellsRemoved, 0);
  assert.equal(existsSync(symShell), true);
  assert.equal(existsSync(realTarget), true);
});

// ── PLUG-474 review #4882 follow-ups ────────────────────────────────────

/** §15.2 п.4: one superseded round of a pushed task, 60 h after release. */
function supersededWorld(
  label: string,
  prep: (envPath: string) => void,
  opts: {
    mutateAfterSnapshot?: (
      envPath: string,
      world: ReturnType<typeof makeWorld>,
    ) => void;
    extraThreads?: (env: EnvSpec) => ThreadSpec[];
    onThreadListCall?: (call: number) => void;
    archiveFailFor?: Set<string>;
  } = {},
) {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const completedAt = clock.t - 60 * 3_600_000;
  const e = addEnv(repo, base, `sup-${label}`, {
    createdAt: clock.t - 100 * 3_600_000,
  });
  commitIn(e.path, `${label}.txt`, `feat: ${label} round`);
  prep(e.path);
  commitIn(repo, `final-${label}.txt`, "feat: final");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);
  let armed = !!opts.mutateAfterSnapshot;
  let worldForMutation: ReturnType<typeof makeWorld> | undefined;
  const cmd: CmdRunner = {
    ...realCmd,
    run: async (f, a, o) => {
      const r = await realCmd.run(f, a, o);
      if (
        armed &&
        r.exitCode === 0 &&
        a.includes("update-ref") &&
        a.some((x) => x.startsWith("refs/orchestrator/rescue/"))
      ) {
        armed = false;
        opts.mutateAfterSnapshot!(e.path, worldForMutation!);
      }
      return r;
    },
  };
  const delegThread = `thr_${e.id}`;
  const mainThread = idle({ t: clock.t }, e.id);
  const w = makeWorld({
    envs: [e],
    threads: {
      [e.id]: [
        ...(opts.extraThreads?.(e) ?? []),
        mainThread,
      ],
    },
    clock,
    cmd,
    ...(opts.archiveFailFor ? { archiveFailFor: opts.archiveFailFor } : {}),
    ...(opts.onThreadListCall
      ? { onThreadListCall: opts.onThreadListCall }
      : {}),
  });
  worldForMutation = w;
  addPlainDelegation(w, {
    taskKey: `T-${label.toUpperCase()}`,
    env: e,
    threadId: delegThread,
    status: "done",
    createdAt: completedAt - 30 * 3_600_000,
    finishedAt: completedAt - 20 * 3_600_000,
  });
  const rel = w.store.insertRelease({
    taskKey: `T-${label.toUpperCase()}`,
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(
    completedAt,
    rel.id,
  );
  return { repo, e, w, clock, delegThread, mainThread };
}

const rescueRefsOf = (repo: string, threadId: string) =>
  git(repo, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    `refs/orchestrator/rescue/${threadId}`,
    `refs/orchestrator/rescue/${threadId}-*`,
  ])
    .split("\n")
    .filter(Boolean);

test("§15.2 supersededAfterTaskDone: tree-changed for every snapshot part between snapshot and archive, new snapshot next run", async () => {
  const dirtyTracked = (p: string) => writeFileSync(join(p, "f.txt"), "dirty\n");
  const cases: {
    label: string;
    prep: (p: string) => void;
    mutate: (p: string) => void;
  }[] = [
    {
      label: "tc-tracked",
      prep: dirtyTracked,
      mutate: (p) => writeFileSync(join(p, "f.txt"), "dirty again\n"),
    },
    {
      label: "tc-untracked",
      prep: dirtyTracked,
      mutate: (p) => writeFileSync(join(p, "late-untracked.txt"), "late\n"),
    },
    {
      label: "tc-both",
      prep: (p) => {
        dirtyTracked(p);
        writeFileSync(join(p, "u.txt"), "u0\n");
      },
      mutate: (p) => {
        writeFileSync(join(p, "f.txt"), "dirty both\n");
        writeFileSync(join(p, "u.txt"), "u1\n");
      },
    },
    {
      label: "tc-skipwt",
      prep: dirtyTracked,
      mutate: (p) => {
        git(p, ["update-index", "--skip-worktree", "tc-skipwt.txt"]);
        writeFileSync(join(p, "tc-skipwt.txt"), "hidden race\n");
      },
    },
    {
      label: "tc-head",
      prep: dirtyTracked,
      mutate: (p) => {
        git(p, ["commit", "--allow-empty", "-m", "race: head moved"]);
      },
    },
  ];
  for (const c of cases) {
    const { repo, e, w, delegThread } = supersededWorld(c.label, c.prep, {
      mutateAfterSnapshot: c.mutate,
    });
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 0, c.label);
    assert.deepEqual(w.archivedCalls, [], c.label);
    assert.equal(w.janitor.item(e.id)!.reason, "tree-changed", c.label);
    assert.deepEqual(w.sent, [], c.label);
    const first = rescueRefsOf(repo, delegThread);
    assert.equal(first.length, 1, c.label);
    // Next run over the (now unchanged) tree: a NEW snapshot ref, the
    // old one stays as it was; the copy is archived.
    const res2 = await w.jan.run();
    assert.equal(res2.removedCopies, 1, c.label);
    assert.deepEqual(w.archivedCalls, [delegThread], c.label);
    const second = rescueRefsOf(repo, delegThread);
    assert.equal(second.length, 2, c.label);
    assert.ok(second.includes(first[0]!), c.label);
    assert.ok(
      second.some((r) => r.startsWith(`refs/orchestrator/rescue/${delegThread}-2 `)),
      c.label,
    );
    assert.deepEqual(w.sent, [], c.label);
  }
});

test("§15.2 supersededAfterTaskDone: an unchanged tree reuses the saved snapshot after an archive failure", async () => {
  const archiveFailFor = new Set<string>();
  const { repo, e, w, delegThread } = supersededWorld(
    "reuse-snapshot",
    (p) => writeFileSync(join(p, "u.txt"), "unsaved\n"),
    { archiveFailFor },
  );
  archiveFailFor.add(delegThread);

  const res1 = await w.jan.run();
  assert.equal(res1.removedCopies, 0);
  assert.equal(res1.archivedThreads, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(e.id)!.reason, "archive-failed");
  const first = rescueRefsOf(repo, delegThread);
  assert.equal(first.length, 1);
  assert.equal(w.janitor.rescues().filter((r) => r.reason === "superseded").length, 1);

  // The snapshot committer timestamp has one-second resolution: the second
  // build must be a different object while keeping the same fingerprint.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  archiveFailFor.delete(delegThread);
  const res2 = await w.jan.run();
  assert.equal(res2.removedCopies, 1);
  assert.equal(res2.archivedThreads, 1);
  assert.deepEqual(w.archivedCalls, [delegThread]);
  assert.deepEqual(w.unarchivedCalls, []);
  assert.deepEqual(rescueRefsOf(repo, delegThread), first);
  assert.equal(w.janitor.rescues().filter((r) => r.reason === "superseded").length, 1);
  const [firstRef, firstSha] = first[0]!.split(" ");
  assert.ok(firstRef);
  assert.ok(firstSha);
  const queued = w.janitor.pendingBranches();
  assert.equal(queued.length, 1);
  const coverRefs = JSON.parse(queued[0]!.cover_refs) as {
    ref: string;
    sha: string;
    target: string;
  }[];
  assert.deepEqual(coverRefs, [
    { ref: firstRef, sha: firstSha, target: "origin/main" },
  ]);
  assert.deepEqual(w.sent, []);
});

test("§15.2 visibilityGate: visibility flip after superseded insurance cancels the archive series and rolls back", async () => {
  const childId = "thr_child_vis_after_insurance";
  let mainThreadRef: ThreadSpec | undefined;
  const { repo, e, w, delegThread, mainThread } = supersededWorld(
    "vis-after-insurance",
    (p) => writeFileSync(join(p, "u.txt"), "unsaved\n"),
    {
      extraThreads: (env) => [
        {
          id: childId,
          status: "idle",
          archivedAt: null,
          updatedAt: 1_700_000_000_000 - 60_000,
          parentThreadId: `thr_${env.id}`,
          environmentId: env.id,
        },
      ],
      onThreadListCall: (call) => {
        // Calls 1-2 are the run-start list, 3-4 the pre-archive re-read,
        // 5-6 the guarded check before the child archive and 7-8 the
        // repeated guarded check before the root archive. The flip is
        // therefore strictly after insurance and the first archive call.
        if (mainThreadRef && call === 7) mainThreadRef.visibility = "visible";
      },
    },
  );
  mainThreadRef = mainThread;

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.equal(res.archivedThreads, 0);
  assert.deepEqual(w.archivedCalls, [childId]);
  assert.deepEqual(w.unarchivedCalls, [childId]);
  assert.equal(w.janitor.item(e.id)!.reason, "visible-thread");
  assert.equal(rescueRefsOf(repo, delegThread).length, 1);
  assert.equal(w.janitor.pendingBranches().length, 0);
});

test("§15.2 visibilityGate: visibility flip inside the release-time proof blocks both fast paths and rolls back", async () => {
  const wrapFlipInsideProof = (
    w: ReturnType<typeof makeWorld>,
    armed: () => boolean,
    flip: () => void,
  ) => {
    const baseCmd = w.deps.cmd;
    w.deps.cmd = {
      ...baseCmd,
      run: async (file: string, args: string[], opts?: Parameters<CmdRunner["run"]>[2]) => {
        if (armed()) flip();
        return baseCmd.run(file, args, opts);
      },
    };
  };

  // Superseded path: the child shares the same copy, so it is archived
  // first without a copy-release proof. The root's proof is the real
  // release-time proof; flipping visibility inside it must roll the child back.
  const childSup = "thr_child_vis_during_proof_sup";
  let armSup = false;
  let flippedSup = false;
  const sup = supersededWorld(
    "vis-proof-sup",
    (p) => writeFileSync(join(p, "u.txt"), "unsaved\n"),
    {
      extraThreads: (env) => [
        {
          id: childSup,
          status: "idle",
          archivedAt: null,
          updatedAt: 1_700_000_000_000 - 60_000,
          parentThreadId: `thr_${env.id}`,
          environmentId: env.id,
        },
      ],
      onThreadListCall: (call) => {
        // 1-2 run-start, 3-4 fresh evaluation, 5-6 child archive gate,
        // 7-8 root archive gate. The next git command is the root proof.
        if (call === 8) armSup = true;
      },
    },
  );
  wrapFlipInsideProof(
    sup.w,
    () => armSup && !flippedSup,
    () => {
      flippedSup = true;
      sup.mainThread.visibility = "visible";
    },
  );
  const supRes = await sup.w.jan.run();
  assert.equal(flippedSup, true, "superseded probe did not reach the release-time proof");
  assert.equal(supRes.archivedThreads, 0);
  assert.equal(supRes.removedCopies, 0);
  assert.deepEqual(sup.w.archivedCalls, [childSup]);
  assert.deepEqual(sup.w.unarchivedCalls, [childSup]);
  assert.equal(sup.w.janitor.item(sup.e.id)!.reason, "visible-thread");
  assert.equal(rescueRefsOf(sup.repo, sup.delegThread).length, 1);
  assert.equal(sup.w.janitor.pendingBranches().length, 0);

  // Zero-commit path: same cascade shape and the same late flip, but the
  // release-time proof is `recheckZeroFinal` rather than the superseded one.
  const { repo: zeroRepo, base: zeroBase } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const eZero = addEnv(zeroRepo, zeroBase, "vis-proof-zero", {
    createdAt: clock.t - 2 * 3_600_000,
  });
  const zeroRoot = idle({ t: clock.t }, eZero.id);
  const childZero = "thr_child_vis_during_proof_zero";
  let armZero = false;
  let flippedZero = false;
  const zeroWorld = makeWorld({
    envs: [eZero],
    threads: {
      [eZero.id]: [
        {
          id: childZero,
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 60_000,
          parentThreadId: zeroRoot.id,
          environmentId: eZero.id,
        },
        zeroRoot,
      ],
    },
    clock,
    onThreadListCall: (call) => {
      if (call === 8) armZero = true;
    },
  });
  addPlainDelegation(zeroWorld, {
    taskKey: "T-VIS-PROOF-ZERO",
    env: eZero,
    threadId: zeroRoot.id,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  wrapFlipInsideProof(
    zeroWorld,
    () => armZero && !flippedZero,
    () => {
      flippedZero = true;
      zeroRoot.visibility = "visible";
    },
  );
  const zeroRes = await zeroWorld.jan.run();
  assert.equal(flippedZero, true, "zero-commit probe did not reach the release-time proof");
  assert.equal(zeroRes.archivedThreads, 0);
  assert.equal(zeroRes.removedCopies, 0);
  assert.deepEqual(zeroWorld.archivedCalls, [childZero]);
  assert.deepEqual(zeroWorld.unarchivedCalls, [childZero]);
  assert.equal(zeroWorld.janitor.item(eZero.id)!.reason, "visible-thread");
  assert.equal(zeroWorld.janitor.pendingBranches().length, 0);
});

test("§15.2 supersededAfterTaskDone: A->X->A during insurance is caught by the post-insurance reflog scan", async () => {
  let orphanX = "";
  const { repo, e, w } = supersededWorld(
    "reflog-race",
    (p) => writeFileSync(join(p, "u.txt"), "unsaved\n"),
    {
      mutateAfterSnapshot: (p) => {
        const a = git(p, ["rev-parse", "HEAD"]);
        git(p, ["commit", "--allow-empty", "-m", "race: orphan"]);
        orphanX = git(p, ["rev-parse", "HEAD"]);
        git(p, ["reset", "--hard", a]);
      },
    },
  );

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(e.id)!.reason, "unpushed-commits");
  assert.ok(orphanX);
  git(repo, ["cat-file", "-e", orphanX]);

  // The next run sees the same reflog orphan and keeps the copy too.
  const res2 = await w.jan.run();
  assert.equal(res2.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(e.id)!.reason, "unpushed-commits");
});

test("§15.2 supersededAfterTaskDone: a delegation row revived during insurance blocks archive", async () => {
  const { repo, e, w, delegThread } = supersededWorld(
    "deleg-revival",
    (p) => writeFileSync(join(p, "u.txt"), "unsaved\n"),
    {
      mutateAfterSnapshot: (_p, world) => {
        const db = (world.store as unknown as {
          db: import("better-sqlite3").Database;
        }).db;
        db.prepare(
          `UPDATE delegations SET status = 'running' WHERE result_env_id = ?`,
        ).run(world.envSpecs[0]!.id);
      },
    },
  );

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(e.id)!.reason, "delegation-active");
  assert.equal(rescueRefsOf(repo, delegThread).length, 1);
});

test("§15.2 supersededAfterTaskDone: PR opened a week ago and merged today (fresh pr.merged) → superseded-wait", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const e = addEnv(repo, base, "sup-prweek", {
    createdAt: clock.t - 10 * 24 * 3_600_000,
  });
  commitIn(e.path, "pw.txt", "feat: pr round");
  writeFileSync(join(e.path, "pw-wip.txt"), "unsaved\n");
  commitIn(repo, "final-pw.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [e],
    threads: { [e.id]: [idle({ t: clock.t }, e.id)] },
    clock,
  });
  const weekAgo = clock.t - 7 * 24 * 3_600_000;
  addPlainDelegation(w, {
    taskKey: "T-PRWEEK",
    env: e,
    threadId: `thr_${e.id}`,
    status: "done",
    createdAt: weekAgo - 3_600_000,
    finishedAt: weekAgo - 1_800_000,
  });
  const rel = w.store.insertRelease({
    taskKey: "T-PRWEEK",
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "bb/pr-week-final",
    targetAction: "pr",
    targetBranch: "main",
    repoRoot: repo,
  });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET pr_state = 'open' WHERE id = ?`).run(rel.id);
  assert.equal(w.store.transitionPrState(rel.id, ["open"], "merged"), true);
  w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
  const mergedAt = clock.t - 3_600_000;
  // The PR itself (and every other release timestamp) is a week old;
  // only the merge — the retained pr.merged event — is from today.
  db.prepare(
    `UPDATE releases SET created_at = ?, updated_at = ?, terminal_at = ?, pr_closed_at = ? WHERE id = ?`,
  ).run(weekAgo, weekAgo, weekAgo, mergedAt, rel.id);
  const ev = db
    .prepare(`UPDATE events SET created_at = ? WHERE kind = 'pr.merged'`)
    .run(mergedAt);
  assert.equal(ev.changes, 1);
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 0);
  assert.deepEqual(w.archivedCalls, []);
  assert.equal(w.janitor.item(e.id)!.reason, "superseded-wait");
  assert.equal(rescueRefsOf(repo, `thr_${e.id}`).length, 0);
});

test("§15.2 supersededAfterTaskDone: snapshot goes under the delegation thread even when a child thread is listed first", async () => {
  const { repo, e, w, delegThread } = supersededWorld(
    "child-first",
    (p) => writeFileSync(join(p, "f.txt"), "dirty\n"),
    {
      extraThreads: (env) => [
        {
          id: `thr_child_${env.id}`,
          status: "idle",
          archivedAt: null,
          updatedAt: 1_700_000_000_000 - 60_000,
          parentThreadId: `thr_${env.id}`,
          environmentId: env.id,
        },
      ],
    },
  );
  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.equal(rescueRefsOf(repo, delegThread).length, 1);
  assert.equal(rescueRefsOf(repo, `thr_child_${e.id}`).length, 0);
  // The archive hook of the delegation thread matches the snapshot:
  // no second ref, no line to the coordinator.
  await w.jan.onThreadArchived({
    id: delegThread,
    environmentId: e.id,
    parentThreadId: "c_1",
  });
  assert.deepEqual(w.sent, []);
  assert.equal(rescueRefsOf(repo, delegThread).length, 1);
});

test("§15.2 ref transaction: commit timeout / exception after prepare: ok leaves the branch and no .lock", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  for (const mode of ["stall", "throw"] as const) {
    const env = addEnv(repo, base, `tx-${mode}`, {
      createdAt: clock.t - 2 * 3_600_000,
    });
    const tip = git(env.path, ["rev-parse", "HEAD"]);
    let calls = 0;
    const branchDeleteHooks: {
      lineTimeoutMs?: number;
      beforeCommit: (ctx: { branch: string; commonDir: string }) => "stall" | undefined;
    } = {
      beforeCommit: ({ branch, commonDir }) => {
        if (branch !== env.branchName) return;
        calls++;
        // git holds the ref lock right now.
        assert.equal(
          existsSync(join(commonDir, "refs", "heads", `${branch}.lock`)),
          true,
        );
        if (mode === "throw") throw new Error("boom after prepare");
        // Keep the default lineTimeoutMs for healthy start/prepare phases;
        // shorten it only when simulating a stalled commit response.
        branchDeleteHooks.lineTimeoutMs = 300;
        return "stall";
      },
    };
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      branchDeleteHooks,
    });
    addPlainDelegation(w, {
      taskKey: `T-TX-${mode}`,
      env,
      threadId: `thr_${env.id}`,
      status: "done",
      createdAt: clock.t - 2 * 3_600_000,
      finishedAt: clock.t - 2 * 3_600_000,
    });
    await w.jan.run();
    git(repo, ["worktree", "remove", "--force", env.path]);
    const res = await w.jan.run();
    assert.equal(calls, 1, mode);
    assert.equal(res.removedBranches, 0, mode);
    const row = w.janitor.branchPendingRows()[0]!;
    assert.equal(row.state, "pending", mode);
    assert.equal(row.reason, "branch-delete-failed", mode);
    assert.equal(git(repo, ["rev-parse", `refs/heads/${env.branchName}`]), tip, mode);
    assert.equal(
      existsSync(join(repo, ".git", "refs", "heads", `${env.branchName}.lock`)),
      false,
      mode,
    );
    // The released lock lets an ordinary ref update through.
    git(repo, ["update-ref", `refs/heads/${env.branchName}`, tip, tip]);
  }
});

test("§15.2 ref transaction: prepare refused by a moved branch (stderr, exit 128) → held branch-moved", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const env = addEnv(repo, base, "tx-moved", {
    createdAt: clock.t - 2 * 3_600_000,
  });
  const tip = git(env.path, ["rev-parse", "HEAD"]);
  let moved = "";
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
    clock,
    branchDeleteHooks: {
      beforePrepare: ({ branch }) => {
        if (branch !== env.branchName || moved) return;
        moved = git(repo, [
          "commit-tree",
          git(repo, ["rev-parse", "HEAD^{tree}"]),
          "-p",
          tip,
          "-m",
          "moved under prepare",
        ]);
        git(repo, ["update-ref", `refs/heads/${branch}`, moved, tip]);
      },
    },
  });
  addPlainDelegation(w, {
    taskKey: "T-TX-MOVED",
    env,
    threadId: `thr_${env.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await w.jan.run();
  git(repo, ["worktree", "remove", "--force", env.path]);
  await w.jan.run();
  assert.ok(moved);
  const row = w.janitor.branchPendingRows()[0]!;
  assert.equal(row.state, "held");
  assert.equal(row.reason, "branch-moved");
  assert.equal(git(repo, ["rev-parse", `refs/heads/${env.branchName}`]), moved);
  assert.equal(
    existsSync(join(repo, ".git", "refs", "heads", `${env.branchName}.lock`)),
    false,
  );
});

test("§15.2 ref transaction: prepare refused by a lock held by another git process → pending branch-delete-failed, next pass deletes", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const env = addEnv(repo, base, "tx-locked", {
    createdAt: clock.t - 2 * 3_600_000,
  });
  const tip = git(env.path, ["rev-parse", "HEAD"]);
  const lockPath = join(repo, ".git", "refs", "heads", `${env.branchName}.lock`);
  let locked = false;
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
    clock,
    branchDeleteHooks: {
      beforePrepare: ({ branch }) => {
        if (branch !== env.branchName || locked) return;
        locked = true;
        // Another git process is mid-update of this very ref: git
        // refuses `prepare` with «cannot lock ref … Unable to create
        // '….lock': File exists» — the branch itself has NOT moved.
        mkdirSync(join(lockPath, ".."), { recursive: true });
        writeFileSync(lockPath, "");
      },
    },
  });
  addPlainDelegation(w, {
    taskKey: "T-TX-LOCKED",
    env,
    threadId: `thr_${env.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await w.jan.run();
  git(repo, ["worktree", "remove", "--force", env.path]);
  const res = await w.jan.run();
  assert.ok(locked);
  assert.equal(res.removedBranches, 0);
  const row = w.janitor.branchPendingRows()[0]!;
  assert.equal(row.state, "pending");
  assert.equal(row.reason, "branch-delete-failed");
  assert.equal(git(repo, ["rev-parse", `refs/heads/${env.branchName}`]), tip);
  // The foreign lock is not ours to remove — it is still there.
  assert.equal(existsSync(lockPath), true);
  // The other process finishes and drops its lock: the next pass
  // deletes the branch normally.
  rmSync(lockPath);
  const res2 = await w.jan.run();
  assert.equal(res2.removedBranches, 1);
  assert.equal(w.janitor.pendingBranches().length, 0);
  assert.equal(
    git(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${env.branchName}`]),
    "",
  );
});

test("§15.2 deferred branch queue: repo_common_dir resolving to another repository → repo-unknown, branch untouched", async () => {
  const clock = { t: 1_700_000_000_000 };
  // A queued row whose recorded common dir now sits inside a DIFFERENT
  // repository: `rev-parse --git-common-dir` there answers that repo's
  // .git, so the row's own repository is not proven.
  const other = makeRepo("jan-other-");
  git(other.repo, ["branch", "bb/foreign"]);
  const tip = git(other.repo, ["rev-parse", "refs/heads/bb/foreign"]);
  const foreignDir = join(other.repo, "nested");
  mkdirSync(foreignDir, { recursive: true });
  const w = makeWorld({ envs: [], threads: {}, clock });
  w.janitor.addBranchPending(
    {
      envId: "e_foreign",
      threadId: "t_foreign",
      taskKey: "T-QF",
      repoCommonDir: foreignDir,
      repoRoot: other.repo,
      branch: "bb/foreign",
      tipSha: tip,
      reflogCount: 1,
      reflogTop: `${tip} 0 branch: Created`,
      reflogBase: `${tip} 0 branch: Created`,
      coverRefs: [],
    },
    clock.t,
  );
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  const row = w.janitor.branchPendingRows()[0]!;
  assert.equal(row.state, "pending");
  assert.equal(row.reason, "repo-unknown");
  assert.equal(git(other.repo, ["rev-parse", "refs/heads/bb/foreign"]), tip);
});

test("§15.2 deferred branch queue: core.logAllRefUpdates=false set after queueing → held reflog-unknown", async () => {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const env = addEnv(repo, base, "q-nolog", {
    createdAt: clock.t - 2 * 3_600_000,
  });
  const tip = git(env.path, ["rev-parse", "HEAD"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
    clock,
  });
  addPlainDelegation(w, {
    taskKey: "T-QNL",
    env,
    threadId: `thr_${env.id}`,
    status: "done",
    createdAt: clock.t - 2 * 3_600_000,
    finishedAt: clock.t - 2 * 3_600_000,
  });
  await w.jan.run();
  assert.equal(w.janitor.pendingBranches().length, 1);
  git(repo, ["worktree", "remove", "--force", env.path]);
  git(repo, ["config", "core.logAllRefUpdates", "false"]);
  const res = await w.jan.run();
  assert.equal(res.removedBranches, 0);
  const row = w.janitor.branchPendingRows()[0]!;
  assert.equal(row.state, "held");
  assert.equal(row.reason, "reflog-unknown");
  assert.equal(git(repo, ["rev-parse", `refs/heads/${env.branchName}`]), tip);
});

test("release §2 п.2: taskCleanup keeps a clean-looking copy whose hidden-files check failed (hidden-unknown)", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "tc-hidunk");
  commitIn(env.path, "w.txt", "feat: work");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final version");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    cmd: {
      ...realCmd,
      run: async (f, a, o) =>
        a.includes("ls-files") && a.includes("-v") && a.includes(env.path)
          ? { exitCode: 128, stdout: "", stderr: "fatal: index unreadable" }
          : realCmd.run(f, a, o),
    },
  });
  bindDelegation(w, "PLUG-474H", env, envTip);
  publishTask(w, "PLUG-474H", repo, published);
  const res = await w.jan.taskCleanup({
    taskKey: "PLUG-474H",
    repoPath: env.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.equal(res.envsRemoved, 0);
  assert.equal(res.threadsArchived, 0);
  assert.deepEqual(res.kept, [
    { kind: "env", id: env.id, reason: "hidden-unknown" },
  ]);
  assert.deepEqual(w.archivedCalls, []);
  assert.ok(existsSync(env.path));
});

// ── PLUG-474 review: multi-copy cascade, release-time re-verification ───

/**
 * §15.2 п.3–4: a cascade of two copies — E1 (root thread) and E2 (a child
 * thread with its own copy). E2 is always a superseded round of a pushed
 * task; E1 is either another superseded round or a zero-commit round.
 * `mutateE1` runs once either right after E2's snapshot ref is written
 * (`e2-snapshot`, the insurance-loop race) or inside E2's last git proof
 * (`e2-final-proof`, after E1's proof is already complete in the rejected
 * cascade-wide phase-2 design).
 */
function twoCopyCascadeWorld(
  label: string,
  e1Kind: "superseded" | "zero",
  mutateE1: (e1Path: string) => void,
  mutationTrigger: "e2-snapshot" | "e2-final-proof" = "e2-snapshot",
) {
  const { repo, base } = makeRepo();
  const clock = { t: 1_700_000_000_000 };
  const completedAt = clock.t - 60 * 3_600_000;
  const e1 = addEnv(repo, base, `c2a-${label}`, {
    createdAt: clock.t - 100 * 3_600_000,
  });
  const e2 = addEnv(repo, base, `c2b-${label}`, {
    createdAt: clock.t - 100 * 3_600_000,
  });
  if (e1Kind === "superseded") {
    commitIn(e1.path, `${label}-a.txt`, `feat: ${label} round a`);
    writeFileSync(join(e1.path, "u.txt"), "unsaved a\n");
  }
  commitIn(e2.path, `${label}-b.txt`, `feat: ${label} round b`);
  writeFileSync(join(e2.path, "u.txt"), "unsaved b\n");
  commitIn(repo, `final-${label}.txt`, "feat: final");
  git(repo, ["push", "origin", "main"]);
  const pubSha = git(repo, ["rev-parse", "origin/main"]);
  const rootThread = `thr_${e1.id}`;
  const childThread = `thr_${e2.id}`;
  let armed = true;
  const mutateOnce = () => {
    if (!armed) return;
    armed = false;
    mutateE1(e1.path);
  };
  let e2StatusProbes = 0;
  const timedOutCmds: string[] = [];
  const cmd: CmdRunner = {
    ...realCmd,
    run: async (f, a, o) => {
      const r = await realCmd.run(f, a, {
        ...o,
        timeoutMs: Math.max(o?.timeoutMs ?? 0, 180_000),
      });
      if (r.timedOut) timedOutCmds.push(`${f} ${a.join(" ")}`);
      if (
        mutationTrigger === "e2-snapshot" &&
        armed &&
        r.exitCode === 0 &&
        a.includes("update-ref") &&
        a.some((x) => x.startsWith(`refs/orchestrator/rescue/${childThread}`))
      ) {
        mutateOnce();
      }
      if (
        mutationTrigger === "e2-final-proof" &&
        armed &&
        r.exitCode === 0 &&
        a[0] === "-C" &&
        a[1] === e2.path &&
        a.includes("status")
      ) {
        e2StatusProbes += 1;
        // E2's superseded evaluation runs once in the initial pass, once
        // in the insurance pass and once right after its insurance. The
        // fourth probe is the last proof: the rejected cascade-wide
        // phase 2 in the old design, the release-time proof now.
        if (e2StatusProbes === 4) mutateOnce();
      }
      return r;
    },
  };
  const w = makeWorld({
    envs: [e1, e2],
    threads: {
      [e1.id]: [idle({ t: clock.t }, e1.id)],
      [e2.id]: [
        {
          id: childThread,
          status: "idle",
          archivedAt: null,
          updatedAt: clock.t - 60_000,
          parentThreadId: rootThread,
        },
      ],
    },
    clock,
    cmd,
  });
  const supKey = `T-${label.toUpperCase()}`;
  if (e1Kind === "superseded") {
    addPlainDelegation(w, {
      taskKey: supKey,
      env: e1,
      threadId: rootThread,
      status: "done",
      createdAt: completedAt - 40 * 3_600_000,
      finishedAt: completedAt - 35 * 3_600_000,
    });
  } else {
    addPlainDelegation(w, {
      taskKey: `${supKey}-RO`,
      env: e1,
      threadId: rootThread,
      status: "done",
      createdAt: clock.t - 3 * 3_600_000,
      finishedAt: clock.t - 2 * 3_600_000,
    });
  }
  addPlainDelegation(w, {
    taskKey: supKey,
    env: e2,
    threadId: childThread,
    status: "done",
    createdAt: completedAt - 30 * 3_600_000,
    finishedAt: completedAt - 20 * 3_600_000,
  });
  const rel = w.store.insertRelease({
    taskKey: supKey,
    projectId: "p_1",
    coordinatorThreadId: "c_1",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
  const db = (w.store as unknown as { db: import("better-sqlite3").Database }).db;
  db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(
    completedAt,
    rel.id,
  );
  return { repo, e1, e2, w, rootThread, childThread, isArmed: () => armed, timedOutCmds };
}

test("§15.2 multi-copy cascade: a change to an already verified copy while a later copy is insured cancels the archive", async () => {
  const cases: {
    label: string;
    e1Kind: "superseded" | "zero";
    mutate: (p: string) => void;
    reason: string;
    orphan?: boolean;
  }[] = [
    {
      label: "mc-reflog",
      e1Kind: "superseded",
      mutate: (p) => {
        const a = git(p, ["rev-parse", "HEAD"]);
        git(p, ["checkout", "-q", "--detach"]);
        git(p, ["commit", "--allow-empty", "-m", "race: orphan"]);
        orphanX = git(p, ["rev-parse", "HEAD"]);
        git(p, ["reset", "-q", "--hard", a]);
      },
      reason: "unpushed-commits",
      orphan: true,
    },
    {
      label: "mc-untracked",
      e1Kind: "superseded",
      mutate: (p) => writeFileSync(join(p, "late-untracked.txt"), "late\n"),
      reason: "tree-changed",
    },
    {
      label: "mc-zero-untracked",
      e1Kind: "zero",
      mutate: (p) => writeFileSync(join(p, "late-untracked.txt"), "late\n"),
      reason: "tree-changed",
    },
  ];
  let orphanX = "";
  for (const c of cases) {
    orphanX = "";
    const { repo, e1, e2, w, rootThread, childThread, isArmed, timedOutCmds } =
      twoCopyCascadeWorld(c.label, c.e1Kind, c.mutate);
    const res = await w.jan.run();
    assert.equal(
      isArmed(),
      false,
      `${c.label}: mutation must have fired (kept=${JSON.stringify(res.kept)}, errors=${JSON.stringify(res.errors)}, skipped=${res.skipped ?? "none"}, e1=${w.janitor.item(e1.id)?.reason ?? "none"}, e2=${w.janitor.item(e2.id)?.reason ?? "none"}, timedOut=${JSON.stringify(timedOutCmds)})`,
    );
    assert.equal(res.removedCopies, 0, c.label);
    assert.equal(res.archivedThreads, 0, c.label);
    // E2 itself is unchanged, so its release-time proof passes and its
    // archive is rolled back when E1 fails its own release-time proof.
    assert.deepEqual(w.archivedCalls, [childThread], c.label);
    assert.deepEqual(w.unarchivedCalls, [childThread], c.label);
    assert.equal(w.janitor.item(e1.id)!.reason, c.reason, c.label);
    assert.equal(w.janitor.item(e2.id)!.reason, `cascade:${c.reason}`, c.label);
    assert.equal(w.janitor.pendingBranches().length, 0, c.label);
    assert.ok(existsSync(e1.path), c.label);
    assert.ok(existsSync(e2.path), c.label);
    // E2's insurance stays; E1's too when it was a superseded round.
    assert.equal(rescueRefsOf(repo, childThread).length, 1, c.label);
    if (c.e1Kind === "superseded") {
      assert.equal(rescueRefsOf(repo, rootThread).length, 1, c.label);
    }
    if (c.orphan) {
      assert.ok(orphanX, c.label);
      git(repo, ["cat-file", "-e", orphanX]);
    }
    assert.deepEqual(w.sent, [], c.label);
  }
});

test("§15.2 multi-copy cascade: a late change to a not-yet-archived copy is caught by that copy's release-time proof", async () => {
  let orphanX = "";
  const cases: {
    label: string;
    e1Kind: "superseded" | "zero";
    mutate: (p: string) => void;
    reason: string;
    orphan?: boolean;
  }[] = [
    {
      label: "mc-late-reflog",
      e1Kind: "superseded",
      mutate: (p) => {
        const a = git(p, ["rev-parse", "HEAD"]);
        git(p, ["checkout", "-q", "--detach"]);
        git(p, ["commit", "--allow-empty", "-m", "race: late orphan"]);
        orphanX = git(p, ["rev-parse", "HEAD"]);
        git(p, ["reset", "-q", "--hard", a]);
      },
      reason: "unpushed-commits",
      orphan: true,
    },
    {
      label: "mc-late-zero-untracked",
      e1Kind: "zero",
      mutate: (p) => writeFileSync(join(p, "late-untracked.txt"), "late\n"),
      reason: "tree-changed",
    },
  ];
  for (const c of cases) {
    orphanX = "";
    // The mutation fires inside E2's last git proof. In the rejected
    // cascade-wide phase-2 design E1's proof was already complete at this
    // point; with release-time proofs E1 has not been finally checked yet,
    // so its own archive is off.
    const { repo, e1, e2, w, rootThread, childThread, isArmed, timedOutCmds } =
      twoCopyCascadeWorld(c.label, c.e1Kind, c.mutate, "e2-final-proof");
    const res = await w.jan.run();
    assert.equal(
      isArmed(),
      false,
      `${c.label}: mutation must have fired (kept=${JSON.stringify(res.kept)}, errors=${JSON.stringify(res.errors)}, skipped=${res.skipped ?? "none"}, e1=${w.janitor.item(e1.id)?.reason ?? "none"}, e2=${w.janitor.item(e2.id)?.reason ?? "none"}, timedOut=${JSON.stringify(timedOutCmds)})`,
    );
    assert.equal(res.removedCopies, 0, c.label);
    assert.equal(res.archivedThreads, 0, c.label);
    assert.deepEqual(w.archivedCalls, [childThread], c.label);
    assert.deepEqual(w.unarchivedCalls, [childThread], c.label);
    assert.equal(w.janitor.item(e1.id)!.reason, c.reason, c.label);
    assert.equal(w.janitor.item(e2.id)!.reason, `cascade:${c.reason}`, c.label);
    assert.equal(w.janitor.pendingBranches().length, 0, c.label);
    assert.ok(existsSync(e1.path), c.label);
    assert.ok(existsSync(e2.path), c.label);
    assert.equal(rescueRefsOf(repo, childThread).length, 1, c.label);
    if (c.e1Kind === "superseded") {
      assert.equal(rescueRefsOf(repo, rootThread).length, 1, c.label);
    }
    if (c.orphan) {
      assert.ok(orphanX, c.label);
      git(repo, ["cat-file", "-e", orphanX]);
    }
    assert.deepEqual(w.sent, [], c.label);
  }
});

test("§15.2 multi-copy cascade: two unchanged copies are both archived after the release-time re-verification", async () => {
  for (const kind of ["superseded", "zero"] as const) {
    const label = `mc-ok-${kind}`;
    const { w, rootThread, childThread } = twoCopyCascadeWorld(
      label,
      kind,
      () => {},
    );
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 2, label);
    assert.deepEqual([...w.archivedCalls].sort(), [childThread, rootThread].sort(), label);
    assert.deepEqual(w.unarchivedCalls, [], label);
    assert.deepEqual(w.sent, [], label);
  }
});

// ── PLUG-500: janitor worktreePaths self-poisoning regression tests ───

type Plug500Event = {
  seq: number;
  kind: "cmd" | "cmd-end" | "fs" | "action";
  file?: string;
  args?: string[];
  cwd?: string;
  exitCode?: number;
  fn?: "realpath" | "lstat";
  path?: string;
  outcome?: string;
  action?: string;
};

type Plug500CmdCall = {
  file: string;
  args: string[];
  opts?: CmdRunOptions;
  cwd: string;
  seq: number;
};

function plug500ErrorCode(e: unknown): string {
  return typeof e === "object" && e !== null && "code" in e
    ? String((e as { code?: unknown }).code)
    : "unknown";
}

function plug500EventLog() {
  const events: Plug500Event[] = [];
  let nextSeq = 0;
  const push = (event: Omit<Plug500Event, "seq">): number => {
    nextSeq += 1;
    events.push({ seq: nextSeq, ...event });
    return nextSeq;
  };
  const pathFs: NonNullable<JanitorDeps["pathFs"]> = {
    async realpath(path: string): Promise<string> {
      try {
        const out = (await realpath(path)) as string;
        push({ kind: "fs", fn: "realpath", path, outcome: "ok" });
        return out;
      } catch (e) {
        push({
          kind: "fs",
          fn: "realpath",
          path,
          outcome: plug500ErrorCode(e),
        });
        throw e;
      }
    },
    async lstat(path: string): Promise<unknown> {
      try {
        const out = await lstat(path);
        push({ kind: "fs", fn: "lstat", path, outcome: "ok" });
        return out;
      } catch (e) {
        push({
          kind: "fs",
          fn: "lstat",
          path,
          outcome: plug500ErrorCode(e),
        });
        throw e;
      }
    },
  };
  return { events, push, pathFs };
}

function plug500CmdCwd(args: string[], opts?: CmdRunOptions): string {
  if (args[0] === "-C") return args[1] ?? "";
  return opts?.cwd ?? "";
}

function plug500IsWorktreeList(call: Plug500CmdCall): boolean {
  if (call.file !== "git") return false;
  const base = call.args[0] === "-C" ? 2 : 0;
  return (
    call.args[base] === "worktree" &&
    call.args[base + 1] === "list" &&
    call.args.includes("--porcelain")
  );
}

function plug500LoggedCmd(
  push: (event: Omit<Plug500Event, "seq">) => number,
  hooks: {
    before?: (call: Plug500CmdCall) => void | Promise<void>;
    after?: (call: Plug500CmdCall, result: BbCliResult) => void | Promise<void>;
  } = {},
): CmdRunner {
  return {
    run: async (file, args, opts) => {
      const cwd = plug500CmdCwd(args, opts);
      const seq = push({
        kind: "cmd",
        file,
        args: [...args],
        cwd,
      });
      const call: Plug500CmdCall = { file, args, opts, cwd, seq };
      await hooks.before?.(call);
      const result = await realCmd.run(file, args, opts);
      push({
        kind: "cmd-end",
        file,
        args: [...args],
        cwd,
        exitCode: result.exitCode,
      });
      await hooks.after?.(call, result);
      return result;
    },
  };
}

function plug500Threads(envs: EnvSpec[], clock: { t: number }) {
  return Object.fromEntries(
    envs.map((env) => [env.id, [idle({ t: clock.t }, env.id)]]),
  );
}

function plug500ThreadPath(envs: EnvSpec[], threadId: string): string | null {
  const env = envs.find((e) => `thr_${e.id}` === threadId);
  return env?.path ?? null;
}

function plug500CascadeFixture(prefix: string) {
  const { repo, base } = makeRepo(prefix);
  const clock = { t: 1_700_000_000_000 };
  const envs = ["wt1", "wt2", "wt3"].map((name) => {
    const env = addEnv(repo, base, name, {
      createdAt: clock.t - 2 * 3_600_000,
    });
    commitIn(env.path, `${name}.txt`, `feat: ${name}`);
    mergeEnv(repo, env);
    return env;
  });
  return { repo, base, clock, envs };
}

function plug500SeedCascadeWorld(
  w: ReturnType<typeof makeWorld>,
  envs: EnvSpec[],
  clock: { t: number },
) {
  for (const env of envs) {
    w.janitor.upsertItem(
      env.id,
      {
        projectId: env.projectId,
        path: env.path,
        branch: env.branchName,
        state: "kept",
        reason: "merged-wait",
        firstSeenAt: clock.t - 20 * 60_000,
      },
      clock.t - 20 * 60_000,
    );
  }
}

function plug500FastFixture(prefix: string) {
  const { repo, base } = makeRepo(prefix);
  const clock = { t: 1_700_000_000_000 };
  const envs = ["wt1", "wt2", "wt3"].map((name) =>
    addEnv(repo, base, name, { createdAt: clock.t - 2 * 3_600_000 }),
  );
  return { repo, base, clock, envs };
}

function plug500SeedFastWorld(
  w: ReturnType<typeof makeWorld>,
  envs: EnvSpec[],
  clock: { t: number },
) {
  envs.forEach((env, index) => {
    addPlainDelegation(w, {
      taskKey: `T-P500-Z${index + 1}`,
      env,
      threadId: `thr_${env.id}`,
      status: "done",
      createdAt: clock.t - 2 * 3_600_000,
      finishedAt: clock.t - 2 * 3_600_000,
    });
  });
}

const plug500LoadResilientCmd: CmdRunner = {
  run: (file, args, opts) =>
    realCmd.run(file, args, {
      ...opts,
      timeoutMs: Math.max(opts?.timeoutMs ?? 0, 180_000),
    }),
};

async function plug500AssertReportPath(
  w: ReturnType<typeof makeWorld>,
  reason: "zero-commit-ready" | "merged-ready",
) {
  const report = await w.jan.run({ dryRun: true });
  assert.equal(
    report.readyItems.length,
    3,
    `dryRun expected 3 ready items, got ${report.readyItems.length} (kept=${JSON.stringify(report.kept)}, errors=${JSON.stringify(report.errors)}, skipped=${report.skipped ?? "none"})`,
  );
  assert.ok(report.readyItems.every((item) => item.reason === reason));
}

async function plug500RunP1a(pathKind: "fast" | "cascade") {
  const fixture =
    pathKind === "fast"
      ? plug500FastFixture("jan-p500-p1a-f-")
      : plug500CascadeFixture("jan-p500-p1a-c-");
  const { clock, envs } = fixture;
  const w = makeWorld({
    envs,
    threads: plug500Threads(envs, clock),
    clock,
    config: CFG({ deleteBranches: false }),
    cmd: plug500LoadResilientCmd,
    onArchive: (threadId) => {
      const path = plug500ThreadPath(envs, threadId);
      if (path) rmSync(path, { recursive: true, force: true });
    },
  });
  if (pathKind === "fast") plug500SeedFastWorld(w, envs, clock);
  else plug500SeedCascadeWorld(w, envs, clock);
  await plug500AssertReportPath(
    w,
    pathKind === "fast" ? "zero-commit-ready" : "merged-ready",
  );
  const res = await w.jan.run();
  assert.equal(
    res.removedCopies,
    3,
    `apply expected 3 removed copies, got ${res.removedCopies} (kept=${JSON.stringify(res.kept)}, errors=${JSON.stringify(res.errors)}, skipped=${res.skipped ?? "none"})`,
  );
  assert.equal(res.kept["nested-worktree"], undefined);
  assert.equal(w.archivedCalls.length, 3);
}

test("PLUG-500 P1a: one run removes all three ready copies when archive deletes copy dirs (fast path)", async () => {
  await plug500RunP1a("fast");
});

test("PLUG-500 P1a: one run removes all three ready copies when archive deletes copy dirs (cascade path)", async () => {
  await plug500RunP1a("cascade");
});

async function plug500RunP1b(pathKind: "fast" | "cascade") {
  const fixture =
    pathKind === "fast"
      ? plug500FastFixture(`jan-p500-p1b-f-`)
      : plug500CascadeFixture(`jan-p500-p1b-c-`);
  const { clock, envs } = fixture;
  const log = plug500EventLog();
  const copyPaths = envs.map((env) => env.path);
  const pendingDeletion: string[] = [];
  const deferredDeletions: string[] = [];
  let scanDone = false;
  const cmd = plug500LoggedCmd(log.push, {
    before: (call) => {
      if (!scanDone || pendingDeletion.length === 0) return;
      const victim = pendingDeletion[0]!;
      if (!copyPaths.includes(call.cwd) || call.cwd === victim) return;
      rmSync(victim, { recursive: true, force: true });
      pendingDeletion.shift();
      deferredDeletions.push(victim);
      log.push({ kind: "action", action: "deferred-rm", path: victim });
    },
    after: (call, result) => {
      if (scanDone || !plug500IsWorktreeList(call) || result.exitCode !== 0) {
        return;
      }
      scanDone = true;
      log.push({ kind: "action", action: "primary-scan-complete" });
    },
  });
  const hookSeqs = new Map<string, number>();
  const w = makeWorld({
    envs,
    threads: plug500Threads(envs, clock),
    clock,
    config: CFG({ deleteBranches: false }),
    cmd,
    pathFs: log.pathFs,
    onArchive: (threadId) => {
      const path = plug500ThreadPath(envs, threadId);
      if (!path) return;
      pendingDeletion.push(path);
      hookSeqs.set(
        path,
        log.push({ kind: "action", action: "archive-hook", path }),
      );
    },
  });
  if (pathKind === "fast") plug500SeedFastWorld(w, envs, clock);
  else plug500SeedCascadeWorld(w, envs, clock);
  await plug500AssertReportPath(
    w,
    pathKind === "fast" ? "zero-commit-ready" : "merged-ready",
  );
  const removingSeqs = new Map<string, number>();
  const originalUpsert = w.janitor.upsertItem.bind(w.janitor);
  w.janitor.upsertItem = (envId, fields, at) => {
    originalUpsert(envId, fields, at);
    if (fields.reason === "removing") {
      const env = envs.find((candidate) => candidate.id === envId);
      if (env) {
        removingSeqs.set(
          envId,
          log.push({ kind: "action", action: "removing-written", path: env.path }),
        );
      }
    }
  };
  scanDone = false;
  const res = await w.jan.run();
  assert.deepEqual(
    {
      removedCopies: res.removedCopies,
      nestedWorktree: res.kept["nested-worktree"],
    },
    { removedCopies: 3, nestedWorktree: undefined },
  );
  assert.equal(deferredDeletions.length, 2);
  for (const [index, victim] of deferredDeletions.entries()) {
    const rmEvent = log.events.find(
      (e) => e.kind === "action" && e.action === "deferred-rm" && e.path === victim,
    );
    assert.ok(rmEvent, `missing deferred removal event for ${victim}`);
    const hookSeq = hookSeqs.get(victim);
    assert.ok(hookSeq, `missing archive hook event for ${victim}`);
    const postArchiveLstat = log.events.find(
      (e) =>
        e.kind === "fs" &&
        e.fn === "lstat" &&
        e.path === victim &&
        e.outcome === "ok" &&
        e.seq > hookSeq &&
        e.seq < rmEvent.seq,
    );
    assert.ok(postArchiveLstat, `post-archive lstat did not see ${victim}`);
    const victimIndex = envs.findIndex((env) => env.path === victim);
    const nextEnv = envs[victimIndex + 1];
    assert.ok(nextEnv, `deferred victim ${victim} has no following copy`);
    const removingBoundary = removingSeqs.get(nextEnv.id);
    assert.ok(removingBoundary, `missing removing write for ${nextEnv.id}`);
    const boundary: number = removingBoundary;
    const realMissing: Plug500Event | undefined = log.events.find(
      (e) =>
        e.kind === "fs" &&
        e.fn === "realpath" &&
        e.path === victim &&
        e.outcome === "ENOENT" &&
        e.seq > rmEvent.seq &&
        e.seq < boundary,
    );
    assert.ok(realMissing, `realpath(${victim}) after removal not seen`);
    const nextEvent: Plug500Event | undefined = log.events.find(
      (e) => e.seq === realMissing.seq + 1,
    );
    assert.equal(nextEvent?.kind, "fs");
    assert.equal(nextEvent?.fn, "lstat");
    assert.equal(nextEvent?.path, victim);
    assert.equal(nextEvent?.outcome, "ENOENT");
  }
}

test("PLUG-500 P1b: deferred copy dir deletion after post-archive lstat does not poison siblings (fast path)", async () => {
  await plug500RunP1b("fast");
});

test("PLUG-500 P1b: deferred copy dir deletion after post-archive lstat does not poison siblings (cascade path)", async () => {
  await plug500RunP1b("cascade");
});

test("PLUG-500 P3a: createPathInsideChecker unit table (ENOENT, ENOTDIR, parent error, EACCES, ELOOP, broken symlinks)", async () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  const fileStat = { isSymbolicLink: () => false };
  const linkStat = { isSymbolicLink: () => true };
  const makeOps = (over: {
    real?: Record<string, string | Error>;
    lst?: Record<string, Error | { isSymbolicLink(): boolean }>;
  }) => {
    const calls = {
      realpath: 0,
      lstat: 0,
      realPaths: [] as string[],
      lstatPaths: [] as string[],
    };
    const fsOps: NonNullable<JanitorDeps["pathFs"]> = {
      async realpath(path: string): Promise<string> {
        calls.realpath += 1;
        calls.realPaths.push(path);
        const v = over.real?.[path];
        if (v instanceof Error) throw v;
        if (typeof v === "string") return v;
        return path;
      },
      async lstat(path: string): Promise<unknown> {
        calls.lstat += 1;
        calls.lstatPaths.push(path);
        const v = over.lst?.[path];
        if (v instanceof Error) throw v;
        return v ?? fileStat;
      },
    };
    return { calls, fsOps };
  };

  for (const code of ["ENOENT", "ENOTDIR"]) {
    const missing = `/outside/missing-${code}`;
    const { fsOps } = makeOps({
      real: { "/parent": "/parent", [missing]: err("ENOENT") },
      lst: { [missing]: err(code) },
    });
    const checker = createPathInsideChecker(fsOps);
    const vanished = new Set<string>();
    assert.equal(await checker.pathInside("/parent", missing, vanished), false);
    assert.ok(vanished.has(missing));
  }

  for (const code of ["EACCES", "ENOENT"]) {
    const { calls, fsOps } = makeOps({
      real: { "/parent": err(code), "/anything": "/anything" },
    });
    const checker = createPathInsideChecker(fsOps);
    assert.equal(await checker.pathInside("/parent", "/anything"), true);
    assert.equal(await checker.anyInside("/parent", ["/anything"]), true);
    assert.equal(
      calls.realPaths.filter((path) => path === "/anything").length,
      0,
      "parent failure must fail closed before reading children",
    );
  }

  for (const code of ["EACCES", "ELOOP"]) {
    const child = `/outside/${code.toLowerCase()}`;
    const { calls, fsOps } = makeOps({
      real: { "/parent": "/parent", [child]: err(code) },
      lst: { [child]: fileStat },
    });
    const checker = createPathInsideChecker(fsOps);
    assert.equal(await checker.pathInside("/parent", child), true);
    assert.equal(await checker.pathInside("/parent", child), true);
    assert.equal(calls.realpath, 3, `${code} must not be cached`);
  }

  {
    const child = "/outside/eacces-lstat";
    const { fsOps } = makeOps({
      real: { "/parent": "/parent", [child]: err("ENOENT") },
      lst: { [child]: err("EACCES") },
    });
    assert.equal(
      await createPathInsideChecker(fsOps).pathInside("/parent", child),
      true,
    );
  }

  {
    const child = "/parent/broken-link";
    const { fsOps } = makeOps({
      real: {
        "/parent": "/parent",
        [child]: err("ENOENT"),
      },
      lst: { [child]: linkStat },
    });
    const checker = createPathInsideChecker(fsOps);
    const vanished = new Set<string>();
    assert.equal(await checker.pathInside("/parent", child, vanished), true);
    assert.equal(vanished.size, 0);
  }

  {
    const child = "/links/broken-link";
    const { fsOps } = makeOps({
      real: {
        "/parent": "/parent",
        [child]: err("ENOENT"),
        "/links": "/links",
      },
      lst: { [child]: linkStat },
    });
    const checker = createPathInsideChecker(fsOps);
    const vanished = new Set<string>();
    assert.equal(await checker.pathInside("/parent", child, vanished), false);
    assert.equal(vanished.size, 0);
    assert.equal(await checker.pathInside("/other", child, vanished), false);
  }

  {
    const child = "/links/broken-dir-error";
    const { fsOps } = makeOps({
      real: {
        "/parent": "/parent",
        [child]: err("ENOENT"),
        "/links": err("EACCES"),
      },
      lst: { [child]: linkStat },
    });
    assert.equal(
      await createPathInsideChecker(fsOps).pathInside("/parent", child),
      true,
    );
  }

  for (const code of ["ENOENT", "ENOTDIR"]) {
    const missing = `/missing-entry-${code}`;
    const { fsOps } = makeOps({ lst: { [missing]: err(code) } });
    assert.equal(
      await createPathInsideChecker(fsOps).isEntryMissing(missing),
      true,
    );
  }
  {
    const present = "/present-entry";
    const { fsOps } = makeOps({ lst: { [present]: fileStat } });
    assert.equal(
      await createPathInsideChecker(fsOps).isEntryMissing(present),
      false,
    );
  }
  {
    const inaccessible = "/inaccessible-entry";
    const { fsOps } = makeOps({ lst: { [inaccessible]: err("EACCES") } });
    assert.equal(
      await createPathInsideChecker(fsOps).isEntryMissing(inaccessible),
      false,
    );
  }
});

test("PLUG-500 P2: externally vanished sibling worktree does not block and is pruned from worktreePaths", async () => {
  const { repo, base } = makeRepo("jan-p500-p2-");
  const clock = { t: Date.now() };
  const envs = ["wt1", "wt2"].map((name) =>
    addEnv(repo, base, name, { createdAt: clock.t - 2 * 3_600_000 }),
  );
  envs.forEach((env, index) => {
    void index;
  });
  const sibling = join(base, "sib");
  git(repo, ["worktree", "add", sibling, "-b", "bb/sib"]);
  const service = join(base, "wt", "release");
  mkdirSync(dirname(service), { recursive: true });
  git(repo, ["worktree", "add", service, "-b", "bb/svc-p2"]);
  writeFileSync(join(service, "dirty.txt"), "dirty\n");
  const old = new Date(clock.t - 3 * 3_600_000);
  utimesSync(service, old, old);

  const log = plug500EventLog();
  let removals = 0;
  let scanDone = false;
  const removeSibling = () => {
    if (!scanDone || removals !== 0) return;
    rmSync(sibling, { recursive: true, force: true });
    removals += 1;
    log.push({ kind: "action", action: "external-rm-sib", path: sibling });
  };
  const cmd = plug500LoggedCmd(log.push, {
    before: () => removeSibling(),
    after: (call, result) => {
      if (scanDone || !plug500IsWorktreeList(call) || result.exitCode !== 0) return;
      scanDone = true;
    },
  });
  const w = makeWorld({
    envs,
    threads: plug500Threads(envs, clock),
    clock,
    config: CFG({ deleteBranches: false }),
    cmd,
    pathFs: log.pathFs,
  });
  plug500SeedFastWorld(w, envs, clock);
  const res = await w.jan.run();

  assert.equal(res.removedCopies, 2);
  assert.equal(res.kept["nested-worktree"], undefined);
  assert.equal(removals, 1);
  const rmEvent = log.events.find(
    (e) => e.kind === "action" && e.action === "external-rm-sib",
  );
  assert.ok(rmEvent);
  assert.equal(
    log.events.filter(
      (e) => e.kind === "fs" && e.path === sibling && e.seq < rmEvent.seq,
    ).length,
    0,
  );
  const realMissing = log.events.find(
    (e) =>
      e.kind === "fs" &&
      e.fn === "realpath" &&
      e.path === sibling &&
      e.outcome === "ENOENT" &&
      e.seq > rmEvent.seq,
  );
  assert.ok(realMissing, "first nested check did not probe the missing sibling");
  const nextEvent = log.events.find((e) => e.seq === realMissing.seq + 1);
  assert.equal(nextEvent?.kind, "fs");
  assert.equal(nextEvent?.fn, "lstat");
  assert.equal(nextEvent?.path, sibling);
  assert.equal(nextEvent?.outcome, "ENOENT");
  assert.equal(
    log.events.filter(
      (e) => e.kind === "fs" && e.fn === "lstat" && e.path === sibling,
    ).length,
    1,
  );
  assert.ok(
    log.events.some(
      (e) =>
        e.kind === "cmd" &&
        e.file === "git" &&
        e.cwd === service &&
        e.args?.includes("status"),
    ),
    "live dirty service worktree was not traversed",
  );
  assert.ok(existsSync(service));
});

test("PLUG-500 P4: realpath is cached per primary pass (≤ 2N calls), broken symlinks cached, invalidated on prune, bypassed pre-archive", async () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  const linkStat = { isSymbolicLink: () => true };
  const fileStat = { isSymbolicLink: () => false };
  const fixture = (copies: number, broken: number) => {
    const realCalls = new Map<string, number>();
    let lstatCalls = 0;
    const fsOps: NonNullable<JanitorDeps["pathFs"]> = {
      async realpath(path: string): Promise<string> {
        realCalls.set(path, (realCalls.get(path) ?? 0) + 1);
        if (path.startsWith("/links/b")) throw err("ENOENT");
        if (path.startsWith("/p")) return `/rp/${path}`;
        if (path.startsWith("/c")) return `/rc/${path}`;
        if (path === "/links") return "/resolved-links";
        return path;
      },
      async lstat(path: string): Promise<unknown> {
        lstatCalls += 1;
        if (path.startsWith("/links/b")) return linkStat;
        return fileStat;
      },
    };
    const records = [
      ...Array.from({ length: copies }, (_, i) => `/c${i}`),
      ...Array.from({ length: broken }, (_, i) => `/links/b${i}`),
    ];
    return { fsOps, realCalls, getLstatCalls: () => lstatCalls, records };
  };

  {
    const f = fixture(20, 0);
    const checker = createPathInsideChecker(f.fsOps);
    for (let p = 0; p < 20; p += 1) {
      for (const child of f.records) {
        assert.equal(await checker.pathInside(`/p${p}`, child), false);
      }
    }
    const total = [...f.realCalls.values()].reduce((a, b) => a + b, 0);
    assert.ok(total <= 40, `fixture A realpath calls ${total}`);
    assert.equal(f.getLstatCalls(), 0);
    const before = f.realCalls.get("/c0") ?? 0;
    checker.forget("/c0");
    assert.equal(await checker.pathInside("/p0", "/c0"), false);
    assert.equal(f.realCalls.get("/c0"), before + 1);
  }

  {
    const f = fixture(20, 20);
    const checker = createPathInsideChecker(f.fsOps);
    let nested = 0;
    for (let p = 0; p < 20; p += 1) {
      for (const child of f.records) {
        if (await checker.pathInside(`/p${p}`, child)) nested += 1;
      }
    }
    const total = [...f.realCalls.values()].reduce((a, b) => a + b, 0);
    assert.ok(total <= 80, `fixture B realpath calls ${total}`);
    assert.ok(f.getLstatCalls() <= 20, `fixture B lstat calls ${f.getLstatCalls()}`);
    assert.equal(nested, 0);

    const nocache = createPathInsideChecker(f.fsOps, { cache: false });
    const children = f.records.slice(0, 20);
    const totalRealCalls = () =>
      [...f.realCalls.values()].reduce((a, b) => a + b, 0);
    const parentCalls = () => f.realCalls.get("/p0") ?? 0;
    const childCallsBefore = new Map(
      children.map((child): [string, number] => [
        child,
        f.realCalls.get(child) ?? 0,
      ]),
    );
    const expectFreshPass = async (round: number) => {
      const parentBefore = parentCalls();
      const totalBefore = totalRealCalls();
      assert.equal(await nocache.anyInside("/p0", children), false);
      assert.equal(
        parentCalls() - parentBefore,
        1,
        "parent realpath was not resolved exactly once",
      );
      const passCalls = totalRealCalls() - totalBefore;
      assert.ok(
        passCalls <= 21,
        `pre-archive realpath calls ${passCalls} exceed 1 + K`,
      );
      for (const child of children) {
        assert.equal(
          f.realCalls.get(child),
          (childCallsBefore.get(child) ?? 0) + round,
          `${child} was not re-read without cache`,
        );
      }
    };
    await expectFreshPass(1);
    await expectFreshPass(2);
  }

  {
    const fixtureFast = plug500FastFixture("jan-p500-p4-");
    const { clock, envs } = fixtureFast;
    const log = plug500EventLog();
    const hookSeqs = new Map<string, number>();
    const w = makeWorld({
      envs,
      threads: plug500Threads(envs, clock),
      clock,
      config: CFG({ deleteBranches: false }),
      pathFs: log.pathFs,
      onArchive: (threadId) => {
        const path = plug500ThreadPath(envs, threadId);
        if (!path) return;
        hookSeqs.set(
          path,
          log.push({ kind: "action", action: "archive-hook", path }),
        );
        if (path === envs[0]!.path) rmSync(path, { recursive: true, force: true });
      },
    });
    plug500SeedFastWorld(w, envs, clock);
    let wt3RemovingSeq = Number.MAX_SAFE_INTEGER;
    const originalUpsert = w.janitor.upsertItem.bind(w.janitor);
    w.janitor.upsertItem = (envId, fields, at) => {
      originalUpsert(envId, fields, at);
      if (envId === envs[2]!.id && fields.reason === "removing") {
        wt3RemovingSeq = log.push({
          kind: "action",
          action: "removing-written",
          path: envs[2]!.path,
        });
      }
    };
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 3);

    const missingLstat = log.events.find(
      (e) =>
        e.kind === "fs" &&
        e.fn === "lstat" &&
        e.path === envs[0]!.path &&
        e.outcome === "ENOENT" &&
        e.seq > (hookSeqs.get(envs[0]!.path) ?? 0),
    );
    assert.ok(missingLstat, "post-archive lstat did not confirm wt1 missing");
    assert.equal(
      log.events.filter(
        (e) =>
          e.kind === "fs" &&
          e.fn === "realpath" &&
          e.path === envs[0]!.path &&
          e.seq > missingLstat.seq,
      ).length,
      0,
      "confirmed-missing wt1 stayed in cache or worktreePaths",
    );

    const retained = envs[1]!.path;
    const retainedHook = hookSeqs.get(retained);
    assert.ok(retainedHook);
    assert.ok(
      log.events.some(
        (e) =>
          e.kind === "fs" &&
          e.fn === "lstat" &&
          e.path === retained &&
          e.outcome === "ok" &&
          e.seq > retainedHook,
      ),
      "post-archive lstat did not see retained wt2",
    );
    assert.notEqual(wt3RemovingSeq, Number.MAX_SAFE_INTEGER);
    assert.ok(
      log.events.some(
        (e) =>
          e.kind === "fs" &&
          e.fn === "realpath" &&
          e.path === retained &&
          e.seq > retainedHook &&
          e.seq < wt3RemovingSeq,
      ),
      "retained archived wt2 was not re-resolved by the primary pass after forget",
    );
  }
});

test("PLUG-500 P3b: nested worktree and mid-run broken symlinks stay fail-closed inside, do not block outside; shared branch stays open", async (t) => {
  const makeMergedCopy = (
    prefix: string,
    opts: { ignoreWorktrees?: boolean; clock?: { t: number } } = {},
  ) => {
    const { repo, base } = makeRepo(prefix);
    const clock = opts.clock ?? { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    if (opts.ignoreWorktrees) {
      writeFileSync(join(env.path, ".gitignore"), ".worktrees/\n.links/\ninner/\n");
    }
    commitIn(env.path, "w.txt", "feat: wt1");
    mergeEnv(repo, env);
    return { repo, base, clock, env };
  };
  const worldFor = (
    fixture: ReturnType<typeof makeMergedCopy>,
    thread: ThreadSpec,
    extra: Partial<Parameters<typeof makeWorld>[0]> = {},
  ) => {
    const w = makeWorld({
      envs: [fixture.env],
      threads: { [fixture.env.id]: [thread] },
      clock: fixture.clock,
      ...extra,
    });
    plug500SeedCascadeWorld(w, [fixture.env], fixture.clock);
    return w;
  };

  await t.test("live nested worktree blocks fresh and abandoned copies", async () => {
    for (const abandoned of [false, true]) {
      const fixture = makeMergedCopy(`jan-p500-p3b-n${abandoned ? "a" : "f"}-`, {
        ignoreWorktrees: true,
      });
      const nested = join(fixture.env.path, ".worktrees", "sub-wt");
      mkdirSync(dirname(nested), { recursive: true });
      git(fixture.env.path, ["worktree", "add", "--detach", nested]);
      const thread = {
        ...idle({ t: fixture.clock.t }, fixture.env.id),
        updatedAt: abandoned
          ? fixture.clock.t - 2 * 24 * 3_600_000
          : fixture.clock.t - 60_000,
      };
      const w = worldFor(fixture, thread, {
        config: CFG({ deleteBranches: false }),
      });
      const res = await w.jan.run();
      assert.equal(res.removedCopies, 0);
      assert.equal(w.archivedCalls.length, 0);
      assert.equal(
        w.janitor.item(fixture.env.id)?.reason,
        abandoned ? "abandoned-nested-worktree" : "nested-worktree",
      );
    }
  });

  await t.test("mid-run broken symlink inside blocks, outside does not", async () => {
    const runCase = async (inside: boolean) => {
      const fixture = makeMergedCopy(
        `jan-p500-p3b-s${inside ? "i" : "o"}-`,
        { ignoreWorktrees: true },
      );
      const original = inside
        ? join(fixture.env.path, ".links", "wt")
        : join(fixture.base, "outside-link-wt");
      const target = join(
        fixture.base,
        inside ? "moved-target-inside" : "moved-target-outside",
      );
      mkdirSync(dirname(original), { recursive: true });
      git(fixture.repo, ["worktree", "add", "--detach", original]);
      renameSync(original, target);
      symlinkSync(target, original, "dir");

      let scanDone = false;
      let removals = 0;
      const cmd: CmdRunner = {
        run: async (file, args, opts) => {
          const cwd = plug500CmdCwd(args, opts);
          if (
            scanDone &&
            removals === 0 &&
            file === "git" &&
            cwd === fixture.env.path
          ) {
            rmSync(target, { recursive: true, force: true });
            removals += 1;
          }
          const result = await realCmd.run(file, args, opts);
          const probe: Plug500CmdCall = {
            file,
            args,
            opts,
            cwd,
            seq: 0,
          };
          if (!scanDone && plug500IsWorktreeList(probe) && result.exitCode === 0) {
            scanDone = true;
          }
          return result;
        },
      };
      const w = worldFor(
        fixture,
        idle({ t: fixture.clock.t }, fixture.env.id),
        { config: CFG({ deleteBranches: false }), cmd },
      );
      const res = await w.jan.run();
      assert.equal(removals, 1, inside ? "inside" : "outside");
      if (inside) {
        assert.equal(res.removedCopies, 0);
        assert.equal(w.janitor.item(fixture.env.id)?.reason, "nested-worktree");
      } else {
        assert.equal(res.removedCopies, 1);
        assert.equal(res.kept["nested-worktree"], undefined);
      }
    };
    await runCase(true);
    await runCase(false);
  });

  await t.test("visible unarchived thread still blocks archive", async () => {
    const fixture = makeMergedCopy("jan-p500-p3b-v-");
    const w = worldFor(
      fixture,
      { ...idle({ t: fixture.clock.t }, fixture.env.id), visibility: "visible" },
      { config: CFG({ deleteBranches: false }) },
    );
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
    assert.equal(res.kept["visible-thread"], 1);
  });

  await t.test("shared branch stays open after archived copy path is pruned", async () => {
    const runBranchCase = async (shared: boolean) => {
      const fixture = makeMergedCopy(`jan-p500-p3b-b${shared ? "s" : "c"}-`);
      if (shared) {
        git(fixture.repo, [
          "worktree",
          "add",
          "--force",
          join(fixture.base, "shared-wt"),
          fixture.env.branchName,
        ]);
      }
      const w = worldFor(fixture, idle({ t: fixture.clock.t }, fixture.env.id), {
        onArchive: (threadId) => {
          if (threadId === `thr_${fixture.env.id}`) {
            rmSync(fixture.env.path, { recursive: true, force: true });
          }
        },
      });
      const report = await w.jan.run({ dryRun: true });
      assert.equal(report.readyItems.length, 1);
      assert.equal(report.readyItems[0]!.reason, "merged-ready");
      const res = await w.jan.run();
      assert.equal(res.removedCopies, 1);
      const branchListed = git(fixture.repo, [
        "branch",
        "--list",
        fixture.env.branchName,
      ]);
      if (shared) {
        assert.equal(res.removedBranches, 0);
        assert.equal(res.kept["branch-open"], undefined);
        assert.notEqual(branchListed, "");
      } else {
        assert.equal(res.removedBranches, 1);
        assert.equal(branchListed, "");
      }
    };
    await runBranchCase(true);
    await runBranchCase(false);
  });
});

test("PLUG-500 P3c: pre-archive nested check bypasses the realpath cache (cascade and fast path)", async (t) => {
  const addRetargetableWorktree = (repo: string, base: string) => {
    const outside = join(base, "outside-retarget");
    const link = join(base, "link");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, link, "dir");
    const registered = join(link, "wt");
    git(repo, ["worktree", "add", "--detach", registered]);
    const actual = join(outside, "wt");
    const gitFile = readFileSync(join(actual, ".git"), "utf8").trim();
    const metaDir = gitFile.replace(/^gitdir:\s*/, "");
    writeFileSync(join(metaDir, "gitdir"), `${registered}/.git\n`);
    return { outside, link, registered, actual };
  };
  const ignoreInner = (copy: string) => {
    const raw = git(copy, ["rev-parse", "--git-dir"]);
    const gitDir = raw.startsWith("/") ? raw : join(copy, raw);
    mkdirSync(join(gitDir, "info"), { recursive: true });
    const exclude = join(gitDir, "info", "exclude");
    const prior = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    writeFileSync(exclude, `${prior}\ninner/\n`);
  };
  const retargetInside = (
    links: ReturnType<typeof addRetargetableWorktree>,
    copy: string,
  ) => {
    const inside = join(copy, "inner");
    mkdirSync(inside, { recursive: true });
    renameSync(join(links.outside, "wt"), join(inside, "wt"));
    rmSync(links.link);
    symlinkSync(inside, links.link, "dir");
  };

  await t.test("cascade path freshWtPaths uses a fresh checker", async () => {
    const { repo, base } = makeRepo("jan-p500-p3c-c-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    commitIn(env.path, "w.txt", "feat: wt1");
    mergeEnv(repo, env);
    ignoreInner(env.path);
    const links = addRetargetableWorktree(repo, base);
    let listCalls = 0;
    let retargets = 0;
    const cmd: CmdRunner = {
      run: async (file, args, opts) => {
        const probe: Plug500CmdCall = {
          file,
          args,
          opts,
          cwd: plug500CmdCwd(args, opts),
          seq: 0,
        };
        if (plug500IsWorktreeList(probe)) {
          listCalls += 1;
          if (listCalls === 2 && retargets === 0) {
            retargetInside(links, env.path);
            retargets += 1;
          }
        }
        return realCmd.run(file, args, opts);
      },
    };
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      cmd,
    });
    plug500SeedCascadeWorld(w, [env], clock);
    const res = await w.jan.run();
    assert.equal(retargets, 1);
    assert.equal(res.kept["nested-worktree"], 1);
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
  });

  await t.test("fast path recheckZeroFinal uses a fresh checker", async () => {
    const { repo, base } = makeRepo("jan-p500-p3c-f-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    ignoreInner(env.path);
    const links = addRetargetableWorktree(repo, base);
    let removingWritten = false;
    let retargets = 0;
    const cmd: CmdRunner = {
      run: async (file, args, opts) => {
        if (
          removingWritten &&
          retargets === 0 &&
          file === "git" &&
          plug500CmdCwd(args, opts) === env.path
        ) {
          retargetInside(links, env.path);
          retargets += 1;
        }
        return realCmd.run(file, args, opts);
      },
    };
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      cmd,
    });
    plug500SeedFastWorld(w, [env], clock);
    const originalUpsert = w.janitor.upsertItem.bind(w.janitor);
    w.janitor.upsertItem = (envId, fields, at) => {
      originalUpsert(envId, fields, at);
      if (fields.reason === "removing") removingWritten = true;
    };
    const res = await w.jan.run();
    assert.equal(retargets, 1);
    assert.equal(res.kept["nested-worktree"], 1);
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
  });
});

// ── PLUG-551 (§15.3, ADR-0091): call-site freshness, node_modules walk, memo, missing-dir ──

const excludeInCopy = (copyPath: string, patterns: string[]) => {
  const raw = git(copyPath, ["rev-parse", "--git-common-dir"]);
  const commonDir = raw.startsWith("/") ? raw : join(copyPath, raw);
  mkdirSync(join(commonDir, "info"), { recursive: true });
  const exclude = join(commonDir, "info", "exclude");
  const prior = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  writeFileSync(exclude, `${prior}\n${patterns.join("\n")}\n`);
};

test("PLUG-551 J2: normal path scan omits fresh, pre-archive passes { fresh: true }, late process or nested repo holds copy", async (t) => {
  await t.test("process appearing after scan holds copy with process-inside", async () => {
    const { repo, base } = makeRepo("jan-p551-norm-proc-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    commitIn(env.path, "w.txt", "feat: wt1");
    mergeEnv(repo, env);
    const seen: (boolean | undefined)[] = [];
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => {
        seen.push(opts?.fresh);
        return opts?.fresh === true;
      },
    });
    plug500SeedCascadeWorld(w, [env], clock);
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
    assert.equal(res.kept["process-inside"], 1);
    // Scan call omitted fresh; pre-archive call passed { fresh: true }
    assert.deepEqual(seen, [undefined, true]);
  });

  await t.test("nested repo created after scan is detected by pre-archive walk (bypassing memo)", async () => {
    const { repo, base } = makeRepo("jan-p551-norm-nested-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    commitIn(env.path, "w.txt", "feat: wt1");
    mergeEnv(repo, env);
    excludeInCopy(env.path, ["sub/"]);
    let planted = false;
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => {
        // First scan call happens inside computeFacts (after scan nestedStorageIn)
        if (!opts?.fresh && !planted) {
          mkdirSync(join(env.path, "sub", ".git"), { recursive: true });
          planted = true;
        }
        return false;
      },
    });
    plug500SeedCascadeWorld(w, [env], clock);
    const res = await w.jan.run();
    assert.equal(planted, true);
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
    assert.equal(res.kept["nested-repo"], 1);
  });
});

test("PLUG-551 J2: fast paths pass { fresh: true } everywhere outside scan and catch nested repo between :4884 and archive guard", async (t) => {
  await t.test("zero-commit fast path: scan omits fresh; :4884, recheckZeroFinal, finalGitProof pass { fresh: true }", async () => {
    const { repo, base } = makeRepo("jan-p551-zero-calls-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    const seen: (boolean | undefined)[] = [];
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => {
        seen.push(opts?.fresh);
        return false;
      },
    });
    plug500SeedFastWorld(w, [env], clock);
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 1);
    // Call 0 = scan evaluateFast (:4777) -> undefined
    // Call 1 = archive-guard evaluateFast (:4884) -> true
    // Call 2 = recheckZeroFinal -> evaluateZeroFast (:5022) -> true
    // Call 3 = recheckZeroFinal -> finalGitProof (:4623) -> true
    assert.deepEqual(seen, [undefined, true, true, true]);
  });

  await t.test("zero-commit fast path: late process holds copy with process-inside", async () => {
    const { repo, base } = makeRepo("jan-p551-zero-proc-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => opts?.fresh === true,
    });
    plug500SeedFastWorld(w, [env], clock);
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
    assert.equal(res.kept["process-inside"], 1);
  });

  await t.test("zero-commit fast path: nested repo created on first fresh hasProcessIn (:4884) is caught by recheckZeroFinal", async () => {
    const { repo, base } = makeRepo("jan-p551-zero-nested-");
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    excludeInCopy(env.path, ["sub/"]);
    let freshCount = 0;
    let planted = false;
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => {
        if (opts?.fresh) {
          freshCount += 1;
          // 1st fresh call is inside evaluateFast (:4884) after its walk
          if (freshCount === 1 && !planted) {
            mkdirSync(join(env.path, "sub", ".git"), { recursive: true });
            planted = true;
          }
        }
        return false;
      },
    });
    plug500SeedFastWorld(w, [env], clock);
    const res = await w.jan.run();
    assert.equal(planted, true);
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
    assert.equal(res.kept["nested-repo"], 1);
  });

  const makeSupersededFixture = (prefix: string) => {
    const { repo, base } = makeRepo(prefix);
    const clock = { t: 1_700_000_000_000 };
    const completedAt = clock.t - 72 * 3_600_000;
    const env = addEnv(repo, base, "sup1", {
      createdAt: completedAt - 20 * 3_600_000,
    });
    commitIn(env.path, "draft.txt", "wip: round 1");
    commitIn(repo, "final.txt", "feat: published");
    git(repo, ["push", "origin", "main"]);
    const pubSha = git(repo, ["rev-parse", "origin/main"]);
    const seed = (w: ReturnType<typeof makeWorld>) => {
      addPlainDelegation(w, {
        taskKey: "T-DEMO-SUP",
        env,
        threadId: `thr_${env.id}`,
        status: "done",
        createdAt: completedAt - 20 * 3_600_000,
        finishedAt: completedAt - 10 * 3_600_000,
        turnStartedAt: completedAt - 15 * 3_600_000,
      });
      const rel = w.store.insertRelease({
        taskKey: "T-DEMO-SUP",
        projectId: "proj_demo",
        coordinatorThreadId: "thr_demo_coord",
        repoPath: repo,
        branch: "main",
        targetAction: "push",
        targetBranch: "main",
        repoRoot: repo,
      });
      w.store.updateRelease(rel.id, { status: "published", publishedSha: pubSha });
      const db = (w.store as unknown as { db: Database.Database }).db;
      db.prepare(`UPDATE releases SET terminal_at = ? WHERE id = ?`).run(
        completedAt,
        rel.id,
      );
    };
    return { repo, base, clock, env, seed };
  };

  await t.test("superseded fast path: only scan omits fresh; :4884, recheckSupersededFinal (:4933, :5021) and finalGitProof pass { fresh: true }", async () => {
    const fx = makeSupersededFixture("jan-p551-sup-calls-");
    const seen: (boolean | undefined)[] = [];
    const w = makeWorld({
      envs: [fx.env],
      threads: { [fx.env.id]: [idle({ t: fx.clock.t }, fx.env.id)] },
      clock: fx.clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => {
        seen.push(opts?.fresh);
        return false;
      },
    });
    fx.seed(w);
    const res = await w.jan.run();
    assert.equal(res.removedCopies, 1);
    // Call 0 = scan evaluateFast (:4777) -> undefined
    // Remaining calls = :4884, :4933 (eval + finalGitProof), :5021 (eval + finalGitProof) -> all true
    assert.equal(seen[0], undefined);
    assert.ok(seen.length >= 4);
    assert.ok(seen.slice(1).every((v) => v === true));
  });

  await t.test("superseded fast path: nested repo created on first fresh hasProcessIn (:4884) is caught by recheckSupersededFinal", async () => {
    const fx = makeSupersededFixture("jan-p551-sup-nested-");
    excludeInCopy(fx.env.path, ["sub/"]);
    let freshCount = 0;
    let planted = false;
    const w = makeWorld({
      envs: [fx.env],
      threads: { [fx.env.id]: [idle({ t: fx.clock.t }, fx.env.id)] },
      clock: fx.clock,
      config: CFG({ deleteBranches: false }),
      hasProcessIn: async (_p, opts) => {
        if (opts?.fresh) {
          freshCount += 1;
          if (freshCount === 1 && !planted) {
            mkdirSync(join(fx.env.path, "sub", ".git"), { recursive: true });
            planted = true;
          }
        }
        return false;
      },
    });
    fx.seed(w);
    const res = await w.jan.run();
    assert.equal(planted, true);
    assert.equal(res.removedCopies, 0);
    assert.equal(w.archivedCalls.length, 0);
    assert.equal(res.kept["nested-repo"], 1);
  });
});

test("PLUG-551 J2: taskCleanup calls hasProcessIn with { fresh: true }", async () => {
  const { repo, base } = makeRepo("jan-p551-tc-");
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  const envTip = git(env.path, ["rev-parse", "HEAD"]);
  commitIn(repo, "final.txt", "feat: final");
  git(repo, ["push", "origin", "main"]);
  const published = git(repo, ["rev-parse", "origin/main"]);
  const seen: (boolean | undefined)[] = [];
  const w = makeWorld({
    envs: [env],
    threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
    hasProcessIn: async (_p, opts) => {
      seen.push(opts?.fresh);
      return true;
    },
  });
  bindDelegation(w, "T-DEMO-TC", env, envTip);
  publishTask(w, "T-DEMO-TC", repo, published);
  const res = await w.jan.taskCleanup({
    taskKey: "T-DEMO-TC",
    repoPath: env.path,
    publishedSha: published,
    targetBranch: "main",
  });
  assert.deepEqual(seen, [true]);
  assert.equal(res.envsRemoved, 0);
  assert.deepEqual(res.kept, [{ kind: "env", id: env.id, reason: "process-inside" }]);
});

test("PLUG-551 J2: nestedStorageIn node_modules package-root rule, unreadable root, and readdir budget", async (t) => {
  const runCase = async (
    name: string,
    setup: (copyPath: string) => void,
    extraOpts: Partial<Parameters<typeof makeWorld>[0]> = {},
  ) => {
    const { repo, base } = makeRepo(`jan-p551-nm-${name}-`);
    const clock = { t: 1_700_000_000_000 };
    const env = addEnv(repo, base, "wt1", {
      createdAt: clock.t - 2 * 3_600_000,
    });
    commitIn(env.path, "w.txt", "feat: work");
    mergeEnv(repo, env);
    excludeInCopy(env.path, ["node_modules/", "outside/"]);
    setup(env.path);
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: clock.t }, env.id)] },
      clock,
      config: CFG({ mode: "report", deleteBranches: false }),
      ...extraOpts,
    });
    plug500SeedCascadeWorld(w, [env], clock);
    const res = await w.jan.run({ dryRun: true });
    return { res, env, w };
  };

  await t.test("node_modules/<pkg>/.git -> nested-repo", async () => {
    const { res } = await runCase("pkg", (p) => {
      mkdirSync(join(p, "node_modules", "demo-pkg", ".git"), { recursive: true });
    });
    assert.equal(res.kept["nested-repo"], 1);
  });

  await t.test("node_modules/@scope/<pkg>/.git -> nested-repo", async () => {
    const { res } = await runCase("scope", (p) => {
      mkdirSync(join(p, "node_modules", "@demo-scope", "pkg", ".git"), {
        recursive: true,
      });
    });
    assert.equal(res.kept["nested-repo"], 1);
  });

  await t.test("node_modules/<pkg>/node_modules/<dep>/.git -> nested-repo", async () => {
    const { res } = await runCase("nested-nm", (p) => {
      mkdirSync(
        join(p, "node_modules", "outer", "node_modules", "inner", ".git"),
        { recursive: true },
      );
    });
    assert.equal(res.kept["nested-repo"], 1);
  });

  await t.test("bare repo at node_modules/<pkg> -> nested-repo", async () => {
    const { res } = await runCase("bare", (p) => {
      const pkg = join(p, "node_modules", "bare-pkg");
      mkdirSync(join(pkg, "objects"), { recursive: true });
      mkdirSync(join(pkg, "refs"), { recursive: true });
      writeFileSync(join(pkg, "HEAD"), "ref: refs/heads/main\n");
    });
    assert.equal(res.kept["nested-repo"], 1);
  });

  await t.test(".git outside node_modules at arbitrary depth -> nested-repo", async () => {
    const { res } = await runCase("outside", (p) => {
      mkdirSync(join(p, "outside", "a", "b", "c", ".git"), { recursive: true });
    });
    assert.equal(res.kept["nested-repo"], 1);
  });

  await t.test("node_modules/<pkg>/lib/deep/.git is not descended into (accepted risk)", async () => {
    const { res } = await runCase("deep-risk", (p) => {
      mkdirSync(join(p, "node_modules", "pkg", "lib", "deep", ".git"), {
        recursive: true,
      });
    });
    assert.equal(res.ready, 1);
    assert.equal(res.kept["nested-repo"], undefined);
  });

  await t.test("unreadable package root inside node_modules -> nested-unknown", async () => {
    let blockedDir = "";
    const { res } = await runCase(
      "unreadable",
      (p) => {
        blockedDir = join(p, "node_modules", "broken-pkg");
        mkdirSync(blockedDir, { recursive: true });
      },
      {
        nestedReaddir: async (dir) => {
          if (dir === blockedDir) {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }
          return readdir(dir, { withFileTypes: true });
        },
      },
    );
    assert.equal(res.kept["nested-unknown"], 1);
  });

  await t.test("large node_modules tree only reads package roots, skipping thousands of internal subdirs", async () => {
    const readDirs: string[] = [];
    const { res } = await runCase(
      "large",
      (p) => {
        for (let pkg = 0; pkg < 10; pkg++) {
          const pkgRoot = join(p, "node_modules", `pkg-${pkg}`);
          mkdirSync(pkgRoot, { recursive: true });
          for (let d = 0; d < 200; d++) {
            mkdirSync(join(pkgRoot, "dist", `chunk-${d}`), { recursive: true });
          }
        }
      },
      {
        nestedReaddir: async (dir) => {
          readDirs.push(dir);
          return readdir(dir, { withFileTypes: true });
        },
      },
    );
    assert.equal(res.ready, 1);
    // Copy root + node_modules + 10 package roots = 12 reads (not 2,000+ dist/chunk dirs)
    assert.equal(readDirs.length, 12);
    assert.ok(readDirs.every((d) => !d.includes("chunk-")));
  });
});

test("PLUG-551 J2: per-run walk memo avoids repeat scan walks while pre-archive walks fresh", async () => {
  const { repo, base } = makeRepo("jan-p551-memo-");
  const clock = { t: 1_700_000_000_000 };
  const env = addEnv(repo, base, "wt1", {
    createdAt: clock.t - 2 * 3_600_000,
  });
  // Zero-commit env whose delegation is still in zero-commit-wait (< 1h):
  // scan evaluates evaluateFast (gitBasicsForFast -> nestedStorageIn) AND then
  // falls through to computeFacts (nestedStorageIn) because env is idle past abandonedAfter!
  const rootWalks: string[] = [];
  const w = makeWorld({
    envs: [env],
    threads: {
      [env.id]: [
        {
          ...idle({ t: clock.t - 15 * 24 * 3_600_000 }, env.id),
        },
      ],
    },
    clock,
    config: CFG({ deleteBranches: false }),
    nestedReaddir: async (dir) => {
      if (dir === env.path) rootWalks.push(dir);
      return readdir(dir, { withFileTypes: true });
    },
  });
  // Seed merged streak so computeFacts reaches nestedStorageIn, and a recent
  // finished zero-commit delegation so evaluateZeroFast reaches gitBasicsForFast
  // and returns zero-commit-wait (falling through to normal scan computeFacts).
  plug500SeedCascadeWorld(w, [env], clock);
  addPlainDelegation(w, {
    taskKey: "T-DEMO-MEMO",
    env,
    threadId: `thr_${env.id}`,
    status: "done",
    createdAt: clock.t - 20 * 60_000,
    finishedAt: clock.t - 10 * 60_000,
  });

  const report = await w.jan.run({ dryRun: true });
  assert.equal(report.ready, 1, `unexpected report: ${JSON.stringify(report.kept)}`);
  // Both evaluateFast scan AND computeFacts scan ran, yet env.path was walked only ONCE!
  assert.equal(rootWalks.length, 1);

  // Now in apply mode: 1 walk during scan (memoized across scan callers) + 1 fresh walk in pre-archive (:3875)
  rootWalks.length = 0;
  const applyRes = await w.jan.run();
  assert.equal(applyRes.removedCopies, 1);
  assert.equal(rootWalks.length, 2);
});

test("PLUG-551 J2: missing-dir (local/unset hostId) and not-a-repo (foreign hostId) run zero git and hasProcessIn probes", async () => {
  const base = makeTempDir("jan-p551-missing-");
  const missingLocal = join(base, "gone-local");
  const missingUnset = join(base, "gone-unset");
  const missingForeign = join(base, "gone-foreign");

  const runMissingCase = async (
    env: EnvSpec,
    localHostId: string,
    expectedReason: string,
  ) => {
    let procCalls = 0;
    const gitCwds: string[] = [];
    const cmd: CmdRunner = {
      run: async (file, args, opts) => {
        if (file === "git") {
          const cwd = plug500CmdCwd(args, opts);
          if (cwd) gitCwds.push(cwd);
        }
        return realCmd.run(file, args, opts);
      },
    };
    const w = makeWorld({
      envs: [env],
      threads: { [env.id]: [idle({ t: Date.now() }, env.id)] },
      localHostId,
      cmd,
      hasProcessIn: async () => {
        procCalls += 1;
        return false;
      },
    });
    const res = await w.jan.run({ dryRun: true });
    assert.equal(res.kept[expectedReason], 1);
    assert.equal(procCalls, 0);
    assert.equal(
      gitCwds.filter((c) => c === env.path).length,
      0,
      `no git commands with cwd=${env.path}`,
    );
  };

  await runMissingCase(
    {
      id: "env_miss_unset",
      projectId: "proj_demo",
      path: missingUnset,
      branchName: "bb/demo-unset",
      mergeBaseBranch: "main",
    },
    "host_demo",
    "missing-dir",
  );

  await runMissingCase(
    {
      id: "env_miss_local",
      projectId: "proj_demo",
      hostId: "host_demo",
      path: missingLocal,
      branchName: "bb/demo-local",
      mergeBaseBranch: "main",
    },
    "host_demo",
    "missing-dir",
  );

  await runMissingCase(
    {
      id: "env_miss_foreign",
      projectId: "proj_demo",
      hostId: "host_other",
      path: missingForeign,
      branchName: "bb/demo-foreign",
      mergeBaseBranch: "main",
    },
    "",
    "not-a-repo",
  );
});

test("PLUG-556: abandoned copies wait for a single project coordinator before being announced", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  commitIn(env.path, "w.txt", "feat: work");
  const clock = { t: Date.now() };
  let target: string | null = null;
  const w = makeWorld({
    envs: [env], clock, config: CFG({ mode: "report" }), roles: { thr_coord: "none" },
    threads: { [env.id]: [{
      id: "thr_a", status: "idle", archivedAt: null, parentThreadId: "thr_coord",
      updatedAt: clock.t - 2 * 24 * 60 * 60_000,
    }] },
    projectCoordinator: async (projectId) => {
      assert.equal(projectId, "proj_demo");
      return target;
    },
  });
  const row = w.store.insert({
    taskKey: "DEMO-1", projectId: "proj_demo", coordinatorThreadId: "thr_coord",
    level: "simple", route: "r", preset: "p", provider: "p",
  });
  w.store.setThreadInfo(row.id, "thr_a");
  w.store.setStatus(row.id, "done");
  assert.equal((await w.jan.run()).reported.length, 1);
  assert.equal(w.sent.length, 0);
  assert.equal(w.janitor.meta("dailyNotify:thr_coord"), undefined);
  assert.equal(w.janitor.meta("announcedAbandoned"), undefined);
  assert.ok(w.infos.some((line) => /coordinator detached \(1 items\)/.test(line)));

  target = "thr_successor";
  clock.t += 60_000;
  await w.jan.run();
  assert.equal(w.sent.length, 1);
  assert.equal(w.janitor.meta("dailyNotify:thr_successor"), String(clock.t));
  assert.equal(w.janitor.meta("dailyNotify:thr_coord"), undefined);
  assert.match(w.janitor.meta("announcedAbandoned")!, new RegExp(env.id));
});

test("PLUG-556: rescue retains the branch and records the detached recipient", async () => {
  const { repo, base } = makeRepo();
  const env = addEnv(repo, base, "a");
  writeFileSync(join(env.path, "f.txt"), "dirty\n");
  const w = makeWorld({
    envs: [env],
    roles: { thr_coord: "none" },
    extraThreads: [{
      id: "thr_coord", status: "idle", archivedAt: null, updatedAt: Date.now(),
      environmentId: null, parentThreadId: null,
    }],
  });
  await w.jan.onThreadDeleted({ id: "thr_demo", environmentId: env.id, parentThreadId: "thr_coord" });
  const [rescue] = w.janitor.rescues();
  assert.equal(w.sent.length, 0);
  assert.equal(rescue!.error, "coordinator-detached");
  assert.equal(rescue!.notified, 0);
  assert.ok(git(repo, ["rev-parse", "--verify", rescue!.ref!]));
  assert.ok(w.warns.some((line) => line.includes("coordinator-detached")));
});

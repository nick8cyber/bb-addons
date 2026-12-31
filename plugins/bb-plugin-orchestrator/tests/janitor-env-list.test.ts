/**
 * Acceptance suite for PLUG-644 (§63, r34.95): T1–T29.
 * Covers paged two-pass proven `listEnvironments`, fail-closed abort on
 * unproven lists, `environment show` gone confirmation, `afterMerge` gap reset,
 * scan-stage deduplication / parallel fast paths / combined rev-parse, and
 * out-of-process git launchers (`createGitLauncher` + `launcher/child.mjs`).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { makeTempDir } from "./helpers/temp.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import {
  createGitLauncher,
  JANITOR_LAUNCHERS,
  LAUNCHER_CHILD_PATH,
} from "../src/git-launcher.js";
import {
  createJanitor,
  ENV_GONE_CHECKS_MAX,
  ENVS_MAX_ROWS,
  ENVS_PAGE,
  JANITOR_GIT_POOL,
  MERGED_STREAK_GAP_MS,
  type JanitorDeps,
} from "../src/janitor.js";
import { parseJanitorConfig } from "../src/janitor-config.js";
import {
  CoordinatorWorktreeStore,
  DelegationStore,
  JanitorStore,
  MIGRATIONS,
} from "../src/store.js";
import { createPlugin } from "../server.js";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test Agent",
  GIT_AUTHOR_EMAIL: "agent@example.invalid",
  GIT_COMMITTER_NAME: "Test Agent",
  GIT_COMMITTER_EMAIL: "agent@example.invalid",
};

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
}

function gitOkSync(cwd: string, args: string[]): boolean {
  try {
    execFileSync("git", ["-C", cwd, ...args], {
      env: GIT_ENV,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function initRepoWithOrigin(prefix = "plug644-"): {
  base: string;
  origin: string;
  repo: string;
  mainSha: string;
} {
  const base = makeTempDir(prefix);
  const origin = join(base, "origin.git");
  const repo = join(base, "repo");
  mkdirSync(origin, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", origin], { env: GIT_ENV });
  execFileSync("git", ["clone", "-q", origin, repo], { env: GIT_ENV });
  gitSync(repo, ["checkout", "-q", "-b", "main"]);
  gitSync(repo, ["config", "user.name", "Test Agent"]);
  gitSync(repo, ["config", "user.email", "agent@example.invalid"]);
  gitSync(repo, ["config", "core.logAllRefUpdates", "always"]);
  writeFileSync(join(repo, "README.md"), "init\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "initial"]);
  gitSync(repo, ["push", "-q", "-u", "origin", "main"]);
  const mainSha = gitSync(repo, ["rev-parse", "HEAD"]);
  return { base, origin, repo, mainSha };
}

function addWorktreeCopy(
  repo: string,
  base: string,
  branch: string,
  name: string,
  startPoint = "origin/main",
): string {
  const wt = join(base, `wt-${name}`);
  gitSync(repo, ["worktree", "add", "-q", "-b", branch, wt, startPoint]);
  gitSync(wt, ["config", "core.logAllRefUpdates", "always"]);
  return wt;
}

function commitFile(
  cwd: string,
  relPath: string,
  content: string,
  msg = `edit ${relPath}`,
): string {
  const full = join(cwd, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  gitSync(cwd, ["add", relPath]);
  gitSync(cwd, ["commit", "-q", "-m", msg]);
  return gitSync(cwd, ["rev-parse", "HEAD"]);
}

interface TestEnv {
  id: string;
  projectId: string;
  hostId?: string | null;
  path: string;
  branchName: string;
  mergeBaseBranch: string;
  status: string;
  environmentProviderId: string;
  managed: boolean;
  createdAt?: number | null;
  updatedAt?: number | null;
  lifecycle?: { phase?: string | null } | null;
}

interface TestThread {
  id: string;
  status: string;
  queuedWork: string;
  hasPendingInteraction: boolean;
  archivedAt: number | null;
  deletedAt: number | null;
  updatedAt: number;
  createdAt: number;
  environmentId: string | null;
  parentThreadId: string | null;
  sourceThreadId: string | null;
  originPluginId: string | null;
  visibility: string;
}

function makeEnv(
  id: string,
  path: string,
  branch: string,
  at: number,
  overrides: Partial<TestEnv> = {},
): TestEnv {
  return {
    id,
    projectId: "p_1",
    hostId: "host_local",
    path,
    branchName: branch,
    mergeBaseBranch: "main",
    status: "ready",
    environmentProviderId: "git-worktree",
    managed: true,
    createdAt: at - 48 * 3_600_000,
    updatedAt: at - 24 * 3_600_000,
    lifecycle: { phase: "active" },
    ...overrides,
  };
}

function makeThread(
  id: string,
  envId: string | null,
  at: number,
  overrides: Partial<TestThread> = {},
): TestThread {
  return {
    id,
    status: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    archivedAt: null,
    deletedAt: null,
    updatedAt: at - 24 * 3_600_000,
    createdAt: at - 48 * 3_600_000,
    environmentId: envId,
    parentThreadId: "t_coord",
    sourceThreadId: null,
    originPluginId: "orchestrator",
    visibility: "hidden",
    ...overrides,
  };
}

function makeDb() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return {
    db,
    store: new DelegationStore(db),
    janitor: new JanitorStore(db),
    worktrees: new CoordinatorWorktreeStore(db),
  };
}

function okRes(stdout = ""): BbCliResult {
  return { exitCode: 0, stdout, stderr: "" };
}

function envNotFoundRes(id: string): BbCliResult {
  return {
    exitCode: 1,
    stdout: JSON.stringify({
      ok: false,
      error: { code: "environment_not_found", message: `missing ${id}` },
    }),
    stderr: "not found",
  };
}

function parseLimitOffset(args: string[]): { limit: number; offset: number } {
  const limIdx = args.indexOf("--limit");
  const offIdx = args.indexOf("--offset");
  const limit = limIdx >= 0 ? Number(args[limIdx + 1]) : 200;
  const offset = offIdx >= 0 ? Number(args[offIdx + 1]) : 0;
  return {
    limit: Number.isFinite(limit) && limit >= 0 ? limit : 200,
    offset: Number.isFinite(offset) && offset >= 0 ? offset : 0,
  };
}

function makeWorld(opts: {
  envs?: TestEnv[];
  threads?: TestThread[];
  clock?: { t: number };
  config?: Record<string, unknown>;
  bbCli?: BbCli;
  cmd?: CmdRunner;
  onEnvList?: (args: string[], call: number) => BbCliResult | undefined;
  onEnvShow?: (envId: string, call: number) => BbCliResult | undefined;
  onThreadList?: () => Promise<void> | void;
  hasProcessIn?: JanitorDeps["hasProcessIn"];
  worktreesRoot?: string;
  localHostId?: () => string;
  gitPoolLimit?: number;
  nestedReaddir?: JanitorDeps["nestedReaddir"];
  createLauncher?: JanitorDeps["createLauncher"];
  workerPoolHealth?: JanitorDeps["workerPoolHealth"];
  dbBundle?: ReturnType<typeof makeDb>;
}) {
  const { db, store, janitor, worktrees } = opts.dbBundle ?? makeDb();
  const clock = opts.clock ?? { t: 1_750_000_000_000 };
  const envs = opts.envs ?? [];
  const threads = opts.threads ?? [];
  const logs: { level: "info" | "warn"; msg: string }[] = [];
  const archived: string[] = [];
  const sent: unknown[] = [];
  const envShowCalls: string[] = [];
  let envListCallCount = 0;

  const cfgText = JSON.stringify({
    enabled: true,
    mode: "apply",
    afterMerge: "10h",
    abandonedAfter: "10d",
    afterZeroCommitFinish: "1h",
    supersededAfterTaskDone: "48h",
    intervalMinutes: 60,
    protectedBranches: ["main"],
    deleteBranches: true,
    scope: "workers",
    ...opts.config,
  });

  const bbCli: BbCli = opts.bbCli ?? {
    run: async (args) => {
      if (args[0] === "environment" && args[1] === "list") {
        envListCallCount += 1;
        const custom = opts.onEnvList?.(args, envListCallCount);
        if (custom) return custom;
        const { limit, offset } = parseLimitOffset(args);
        return okRes(JSON.stringify(envs.slice(offset, offset + limit)));
      }
      if (args[0] === "environment" && args[1] === "show") {
        const envId = args[2]!;
        envShowCalls.push(envId);
        const custom = opts.onEnvShow?.(envId, envShowCalls.length);
        if (custom) return custom;
        const found = envs.find((e) => e.id === envId);
        return found ? okRes(JSON.stringify(found)) : envNotFoundRes(envId);
      }
      if (args[0] === "thread" && args[1] === "list") {
        await opts.onThreadList?.();
        return okRes(JSON.stringify(threads));
      }
      if (args[0] === "thread" && args[1] === "archive") {
        const id = args[2]!;
        const t = threads.find((x) => x.id === id);
        if (t) t.archivedAt = clock.t;
        archived.push(id);
        return okRes();
      }
      if (args[0] === "thread" && args[1] === "unarchive") {
        const id = args[2]!;
        const t = threads.find((x) => x.id === id);
        if (t) t.archivedAt = null;
        return okRes();
      }
      if (args[0] === "thread" && args[1] === "interactions") {
        return okRes("[]");
      }
      return okRes();
    },
  };

  const deps: JanitorDeps = {
    store,
    janitor,
    worktrees,
    bbCli,
    cmd: opts.cmd ?? createCmd(),
    threads: {
      send: async (a) => {
        sent.push(a);
      },
    },
    loadConfig: () => parseJanitorConfig(cfgText),
    now: () => clock.t,
    log: {
      info: (msg) => logs.push({ level: "info", msg }),
      warn: (msg) => logs.push({ level: "warn", msg }),
    },
    hasProcessIn: opts.hasProcessIn ?? (async () => false),
    localHostId: opts.localHostId ?? (() => "host_local"),
    ...(opts.worktreesRoot ? { worktreesRoot: opts.worktreesRoot } : {}),
    ...(opts.gitPoolLimit !== undefined ? { gitPoolLimit: opts.gitPoolLimit } : {}),
    ...(opts.nestedReaddir ? { nestedReaddir: opts.nestedReaddir } : {}),
    ...(opts.createLauncher ? { createLauncher: opts.createLauncher } : {}),
    ...(opts.workerPoolHealth ? { workerPoolHealth: opts.workerPoolHealth } : {}),
  };

  const jan = createJanitor(deps);
  return {
    db,
    store,
    janitor,
    worktrees,
    clock,
    envs,
    threads,
    logs,
    archived,
    sent,
    envShowCalls,
    envListCalls: () => envListCallCount,
    deps,
    jan,
  };
}

function seedMergedReadyCopy(
  repo: string,
  base: string,
  name: string,
  at: number,
): { env: TestEnv; thread: TestThread; branch: string; sha: string } {
  const branch = `bb/demo-${name}`;
  const wt = addWorktreeCopy(repo, base, branch, name);
  const sha = commitFile(wt, `${name}.txt`, `data-${name}\n`);
  gitSync(repo, ["merge", "--ff-only", branch]);
  gitSync(repo, ["push", "-q", "origin", "main"]);
  const env = makeEnv(`e_${name}`, wt, branch, at);
  const thread = makeThread(`t_${name}`, env.id, at);
  return { env, thread, branch, sha };
}

function dumpAllTablesExceptRuns(db: InstanceType<typeof Database>): Record<string, unknown[]> {
  const tables = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'janitor_runs' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);
  const out: Record<string, unknown[]> = {};
  for (const name of tables) {
    out[name] = db.prepare(`SELECT * FROM "${name}"`).all();
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitUntil(
  cond: () => boolean,
  timeoutMs = 5_000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return cond();
}

// ── T1–T9: Чтение списка сред (§63.2) ──────────────────────────────────

test("T1: pagination sees 199, 200, 201, 999, 1000, 1001, and 2500 envs with removable copy last", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t1-");
  const clock = { t: 1_750_000_000_000 };
  const target = seedMergedReadyCopy(repo, base, "last", clock.t);

  for (const total of [199, 200, 201, 999, 1000, 1001, 2500]) {
    const envs: TestEnv[] = [];
    for (let i = 0; i < total - 1; i++) {
      envs.push(
        makeEnv(`e_pad_${i}`, join(base, `missing-${i}`), `bb/pad-${i}`, clock.t),
      );
    }
    envs.push(target.env);

    const w = makeWorld({
      envs,
      threads: [target.thread],
      clock,
      config: { mode: "report" },
    });
    w.janitor.upsertItem(
      target.env.id,
      {
        projectId: "p_1",
        path: target.env.path,
        branch: target.branch,
        state: "kept",
        reason: "merged-wait",
        firstSeenAt: clock.t - 20 * 3_600_000,
      },
      clock.t - 3_600_000,
    );

    const res = await w.jan.run();
    assert.equal(res.skipped, undefined, `total=${total} should succeed`);
    assert.equal(res.timings?.envs, total, `total=${total} envs count`);
    assert.ok(
      res.readyItems.some((r) => r.envId === target.env.id),
      `total=${total}: last removable copy must be found`,
    );
  }
});

test("T2: 450 envs when server caps page size at 200 regardless of --limit", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t2-");
  const clock = { t: 1_750_000_000_000 };
  const target = seedMergedReadyCopy(repo, base, "cap450", clock.t);
  const envs: TestEnv[] = [];
  for (let i = 0; i < 449; i++) {
    envs.push(makeEnv(`e_p_${i}`, join(base, `miss-${i}`), `bb/p-${i}`, clock.t));
  }
  envs.push(target.env);

  const offsetsSeen: number[] = [];
  const w = makeWorld({
    envs,
    threads: [target.thread],
    clock,
    config: { mode: "report" },
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      assert.equal(limit, ENVS_PAGE);
      offsetsSeen.push(offset);
      const serverCap = Math.min(limit, 200);
      return okRes(JSON.stringify(envs.slice(offset, offset + serverCap)));
    },
  });
  w.janitor.upsertItem(
    target.env.id,
    {
      state: "kept",
      reason: "merged-wait",
      firstSeenAt: clock.t - 20 * 3_600_000,
    },
    clock.t - 3_600_000,
  );

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(res.timings?.envs, 450);
  assert.deepEqual(offsetsSeen, [0, 200, 400, 450, 0, 200, 400, 450]);
  assert.ok(res.readyItems.some((r) => r.envId === target.env.id));
});

test("T3: page 2 error once retries to full list; repeated error, timeout, or maxBuffer is unproven", async () => {
  const base = makeTempDir("plug644-t3-");
  const clock = { t: 1_750_000_000_000 };
  const envs: TestEnv[] = Array.from({ length: 1200 }, (_, i) =>
    makeEnv(`e_${i}`, join(base, `m-${i}`), `bb/b-${i}`, clock.t),
  );

  // Case 1: page 2 fails once -> retry pair succeeds with all 1200
  let failedOnce = false;
  const wRetry = makeWorld({
    envs,
    clock,
    config: { mode: "report" },
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      if (offset === ENVS_PAGE && !failedOnce) {
        failedOnce = true;
        return { exitCode: 1, stdout: "", stderr: "transient 503" };
      }
      return okRes(JSON.stringify(envs.slice(offset, offset + limit)));
    },
  });
  const r1 = await wRetry.jan.run();
  assert.equal(r1.skipped, undefined);
  assert.equal(r1.timings?.envs, 1200);

  // Case 2: page 2 fails in both attempts -> unproven
  const wErr = makeWorld({
    envs,
    clock,
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      if (offset > 0) return { exitCode: 1, stdout: "", stderr: "down" };
      return okRes(JSON.stringify(envs.slice(offset, offset + limit)));
    },
  });
  assert.equal((await wErr.jan.run()).skipped, "environments-unproven");

  // Case 3: page 2 times out -> unproven
  const wTimeout = makeWorld({
    envs,
    clock,
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      if (offset > 0) {
        return { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true };
      }
      return okRes(JSON.stringify(envs.slice(offset, offset + limit)));
    },
  });
  assert.equal((await wTimeout.jan.run()).skipped, "environments-unproven");

  // Case 4: page 2 overflows maxBuffer -> unproven
  const wBuf = makeWorld({
    envs,
    clock,
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      if (offset > 0) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "maxBuffer exceeded",
          spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        };
      }
      return okRes(JSON.stringify(envs.slice(offset, offset + limit)));
    },
  });
  assert.equal((await wBuf.jan.run()).skipped, "environments-unproven");
});

test("T4: bad page payloads (object, non-JSON, missing id, numeric id, null row) are rejected", async () => {
  const payloads = [
    JSON.stringify({ items: [] }),
    "not valid json {{{",
    JSON.stringify([{ status: "ready" }]),
    JSON.stringify([{ id: 12345 }]),
    JSON.stringify([null]),
  ];
  for (const stdout of payloads) {
    const w = makeWorld({
      onEnvList: () => okRes(stdout),
    });
    const res = await w.jan.run();
    assert.equal(
      res.skipped,
      "environments-unproven",
      `payload ${stdout} must be rejected`,
    );
  }
});

test("T5: server ignoring --offset (always returning page 1) stops unproven in <= 4 calls without hanging", async () => {
  const base = makeTempDir("plug644-t5-");
  const clock = { t: 1_750_000_000_000 };
  const page1 = [
    makeEnv("e_1", join(base, "m1"), "bb/1", clock.t),
    makeEnv("e_2", join(base, "m2"), "bb/2", clock.t),
  ];
  const w = makeWorld({
    clock,
    onEnvList: () => okRes(JSON.stringify(page1)),
  });
  const res = await w.jan.run();
  assert.equal(res.skipped, "environments-unproven");
  assert.ok(w.envListCalls() <= 4, `expected <= 4 calls, got ${w.envListCalls()}`);
});

test("T6: env deleted mid-pass once retries to full list; repeated mismatch logs sizes and lost id", async () => {
  const base = makeTempDir("plug644-t6-");
  const clock = { t: 1_750_000_000_000 };
  const makeList = () =>
    Array.from({ length: 1005 }, (_, i) =>
      makeEnv(`e_${i}`, join(base, `m-${i}`), `bb/b-${i}`, clock.t),
    );

  // Case 1: env on page 1 deleted once during first pass -> retry succeeds
  let list1 = makeList();
  let deletedOnce = false;
  const wOnce = makeWorld({
    clock,
    config: { mode: "report" },
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      if (offset === ENVS_PAGE && !deletedOnce) {
        deletedOnce = true;
        list1 = list1.slice(1); // shifts page 2 up by 1, dropping e_1000 from pass 1
      }
      return okRes(JSON.stringify(list1.slice(offset, offset + limit)));
    },
  });
  const rOnce = await wOnce.jan.run();
  assert.equal(rOnce.skipped, undefined);
  assert.equal(rOnce.timings?.envs, 1004);

  // Case 2: deleted in every pair -> unproven, journal contains sizes and lost id
  let pairIdx = 0;
  let list2 = makeList();
  const wAlways = makeWorld({
    clock,
    config: { mode: "report" },
    onEnvList: (args) => {
      const { limit, offset } = parseLimitOffset(args);
      if (offset === ENVS_PAGE) {
        pairIdx += 1;
        // On pass 1 of each attempt (odd pairIdx), delete index 0 so e_0 is in pass 1 but gone in pass 2
        if (pairIdx % 2 === 1) {
          list2 = list2.slice(1);
        }
      }
      return okRes(JSON.stringify(list2.slice(offset, offset + limit)));
    },
  });
  const rAlways = await wAlways.jan.run();
  assert.equal(rAlways.skipped, "environments-unproven");
  const warn = wAlways.logs.find(
    (l) => l.level === "warn" && l.msg.includes("environment list unproven"),
  );
  assert.ok(warn, "journal must log unproven reason");
  assert.match(warn!.msg, /\d+ vs \d+ ids/);
  assert.match(warn!.msg, /e_\d+/);
});

test("T7: env created between passes: with createdAt joins without retry; without createdAt retries pair", async () => {
  const base = makeTempDir("plug644-t7-");
  const clock = { t: 1_750_000_000_000 };
  const baseEnv = makeEnv("e_old", join(base, "m0"), "bb/0", clock.t);

  // With createdAt > firstStartedAt -> no retry (only 2 passes = 4 calls)
  let callsA = 0;
  const wWithTs = makeWorld({
    clock,
    config: { mode: "report" },
    onEnvList: (args) => {
      callsA += 1;
      const { limit, offset } = parseLimitOffset(args);
      const list =
        callsA <= 2
          ? [baseEnv]
          : [
              baseEnv,
              makeEnv("e_new", join(base, "m1"), "bb/1", clock.t, {
                createdAt: clock.t + 500,
              }),
            ];
      return okRes(JSON.stringify(list.slice(offset, offset + limit)));
    },
  });
  const rWithTs = await wWithTs.jan.run();
  assert.equal(rWithTs.skipped, undefined);
  assert.equal(rWithTs.timings?.envs, 2);
  assert.equal(callsA, 4);

  // Without createdAt -> pair is retried (8 calls total), then succeeds
  let callsB = 0;
  const wNoTs = makeWorld({
    clock,
    config: { mode: "report" },
    onEnvList: (args) => {
      callsB += 1;
      const { limit, offset } = parseLimitOffset(args);
      const newEnv = makeEnv("e_nots", join(base, "m2"), "bb/2", clock.t, {
        createdAt: null,
      });
      const list = callsB <= 2 ? [baseEnv] : [baseEnv, newEnv];
      return okRes(JSON.stringify(list.slice(offset, offset + limit)));
    },
  });
  const rNoTs = await wNoTs.jan.run();
  assert.equal(rNoTs.skipped, undefined);
  assert.equal(rNoTs.timings?.envs, 2);
  assert.equal(callsB, 8);
});

test("T8: env status, branch, and path changing between passes uses pass-2 row without retry", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t8-");
  const clock = { t: 1_750_000_000_000 };
  const wt2 = addWorktreeCopy(repo, base, "bb/v2", "v2");
  commitFile(wt2, "v2.txt", "v2\n");
  gitSync(repo, ["merge", "--ff-only", "bb/v2"]);
  gitSync(repo, ["push", "-q", "origin", "main"]);

  let calls = 0;
  const w = makeWorld({
    clock,
    threads: [makeThread("t_v2", "e_mut", clock.t)],
    config: { mode: "report" },
    onEnvList: (args) => {
      calls += 1;
      const { limit, offset } = parseLimitOffset(args);
      const row =
        calls <= 2
          ? makeEnv("e_mut", join(base, "missing-v1"), "bb/v1", clock.t, {
              status: "creating",
            })
          : makeEnv("e_mut", wt2, "bb/v2", clock.t, { status: "ready" });
      return okRes(JSON.stringify([row].slice(offset, offset + limit)));
    },
  });
  w.janitor.upsertItem(
    "e_mut",
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
    clock.t - 3_600_000,
  );
  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(calls, 4);
  assert.equal(res.readyItems.length, 1);
  assert.equal(res.readyItems[0]!.branch, "bb/v2");
  assert.equal(res.readyItems[0]!.path, wt2);
});

test("T9: endless fresh ids stop at ENVS_MAX_ROWS (20,000) and return unproven", async () => {
  let seq = 0;
  let calls = 0;
  const w = makeWorld({
    onEnvList: (args) => {
      calls += 1;
      const { limit } = parseLimitOffset(args);
      const rows = Array.from({ length: limit }, () => ({
        id: `e_inf_${seq++}`,
        status: "ready",
      }));
      return okRes(JSON.stringify(rows));
    },
  });
  const res = await w.jan.run();
  assert.equal(res.skipped, "environments-unproven");
  // 21 pages per attempt * 2 attempts = 42 calls (stops right past 20,000)
  assert.equal(calls, (ENVS_MAX_ROWS / ENVS_PAGE + 1) * 2);
});

// ── T10–T11: Список не доказан (§63.3) ─────────────────────────────────

test("T10: unproven env list in apply mode runs no git (besides version), changes no DB table except janitor_runs, touches no files/queues/messages", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t10-");
  const clock = { t: 1_750_000_000_000 };
  const ready = seedMergedReadyCopy(repo, base, "ready", clock.t);
  // Create an orphan merged branch
  gitSync(repo, ["branch", "bb/orphan", "origin/main"]);
  // Create an old empty shell dir
  const shellsRoot = join(base, "shells");
  const emptyShell = join(shellsRoot, "thr_a1-1");
  mkdirSync(emptyShell, { recursive: true });
  const oldSec = Math.floor((clock.t - 2 * 3_600_000) / 1000);
  utimesSync(emptyShell, oldSec, oldSec);

  const realCmd = createCmd();
  const gitCalls: string[][] = [];
  const spyCmd: CmdRunner = {
    run: (file, args, opts) => {
      if (file === "git") gitCalls.push(args);
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };

  let remoteDrainCalled = false;
  const w = makeWorld({
    envs: [ready.env],
    threads: [ready.thread],
    clock,
    cmd: spyCmd,
    worktreesRoot: shellsRoot,
    onEnvList: () => ({ exitCode: 1, stdout: "", stderr: "api down" }),
    workerPoolHealth: {
      drain: async () => {
        remoteDrainCalled = true;
      },
    } as never,
  });
  // Seed every table: janitor_items (ready + removing), coordinator_worktrees, janitor_branch_pending, remote_cleanup_queue
  w.janitor.upsertItem(
    ready.env.id,
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
    clock.t - 3_600_000,
  );
  w.janitor.upsertItem(
    "e_rem",
    { state: "kept", reason: "removing", branch: "bb/rem", tipSha: ready.sha },
    clock.t - 3_600_000,
  );
  w.worktrees.register(
    {
      projectId: "p_1",
      coordinatorThreadId: "t_coord",
      envId: "e_bind",
      branch: "bb/coord",
    },
    clock.t - 3_600_000,
  );
  w.janitor.addBranchPending(
    {
      envId: "e_pend",
      threadId: "t_pend",
      taskKey: "DEMO-1",
      repoCommonDir: join(repo, ".git"),
      repoRoot: repo,
      branch: "bb/orphan",
      tipSha: gitSync(repo, ["rev-parse", "bb/orphan"]),
      reflogCount: 1,
      reflogTop: "top",
      reflogBase: "base",
      coverRefs: [],
    },
    clock.t - 3_600_000,
  );
  w.db
    .prepare(
      `INSERT INTO remote_cleanup_queue (host_id, repo_key, delegation_id, epoch, worktree_path, branch, next_retry_at, created_at)
       VALUES ('host_remote', 'demo-repo', 1, 1, '/tmp/x', 'bb/rem', ?, ?)`,
    )
    .run(clock.t - 1000, clock.t - 3_600_000);

  const beforeDump = dumpAllTablesExceptRuns(w.db);
  const res = await w.jan.run();
  const afterDump = dumpAllTablesExceptRuns(w.db);

  assert.equal(res.skipped, "environments-unproven");
  assert.deepEqual(
    gitCalls.filter((a) => a[0] !== "--version"),
    [],
    "no git command except --version may run",
  );
  assert.deepEqual(w.archived, []);
  assert.deepEqual(w.sent, []);
  assert.equal(remoteDrainCalled, false);
  assert.equal(existsSync(emptyShell), true);
  assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/orphan"]), true);
  assert.deepEqual(afterDump, beforeDump);
  assert.equal(w.janitor.latestRun()?.error, "environments-unproven");
});

test("T11: CLI janitor run and run --dry-run (plain and --json) fail with environments-unproven; --dry-run creates no run row", async () => {
  const dataDir = makeTempDir("plug644-t11-");
  const cli: BbCli = {
    run: async (args) => {
      if (args[0] === "environment" && args[1] === "list") {
        return { exitCode: 1, stdout: "", stderr: "env list down" };
      }
      return okRes("[]");
    },
  };
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir,
    settings: {
      language: "ru",
      policy: JSON.stringify({
        version: 1,
        limits: { maxActive: 5 },
        levels: { simple: { chain: ["simple"] } },
        routes: { simple: { preset: "simple", provider: "acp-opencode" } },
      }),
      janitor: JSON.stringify({ enabled: true, mode: "report" }),
    },
  });
  await createPlugin(host.bb, { bbCli: cli });

  // 1. --dry-run (plain + json): non-zero, code environments-unproven, NO run row created
  const dryJson = await host.harness.runCli(["janitor", "run", "--dry-run", "--json"], {});
  assert.notEqual(dryJson.exitCode, 0);
  const dryBody = JSON.parse(dryJson.stdout) as { ok: boolean; error: { code: string } };
  assert.equal(dryBody.ok, false);
  assert.equal(dryBody.error.code, "environments-unproven");

  const dryPlain = await host.harness.runCli(["janitor", "run", "--dry-run"], {});
  assert.notEqual(dryPlain.exitCode, 0);
  assert.match(dryPlain.stderr ?? "", /environments-unproven/);

  const repBefore = await host.harness.runCli(["janitor", "report", "--json"], {});
  const repBeforeBody = JSON.parse(repBefore.stdout) as { lastRun?: unknown };
  assert.equal(repBeforeBody.lastRun ?? null, null, "--dry-run must not create a janitor_runs row");

  // 2. real run (plain + json): non-zero, code environments-unproven, run row has error
  const runJson = await host.harness.runCli(["janitor", "run", "--json"], {});
  assert.notEqual(runJson.exitCode, 0);
  const runBody = JSON.parse(runJson.stdout) as { ok: boolean; error: { code: string } };
  assert.equal(runBody.ok, false);
  assert.equal(runBody.error.code, "environments-unproven");

  const runPlain = await host.harness.runCli(["janitor", "run"], {});
  assert.notEqual(runPlain.exitCode, 0);
  assert.match(runPlain.stderr ?? "", /environments-unproven/);

  const repAfter = await host.harness.runCli(["janitor", "report", "--json"], {});
  const repAfterBody = JSON.parse(repAfter.stdout) as { lastRun: { error: string } | null };
  assert.equal(repAfterBody.lastRun?.error, "environments-unproven");
});

// ── T12–T16: Защиты и «среды нет» (§63.1, §63.4) ──────────────────────

test("T12: all 7 protections hold for environments located beyond row 200", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t12-");
  const clock = { t: 1_750_000_000_000 };

  // Pad 205 environments first
  const envs: TestEnv[] = Array.from({ length: 205 }, (_, i) =>
    makeEnv(`e_pad_${i}`, join(base, `miss-${i}`), `bb/pad-${i}`, clock.t),
  );

  // 1. Bound coordinator env > 200
  const wtBound = addWorktreeCopy(repo, base, "bb/coord-201", "coord201");
  const envBound = makeEnv("e_201", wtBound, "bb/coord-201", clock.t);

  // 2. Removing ledger row > 200
  const wtRemoving = addWorktreeCopy(repo, base, "bb/rem-202", "rem202");
  const envRemoving = makeEnv("e_202", wtRemoving, "bb/rem-202", clock.t);

  // 3. Branch of excluded project > 200 (orphan branch in repo, env on excluded project)
  gitSync(repo, ["branch", "bb/excl-203", "origin/main"]);
  const envExcluded = makeEnv(
    "e_203",
    join(base, "excl-dir"),
    "bb/excl-203",
    clock.t,
    { projectId: "p_excl" },
  );

  // 4. Branch of foreign host > 200
  gitSync(repo, ["branch", "bb/host-204", "origin/main"]);
  const envForeign = makeEnv(
    "e_204",
    join(base, "foreign-dir"),
    "bb/host-204",
    clock.t,
    { hostId: "host_remote" },
  );

  // 5. Copy in deferred branch-deletion queue > 200 (branch not checked out, but env path exists on disk)
  gitSync(repo, ["branch", "bb/queued-205", "origin/main"]);
  const queuedDir = join(base, "queued-dir");
  mkdirSync(queuedDir, { recursive: true });
  const envQueued = makeEnv("e_205", queuedDir, "bb/queued-205", clock.t);

  // 6. Service worktree matching a live env > 200
  const svcWt = join(base, "wt", "release", "DEMO-206");
  mkdirSync(dirname(svcWt), { recursive: true });
  gitSync(repo, ["worktree", "add", "-q", "--detach", svcWt, "origin/main"]);
  const oldSec = Math.floor((clock.t - 5 * 3_600_000) / 1000);
  utimesSync(svcWt, oldSec, oldSec);
  const envSvc = makeEnv("e_206", svcWt, "bb/svc-206", clock.t);

  // 7. Provisioning env with empty shell older than 15m > 200
  const shellsRoot = join(base, "shells");
  const provShell = join(shellsRoot, "thr_p7-1");
  mkdirSync(provShell, { recursive: true });
  utimesSync(provShell, oldSec, oldSec);
  const envProv = makeEnv(
    "e_207",
    join(provShell, "repo"),
    "bb/prov-207",
    clock.t,
    { status: "creating" },
  );

  envs.push(
    envBound,
    envRemoving,
    envExcluded,
    envForeign,
    envQueued,
    envSvc,
    envProv,
  );

  const w = makeWorld({
    envs,
    threads: [
      makeThread("t_202", envRemoving.id, clock.t, { visibility: "visible" }),
    ],
    clock,
    worktreesRoot: shellsRoot,
    config: {
      mode: "apply",
      excludeProjects: ["p_excl"],
      deleteBranches: true,
    },
  });

  w.worktrees.register(
    {
      projectId: "p_1",
      coordinatorThreadId: "t_coord",
      envId: envBound.id,
      worktreePath: wtBound,
      branch: "bb/coord-201",
    },
    clock.t - 3_600_000,
  );
  w.janitor.upsertItem(
    envRemoving.id,
    { state: "kept", reason: "removing", branch: "bb/rem-202", path: wtRemoving },
    clock.t - 3_600_000,
  );
  const queuedTip = gitSync(repo, ["rev-parse", "bb/queued-205"]);
  w.janitor.addBranchPending(
    {
      envId: envQueued.id,
      threadId: "t_q5",
      taskKey: "DEMO-205",
      repoCommonDir: join(repo, ".git"),
      repoRoot: repo,
      branch: "bb/queued-205",
      tipSha: queuedTip,
      reflogCount: 1,
      reflogTop: "top",
      reflogBase: "base",
      coverRefs: [],
    },
    clock.t - 3_600_000,
  );

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(res.timings?.envs, 212);

  // 1. Coordinator binding stays active (not env-removed)
  assert.equal(w.worktrees.byEnv(envBound.id)?.state, "active");
  // 2. Removing ledger row was NOT closed as removed (still kept)
  assert.equal(w.janitor.item(envRemoving.id)?.state, "kept");
  // 3. Excluded project branch untouched
  assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/excl-203"]), true);
  // 4. Foreign host branch untouched
  assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/host-204"]), true);
  // 5. Queued branch untouched (still pending because env path exists)
  assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/queued-205"]), true);
  assert.equal(w.janitor.branchPendingRows()[0]?.state, "pending");
  // 6. Service worktree matching live env untouched
  assert.equal(existsSync(svcWt), true);
  assert.equal(res.kept["live-environment"], 1);
  // 7. Provisioning env's empty shell untouched
  assert.equal(existsSync(provShell), true);
  assert.equal(res.emptyShellsRemoved, 0);
});

test("T13: absent env confirmed via environment_not_found or status destroyed closes binding and removing row", async () => {
  const clock = { t: 1_750_000_000_000 };
  const w = makeWorld({
    envs: [],
    clock,
    onEnvShow: (id) => {
      if (id === "e_nf_b" || id === "e_nf_r") return envNotFoundRes(id);
      if (id === "e_des_b" || id === "e_des_r") {
        return okRes(JSON.stringify({ id, status: "destroyed" }));
      }
      return envNotFoundRes(id);
    },
  });
  w.worktrees.register(
    { projectId: "p_1", coordinatorThreadId: "t_c1", envId: "e_nf_b", branch: "bb/c1" },
    clock.t - 3_600_000,
  );
  w.worktrees.register(
    { projectId: "p_1", coordinatorThreadId: "t_c2", envId: "e_des_b", branch: "bb/c2" },
    clock.t - 3_600_000,
  );
  w.janitor.upsertItem("e_nf_r", { state: "kept", reason: "removing" }, clock.t - 3_600_000);
  w.janitor.upsertItem("e_des_r", { state: "kept", reason: "removing" }, clock.t - 3_600_000);

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(w.worktrees.byEnv("e_nf_b")?.state, "env-removed");
  assert.equal(w.worktrees.byEnv("e_des_b")?.state, "env-removed");
  assert.equal(w.janitor.item("e_nf_r")?.state, "removed");
  assert.equal(w.janitor.item("e_des_r")?.state, "removed");
});

test("T14: absent env still live in environment show keeps binding & removing row and logs warning", async () => {
  const clock = { t: 1_750_000_000_000 };
  const w = makeWorld({
    envs: [],
    clock,
    onEnvShow: (id) => okRes(JSON.stringify({ id, status: "ready" })),
  });
  w.worktrees.register(
    { projectId: "p_1", coordinatorThreadId: "t_c1", envId: "e_live_b", branch: "bb/c1" },
    clock.t - 3_600_000,
  );
  w.janitor.upsertItem("e_live_r", { state: "kept", reason: "removing" }, clock.t - 3_600_000);

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(w.worktrees.byEnv("e_live_b")?.state, "active");
  assert.equal(w.janitor.item("e_live_r")?.state, "kept");
  assert.equal(w.janitor.item("e_live_r")?.reason, "removing");
  const warns = w.logs.filter(
    (l) => l.level === "warn" && l.msg.includes("список не показал живую среду"),
  );
  assert.equal(warns.length, 2);
});

test("T15: environment show failures (exit 127, timeout, other error code, non-JSON) change nothing and retry next pass", async () => {
  const clock = { t: 1_750_000_000_000 };
  const failures: BbCliResult[] = [
    { exitCode: 127, stdout: "", stderr: "bb not found" },
    { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true },
    {
      exitCode: 1,
      stdout: JSON.stringify({ ok: false, error: { code: "internal_error" } }),
      stderr: "500",
    },
    { exitCode: 0, stdout: "not-json", stderr: "" },
  ];

  for (const failRes of failures) {
    let pass = 1;
    const w = makeWorld({
      envs: [],
      clock,
      onEnvShow: (id) => (pass === 1 ? failRes : envNotFoundRes(id)),
    });
    w.worktrees.register(
      { projectId: "p_1", coordinatorThreadId: "t_c1", envId: "e_f_b", branch: "bb/c1" },
      clock.t - 3_600_000,
    );
    w.janitor.upsertItem("e_f_r", { state: "kept", reason: "removing" }, clock.t - 3_600_000);

    await w.jan.run();
    assert.equal(w.worktrees.byEnv("e_f_b")?.state, "active");
    assert.equal(w.janitor.item("e_f_r")?.state, "kept");
    assert.equal(w.envShowCalls.length, 2);

    // Next pass asks again and closes when confirmed gone
    pass = 2;
    await w.jan.run();
    assert.equal(w.worktrees.byEnv("e_f_b")?.state, "env-removed");
    assert.equal(w.janitor.item("e_f_r")?.state, "removed");
    assert.equal(w.envShowCalls.length, 4);
  }
});

test("T16: 5 missing bindings + 20 missing removing rows cap at 20 show calls (bindings first), finish on pass 2; --dry-run asks but writes nothing", async () => {
  const clock = { t: 1_750_000_000_000 };
  const seed = (w: ReturnType<typeof makeWorld>) => {
    for (let i = 0; i < 5; i++) {
      w.worktrees.register(
        {
          projectId: "p_1",
          coordinatorThreadId: `t_cb_${i}`,
          envId: `e_b_${i}`,
          branch: `bb/cb-${i}`,
        },
        clock.t - 3_600_000,
      );
    }
    for (let i = 0; i < 20; i++) {
      w.janitor.upsertItem(
        `e_r_${i}`,
        { state: "kept", reason: "removing" },
        clock.t - 3_600_000,
      );
    }
  };

  // Dry-run asks 20 (5 bindings first) and writes nothing
  const wDry = makeWorld({ envs: [], clock });
  seed(wDry);
  await wDry.jan.run({ dryRun: true });
  assert.equal(wDry.envShowCalls.length, ENV_GONE_CHECKS_MAX);
  assert.deepEqual(
    wDry.envShowCalls.slice(0, 5),
    ["e_b_0", "e_b_1", "e_b_2", "e_b_3", "e_b_4"],
  );
  for (let i = 0; i < 5; i++) {
    assert.equal(wDry.worktrees.byEnv(`e_b_${i}`)?.state, "active");
  }
  for (let i = 0; i < 20; i++) {
    assert.equal(wDry.janitor.item(`e_r_${i}`)?.state, "kept");
  }

  // Real pass 1 closes 5 bindings + 15 removing rows; pass 2 closes the remaining 5
  const wReal = makeWorld({ envs: [], clock });
  seed(wReal);
  await wReal.jan.run();
  assert.equal(wReal.envShowCalls.length, ENV_GONE_CHECKS_MAX);
  assert.deepEqual(
    wReal.envShowCalls.slice(0, 5),
    ["e_b_0", "e_b_1", "e_b_2", "e_b_3", "e_b_4"],
  );
  for (let i = 0; i < 5; i++) {
    assert.equal(wReal.worktrees.byEnv(`e_b_${i}`)?.state, "env-removed");
  }
  const removedPass1 = Array.from({ length: 20 }, (_, i) =>
    wReal.janitor.item(`e_r_${i}`)?.state,
  ).filter((s) => s === "removed").length;
  assert.equal(removedPass1, 15);

  await wReal.jan.run();
  assert.equal(wReal.envShowCalls.length, 25);
  const removedPass2 = Array.from({ length: 20 }, (_, i) =>
    wReal.janitor.item(`e_r_${i}`)?.state,
  ).filter((s) => s === "removed").length;
  assert.equal(removedPass2, 20);
});

// ── T17–T18: Отсчёт afterMerge после перерыва (§63.5) ─────────────────

test("T17: afterMerge gap rule — 47h deletes, 49h resets to merged-wait; intervalMinutes 1440 -> 71h deletes, 73h resets; deletes after wait", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t17-");
  const clock = { t: 1_750_000_000_000 };
  assert.equal(MERGED_STREAK_GAP_MS, 48 * 3_600_000);

  const runCase = async (
    name: string,
    gapHours: number,
    intervalMinutes: number,
  ) => {
    const c = seedMergedReadyCopy(repo, base, name, clock.t);
    const w = makeWorld({
      envs: [c.env],
      threads: [c.thread],
      clock: { t: clock.t },
      config: { mode: "apply", afterMerge: "10h", intervalMinutes },
    });
    w.janitor.upsertItem(
      c.env.id,
      {
        projectId: "p_1",
        path: c.env.path,
        branch: c.branch,
        state: "kept",
        reason: "merged-wait",
        firstSeenAt: clock.t - 10 * 24 * 3_600_000,
      },
      clock.t - gapHours * 3_600_000,
    );
    const res = await w.jan.run();
    return { w, res, c };
  };

  // Default 60m -> threshold 48h
  const c47 = await runCase("h47", 47, 60);
  assert.equal(c47.res.removedCopies, 1);

  const c49 = await runCase("h49", 49, 60);
  assert.equal(c49.res.removedCopies, 0);
  assert.equal(c49.res.kept["merged-wait"], 1);
  assert.equal(c49.w.janitor.item(c49.c.env.id)?.first_seen_at, clock.t);

  // After merged-wait resets, advancing 10h + 1s deletes the copy
  c49.w.clock.t += 10 * 3_600_000 + 1000;
  const c49After = await c49.w.jan.run();
  assert.equal(c49After.removedCopies, 1);

  // intervalMinutes = 1440 (24h) -> threshold 72h
  const c71 = await runCase("h71", 71, 1440);
  assert.equal(c71.res.removedCopies, 1);

  const c73 = await runCase("h73", 73, 1440);
  assert.equal(c73.res.removedCopies, 0);
  assert.equal(c73.res.kept["merged-wait"], 1);
});

test("T18: §15.2 fast path is unaffected by >48h check gap", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t18-");
  const clock = { t: 1_750_000_000_000 };
  const wt = addWorktreeCopy(repo, base, "bb/zero-gap", "zgap");
  const env = makeEnv("e_zgap", wt, "bb/zero-gap", clock.t);
  const thread = makeThread("t_zgap", env.id, clock.t);

  const w = makeWorld({
    envs: [env],
    threads: [thread],
    clock,
    config: { mode: "apply", afterMerge: "10h", afterZeroCommitFinish: "1h" },
  });
  // Insert a completed zero-commit delegation finished 50h ago
  w.db
    .prepare(
      `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, finished_at, result_env_id, setup_errors)
       VALUES ('DEMO-18', 't_coord', ?, 'simple', 'r', 'p', 'prov', 'done', ?, ?, ?, ?, '[]')`,
    )
    .run(thread.id, clock.t - 52 * 3_600_000, clock.t - 50 * 3_600_000, clock.t - 50 * 3_600_000, env.id);
  // Stale ledger row last checked 60h ago
  w.janitor.upsertItem(
    env.id,
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 10 * 24 * 3_600_000 },
    clock.t - 60 * 3_600_000,
  );

  const res = await w.jan.run();
  assert.equal(res.removedCopies, 1);
  assert.deepEqual(w.archived, [thread.id]);
});

// ── T19–T25: Объём и скорость (§63.6 Б) ───────────────────────────────

test("T19: 400 envs without directories trigger 0 git commands for those envs and 0 environment show calls", async () => {
  const base = makeTempDir("plug644-t19-");
  const clock = { t: 1_750_000_000_000 };
  const envs = Array.from({ length: 400 }, (_, i) =>
    makeEnv(`e_m_${i}`, join(base, `gone-${i}`), `bb/m-${i}`, clock.t),
  );
  const realCmd = createCmd();
  const gitCalls: string[][] = [];
  const spyCmd: CmdRunner = {
    run: (file, args, opts) => {
      if (file === "git") gitCalls.push(args);
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };

  const w = makeWorld({
    envs,
    clock,
    cmd: spyCmd,
    config: { mode: "report" },
  });
  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(res.timings?.envs, 400);
  assert.equal(res.kept["missing-dir"], 400);
  assert.deepEqual(
    gitCalls.filter((a) => a[0] !== "--version"),
    [],
  );
  assert.equal(w.envShowCalls.length, 0);
});

test("T20: 40 mixed copies (merged, dirty, delegations, both fast paths, 2-env cascades) match identically across pool 1 and 5 over 20 jittered repeats", async () => {
  const { base, repo, mainSha } = initRepoWithOrigin("plug644-t20-");
  const clock = { t: 1_750_000_000_000 };

  const envs: TestEnv[] = [];
  const threads: TestThread[] = [];
  interface SeedDel {
    taskKey: string;
    threadId: string;
    envId: string;
    createdAt: number;
    finishedAt: number;
  }
  const dels: SeedDel[] = [];
  const publishedTasks: string[] = [];

  // 10 merged copies (ordinary path)
  for (let i = 0; i < 10; i++) {
    const c = seedMergedReadyCopy(repo, base, `m${i}`, clock.t);
    envs.push(c.env);
    threads.push(c.thread);
  }
  // 8 dirty copies
  for (let i = 0; i < 8; i++) {
    const c = seedMergedReadyCopy(repo, base, `d${i}`, clock.t);
    writeFileSync(join(c.env.path, "dirty.txt"), "dirty\n");
    envs.push(c.env);
    threads.push(c.thread);
  }
  // 8 zero-commit fast-path copies (some ready, some waiting)
  for (let i = 0; i < 8; i++) {
    const wt = addWorktreeCopy(repo, base, `bb/z${i}`, `z${i}`);
    const env = makeEnv(`e_z${i}`, wt, `bb/z${i}`, clock.t);
    const thr = makeThread(`t_z${i}`, env.id, clock.t);
    envs.push(env);
    threads.push(thr);
    dels.push({
      taskKey: `DEMO-Z${i}`,
      threadId: thr.id,
      envId: env.id,
      createdAt: clock.t - 5 * 3_600_000,
      finishedAt: i < 4 ? clock.t - 2 * 3_600_000 : clock.t - 10 * 60_000,
    });
  }
  // 8 superseded fast-path copies
  for (let i = 0; i < 8; i++) {
    const wt = addWorktreeCopy(repo, base, `bb/s${i}`, `s${i}`);
    commitFile(wt, `sup-${i}.txt`, `sup-${i}\n`);
    const env = makeEnv(`e_s${i}`, wt, `bb/s${i}`, clock.t, {
      createdAt: clock.t - 80 * 3_600_000,
    });
    const thr = makeThread(`t_s${i}`, env.id, clock.t);
    envs.push(env);
    threads.push(thr);
    const tk = `DEMO-S${i}`;
    publishedTasks.push(tk);
    dels.push({
      taskKey: tk,
      threadId: thr.id,
      envId: env.id,
      createdAt: clock.t - 80 * 3_600_000,
      finishedAt: clock.t - 70 * 3_600_000,
    });
  }
  // 3 two-env cascades (6 copies total -> 40 copies overall!)
  for (let i = 0; i < 3; i++) {
    const parent = seedMergedReadyCopy(repo, base, `cp${i}`, clock.t);
    const child = seedMergedReadyCopy(repo, base, `cc${i}`, clock.t);
    child.thread.parentThreadId = parent.thread.id;
    envs.push(parent.env, child.env);
    threads.push(parent.thread, child.thread);
  }
  assert.equal(envs.length, 40);

  const realCmd = createCmd();
  const runOnce = async (poolLimit: number, seedNum: number) => {
    let rng = seedNum * 1664525 + 1013904223;
    const nextMs = () => {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      return rng % 4;
    };
    const jitterCmd: CmdRunner = {
      run: async (file, args, opts) => {
        const ms = nextMs();
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        return realCmd.run(file, args, opts);
      },
      pipe: async (s, sinks, opts) => {
        const ms = nextMs();
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        return realCmd.pipe!(s, sinks, opts);
      },
    };
    const freshThreads = threads.map((t) => ({ ...t }));
    const w = makeWorld({
      envs,
      threads: freshThreads,
      clock: { t: clock.t },
      cmd: jitterCmd,
      gitPoolLimit: poolLimit,
      config: { mode: "report" },
    });
    for (const e of envs) {
      w.janitor.upsertItem(
        e.id,
        { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
        clock.t - 3_600_000,
      );
    }
    for (const d of dels) {
      w.db
        .prepare(
          `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, finished_at, result_env_id, setup_errors)
           VALUES (?, 't_coord', ?, 'simple', 'r', 'p', 'prov', 'done', ?, ?, ?, ?, '[]')`,
        )
        .run(d.taskKey, d.threadId, d.createdAt, d.finishedAt, d.finishedAt, d.envId);
    }
    for (const tk of publishedTasks) {
      const rel = w.store.insertRelease({
        taskKey: tk,
        projectId: "p_1",
        coordinatorThreadId: "t_coord",
        repoPath: repo,
        branch: "main",
        targetAction: "push",
        targetBranch: "main",
        repoRoot: repo,
      });
      w.store.updateRelease(rel.id, { status: "published", publishedSha: mainSha });
      w.db
        .prepare("UPDATE releases SET terminal_at = ? WHERE id = ?")
        .run(clock.t - 60 * 3_600_000, rel.id);
    }
    const res = await w.jan.run();
    const dbRows = w.janitor
      .items()
      .map((r) => ({ id: r.env_id, state: r.state, reason: r.reason }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      kept: res.kept,
      reported: res.reported.map((r) => ({ envId: r.envId, reason: r.reason })),
      readyItems: res.readyItems.map((r) => ({ envId: r.envId, reason: r.reason })),
      dbRows,
    };
  };

  const baseline = await runOnce(1, 1);
  assert.ok(baseline.readyItems.length > 0);
  for (let repeat = 0; repeat < 20; repeat++) {
    const pool = repeat % 2 === 0 ? 5 : 1;
    const got = await runOnce(pool, repeat + 2);
    assert.deepEqual(got, baseline, `repeat ${repeat} (pool=${pool}) drifted`);
  }
});

test("T21: single FS walk, single per-fact scan computation, 1 combined rev-parse (normal & detached HEAD), 4-command fallback + no-head on unborn branch", async () => {
  const { base, repo, mainSha } = initRepoWithOrigin("plug644-t21-");
  const clock = { t: 1_750_000_000_000 };

  // 1. Copy with delegation, 0 own commits, published task (hits computeFacts, zero-fast, superseded-fast)
  const wtZeroPub = addWorktreeCopy(repo, base, "bb/t21-zp", "t21zp");
  const envZP = makeEnv("e_zp", wtZeroPub, "bb/t21-zp", clock.t, {
    createdAt: clock.t - 80 * 3_600_000,
  });
  const thrZP = makeThread("t_zp", envZP.id, clock.t);

  // 2. Copy on detached HEAD
  const wtDet = addWorktreeCopy(repo, base, "bb/t21-det", "t21det");
  gitSync(wtDet, ["checkout", "-q", "--detach", "HEAD"]);
  const envDet = makeEnv("e_det", wtDet, "bb/t21-det", clock.t);
  const thrDet = makeThread("t_det", envDet.id, clock.t);

  // 3. Branch with no commits (unborn HEAD)
  const unbornRepo = join(base, "unborn");
  mkdirSync(unbornRepo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "bb/unborn", unbornRepo], { env: GIT_ENV });
  const unbornOrigin = join(base, "unborn-origin.git");
  execFileSync("git", ["init", "--bare", "-q", unbornOrigin], { env: GIT_ENV });
  gitSync(unbornRepo, ["remote", "add", "origin", unbornOrigin]);
  const envUnborn = makeEnv("e_unborn", unbornRepo, "bb/unborn", clock.t);
  const thrUnborn = makeThread("t_unborn", envUnborn.id, clock.t);

  const realCmd = createCmd();
  const gitCallsByCwd = new Map<string, string[][]>();
  const spyCmd: CmdRunner = {
    run: (file, args, opts) => {
      if (file === "git" && args[0] === "-C" && args[1]) {
        const list = gitCallsByCwd.get(args[1]) ?? [];
        list.push(args.slice(2));
        gitCallsByCwd.set(args[1], list);
      }
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };

  let zpRootWalks = 0;
  const w = makeWorld({
    envs: [envZP, envDet, envUnborn],
    threads: [thrZP, thrDet, thrUnborn],
    clock,
    cmd: spyCmd,
    config: { mode: "report", afterZeroCommitFinish: "48h" },
    nestedReaddir: async (dir) => {
      if (dir === wtZeroPub) zpRootWalks += 1;
      return readdir(dir, { withFileTypes: true });
    },
  });
  // Make envZP past afterMerge so computeFacts runs all checks too, and zero-fast waits so superseded-fast also runs!
  w.janitor.upsertItem(
    envZP.id,
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
    clock.t - 3_600_000,
  );
  w.db
    .prepare(
      `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, finished_at, result_env_id, setup_errors)
       VALUES ('DEMO-21', 't_coord', ?, 'simple', 'r', 'p', 'prov', 'done', ?, ?, ?, ?, '[]')`,
    )
    .run(thrZP.id, clock.t - 80 * 3_600_000, clock.t - 70 * 3_600_000, clock.t - 2 * 3_600_000, envZP.id);
  const rel = w.store.insertRelease({
    taskKey: "DEMO-21",
    projectId: "p_1",
    coordinatorThreadId: "t_coord",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: mainSha });
  w.db
    .prepare("UPDATE releases SET terminal_at = ? WHERE id = ?")
    .run(clock.t - 60 * 3_600_000, rel.id);

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);

  // Check envZP: 1 FS walk, 1 combined rev-parse, 1 countOwnCommits, 1 submodules ls-files -s, 1 hidden ls-files -v, 1 reflogProof
  assert.equal(zpRootWalks, 1, "expected exactly 1 FS walk of copy root during scan");
  const zpCalls = gitCallsByCwd.get(wtZeroPub) ?? [];
  const countMatching = (calls: string[][], pred: (a: string[]) => boolean) =>
    calls.filter(pred).length;
  assert.equal(
    countMatching(
      zpCalls,
      (a) =>
        a[0] === "rev-parse" &&
        a.includes("--git-common-dir") &&
        a.includes("--symbolic-full-name"),
    ),
    1,
    "basic facts must use 1 combined rev-parse",
  );
  assert.equal(
    countMatching(zpCalls, (a) => a[0] === "branch" && a[1] === "--show-current"),
    0,
    "no separate git branch --show-current on normal copy",
  );
  assert.equal(
    countMatching(zpCalls, (a) => a[0] === "log" && a[1] === "-g" && a.includes("--format=%H%x00%gs")),
    1,
    "countOwnCommits computed once",
  );
  assert.equal(
    countMatching(zpCalls, (a) => a[0] === "ls-files" && a[1] === "-s"),
    1,
    "copyHasSubmodules computed once",
  );
  assert.equal(
    countMatching(zpCalls, (a) => a[0] === "ls-files" && a[1] === "-v"),
    1,
    "hiddenChangedFiles computed once",
  );
  assert.equal(
    countMatching(zpCalls, (a) => a[0] === "config" && a.includes("core.logAllRefUpdates")),
    1,
    "reflogProof computed once",
  );

  // Check detached HEAD copy: 1 combined rev-parse, no fallback
  const detCalls = gitCallsByCwd.get(wtDet) ?? [];
  assert.equal(
    countMatching(
      detCalls,
      (a) => a[0] === "rev-parse" && a.includes("--symbolic-full-name"),
    ),
    1,
  );
  assert.equal(
    countMatching(detCalls, (a) => a[0] === "branch" && a[1] === "--show-current"),
    0,
  );
  assert.notEqual(w.janitor.item(envDet.id)?.reason, "no-head");

  // Check unborn branch: fallback ran all 4 commands and produced `no-head`
  const unbornCalls = gitCallsByCwd.get(unbornRepo) ?? [];
  assert.equal(
    countMatching(unbornCalls, (a) => a.length === 2 && a[0] === "rev-parse" && a[1] === "--git-common-dir"),
    1,
  );
  assert.equal(
    countMatching(unbornCalls, (a) => a.length === 2 && a[0] === "rev-parse" && a[1] === "--git-dir"),
    1,
  );
  assert.equal(
    countMatching(unbornCalls, (a) => a[0] === "rev-parse" && a[1] === "--verify" && a[2] === "HEAD"),
    1,
  );
  assert.equal(
    countMatching(unbornCalls, (a) => a[0] === "branch" && a[1] === "--show-current"),
    1,
  );
  assert.equal(w.janitor.item(envUnborn.id)?.reason, "no-head");
});

test("T22: mutations after scan and before archive (new file, nested repo, new commit, process) cancel archive with exact reason", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t22-");
  const clock = { t: 1_750_000_000_000 };

  const scenarios: Array<{
    name: string;
    mutate: (wt: string, state: { proc: boolean }) => void;
    expectedReason: string;
  }> = [
    {
      name: "file",
      mutate: (wt) => writeFileSync(join(wt, "late.txt"), "dirty\n"),
      expectedReason: "dirty",
    },
    {
      name: "nested",
      mutate: (wt) => {
        // Put nested git repo under an ignored directory so `git status` is clean
        // and only the fresh pre-archive `nestedStorageIn` walk catches it.
        const sub = join(wt, "ignored-sub");
        mkdirSync(sub, { recursive: true });
        execFileSync("git", ["init", "-q", sub], { env: GIT_ENV });
      },
      expectedReason: "nested-repo",
    },
    {
      name: "commit",
      mutate: (wt) => {
        commitFile(wt, "late-commit.txt", "x\n");
      },
      expectedReason: "head-changed",
    },
    {
      name: "proc",
      mutate: (_wt, st) => {
        st.proc = true;
      },
      expectedReason: "process-inside",
    },
  ];

  for (const sc of scenarios) {
    const c = seedMergedReadyCopy(repo, base, `t22-${sc.name}`, clock.t);
    if (sc.name === "nested") {
      commitFile(c.env.path, ".gitignore", "ignored-sub/\n", "ignore nested dir");
      gitSync(repo, ["merge", "--ff-only", c.branch]);
      gitSync(repo, ["push", "-q", "origin", "main"]);
    }
    const state = { proc: false, mutated: false, threadReads: 0 };
    const w = makeWorld({
      envs: [c.env],
      threads: [c.thread],
      clock,
      config: { mode: "apply", afterMerge: "10h" },
      onThreadList: () => {
        state.threadReads += 1;
        // 2nd thread read is the pre-archive entry read (after scan completed)
        if (state.threadReads === 2 && !state.mutated) {
          state.mutated = true;
          sc.mutate(c.env.path, state);
        }
      },
      hasProcessIn: async () => state.proc,
    });
    w.janitor.upsertItem(
      c.env.id,
      { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
      clock.t - 3_600_000,
    );

    const res = await w.jan.run();
    assert.equal(res.removedCopies, 0, `${sc.name}: must not archive`);
    assert.deepEqual(w.archived, [], `${sc.name}: archived must be empty`);
    assert.equal(
      w.janitor.item(c.env.id)?.reason,
      sc.expectedReason,
      `${sc.name}: expected reason ${sc.expectedReason}`,
    );
  }
});

test("T23: 30 copies of one published task run merge-base --is-ancestor for the release strictly once per (release, repo)", async () => {
  const { base, repo, mainSha } = initRepoWithOrigin("plug644-t23-");
  const clock = { t: 1_750_000_000_000 };
  const envs: TestEnv[] = [];
  const threads: TestThread[] = [];
  for (let i = 0; i < 30; i++) {
    const wt = addWorktreeCopy(repo, base, `bb/p30-${i}`, `p30-${i}`);
    commitFile(wt, `p30-${i}.txt`, `v-${i}\n`);
    const env = makeEnv(`e_p30_${i}`, wt, `bb/p30-${i}`, clock.t, {
      createdAt: clock.t - 80 * 3_600_000,
    });
    const thr = makeThread(`t_p30_${i}`, env.id, clock.t);
    envs.push(env);
    threads.push(thr);
  }

  const realCmd = createCmd();
  let pubMergeBaseCalls = 0;
  const spyCmd: CmdRunner = {
    run: (file, args, opts) => {
      if (
        file === "git" &&
        args.includes("merge-base") &&
        args.includes("--is-ancestor") &&
        args.includes(mainSha) &&
        args.includes("origin/main")
      ) {
        pubMergeBaseCalls += 1;
      }
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };

  const w = makeWorld({
    envs,
    threads,
    clock,
    cmd: spyCmd,
    config: { mode: "report" },
  });
  for (let i = 0; i < 30; i++) {
    w.db
      .prepare(
        `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, finished_at, result_env_id, setup_errors)
         VALUES ('DEMO-30', 't_coord', ?, 'simple', 'r', 'p', 'prov', 'done', ?, ?, ?, ?, '[]')`,
      )
      .run(
        threads[i]!.id,
        clock.t - 80 * 3_600_000,
        clock.t - 70 * 3_600_000,
        clock.t - 70 * 3_600_000,
        envs[i]!.id,
      );
  }
  const rel = w.store.insertRelease({
    taskKey: "DEMO-30",
    projectId: "p_1",
    coordinatorThreadId: "t_coord",
    repoPath: repo,
    branch: "main",
    targetAction: "push",
    targetBranch: "main",
    repoRoot: repo,
  });
  w.store.updateRelease(rel.id, { status: "published", publishedSha: mainSha });
  w.db
    .prepare("UPDATE releases SET terminal_at = ? WHERE id = ?")
    .run(clock.t - 60 * 3_600_000, rel.id);

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(res.readyItems.length, 30);
  assert.equal(pubMergeBaseCalls, 1, "expected exactly 1 publication merge-base check");
});

test("T24: zero-commit copy skips stash create on scan, takes >=2 fingerprints pre-archive, and cancels archive on mid-fingerprint edit", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t24-");
  const clock = { t: 1_750_000_000_000 };

  const makeZeroSetup = (name: string) => {
    const wt = addWorktreeCopy(repo, base, `bb/${name}`, name);
    const env = makeEnv(`e_${name}`, wt, `bb/${name}`, clock.t);
    const thr = makeThread(`t_${name}`, env.id, clock.t);
    return { wt, env, thr };
  };

  // Part 1: --dry-run (0 stash create), then apply (>= 2 stash create)
  const z1 = makeZeroSetup("z24a");
  const realCmd = createCmd();
  let stashCreates = 0;
  const spyCmd: CmdRunner = {
    run: (file, args, opts) => {
      if (file === "git" && args.includes("stash") && args.includes("create")) {
        stashCreates += 1;
      }
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };
  const w1 = makeWorld({
    envs: [z1.env],
    threads: [z1.thr],
    clock,
    cmd: spyCmd,
    config: { mode: "apply", afterZeroCommitFinish: "1h" },
  });
  w1.db
    .prepare(
      `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, finished_at, result_env_id, setup_errors)
       VALUES ('DEMO-24A', 't_coord', ?, 'simple', 'r', 'p', 'prov', 'done', ?, ?, ?, ?, '[]')`,
    )
    .run(z1.thr.id, clock.t - 4 * 3_600_000, clock.t - 2 * 3_600_000, clock.t - 2 * 3_600_000, z1.env.id);

  const dryRes = await w1.jan.run({ dryRun: true });
  assert.equal(dryRes.readyItems.length, 1);
  assert.equal(stashCreates, 0, "scan must never call stash create");

  const applyRes = await w1.jan.run();
  assert.equal(applyRes.removedCopies, 1);
  assert.ok(stashCreates >= 2, `expected >= 2 pre-archive fingerprints, got ${stashCreates}`);

  // Part 2: file changes between 1st and 2nd pre-archive fingerprint -> cancels archive
  const z2 = makeZeroSetup("z24b");
  let stashCalls2 = 0;
  const mutateCmd: CmdRunner = {
    run: async (file, args, opts) => {
      if (file === "git" && args.includes("stash") && args.includes("create")) {
        stashCalls2 += 1;
        // Mutate right before the 2nd fingerprint starts so fingerprint #1 is clean
        // and fingerprint #2 diverges from it.
        if (stashCalls2 === 2) {
          writeFileSync(join(z2.wt, "sneak.txt"), "changed between fingerprints\n");
        }
      }
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };
  const w2 = makeWorld({
    envs: [z2.env],
    threads: [z2.thr],
    clock,
    cmd: mutateCmd,
    config: { mode: "apply", afterZeroCommitFinish: "1h" },
  });
  w2.db
    .prepare(
      `INSERT INTO delegations (task_key, coordinator_thread_id, thread_id, level, route, preset, provider, status, created_at, updated_at, finished_at, result_env_id, setup_errors)
       VALUES ('DEMO-24B', 't_coord', ?, 'simple', 'r', 'p', 'prov', 'done', ?, ?, ?, ?, '[]')`,
    )
    .run(z2.thr.id, clock.t - 4 * 3_600_000, clock.t - 2 * 3_600_000, clock.t - 2 * 3_600_000, z2.env.id);

  const res2 = await w2.jan.run();
  assert.equal(res2.removedCopies, 0);
  assert.deepEqual(w2.archived, []);
  assert.equal(w2.janitor.item(z2.env.id)?.reason, "tree-changed");
});

test("T25: janitor run --json and journal timings contain envs, envsMs, fastMs, launcherRestarts with no ids/paths/branches", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t25-");
  const clock = { t: 1_750_000_000_000 };
  const wt = addWorktreeCopy(repo, base, "bb/secret-branch-25", "sec25");
  const env = makeEnv("e_sec25", wt, "bb/secret-branch-25", clock.t);
  const thr = makeThread("t_sec25", env.id, clock.t);

  const cli: BbCli = {
    run: async (args) => {
      if (args[0] === "environment" && args[1] === "list") {
        const { limit, offset } = parseLimitOffset(args);
        return okRes(JSON.stringify([env].slice(offset, offset + limit)));
      }
      if (args[0] === "thread" && args[1] === "list") {
        return okRes(JSON.stringify([thr]));
      }
      return okRes("[]");
    },
  };
  const dataDir = makeTempDir("plug644-t25-data-");
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir,
    settings: {
      language: "ru",
      policy: JSON.stringify({
        version: 1,
        limits: { maxActive: 5 },
        levels: { simple: { chain: ["simple"] } },
        routes: { simple: { preset: "simple", provider: "acp-opencode" } },
      }),
      janitor: JSON.stringify({ enabled: true, mode: "report" }),
    },
  });
  await createPlugin(host.bb, { bbCli: cli, now: () => clock.t });

  const cliRes = await host.harness.runCli(["janitor", "run", "--json"], {});
  assert.equal(cliRes.exitCode, 0);
  const body = JSON.parse(cliRes.stdout) as {
    ok: boolean;
    timings: Record<string, number>;
  };
  assert.equal(body.ok, true);
  for (const field of ["envs", "envsMs", "fastMs", "launcherRestarts"]) {
    assert.equal(typeof body.timings[field], "number", `timings.${field} must be a number`);
    assert.ok(body.timings[field]! >= 0);
  }
  assert.equal(body.timings.envs, 1);
  assert.equal(body.timings.launcherRestarts, 0);

  const timingLines = host.harness.logEntries
    .map((e) => e.message)
    .filter((m) => m.includes("janitor timings:"));
  assert.equal(timingLines.length, 1);
  const line = timingLines[0]!;
  for (const field of ["envs=", "envsMs=", "fastMs=", "launcherRestarts="]) {
    assert.ok(line.includes(field), `timing log line missing ${field}`);
  }
  assert.ok(!line.includes(env.id));
  assert.ok(!line.includes(wt));
  assert.ok(!line.includes("secret-branch-25"));
});

// ── T26–T29: Помощники запуска (§63.6 А) ──────────────────────────────

test("T26: 20 identical commands direct vs createGitLauncher match field-for-field + LAUNCHER_CHILD_PATH resolves from src/ and dist/", async () => {
  assert.equal(JANITOR_LAUNCHERS, 2);
  assert.equal(existsSync(LAUNCHER_CHILD_PATH), true, "LAUNCHER_CHILD_PATH must exist");
  // Verify same relative URL resolves identically from dist/server.js as from src/git-launcher.ts
  const fromDist = fileURLToPath(
    new URL(
      "../launcher/child.mjs",
      new URL("../dist/server.js", import.meta.url),
    ),
  );
  assert.equal(fromDist, LAUNCHER_CHILD_PATH);

  const { repo } = initRepoWithOrigin("plug644-t26-");
  const direct = createCmd();
  const launcher = createGitLauncher();
  const prevGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = join(repo, "nonexistent-poison-git-dir");
  try {
    const runCases: Array<[string, string, string[], Parameters<CmdRunner["run"]>[2]]> = [
      ["1-echo-ok", "echo", ["hello world"], undefined],
      ["2-exit-1", "sh", ["-c", "echo out1; echo err1 >&2; exit 1"], undefined],
      ["3-git-exit-128", "git", ["-C", repo, "rev-parse", "--verify", "refs/heads/does-not-exist"], undefined],
      ["4-enoent", "/nonexistent-binary-plug644", ["--flag"], undefined],
      ["5-enoent-buf", "/nonexistent-binary-plug644", [], { encoding: "buffer" }],
      ["6-timeout", "sleep", ["5"], { timeoutMs: 90 }],
      ["7-maxbuf", "node", ["-e", "process.stdout.write('x'.repeat(512))"], { maxBuffer: 64 }],
      ["8-stdin-cat", "cat", [], { stdin: "line1\nline2\n" }],
      ["9-stdin-git-hash", "git", ["-C", repo, "hash-object", "--stdin"], { stdin: "blob-body" }],
      ["10-nonutf8-utf8", "node", ["-e", "process.stdout.write(Buffer.from([0xff,0xfe,0x00,0x80,0x41]))"], undefined],
      ["11-nonutf8-buf", "node", ["-e", "process.stdout.write(Buffer.from([0xff,0xfe,0x00,0x80,0x41]))"], { encoding: "buffer" }],
      ["12-git-strips-GIT_DIR", "git", ["-C", repo, "rev-parse", "--verify", "HEAD"], undefined],
      ["13-git-explicit-env-wins", "git", ["-C", repo, "rev-parse", "--git-path", "index"], { env: { GIT_INDEX_FILE: "/tmp/custom-idx" } }],
      ["14-clean-env", "node", ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"], { cleanEnv: true, env: { ONLY_KEY: "1" } }],
      ["15-cwd", "pwd", [], { cwd: repo }],
      ["16-stderr-only", "sh", ["-c", "printf 'warn\\n' >&2; exit 0"], undefined],
    ];

    for (const [label, file, args, opts] of runCases) {
      const a = await direct.run(file, args, opts);
      const b = await launcher.run(file, args, opts);
      assert.deepEqual(b, a, `run parity mismatch on ${label}`);
    }

    // 4 pipe cases (total = 20 commands)
    const pipeCases: Array<[
      string,
      Parameters<NonNullable<CmdRunner["pipe"]>>[0],
      Parameters<NonNullable<CmdRunner["pipe"]>>[1],
      Parameters<NonNullable<CmdRunner["pipe"]>>[2],
    ]> = [
      [
        "17-pipe-ok",
        { file: "node", args: ["-e", "process.stdout.write('abc\\ndef\\n')"] },
        [
          { file: "cat", args: [] },
          { file: "wc", args: ["-l"] },
        ],
        undefined,
      ],
      [
        "18-pipe-binary",
        { file: "node", args: ["-e", "process.stdout.write(Buffer.from([0,1,2,255,254]))"] },
        [{ file: "node", args: ["-e", "const b=[];process.stdin.on('data',c=>b.push(c));process.stdin.on('end',()=>process.stdout.write(Buffer.concat(b).toString('hex')))"] }],
        undefined,
      ],
      [
        "19-pipe-sink-fail",
        { file: "sleep", args: ["10"] },
        [{ file: "sh", args: ["-c", "echo bad >&2; exit 2"] }],
        undefined,
      ],
      [
        "20-pipe-enoent",
        { file: "/nonexistent-pipe-src", args: [] },
        [{ file: "cat", args: [] }],
        undefined,
      ],
    ];

    for (const [label, src, sinks, opts] of pipeCases) {
      const a = await direct.pipe!(src, sinks, opts);
      const b = await launcher.pipe(src, sinks, opts);
      assert.deepEqual(b, a, `pipe parity mismatch on ${label}`);
    }
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    await launcher.close();
  }
});

test("T27: helper killed once keeps copies/branches and restarts once; killed twice aborts pass with git-launcher-failed and 0 deletions", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t27-");
  const clock = { t: 1_750_000_000_000 };

  // Case 1: killed once mid-scan -> in-flight command fails (unproven), 1 restart, no false deletions
  const c1 = seedMergedReadyCopy(repo, base, "k1", clock.t);
  let killedOnce = false;
  const w1 = makeWorld({
    envs: [c1.env],
    threads: [c1.thread],
    clock,
    config: { mode: "apply", afterMerge: "10h" },
    createLauncher: (opts) => {
      const inner = createGitLauncher(opts);
      let callN = 0;
      return {
        ...inner,
        run: async (file, args, runOpts) => {
          callN += 1;
          // Kill one helper during a scan status check so its in-flight command fails
          if (!killedOnce && args.includes("status")) {
            killedOnce = true;
            const pids = inner.pids();
            const p = inner.run("sleep", ["5"], { timeoutMs: 5_000 });
            if (pids[0]) process.kill(pids[0], "SIGKILL");
            await p;
            // Return unproven failure from the killed helper's slot
            return {
              exitCode: 1,
              stdout: "",
              stderr: "git launcher exited unexpectedly",
              spawnError: "ELAUNCHER",
            };
          }
          return inner.run(file, args, runOpts);
        },
      };
    },
  });
  w1.janitor.upsertItem(
    c1.env.id,
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
    clock.t - 3_600_000,
  );
  const r1 = await w1.jan.run();
  assert.equal(r1.skipped, undefined);
  assert.equal(r1.removedCopies, 0, "copy whose command failed on helper death stays intact");
  assert.equal(r1.timings?.launcherRestarts, 1);
  assert.equal(w1.archived.length, 0);

  // Case 2: helper killed twice -> pass aborted with git-launcher-failed, 0 deletions
  const c2 = seedMergedReadyCopy(repo, base, "k2", clock.t);
  let kills = 0;
  const w2 = makeWorld({
    envs: [c2.env],
    threads: [c2.thread],
    clock,
    config: { mode: "apply", afterMerge: "10h" },
    createLauncher: (opts) => {
      const inner = createGitLauncher(opts);
      return {
        ...inner,
        run: async (file, args, runOpts) => {
          if (kills < 2 && args.includes("rev-parse")) {
            kills += 1;
            const pids = inner.pids();
            if (pids[0]) process.kill(pids[0], "SIGKILL");
            const restarted = await waitUntil(
              () => inner.restarts() >= 1,
              5_000,
            );
            assert.equal(restarted, true, "first kill must spawn replacement helper");
            const pids2 = inner.pids();
            if (kills === 1 && pids2[0]) {
              kills += 1;
              process.kill(pids2[0], "SIGKILL");
              const failed = await waitUntil(() => inner.failed(), 5_000);
              assert.equal(failed, true, "second kill must abort the launcher");
            }
          }
          return inner.run(file, args, runOpts);
        },
      };
    },
  });
  w2.janitor.upsertItem(
    c2.env.id,
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
    clock.t - 3_600_000,
  );
  const r2 = await w2.jan.run();
  assert.equal(r2.skipped, "git-launcher-failed");
  assert.equal(r2.removedCopies, 0);
  assert.equal(w2.archived.length, 0);
  assert.equal(w2.janitor.latestRun()?.error, "git-launcher-failed");
});

test("T28: no helper or child command remains after normal pass, throwing pass, or SIGKILLed parent mid-command", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t28-");
  const clock = { t: 1_750_000_000_000 };
  const c = seedMergedReadyCopy(repo, base, "clean28", clock.t);

  // Case 1: normal pass completes
  const seenPids1: number[] = [];
  const w1 = makeWorld({
    envs: [c.env],
    threads: [c.thread],
    clock,
    config: { mode: "report" },
    createLauncher: (opts) => {
      const inner = createGitLauncher(opts);
      seenPids1.push(...inner.pids());
      return inner;
    },
  });
  await w1.jan.run();
  assert.equal(seenPids1.length, 2);
  for (const pid of seenPids1) {
    assert.equal(isPidAlive(pid), false, `helper ${pid} leaked after normal pass`);
  }

  // Case 2: pass throws an error
  const seenPids2: number[] = [];
  const w2 = makeWorld({
    envs: [c.env],
    threads: [c.thread],
    clock,
    config: { mode: "report" },
    createLauncher: (opts) => {
      const inner = createGitLauncher(opts);
      seenPids2.push(...inner.pids());
      return {
        ...inner,
        run: async () => {
          throw new Error("simulated boom");
        },
      };
    },
  });
  const r2 = await w2.jan.run();
  assert.ok(r2.errors.some((e) => e.includes("simulated boom")));
  assert.equal(seenPids2.length, 2);
  for (const pid of seenPids2) {
    assert.equal(isPidAlive(pid), false, `helper ${pid} leaked after error pass`);
  }

  // Case 3: parent process SIGKILLed mid-command -> both helpers AND the running child command exit
  const markerDir = mkdtempSync(join(tmpdir(), "plug644-t28-parent-"));
  const pidFile = join(markerDir, "pids.json");
  const childPidFile = join(markerDir, "cmd.pid");
  const script = `
    import { writeFileSync } from "node:fs";
    import { createGitLauncher } from ${JSON.stringify(new URL("../src/git-launcher.ts", import.meta.url).href)};
    const launcher = createGitLauncher();
    const p = launcher.run("sh", ["-c", "echo $$ > ${childPidFile}; exec sleep 60"], { timeoutMs: 60000 });
    setTimeout(() => {
      writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify(launcher.pids()));
    }, 200);
    await p;
  `;
  const parent = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--import",
      fileURLToPath(new URL("./register-hooks.ts", import.meta.url)),
      "-e",
      script,
    ],
    { stdio: "ignore" },
  );
  try {
    const ready = await waitUntil(
      () => existsSync(pidFile) && existsSync(childPidFile),
      5_000,
    );
    assert.equal(ready, true, "parent must report helper and command PIDs");
    const helperPids = JSON.parse(
      execFileSync("cat", [pidFile], { encoding: "utf8" }),
    ) as number[];
    const cmdPid = Number(
      execFileSync("cat", [childPidFile], { encoding: "utf8" }).trim(),
    );
    assert.equal(helperPids.length, 2);
    assert.ok(cmdPid > 0 && isPidAlive(cmdPid));

    // SIGKILL the parent ("server disappeared mid-command")
    parent.kill("SIGKILL");
    const allDead = await waitUntil(
      () =>
        !isPidAlive(cmdPid) && helperPids.every((pid) => !isPidAlive(pid)),
      5_000,
    );
    assert.equal(
      allDead,
      true,
      `helpers (${helperPids.join(",")}) and command (${cmdPid}) must all exit after parent SIGKILL`,
    );
  } finally {
    try {
      parent.kill("SIGKILL");
    } catch {
      // already dead
    }
    rmSync(markerDir, { recursive: true, force: true });
  }
});

test("T29: apply with removable copy, orphan branch, and service worktree runs update-ref & worktree remove directly, caps concurrent reads at <= 5, and overlaps fetchGraph with git fetch", async () => {
  const { base, repo } = initRepoWithOrigin("plug644-t29-");
  const clock = { t: 1_750_000_000_000 };

  // 1. Removable copy
  const removable = seedMergedReadyCopy(repo, base, "rem29", clock.t);
  // 2. Removable orphan branch
  gitSync(repo, ["branch", "bb/orphan-29", "origin/main"]);
  // 3. Removable service worktree (older than 2h, not a live env)
  const svcWt = join(base, "wt", "release", "DEMO-29");
  mkdirSync(dirname(svcWt), { recursive: true });
  gitSync(repo, ["worktree", "add", "-q", "--detach", svcWt, "origin/main"]);
  const oldSec = Math.floor((clock.t - 5 * 3_600_000) / 1000);
  utimesSync(svcWt, oldSec, oldSec);

  const realCmd = createCmd();
  const directGitCalls: string[][] = [];
  const launcherGitCalls: string[][] = [];
  let inFlightReads = 0;
  let maxInFlightReads = 0;
  let threadListActive = false;
  let overlappedFetchWithThreads = false;
  let fetchSeenFlag = false;
  let resolveFetchSeen!: () => void;
  const fetchSeen = new Promise<void>((resolve) => {
    resolveFetchSeen = resolve;
  });

  const directSpy: CmdRunner = {
    run: (file, args, opts) => {
      if (file === "git") directGitCalls.push(args);
      return realCmd.run(file, args, opts);
    },
    pipe: (s, sinks, opts) => realCmd.pipe!(s, sinks, opts),
  };

  const w = makeWorld({
    envs: [removable.env],
    threads: [removable.thread],
    clock,
    cmd: directSpy,
    config: { mode: "apply", afterMerge: "10h", deleteBranches: true },
    onThreadList: async () => {
      if (fetchSeenFlag) return;
      threadListActive = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          fetchSeen,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 10_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        threadListActive = false;
      }
    },
    createLauncher: (opts) => {
      const inner = createGitLauncher(opts);
      return {
        ...inner,
        run: async (file, args, runOpts) => {
          if (file === "git") {
            launcherGitCalls.push(args);
            if (args.includes("fetch")) {
              if (!fetchSeenFlag) {
                fetchSeenFlag = true;
                resolveFetchSeen();
              }
              if (threadListActive) {
                overlappedFetchWithThreads = true;
              }
            }
          }
          inFlightReads += 1;
          if (inFlightReads > maxInFlightReads) maxInFlightReads = inFlightReads;
          try {
            return await inner.run(file, args, runOpts);
          } finally {
            inFlightReads -= 1;
          }
        },
        pipe: async (s, sinks, pipeOpts) => {
          inFlightReads += 1;
          if (inFlightReads > maxInFlightReads) maxInFlightReads = inFlightReads;
          try {
            return await inner.pipe(s, sinks, pipeOpts);
          } finally {
            inFlightReads -= 1;
          }
        },
      };
    },
  });
  w.janitor.upsertItem(
    removable.env.id,
    { state: "kept", reason: "merged-wait", firstSeenAt: clock.t - 20 * 3_600_000 },
    clock.t - 3_600_000,
  );

  const res = await w.jan.run();
  assert.equal(res.skipped, undefined);
  assert.equal(res.removedCopies, 2, "1 copy + 1 service worktree removed");
  assert.equal(res.removedBranches, 1, "1 orphan branch removed");
  assert.equal(existsSync(svcWt), false);
  assert.equal(gitOkSync(repo, ["rev-parse", "--verify", "refs/heads/bb/orphan-29"]), false);

  // Mutating commands ran directly via deps.cmd, NEVER through the launcher
  assert.ok(
    directGitCalls.some((a) => a.includes("update-ref") && a.includes("-d")),
    "update-ref -d must run directly",
  );
  assert.ok(
    directGitCalls.some((a) => a.includes("worktree") && a.includes("remove")),
    "worktree remove must run directly",
  );
  assert.equal(
    launcherGitCalls.some((a) => a.includes("update-ref")),
    false,
    "update-ref must never go through launcher",
  );
  assert.equal(
    launcherGitCalls.some((a) => a.includes("worktree") && a.includes("remove")),
    false,
    "worktree remove must never go through launcher",
  );

  // Concurrency cap <= 5 across both helpers
  assert.ok(launcherGitCalls.length > 0, "read commands must go through launcher");
  assert.ok(
    maxInFlightReads <= JANITOR_GIT_POOL,
    `max concurrent reads ${maxInFlightReads} exceeded ${JANITOR_GIT_POOL}`,
  );
  assert.equal(
    overlappedFetchWithThreads,
    true,
    "git fetch and fetchGraph must run concurrently (§63.6 Б п.6)",
  );
});

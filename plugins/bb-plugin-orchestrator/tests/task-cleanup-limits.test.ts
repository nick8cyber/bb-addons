/**
 * PLUG-602 (release r11.39 «Уборка копий после итога», пп. 2, 5–7):
 * `taskCleanup` — счётчики, остановка между копиями и ветками, предел
 * 120 с на копию. Номера R — docs/specs/acceptance/PLUG-602.md.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { BbCliResult, BbCliRunOptions } from "../src/bb-cli.js";
import { createCmd, type CmdRunOptions } from "../src/cmd.js";
import { parseJanitorConfig } from "../src/janitor-config.js";
import {
  COPY_CLEANUP_MAX_MS,
  createJanitor,
  type JanitorDeps,
} from "../src/janitor.js";
import { DelegationStore, JanitorStore, MIGRATIONS } from "../src/store.js";
import { makeTempDir } from "./helpers/temp.js";

const TASK = "PLUG-602";
const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const real = createCmd();
const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
const timedOut: BbCliResult = {
  exitCode: 1,
  stdout: "",
  stderr: "timed out",
  timedOut: true,
};

interface Thread {
  id: string;
  environmentId: string;
  archivedAt: number | null;
}

/** Репозиторий с влитой задачей и `n` копиями-worktree её заходов. */
function world(n: number, threadsPer = 1) {
  const base = makeTempDir("tc-limits-");
  const origin = join(base, "origin.git");
  const repo = join(base, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, ["config", "user.name", "Agent"]);
  git(repo, ["config", "user.email", "agent@x.io"]);
  git(repo, ["remote", "add", "origin", origin]);
  writeFileSync(join(repo, "f.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "chore: base"]);
  git(repo, ["push", "-q", "-u", "origin", "main"]);
  mkdirSync(join(base, "envs"));

  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const clock = { t: 1_800_000_000_000 };
  const threads: Thread[] = [];
  // Заход берёт раздачи от новых к старым — заводим копии с последней.
  const envs = Array.from({ length: n }, (_, k) => {
    const i = n - 1 - k;
    const e = {
      id: `env_th${i + 1}`,
      path: join(base, "envs", `c${i + 1}`),
      branchName: `bb/plug-602-c${i + 1}`,
    };
    git(repo, ["worktree", "add", "-q", e.path, "-b", e.branchName]);
    for (let j = 1; j <= threadsPer; j += 1) {
      threads.push({
        id: `thr_demo_${i + 1}_${j}`,
        environmentId: e.id,
        archivedAt: null,
      });
    }
    const del = delegate(store, `thr_demo_${i + 1}_1`);
    store.setRoundResult(del, {
      branch: e.branchName,
      sha: git(e.path, ["rev-parse", "HEAD"]),
      commits: 1,
      dirty: false,
      envId: e.id,
    });
    store.setStatus(del, "done");
    return e;
  }).reverse();

  const bbCalls: { args: string[]; timeoutMs?: number }[] = [];
  const gitCalls: { args: string[]; timeoutMs?: number }[] = [];
  /** Перехватчики: сдвинуть часы, ответить вместо заглушки. */
  const hooks: {
    git?: (args: string[]) => void;
    bb?: (args: string[]) => BbCliResult | void;
    list?: (call: number) => Promise<void> | void;
    process?: () => boolean;
  } = {};
  let listCalls = 0;
  const deps: JanitorDeps = {
    store,
    janitor: new JanitorStore(db),
    cmd: {
      run: async (file: string, args: string[], o?: CmdRunOptions) => {
        gitCalls.push({ args, timeoutMs: o?.timeoutMs });
        const res = await real.run(file, args, o);
        hooks.git?.(args);
        return res;
      },
    },
    bbCli: {
      run: async (args: string[], o?: BbCliRunOptions) => {
        bbCalls.push({ args, timeoutMs: o?.timeoutMs });
        const own = hooks.bb?.(args);
        if (own) return own;
        const [a, b, id] = args;
        const env = envs.find((e) => e.id === id);
        if (a === "environment" && b === "show") {
          return ok(JSON.stringify({ ...env, projectId: "proj_1" }));
        }
        if (a === "environment" && b === "cleanup") {
          rmSync(env!.path, { recursive: true, force: true });
        }
        const thread = threads.find((x) => x.id === id);
        if (a === "thread" && b === "archive") thread!.archivedAt = clock.t;
        if (a === "thread" && b === "unarchive") thread!.archivedAt = null;
        return ok();
      },
    },
    threads: {
      send: async () => ({}),
      list: async () => {
        listCalls += 1;
        await hooks.list?.(listCalls);
        return threads.map((x) => ({
          ...x,
          status: "idle",
          queuedWork: "none",
          visibility: "hidden",
          hasPendingInteraction: false,
          createdAt: 1,
        }));
      },
    } as JanitorDeps["threads"],
    loadConfig: () => parseJanitorConfig(""),
    now: () => clock.t,
    hasProcessIn: async () => hooks.process?.() ?? false,
  };
  const jan = createJanitor(deps);
  const progress: [number, number][] = [];
  const run = (over: { shouldStop?: () => boolean } = {}) =>
    jan.taskCleanup({
      taskKey: TASK,
      repoPath: repo,
      publishedSha: git(repo, ["rev-parse", "HEAD"]),
      targetBranch: "main",
      onProgress: (d, t) => progress.push([d, t]),
      ...over,
    });
  const bb = (prefix: string) =>
    bbCalls.filter((c) => c.args.join(" ").startsWith(prefix));
  const branches = () =>
    git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/bb/"])
      .split("\n")
      .filter(Boolean);
  return {
    repo, store, clock, envs, threads, hooks, gitCalls, progress, run, bb, branches,
  };
}
type World = ReturnType<typeof world>;

function delegate(store: DelegationStore, threadId: string): number {
  const del = store.insert({
    taskKey: TASK,
    projectId: "proj_1",
    coordinatorThreadId: "thr_demo_coord",
    level: "medium",
    route: "r",
    preset: "p",
    provider: "codex",
  });
  store.setThreadInfo(del.id, threadId);
  return del.id;
}

const isStatus = (args: string[], path: string) =>
  args.includes("status") && args.includes(path);
const timeout = (id: string) => ({ kind: "env", id, reason: "cleanup-timeout" });

test("PLUG-602 R17, R18, R24: счётчики — только копии на диске, оставленная входит в N", async () => {
  const w = world(4);
  rmSync(w.envs[3]!.path, { recursive: true, force: true });
  let probes = 0;
  w.hooks.process = () => ++probes === 2;
  w.hooks.bb = (args) => {
    if (args[1] === "cleanup") w.clock.t += 700;
  };
  const res = await w.run();
  assert.deepEqual(w.progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
  assert.equal(res.envsRemoved, 2);
  assert.deepEqual(res.kept, [
    { kind: "env", id: "env_th2", reason: "process-inside" },
  ]);
  assert.equal(res.stopped, undefined);
  assert.deepEqual(res.stats, {
    copies: 3,
    maxCopyMs: 700,
    stagesMs: {
      checks: 0, threadList: 0, rescue: 0, archive: 0, envCleanup: 1_400, branches: 0,
    },
  });
});

test("PLUG-602 R10: остановка — перед копией, после последней копии и перед веткой", async () => {
  {
    const w = world(2);
    const res = await w.run({ shouldStop: () => w.progress.length === 2 });
    assert.equal(res.stopped, true);
    assert.equal(res.envsRemoved, 1);
    assert.ok(existsSync(w.envs[1]!.path));
    assert.equal(w.branches().length, 2);
  }
  {
    const w = world(2);
    const res = await w.run({ shouldStop: () => w.progress.at(-1)?.[0] === 2 });
    assert.equal(res.stopped, true);
    assert.equal(res.envsRemoved, 2);
    assert.equal(w.branches().length, 2, "ветки не тронуты");
  }
  {
    const w = world(2);
    const res = await w.run({ shouldStop: () => w.branches().length === 1 });
    assert.equal(res.stopped, true);
    assert.equal(res.branchesRemoved, 1);
  }
});

test("PLUG-602 R10: раздача, начатая посреди уборки, свою копию сохраняет", async () => {
  const w = world(2);
  w.hooks.bb = (args) => {
    if (args[1] !== "cleanup" || args[2] !== "env_th1") return;
    w.store.setStatus(delegate(w.store, "thr_demo_2_1"), "running");
  };
  const res = await w.run();
  assert.equal(res.envsRemoved, 1);
  assert.deepEqual(res.kept, [
    { kind: "env", id: "env_th2", reason: "delegation-active" },
  ]);
  assert.ok(existsSync(w.envs[1]!.path));
  assert.ok(w.branches().includes("bb/plug-602-c2"));
});

test("PLUG-602 R19: срок вышел на проверках или на чтении списка — копия цела, следующая убрана", async () => {
  const late: ((w: World) => void)[] = [
    (w) => {
      w.hooks.git = (args) => {
        if (isStatus(args, w.envs[0]!.path)) w.clock.t += COPY_CLEANUP_MAX_MS;
      };
    },
    (w) => {
      // Первые два вызова — общий список захода, дальше — список копии.
      w.hooks.list = (call) => {
        if (call === 3) w.clock.t += COPY_CLEANUP_MAX_MS;
      };
    },
    (w) => {
      // Список завис: ждём не дольше остатка срока.
      w.hooks.git = (args) => {
        if (isStatus(args, w.envs[0]!.path)) {
          w.clock.t += COPY_CLEANUP_MAX_MS - 1_000;
        }
      };
      w.hooks.list = (call) =>
        call === 3 ? new Promise<void>(() => {}) : undefined;
    },
  ];
  for (const arm of late) {
    const w = world(2);
    arm(w);
    const res = await w.run();
    assert.deepEqual(res.kept, [timeout("env_th1")]);
    assert.ok(existsSync(w.envs[0]!.path));
    assert.equal(w.threads.find((x) => x.id === "thr_demo_1_1")!.archivedAt, null);
    assert.equal(w.bb("thread archive thr_demo_1").length, 0);
    assert.equal(res.envsRemoved, 1);
    assert.ok(!existsSync(w.envs[1]!.path));
  }
});

test("PLUG-602 п.6: команда получает меньшее из своего срока и остатка копии", async () => {
  const w = world(1);
  w.hooks.process = () => {
    w.clock.t += COPY_CLEANUP_MAX_MS - 5_000;
    return false;
  };
  const res = await w.run();
  assert.equal(res.envsRemoved, 1);
  const status = w.gitCalls.find((c) => isStatus(c.args, w.envs[0]!.path));
  assert.equal(status!.timeoutMs, 5_000);
  assert.equal(w.bb("thread archive")[0]!.timeoutMs, 5_000);
});

test("PLUG-602 R20: срок вышел после архива одного из двух тредов — архив возвращён", async () => {
  const w = world(1, 2);
  w.hooks.bb = (args) => {
    if (args[1] === "archive") w.clock.t += COPY_CLEANUP_MAX_MS;
  };
  const res = await w.run();
  assert.deepEqual(res.kept, [timeout("env_th1")]);
  assert.equal(res.threadsArchived, 0);
  assert.deepEqual(w.threads.map((x) => x.archivedAt), [null, null]);
  assert.equal(w.bb("thread archive").length, 1);
  const back = w.bb("thread unarchive");
  assert.equal(back.length, 1);
  assert.equal(back[0]!.timeoutMs, undefined, "откат сроком копии не ограничен");
  assert.equal(w.bb("environment cleanup").length, 0);
});

test("PLUG-602 R20: архив, оборванный сроком, тоже возвращается", async () => {
  const w = world(1);
  w.hooks.bb = (args) => {
    if (args[1] !== "archive") return;
    w.clock.t += COPY_CLEANUP_MAX_MS;
    w.threads[0]!.archivedAt = w.clock.t;
    return timedOut;
  };
  const res = await w.run();
  assert.deepEqual(res.kept, [timeout("env_th1")]);
  assert.equal(w.threads[0]!.archivedAt, null);
  assert.equal(res.threadsArchived, 0);
});

test("PLUG-602 R21: все треды в архиве — уборка среды запускается всегда, со сроком 60 с", async () => {
  for (const ms of [COPY_CLEANUP_MAX_MS - 1_000, COPY_CLEANUP_MAX_MS + 1_000]) {
    const w = world(1);
    w.hooks.bb = (args) => {
      if (args[1] === "archive") w.clock.t += ms;
    };
    const res = await w.run();
    assert.equal(w.bb("environment cleanup")[0]!.timeoutMs, 60_000);
    assert.equal(res.envsRemoved, 1);
    assert.deepEqual(res.kept, []);
  }
});

test("PLUG-602 R22: bb environment cleanup не уложился — верим диску, отката нет", async () => {
  for (const gone of [true, false]) {
    const w = world(1);
    w.hooks.bb = (args) => {
      if (args[1] !== "cleanup") return;
      if (gone) rmSync(w.envs[0]!.path, { recursive: true, force: true });
      return timedOut;
    };
    const res = await w.run();
    assert.equal(res.envsRemoved, gone ? 1 : 0);
    assert.deepEqual(res.kept, gone ? [] : [timeout("env_th1")]);
    assert.equal(w.bb("thread unarchive").length, 0);
  }
});

test("PLUG-602 R23: срок вышел во время спасения — снимок полный, потом cleanup-timeout", async () => {
  const w = world(1);
  writeFileSync(join(w.envs[0]!.path, "unsaved.txt"), "work\n");
  let statuses = 0;
  w.hooks.git = (args) => {
    // Второй `git status` копии — уже внутри спасения.
    if (isStatus(args, w.envs[0]!.path) && ++statuses === 2) {
      w.clock.t += COPY_CLEANUP_MAX_MS;
    }
  };
  const res = await w.run();
  assert.equal(res.rescued, 1);
  assert.deepEqual(res.kept, [timeout("env_th1")]);
  const saved = git(w.repo, [
    "rev-list", "--objects", "--glob=refs/orchestrator/rescue/*",
  ]).split("\n").find((l) => l.endsWith("unsaved.txt"));
  assert.ok(saved, "файл есть в снимке");
  assert.equal(git(w.repo, ["cat-file", "blob", saved.split(" ")[0]!]), "work");
  assert.ok(existsSync(w.envs[0]!.path));
  assert.equal(w.bb("thread archive").length, 0);
});
